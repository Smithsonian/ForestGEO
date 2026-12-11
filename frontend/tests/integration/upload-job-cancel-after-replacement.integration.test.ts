/**
 * #641: Cancel is refused once a background Clean Re-Upload has started replacing the census. Drives the real repository and the real
 * POST /api/uploadjobs/[jobId] route (and, for the controls, the real worker) on local MySQL, with a single-connection ConnectionManager.
 *
 * What these checks prove: a Cancel after a job's census_replacement_started event is refused, and a Cancel never waits for a lock the
 * worker or another Cancel holds. Whether the worker writes that event is checked in the guard tests that sit beside these.
 *
 * Like the other suites that clear catalog.background_jobs, background_job_files and background_job_events, this file wipes the three
 * tables unscoped in beforeEach, and the INSERT-failure triggers of the repository suite are table-wide. They are safe because
 * integration files run only under the machine-wide lock (docs/relay-integration.sh), one fork at a time, and the sweeper cases scan
 * every job. The suite that runs on the real ConnectionManager scopes its deletes to its own schema.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mysql, { type Connection, type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import { NextRequest } from 'next/server';
import { cleanupTestMeasurements, insertDirectMeasurements, setupTestDatabase, teardownTestDatabase, type TestData } from '../setup/local-db-setup';

const TEST_DB_HOST = process.env.TEST_DB_HOST || 'localhost';
if (!['localhost', '127.0.0.1', '::1'].includes(TEST_DB_HOST)) {
  throw new Error(`REFUSING TO RUN: TEST_DB_HOST="${TEST_DB_HOST}" is not local; this suite drops schemas and clears catalog.background_jobs.`);
}

const TRANSACTION_ID_PREFIX = 'issue-641-tx-';

const sharedState = vi.hoisted(() => ({
  connection: null as import('mysql2/promise').Connection | null,
  activeTransactionID: null as string | null,
  transactionCounter: 0,
  heldLocks: new Set<string>(),
  catalogPool: null as import('mysql2/promise').Pool | null,
  onSchemaQuery: null as null | ((query: string, params: unknown[]) => Promise<void> | void),
  statementLog: [] as string[],
  onJobStatusWrite: null as null | ((update: { eventType?: string; eventMessage?: string }) => Promise<void> | void),
  session: null as null | Record<string, unknown>
}));

vi.mock('@/lib/db/connectionmanager', () => {
  const releaseLocks = async () => {
    for (const name of sharedState.heldLocks) await sharedState.connection!.query('SELECT RELEASE_LOCK(?)', [name]);
    sharedState.heldLocks.clear();
  };
  const manager = {
    executeQuery: async (query: string, params?: unknown[], transactionID?: string) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (transactionID && transactionID !== sharedState.activeTransactionID) {
        throw new Error(`ConnectionManager mock: transactionID mismatch (got "${transactionID}", active "${sharedState.activeTransactionID}")`);
      }
      sharedState.statementLog.push(query);
      if (sharedState.onSchemaQuery) await sharedState.onSchemaQuery(query, (params as unknown[]) ?? []);
      const [rows] = await sharedState.connection.query(query, (params as unknown[]) ?? []);
      return rows;
    },
    beginTransaction: async () => {
      if (sharedState.activeTransactionID) throw new Error('ConnectionManager mock: transaction already active');
      await sharedState.connection!.beginTransaction();
      sharedState.transactionCounter += 1;
      sharedState.activeTransactionID = `${TRANSACTION_ID_PREFIX}${sharedState.transactionCounter}`;
      return sharedState.activeTransactionID;
    },
    commitTransaction: async (transactionID: string) => {
      if (transactionID !== sharedState.activeTransactionID) throw new Error('ConnectionManager mock: commit transactionID mismatch');
      await sharedState.connection!.commit();
      await releaseLocks();
      sharedState.activeTransactionID = null;
    },
    rollbackTransaction: async (transactionID: string) => {
      if (transactionID !== sharedState.activeTransactionID) throw new Error('ConnectionManager mock: rollback transactionID mismatch');
      await sharedState.connection!.rollback();
      await releaseLocks();
      sharedState.activeTransactionID = null;
    },
    withTransaction: async <T>(fn: (tx: { query: (sql: string, params?: unknown[]) => Promise<unknown>; readonly id: string }) => Promise<T>): Promise<T> => {
      const id = await manager.beginTransaction();
      try {
        const result = await fn({ id, query: (sql: string, params?: unknown[]) => manager.executeQuery(sql, params, id) });
        await manager.commitTransaction(id);
        return result;
      } catch (error) {
        await manager.rollbackTransaction(id);
        throw error;
      }
    },
    acquireApplicationLock: async (lockName: string, transactionID: string, timeoutMs: number) => {
      if (transactionID !== sharedState.activeTransactionID) throw new Error('Unknown lock transaction');
      if (sharedState.heldLocks.has(lockName)) return true;
      const [rows] = await sharedState.connection!.query<import('mysql2/promise').RowDataPacket[]>('SELECT GET_LOCK(?, ?) as acquired', [
        lockName,
        Math.ceil(timeoutMs / 1000)
      ]);
      const acquired = rows[0]?.acquired === 1;
      if (acquired) sharedState.heldLocks.add(lockName);
      return acquired;
    },
    cleanupStaleTransactions: async () => undefined,
    closeConnection: async () => undefined
  };
  return { default: { getInstance: () => manager } };
});

vi.mock('@/lib/db/poolmonitorsingleton', () => ({
  getPoolMonitorInstance: () => {
    if (!sharedState.catalogPool) throw new Error('Test catalog pool not initialized');
    const pool = sharedState.catalogPool;
    return { pool, getUsablePool: async () => pool, getConnection: () => pool.getConnection(), signalActivity: () => undefined };
  }
}));

vi.mock('@/ailogger', () => ({
  default: {
    info: (msg: string) => console.log(`[ailogger.info] ${msg}`),
    warn: (msg: string) => console.log(`[ailogger.warn] ${msg}`),
    error: (msg: string) => console.log(`[ailogger.error] ${msg}`)
  }
}));

vi.mock('@/auth', () => ({ auth: async () => sharedState.session }));

vi.mock('@/lib/background-jobs/repository', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/background-jobs/repository')>();
  return {
    ...actual,
    setBackgroundJobStatus: async (...args: Parameters<typeof actual.setBackgroundJobStatus>) => {
      await sharedState.onJobStatusWrite?.(args[3]);
      await actual.setBackgroundJobStatus(...args);
    }
  };
});

import { applyCatalogMigrationsForTests } from '../setup/catalog-migrations';
import { seedCatalogTables } from './admin-provision/_shared';
import { testDbServerOptions } from '../setup/test-db-connection';
import { createUploadBackgroundJob, getBackgroundJob, heartbeatBackgroundJob } from '@/lib/background-jobs/repository';
import { runJobIfClaimable, type WorkerDeps } from '@/lib/background-jobs/worker';
import type { BackgroundJobFileRecord } from '@/lib/background-jobs/types';
import { ensureUploadSessionsTable } from '@/config/uploadsessiontracker';
import { findInterruptedUpload } from '@/lib/uploads/interrupted-upload';
import { INTERRUPTED_UPLOAD_STATUS } from '@/lib/uploads/interrupted-upload-result';
import { FormType, SourceFormat } from '@/config/macros/formdetails';
import { UploadMode } from '@/config/uploadmodes';
import { HTTPResponses } from '@/config/macros';
import ConnectionManager from '@/lib/db/connectionmanager';
import { POST as postUploadJobAction } from '@/app/api/uploadjobs/[jobId]/route';

const TEST_USER = 'issue-641@forestgeo.test';
const BLOB_CONTAINER = 'issue-641-container';
const FILE1_NAME = 'clean-reupload-one.csv';
const FILE2_NAME = 'clean-reupload-two.csv';
const CSV_HEADER = 'tag,stemtag,spcode,quadrat,lx,ly,dbh,hom,date,codes';
const MEASUREMENT_DATE = '2024-03-15';
const FILE1_VALID_ROW_COUNT = 5;
const FILE1_CSV = [
  CSV_HEADER,
  `N1001,1,ACERRU,Q01,1.5,2.5,10.5,1.3,${MEASUREMENT_DATE},A`,
  `N1002,1,QUERCO,Q01,3.5,4.5,20.4,1.3,${MEASUREMENT_DATE},A`,
  `N1003,1,PINUST,Q02,5.5,6.5,30.1,1.3,${MEASUREMENT_DATE},A`,
  `N1004,1,FAGUGR,Q02,7.5,8.5,15.2,1.3,${MEASUREMENT_DATE},A`,
  `N1005,1,BETUAL,Q03,9.5,0.5,25.8,1.3,${MEASUREMENT_DATE},A`
].join('\n');
const FILE2_VALID_ROW_COUNT = 4;
const FILE2_CSV = [
  CSV_HEADER,
  `N2001,1,ACERRU,Q01,0.5,1.5,12.5,1.3,${MEASUREMENT_DATE},A`,
  `N2002,1,QUERCO,Q02,2.5,9.5,22.4,1.3,${MEASUREMENT_DATE},A`,
  `N2003,1,PINUST,Q03,4.5,7.5,32.1,1.3,${MEASUREMENT_DATE},A`,
  `N2004,1,FAGUGR,Q01,6.5,5.5,17.2,1.3,${MEASUREMENT_DATE},A`
].join('\n');
const FIXTURE_TEXTS: Record<string, string> = { [FILE1_NAME]: FILE1_CSV, [FILE2_NAME]: FILE2_CSV };
const OLD_CENSUS = [
  { treeTag: 'OLD-1', stemTag: '1', speciesCode: 'ACERRU', quadratName: 'Q01', x: 1.1, y: 1.1, dbh: 11.25, hom: 1.3, date: MEASUREMENT_DATE },
  { treeTag: 'OLD-2', stemTag: '1', speciesCode: 'QUERCO', quadratName: 'Q02', x: 2.2, y: 2.2, dbh: 22.5, hom: 1.3, date: MEASUREMENT_DATE },
  { treeTag: 'OLD-3', stemTag: '1', speciesCode: 'PINUST', quadratName: 'Q03', x: 3.3, y: 3.3, dbh: 33.75, hom: 1.3, date: MEASUREMENT_DATE },
  { treeTag: 'OLD-4', stemTag: '1', speciesCode: 'FAGUGR', quadratName: 'Q01', x: 4.4, y: 4.4, dbh: 14.5, hom: 1.3, date: MEASUREMENT_DATE },
  { treeTag: 'OLD-5', stemTag: '1', speciesCode: 'BETUAL', quadratName: 'Q02', x: 5.5, y: 5.5, dbh: 15.5, hom: 1.3, date: MEASUREMENT_DATE }
];

const BUSY_MESSAGE = "Your cancellation request wasn't applied. Try Cancel again in a few seconds.";
const REFUSED_MESSAGE = 'The old census is being replaced, so this upload can no longer be cancelled. It must finish.';
/** An answer or a write that did not queue behind a lock the test still holds. */
const PROMPT_MS = 500;
/** Cancel starts over on a busy lock for a retry budget of about a second; the upper bound is a local sanity check, not a promised response time. */
const BUSY_RETRY_MIN_MS = 900;
const BUSY_ANSWER_MAX_MS = 2_000;
/** The pause between two tries (a requirement of the plan, not read from the code under test). */
const RETRY_PAUSE_MS = 25;
/** A probe that finds the pooled connection free during a pause settles far sooner than the pause ends. */
const MIN_PAUSES_PROBED = 5;
/** Long enough for several of Cancel's tries (and their pauses) to have failed, short of the budget. */
const HOLD_RELEASED_AFTER_MS = 200;
const HEARTBEAT_SAMPLES = 5;
const HEARTBEAT_SAMPLE_GAP_MS = 100;
const CANCEL_REFUSED_CODE = 'CENSUS_REPLACEMENT_STARTED';
const UPLOAD_JOB_BUSY_CODE = 'UPLOAD_JOB_BUSY';
const STATE_CONFLICT_MESSAGE = 'Upload job cannot be cancelled from its current state';
const REPLACEMENT_STARTED_EVENT = 'census_replacement_started';
const MISSING_JOB_ID = 987654321;
/** How long a request must stay unsettled to count as waiting on a lock. */
const LOCK_WAIT_OBSERVATION_MS = 1_500;
const PROBE_WORKER_ID = 'probe-worker';
/** Lock-wait length of the cancel pool in the insert-waits-then-succeeds check; far beyond RELEASE_NEIGHBOUR_AFTER_MS. */
const LONG_LOCK_WAIT_SECONDS = 5;
const RELEASE_NEIGHBOUR_AFTER_MS = 400;

function settledWithin<T>(promise: Promise<T>, ms: number): Promise<boolean> {
  return Promise.race([
    promise.then(
      () => true,
      () => true
    ),
    new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))
  ]);
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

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

describe('cancel after the census replacement started (#641)', () => {
  let connection: Connection;
  let testData: TestData;
  let config: { database: string };
  let schema: string;
  let plotID: number;
  let censusID: number;
  let catalogPool: Pool;
  let oldCoreMeasurementIDs: number[];
  const cm = () => ConnectionManager.getInstance();

  beforeAll(async () => {
    const setup = await setupTestDatabase();
    connection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    schema = setup.config.database;
    plotID = testData.plots[0].plotID;
    censusID = testData.census[0].censusID;
    sharedState.connection = connection;
    // ConnectionManager runs every site transaction under READ COMMITTED (connectionmanager.ts:360); the mock connection does too.
    await connection.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
    catalogPool = mysql.createPool({ ...testDbServerOptions(), connectionLimit: 8 });
    sharedState.catalogPool = catalogPool;
    await seedCatalogTables(catalogPool);
    await applyCatalogMigrationsForTests();
    await catalogPool.query(`DELETE FROM catalog.sites WHERE SchemaName = ?`, [schema]);
    await catalogPool.query(
      `INSERT INTO catalog.sites (SiteName, SchemaName, SQDimX, SQDimY, DefaultUOMDBH, DefaultUOMHOM, DoubleDataEntry)
       VALUES ('Issue 641 Test Site', ?, 20, 20, 'cm', 'm', 0)`,
      [schema]
    );
    await ensureUploadSessionsTable(schema);
    sharedState.session = { user: { email: TEST_USER, name: TEST_USER, userStatus: 'field crew', sites: [{ schemaName: schema }] } };
  }, 120000);

  afterAll(async () => {
    sharedState.catalogPool = null;
    if (catalogPool) {
      await catalogPool.query(`DELETE FROM catalog.background_jobs WHERE SchemaName = ?`, [schema]);
      await catalogPool.query(`DELETE FROM catalog.sites WHERE SchemaName = ?`, [schema]);
      await catalogPool.end();
    }
    sharedState.connection = null;
    await teardownTestDatabase(connection, config);
  });

  beforeEach(async () => {
    sharedState.onSchemaQuery = null;
    sharedState.onJobStatusWrite = null;
    sharedState.statementLog = [];
    sharedState.catalogPool = catalogPool;
    if (sharedState.activeTransactionID) {
      await connection.rollback();
      sharedState.activeTransactionID = null;
    }
    await cleanupTestMeasurements(connection, testData, { additionalTables: ['unifiedchangelog', 'upload_sessions', 'validation_runs'] });
    await catalogPool.query(`DELETE FROM catalog.background_job_events`);
    await catalogPool.query(`DELETE FROM catalog.background_job_files`);
    await catalogPool.query(`DELETE FROM catalog.background_jobs`);
    ({ coreMeasurementIDs: oldCoreMeasurementIDs } = await insertDirectMeasurements(connection, testData, censusID, OLD_CENSUS));
  });

  afterEach(() => {
    sharedState.onSchemaQuery = null;
    sharedState.onJobStatusWrite = null;
  });

  async function createJob(fileNames: string[], uploadMode: UploadMode = UploadMode.CLEAN_REUPLOAD): Promise<number> {
    const job = await createUploadBackgroundJob(
      catalogPool,
      {
        schema,
        plotID,
        censusID,
        uploadMode,
        sourceFormat: SourceFormat.csv,
        formType: FormType.measurements,
        payload: { selectedDelimiters: Object.fromEntries(fileNames.map(name => [name, ','])) },
        files: fileNames.map(fileName => ({ fileName, blobContainer: BLOB_CONTAINER, blobName: `uploads/${fileName}`, expectedRows: null }))
      },
      TEST_USER
    );
    return job.jobID;
  }

  const fixtureDeps: WorkerDeps = {
    fetchFileText: async (file: BackgroundJobFileRecord) => {
      const text = FIXTURE_TEXTS[file.fileName];
      if (text === undefined) throw new Error(`no fixture text for ${file.fileName}`);
      return text;
    }
  };

  /** The route as Next.js serves it: an error the route does not map reaches the framework as a 500. */
  async function pressCancel(jobID: number): Promise<{ status: number; body: Record<string, unknown> }> {
    const request = new NextRequest(`http://localhost/api/uploadjobs/${jobID}?schema=${schema}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cancel' })
    });
    try {
      const response = await postUploadJobAction(request, { params: Promise.resolve({ jobId: String(jobID) }) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    } catch (error) {
      return { status: HTTPResponses.INTERNAL_SERVER_ERROR, body: { thrown: error instanceof Error ? error.message : String(error) } };
    }
  }

  async function newRowsByFile(): Promise<Record<string, number>> {
    const [byFile] = await connection.query<RowDataPacket[]>(
      `SELECT UploadFileID AS fileID, COUNT(*) AS n FROM coremeasurements WHERE CensusID = ? AND StemGUID IS NOT NULL AND UploadFileID <> '' AND CoreMeasurementID NOT IN (?) GROUP BY UploadFileID`,
      [censusID, oldCoreMeasurementIDs]
    );
    return Object.fromEntries(byFile.map(row => [String(row.fileID), Number(row.n)]));
  }

  async function countEventsOfType(jobID: number, eventType: string): Promise<number> {
    const [rows] = await catalogPool.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM catalog.background_job_events WHERE JobID = ? AND EventType = ?`, [
      jobID,
      eventType
    ]);
    return Number(rows[0].n);
  }

  async function eventTypesOf(jobID: number): Promise<string[]> {
    const [rows] = await catalogPool.query<RowDataPacket[]>(`SELECT EventType FROM catalog.background_job_events WHERE JobID = ? ORDER BY EventID`, [jobID]);
    return rows.map(row => String(row.EventType));
  }

  async function jobRow(jobID: number): Promise<{ status: string; workerID: string | null }> {
    const [rows] = await catalogPool.query<RowDataPacket[]>(`SELECT Status, WorkerID FROM catalog.background_jobs WHERE JobID = ?`, [jobID]);
    return { status: String(rows[0].Status), workerID: rows[0].WorkerID ?? null };
  }

  async function writeReplacementEvent(jobID: number, uploadSessionID = 'seeded-session'): Promise<void> {
    await catalogPool.query(`INSERT INTO catalog.background_job_events (JobID, EventType, Message, Details) VALUES (?, ?, 'seeded', ?)`, [
      jobID,
      REPLACEMENT_STARTED_EVENT,
      JSON.stringify({ attemptID: PROBE_WORKER_ID, uploadSessionID })
    ]);
  }

  async function jobWithStatus(status: string, heartbeatAgeSeconds = 0): Promise<number> {
    const jobID = await createJob([FILE1_NAME]);
    await catalogPool.query(`UPDATE catalog.background_jobs SET Status = ?, WorkerID = ?, WorkerHeartbeatAt = NOW() - INTERVAL ? SECOND WHERE JobID = ?`, [
      status,
      status === 'queued' ? null : PROBE_WORKER_ID,
      heartbeatAgeSeconds,
      jobID
    ]);
    return jobID;
  }

  it('C0 (control): an uncancelled Clean Re-Upload completes and leaves no notice', async () => {
    const jobID = await createJob([FILE1_NAME, FILE2_NAME]);
    await runJobIfClaimable(jobID, fixtureDeps);
    expect((await getBackgroundJob(catalogPool, jobID))!.status).toBe('completed');
    expect(await newRowsByFile()).toEqual({ [FILE1_NAME]: FILE1_VALID_ROW_COUNT, [FILE2_NAME]: FILE2_VALID_ROW_COUNT });
    expect(await findInterruptedUpload(cm(), schema, plotID, censusID)).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.none });
  }, 180000);

  describe('the route answers a cancel from the locked evidence', () => {
    it.each(['queued', 'running', 'waiting_retry'])(
      'refuses a %s job that has the census_replacement_started event, and writes nothing',
      async status => {
        const jobID = await jobWithStatus(status);
        await writeReplacementEvent(jobID);

        const response = await pressCancel(jobID);

        expect(response, 'a cancel after the replacement started must be refused').toEqual({
          status: HTTPResponses.CONFLICT,
          body: { error: REFUSED_MESSAGE, code: CANCEL_REFUSED_CODE }
        });
        expect((await jobRow(jobID)).status).toBe(status);
        expect(await countEventsOfType(jobID, 'cancel_requested')).toBe(0);
        expect(await countEventsOfType(jobID, 'cancelled')).toBe(0);
      },
      60000
    );

    it('still cancels a queued job and a running job that have no event', async () => {
      const queued = await jobWithStatus('queued');
      const running = await jobWithStatus('running');

      expect(await pressCancel(queued)).toEqual({ status: HTTPResponses.OK, body: { success: true } });
      expect(await pressCancel(running)).toEqual({ status: HTTPResponses.OK, body: { success: true, pending: true } });
      expect([(await jobRow(queued)).status, (await jobRow(running)).status]).toEqual(['cancelled', 'cancel_requested']);
    }, 60000);

    it('N1a: a cancel that meets another uncommitted cancel gets 423 (never the 409 state conflict); repeated after the first commits, it gets pending', async () => {
      const jobID = await jobWithStatus('running');
      const first = await catalogPool.getConnection();
      try {
        await first.beginTransaction();
        await first.query(`SELECT Status FROM catalog.background_jobs WHERE JobID = ? FOR UPDATE`, [jobID]);
        await first.query(`UPDATE catalog.background_jobs SET Status = 'cancel_requested' WHERE JobID = ?`, [jobID]);
        const second = pressCancel(jobID);
        const settledWhileFirstOpen = await settledWithin(second, LOCK_WAIT_OBSERVATION_MS);
        await first.commit();
        const secondResponse = await second;
        const repeat = await pressCancel(jobID);
        expect(secondResponse.status, 'the overlapping cancel is busy, not "cannot be cancelled"').toBe(HTTPResponses.LOCKED);
        expect(settledWhileFirstOpen).toBe(true);
        expect(repeat).toMatchObject({ status: HTTPResponses.OK, body: { success: true, pending: true } });
        expect((await jobRow(jobID)).status).toBe('cancel_requested');
      } finally {
        await endTransactionAndRelease(first);
      }
    }, 60000);

    it('N1b: two cancels in a row on a running job both answer pending, with one cancel_requested event', async () => {
      const jobID = await jobWithStatus('running');

      const responses = [await pressCancel(jobID), await pressCancel(jobID)];

      expect(responses.map(response => [response.status, response.body])).toEqual([
        [HTTPResponses.OK, { success: true, pending: true }],
        [HTTPResponses.OK, { success: true, pending: true }]
      ]);
      expect(await countEventsOfType(jobID, 'cancel_requested')).toBe(1);
    }, 60000);

    it('N1c: a terminal job that has the replacement event gets the existing state conflict, not CENSUS_REPLACEMENT_STARTED', async () => {
      const jobID = await jobWithStatus('queued');
      await catalogPool.query(`UPDATE catalog.background_jobs SET Status = 'completed', Phase = 'completed', FinishedAt = NOW() WHERE JobID = ?`, [jobID]);
      await writeReplacementEvent(jobID, 'n1c-session');

      expect(await pressCancel(jobID)).toEqual({ status: HTTPResponses.CONFLICT, body: { error: STATE_CONFLICT_MESSAGE } });
    }, 60000);

    it('answers 404 for a job that does not exist, and writes nothing', async () => {
      const response = await pressCancel(MISSING_JOB_ID);

      expect(response).toEqual({ status: HTTPResponses.NOT_FOUND, body: { error: 'Upload job not found' } });
    }, 60000);
  });

  describe('the cancel starts over on a busy lock and holds nothing while it waits', () => {
    /** A cancel pool whose lock waits last `seconds`, so a wait is measurable and the test ends. */
    async function poolWithLockWait(seconds: number): Promise<Pool> {
      const pool = mysql.createPool({ ...testDbServerOptions(), connectionLimit: 1 });
      const connectionWithWait = await pool.getConnection();
      await connectionWithWait.query('SET SESSION innodb_lock_wait_timeout = ?', [seconds]);
      connectionWithWait.release();
      return pool;
    }

    it("N2b (evidence locked, 3572): another transaction holds this job's event row; Cancel keeps trying for about a second, answers 423, and the worker heartbeat is accepted between its tries", async () => {
      const jobID = await jobWithStatus('running');
      const blocker = await catalogPool.getConnection();
      const cancelPool = await poolWithLockWait(3);
      try {
        await blocker.beginTransaction();
        await blocker.query(`DELETE FROM catalog.background_job_events WHERE JobID = ?`, [jobID]);
        sharedState.catalogPool = cancelPool;
        const startedAt = Date.now();
        const cancelling = pressCancel(jobID).then(response => ({ response, ms: Date.now() - startedAt }));
        const heartbeats: Array<{ accepted: boolean; ms: number; cancelStillTrying: boolean }> = [];
        for (let sample = 0; sample < HEARTBEAT_SAMPLES; sample++) {
          await sleep(HEARTBEAT_SAMPLE_GAP_MS);
          const heartbeatStartedAt = Date.now();
          const accepted = await heartbeatBackgroundJob(catalogPool, jobID, PROBE_WORKER_ID);
          heartbeats.push({ accepted, ms: Date.now() - heartbeatStartedAt, cancelStillTrying: !(await settledWithin(cancelling, 0)) });
        }
        const cancel = await cancelling;
        sharedState.catalogPool = catalogPool;
        const cancelRequestedEvents = await countEventsOfType(jobID, 'cancel_requested');
        expect(
          heartbeats.map(heartbeat => heartbeat.cancelStillTrying),
          'the heartbeats ran while Cancel was still trying'
        ).toEqual(Array(HEARTBEAT_SAMPLES).fill(true));
        expect(heartbeats.map(heartbeat => heartbeat.accepted)).toEqual(Array(HEARTBEAT_SAMPLES).fill(true));
        expect(Math.max(...heartbeats.map(heartbeat => heartbeat.ms)), 'the worker heartbeat does not queue behind the cancel').toBeLessThan(PROMPT_MS);
        expect(cancel.response).toEqual({ status: HTTPResponses.LOCKED, body: { error: BUSY_MESSAGE, code: UPLOAD_JOB_BUSY_CODE } });
        expect(cancel.ms, 'the evidence read does not wait, and Cancel tries again for about a second').toBeGreaterThanOrEqual(BUSY_RETRY_MIN_MS);
        expect(cancel.ms).toBeLessThan(BUSY_ANSWER_MAX_MS);
        expect(cancelRequestedEvents).toBe(0);
        expect((await jobRow(jobID)).status).toBe('running');
      } finally {
        sharedState.catalogPool = catalogPool;
        await endTransactionAndRelease(blocker);
        await cancelPool.end();
      }
    }, 60000);

    /**
     * Another transaction holds the job row, as a worker's progress write or heartbeat does for a moment. The holder's connection is
     * acquired under the cleanup, and whatever the body leaves running (it hands each Cancel to `track`) is joined in the outer `finally`
     * after the holder is released, even when an observation or a holder write fails.
     */
    async function withJobRowHeld(
      jobID: number,
      body: (holder: PoolConnection, track: <T>(started: Promise<T>) => Promise<T>) => Promise<void>
    ): Promise<void> {
      const started: Promise<unknown>[] = [];
      let holder: PoolConnection | undefined;
      try {
        holder = await catalogPool.getConnection();
        await holder.beginTransaction();
        await holder.query(`SELECT Status FROM catalog.background_jobs WHERE JobID = ? FOR UPDATE`, [jobID]);
        await body(holder, promise => {
          started.push(promise);
          return promise;
        });
      } finally {
        try {
          if (holder) await endTransactionAndRelease(holder);
        } finally {
          await Promise.allSettled(started);
        }
      }
    }

    it('N3a: a holder that lets go within the budget does not turn the cancel away; it is accepted, with one cancel event', async () => {
      const jobID = await jobWithStatus('running');
      await withJobRowHeld(jobID, async (holder, track) => {
        const cancelling = track(pressCancel(jobID));
        await sleep(HOLD_RELEASED_AFTER_MS);
        const answeredWhileHeld = await settledWithin(cancelling, 0);
        await holder.rollback();
        const response = await cancelling;

        expect(answeredWhileHeld, 'Cancel keeps trying while the row is held').toBe(false);
        expect(response).toEqual({ status: HTTPResponses.OK, body: { success: true, pending: true } });
        expect(await countEventsOfType(jobID, 'cancel_requested')).toBe(1);
        expect((await jobRow(jobID)).status).toBe('cancel_requested');
      });
    }, 60000);

    it('N3b: a holder that outlasts the retry budget gets 423 after about a second, and nothing is written', async () => {
      const jobID = await jobWithStatus('running');
      await withJobRowHeld(jobID, async (holder, track) => {
        const startedAt = Date.now();
        const cancelling = track(pressCancel(jobID).then(response => ({ response, ms: Date.now() - startedAt })));
        const answeredWhileHeld = await settledWithin(cancelling, BUSY_ANSWER_MAX_MS);
        const whileHeld = { status: (await jobRow(jobID)).status, cancelRequestedEvents: await countEventsOfType(jobID, 'cancel_requested') };
        await holder.rollback();
        const cancel = await cancelling;

        expect(answeredWhileHeld, 'the busy answer arrives within the local two second bound').toBe(true);
        expect(cancel.response).toEqual({ status: HTTPResponses.LOCKED, body: { error: BUSY_MESSAGE, code: UPLOAD_JOB_BUSY_CODE } });
        expect(cancel.ms, 'Cancel tried again for about a second before it gave up').toBeGreaterThanOrEqual(BUSY_RETRY_MIN_MS);
        expect(cancel.ms).toBeLessThan(BUSY_ANSWER_MAX_MS);
        expect(whileHeld).toEqual({ status: 'running', cancelRequestedEvents: 0 });
        expect(await countEventsOfType(jobID, 'cancel_requested')).toBe(0);
      });
    }, 60000);

    it('N3c: a replacement that commits while Cancel is between tries gets the 409, and Cancel writes nothing', async () => {
      const jobID = await jobWithStatus('running');
      await withJobRowHeld(jobID, async (holder, track) => {
        const cancelling = track(pressCancel(jobID));
        await sleep(HOLD_RELEASED_AFTER_MS);
        await holder.query(`INSERT INTO catalog.background_job_events (JobID, EventType, Message, Details) VALUES (?, ?, 'seeded', ?)`, [
          jobID,
          REPLACEMENT_STARTED_EVENT,
          JSON.stringify({ attemptID: PROBE_WORKER_ID, uploadSessionID: 'n3c-session' })
        ]);
        await holder.commit();
        const response = await cancelling;

        expect(response).toEqual({ status: HTTPResponses.CONFLICT, body: { error: REFUSED_MESSAGE, code: CANCEL_REFUSED_CODE } });
        expect(await countEventsOfType(jobID, 'cancel_requested')).toBe(0);
        expect((await jobRow(jobID)).status).toBe('running');
      });
    }, 60000);

    it('N3d: another Cancel commits between two tries; this one answers pending too, with exactly one cancel_requested event and no second write', async () => {
      const jobID = await jobWithStatus('running');
      const eventsBefore = await eventTypesOf(jobID);
      await withJobRowHeld(jobID, async (holder, track) => {
        const cancelling = track(pressCancel(jobID));
        await sleep(HOLD_RELEASED_AFTER_MS);
        await holder.query(`UPDATE catalog.background_jobs SET Status = 'cancel_requested' WHERE JobID = ?`, [jobID]);
        await holder.query(`INSERT INTO catalog.background_job_events (JobID, EventType, Message, Details) VALUES (?, 'cancel_requested', 'other cancel', ?)`, [
          jobID,
          JSON.stringify({ requestedBy: 'other-cancel@forestgeo.test' })
        ]);
        await holder.commit();
        const response = await cancelling;

        expect(response).toEqual({ status: HTTPResponses.OK, body: { success: true, pending: true } });
        expect(await eventTypesOf(jobID), "the only new event is the other Cancel's").toEqual([...eventsBefore, 'cancel_requested']);
        expect((await jobRow(jobID)).status).toBe('cancel_requested');
      });
    }, 60000);

    it("N3e: Cancel gives its pooled connection back during every pause: a probe on the cancel's own one-connection pool gets it before the pause ends", async () => {
      const jobID = await jobWithStatus('running');
      const cancelPool = mysql.createPool({ ...testDbServerOptions(), connectionLimit: 1 });
      const realSetTimeout = globalThis.setTimeout;
      const probes: Promise<boolean>[] = [];
      const pauseTimers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, delay?: number, ...args: unknown[]) => {
        if (delay !== RETRY_PAUSE_MS) return realSetTimeout(handler, delay, ...args);
        let pauseEnded = false;
        probes.push(
          cancelPool.getConnection().then(probe => {
            probe.release();
            return !pauseEnded;
          })
        );
        return realSetTimeout(
          () => {
            pauseEnded = true;
            handler();
          },
          delay,
          ...args
        );
      }) as typeof setTimeout);
      try {
        await withJobRowHeld(jobID, async (_holder, track) => {
          sharedState.catalogPool = cancelPool;
          const cancelling = track(pressCancel(jobID));
          const answered = await settledWithin(cancelling, BUSY_ANSWER_MAX_MS);
          sharedState.catalogPool = catalogPool;
          expect(answered, 'the busy answer arrives within the local two second bound').toBe(true);
          const cancel = await cancelling;
          const gotConnectionBeforePauseEnded = await Promise.all(probes);

          expect(cancel.status, 'the holder outlasted the budget').toBe(HTTPResponses.LOCKED);
          expect(gotConnectionBeforePauseEnded.length, 'Cancel paused between its tries').toBeGreaterThanOrEqual(MIN_PAUSES_PROBED);
          expect(gotConnectionBeforePauseEnded, 'a connection was free during each pause').toEqual(gotConnectionBeforePauseEnded.map(() => true));
        });
      } finally {
        pauseTimers.mockRestore();
        sharedState.catalogPool = catalogPool;
        await cancelPool.end();
      }
    }, 60000);

    it("N2b (1205): the cancel's own event insert waits on a neighbouring job's teardown-style delete; it times out, answers 423 and changes nothing", async () => {
      const jobID = await jobWithStatus('running');
      const neighbourJobID = await jobWithStatus('running');
      const blocker = await catalogPool.getConnection();
      const cancelPool = await poolWithLockWait(1);
      try {
        await blocker.beginTransaction();
        await blocker.query(`DELETE FROM catalog.background_job_events WHERE JobID = ?`, [neighbourJobID]);
        sharedState.catalogPool = cancelPool;
        const startedAt = Date.now();
        const cancel = await pressCancel(jobID);
        const cancelMs = Date.now() - startedAt;
        sharedState.catalogPool = catalogPool;
        const after = { status: (await jobRow(jobID)).status, cancelRequestedEvents: await countEventsOfType(jobID, 'cancel_requested') };
        expect(cancel).toEqual({ status: HTTPResponses.LOCKED, body: { error: BUSY_MESSAGE, code: UPLOAD_JOB_BUSY_CODE } });
        expect(cancelMs, 'the 1205 path waited for the lock').toBeGreaterThanOrEqual(900);
        expect(after).toEqual({ status: 'running', cancelRequestedEvents: 0 });
      } finally {
        sharedState.catalogPool = catalogPool;
        await endTransactionAndRelease(blocker);
        await cancelPool.end();
      }
    }, 60000);

    it("N2b (1205 not reached): the neighbour's lock is released before the wait runs out; the cancel's event insert goes through and the cancel is accepted after the wait", async () => {
      const jobID = await jobWithStatus('running');
      const neighbourJobID = await jobWithStatus('running');
      const blocker = await catalogPool.getConnection();
      const cancelPool = await poolWithLockWait(LONG_LOCK_WAIT_SECONDS);
      try {
        await blocker.beginTransaction();
        await blocker.query(`DELETE FROM catalog.background_job_events WHERE JobID = ?`, [neighbourJobID]);
        sharedState.catalogPool = cancelPool;
        const startedAt = Date.now();
        const cancelling = pressCancel(jobID).then(response => ({ response, ms: Date.now() - startedAt }));
        const settledWhileNeighbourLocked = await settledWithin(cancelling, RELEASE_NEIGHBOUR_AFTER_MS);
        await blocker.rollback();
        const cancel = await cancelling;
        sharedState.catalogPool = catalogPool;
        const after = { status: (await jobRow(jobID)).status, cancelRequestedEvents: await countEventsOfType(jobID, 'cancel_requested') };
        expect(settledWhileNeighbourLocked, 'the event insert queued behind the neighbour').toBe(false);
        expect(cancel.response, 'a cancel that waited and then got its lock is a success, not a busy answer').toEqual({
          status: HTTPResponses.OK,
          body: { success: true, pending: true }
        });
        expect(cancel.ms).toBeGreaterThanOrEqual(RELEASE_NEIGHBOUR_AFTER_MS);
        expect(after).toEqual({ status: 'cancel_requested', cancelRequestedEvents: 1 });
      } finally {
        sharedState.catalogPool = catalogPool;
        await endTransactionAndRelease(blocker);
        await cancelPool.end();
      }
    }, 60000);

    it('P3 (documents MySQL behaviour, does not call the repository): inside one older snapshot a consistent event read misses a committed event, and the FOR SHARE read sees it', async () => {
      const jobID = await jobWithStatus('running');
      const worker = await catalogPool.getConnection();
      const canceller = await catalogPool.getConnection();
      const decide = async (eventRead: 'FOR SHARE' | 'consistent') => {
        await canceller.query(`SELECT Status FROM catalog.background_jobs WHERE JobID = ? FOR UPDATE`, [jobID]);
        const [events] = await canceller.query<RowDataPacket[]>(
          `SELECT 1 FROM catalog.background_job_events WHERE JobID = ? AND EventType = ? LIMIT 1 ${eventRead === 'FOR SHARE' ? 'FOR SHARE' : ''}`,
          [jobID, REPLACEMENT_STARTED_EVENT]
        );
        return events.length > 0 ? 'refused' : 'accepted';
      };
      try {
        await canceller.beginTransaction();
        await canceller.query(`SELECT COUNT(*) FROM catalog.background_job_events WHERE JobID = ?`, [jobID]);
        await worker.beginTransaction();
        await worker.query(`UPDATE catalog.background_jobs SET Phase = 'staging' WHERE JobID = ?`, [jobID]);
        await worker.query(`INSERT INTO catalog.background_job_events (JobID, EventType) VALUES (?, ?)`, [jobID, REPLACEMENT_STARTED_EVENT]);
        await worker.commit();
        const consistent = await decide('consistent');
        const locking = await decide('FOR SHARE');
        expect(consistent, 'the older snapshot has no mark').toBe('accepted');
        expect(locking, 'the locking read in the same snapshot sees the committed mark').toBe('refused');
      } finally {
        await endTransactionAndRelease(worker);
        await endTransactionAndRelease(canceller);
      }
    }, 60000);
  });
});
