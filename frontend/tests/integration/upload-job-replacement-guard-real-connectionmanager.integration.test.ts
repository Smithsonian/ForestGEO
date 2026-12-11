/**
 * #641 on the REAL ConnectionManager and the real pool monitor (no mocks). The catalog and every site transaction share one
 * pool and one login there, so the census-replacement guard's catalog writes sit in the same InnoDB transaction as the site
 * deletes. The single-connection mock in upload-job-cancel-after-replacement.integration.test.ts assumes that; this file shows it.
 *
 * What the lock proves, and no more: a Cancel that is accepted before this job's first guarded replacement transaction commits
 * stops that replacement from starting. It says nothing about rows other code deleted earlier (ArcGIS staging clears earlier
 * staged rows of the same file first), about a job replayed from an ArcGIS import another upload committed, or about a build
 * that does not take the lock.
 *
 * Prerequisites: docker compose up -d mysql. Run only through the relay's integration lock script.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Connection, Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import ConnectionManager from '@/lib/db/connectionmanager';
import { getPoolMonitorInstance } from '@/lib/db/poolmonitorsingleton';
import {
  cancelUploadBackgroundJob,
  createUploadBackgroundJob,
  heartbeatBackgroundJob,
  lockJobForCensusReplacement,
  recordCensusReplacementStarted
} from '@/lib/background-jobs/repository';
import { CancelRequestedBeforeReplacementError, UploadJobBusyError, UploadJobCancelRefusedError } from '@/lib/background-jobs/errors';
import { runCensusReplacementUnits, type CensusReplacementGuard, type CensusReplacementOwner } from '@/lib/uploads/stage-measurements';
import { buildCensusReplacementSummaryRecordID, CENSUS_REPLACEMENT_UPLOAD_SCOPE } from '@/lib/changelog/deletion-summary';
import { FormType, SourceFormat } from '@/config/macros/formdetails';
import { UploadMode } from '@/config/uploadmodes';
import { cleanupTestMeasurements, insertDirectMeasurements, setupTestDatabase, teardownTestDatabase, type TestData } from '../setup/local-db-setup';
import { applyCatalogMigrationsForTests } from '../setup/catalog-migrations';
import { seedCatalogTables } from './admin-provision/_shared';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'] as const;
const TEST_USER = 'issue-641-real-cm@forestgeo.test';
const WORKER_ID = 'real-cm-worker';
const UPLOAD_SESSION_ID = 'real-cm-session';
const INCOMING_BATCH = 'issue641-real-cm-batch';
const MEASUREMENT_DATE = '2024-03-15';
const REPLACEMENT_STARTED_EVENT = 'census_replacement_started';
const ER_LOCK_DEADLOCK = 1213;
const LOCK_WAIT_POLLS = 100;
const LOCK_WAIT_POLL_MS = 50;
/** InnoDB picks a deadlock victim as soon as the cycle forms; a wait this long means no cycle formed. */
const DEADLOCK_RESOLUTION_MS = 3_000;
/** A cancel starts over on a busy lock for about a second and answers within two; a lock wait would run to the 60 s transaction setting. */
const BUSY_RETRY_MIN_MS = 900;
const BUSY_ANSWER_MAX_MS = 2_000;
/** Long enough to see that a statement is queued behind a lock, short enough for a test. */
const LOCK_WAIT_OBSERVATION_MS = 1_500;
const OLD_CENSUS = [1, 2, 3, 4, 5].map(n => ({
  treeTag: `OLD-${n}`,
  stemTag: '1',
  speciesCode: 'ACERRU',
  quadratName: 'Q01',
  x: n,
  y: n,
  dbh: 10 + n,
  hom: 1.3,
  date: MEASUREMENT_DATE
}));

class InjectedFault extends Error {}

function settledWithin<T>(promise: Promise<T>, ms: number): Promise<boolean> {
  return Promise.race([
    promise.then(
      () => true,
      () => true
    ),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))
  ]);
}

/** Ends a transaction a test left open before the connection goes back to the pool; a connection that could not roll back is destroyed, never reused. */
async function endTransactionAndRelease(connection: PoolConnection): Promise<void> {
  try {
    await connection.rollback();
  } catch (error) {
    connection.destroy();
    throw error;
  }
  connection.release();
}

describe('census-replacement guard on the real ConnectionManager (#641)', () => {
  let setupConnection: Connection;
  let testData: TestData;
  let config: { database: string };
  let schema: string;
  let plotID: number;
  let censusID: number;
  let catalogPool: Pool;
  let oldCoreMeasurementIDs: number[];
  const connectionManager = ConnectionManager.getInstance();
  const owner: CensusReplacementOwner = { lockForUnit: async () => 'proceed', recordCompletion: async () => undefined };

  beforeAll(async () => {
    const host = process.env.AZURE_SQL_SERVER;
    if (!host || !LOCAL_HOSTS.includes(host as (typeof LOCAL_HOSTS)[number])) {
      throw new Error(`REFUSING TO RUN: ConnectionManager host is '${host}', not local. Aborting to avoid writing to a real database.`);
    }
    const setup = await setupTestDatabase();
    setupConnection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    schema = config.database;
    plotID = testData.plots[0].plotID;
    censusID = testData.census[0].censusID;
    catalogPool = await getPoolMonitorInstance().getUsablePool();
    await seedCatalogTables(catalogPool);
    await applyCatalogMigrationsForTests();
    await catalogPool.query(`DELETE FROM catalog.sites WHERE SchemaName = ?`, [schema]);
    await catalogPool.query(
      `INSERT INTO catalog.sites (SiteName, SchemaName, SQDimX, SQDimY, DefaultUOMDBH, DefaultUOMHOM, DoubleDataEntry)
       VALUES ('Issue 641 Real CM Site', ?, 20, 20, 'cm', 'm', 0)`,
      [schema]
    );
  }, 120_000);

  afterAll(async () => {
    try {
      if (catalogPool) {
        await deleteJobsOfSchema();
        await catalogPool.query(`DELETE FROM catalog.sites WHERE SchemaName = ?`, [schema]);
      }
    } finally {
      try {
        await connectionManager.closeConnection();
      } finally {
        await teardownTestDatabase(setupConnection, config);
      }
    }
  });

  beforeEach(async () => {
    await deleteJobsOfSchema();
    await cleanupTestMeasurements(setupConnection, testData, { additionalTables: ['unifiedchangelog'] });
    ({ coreMeasurementIDs: oldCoreMeasurementIDs } = await insertDirectMeasurements(setupConnection, testData, censusID, OLD_CENSUS));
  });

  afterEach(async () => {
    await deleteJobsOfSchema();
  });

  async function deleteJobsOfSchema(): Promise<void> {
    const ofSchema = `JobID IN (SELECT JobID FROM catalog.background_jobs WHERE SchemaName = ?)`;
    await catalogPool.query(`DELETE FROM catalog.background_job_events WHERE ${ofSchema}`, [schema]);
    await catalogPool.query(`DELETE FROM catalog.background_job_files WHERE ${ofSchema}`, [schema]);
    await catalogPool.query(`DELETE FROM catalog.background_jobs WHERE SchemaName = ?`, [schema]);
  }

  async function runningJob(): Promise<number> {
    const job = await createUploadBackgroundJob(
      catalogPool,
      {
        schema,
        plotID,
        censusID,
        uploadMode: UploadMode.CLEAN_REUPLOAD,
        sourceFormat: SourceFormat.csv,
        formType: FormType.measurements,
        payload: { selectedDelimiters: { 'real-cm.csv': ',' } },
        files: [{ fileName: 'real-cm.csv', blobContainer: 'issue-641-container', blobName: 'uploads/real-cm.csv', expectedRows: null }]
      },
      TEST_USER
    );
    await catalogPool.query(`UPDATE catalog.background_jobs SET Status = 'running', WorkerID = ?, WorkerHeartbeatAt = NOW() WHERE JobID = ?`, [
      WORKER_ID,
      job.jobID
    ]);
    return job.jobID;
  }

  function guardFor(jobID: number): CensusReplacementGuard {
    return {
      checkBeforeUnit: tx => lockJobForCensusReplacement(tx, jobID, WORKER_ID),
      markStarted: tx => recordCensusReplacementStarted(tx, jobID, { attemptID: WORKER_ID, uploadSessionID: UPLOAD_SESSION_ID })
    };
  }

  function target(jobID: number) {
    return {
      schema,
      plotID,
      censusID,
      incomingBatchIDs: [INCOMING_BATCH],
      summary: {
        recordID: buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.backgroundJobFile, jobID),
        fileName: 'real-cm.csv',
        batchID: INCOMING_BATCH,
        changedBy: TEST_USER
      }
    };
  }

  async function oldRowsLeft(): Promise<number> {
    const [rows] = await setupConnection.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM coremeasurements WHERE CoreMeasurementID IN (?)`, [
      oldCoreMeasurementIDs
    ]);
    return Number(rows[0].n);
  }

  async function eventCount(jobID: number): Promise<number> {
    const [rows] = await catalogPool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM catalog.background_job_events WHERE JobID = ? AND EventType = ?`, [
      jobID,
      REPLACEMENT_STARTED_EVENT
    ]);
    return Number(rows[0].n);
  }

  /** Polls until a transaction waits for a lock on this fixture's own coremeasurements table that `blocking` holds; fails at once if the attempt ended without waiting. */
  async function waitUntilATransactionWaitsForALock(attemptOutcome: Promise<unknown>, blocking: PoolConnection): Promise<void> {
    let ended = false;
    void attemptOutcome.then(() => (ended = true));
    for (let poll = 0; poll < LOCK_WAIT_POLLS; poll += 1) {
      if (ended) throw new Error('the attempt ended before it waited for a lock');
      const [rows] = await catalogPool.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS n
           FROM performance_schema.data_lock_waits waits
           JOIN performance_schema.data_locks requested ON requested.ENGINE_LOCK_ID = waits.REQUESTING_ENGINE_LOCK_ID
           JOIN information_schema.INNODB_TRX blocker ON blocker.trx_id = waits.BLOCKING_ENGINE_TRANSACTION_ID
          WHERE requested.OBJECT_SCHEMA = ? AND requested.OBJECT_NAME = 'coremeasurements' AND blocker.trx_mysql_thread_id = ?`,
        [schema, blocking.threadId]
      );
      if (Number(rows[0].n) > 0) return;
      await new Promise(resolve => setTimeout(resolve, LOCK_WAIT_POLL_MS));
    }
    throw new Error('no transaction waited for a lock');
  }

  async function replacementSummaryRows(): Promise<number> {
    const [rows] = await setupConnection.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM unifiedchangelog WHERE TableName = 'census_replacement'`);
    return Number(rows[0].n);
  }

  it('commits the site deletes and the replacement event together, and the job then refuses Cancel', async () => {
    const jobID = await runningJob();

    const run = await runCensusReplacementUnits(connectionManager, target(jobID), owner, guardFor(jobID));

    console.log(`[641 real CM commit] run=${JSON.stringify(run)} oldRowsLeft=${await oldRowsLeft()} events=${await eventCount(jobID)}`);
    expect(run.deletedRows).toBe(OLD_CENSUS.length);
    expect(await oldRowsLeft()).toBe(0);
    expect(await eventCount(jobID), 'exactly one event, written by the first deleting transaction').toBe(1);
    await expect(cancelUploadBackgroundJob(catalogPool, jobID, TEST_USER)).rejects.toBeInstanceOf(UploadJobCancelRefusedError);
  });

  it('rolls the site deletes, the event and the changelog summary back together when the transaction fails after the event was written', async () => {
    const jobID = await runningJob();
    let seenInsideTransaction: { oldRowsVisible: number; eventsVisible: number } | null = null;
    const faulting: CensusReplacementGuard = {
      checkBeforeUnit: guardFor(jobID).checkBeforeUnit,
      markStarted: async tx => {
        await guardFor(jobID).markStarted(tx);
        const old = (await tx.query(`SELECT COUNT(*) AS n FROM \`${schema}\`.coremeasurements WHERE CoreMeasurementID IN (?)`, [
          oldCoreMeasurementIDs
        ])) as RowDataPacket[];
        const events = (await tx.query(`SELECT COUNT(*) AS n FROM catalog.background_job_events WHERE JobID = ? AND EventType = ?`, [
          jobID,
          REPLACEMENT_STARTED_EVENT
        ])) as RowDataPacket[];
        seenInsideTransaction = { oldRowsVisible: Number(old[0].n), eventsVisible: Number(events[0].n) };
        throw new InjectedFault('injected fault after the replacement event was written');
      }
    };

    await expect(runCensusReplacementUnits(connectionManager, target(jobID), owner, faulting)).rejects.toBeInstanceOf(InjectedFault);

    console.log(
      `[641 real CM rollback] inside=${JSON.stringify(seenInsideTransaction)} oldRowsLeft=${await oldRowsLeft()} events=${await eventCount(jobID)} summaries=${await replacementSummaryRows()}`
    );
    expect(seenInsideTransaction, 'positive control: inside the transaction the deletes and the event are both visible').toEqual({
      oldRowsVisible: 0,
      eventsVisible: 1
    });
    expect(await oldRowsLeft(), 'the old census is intact').toBe(OLD_CENSUS.length);
    expect(await eventCount(jobID), 'no event survives').toBe(0);
    expect(await replacementSummaryRows(), 'no changelog summary survives').toBe(0);
    await expect(cancelUploadBackgroundJob(catalogPool, jobID, TEST_USER), 'nothing was deleted, so Cancel is accepted').resolves.toBe('cancel_requested');
  });

  it('answers a Cancel that arrives while the first window is open as busy after its tries, delays the worker heartbeat, and refuses after the commit', async () => {
    const jobID = await runningJob();
    let windowOpen!: () => void;
    const windowIsOpen = new Promise<void>(resolve => (windowOpen = resolve));
    let closeWindow!: () => void;
    const windowMayClose = new Promise<void>(resolve => (closeWindow = resolve));
    const holding: CensusReplacementGuard = {
      checkBeforeUnit: guardFor(jobID).checkBeforeUnit,
      markStarted: async tx => {
        await guardFor(jobID).markStarted(tx);
        windowOpen();
        await windowMayClose;
      }
    };
    const run = runCensusReplacementUnits(connectionManager, target(jobID), owner, holding);
    run.catch(() => undefined);
    try {
      await Promise.race([windowIsOpen, run.then(() => Promise.reject(new Error('the run ended before the guard marked a window')))]);
      const startedAt = Date.now();
      const busy = await cancelUploadBackgroundJob(catalogPool, jobID, TEST_USER).then(
        () => null,
        (error: unknown) => error
      );
      const cancelMs = Date.now() - startedAt;
      const heartbeat = heartbeatBackgroundJob(catalogPool, jobID, WORKER_ID);
      const heartbeatSettledWhileOpen = await settledWithin(heartbeat, LOCK_WAIT_OBSERVATION_MS);
      closeWindow();
      await run;
      console.log(`[641 real CM window] busy=${(busy as Error | null)?.name} cancelMs=${cancelMs} heartbeatSettledWhileOpen=${heartbeatSettledWhileOpen}`);
      expect(busy, 'a Cancel that meets the open window is not applied').toBeInstanceOf(UploadJobBusyError);
      expect(cancelMs, 'Cancel tries again for about a second and does not wait for the window').toBeGreaterThanOrEqual(BUSY_RETRY_MIN_MS);
      expect(cancelMs).toBeLessThan(BUSY_ANSWER_MAX_MS);
      expect(heartbeatSettledWhileOpen, 'the worker heartbeat queues behind the window').toBe(false);
      expect(await heartbeat, 'and is accepted once the window commits').toBe(true);
      await expect(cancelUploadBackgroundJob(catalogPool, jobID, TEST_USER)).rejects.toBeInstanceOf(UploadJobCancelRefusedError);
    } finally {
      closeWindow();
      await run.catch(() => undefined);
    }
  });

  it('stops the replacement before it deletes when a Cancel was accepted first', async () => {
    const jobID = await runningJob();
    await expect(cancelUploadBackgroundJob(catalogPool, jobID, TEST_USER)).resolves.toBe('cancel_requested');

    await expect(runCensusReplacementUnits(connectionManager, target(jobID), owner, guardFor(jobID))).rejects.toBeInstanceOf(
      CancelRequestedBeforeReplacementError
    );

    expect(await oldRowsLeft()).toBe(OLD_CENSUS.length);
    expect(await eventCount(jobID)).toBe(0);
  });

  it('keeps the connection usable for the next transaction after the guard stopped one', async () => {
    const jobID = await runningJob();
    await cancelUploadBackgroundJob(catalogPool, jobID, TEST_USER);
    await expect(runCensusReplacementUnits(connectionManager, target(jobID), owner, guardFor(jobID))).rejects.toBeInstanceOf(
      CancelRequestedBeforeReplacementError
    );

    const rows = (await connectionManager.executeQuery(`SELECT COUNT(*) AS n FROM \`${schema}\`.coremeasurements`)) as RowDataPacket[];

    expect(Number(rows[0].n), 'a fresh ConnectionManager query still reads the site schema').toBe(OLD_CENSUS.length);
  });

  it('does not retry a deadlock inside the replacement callback, and the next attempt takes the guard again and commits one event with the deletes', async () => {
    const jobID = await runningJob();
    const guard = guardFor(jobID);
    let checks = 0;
    const counting: CensusReplacementGuard = {
      checkBeforeUnit: async tx => {
        checks += 1;
        await guard.checkBeforeUnit(tx);
      },
      markStarted: guard.markStarted
    };
    const rival: PoolConnection = await catalogPool.getConnection();
    let attempt: ReturnType<typeof runCensusReplacementUnits> | null = null;
    let rivalWrite: Promise<unknown> | null = null;
    try {
      await rival.beginTransaction();
      await rival.query(`UPDATE \`${schema}\`.coremeasurements SET MeasuredDBH = MeasuredDBH + 1 WHERE CoreMeasurementID IN (?)`, [oldCoreMeasurementIDs]);
      attempt = runCensusReplacementUnits(connectionManager, target(jobID), owner, counting);
      const attemptOutcome = attempt.then(
        () => null,
        (error: unknown) => error
      );
      await waitUntilATransactionWaitsForALock(attemptOutcome, rival);
      rivalWrite = rival.query(`UPDATE catalog.background_jobs SET Phase = Phase WHERE JobID = ?`, [jobID]);
      const attemptEnded = await settledWithin(attemptOutcome, DEADLOCK_RESOLUTION_MS);
      expect(attemptEnded, 'the rival write and the callback wait for each other, so InnoDB rolls the callback back at once').toBe(true);
      const failure = await attemptOutcome;
      await rivalWrite;

      expect((failure as { errno?: number } | null)?.errno, 'the callback was chosen as the deadlock victim').toBe(ER_LOCK_DEADLOCK);
      expect(checks, 'the transaction layer retries a failed BEGIN, not a deadlocked callback: the guard ran once').toBe(1);
      expect(await oldRowsLeft(), 'the deadlocked transaction rolled its deletes back').toBe(OLD_CENSUS.length);
      expect(await eventCount(jobID), 'and its event').toBe(0);
    } finally {
      try {
        await endTransactionAndRelease(rival);
      } finally {
        await Promise.allSettled([attempt, rivalWrite]);
      }
    }

    const next = await runCensusReplacementUnits(connectionManager, target(jobID), owner, counting);

    expect(checks, 'the next attempt reacquired the guard').toBe(2);
    expect(next.deletedRows).toBe(OLD_CENSUS.length);
    expect(await oldRowsLeft()).toBe(0);
    expect(await eventCount(jobID), 'exactly one event, committed with the deletes').toBe(1);
  });
});
