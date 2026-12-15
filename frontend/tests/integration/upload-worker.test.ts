/**
 * runJobIfClaimable — Integration Tests (async upload worker, Task 10)
 *
 * Exercises the in-process background upload worker (lib/background-jobs/worker.ts)
 * end-to-end against a real local MySQL instance: catalog job tables, the real
 * bulkingestionprocess / bulkingestioncollapser stored procedures, the
 * sitespecificvalidations-driven validation orchestrator, and upload-session
 * serialization. fetchFileText is injected with fixture CSV text so no Azure
 * Blob access happens.
 *
 * Covered semantics:
 *   1. Happy path — a 2-file job completes: coremeasurements populated for both
 *      files, parse reject recorded, job at completed/100%, per-file counts,
 *      validation_runs completed, upload session released.
 *   2. Retry matrix — file 2's ingest fails after every file was stored and the
 *      census replaced: job parks waiting_retry with
 *      RetryCount=1 while file 1's batch is 'completed' in uploadmetrics. A
 *      re-run with healthy deps completes WITHOUT touching file 1 (uploadmetrics
 *      completed guard: no re-fetch, identical CoreMeasurementIDs, parse reject
 *      not duplicated, zero duplicate rows anywhere).
 *   3. Budget exhaustion — an always-failing fetch drives the job through
 *      UPLOAD_JOB_MAX_RETRIES fenced transitions into terminal 'failed'.
 *   4. Cancellation — cancel_requested set mid-run (as file 2 is about to ingest):
 *      job finalizes 'cancelled', file 2's non-completed batch is cleaned,
 *      file 1's completed batch is untouched. A second scenario cancels a
 *      RETRY attempt before it reaches file 2 and asserts the cleanup also
 *      covers file 2's prior-attempt batch (persisted BatchID union).
 *   5. Session conflict — an active interactive upload session for the same
 *      plot/census parks the job waiting_retry WITHOUT a RetryCount increment.
 *   6. Lease loss — the sweeper (finalizeJobAsSystem) reclaims the job after
 *      claim; the worker's next fenced write aborts silently and the job is
 *      claimable again.
 *   7. Crash recovery mid-ingestion — file 1's uploadmetrics row stuck at
 *      'processing' with stale staged temp rows and already-written ingested/
 *      reject rows; the re-run produces exactly one clean row set.
 *   8. Issue #504 — a header-only or otherwise entirely blank CSV must fail
 *      the job permanently (NonRetryableJobError) instead of completing.
 *      CLEAN_REUPLOAD replaces the census once every file is stored, so a blank
 *      file must fail the job while the files are still being stored: pre-existing rows in both the job's
 *      own target census and a wholly unrelated census must survive comma,
 *      tab, BOM+CRLF, and delimiter-only/blank-cell variants, and a header-
 *      only second file must fail the job even when the first file is valid.
 *   9. Clean Re-Upload order — every file is stored, the census is replaced
 *      once, then the files ingest; cancellation, lease loss, old-code sessions
 *      and first-census recovery around that point.
 *
 * Prerequisites: docker compose up -d mysql
 *
 * Run in isolation:
 *   npx vitest run --config vitest.integration.config.mts tests/integration/upload-worker.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import mysql, { type Connection, type Pool, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import {
  cleanupTestMeasurements,
  createAdditionalCensus,
  insertDirectMeasurements,
  setupTestDatabase,
  teardownTestDatabase,
  type TestData
} from '../setup/local-db-setup';

// ---------------------------------------------------------------------------
// Safety guard — setupTestDatabase DROPs/CREATEs its schema and this suite
// DELETEs from the shared catalog schema; never run remote.
// ---------------------------------------------------------------------------

const TEST_DB_HOST = process.env.TEST_DB_HOST || 'localhost';

if (!['localhost', '127.0.0.1', '::1'].includes(TEST_DB_HOST)) {
  throw new Error(
    `[upload-worker] Refusing to run: TEST_DB_HOST="${TEST_DB_HOST}" is not a local address. ` +
      `This suite drops/recreates its test schema and clears catalog.background_jobs; it must only run locally.`
  );
}

// ---------------------------------------------------------------------------
// Shared state bridge — hoisted so the mock closures can read live handles
// after beforeAll wires them up.
// ---------------------------------------------------------------------------

const TRANSACTION_ID_PREFIX = 'upload-worker-tx-';

const sharedState = vi.hoisted(() => ({
  connection: null as import('mysql2/promise').Connection | null,
  activeTransactionID: null as string | null,
  transactionCounter: 0,
  heldLocks: new Set<string>(),
  catalogPool: null as import('mysql2/promise').Pool | null,
  // Test hook: awaited before every schema-side query so a test can inject
  // state changes (e.g. flip the job to cancel_requested) at a deterministic
  // point inside the worker's pipeline. Reset to null in beforeEach.
  onSchemaQuery: null as null | ((query: string, params: unknown[]) => Promise<void> | void),
  // Every schema-side statement in issue order, with the transaction it ran in (null = autocommit).
  statementLog: [] as Array<{ transactionID: string | null; sql: string }>,
  // Transaction starts a test parks before BEGIN (see parkNextTransactionStart); checked by withTransaction.
  parkedStarts: [] as import('../setup/single-connection-manager-mock').ParkedTransactionStart[],
  // Test hook: awaited before a worker's progress write reaches the catalog, to change the job's state at that exact moment.
  onJobStatusWrite: null as null | ((update: { eventType?: string; eventMessage?: string }) => Promise<void> | void),
  // Test hook: awaited after that write committed.
  afterJobStatusWrite: null as null | ((update: { eventType?: string; eventMessage?: string }) => Promise<void> | void),
  // Workers whose lease heartbeat is held back: the tick neither touches the catalog nor ever learns of a lost lease.
  suppressedHeartbeatWorkers: new Set<string>(),
  // Every ailogger call in order, so a test can prove what a worker did and did not do after a point in time.
  logEntries: [] as Array<{ level: string; message: string; details: unknown[] }>,
  // While true the worker never learns that an earlier attempt loaded the job: it runs as the code before the fix did.
  runsAsBeforeTheFix: false,
  // Test hook: awaited after a worker's claim succeeded, before that worker does anything else.
  afterJobClaim: null as null | (() => Promise<void> | void),
  // Test hook: awaited before a worker asks the catalog whether an earlier attempt loaded the job's data.
  beforeLoadedDataLookup: null as null | (() => Promise<void> | void)
}));

// ConnectionManager mock — mirrors the ingest-batch/collapse-census pattern.
// Routes every schema-side DB call to the shared real MySQL connection.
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
      sharedState.statementLog.push({ transactionID: transactionID ?? null, sql: query });
      if (sharedState.onSchemaQuery) await sharedState.onSchemaQuery(query, (params as unknown[]) ?? []);
      const [rows] = await sharedState.connection.query(query, (params as unknown[]) ?? []);
      return rows;
    },
    beginTransaction: async () => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (sharedState.activeTransactionID) throw new Error('ConnectionManager mock: transaction already active');
      await sharedState.connection.beginTransaction();
      sharedState.transactionCounter += 1;
      const id = `${TRANSACTION_ID_PREFIX}${sharedState.transactionCounter}`;
      sharedState.activeTransactionID = id;
      return id;
    },
    commitTransaction: async (transactionID: string) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (transactionID !== sharedState.activeTransactionID) throw new Error('ConnectionManager mock: commit transactionID mismatch');
      await sharedState.connection.commit();
      await releaseLocks();
      sharedState.activeTransactionID = null;
    },
    rollbackTransaction: async (transactionID: string) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (transactionID !== sharedState.activeTransactionID) throw new Error('ConnectionManager mock: rollback transactionID mismatch');
      await sharedState.connection.rollback();
      await releaseLocks();
      sharedState.activeTransactionID = null;
    },
    withTransaction: async <T>(fn: (tx: { query: (sql: string, params?: unknown[]) => Promise<any>; readonly id: string }) => Promise<T>): Promise<T> => {
      const parked = sharedState.parkedStarts.find(candidate => !candidate.consumed && candidate.when());
      if (parked) {
        parked.consumed = true;
        parked.markReached();
        await parked.gate;
      }
      const id = await manager.beginTransaction();
      try {
        const tx = {
          id,
          query: (sql: string, params?: unknown[]) => manager.executeQuery(sql, params, id)
        };
        const result = await fn(tx);
        await manager.commitTransaction(id);
        return result;
      } catch (error) {
        await manager.rollbackTransaction(id);
        throw error;
      }
    },
    acquireApplicationLock: async (lockName: string, _transactionID: string, timeoutMs: number) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (_transactionID !== sharedState.activeTransactionID) throw new Error('Unknown lock transaction');
      if (sharedState.heldLocks.has(lockName)) return true;
      const [rows] = await sharedState.connection.query<import('mysql2/promise').RowDataPacket[]>('SELECT GET_LOCK(?, ?) as acquired', [
        lockName,
        Math.ceil(timeoutMs / 1000)
      ]);
      const acquired = (rows as import('mysql2/promise').RowDataPacket[])[0]?.acquired === 1;
      if (acquired) sharedState.heldLocks.add(lockName);
      return acquired;
    },
    cleanupStaleTransactions: async () => undefined,
    closeConnection: async () => undefined
  };
  return { default: { getInstance: () => manager } };
});

// PoolMonitor mock — the worker reads the catalog pool from
// getPoolMonitorInstance().getUsablePool(), and config/uploadsessiontracker's getConn()
// path acquires pooled connections from the same monitor. Both are routed to
// the local catalog pool (no default database; all session queries are
// schema-qualified).
vi.mock('@/lib/db/poolmonitorsingleton', () => ({
  getPoolMonitorInstance: () => {
    if (!sharedState.catalogPool) throw new Error('Test catalog pool not initialized');
    const pool = sharedState.catalogPool;
    return {
      pool,
      getUsablePool: async () => pool,
      getConnection: () => pool.getConnection(),
      signalActivity: () => undefined
    };
  }
}));

vi.mock('@/ailogger', () => ({
  default: {
    info: (msg: string, ...rest: unknown[]) => {
      sharedState.logEntries.push({ level: 'info', message: msg, details: rest });
      console.log(`[ailogger.info] ${msg}`);
    },
    warn: (msg: string, ...rest: unknown[]) => {
      sharedState.logEntries.push({ level: 'warn', message: msg, details: rest });
      console.log(`[ailogger.warn] ${msg}`);
    },
    error: (msg: string, ...rest: unknown[]) => {
      sharedState.logEntries.push({ level: 'error', message: msg, details: rest });
      console.log(`[ailogger.error] ${msg}`, ...rest);
    }
  }
}));

// Pass-through repository: every function is the real one except the heartbeat, which a test can hold back per worker.
vi.mock('@/lib/background-jobs/repository', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/background-jobs/repository')>();
  return {
    ...actual,
    setBackgroundJobStatus: async (...args: Parameters<typeof actual.setBackgroundJobStatus>) => {
      await sharedState.onJobStatusWrite?.(args[3]);
      await actual.setBackgroundJobStatus(...args);
      await sharedState.afterJobStatusWrite?.(args[3]);
    },
    claimBackgroundJobForWorker: async (...args: Parameters<typeof actual.claimBackgroundJobForWorker>) => {
      const claimedJob = await actual.claimBackgroundJobForWorker(...args);
      if (claimedJob) await sharedState.afterJobClaim?.();
      return claimedJob;
    },
    hasBackgroundJobLoadedItsData: async (...args: Parameters<typeof actual.hasBackgroundJobLoadedItsData>) => {
      await sharedState.beforeLoadedDataLookup?.();
      return sharedState.runsAsBeforeTheFix ? false : actual.hasBackgroundJobLoadedItsData(...args);
    },
    heartbeatBackgroundJob: (...args: Parameters<typeof actual.heartbeatBackgroundJob>) => {
      const [, , workerID] = args;
      return sharedState.suppressedHeartbeatWorkers.has(workerID) ? Promise.resolve(true) : actual.heartbeatBackgroundJob(...args);
    }
  };
});

import { applyCatalogMigrationsForTests } from '../setup/catalog-migrations';
import { seedCatalogTables } from './admin-provision/_shared';
import {
  cancelUploadBackgroundJob,
  claimBackgroundJobForWorker,
  createUploadBackgroundJob,
  finalizeJobAsSystem,
  getBackgroundJob,
  getBackgroundJobWithDetails,
  selectFailureContext
} from '@/lib/background-jobs/repository';
import {
  BACKGROUND_JOB_FILE_ID_PREFIX,
  cleanupCancelledUnclaimedJobArtifacts,
  runJobIfClaimable,
  SESSION_CONFLICT_RETRY_DELAY_SECONDS,
  type WorkerDeps
} from '@/lib/background-jobs/worker';
import { UPLOAD_JOB_MAX_RETRIES, type BackgroundJobFileRecord } from '@/lib/background-jobs/types';
import { WorkerLeaseLostError } from '@/lib/background-jobs/errors';
import {
  ACTIVE_UPLOAD_SESSION_STATES,
  createUploadSession,
  ensureUploadSessionsTable,
  MEASUREMENT_UPLOAD_IDEMPOTENCY_KEY_PREFIX,
  updateSessionState,
  UploadSessionState
} from '@/config/uploadsessiontracker';
import { findInterruptedUpload } from '@/lib/uploads/interrupted-upload';
import { INTERRUPTED_UPLOAD_STATUS } from '@/lib/uploads/interrupted-upload-result';
import { FormType, SourceFormat, type FileRow } from '@/config/macros/formdetails';
import { UploadMode } from '@/config/uploadmodes';
import ConnectionManager from '@/lib/db/connectionmanager';
import { TransactionCallbackTimeoutError } from '@/lib/db/transactionerrors';
import { recordInvalidRows } from '@/lib/uploads/record-invalid-rows';
import { buildSubBatchID, buildSubBatchPattern, LIKE_ESCAPE_CLAUSE } from '@/lib/uploads/batch-family';
import { testDbServerOptions } from '../setup/test-db-connection';
import { CENSUS_REPLACEMENT_DELETE_CHUNK_SIZE } from '@/lib/ingestion/temporary-measurements';
import { CENSUS_REPLACEMENT_STATEMENT, CENSUS_REPLACEMENT_WRITE_PATTERNS } from '../setup/census-replacement-statement-patterns';
import { parkNextTransactionStart, type ParkedTransactionStart, type SingleConnectionState } from '../setup/single-connection-manager-mock';
import { ARCGIS_COMMIT_STATEMENT } from '../setup/arcgis-commit-statement-patterns';
import {
  censusReplacementSummaries,
  countCensusRowsOutsideFamily,
  deleteAuditRows,
  expectedArcgisReplacementSummary,
  NO_PER_ROW_DELETE_AUDITS,
  readImportRow,
  seedArcgisImport,
  type ArcgisImportScope,
  type SeededArcgisImport
} from '../setup/arcgis-commit-fixtures';
import { ARCGIS_IMPORT_SESSION_STATE, ensureArcgisImportTables } from '@/lib/arcgis/import-session';
import { ARCGIS_COMMIT_COMPLETED_EVENT } from '@/lib/uploads/arcgis-commit';
import { sanitizeUploadFileName } from '@/lib/uploads/file-names';

// ---------------------------------------------------------------------------
// Fixture constants
// ---------------------------------------------------------------------------

const TEST_USER = 'upload-worker-test@forestgeo.test';
const INTERACTIVE_USER = 'interactive-user@forestgeo.test';
const BLOB_CONTAINER = 'upload-worker-test-container';

const FILE1_NAME = 'worker-file-one.csv';
const FILE2_NAME = 'worker-file-two.csv';

const CSV_HEADER = 'tag,stemtag,spcode,quadrat,lx,ly,dbh,hom,date,codes';
const MEASUREMENT_DATE = '2024-03-15';

// File 1: 5 valid rows + 1 parse reject (missing required quadrat).
const FILE1_VALID_ROW_COUNT = 5;
/** One row per staging chunk, so a single fixture file spans several chunk boundaries. */
const CANCEL_PROBE_CHUNK_ROWS = 1;
/** Matches the bulk staging INSERT, not the many other temporarymeasurements statements. */
const TEMPORARY_MEASUREMENTS_INSERT = /INSERT\s+(?:IGNORE\s+)?INTO\s+`?\w*`?\.?`?temporarymeasurements`?\s*\(/i;
const FILE1_REJECT_ROW_COUNT = 1;
const FILE1_CSV = [
  CSV_HEADER,
  `W1001,1,ACERRU,Q01,1.5,2.5,10.5,1.3,${MEASUREMENT_DATE},A`,
  `W1002,1,QUERCO,Q01,3.5,4.5,20.4,1.3,${MEASUREMENT_DATE},A`,
  `W1003,1,PINUST,Q02,5.5,6.5,30.1,1.3,${MEASUREMENT_DATE},A`,
  `W1004,1,FAGUGR,Q02,7.5,8.5,15.2,1.3,${MEASUREMENT_DATE},A`,
  `W1005,1,BETUAL,Q03,9.5,0.5,25.8,1.3,${MEASUREMENT_DATE},A`,
  `W1006,1,ACERRU,,2.5,3.5,11.1,1.3,${MEASUREMENT_DATE},A`
].join('\n');

// File 2: 4 valid rows, all distinct tags from file 1 (no collapser dedup).
const FILE2_VALID_ROW_COUNT = 4;
const FILE2_CSV = [
  CSV_HEADER,
  `W2001,1,ACERRU,Q01,0.5,1.5,12.5,1.3,${MEASUREMENT_DATE},A`,
  `W2002,1,QUERCO,Q02,2.5,9.5,22.4,1.3,${MEASUREMENT_DATE},A`,
  `W2003,1,PINUST,Q03,4.5,7.5,32.1,1.3,${MEASUREMENT_DATE},A`,
  `W2004,1,FAGUGR,Q01,6.5,5.5,17.2,1.3,${MEASUREMENT_DATE},A`
].join('\n');

const PRIOR_MEASUREMENTS = [
  { treeTag: 'OLD-1', stemTag: '1', speciesCode: 'ACERRU', quadratName: 'Q01', x: 1.1, y: 1.1, dbh: 11.25, hom: 1.3, date: MEASUREMENT_DATE },
  { treeTag: 'OLD-2', stemTag: '1', speciesCode: 'QUERCO', quadratName: 'Q02', x: 2.2, y: 2.2, dbh: 22.5, hom: 1.3, date: MEASUREMENT_DATE },
  { treeTag: 'OLD-3', stemTag: '1', speciesCode: 'PINUST', quadratName: 'Q03', x: 3.3, y: 3.3, dbh: 33.75, hom: 1.3, date: MEASUREMENT_DATE }
];

const FIXTURE_TEXTS: Record<string, string> = {
  [FILE1_NAME]: FILE1_CSV,
  [FILE2_NAME]: FILE2_CSV
};

const UPLOADMETRICS_STATUS_COMPLETED = 'completed';
const BULK_INGESTION_CALL = /^\s*CALL\s+\S+\.bulkingestionprocess/i;
const STAGED_ROW_RECOUNT = /SELECT COUNT\(\*\) as count FROM\s+\S+\.temporarymeasurements/i;
const REPLACING_CENSUS_PROGRESS_MESSAGE = 'Replacing existing census data';
const EXISTING_CENSUS_KEPT_MESSAGE = 'existing census data was kept';
const INGEST_FAULT_MESSAGE = 'injected fault while ingesting the second file';
/** Fixture files are far below the sub-batch size, so each stages as one `__sub001` member. */
const SINGLE_MEMBER_ORDINAL = 1;

// ---------------------------------------------------------------------------
// Suite lifecycle
// ---------------------------------------------------------------------------

describe('runJobIfClaimable — integration', () => {
  let connection: Connection;
  let testData: TestData;
  let config: { database: string };
  let schema: string;
  let plotID: number;
  let censusID: number;
  let catalogPool: Pool;

  beforeAll(async () => {
    const setup = await setupTestDatabase();
    connection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    schema = setup.config.database;
    plotID = testData.plots[0].plotID;
    censusID = testData.census[0].censusID;
    sharedState.connection = connection;

    catalogPool = mysql.createPool({
      ...testDbServerOptions(),
      connectionLimit: 5
    });
    sharedState.catalogPool = catalogPool;
    await seedCatalogTables(catalogPool);
    await applyCatalogMigrationsForTests();
    await catalogPool.query(`DELETE FROM catalog.sites WHERE SchemaName = ?`, [schema]);
    await catalogPool.query(
      `INSERT INTO catalog.sites
         (SiteName, SchemaName, SQDimX, SQDimY, DefaultUOMDBH, DefaultUOMHOM, DoubleDataEntry)
       VALUES ('Upload Worker Test Site', ?, 20, 20, 'cm', 'm', 0)`,
      [schema]
    );

    // upload_sessions must exist before beforeEach's cleanup runs; create it
    // via the production bootstrap (the worker also calls this itself).
    await ensureUploadSessionsTable(schema);

    console.log(`[setup] schema=${schema} plotID=${plotID} censusID=${censusID}`);
  }, 120000);

  afterAll(async () => {
    sharedState.catalogPool = null;
    if (catalogPool) {
      await catalogPool.query(`DELETE FROM catalog.sites WHERE SchemaName = ?`, [schema]);
      await catalogPool.end();
    }
    sharedState.connection = null;
    await teardownTestDatabase(connection, config);
  });

  beforeEach(async () => {
    sharedState.onSchemaQuery = null;
    sharedState.onJobStatusWrite = null;
    sharedState.afterJobStatusWrite = null;
    sharedState.statementLog = [];
    sharedState.parkedStarts.length = 0;
    sharedState.suppressedHeartbeatWorkers.clear();
    sharedState.logEntries.length = 0;
    sharedState.runsAsBeforeTheFix = false;
    sharedState.afterJobClaim = null;
    sharedState.beforeLoadedDataLookup = null;
    if (sharedState.activeTransactionID) {
      await connection.rollback();
      sharedState.activeTransactionID = null;
    }
    await cleanupTestMeasurements(connection, testData, {
      additionalTables: ['unifiedchangelog', 'upload_sessions', 'validation_runs']
    });
    // Catalog rows in FK-safe order: events → files → jobs.
    await catalogPool.query(`DELETE FROM catalog.background_job_events`);
    await catalogPool.query(`DELETE FROM catalog.background_job_files`);
    await catalogPool.query(`DELETE FROM catalog.background_jobs`);
    console.log('[beforeEach] cleared measurement tables, sessions, validation runs, and catalog rows');
  });

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  async function createTwoFileJob(): Promise<number> {
    const job = await createUploadBackgroundJob(
      catalogPool,
      {
        schema,
        plotID,
        censusID,
        uploadMode: UploadMode.CLEAN_REUPLOAD,
        sourceFormat: SourceFormat.csv,
        formType: FormType.measurements,
        payload: { selectedDelimiters: { [FILE1_NAME]: ',', [FILE2_NAME]: ',' } },
        files: [
          { fileName: FILE1_NAME, blobContainer: BLOB_CONTAINER, blobName: `uploads/${FILE1_NAME}`, expectedRows: 6 },
          { fileName: FILE2_NAME, blobContainer: BLOB_CONTAINER, blobName: `uploads/${FILE2_NAME}`, expectedRows: 4 }
        ]
      },
      TEST_USER
    );
    console.log(`[helper] created jobID=${job.jobID}`);
    return job.jobID;
  }

  function healthyDeps(callLog?: string[]): WorkerDeps {
    return {
      fetchFileText: async (file: BackgroundJobFileRecord) => {
        callLog?.push(file.fileName);
        const text = FIXTURE_TEXTS[file.fileName];
        if (text === undefined) throw new Error(`[test deps] no fixture text for ${file.fileName}`);
        return text;
      }
    };
  }

  async function setNextAttemptPast(jobID: number): Promise<void> {
    await catalogPool.query(`UPDATE catalog.background_jobs SET NextAttemptAt = DATE_SUB(NOW(), INTERVAL 1 SECOND) WHERE JobID = ?`, [jobID]);
  }

  async function batchIDForFile(jobID: number, fileName: string): Promise<string> {
    const [rows]: any = await catalogPool.query(`SELECT BatchID FROM catalog.background_job_files WHERE JobID = ? AND FileName = ?`, [jobID, fileName]);
    expect(rows.length).toBe(1);
    return String(rows[0].BatchID);
  }

  async function fetchIngestedIDs(fileName: string): Promise<number[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT CoreMeasurementID FROM coremeasurements WHERE UploadFileID = ? AND StemGUID IS NOT NULL ORDER BY CoreMeasurementID`,
      [fileName]
    );
    return rows.map(row => Number(row.CoreMeasurementID));
  }

  async function fetchRejectIDs(fileName: string): Promise<number[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT CoreMeasurementID FROM coremeasurements WHERE UploadFileID = ? AND StemGUID IS NULL ORDER BY CoreMeasurementID`,
      [fileName]
    );
    return rows.map(row => Number(row.CoreMeasurementID));
  }

  async function countTempRows(fileName?: string): Promise<number> {
    const [rows] = await connection.query<RowDataPacket[]>(
      fileName ? `SELECT COUNT(*) AS count FROM temporarymeasurements WHERE FileID = ?` : `SELECT COUNT(*) AS count FROM temporarymeasurements`,
      fileName ? [fileName] : []
    );
    return Number(rows[0].count);
  }

  /** Metric statuses for the whole batch family; staging pre-partitions, so a small file's metric lives under `__sub001`. */
  async function fetchUploadMetricsStatus(batchID: string): Promise<string[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT status FROM uploadmetrics WHERE batchID = ? OR batchID LIKE ? ${LIKE_ESCAPE_CLAUSE} ORDER BY batchID`,
      [batchID, buildSubBatchPattern(batchID)]
    );
    return rows.map(row => String(row.status));
  }

  async function fetchWorkerSessionStates(jobID: number): Promise<string[]> {
    const [rows] = await connection.query<RowDataPacket[]>(`SELECT state FROM upload_sessions WHERE file_id = ? ORDER BY created_at`, [`async-job-${jobID}`]);
    return rows.map(row => String(row.state));
  }

  /** Inserts a staged temporarymeasurements row, simulating a prior attempt's staging output. */
  async function insertStagedTempRow(fileName: string, batchID: string, tag: string, quadrat: string, dbh: number): Promise<void> {
    await connection.query(
      `INSERT INTO temporarymeasurements
         (FileID, BatchID, PlotID, CensusID, TreeTag, StemTag, SpeciesCode, QuadratName, LocalX, LocalY, DBH, HOM, MeasurementDate, Codes)
       VALUES (?, ?, ?, ?, ?, '1', 'ACERRU', ?, 1.5, 2.5, ?, 1.3, ?, 'A')`,
      [fileName, batchID, plotID, censusID, tag, quadrat, dbh, MEASUREMENT_DATE]
    );
  }

  async function readWorkerSessionMarkers(jobID: number): Promise<Array<{ state: string; markerSet: boolean }>> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT state, census_replacement_completed_at IS NOT NULL AS markerSet FROM upload_sessions WHERE file_id = ? ORDER BY created_at`,
      [`async-job-${jobID}`]
    );
    return rows.map(row => ({ state: String(row.state), markerSet: Number(row.markerSet) === 1 }));
  }

  /** Fails the worker when it is about to ingest `fileName`: by then every file is stored and the census is replaced. */
  function failWhenIngesting(fileName: string, message: string): { reached: () => boolean } {
    let reached = false;
    sharedState.onJobStatusWrite = update => {
      if (update.eventMessage !== `Ingesting ${fileName}`) return;
      reached = true;
      throw new Error(message);
    };
    return { reached: () => reached };
  }

  /** Runs `action` when the worker re-counts the staged rows of `fileName` after an earlier file began ingesting. */
  function whenAboutToIngest(fileName: string, action: () => Promise<void>): { reached: () => boolean } {
    let earlierFileIngesting = false;
    let reached = false;
    sharedState.onSchemaQuery = async (query, params) => {
      if (BULK_INGESTION_CALL.test(query)) earlierFileIngesting = true;
      if (!earlierFileIngesting || reached || !STAGED_ROW_RECOUNT.test(query) || !params.includes(fileName)) return;
      reached = true;
      await action();
    };
    return { reached: () => reached };
  }

  async function censusSnapshot(): Promise<RowDataPacket[]> {
    const [rows] = await connection.query<RowDataPacket[]>('SELECT * FROM coremeasurements WHERE CensusID = ? ORDER BY CoreMeasurementID', [censusID]);
    return rows;
  }

  async function requestCancel(jobID: number): Promise<void> {
    await catalogPool.query(`UPDATE catalog.background_jobs SET Status = 'cancel_requested' WHERE JobID = ? AND Status = 'running'`, [jobID]);
  }

  // -------------------------------------------------------------------------
  // 1. Happy path
  // -------------------------------------------------------------------------

  it('attributes deferred rejects from an all-invalid first file to the job creator', async () => {
    const jobID = await createTwoFileJob();
    await runJobIfClaimable(jobID, {
      fetchFileText: async file => (file.fileName === FILE1_NAME ? [CSV_HEADER, `DEFERRED,1,ACERRU,,1,2,10,1.3,${MEASUREMENT_DATE},A`].join('\n') : FILE2_CSV)
    });
    expect((await getBackgroundJob(catalogPool, jobID))!.status).toBe('completed');
    expect(await fetchIngestedIDs(FILE2_NAME)).toHaveLength(FILE2_VALID_ROW_COUNT);
    const rejects = await fetchRejectIDs(FILE1_NAME);
    expect(rejects).toHaveLength(1);
    const [audit] = await connection.query<RowDataPacket[]>(
      "SELECT Operation, ChangedBy, NewRowState FROM unifiedchangelog WHERE TableName = 'coremeasurements' AND RecordID = ?",
      [rejects[0]]
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ Operation: 'INSERT', ChangedBy: TEST_USER });
    expect(audit[0].NewRowState.RawTreeTag).toBe('DEFERRED');
  });

  it('rolls back a parse-reject audit failure while preserving earlier committed ingestion and leaving the job retryable', async () => {
    const jobID = await createTwoFileJob();
    let faultReached = false;
    let failedRowExisted = false;
    const sentinel = new Error('parse-reject audit unavailable');
    sharedState.onSchemaQuery = async (sql, params) => {
      if (!sql.includes('INSERT INTO') || !sql.includes('unifiedchangelog') || params[0] !== 'coremeasurements' || params[2] !== 'INSERT') return;
      const state = typeof params[4] === 'string' ? JSON.parse(params[4]) : null;
      if (!state || state.SourceRowIndex >= 0) return;
      const [rows] = await connection.query<RowDataPacket[]>('SELECT CoreMeasurementID FROM coremeasurements WHERE CoreMeasurementID = ?', [
        state.CoreMeasurementID
      ]);
      failedRowExisted = rows.length === 1;
      faultReached = true;
      throw sentinel;
    };
    try {
      await runJobIfClaimable(jobID, healthyDeps());
    } finally {
      sharedState.onSchemaQuery = null;
    }
    expect(faultReached).toBe(true);
    expect(failedRowExisted).toBe(true);
    expect(await fetchIngestedIDs(FILE1_NAME)).toHaveLength(FILE1_VALID_ROW_COUNT);
    expect(await fetchRejectIDs(FILE1_NAME)).toHaveLength(0);
    const job = await getBackgroundJob(catalogPool, jobID);
    expect(job!.status).toBe('waiting_retry');
    expect(job!.lastError).toContain(sentinel.message);
    const [audits] = await connection.query<RowDataPacket[]>(
      "SELECT NewRowState FROM unifiedchangelog WHERE TableName = 'coremeasurements' AND Operation = 'INSERT'"
    );
    expect(audits.some(row => row.NewRowState?.RawTreeTag === 'W1006')).toBe(false);
  });

  it('does not attach a prior setup timeout to a later blob failure', async () => {
    const jobID = await createTwoFileJob();
    await insertStagedTempRow(FILE1_NAME, await batchIDForFile(jobID, FILE1_NAME), 'timeout-row', '1-1', 12.3);
    let injected = false;
    sharedState.onSchemaQuery = async query => {
      if (injected || !query.includes('GROUP BY BatchID')) return;
      injected = true;
      throw new TransactionCallbackTimeoutError('test-setup-timeout', 1000);
    };
    try {
      await runJobIfClaimable(jobID, healthyDeps());
    } finally {
      sharedState.onSchemaQuery = null;
    }
    const first = await getBackgroundJobWithDetails(catalogPool, jobID);
    expect(first?.status).toBe('waiting_retry');
    const firstContext = selectFailureContext(first!, first!.events);
    expect(firstContext?.code).toBe('SETUP_CALLBACK_TIMEOUT');
    expect(firstContext?.step).toBe('discovery');

    await setNextAttemptPast(jobID);
    await runJobIfClaimable(jobID, {
      fetchFileText: async () => {
        throw new Error('later blob outage');
      }
    });
    const second = await getBackgroundJobWithDetails(catalogPool, jobID);
    expect(second?.status).toBe('waiting_retry');
    expect(selectFailureContext(second!, second!.events)?.step).toBeUndefined();
    expect(selectFailureContext(second!, second!.events)?.code).toBeUndefined();
    expect(second?.lastError).toContain('later blob outage');
  }, 120000);

  it('completes a 2-file job: rows ingested, reject recorded, validations run, session released', async () => {
    const jobID = await createTwoFileJob();
    const fetchCalls: string[] = [];

    await runJobIfClaimable(jobID, healthyDeps(fetchCalls));

    const job = await getBackgroundJob(catalogPool, jobID);
    console.log(
      `[happy] job status=${job?.status} phase=${job?.phase} pct=${job?.percentComplete} processedRows=${job?.processedRows} failedRows=${job?.failedRows}`
    );
    expect(fetchCalls).toEqual([FILE1_NAME, FILE2_NAME]);
    expect(job!.status).toBe('completed');
    expect(job!.phase).toBe('completed');
    expect(job!.percentComplete).toBe(100);
    expect(job!.processedRows).toBe(FILE1_VALID_ROW_COUNT + FILE2_VALID_ROW_COUNT);
    expect(job!.failedRows).toBe(FILE1_REJECT_ROW_COUNT);
    expect(job!.finishedAt).toBeInstanceOf(Date);

    // coremeasurements populated for both files; parse reject recorded once.
    const file1IDs = await fetchIngestedIDs(FILE1_NAME);
    const file2IDs = await fetchIngestedIDs(FILE2_NAME);
    const file1Rejects = await fetchRejectIDs(FILE1_NAME);
    console.log(`[happy] file1 ingested=${JSON.stringify(file1IDs)} rejects=${JSON.stringify(file1Rejects)} file2 ingested=${JSON.stringify(file2IDs)}`);
    expect(file1IDs).toHaveLength(FILE1_VALID_ROW_COUNT);
    expect(file2IDs).toHaveLength(FILE2_VALID_ROW_COUNT);
    expect(file1Rejects).toHaveLength(FILE1_REJECT_ROW_COUNT);
    const [rejectAudit] = await connection.query<RowDataPacket[]>(
      "SELECT Operation, ChangedBy, OldRowState, NewRowState FROM unifiedchangelog WHERE TableName = 'coremeasurements' AND RecordID = ?",
      [file1Rejects[0]]
    );
    expect(rejectAudit).toHaveLength(1);
    expect(rejectAudit[0]).toMatchObject({ Operation: 'INSERT', ChangedBy: TEST_USER, OldRowState: null });
    expect(rejectAudit[0].NewRowState.RawTreeTag).toBe('W1006');

    expect(await countTempRows()).toBe(0);

    // Per-file catalog records carry processed/failed counts.
    const details = await getBackgroundJobWithDetails(catalogPool, jobID);
    const file1Record = details!.files.find(f => f.fileName === FILE1_NAME)!;
    const file2Record = details!.files.find(f => f.fileName === FILE2_NAME)!;
    console.log(`[happy] file1 record: status=${file1Record.status} processed=${file1Record.processedRows} failed=${file1Record.failedRows}`);
    console.log(`[happy] file2 record: status=${file2Record.status} processed=${file2Record.processedRows} failed=${file2Record.failedRows}`);
    expect(file1Record.status).toBe('processed');
    expect(file1Record.processedRows).toBe(FILE1_VALID_ROW_COUNT);
    expect(file1Record.failedRows).toBe(FILE1_REJECT_ROW_COUNT);
    expect(file2Record.status).toBe('processed');
    expect(file2Record.processedRows).toBe(FILE2_VALID_ROW_COUNT);
    expect(file2Record.failedRows).toBe(0);

    // Both batches completed in uploadmetrics.
    const batch1 = await batchIDForFile(jobID, FILE1_NAME);
    const batch2 = await batchIDForFile(jobID, FILE2_NAME);
    expect(await fetchUploadMetricsStatus(batch1)).toEqual([UPLOADMETRICS_STATUS_COMPLETED]);
    expect(await fetchUploadMetricsStatus(batch2)).toEqual([UPLOADMETRICS_STATUS_COMPLETED]);

    // Validation run completed.
    const [validationRuns] = await connection.query<RowDataPacket[]>(`SELECT RunID, Status, FailedSteps FROM validation_runs ORDER BY RunID`);
    console.log(`[happy] validation_runs: ${JSON.stringify(validationRuns)}`);
    expect(validationRuns.length).toBeGreaterThan(0);
    expect(String(validationRuns[validationRuns.length - 1].Status)).toBe('completed');

    // Upload session released as completed.
    const sessionStates = await fetchWorkerSessionStates(jobID);
    console.log(`[happy] worker session states: ${JSON.stringify(sessionStates)}`);
    expect(sessionStates).toEqual(['completed']);
  }, 180000);

  // -------------------------------------------------------------------------
  // 2. Retry matrix — uploadmetrics-keyed recovery
  // -------------------------------------------------------------------------

  it('parks waiting_retry when file 2 fails to ingest, then recovers without touching file 1 (completed guard)', async () => {
    const jobID = await createTwoFileJob();
    const faultPoint = failWhenIngesting(FILE2_NAME, INGEST_FAULT_MESSAGE);

    await runJobIfClaimable(jobID, healthyDeps());
    sharedState.onJobStatusWrite = null;
    expect(faultPoint.reached()).toBe(true);

    const parked = await getBackgroundJob(catalogPool, jobID);
    console.log(`[retry] after run 1: status=${parked?.status} retryCount=${parked?.retryCount} lastError=${parked?.lastError}`);
    expect(parked!.status).toBe('waiting_retry');
    expect(parked!.retryCount).toBe(1);
    expect(parked!.lastError).toContain(INGEST_FAULT_MESSAGE);
    expect(parked!.workerID).toBeNull();

    // File 1 fully completed in run 1.
    const batch1 = await batchIDForFile(jobID, FILE1_NAME);
    expect(await fetchUploadMetricsStatus(batch1)).toEqual([UPLOADMETRICS_STATUS_COMPLETED]);
    const file1IDsAfterRun1 = await fetchIngestedIDs(FILE1_NAME);
    const file1RejectsAfterRun1 = await fetchRejectIDs(FILE1_NAME);
    expect(file1IDsAfterRun1).toHaveLength(FILE1_VALID_ROW_COUNT);
    expect(file1RejectsAfterRun1).toHaveLength(FILE1_REJECT_ROW_COUNT);
    console.log(`[retry] run1 file1 IDs=${JSON.stringify(file1IDsAfterRun1)} rejects=${JSON.stringify(file1RejectsAfterRun1)}`);

    // Re-run with healthy deps after the retry delay elapses.
    await setNextAttemptPast(jobID);
    sharedState.statementLog = [];
    const run2FetchCalls: string[] = [];
    await runJobIfClaimable(jobID, healthyDeps(run2FetchCalls));

    const recovered = await getBackgroundJob(catalogPool, jobID);
    console.log(`[retry] after run 2: status=${recovered?.status} pct=${recovered?.percentComplete} fetchCalls=${JSON.stringify(run2FetchCalls)}`);
    expect(recovered!.status).toBe('completed');
    expect(recovered!.percentComplete).toBe(100);

    // Completed guard: file 1 was never re-fetched (skipped entirely).
    expect(run2FetchCalls).toEqual([FILE2_NAME]);

    // The first attempt already replaced the census, so the retry only records that on its new session: no delete runs again.
    const retryWrites = sharedState.statementLog.filter(entry => CENSUS_REPLACEMENT_WRITE_PATTERNS.some(pattern => pattern.test(entry.sql)));
    const retryMarkerWrites = retryWrites.filter(entry => CENSUS_REPLACEMENT_STATEMENT.MARKER_UPDATE.test(entry.sql));
    console.log(`[retry] census-replacement writes during run 2: ${retryWrites.length} (marker writes ${retryMarkerWrites.length})`);
    expect(retryMarkerWrites).toHaveLength(1);
    expect(retryWrites.filter(entry => !retryMarkerWrites.includes(entry)).map(entry => entry.sql)).toEqual([]);
    expect(await readWorkerSessionMarkers(jobID)).toEqual([
      { state: 'failed', markerSet: true },
      { state: 'completed', markerSet: true }
    ]);

    // File 1's rows were not re-staged or re-ingested: identical CoreMeasurementIDs.
    const file1IDsAfterRun2 = await fetchIngestedIDs(FILE1_NAME);
    expect(file1IDsAfterRun2).toEqual(file1IDsAfterRun1);

    // The SP-side failure surface (parse reject under file 1's completed batch)
    // was NOT destroyed or duplicated by the retry.
    const file1RejectsAfterRun2 = await fetchRejectIDs(FILE1_NAME);
    expect(file1RejectsAfterRun2).toEqual(file1RejectsAfterRun1);

    // Zero duplicates anywhere: temp drained, exact census row count.
    expect(await countTempRows()).toBe(0);
    const file2IDs = await fetchIngestedIDs(FILE2_NAME);
    expect(file2IDs).toHaveLength(FILE2_VALID_ROW_COUNT);
    const [censusRows] = await connection.query<RowDataPacket[]>(`SELECT COUNT(*) AS count FROM coremeasurements WHERE CensusID = ? AND StemGUID IS NOT NULL`, [
      censusID
    ]);
    expect(Number(censusRows[0].count)).toBe(FILE1_VALID_ROW_COUNT + FILE2_VALID_ROW_COUNT);

    // uploadmetrics still has exactly one completed row per batch (no re-ingest).
    expect(await fetchUploadMetricsStatus(batch1)).toEqual([UPLOADMETRICS_STATUS_COMPLETED]);
  }, 180000);

  it('preserves six parser rejects through an interrupted worker attempt and retry', async () => {
    const jobID = await createTwoFileJob();
    const rejectedRows = Array.from({ length: 5 }, (_, i) => `R${i + 1},1,ACERRU,,${i + 1}.5,2.5,10.5,1.3,${MEASUREMENT_DATE},A`);
    const csv = `${FILE1_CSV}\n${rejectedRows.join('\n')}`;
    failWhenIngesting(FILE2_NAME, INGEST_FAULT_MESSAGE);
    await runJobIfClaimable(jobID, {
      fetchFileText: async file => (file.fileName === FILE1_NAME ? csv : FILE2_CSV)
    });
    sharedState.onJobStatusWrite = null;
    expect((await getBackgroundJob(catalogPool, jobID))?.status).toBe('waiting_retry');
    expect(await fetchRejectIDs(FILE1_NAME)).toHaveLength(6);
    await setNextAttemptPast(jobID);
    await runJobIfClaimable(jobID, {
      fetchFileText: async file => (file.fileName === FILE1_NAME ? csv : FIXTURE_TEXTS[file.fileName])
    });
    expect(await fetchRejectIDs(FILE1_NAME)).toHaveLength(6);
  }, 180000);

  // -------------------------------------------------------------------------
  // 3. Budget exhaustion
  // -------------------------------------------------------------------------

  it('fails permanently after UPLOAD_JOB_MAX_RETRIES transitions with always-failing deps', async () => {
    const jobID = await createTwoFileJob();
    const alwaysFailing: WorkerDeps = {
      fetchFileText: async () => {
        throw new Error('persistent blob outage');
      }
    };

    for (let attempt = 1; attempt <= UPLOAD_JOB_MAX_RETRIES; attempt++) {
      if (attempt > 1) await setNextAttemptPast(jobID);
      await runJobIfClaimable(jobID, alwaysFailing);
      const snapshot = await getBackgroundJob(catalogPool, jobID);
      console.log(`[budget] attempt ${attempt}: status=${snapshot?.status} retryCount=${snapshot?.retryCount}`);
      if (attempt < UPLOAD_JOB_MAX_RETRIES) {
        expect(snapshot!.status).toBe('waiting_retry');
        expect(snapshot!.retryCount).toBe(attempt);
      }
    }

    const finalJob = await getBackgroundJob(catalogPool, jobID);
    console.log(`[budget] final: status=${finalJob?.status} retryCount=${finalJob?.retryCount} lastError=${finalJob?.lastError}`);
    expect(finalJob!.status).toBe('failed');
    expect(finalJob!.phase).toBe('failed');
    expect(finalJob!.retryCount).toBe(UPLOAD_JOB_MAX_RETRIES);
    expect(finalJob!.lastError).toContain('persistent blob outage');
    expect(finalJob!.finishedAt).toBeInstanceOf(Date);
  }, 180000);

  // -------------------------------------------------------------------------
  // 4. Cancellation mid-run
  // -------------------------------------------------------------------------

  it('cancels mid-run: non-completed batch cleaned, completed batch untouched', async () => {
    const jobID = await createTwoFileJob();
    const cancelPoint = whenAboutToIngest(FILE2_NAME, () => requestCancel(jobID));

    await runJobIfClaimable(jobID, healthyDeps());
    expect(cancelPoint.reached(), 'the cancellation must arrive after file 1 ingested and before file 2 did').toBe(true);

    const job = await getBackgroundJob(catalogPool, jobID);
    console.log(`[cancel] job status=${job?.status} phase=${job?.phase}`);
    expect(job!.status).toBe('cancelled');
    expect(job!.phase).toBe('cancelled');

    // File 1's completed batch is untouched: ingested rows AND its recorded
    // parse reject survive (cleaning would have destroyed the reject).
    const batch1 = await batchIDForFile(jobID, FILE1_NAME);
    expect(await fetchUploadMetricsStatus(batch1)).toEqual([UPLOADMETRICS_STATUS_COMPLETED]);
    expect(await fetchIngestedIDs(FILE1_NAME)).toHaveLength(FILE1_VALID_ROW_COUNT);
    expect(await fetchRejectIDs(FILE1_NAME)).toHaveLength(FILE1_REJECT_ROW_COUNT);

    // File 2 was stored but never ingested; its non-completed batch is fully cleaned: no temp rows, no
    // unresolved coremeasurements, no ingested rows.
    expect(await countTempRows(FILE2_NAME)).toBe(0);
    expect(await fetchIngestedIDs(FILE2_NAME)).toHaveLength(0);
    expect(await fetchRejectIDs(FILE2_NAME)).toHaveLength(0);

    // Session released (failed = inactive, scope lock freed).
    const sessionStates = await fetchWorkerSessionStates(jobID);
    console.log(`[cancel] worker session states: ${JSON.stringify(sessionStates)}`);
    expect(sessionStates).toEqual(['failed']);
  }, 180000);

  /**
   * Cancellation has to take effect BETWEEN CHUNKS, not only between files.
   * A census-scale file stages over ~22 chunks; probing only at the file
   * boundary meant a cancel requested during chunk 2 still staged all 22 —
   * minutes of work the user had already asked to stop, and rows that then had
   * to be cleaned up.
   */
  it('stops staging at the next chunk boundary when cancellation arrives mid-file', async () => {
    const originalChunkRows = process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
    // One row per chunk, so FILE1's rows span several chunk boundaries.
    process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = String(CANCEL_PROBE_CHUNK_ROWS);

    const jobID = await createTwoFileJob();
    let stagingInserts = 0;

    sharedState.onSchemaQuery = async (query: string) => {
      if (!TEMPORARY_MEASUREMENTS_INSERT.test(query)) return;
      stagingInserts += 1;
      if (stagingInserts === 1) {
        // The user cancels while chunk 1 is still being written.
        await catalogPool.query(`UPDATE catalog.background_jobs SET Status = 'cancel_requested' WHERE JobID = ? AND Status = 'running'`, [jobID]);
        console.log('[cancel-mid-file] cancel_requested set during the first staging chunk');
      }
    };

    try {
      await runJobIfClaimable(jobID, healthyDeps());
    } finally {
      sharedState.onSchemaQuery = null;
      if (originalChunkRows === undefined) delete process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
      else process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = originalChunkRows;
    }

    const job = await getBackgroundJob(catalogPool, jobID);
    console.log(`[cancel-mid-file] status=${job?.status} stagingInserts=${stagingInserts} (file has ${FILE1_VALID_ROW_COUNT + FILE1_REJECT_ROW_COUNT} rows)`);

    expect(job!.status).toBe('cancelled');
    // The decisive assertion: staging stopped at the first chunk boundary
    // instead of running the file out. Without the between-chunk probe this is
    // one insert per row.
    expect(stagingInserts, 'the chunk after the cancellation must never be staged').toBe(1);

    // Nothing is left behind, and file 2 was never started.
    expect(await countTempRows()).toBe(0);
    expect(await fetchIngestedIDs(FILE1_NAME)).toHaveLength(0);
    expect(await fetchIngestedIDs(FILE2_NAME)).toHaveLength(0);
  }, 180000);

  describe('a Clean Re-Upload that stops before every file is stored keeps the old census', () => {
    const ROWS_PER_CHUNK = 2;
    const CHUNK_ROWS_ENV = 'BACKGROUND_UPLOAD_CHUNK_ROWS';
    const STAGING_FAULT_MESSAGE = 'injected fault while storing the second chunk of file two';

    let originalChunkRows: string | undefined;

    beforeEach(async () => {
      originalChunkRows = process.env[CHUNK_ROWS_ENV];
      process.env[CHUNK_ROWS_ENV] = String(ROWS_PER_CHUNK);
      await insertDirectMeasurements(connection, testData, censusID, PRIOR_MEASUREMENTS);
    });

    afterEach(() => {
      sharedState.onSchemaQuery = null;
      if (originalChunkRows === undefined) delete process.env[CHUNK_ROWS_ENV];
      else process.env[CHUNK_ROWS_ENV] = originalChunkRows;
    });

    /** Runs `action` when the worker is about to store the given 1-based chunk of `fileName`. */
    function whenStoringChunk(fileName: string, chunkNumber: number, action: () => Promise<void> | void): { reached: () => boolean } {
      let chunksSeen = 0;
      sharedState.onSchemaQuery = async (query, params) => {
        if (!TEMPORARY_MEASUREMENTS_INSERT.test(query) || !params.includes(fileName)) return;
        chunksSeen += 1;
        if (chunksSeen === chunkNumber) await action();
      };
      return { reached: () => chunksSeen >= chunkNumber };
    }

    async function expectOldCensusUnchanged(label: string, before: RowDataPacket[]): Promise<void> {
      const after = await censusSnapshot();
      console.log(`[${label}] census rows before=${before.length} after=${after.length} staged=${await countTempRows()}`);
      expect(before, 'setup: the census must hold the prior rows').toHaveLength(PRIOR_MEASUREMENTS.length);
      expect(after, `${label}: every prior coremeasurements row must be unchanged and no row added`).toEqual(before);
    }

    it.each([
      ['first', FILE1_NAME],
      ['second', FILE2_NAME]
    ])(
      'cancelled while the %s file is being stored',
      async (_position, cancelledFileName) => {
        const before = await censusSnapshot();
        const jobID = await createTwoFileJob();
        const cancelPoint = whenStoringChunk(cancelledFileName, 1, () => requestCancel(jobID));

        await runJobIfClaimable(jobID, healthyDeps());

        expect(cancelPoint.reached()).toBe(true);
        expect((await getBackgroundJob(catalogPool, jobID))!.status).toBe('cancelled');
        expect(await countTempRows()).toBe(0);
        await expectOldCensusUnchanged(`cancel in ${cancelledFileName}`, before);
      },
      180000
    );

    it('two-file job failing while file 2 is being stored', async () => {
      const before = await censusSnapshot();
      const jobID = await createTwoFileJob();
      const faultPoint = whenStoringChunk(FILE2_NAME, 2, () => {
        throw new Error(STAGING_FAULT_MESSAGE);
      });

      await runJobIfClaimable(jobID, healthyDeps());

      const job = await getBackgroundJob(catalogPool, jobID);
      expect(faultPoint.reached()).toBe(true);
      expect(job!.status).toBe('waiting_retry');
      expect(job!.lastError).toContain(STAGING_FAULT_MESSAGE);
      await expectOldCensusUnchanged('failure in file 2', before);
    }, 180000);
  });

  /**
   * #507: every chunk of FILE1 shares ONE batchID (assigned once per file,
   * not per chunk — see createSingleFileJob's batchID reuse above and
   * worker.ts's chunkIndex loop). stageMeasurementChunk's file_upload
   * changelog running totals used to be keyed by batchID alone, which
   * collapsed every chunk but the last into nothing. BACKGROUND_UPLOAD_CHUNK_ROWS=2
   * forces FILE1's 6 rows (5 valid + 1 reject, all staged regardless of later
   * validation) into 3 real staging chunks; the changelog's rowCount must sum
   * across all of them and batchCount must equal the chunk count, proving the
   * worker's `chunkIdentity: \`${batchID}:chunk${chunkIndex}\`` produced a
   * DISTINCT identity per chunk rather than every chunk overwriting one slot.
   */
  it('passes a distinct chunkIdentity per chunkIndex so all chunks of one batchID accumulate in the file_upload changelog (#507)', async () => {
    const originalChunkRows = process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
    process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = '2';

    const jobID = await createTwoFileJob();
    try {
      await runJobIfClaimable(jobID, healthyDeps());
    } finally {
      if (originalChunkRows === undefined) delete process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
      else process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = originalChunkRows;
    }

    const job = await getBackgroundJob(catalogPool, jobID);
    expect(job!.status).toBe('completed');
    expect(await fetchIngestedIDs(FILE1_NAME)).toHaveLength(FILE1_VALID_ROW_COUNT);

    const [changelogRows] = await connection.query<RowDataPacket[]>(
      `SELECT RecordID, NewRowState FROM unifiedchangelog WHERE TableName = 'file_upload' AND RecordID LIKE ? ORDER BY ChangeID`,
      [`${FILE1_NAME}::%`]
    );
    expect(changelogRows, 'exactly one file_upload row for this attempt, not one per chunk').toHaveLength(1);
    const metadata = typeof changelogRows[0].NewRowState === 'string' ? JSON.parse(changelogRows[0].NewRowState) : changelogRows[0].NewRowState;
    console.log(`[chunk-identity] FILE1 (6 rows / 2 per chunk = 3 chunks) metadata: ${JSON.stringify(metadata)}`);
    // 6 raw rows (5 valid + 1 parse reject that never reaches staging) split
    // into 3 chunks of 2 — the valid rows actually staged must sum across all
    // 3 chunks, not just reflect whichever chunk happened to run last.
    expect(metadata.rowCount, 'all 3 chunks worth of staged rows must be summed, not just the last chunk').toBe(FILE1_VALID_ROW_COUNT);
    expect(metadata.batchCount, 'one distinct chunk identity per chunkIndex under the SAME batchID').toBe(3);
  }, 180000);

  it('cancel during a retry attempt also cleans prior-attempt batches the attempt never reached', async () => {
    const jobID = await createTwoFileJob();

    // Attempt 1: both files are stored, file 1 fully completes; file 2's ingest crashes AFTER its
    // BatchID was durably assigned in the catalog.
    failWhenIngesting(FILE2_NAME, 'simulated crash after file 2 batch assignment');
    await runJobIfClaimable(jobID, healthyDeps());
    sharedState.onJobStatusWrite = null;
    const parked = await getBackgroundJob(catalogPool, jobID);
    console.log(`[cancel-prior-attempt] after attempt 1: status=${parked?.status} retryCount=${parked?.retryCount}`);
    expect(parked!.status).toBe('waiting_retry');

    const batch1 = await batchIDForFile(jobID, FILE1_NAME);
    const batch2 = await batchIDForFile(jobID, FILE2_NAME);

    // Attempt 1 stored file 2 before it crashed, leaving its temporarymeasurements rows; simulate also a recorded
    // parse reject under file 2's persisted batch (the worker records rejects in the negative index namespace,
    // mirrored here).
    const priorAttemptReject: FileRow = {
      tag: 'W2099',
      stemtag: '1',
      spcode: 'ACERRU',
      quadrat: null,
      lx: '1.0',
      ly: '1.0',
      dbh: '9.9',
      hom: '1.3',
      date: MEASUREMENT_DATE,
      codes: 'A',
      failureReason: 'Missing required field: quadrat'
    };
    await recordInvalidRows(ConnectionManager.getInstance(), { schema, plotID, censusID, fileName: FILE2_NAME, batchID: batch2, sourceRowIndexOffset: -2 }, [
      priorAttemptReject
    ]);
    expect(await countTempRows(FILE2_NAME)).toBe(FILE2_VALID_ROW_COUNT);
    expect(await fetchRejectIDs(FILE2_NAME)).toHaveLength(1);

    // Attempt 2: the user cancels while the worker is probing completed
    // file 1 — BEFORE file 2's iteration starts, so file 2's batch is never
    // assigned in this run and ordinary per-file retry hygiene never touches
    // its prior-attempt artifacts. Only the cancellation cleanup can.
    await setNextAttemptPast(jobID);
    let cancelTriggered = false;
    sharedState.onSchemaQuery = async (query, params) => {
      if (!cancelTriggered && query.includes('uploadmetrics') && query.includes(`status = 'completed'`) && params.includes(batch1)) {
        cancelTriggered = true;
        await catalogPool.query(`UPDATE catalog.background_jobs SET Status = 'cancel_requested' WHERE JobID = ? AND Status = 'running'`, [jobID]);
        console.log('[cancel-prior-attempt] cancel_requested set during file 1 completed-probe');
      }
    };
    const fetchCalls: string[] = [];
    try {
      await runJobIfClaimable(jobID, healthyDeps(fetchCalls));
    } finally {
      sharedState.onSchemaQuery = null;
    }

    expect(cancelTriggered).toBe(true);
    // File 1 was skipped via the completed guard and file 2 was never reached.
    expect(fetchCalls).toEqual([]);

    const job = await getBackgroundJob(catalogPool, jobID);
    console.log(`[cancel-prior-attempt] job status=${job?.status} phase=${job?.phase}`);
    expect(job!.status).toBe('cancelled');
    expect(job!.phase).toBe('cancelled');

    // File 2's prior-attempt artifacts are cleaned even though THIS attempt
    // never assigned its batch — the cleanup unioned the persisted BatchID.
    expect(await countTempRows(FILE2_NAME)).toBe(0);
    expect(await fetchRejectIDs(FILE2_NAME)).toHaveLength(0);

    // File 1's completed batch remains untouched.
    expect(await fetchUploadMetricsStatus(batch1)).toEqual([UPLOADMETRICS_STATUS_COMPLETED]);
    expect(await fetchIngestedIDs(FILE1_NAME)).toHaveLength(FILE1_VALID_ROW_COUNT);
    expect(await fetchRejectIDs(FILE1_NAME)).toHaveLength(FILE1_REJECT_ROW_COUNT);
  }, 180000);

  // -------------------------------------------------------------------------
  // 5. Session conflict — parks WITHOUT RetryCount increment
  // -------------------------------------------------------------------------

  it('parks waiting_retry without burning retry budget when an interactive session owns the scope', async () => {
    // Pre-create an active interactive session for the same plot/census.
    const interactiveSession = await createUploadSession(schema, plotID, censusID, INTERACTIVE_USER, 'interactive-upload.csv', 3);
    console.log(`[session-conflict] interactive session ${interactiveSession.sessionId} state=${interactiveSession.state}`);

    const jobID = await createTwoFileJob();
    const fetchCalls: string[] = [];
    await runJobIfClaimable(jobID, healthyDeps(fetchCalls));

    const job = await getBackgroundJob(catalogPool, jobID);
    console.log(`[session-conflict] job status=${job?.status} retryCount=${job?.retryCount} nextAttemptAt=${job?.nextAttemptAt?.toISOString()}`);
    expect(job!.status).toBe('waiting_retry');
    expect(job!.retryCount).toBe(0); // no budget burn for external contention
    expect(job!.workerID).toBeNull();
    expect(job!.lastError).toContain(interactiveSession.sessionId);
    expect(job!.nextAttemptAt).toBeInstanceOf(Date);

    // The park delay is the short session-conflict delay (allowing DB clock skew margin).
    const deltaSeconds = (job!.nextAttemptAt!.getTime() - Date.now()) / 1000;
    console.log(`[session-conflict] nextAttemptAt delta=${deltaSeconds.toFixed(1)}s (configured ${SESSION_CONFLICT_RETRY_DELAY_SECONDS}s)`);
    expect(deltaSeconds).toBeLessThanOrEqual(SESSION_CONFLICT_RETRY_DELAY_SECONDS + 60);

    // Nothing was processed: no blob fetches, no staged rows.
    expect(fetchCalls).toHaveLength(0);
    expect(await countTempRows()).toBe(0);
  }, 120000);

  it('parks without retry budget when its validation run is cancelled inside the first procedure (#611)', async () => {
    const jobID = await createTwoFileJob();
    const CURRENT_STEP_WRITE = /UPDATE .*validation_runs SET CurrentStep = \?/s;
    const PROCEDURE_STATEMENT = /insert\s+into\s+\S*measurement_error_log/i;
    let cancelledRunID: number | null = null;
    let currentStepWritesAtCancel = 0;

    sharedState.onSchemaQuery = async (query: string) => {
      if (cancelledRunID !== null || !PROCEDURE_STATEMENT.test(query)) return;
      if (!sharedState.statementLog.some(entry => CURRENT_STEP_WRITE.test(entry.sql))) return;
      const [running] = await catalogPool.query<RowDataPacket[]>(
        `SELECT RunID FROM \`${schema}\`.validation_runs WHERE Status = 'running' ORDER BY RunID DESC LIMIT 1`
      );
      cancelledRunID = Number(running[0].RunID);
      await catalogPool.query(`UPDATE \`${schema}\`.validation_runs SET Status = 'cancelled', CompletedAt = NOW() WHERE RunID = ?`, [cancelledRunID]);
      currentStepWritesAtCancel = sharedState.statementLog.filter(entry => CURRENT_STEP_WRITE.test(entry.sql)).length;
      console.log(`[run-cancelled] run ${cancelledRunID} cancelled from a second connection inside its first procedure`);
    };
    try {
      await runJobIfClaimable(jobID, healthyDeps([]));
    } finally {
      sharedState.onSchemaQuery = null;
    }

    const job = await getBackgroundJob(catalogPool, jobID);
    const [runs] = await connection.query<RowDataPacket[]>('SELECT RunID, Status, CompletedSteps, TotalSteps FROM validation_runs ORDER BY RunID');
    const [pending] = await connection.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS pending FROM coremeasurements WHERE CensusID = ? AND StemGUID IS NOT NULL AND IsValidated IS NULL',
      [censusID]
    );
    const [validated] = await connection.query<RowDataPacket[]>(
      'SELECT COUNT(*) AS validated FROM coremeasurements WHERE CensusID = ? AND StemGUID IS NOT NULL AND IsValidated IS NOT NULL',
      [censusID]
    );
    console.log(
      `[run-cancelled] job status=${job?.status} retryCount=${job?.retryCount} runs=${JSON.stringify(runs)} pending=${pending[0].pending} validated=${validated[0].validated}`
    );

    expect(cancelledRunID).not.toBeNull();
    expect(currentStepWritesAtCancel, 'the cancel came after the first step gate, inside its procedure').toBe(1);
    expect(
      Number(runs.find(run => Number(run.RunID) === cancelledRunID)?.TotalSteps),
      'a later procedure existed that could have been dispatched'
    ).toBeGreaterThan(1);
    expect(job!.status).toBe('waiting_retry');
    expect(job!.retryCount).toBe(0);
    expect(job!.lastError, 'the stored error says the run was lost, not that another run is in progress').toContain('no longer active');
    expect(job!.lastError).not.toContain('already in progress');
    expect(sharedState.statementLog.filter(entry => CURRENT_STEP_WRITE.test(entry.sql)).length).toBe(currentStepWritesAtCancel);
    expect(Number(validated[0].validated)).toBe(0);
    expect(Number(pending[0].pending)).toBeGreaterThan(0);
    expect(runs.find(run => Number(run.RunID) === cancelledRunID)?.Status).toBe('cancelled');
  }, 180000);

  // -------------------------------------------------------------------------
  // 6. Lease loss — sweeper reclaim during the run
  // -------------------------------------------------------------------------

  it('abandons silently when the sweeper reclaims the job mid-run; job is claimable again', async () => {
    const jobID = await createTwoFileJob();

    const reclaimedDuringFetch: WorkerDeps = {
      fetchFileText: async file => {
        if (file.fileName === FILE1_NAME) {
          // Simulate the sweeper deciding this worker's lease went stale.
          const reclaimed = await finalizeJobAsSystem(catalogPool, jobID, 'waiting_retry', 'sweeper: heartbeat expired');
          console.log(`[lease-loss] finalizeJobAsSystem during file 1 fetch → ${reclaimed}`);
          expect(reclaimed).toBe(true);
        }
        return FIXTURE_TEXTS[file.fileName];
      }
    };

    // Must resolve without throwing — the stale worker's fenced write aborts silently.
    await expect(runJobIfClaimable(jobID, reclaimedDuringFetch)).resolves.toBeUndefined();

    const job = await getBackgroundJob(catalogPool, jobID);
    console.log(`[lease-loss] post-run: status=${job?.status} workerID=${job?.workerID} retryCount=${job?.retryCount} lastError=${job?.lastError}`);
    // The sweeper's state stands — the stale worker did not stomp it.
    expect(job!.status).toBe('waiting_retry');
    expect(job!.workerID).toBeNull();
    expect(job!.retryCount).toBe(1); // finalizeJobAsSystem increments
    expect(job!.lastError).toBe('sweeper: heartbeat expired');

    // The job is claimable by a fresh worker.
    const reclaim = await claimBackgroundJobForWorker(catalogPool, jobID, `${process.pid}:lease-loss-reclaim-check`);
    console.log(`[lease-loss] re-claim result: workerID=${reclaim?.workerID} status=${reclaim?.status}`);
    expect(reclaim).not.toBeNull();
    expect(reclaim!.status).toBe('running');
  }, 120000);

  // -------------------------------------------------------------------------
  // 7. Crash recovery mid-ingestion — uploadmetrics 'processing' + stale rows
  // -------------------------------------------------------------------------

  it('recovers a crash mid-ingestion of file 1: exactly one clean row set, no duplicate rows or rejects', async () => {
    const jobID = await createTwoFileJob();

    // Phase 1: run the job partially — both files are stored, file 1 ingests fully, then
    // the attempt halts at file 2's ingest so file 1's real post-ingest state
    // (ingested rows, recorded reject, completed uploadmetrics) exists.
    failWhenIngesting(FILE2_NAME, 'halt before file 2 ingests to isolate file 1 state');
    await runJobIfClaimable(jobID, healthyDeps());
    sharedState.onJobStatusWrite = null;
    const batch1 = await batchIDForFile(jobID, FILE1_NAME);
    expect(await fetchUploadMetricsStatus(batch1)).toEqual([UPLOADMETRICS_STATUS_COMPLETED]);
    const ingestedAfterAttempt1 = await fetchIngestedIDs(FILE1_NAME);
    expect(ingestedAfterAttempt1).toHaveLength(FILE1_VALID_ROW_COUNT);
    expect(await fetchRejectIDs(FILE1_NAME)).toHaveLength(FILE1_REJECT_ROW_COUNT);

    // Phase 2: simulate the worker dying MID-INGESTION of file 1 — the
    // uploadmetrics row never reached 'completed', undrained staged temp rows
    // linger, and rows the interrupted run already wrote (ingested rows and
    // the recorded reject) are still present.
    // File 1 fits in one sub-batch, so its metric and any re-staged rows live
    // under the family's first member.
    const batch1Member = buildSubBatchID(batch1, SINGLE_MEMBER_ORDINAL);
    await connection.query(`UPDATE uploadmetrics SET status = 'processing' WHERE batchID = ?`, [batch1Member]);
    await insertStagedTempRow(FILE1_NAME, batch1Member, 'W1004', 'Q02', 15.2);
    await insertStagedTempRow(FILE1_NAME, batch1Member, 'W1005', 'Q03', 25.8);
    await catalogPool.query(
      `UPDATE catalog.background_jobs SET Status = 'queued', NextAttemptAt = NULL, WorkerID = NULL, WorkerHeartbeatAt = NULL WHERE JobID = ?`,
      [jobID]
    );
    console.log(`[crash-recovery] simulated mid-ingestion crash: ${batch1Member} → status=processing, 2 stale temp rows re-staged`);

    // Phase 3: re-run the worker with healthy deps.
    await runJobIfClaimable(jobID, healthyDeps());

    const job = await getBackgroundJob(catalogPool, jobID);
    console.log(`[crash-recovery] post-recovery: status=${job?.status} pct=${job?.percentComplete} processed=${job?.processedRows} failed=${job?.failedRows}`);
    expect(job!.status).toBe('completed');
    expect(job!.percentComplete).toBe(100);

    // Exactly one clean row set: no duplicates anywhere.
    expect(await countTempRows()).toBe(0);
    const file1Ingested = await fetchIngestedIDs(FILE1_NAME);
    const file1Rejects = await fetchRejectIDs(FILE1_NAME);
    const file2Ingested = await fetchIngestedIDs(FILE2_NAME);
    console.log(
      `[crash-recovery] file1 ingested=${JSON.stringify(file1Ingested)} rejects=${JSON.stringify(file1Rejects)} file2 ingested=${JSON.stringify(file2Ingested)}`
    );
    expect(file1Ingested).toHaveLength(FILE1_VALID_ROW_COUNT);
    expect(file1Rejects).toHaveLength(FILE1_REJECT_ROW_COUNT);
    expect(file2Ingested).toHaveLength(FILE2_VALID_ROW_COUNT);

    // Census-wide row count proves no duplicate measurements survived.
    const [censusRows] = await connection.query<RowDataPacket[]>(`SELECT COUNT(*) AS count FROM coremeasurements WHERE CensusID = ? AND StemGUID IS NOT NULL`, [
      censusID
    ]);
    expect(Number(censusRows[0].count)).toBe(FILE1_VALID_ROW_COUNT + FILE2_VALID_ROW_COUNT);
    const [tagDupRows] = await connection.query<RowDataPacket[]>(
      `SELECT t.TreeTag, COUNT(*) AS count
       FROM coremeasurements cm
       JOIN stems s ON s.StemGUID = cm.StemGUID
       JOIN trees t ON t.TreeID = s.TreeID
       WHERE cm.CensusID = ?
       GROUP BY t.TreeTag HAVING COUNT(*) > 1`,
      [censusID]
    );
    console.log(`[crash-recovery] duplicate tags: ${JSON.stringify(tagDupRows)}`);
    expect(tagDupRows).toHaveLength(0);

    // uploadmetrics: file 1's batch is completed again, exactly once.
    expect(await fetchUploadMetricsStatus(batch1)).toEqual([UPLOADMETRICS_STATUS_COMPLETED]);
  }, 180000);

  // -------------------------------------------------------------------------
  // 8. Issue #504 — header-only / entirely blank CSV guard
  //
  // The guard lives in runMeasurementsPipeline (lib/background-jobs/worker.ts),
  // applied to the FULL rawRows array Papa Parse produced for a file, BEFORE
  // the chunk/staging loop — and therefore before cleanupPreviousFileUploads'
  // CensusID-wide DELETE (triggered by the first successfully staged chunk of
  // a CLEAN_REUPLOAD) can ever run for that file. Every scenario below seeds a
  // pre-existing row in the job's own target census AND in a completely
  // unrelated census, so "nothing was deleted" is verified directly against
  // real data rather than inferred from the job's own counters.
  // -------------------------------------------------------------------------

  describe('issue #504 — header-only / blank CSV guard', () => {
    const GUARD_FILE_NAME = 'worker-guard-file.csv';
    let otherCensusID: number;

    beforeAll(async () => {
      const otherCensus = await createAdditionalCensus(connection, testData, {
        plotCensusNumber: 99,
        startDate: '2023-01-01',
        endDate: '2023-12-31'
      });
      otherCensusID = otherCensus.censusID;
    });

    beforeEach(async () => {
      // Reseeded every test: the outer beforeEach just cleared every
      // measurement table. This is the data an unguarded empty Clean
      // Re-Upload would destroy.
      await insertDirectMeasurements(connection, testData, censusID, [
        { treeTag: 'GUARD-TARGET', stemTag: '1', speciesCode: 'ACERRU', quadratName: 'Q01', x: 1.1, y: 1.1, dbh: 11.1, hom: 1.3, date: MEASUREMENT_DATE }
      ]);
      await insertDirectMeasurements(connection, testData, otherCensusID, [
        { treeTag: 'GUARD-OTHER', stemTag: '1', speciesCode: 'ACERRU', quadratName: 'Q01', x: 2.2, y: 2.2, dbh: 22.2, hom: 1.3, date: MEASUREMENT_DATE }
      ]);
    });

    async function countCensusRows(idToCheck: number): Promise<number> {
      const [rows] = await connection.query<RowDataPacket[]>(`SELECT COUNT(*) AS count FROM coremeasurements WHERE CensusID = ?`, [idToCheck]);
      return Number(rows[0].count);
    }

    async function createSingleGuardFileJob(fileName: string, delimiter: string): Promise<number> {
      const job = await createUploadBackgroundJob(
        catalogPool,
        {
          schema,
          plotID,
          censusID,
          uploadMode: UploadMode.CLEAN_REUPLOAD,
          sourceFormat: SourceFormat.csv,
          formType: FormType.measurements,
          payload: { selectedDelimiters: { [fileName]: delimiter } },
          files: [{ fileName, blobContainer: BLOB_CONTAINER, blobName: `uploads/${fileName}`, expectedRows: 0 }]
        },
        TEST_USER
      );
      return job.jobID;
    }

    function depsForText(fileName: string, text: string): WorkerDeps {
      return {
        fetchFileText: async file => {
          if (file.fileName !== fileName) throw new Error(`[guard test] unexpected fetch for ${file.fileName}`);
          return text;
        }
      };
    }

    /** Shared assertions for every single-file blank-CSV scenario below. */
    async function assertJobFailedWithoutDamage(jobID: number, fileName: string): Promise<void> {
      const job = await getBackgroundJob(catalogPool, jobID);
      console.log(`[guard] jobID=${jobID} status=${job?.status} lastError=${job?.lastError}`);
      expect(job!.status).toBe('failed');
      expect(job!.phase).toBe('failed');
      expect(job!.lastError).toMatch(/no data rows/i);
      expect(job!.finishedAt).toBeInstanceOf(Date);

      // Nothing was staged or ingested for the blank file.
      expect(await countTempRows(fileName)).toBe(0);
      expect(await fetchIngestedIDs(fileName)).toHaveLength(0);

      // CRITICAL: the census-wide DELETE that CLEAN_REUPLOAD performs on the
      // first successfully-staged chunk must never have run — both the job's
      // own target census and a completely unrelated census still hold their
      // pre-existing rows.
      expect(await countCensusRows(censusID)).toBe(1);
      expect(await countCensusRows(otherCensusID)).toBe(1);
    }

    it('header-only CSV (comma): job fails permanently, no census data is touched', async () => {
      const jobID = await createSingleGuardFileJob(GUARD_FILE_NAME, ',');
      await runJobIfClaimable(jobID, depsForText(GUARD_FILE_NAME, `${CSV_HEADER}\n`));
      await assertJobFailedWithoutDamage(jobID, GUARD_FILE_NAME);
    }, 120000);

    it('header-only CSV (tab delimiter via selectedDelimiters): job fails permanently, no census data is touched', async () => {
      const tabHeader = CSV_HEADER.split(',').join('\t');
      const jobID = await createSingleGuardFileJob(GUARD_FILE_NAME, '\t');
      await runJobIfClaimable(jobID, depsForText(GUARD_FILE_NAME, `${tabHeader}\n`));
      await assertJobFailedWithoutDamage(jobID, GUARD_FILE_NAME);
    }, 120000);

    it('header-only CSV with a UTF-8 BOM and CRLF line endings: job fails permanently, no census data is touched', async () => {
      const jobID = await createSingleGuardFileJob(GUARD_FILE_NAME, ',');
      await runJobIfClaimable(jobID, depsForText(GUARD_FILE_NAME, `\uFEFF${CSV_HEADER}\r\n\r\n`));
      await assertJobFailedWithoutDamage(jobID, GUARD_FILE_NAME);
    }, 120000);

    it('CSV whose only body lines are delimiter-only/blank cells (kept by skipEmptyLines, not literally empty): job fails permanently, no census data is touched', async () => {
      // skipEmptyLines only drops lines with zero characters; a line of bare
      // commas still reaches Papa Parse's row output as a row of empty-string
      // fields, which is exactly the "structurally blank row" case the guard
      // (not Papa itself) has to catch.
      const text = [CSV_HEADER, ',,,,,,,,,', '   ,  , ,,,,,,,'].join('\n') + '\n';
      const jobID = await createSingleGuardFileJob(GUARD_FILE_NAME, ',');
      await runJobIfClaimable(jobID, depsForText(GUARD_FILE_NAME, text));
      await assertJobFailedWithoutDamage(jobID, GUARD_FILE_NAME);
    }, 120000);

    describe('a file in which no row can be stored', () => {
      const ALL_REJECTED_FILE_NAME = 'worker-all-rejected.csv';
      const ALL_REJECTED_ROW_COUNT = 2;
      const ALL_REJECTED_CSV = [
        CSV_HEADER,
        `W3001,1,ACERRU,,1.5,2.5,10.5,1.3,${MEASUREMENT_DATE},A`,
        `W3002,1,QUERCO,,3.5,4.5,20.4,1.3,${MEASUREMENT_DATE},A`
      ].join('\n');

      it('fails the job permanently and keeps the census when it holds data', async () => {
        const jobID = await createSingleGuardFileJob(ALL_REJECTED_FILE_NAME, ',');

        await runJobIfClaimable(jobID, depsForText(ALL_REJECTED_FILE_NAME, ALL_REJECTED_CSV));

        const job = await getBackgroundJob(catalogPool, jobID);
        console.log(`[nothing stored, full census] status=${job?.status} lastError=${job?.lastError} census=${await countCensusRows(censusID)}`);
        expect(job!.status).toBe('failed');
        expect(job!.lastError).toContain(EXISTING_CENSUS_KEPT_MESSAGE);
        expect(await countCensusRows(censusID), 'the seeded census row is still the only row').toBe(1);
        expect(await fetchRejectIDs(ALL_REJECTED_FILE_NAME), 'no reject was recorded into the census that was kept').toHaveLength(0);
      }, 120000);

      it('continues into an empty census and records its rejects', async () => {
        await connection.query('DELETE FROM coremeasurements WHERE CensusID = ?', [censusID]);
        const jobID = await createSingleGuardFileJob(ALL_REJECTED_FILE_NAME, ',');

        await runJobIfClaimable(jobID, depsForText(ALL_REJECTED_FILE_NAME, ALL_REJECTED_CSV));

        const job = await getBackgroundJob(catalogPool, jobID);
        console.log(`[nothing stored, empty census] status=${job?.status} lastError=${job?.lastError} census=${await countCensusRows(censusID)}`);
        expect(await fetchRejectIDs(ALL_REJECTED_FILE_NAME), 'the rejects are recorded').toHaveLength(ALL_REJECTED_ROW_COUNT);
      }, 120000);
    });

    it('two-file job: a header-only second file fails the job before the valid first file is ingested, and the old census stays', async () => {
      const job = await createUploadBackgroundJob(
        catalogPool,
        {
          schema,
          plotID,
          censusID,
          uploadMode: UploadMode.CLEAN_REUPLOAD,
          sourceFormat: SourceFormat.csv,
          formType: FormType.measurements,
          payload: { selectedDelimiters: { [FILE1_NAME]: ',', [GUARD_FILE_NAME]: ',' } },
          files: [
            { fileName: FILE1_NAME, blobContainer: BLOB_CONTAINER, blobName: `uploads/${FILE1_NAME}`, expectedRows: 6 },
            { fileName: GUARD_FILE_NAME, blobContainer: BLOB_CONTAINER, blobName: `uploads/${GUARD_FILE_NAME}`, expectedRows: 0 }
          ]
        },
        TEST_USER
      );
      const jobID = job.jobID;
      const headerOnlyText = `${CSV_HEADER}\n`;

      await runJobIfClaimable(jobID, {
        fetchFileText: async file => {
          if (file.fileName === FILE1_NAME) return FILE1_CSV;
          if (file.fileName === GUARD_FILE_NAME) return headerOnlyText;
          throw new Error(`[guard test] unexpected fetch for ${file.fileName}`);
        }
      });

      const result = await getBackgroundJob(catalogPool, jobID);
      console.log(`[guard-two-file] status=${result?.status} lastError=${result?.lastError}`);
      expect(result!.status).toBe('failed');
      expect(result!.lastError).toMatch(/no data rows/i);

      // The decisive assertions: file 2 fails while the files are still being stored, so the census is not replaced
      // and file 1 is not ingested; the pre-existing rows of the target census and of an unrelated census both stay.
      expect(await fetchIngestedIDs(FILE1_NAME)).toHaveLength(0);
      expect(await countTempRows(GUARD_FILE_NAME)).toBe(0);
      expect(await fetchIngestedIDs(GUARD_FILE_NAME)).toHaveLength(0);
      expect(await countCensusRows(censusID)).toBe(1);
      expect(await countCensusRows(otherCensusID)).toBe(1);
    }, 180000);

    /**
     * Regression guard for the worker-level blank-row filter (issue #504
     * finding 2): with skipEmptyLines left at its Papa Parse default, a line
     * that is only delimiters/whitespace still parses into a row of blank
     * cells. Before the filter, that row rode into the chunk loop verbatim —
     * and when chunking happens to put it alone in a chunk, that chunk hits
     * EmptyMeasurementUploadError and fails the job AFTER any earlier chunks
     * of the same file were already staged (and, for CLEAN_REUPLOAD, after
     * the first of those earlier chunks already ran the CensusID-wide
     * DELETE). BACKGROUND_UPLOAD_CHUNK_ROWS=1 forces the leading blank line
     * below into its own chunk, reproducing exactly that boundary.
     */
    it('a leading delimiter-only padding line does not fail a chunk boundary: job completes, both real rows ingest', async () => {
      const originalChunkRows = process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
      process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = '1';
      const fileName = 'worker-guard-leading-padding.csv';
      const text =
        [
          CSV_HEADER,
          ',,,,,,,,,',
          `W4001,1,ACERRU,Q01,1.5,2.5,10.5,1.3,${MEASUREMENT_DATE},A`,
          `W4002,1,QUERCO,Q01,3.5,4.5,20.4,1.3,${MEASUREMENT_DATE},A`
        ].join('\n') + '\n';

      try {
        const jobID = await createSingleGuardFileJob(fileName, ',');
        await runJobIfClaimable(jobID, depsForText(fileName, text));

        const job = await getBackgroundJob(catalogPool, jobID);
        console.log(`[guard-leading-pad] status=${job?.status} lastError=${job?.lastError} processedRows=${job?.processedRows}`);
        expect(job!.status).toBe('completed');
        expect(job!.processedRows).toBe(2);

        expect(await fetchIngestedIDs(fileName)).toHaveLength(2);
        expect(await countTempRows(fileName)).toBe(0);
        // CLEAN_REUPLOAD replaced the pre-existing GUARD-TARGET row with
        // exactly this file's 2 real rows.
        expect(await countCensusRows(censusID)).toBe(2);
        // Scope sanity: the unrelated census is untouched by this file's
        // CensusID-wide DELETE.
        expect(await countCensusRows(otherCensusID)).toBe(1);
      } finally {
        if (originalChunkRows === undefined) delete process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
        else process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = originalChunkRows;
      }
    }, 120000);

    /**
     * Same boundary as above, but with the padding AFTER two already-
     * committed real-row chunks — the scenario the finding actually called
     * out ("earlier chunks already committed" before the padding chunk is
     * reached). BACKGROUND_UPLOAD_CHUNK_ROWS=2 with 4 real rows + 2 padding
     * rows means the final chunk would, pre-fix, be ENTIRELY padding.
     */
    it('a trailing delimiter-only padding chunk after committed chunks does not fail the job: all real rows ingest', async () => {
      const originalChunkRows = process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
      process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = '2';
      const fileName = 'worker-guard-trailing-padding.csv';
      const text =
        [
          CSV_HEADER,
          `W3001,1,ACERRU,Q01,1.5,2.5,10.5,1.3,${MEASUREMENT_DATE},A`,
          `W3002,1,QUERCO,Q01,3.5,4.5,20.4,1.3,${MEASUREMENT_DATE},A`,
          `W3003,1,PINUST,Q01,5.5,6.5,30.1,1.3,${MEASUREMENT_DATE},A`,
          `W3004,1,FAGUGR,Q01,7.5,8.5,15.2,1.3,${MEASUREMENT_DATE},A`,
          ',,,,,,,,,',
          '   ,  , ,,,,,,,'
        ].join('\n') + '\n';

      try {
        const jobID = await createSingleGuardFileJob(fileName, ',');
        await runJobIfClaimable(jobID, depsForText(fileName, text));

        const job = await getBackgroundJob(catalogPool, jobID);
        console.log(`[guard-trailing-pad] status=${job?.status} lastError=${job?.lastError} processedRows=${job?.processedRows}`);
        expect(job!.status).toBe('completed');
        expect(job!.processedRows).toBe(4);

        expect(await fetchIngestedIDs(fileName)).toHaveLength(4);
        expect(await countTempRows(fileName)).toBe(0);
        expect(await countCensusRows(censusID)).toBe(4);
        expect(await countCensusRows(otherCensusID)).toBe(1);
      } finally {
        if (originalChunkRows === undefined) delete process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
        else process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = originalChunkRows;
      }
    }, 120000);

    /**
     * Regression guard for the cleanup-ordering fix (issue #504 finding 3):
     * cleanupBatchArtifacts must run AFTER the empty-input guard, not before
     * it. Simulate a batch that already carries staged/unresolved artifacts
     * from an earlier, non-blank attempt (mirroring the "cancel during a
     * retry attempt" pattern above), then retry that SAME batch with a
     * header-only payload. If cleanup ran before the guard, this would have
     * silently deleted those artifacts before failing; with the fix, the
     * blank attempt must fail WITHOUT touching them.
     */
    it('a blank retry attempt fails without deleting artifacts staged by an earlier attempt on the same batch', async () => {
      const fileName = 'worker-guard-cleanup-ordering.csv';
      const FETCH_CRASH_MESSAGE = 'simulated crash after batch assignment, before any staging';

      const jobID = await createSingleGuardFileJob(fileName, ',');
      await runJobIfClaimable(jobID, {
        fetchFileText: async () => {
          throw new Error(FETCH_CRASH_MESSAGE);
        }
      });
      const parked = await getBackgroundJob(catalogPool, jobID);
      console.log(`[guard-cleanup-order] after attempt 1: status=${parked?.status} retryCount=${parked?.retryCount}`);
      expect(parked!.status).toBe('waiting_retry');

      const batchID = await batchIDForFile(jobID, fileName);

      // Seed this batch's prior-attempt artifacts directly, as if an earlier
      // (non-blank) attempt had staged them before this retry cycle began.
      await insertStagedTempRow(fileName, batchID, 'W5001', 'Q01', 12.5);
      await insertStagedTempRow(fileName, batchID, 'W5002', 'Q01', 22.4);
      const priorAttemptReject: FileRow = {
        tag: 'W5099',
        stemtag: '1',
        spcode: 'ACERRU',
        quadrat: null,
        lx: '1.0',
        ly: '1.0',
        dbh: '9.9',
        hom: '1.3',
        date: MEASUREMENT_DATE,
        codes: 'A',
        failureReason: 'Missing required field: quadrat'
      };
      await recordInvalidRows(ConnectionManager.getInstance(), { schema, plotID, censusID, fileName, batchID, sourceRowIndexOffset: -2 }, [priorAttemptReject]);
      expect(await countTempRows(fileName)).toBe(2);
      expect(await fetchRejectIDs(fileName)).toHaveLength(1);

      // Attempt 2 retries the SAME batch with a header-only payload.
      await setNextAttemptPast(jobID);
      await runJobIfClaimable(jobID, depsForText(fileName, `${CSV_HEADER}\n`));

      const job = await getBackgroundJob(catalogPool, jobID);
      console.log(`[guard-cleanup-order] after attempt 2: status=${job?.status} lastError=${job?.lastError}`);
      expect(job!.status).toBe('failed');
      expect(job!.lastError).toMatch(/no data rows/i);

      // The decisive assertion: the blank attempt's own guard fired BEFORE
      // cleanupBatchArtifacts could run for this batch, so the seeded
      // staged rows and reject survive untouched.
      expect(await countTempRows(fileName)).toBe(2);
      expect(await fetchRejectIDs(fileName)).toHaveLength(1);

      // Scope sanity: both censuses' pre-existing rows are also untouched —
      // the guard fired before CLEAN_REUPLOAD's CensusID-wide DELETE could
      // ever run for this batch. The target census holds TWO preserved rows:
      // the beforeEach-seeded GUARD-TARGET row AND the priorAttemptReject row
      // recordInvalidRows just wrote above (also coremeasurements, StemGUID NULL).
      expect(await countCensusRows(censusID)).toBe(2);
      expect(await countCensusRows(otherCensusID)).toBe(1);
    }, 120000);
  });

  // -------------------------------------------------------------------------
  // 9. Batch-family recycle recovery (2026-07-27 Harvard Forest incident)
  //
  // The worker stages every row under its final `<batchID>__subNNN` member and
  // setup ingests those members as staged; nothing owns rows or metrics under
  // the unsuffixed BatchID. Everything keyed on that bare ID — the uploadmetrics
  // completion probe and the retry cleanup — would look at an empty ID. These
  // tests force a multi-member family with a low batch size and prove the worker
  // reasons about the whole family.
  //
  // Measured scope of each test (verified by reverting buildSubBatchPattern to
  // bare-ID semantics and re-running, when setup still split the family itself):
  //   - 'recycled after every sub-batch completed' FAILS without the
  //     family-scoped completion probe. This is the load-bearing regression:
  //     a fully-ingested split file is otherwise re-staged and re-ingested.
  //   - 'recycled mid-family' still passes under bare-ID semantics, because
  //     stageMeasurementChunk's own stale-batch cleanup and the procedure's
  //     per-sub-batch idempotency already cover that path. It is kept as an
  //     end-to-end guard, not as proof of the family-cleanup change; the
  //     discriminating cover for family-scoped unresolved-row deletion lives in
  //     tests/integration/record-invalid-rows.test.ts.
  // -------------------------------------------------------------------------

  describe('batch-family recycle recovery', () => {
    /** Forces FILE1's 5 valid rows into 3 sub-batches (2 + 2 + 1). */
    const SPLIT_THRESHOLD_ROWS = 2;
    const EXPECTED_SUB_BATCH_COUNT = Math.ceil(FILE1_VALID_ROW_COUNT / SPLIT_THRESHOLD_ROWS);

    let previousThreshold: string | undefined;

    beforeEach(() => {
      previousThreshold = process.env.INGESTION_SUB_BATCH_ROWS;
      process.env.INGESTION_SUB_BATCH_ROWS = String(SPLIT_THRESHOLD_ROWS);
    });

    afterEach(() => {
      if (previousThreshold === undefined) delete process.env.INGESTION_SUB_BATCH_ROWS;
      else process.env.INGESTION_SUB_BATCH_ROWS = previousThreshold;
    });

    async function createSingleFileJob(): Promise<number> {
      const job = await createUploadBackgroundJob(
        catalogPool,
        {
          schema,
          plotID,
          censusID,
          uploadMode: UploadMode.CLEAN_REUPLOAD,
          sourceFormat: SourceFormat.csv,
          formType: FormType.measurements,
          payload: { selectedDelimiters: { [FILE1_NAME]: ',' } },
          files: [{ fileName: FILE1_NAME, blobContainer: BLOB_CONTAINER, blobName: `uploads/${FILE1_NAME}`, expectedRows: 6 }]
        },
        TEST_USER
      );
      return job.jobID;
    }

    /** Every uploadmetrics row in the batch family, keyed by batch ID. */
    async function fetchFamilyMetrics(batchID: string): Promise<Record<string, string>> {
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT batchID, status FROM uploadmetrics WHERE batchID = ? OR batchID LIKE ? ESCAPE '\\\\' ORDER BY batchID`,
        [batchID, `${batchID}\\_\\_sub%`]
      );
      return Object.fromEntries(rows.map(row => [String(row.batchID), String(row.status)]));
    }

    async function countFamilyTempRows(batchID: string): Promise<number> {
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS count FROM temporarymeasurements WHERE BatchID = ? OR BatchID LIKE ? ESCAPE '\\\\'`,
        [batchID, `${batchID}\\_\\_sub%`]
      );
      return Number(rows[0].count);
    }

    async function requeueJob(jobID: number): Promise<void> {
      await catalogPool.query(
        `UPDATE catalog.background_jobs SET Status = 'queued', NextAttemptAt = NULL, WorkerID = NULL, WorkerHeartbeatAt = NULL WHERE JobID = ?`,
        [jobID]
      );
    }

    /**
     * Runs the job until its pipeline has returned and kills the worker there. Every sub-batch is ingested,
     * no post-ingestion phase has run and the catalog does not yet say the data is in, which is the latest point a
     * recycled worker can leave a job that still has to go through the pipeline's own recovery.
     */
    async function loadUntilThePipelineReturnsThenDie(jobID: number): Promise<void> {
      const death = killWorkerAtProgressWrite(jobID, JOB_EVENT_COLLAPSING);
      await runJobIfClaimable(jobID, healthyDeps());
      sharedState.onJobStatusWrite = null;
      expect(death.died(), 'the worker died as its pipeline returned').toBe(true);
      expect(await jobEventTypes(jobID), 'nothing in the catalog says the data is in').not.toContain(JOB_EVENT_COLLAPSING);
    }

    /** An attempt that died while ingesting leaves its file in 'staged'. */
    async function requeueJobThatDiedWhileIngesting(jobID: number): Promise<void> {
      await catalogPool.query(`UPDATE catalog.background_job_files SET Status = 'staged' WHERE JobID = ?`, [jobID]);
      await requeueJob(jobID);
    }

    async function fetchIngestedTags(): Promise<string[]> {
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT t.TreeTag FROM coremeasurements cm
         JOIN stems s ON s.StemGUID = cm.StemGUID
         JOIN trees t ON t.TreeID = s.TreeID
         WHERE cm.UploadFileID = ? AND cm.CensusID = ?
         ORDER BY t.TreeTag`,
        [FILE1_NAME, censusID]
      );
      return rows.map(row => String(row.TreeTag));
    }

    it('splits the file and records one completed uploadmetrics row per sub-batch', async () => {
      const jobID = await createSingleFileJob();

      await runJobIfClaimable(jobID, healthyDeps());

      const batchID = await batchIDForFile(jobID, FILE1_NAME);
      const familyMetrics = await fetchFamilyMetrics(batchID);
      console.log(`[split] batchID=${batchID} familyMetrics=${JSON.stringify(familyMetrics)}`);

      // Precondition for the recycle tests below: the file really ingested as a
      // multi-member family, so the unsuffixed ID owns no metric of its own.
      expect(Object.keys(familyMetrics)).toHaveLength(EXPECTED_SUB_BATCH_COUNT);
      expect(familyMetrics[batchID]).toBeUndefined();
      expect(Object.values(familyMetrics).every(status => status === UPLOADMETRICS_STATUS_COMPLETED)).toBe(true);
      expect(await countFamilyTempRows(batchID)).toBe(0);
      expect(await fetchIngestedIDs(FILE1_NAME)).toHaveLength(FILE1_VALID_ROW_COUNT);
    }, 180000);

    it('recycled mid-family: resumes the staged sub-batches without duplicating the completed one', async () => {
      const jobID = await createSingleFileJob();
      await loadUntilThePipelineReturnsThenDie(jobID);
      const batchID = await batchIDForFile(jobID, FILE1_NAME);

      const subBatchIDs = Object.keys(await fetchFamilyMetrics(batchID)).sort();
      expect(subBatchIDs).toHaveLength(EXPECTED_SUB_BATCH_COUNT);
      const [firstSubBatch, ...remainingSubBatches] = subBatchIDs;

      // Rewrite history into "attempt died after the first sub-batch": only
      // that sub-batch's metric survives as completed, the later sub-batches
      // never finished, and their rows are still staged.
      //
      // The stranded rows carry tags that appear NOWHERE in the fixture CSV.
      // That makes the family cleanup observable: if the retry only cleans the
      // unsuffixed BatchID, these rows survive under `__subNNN`, get swept up
      // when the re-split reuses those same sub-batch names, and show up as
      // extra ingested tags. Family-scoped cleanup removes them first.
      const ingestedBefore = await fetchIngestedTags();
      const STRANDED_TAGS = ['W1091', 'W1092', 'W1093'];
      await connection.query(`DELETE FROM uploadmetrics WHERE batchID IN (?)`, [remainingSubBatches]);
      await connection.query(
        `DELETE cm FROM coremeasurements cm
         JOIN stems s ON s.StemGUID = cm.StemGUID
         JOIN trees t ON t.TreeID = s.TreeID
         WHERE cm.UploadFileID = ? AND cm.CensusID = ? AND t.TreeTag IN ('W1003', 'W1004', 'W1005')`,
        [FILE1_NAME, censusID]
      );
      await insertStagedTempRow(FILE1_NAME, remainingSubBatches[0], STRANDED_TAGS[0], 'Q02', 30.1);
      await insertStagedTempRow(FILE1_NAME, remainingSubBatches[0], STRANDED_TAGS[1], 'Q02', 15.2);
      await insertStagedTempRow(FILE1_NAME, remainingSubBatches[1] ?? remainingSubBatches[0], STRANDED_TAGS[2], 'Q03', 25.8);
      await requeueJobThatDiedWhileIngesting(jobID);
      console.log(
        `[split-recycle] simulated death after ${firstSubBatch}; ${remainingSubBatches.length} sub-batch(es) left staged ` +
          `(${await countFamilyTempRows(batchID)} temp rows), ingestedBefore=${JSON.stringify(ingestedBefore)}`
      );

      // The completion probe must NOT declare this family finished, and the
      // retry must clean and resume the whole family rather than the bare ID.
      await runJobIfClaimable(jobID, healthyDeps());

      const job = await getBackgroundJob(catalogPool, jobID);
      const familyMetricsAfter = await fetchFamilyMetrics(batchID);
      const ingestedAfter = await fetchIngestedTags();
      console.log(
        `[split-recycle] status=${job?.status} familyMetrics=${JSON.stringify(familyMetricsAfter)} ` +
          `tempRows=${await countFamilyTempRows(batchID)} ingestedAfter=${JSON.stringify(ingestedAfter)}`
      );

      expect(job!.status).toBe('completed');
      // No family rows may be stranded in staging.
      expect(await countFamilyTempRows(batchID)).toBe(0);
      expect(await countTempRows()).toBe(0);
      // The dead attempt's stranded sub-batch rows were cleaned, not ingested.
      for (const strandedTag of STRANDED_TAGS) {
        expect(ingestedAfter).not.toContain(strandedTag);
      }
      // Exactly one clean row set — every source tag present exactly once.
      expect(ingestedAfter).toEqual(ingestedBefore);
      expect(new Set(ingestedAfter).size).toBe(ingestedAfter.length);
      expect(ingestedAfter).toHaveLength(FILE1_VALID_ROW_COUNT);
      // Every family metric ends completed; none left processing/failed.
      expect(Object.values(familyMetricsAfter).every(status => status === UPLOADMETRICS_STATUS_COMPLETED)).toBe(true);
    }, 180000);

    it('recycled after every sub-batch completed: recognizes family completion and does not re-ingest', async () => {
      const jobID = await createSingleFileJob();
      await loadUntilThePipelineReturnsThenDie(jobID);
      const batchID = await batchIDForFile(jobID, FILE1_NAME);

      const ingestedIDsBefore = await fetchIngestedIDs(FILE1_NAME);
      const rejectIDsBefore = await fetchRejectIDs(FILE1_NAME);
      const familyMetricsBefore = await fetchFamilyMetrics(batchID);
      expect(Object.keys(familyMetricsBefore)).toHaveLength(EXPECTED_SUB_BATCH_COUNT);

      // The worker died AFTER ingestion drained every sub-batch but BEFORE the
      // post-ingestion phases, so the job is runnable again with the whole
      // family already complete.
      await requeueJob(jobID);

      const eventIDBeforeRetry = await newestEventID(jobID);
      sharedState.statementLog = [];
      const fetchedFiles: string[] = [];
      await runJobIfClaimable(jobID, healthyDeps(fetchedFiles));

      const job = await getBackgroundJob(catalogPool, jobID);
      const ingestedIDsAfter = await fetchIngestedIDs(FILE1_NAME);
      const retryEventTypes = await jobEventTypes(jobID, eventIDBeforeRetry);
      console.log(
        `[split-complete-recycle] status=${job?.status} refetchedFiles=${JSON.stringify(fetchedFiles)} retryEvents=${JSON.stringify(retryEventTypes)} ` +
          `idsBefore=${JSON.stringify(ingestedIDsBefore)} idsAfter=${JSON.stringify(ingestedIDsAfter)}`
      );

      expect(job!.status).toBe('completed');
      // The retry went through the pipeline and recognised the completed family there: it neither fetched nor ingested.
      expect(retryEventTypes, 'the retry ran the pipeline').toContain('staging');
      expect(fetchedFiles).toEqual([]);
      expect(loadActivity().ingestCalls).toBe(0);
      // Identical CoreMeasurementIDs prove the rows were never deleted and
      // re-inserted — the completed family was skipped, not redone.
      expect(ingestedIDsAfter).toEqual(ingestedIDsBefore);
      expect(await fetchRejectIDs(FILE1_NAME)).toEqual(rejectIDsBefore);
      // No re-staging, and no extra uploadmetrics rows appeared.
      expect(await countFamilyTempRows(batchID)).toBe(0);
      expect(await fetchFamilyMetrics(batchID)).toEqual(familyMetricsBefore);
    }, 180000);

    /** StemGUID-NULL rows for one family batch ID, with identifying fields. */
    async function fetchUnresolvedRowsForBatch(subBatchID: string): Promise<Array<{ tag: string; sourceRowIndex: number; description: string }>> {
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT RawTreeTag, SourceRowIndex, Description FROM coremeasurements
         WHERE UploadFileID = ? AND CensusID = ? AND UploadBatchID = ? AND StemGUID IS NULL
         ORDER BY SourceRowIndex`,
        [FILE1_NAME, censusID, subBatchID]
      );
      return rows.map(row => ({ tag: String(row.RawTreeTag), sourceRowIndex: Number(row.SourceRowIndex), description: String(row.Description) }));
    }

    it('recycled mid-family: the completed sub-batch keeps its proc-recorded failure rows through the retry', async () => {
      // THE A1 DEFECT: retry cleanup deleted StemGUID-NULL rows for the WHOLE
      // family, destroying failure rows the proc recorded for already-completed
      // sub-batches — which the idempotent re-run then skips and never
      // regenerates. Net silent loss of recorded failures.
      const PRESERVED_FAILURE_TAG = 'W1PRESERVE';
      const PRESERVED_FAILURE_INDEX = 424242; // positive = proc-keyed namespace
      const PRESERVED_FAILURE_REASON = 'Planted proc-recorded failure: must survive family retry cleanup';

      const jobID = await createSingleFileJob();
      await loadUntilThePipelineReturnsThenDie(jobID);
      const batchID = await batchIDForFile(jobID, FILE1_NAME);

      const subBatchIDs = Object.keys(await fetchFamilyMetrics(batchID)).sort();
      const [firstSubBatch, ...remainingSubBatches] = subBatchIDs;

      // Plant a failure row AS IF bulkingestionprocess recorded it while
      // completing the first sub-batch (StemGUID NULL, positive proc-style
      // SourceRowIndex, under the COMPLETED sub-batch's ID).
      await connection.query(
        `INSERT INTO coremeasurements
           (CensusID, StemGUID, MeasurementDate, UploadFileID, UploadBatchID, RawTreeTag, SourceRowIndex, Description, IsActive)
         VALUES (?, NULL, ?, ?, ?, ?, ?, ?, 1)`,
        [censusID, MEASUREMENT_DATE, FILE1_NAME, firstSubBatch, PRESERVED_FAILURE_TAG, PRESERVED_FAILURE_INDEX, PRESERVED_FAILURE_REASON]
      );

      // Simulate the attempt dying after the first sub-batch: later sub-batch
      // metrics gone, their ingested rows gone, their rows back in staging.
      await connection.query(`DELETE FROM uploadmetrics WHERE batchID IN (?)`, [remainingSubBatches]);
      await connection.query(
        `DELETE cm FROM coremeasurements cm
         JOIN stems s ON s.StemGUID = cm.StemGUID
         JOIN trees t ON t.TreeID = s.TreeID
         WHERE cm.UploadFileID = ? AND cm.CensusID = ? AND t.TreeTag IN ('W1003', 'W1004', 'W1005')`,
        [FILE1_NAME, censusID]
      );
      await insertStagedTempRow(FILE1_NAME, remainingSubBatches[0], 'W1003', 'Q02', 30.1);
      await requeueJobThatDiedWhileIngesting(jobID);

      await runJobIfClaimable(jobID, healthyDeps());

      const job = await getBackgroundJob(catalogPool, jobID);
      const preservedRows = await fetchUnresolvedRowsForBatch(firstSubBatch);
      console.log(`[a1-preserve] status=${job?.status} preservedRows=${JSON.stringify(preservedRows)}`);

      expect(job!.status).toBe('completed');
      // The planted failure row survived the retry byte-for-byte — the family
      // cleanup excluded the completed sub-batch instead of wiping it.
      const survivor = preservedRows.find(row => row.sourceRowIndex === PRESERVED_FAILURE_INDEX);
      expect(survivor, `completed sub-batch ${firstSubBatch} lost its proc-recorded failure row`).toBeDefined();
      expect(survivor!.tag).toBe(PRESERVED_FAILURE_TAG);
      expect(survivor!.description).toBe(PRESERVED_FAILURE_REASON);
      // And the resumed sub-batches still ingested to a clean, complete set.
      expect(await countFamilyTempRows(batchID)).toBe(0);
      expect(await fetchIngestedTags()).toHaveLength(FILE1_VALID_ROW_COUNT);
    }, 180000);

    it('assigns sub-batch membership in staging order (deterministic split canary)', async () => {
      // A2: the split UPDATE now carries ORDER BY id, so sub-batch membership
      // is pinned to staging order (= file order). Contiguous, ordered
      // SourceRowIndex ranges per sub-batch are the observable consequence —
      // an unordered LIMIT that ever returns could interleave them.
      const jobID = await createSingleFileJob();
      await runJobIfClaimable(jobID, healthyDeps());
      const batchID = await batchIDForFile(jobID, FILE1_NAME);

      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT UploadBatchID, MIN(SourceRowIndex) AS minIdx, MAX(SourceRowIndex) AS maxIdx, COUNT(*) AS n
         FROM coremeasurements
         WHERE UploadFileID = ? AND CensusID = ? AND StemGUID IS NOT NULL
         GROUP BY UploadBatchID ORDER BY UploadBatchID`,
        [FILE1_NAME, censusID]
      );
      console.log(`[a2-split-order] ${JSON.stringify(rows)}`);
      expect(rows.length).toBeGreaterThan(1);
      let previousMax = -Infinity;
      for (const row of rows) {
        const minIdx = Number(row.minIdx);
        const maxIdx = Number(row.maxIdx);
        expect(maxIdx - minIdx + 1, `sub-batch ${row.UploadBatchID} rows must be contiguous in staging order`).toBe(Number(row.n));
        expect(minIdx, `sub-batch ${row.UploadBatchID} must start after the previous sub-batch ends`).toBeGreaterThan(previousMax);
        previousMax = maxIdx;
      }
      void batchID;
    }, 180000);

    it('surfaces exhausted-retry moved rows on the job record instead of finalizing as a clean success', async () => {
      // A3: a sub-batch that exhausts every attempt moves its rows to
      // unresolved coremeasurements; the job must NOT read as a clean success.
      const jobID = await createSingleFileJob();

      // Fail every CALL for the first sub-batch with a plain retryable error so
      // the loop exhausts all attempts and moves that sub-batch's rows.
      const FIRST_SUB_SUFFIX = '__sub001';
      sharedState.onSchemaQuery = (query, params) => {
        if (query.includes('bulkingestionprocess') && String(params?.[1] ?? '').endsWith(FIRST_SUB_SUFFIX)) {
          throw new Error('Injected deterministic procedure failure for A3');
        }
      };
      try {
        await runJobIfClaimable(jobID, healthyDeps());
      } finally {
        sharedState.onSchemaQuery = null;
      }

      const job = await getBackgroundJob(catalogPool, jobID);
      const jobDetails = await getBackgroundJobWithDetails(catalogPool, jobID);
      const fileRecord = jobDetails!.files.find(file => file.fileName === FILE1_NAME)!;
      const [events] = await catalogPool.query<RowDataPacket[]>(
        `SELECT Message FROM catalog.background_job_events WHERE JobID = ? AND EventType = 'completed' ORDER BY EventID DESC LIMIT 1`,
        [jobID]
      );
      console.log(`[a3-surface] status=${job?.status} jobFailedRows=${job?.failedRows} fileFailedRows=${fileRecord.failedRows} event=${events[0]?.Message}`);

      expect(job!.status).toBe('completed');
      // The two moved rows of sub001 (SPLIT_THRESHOLD_ROWS) count on the job
      // and file records, on top of the fixture's parse reject.
      expect(job!.failedRows).toBe(FILE1_REJECT_ROW_COUNT + SPLIT_THRESHOLD_ROWS);
      expect(fileRecord.failedRows).toBe(FILE1_REJECT_ROW_COUNT + SPLIT_THRESHOLD_ROWS);
      expect(String(events[0]?.Message)).toContain('unresolved');
    }, 180000);

    it('cancel-path cleanup preserves completed sub-batch failure rows and removes abandoned-sub residue', async () => {
      // A4/A5 shared logic (cleanupCancelledUnclaimedJobArtifacts): a family
      // that LOOKS completed can hide unresolved rows under sub-batch IDs that
      // never earned a metric (mid-batch abort residue). Cleanup must remove
      // exactly those while preserving completed sub-batches' failure rows —
      // and must not touch a genuinely completed family at all.
      const PRESERVED_TAG = 'W1KEEPME';
      const ABANDONED_TAG = 'W1RESIDUE';

      const jobID = await createSingleFileJob();
      await runJobIfClaimable(jobID, healthyDeps());
      const batchID = await batchIDForFile(jobID, FILE1_NAME);
      const subBatchIDs = Object.keys(await fetchFamilyMetrics(batchID)).sort();
      const [firstSubBatch, secondSubBatch] = subBatchIDs;
      const jobDetails = await getBackgroundJobWithDetails(catalogPool, jobID);

      // Genuinely completed family: cleanup is a no-op.
      const rejectIDsBefore = await fetchRejectIDs(FILE1_NAME);
      await cleanupCancelledUnclaimedJobArtifacts(ConnectionManager.getInstance(), jobDetails!);
      expect(await fetchRejectIDs(FILE1_NAME), 'completed family must be untouched').toEqual(rejectIDsBefore);

      // Now craft the A5 state: the second sub-batch's metric vanishes (as if
      // it never completed) and it holds mid-abort unresolved residue, while
      // the first (still completed) sub-batch holds a proc-recorded failure.
      await connection.query(`DELETE FROM uploadmetrics WHERE batchID = ?`, [secondSubBatch]);
      await connection.query(
        `INSERT INTO coremeasurements
           (CensusID, StemGUID, MeasurementDate, UploadFileID, UploadBatchID, RawTreeTag, SourceRowIndex, Description, IsActive)
         VALUES (?, NULL, ?, ?, ?, ?, 515151, 'proc-recorded failure on completed sub-batch', 1),
                (?, NULL, ?, ?, ?, ?, 626262, 'mid-abort residue on abandoned sub-batch', 1)`,
        [censusID, MEASUREMENT_DATE, FILE1_NAME, firstSubBatch, PRESERVED_TAG, censusID, MEASUREMENT_DATE, FILE1_NAME, secondSubBatch, ABANDONED_TAG]
      );

      await cleanupCancelledUnclaimedJobArtifacts(ConnectionManager.getInstance(), jobDetails!);

      const firstRows = await fetchUnresolvedRowsForBatch(firstSubBatch);
      const secondRows = await fetchUnresolvedRowsForBatch(secondSubBatch);
      console.log(`[a4a5-cleanup] first=${JSON.stringify(firstRows)} second=${JSON.stringify(secondRows)}`);

      expect(
        firstRows.some(row => row.tag === PRESERVED_TAG),
        'completed sub-batch failure row must survive cancel cleanup'
      ).toBe(true);
      expect(secondRows, 'abandoned sub-batch residue must be removed').toHaveLength(0);
      const [deletedAudit] = await connection.query<RowDataPacket[]>(
        `SELECT ChangedBy, OldRowState FROM unifiedchangelog WHERE TableName = 'coremeasurements' AND Operation = 'DELETE'
         AND JSON_UNQUOTE(JSON_EXTRACT(OldRowState, '$.RawTreeTag')) IN (?, ?)`,
        [PRESERVED_TAG, ABANDONED_TAG]
      );
      expect(deletedAudit).toHaveLength(1);
      expect(deletedAudit[0].ChangedBy).toBe(TEST_USER);
      expect(deletedAudit[0].OldRowState.RawTreeTag).toBe(ABANDONED_TAG);
    }, 180000);
  });

  // -------------------------------------------------------------------------
  // 9. Pre-partitioned staging — the worker stages each row under its final
  //    `__subNNN` member, so setup has nothing left under the original ID to
  //    split and never issues the BatchID UPDATE.
  // -------------------------------------------------------------------------

  describe('pre-partitioned staging', () => {
    const PREPARTITION_SUB_BATCH_ROWS = 4;
    const PREPARTITION_CHUNK_ROWS = 3;
    const PREPARTITION_ROW_COUNT = PREPARTITION_SUB_BATCH_ROWS * 2 + 1;
    const EXPECTED_MEMBER_ROW_COUNTS = [PREPARTITION_SUB_BATCH_ROWS, PREPARTITION_SUB_BATCH_ROWS, 1];
    const PREPARTITION_FILE_NAME = 'worker-prepartitioned.csv';
    const PREPARTITION_QUADRATS = ['Q01', 'Q02', 'Q03'];
    const PREPARTITION_CSV = [
      CSV_HEADER,
      ...Array.from({ length: PREPARTITION_ROW_COUNT }, (_, rowIndex) => {
        const tag = `W9${String(rowIndex + 1).padStart(3, '0')}`;
        const quadrat = PREPARTITION_QUADRATS[rowIndex % PREPARTITION_QUADRATS.length];
        return `${tag},1,ACERRU,${quadrat},${rowIndex + 0.5},${rowIndex + 1.5},${10 + rowIndex},1.3,${MEASUREMENT_DATE},A`;
      })
    ].join('\n');
    /** The family-discovery aggregate setup runs before it takes the ingestion lock. */
    const SETUP_FAMILY_DISCOVERY = /COUNT\(DISTINCT PlotID\) AS plotCount[\s\S]*GROUP BY BatchID/i;
    const SPLIT_BATCH_ID_UPDATE = /UPDATE[\s\S]*temporarymeasurements[\s\S]*SET BatchID/i;

    let previousSubBatchRows: string | undefined;
    let previousChunkRows: string | undefined;

    beforeEach(() => {
      previousSubBatchRows = process.env.INGESTION_SUB_BATCH_ROWS;
      previousChunkRows = process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
      process.env.INGESTION_SUB_BATCH_ROWS = String(PREPARTITION_SUB_BATCH_ROWS);
      process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = String(PREPARTITION_CHUNK_ROWS);
    });

    afterEach(() => {
      if (previousSubBatchRows === undefined) delete process.env.INGESTION_SUB_BATCH_ROWS;
      else process.env.INGESTION_SUB_BATCH_ROWS = previousSubBatchRows;
      if (previousChunkRows === undefined) delete process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
      else process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = previousChunkRows;
    });

    it('stages a 9-row file as three sub-batch members across chunk boundaries and ingests every row without a split UPDATE', async () => {
      const job = await createUploadBackgroundJob(
        catalogPool,
        {
          schema,
          plotID,
          censusID,
          uploadMode: UploadMode.CLEAN_REUPLOAD,
          sourceFormat: SourceFormat.csv,
          formType: FormType.measurements,
          payload: { selectedDelimiters: { [PREPARTITION_FILE_NAME]: ',' } },
          files: [
            {
              fileName: PREPARTITION_FILE_NAME,
              blobContainer: BLOB_CONTAINER,
              blobName: `uploads/${PREPARTITION_FILE_NAME}`,
              expectedRows: PREPARTITION_ROW_COUNT
            }
          ]
        },
        TEST_USER
      );
      const jobID = job.jobID;

      const splitUpdates: string[] = [];
      let membersAtSetup: Array<{ batchID: string; rowCount: number }> | null = null;
      sharedState.onSchemaQuery = async query => {
        if (SPLIT_BATCH_ID_UPDATE.test(query)) splitUpdates.push(query.replace(/\s+/g, ' ').trim());
        if (membersAtSetup !== null || !SETUP_FAMILY_DISCOVERY.test(query)) return;
        const [rows] = await connection.query<RowDataPacket[]>(
          `SELECT BatchID, COUNT(*) AS rowCount FROM temporarymeasurements WHERE FileID = ? GROUP BY BatchID ORDER BY BatchID`,
          [PREPARTITION_FILE_NAME]
        );
        membersAtSetup = rows.map(row => ({ batchID: String(row.BatchID), rowCount: Number(row.rowCount) }));
        console.log(`[prepartition] staged members seen at setup discovery: ${JSON.stringify(membersAtSetup)}`);
      };

      try {
        await runJobIfClaimable(jobID, { fetchFileText: async () => PREPARTITION_CSV });
      } finally {
        sharedState.onSchemaQuery = null;
      }

      const batchID = await batchIDForFile(jobID, PREPARTITION_FILE_NAME);
      const finishedJob = await getBackgroundJob(catalogPool, jobID);
      const ingestedIDs = await fetchIngestedIDs(PREPARTITION_FILE_NAME);
      const [metricRows] = await connection.query<RowDataPacket[]>(
        `SELECT batchID, status FROM uploadmetrics WHERE batchID LIKE ? ${LIKE_ESCAPE_CLAUSE} ORDER BY batchID`,
        [buildSubBatchPattern(batchID)]
      );
      console.log(
        `[prepartition] batchID=${batchID} status=${finishedJob?.status} lastError=${finishedJob?.lastError ?? 'none'} ` +
          `ingested=${ingestedIDs.length}/${PREPARTITION_ROW_COUNT} tempRowsLeft=${await countTempRows(PREPARTITION_FILE_NAME)} ` +
          `metrics=${JSON.stringify(metricRows)} splitUpdates=${JSON.stringify(splitUpdates)}`
      );

      expect(membersAtSetup, 'setup discovery never ran').not.toBeNull();
      const expectedMembers = EXPECTED_MEMBER_ROW_COUNTS.map((rowCount, memberIndex) => ({
        batchID: buildSubBatchID(batchID, memberIndex + 1),
        rowCount
      }));
      expect(membersAtSetup, 'every row must already sit under its final sub-batch, none under the original ID').toEqual(expectedMembers);
      expect(splitUpdates, 'setup must not rewrite BatchID on a pre-partitioned family').toEqual([]);
      expect(finishedJob!.status, 'staging verification and ingestion must both pass').toBe('completed');
      expect(ingestedIDs).toHaveLength(PREPARTITION_ROW_COUNT);
      expect(await countTempRows(PREPARTITION_FILE_NAME)).toBe(0);
      expect(metricRows.map(row => [String(row.batchID), String(row.status)])).toEqual(
        expectedMembers.map(member => [member.batchID, UPLOADMETRICS_STATUS_COMPLETED])
      );
    }, 180000);
  });

  describe('issue #524 — TotalRows recorded from the parsed row count', () => {
    const PARSED_ROW_COUNT = 20;
    const COUNT_FILE_NAME = 'worker-parsed-count.csv';
    const COUNT_QUADRATS = ['Q01', 'Q02', 'Q03'];
    const COUNT_CSV = [
      CSV_HEADER,
      ...Array.from({ length: PARSED_ROW_COUNT }, (_, rowIndex) => {
        const tag = `T524${String(rowIndex + 1).padStart(3, '0')}`;
        const quadrat = COUNT_QUADRATS[rowIndex % COUNT_QUADRATS.length];
        return `${tag},1,ACERRU,${quadrat},${rowIndex + 0.5},${rowIndex + 1.5},${10 + rowIndex},1.3,${MEASUREMENT_DATE},A`;
      })
    ].join('\n');

    it('records TotalRows = 20 for a 20-row CSV whose job was created with expectedRows null', async () => {
      const job = await createUploadBackgroundJob(
        catalogPool,
        {
          schema,
          plotID,
          censusID,
          uploadMode: UploadMode.CLEAN_REUPLOAD,
          sourceFormat: SourceFormat.csv,
          formType: FormType.measurements,
          payload: { selectedDelimiters: { [COUNT_FILE_NAME]: ',' } },
          files: [{ fileName: COUNT_FILE_NAME, blobContainer: BLOB_CONTAINER, blobName: `uploads/${COUNT_FILE_NAME}`, expectedRows: null }]
        },
        TEST_USER
      );
      const createdJob = await getBackgroundJob(catalogPool, job.jobID);

      await runJobIfClaimable(job.jobID, { fetchFileText: async () => COUNT_CSV });

      const finishedJob = await getBackgroundJobWithDetails(catalogPool, job.jobID);
      const fileExpectedRows = finishedJob!.files[0].expectedRows;
      console.log(
        `[#524 TotalRows] created totalRows=${createdJob?.totalRows} -> status=${finishedJob?.status} lastError=${finishedJob?.lastError ?? 'none'} ` +
          `totalRows=${finishedJob?.totalRows} processedRows=${finishedJob?.processedRows} file.expectedRows=${fileExpectedRows}`
      );
      expect(createdJob!.totalRows, 'precondition: the client sent no row count').toBe(0);
      expect(finishedJob!.status).toBe('completed');
      expect(finishedJob!.totalRows).toBe(PARSED_ROW_COUNT);
      expect(finishedJob!.processedRows).toBe(PARSED_ROW_COUNT);
      expect(fileExpectedRows).toBe(PARSED_ROW_COUNT);
    }, 180000);

    it('records ExpectedRows = 0 and TotalRows = 0 for a header-only CSV, which still fails the job under #504', async () => {
      const HEADER_ONLY_FILE_NAME = 'worker-parsed-count-header-only.csv';
      const CLIENT_CLAIMED_ROWS = 5;
      const job = await createUploadBackgroundJob(
        catalogPool,
        {
          schema,
          plotID,
          censusID,
          uploadMode: UploadMode.CLEAN_REUPLOAD,
          sourceFormat: SourceFormat.csv,
          formType: FormType.measurements,
          payload: { selectedDelimiters: { [HEADER_ONLY_FILE_NAME]: ',' } },
          files: [
            { fileName: HEADER_ONLY_FILE_NAME, blobContainer: BLOB_CONTAINER, blobName: `uploads/${HEADER_ONLY_FILE_NAME}`, expectedRows: CLIENT_CLAIMED_ROWS }
          ]
        },
        TEST_USER
      );
      const createdJob = await getBackgroundJob(catalogPool, job.jobID);

      await runJobIfClaimable(job.jobID, { fetchFileText: async () => `${CSV_HEADER}\n` });

      const finishedJob = await getBackgroundJobWithDetails(catalogPool, job.jobID);
      const fileExpectedRows = finishedJob!.files[0].expectedRows;
      console.log(
        `[#524 header-only] created totalRows=${createdJob?.totalRows} -> status=${finishedJob?.status} lastError=${finishedJob?.lastError ?? 'none'} ` +
          `totalRows=${finishedJob?.totalRows} file.expectedRows=${fileExpectedRows}`
      );
      expect(createdJob!.totalRows, 'precondition: the client claimed a non-zero row count').toBe(CLIENT_CLAIMED_ROWS);
      expect(finishedJob!.status).toBe('failed');
      expect(finishedJob!.lastError).toMatch(/no data rows/i);
      expect(fileExpectedRows).toBe(0);
      expect(finishedJob!.totalRows).toBe(0);
    }, 120000);
  });
  // -------------------------------------------------------------------------
  // Issue #555 — the census is replaced in its own transactions, never inside the staging transaction
  // -------------------------------------------------------------------------

  describe('issue #555 — census replacement runs in its own transactions, never in the staging transaction', () => {
    const PRIOR_CENSUS_BATCH_ID = 'prior-census-batch';
    const PRIOR_CENSUS_FILE_ID = 'prior.csv';
    const PRIOR_BATCH_AUDIT_JSON_PATH = '$.UploadBatchID';
    const PRIOR_ROWS_BEYOND_ONE_WINDOW = 37;
    const PRIOR_ROW_COUNT = CENSUS_REPLACEMENT_DELETE_CHUNK_SIZE + PRIOR_ROWS_BEYOND_ONE_WINDOW;
    const CONTROL_ROW_COUNT = 5;
    const CONTROL_PLOT_CENSUS_NUMBER = 98;
    const CONTROL_FILE_ID = 'control.csv';
    const CONTROL_BATCH_ID = 'control-batch';
    const FAILED_WINDOW_ORDINAL = 2;
    const SESSION_STATE_FAILED = 'failed';
    const JOB_STATUS_WAITING_RETRY = 'waiting_retry';
    const JOB_STATUS_COMPLETED = 'completed';
    const INJECTED_FAULT_MESSAGE = 'injected fault in the second census-replacement window';

    class InjectedReplacementFault extends Error {
      constructor() {
        super(INJECTED_FAULT_MESSAGE);
        this.name = 'InjectedReplacementFault';
      }
    }

    let controlCensusID: number;

    beforeAll(async () => {
      const controlCensus = await createAdditionalCensus(connection, testData, {
        plotCensusNumber: CONTROL_PLOT_CENSUS_NUMBER,
        startDate: '2022-01-01',
        endDate: '2022-12-31'
      });
      controlCensusID = controlCensus.censusID;
    });

    /** Parked rows (StemGUID NULL), each with one error link, as an earlier upload attempt leaves them. */
    async function seedPriorCensusRows(count: number): Promise<void> {
      await connection.query(`SET SESSION cte_max_recursion_depth = ?`, [count + 1]);
      await connection.query(
        `INSERT INTO coremeasurements (CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, MeasuredHOM,
           UploadFileID, UploadBatchID, RawTreeTag, SourceRowIndex, IsActive)
         WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
         SELECT ?, NULL, FALSE, '2024-03-15', 1.0, 1.0, ?, ?, CONCAT('P', n), n, 1 FROM seq`,
        [count, censusID, PRIOR_CENSUS_FILE_ID, PRIOR_CENSUS_BATCH_ID]
      );
      await connection.query(
        `INSERT INTO measurement_errors (ErrorSource, ErrorCode, ErrorMessage) VALUES ('ingestion','SQL_EXCEPTION','Ingestion SQL exception')
         ON DUPLICATE KEY UPDATE ErrorID = LAST_INSERT_ID(ErrorID)`
      );
      await connection.query(
        `INSERT INTO measurement_error_log (MeasurementID, ErrorID, IsResolved, CreatedAt)
         SELECT CoreMeasurementID, LAST_INSERT_ID(), FALSE, NOW() FROM coremeasurements WHERE CensusID = ? AND UploadBatchID = ?`,
        [censusID, PRIOR_CENSUS_BATCH_ID]
      );
    }

    async function seedControlCensusRows(): Promise<void> {
      for (let rowIndex = 1; rowIndex <= CONTROL_ROW_COUNT; rowIndex++) {
        await connection.query(
          `INSERT INTO coremeasurements (CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, MeasuredHOM,
             UploadFileID, UploadBatchID, RawTreeTag, SourceRowIndex, IsActive)
           VALUES (?, NULL, FALSE, '2024-03-15', 1.0, 1.0, ?, ?, ?, ?, 1)`,
          [controlCensusID, CONTROL_FILE_ID, CONTROL_BATCH_ID, `C${rowIndex}`, rowIndex]
        );
      }
    }

    async function fingerprintCensus(fingerprintCensusID: number): Promise<{ rows: number; contentCrc: string; deleteAudits: number }> {
      const [measurement] = await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CRC32(CONCAT_WS('#', CoreMeasurementID, StemGUID, MeasurementDate, MeasuredDBH, MeasuredHOM, RawTreeTag, IsActive))), 0) AS contentCrc
         FROM coremeasurements WHERE CensusID = ?`,
        [fingerprintCensusID]
      );
      const [audits] = await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS total FROM unifiedchangelog WHERE TableName = 'coremeasurements' AND Operation = 'DELETE' AND CensusID = ?`,
        [fingerprintCensusID]
      );
      return { rows: Number(measurement[0].total), contentCrc: String(measurement[0].contentCrc), deleteAudits: Number(audits[0].total) };
    }

    async function countPriorRows(): Promise<number> {
      const [rows] = await connection.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM coremeasurements WHERE CensusID = ? AND UploadBatchID = ?`, [
        censusID,
        PRIOR_CENSUS_BATCH_ID
      ]);
      return Number(rows[0].total);
    }

    /**
     * The replacement's Recent Changes record: one census_replacement summary row per upload, retries included,
     * the measurements they count, and any per-row DELETE audit of a prior-batch row (there must be none).
     */
    async function readReplacementRecord(): Promise<{ summaryRows: number; summarizedDeletes: number; perRowAudits: number }> {
      const [summaries] = await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS summaryRows, COALESCE(SUM(JSON_EXTRACT(OldRowState, '$.deletedRowCounts.coremeasurements')), 0) AS summarizedDeletes
         FROM unifiedchangelog WHERE TableName = 'census_replacement' AND Operation = 'DELETE' AND CensusID = ?`,
        [censusID]
      );
      const [perRow] = await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS total FROM unifiedchangelog
         WHERE TableName = 'coremeasurements' AND Operation = 'DELETE' AND CensusID = ?
           AND JSON_UNQUOTE(JSON_EXTRACT(OldRowState, ?)) = ?`,
        [censusID, PRIOR_BATCH_AUDIT_JSON_PATH, PRIOR_CENSUS_BATCH_ID]
      );
      return {
        summaryRows: Number(summaries[0].summaryRows),
        summarizedDeletes: Number(summaries[0].summarizedDeletes),
        perRowAudits: Number(perRow[0].total)
      };
    }

    it('the transaction that stages chunk 0 issues no census-replacement statement (catches: worker not wired; replacement left inside the staging transaction)', async () => {
      await seedPriorCensusRows(PRIOR_ROW_COUNT);
      await seedControlCensusRows();
      const controlBefore = await fingerprintCensus(controlCensusID);
      const jobID = await createTwoFileJob();

      await runJobIfClaimable(jobID, healthyDeps());

      const job = await getBackgroundJob(catalogPool, jobID);
      const firstStagingInsert = sharedState.statementLog.find(entry => TEMPORARY_MEASUREMENTS_INSERT.test(entry.sql));
      expect(firstStagingInsert, 'the job must have staged at least one chunk').toBeDefined();
      const stagingTransactionID = firstStagingInsert!.transactionID;
      const stagingStatements = sharedState.statementLog.filter(entry => entry.transactionID === stagingTransactionID);
      const replacementWritesInStagingTransaction = stagingStatements.filter(entry =>
        CENSUS_REPLACEMENT_WRITE_PATTERNS.some(pattern => pattern.test(entry.sql))
      );
      const priorAudits = await readReplacementRecord();
      const controlAfter = await fingerprintCensus(controlCensusID);
      console.log(
        `[#555 W1] job=${job?.status} stagingTransaction=${stagingTransactionID} statementsInIt=${stagingStatements.length} ` +
          `replacementWritesInIt=${replacementWritesInStagingTransaction.length} priorRowsLeft=${await countPriorRows()} priorAudits=${JSON.stringify(priorAudits)}`
      );
      console.log(
        `[#555 W1] statements of the staging transaction:\n${stagingStatements.map(entry => entry.sql.replace(/\s+/g, ' ').slice(0, 140)).join('\n')}`
      );
      console.log(`[#555 W1] control before=${JSON.stringify(controlBefore)} after=${JSON.stringify(controlAfter)}`);

      expect(job!.status).toBe(JOB_STATUS_COMPLETED);
      expect(await countPriorRows()).toBe(0);
      expect(priorAudits).toEqual({ summaryRows: 1, summarizedDeletes: PRIOR_ROW_COUNT, perRowAudits: 0 });
      expect(replacementWritesInStagingTransaction.map(entry => entry.sql)).toEqual([]);
      expect(controlAfter).toEqual(controlBefore);
    }, 180000);

    it('an attempt that fails mid-replacement keeps its finished windows and the retry finishes the rest (catches: non-resumable retry; double count; marker on the failed session)', async () => {
      await seedPriorCensusRows(PRIOR_ROW_COUNT);
      await seedControlCensusRows();
      const controlBefore = await fingerprintCensus(controlCensusID);
      const jobID = await createTwoFileJob();
      let measurementDeletesSeen = 0;
      sharedState.onSchemaQuery = query => {
        if (!CENSUS_REPLACEMENT_STATEMENT.MEASUREMENT_DELETE.test(query)) return;
        measurementDeletesSeen += 1;
        if (measurementDeletesSeen === FAILED_WINDOW_ORDINAL) throw new InjectedReplacementFault();
      };

      await runJobIfClaimable(jobID, healthyDeps());
      sharedState.onSchemaQuery = null;

      const parked = await getBackgroundJob(catalogPool, jobID);
      const auditsAfterFailure = await readReplacementRecord();
      const sessionsAfterFailure = await readWorkerSessionMarkers(jobID);
      console.log(
        `[#555 W2] after attempt 1: job=${parked?.status} lastError=${parked?.lastError} priorRowsLeft=${await countPriorRows()} ` +
          `audits=${JSON.stringify(auditsAfterFailure)} sessions=${JSON.stringify(sessionsAfterFailure)} measurementDeletesSeen=${measurementDeletesSeen}`
      );
      expect(parked!.status).toBe(JOB_STATUS_WAITING_RETRY);
      expect(parked!.lastError).toContain(INJECTED_FAULT_MESSAGE);
      expect(await countPriorRows()).toBe(PRIOR_ROWS_BEYOND_ONE_WINDOW);
      expect(auditsAfterFailure, 'the committed window is counted, the failed one is not').toEqual({
        summaryRows: 1,
        summarizedDeletes: CENSUS_REPLACEMENT_DELETE_CHUNK_SIZE,
        perRowAudits: 0
      });
      expect(sessionsAfterFailure).toEqual([{ state: SESSION_STATE_FAILED, markerSet: false }]);
      expect(await countTempRows(FILE1_NAME), 'the stored file waits for the retry').toBe(FILE1_VALID_ROW_COUNT);

      await setNextAttemptPast(jobID);
      await runJobIfClaimable(jobID, healthyDeps());

      const completed = await getBackgroundJob(catalogPool, jobID);
      const auditsAfterRetry = await readReplacementRecord();
      const controlAfter = await fingerprintCensus(controlCensusID);
      console.log(
        `[#555 W2] after attempt 2: job=${completed?.status} priorRowsLeft=${await countPriorRows()} audits=${JSON.stringify(auditsAfterRetry)} ` +
          `sessions=${JSON.stringify(await readWorkerSessionMarkers(jobID))} control before=${JSON.stringify(controlBefore)} after=${JSON.stringify(controlAfter)}`
      );
      expect(completed!.status).toBe(JOB_STATUS_COMPLETED);
      expect(await countPriorRows()).toBe(0);
      expect(auditsAfterRetry, 'the retry keeps its batch, so it adds to the same summary row; every row counted once').toEqual({
        summaryRows: 1,
        summarizedDeletes: PRIOR_ROW_COUNT,
        perRowAudits: 0
      });
      expect(controlAfter).toEqual(controlBefore);
    }, 180000);
  });

  // -------------------------------------------------------------------------
  // A Clean Re-Upload stores every file, replaces the census once, then ingests
  // -------------------------------------------------------------------------

  describe('a Clean Re-Upload worker replaces the census once, after every file is stored', () => {
    const RESIDUE_FROM_DEAD_ATTEMPT = {
      treeTag: 'RESIDUE-1',
      stemTag: '1',
      speciesCode: 'ACERRU',
      quadratName: 'Q01',
      dbh: 9.5,
      hom: 1.3,
      x: 3.3,
      y: 3.3,
      date: MEASUREMENT_DATE
    };
    const STAGED_ROWS_CHANGED_MESSAGE = 'changed before ingestion';
    const SESSION_MODE_CLEAN_REUPLOAD = UploadMode.CLEAN_REUPLOAD;
    const OLD_CODE_SESSION_CHUNK_ESTIMATE = 1;

    beforeEach(async () => {
      await insertDirectMeasurements(connection, testData, censusID, PRIOR_MEASUREMENTS);
    });

    function censusReplacementWrites(): string[] {
      return sharedState.statementLog.filter(entry => CENSUS_REPLACEMENT_WRITE_PATTERNS.some(pattern => pattern.test(entry.sql))).map(entry => entry.sql);
    }

    function indexOfStatement(pattern: RegExp, fromEnd = false): number {
      const indices = sharedState.statementLog.flatMap((entry, index) => (pattern.test(entry.sql) ? [index] : []));
      return fromEnd ? (indices.at(-1) ?? -1) : (indices[0] ?? -1);
    }

    it('stores both files, then deletes the old rows once, then ingests the first file (catches: replacement before storing, or per file)', async () => {
      const jobID = await createTwoFileJob();

      await runJobIfClaimable(jobID, healthyDeps());

      const lastStagingInsert = indexOfStatement(TEMPORARY_MEASUREMENTS_INSERT, true);
      const firstDelete = indexOfStatement(CENSUS_REPLACEMENT_STATEMENT.MEASUREMENT_DELETE);
      const lastDelete = indexOfStatement(CENSUS_REPLACEMENT_STATEMENT.MEASUREMENT_DELETE, true);
      const firstIngest = indexOfStatement(BULK_INGESTION_CALL);
      console.log(`[order] last staging insert=${lastStagingInsert} first delete=${firstDelete} last delete=${lastDelete} first ingest=${firstIngest}`);
      expect((await getBackgroundJob(catalogPool, jobID))!.status).toBe('completed');
      expect(lastStagingInsert).toBeGreaterThanOrEqual(0);
      expect(firstDelete, 'the old rows are deleted').toBeGreaterThan(lastStagingInsert);
      expect(firstIngest, 'ingestion starts after the delete').toBeGreaterThan(lastDelete);
      const [summaries] = await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS total FROM unifiedchangelog WHERE TableName = 'census_replacement' AND CensusID = ?`,
        [censusID]
      );
      expect(Number(summaries[0].total), 'one summary row for the whole job').toBe(1);
      expect(await fetchIngestedIDs(FILE1_NAME)).toHaveLength(FILE1_VALID_ROW_COUNT);
      expect(await fetchIngestedIDs(FILE2_NAME)).toHaveLength(FILE2_VALID_ROW_COUNT);
    }, 180000);

    it('retries when first-census recovery during file 1 ingest removed the staged rows of file 2, then ingests exactly the new rows (catches: ingesting a file whose stored rows are gone)', async () => {
      const jobID = await createTwoFileJob();
      failWhenIngesting(FILE1_NAME, INGEST_FAULT_MESSAGE);
      await runJobIfClaimable(jobID, healthyDeps());
      sharedState.onJobStatusWrite = null;
      expect((await getBackgroundJob(catalogPool, jobID))!.status).toBe('waiting_retry');
      expect(await censusSnapshot(), 'attempt 1 replaced the census before it died').toHaveLength(0);

      const batch1Member = buildSubBatchID(await batchIDForFile(jobID, FILE1_NAME), SINGLE_MEMBER_ORDINAL);
      const batch2Member = buildSubBatchID(await batchIDForFile(jobID, FILE2_NAME), SINGLE_MEMBER_ORDINAL);
      for (const [fileName, batchID] of [
        [FILE1_NAME, batch1Member],
        [FILE2_NAME, batch2Member]
      ]) {
        await connection.query(
          `INSERT INTO uploadmetrics (uploadId, fileID, batchID, schema_name, plotID, censusID, sourceRecords, processedRecords, failedRecords, status, startTime)
           VALUES (?, ?, ?, ?, ?, ?, 1, 0, 0, 'processing', NOW())`,
          [`upload-${batchID}`, fileName, batchID, schema, plotID, censusID]
        );
      }
      await insertDirectMeasurements(connection, testData, censusID, [RESIDUE_FROM_DEAD_ATTEMPT]);

      await setNextAttemptPast(jobID);
      await runJobIfClaimable(jobID, healthyDeps());
      const afterRecovery = await getBackgroundJob(catalogPool, jobID);
      console.log(`[recovery wipes file 2] attempt 2: status=${afterRecovery?.status} lastError=${afterRecovery?.lastError}`);
      expect(afterRecovery!.status).toBe('waiting_retry');
      expect(afterRecovery!.lastError).toContain(STAGED_ROWS_CHANGED_MESSAGE);
      expect(await fetchIngestedIDs(FILE2_NAME), 'file 2 was not ingested from rows that were wiped').toHaveLength(0);

      await setNextAttemptPast(jobID);
      await runJobIfClaimable(jobID, healthyDeps());

      const completed = await getBackgroundJob(catalogPool, jobID);
      const finalCensus = await censusSnapshot();
      console.log(`[recovery wipes file 2] attempt 3: status=${completed?.status} census rows=${finalCensus.length}`);
      expect(completed!.status).toBe('completed');
      expect(await fetchIngestedIDs(FILE1_NAME)).toHaveLength(FILE1_VALID_ROW_COUNT);
      expect(await fetchIngestedIDs(FILE2_NAME)).toHaveLength(FILE2_VALID_ROW_COUNT);
      expect(finalCensus.filter(row => row.StemGUID !== null)).toHaveLength(FILE1_VALID_ROW_COUNT + FILE2_VALID_ROW_COUNT);
      expect(await countTempRows()).toBe(0);
    }, 180000);

    it('a cancel requested while the replacement progress is written leaves the old census unchanged (catches: checking for cancellation before the progress write)', async () => {
      const before = await censusSnapshot();
      const jobID = await createTwoFileJob();
      let progressWrites = 0;
      sharedState.onJobStatusWrite = async update => {
        if (update.eventMessage !== REPLACING_CENSUS_PROGRESS_MESSAGE) return;
        progressWrites += 1;
        await requestCancel(jobID);
      };

      await runJobIfClaimable(jobID, healthyDeps());

      const after = await censusSnapshot();
      console.log(
        `[cancel at replacement] progress writes=${progressWrites} census before=${before.length} after=${after.length} writes=${censusReplacementWrites().length}`
      );
      expect(progressWrites).toBe(1);
      expect((await getBackgroundJob(catalogPool, jobID))!.status).toBe('cancelled');
      expect(censusReplacementWrites(), 'no delete may run once a cancel is requested').toEqual([]);
      expect(after).toEqual(before);
      expect(await countTempRows()).toBe(0);
    }, 180000);

    it.each([
      ['before', 'onJobStatusWrite'],
      ['after', 'afterJobStatusWrite']
    ] as const)(
      'a worker whose lease was reclaimed just %s the last progress write deletes nothing (catches: replacing without a final ownership check)',
      async (_moment, hook) => {
        const before = await censusSnapshot();
        const jobID = await createTwoFileJob();
        sharedState[hook] = async update => {
          if (update.eventMessage !== REPLACING_CENSUS_PROGRESS_MESSAGE) return;
          expect(await finalizeJobAsSystem(catalogPool, jobID, 'waiting_retry', 'sweeper: heartbeat expired')).toBe(true);
        };

        await expect(runJobIfClaimable(jobID, healthyDeps())).resolves.toBeUndefined();

        const job = await getBackgroundJob(catalogPool, jobID);
        console.log(`[lease lost at replacement] job=${job?.status} writes=${censusReplacementWrites().length}`);
        expect(job!.status).toBe('waiting_retry');
        expect(censusReplacementWrites()).toEqual([]);
        expect(await censusSnapshot()).toEqual(before);
      },
      180000
    );

    it('replaces an old-code session that stored no upload mode with a new Clean Re-Upload session (catches: reusing a session the guards cannot recognise)', async () => {
      const jobID = await createTwoFileJob();
      const oldCodeSession = await createUploadSession(schema, plotID, censusID, TEST_USER, `async-job-${jobID}`, OLD_CODE_SESSION_CHUNK_ESTIMATE);

      await runJobIfClaimable(jobID, healthyDeps());

      const [sessions] = await connection.query<RowDataPacket[]>(`SELECT session_id, state, mode FROM upload_sessions WHERE file_id = ? ORDER BY created_at`, [
        `async-job-${jobID}`
      ]);
      console.log(`[old-code session] ${JSON.stringify(sessions)}`);
      expect((await getBackgroundJob(catalogPool, jobID))!.status).toBe('completed');
      expect(sessions).toHaveLength(2);
      expect(sessions[0]).toMatchObject({ session_id: oldCodeSession.sessionId, state: 'failed', mode: null });
      expect(sessions[1]).toMatchObject({ state: 'completed', mode: SESSION_MODE_CLEAN_REUPLOAD });
      expect(await fetchIngestedIDs(FILE1_NAME)).toHaveLength(FILE1_VALID_ROW_COUNT);
    }, 180000);
  });

  // ---------------------------------------------------------------------------
  // A retried job whose data is already in
  // ---------------------------------------------------------------------------

  const VALIDATION_BUSY_ERROR_TEXT = 'A validation run is already in progress';
  const JOB_EVENT_CLAIMED = 'claimed';
  const JOB_EVENT_COLLAPSING = 'collapsing';
  const JOB_EVENT_VALIDATION = 'validation';
  const JOB_EVENT_REFRESHING_VIEWS = 'refreshing_views';
  const JOB_EVENT_COMPLETED = 'completed';
  const JOB_EVENT_CANCELLED = 'cancelled';
  const SIMULATED_CATALOG_FAILURE_MESSAGE = 'simulated catalog failure while recording the returned pipeline';
  /** The requirement: a retry of a loaded job goes straight to collapse, validation and view refresh. */
  const RESUMED_ATTEMPT_EVENT_TYPES = [JOB_EVENT_CLAIMED, JOB_EVENT_COLLAPSING, JOB_EVENT_VALIDATION, JOB_EVENT_REFRESHING_VIEWS, JOB_EVENT_COMPLETED];
  const RESUMED_ATTEMPT_PARKED_ON_VALIDATION_EVENT_TYPES = [JOB_EVENT_CLAIMED, JOB_EVENT_COLLAPSING, JOB_EVENT_VALIDATION, 'waiting_retry'];
  const PARKED_BEFORE_CONSOLIDATING_EVENT_TYPES = [JOB_EVENT_CLAIMED, 'waiting_retry'];
  const PIPELINE_EVENT_TYPES = ['staging', 'ingestion'];
  const OLDER_JOB_TAGS = ['W1001', 'W1002', 'W1003', 'W1004', 'W1005', 'W2001', 'W2002', 'W2003', 'W2004'];
  const TWO_FILE_PROCESSED_ROWS = FILE1_VALID_ROW_COUNT + FILE2_VALID_ROW_COUNT;
  const TWO_FILE_FAILED_ROWS = FILE1_REJECT_ROW_COUNT;
  const NEWER_FILE_NAME = 'newer-upload.csv';
  const NEWER_TAGS = ['N3001', 'N3002', 'N3003'];
  const NEWER_CSV = [CSV_HEADER, ...NEWER_TAGS.map((tag, index) => `${tag},1,ACERRU,Q01,${index + 1}.5,2.5,${40 + index}.5,1.3,${MEASUREMENT_DATE},A`)].join(
    '\n'
  );
  /** Every row is rejected at parsing, so the file never ingests and its rejects are recorded after the last ingest. */
  const FILE3_NAME = 'worker-file-three.csv';
  const FILE3_REJECT_TAGS = ['D3001', 'D3002'];
  const FILE3_CSV = [CSV_HEADER, ...FILE3_REJECT_TAGS.map(tag => `${tag},1,ACERRU,,1.5,2.5,10.5,1.3,${MEASUREMENT_DATE},A`)].join('\n');
  const FILE1_REJECT_TAG = 'W1006';
  /** A species code the site does not have: bulkingestionprocess records the row as an unresolved failure. */
  const UNKNOWN_SPECIES_TAG = 'W2005';
  const FILE2_WITH_UNKNOWN_SPECIES_CSV = `${FILE2_CSV}\n${UNKNOWN_SPECIES_TAG},1,NOSUCH,Q01,8.5,3.5,19.9,1.3,${MEASUREMENT_DATE},A`;
  const THREE_FILE_TEXTS: Record<string, string> = { [FILE1_NAME]: FILE1_CSV, [FILE2_NAME]: FILE2_WITH_UNKNOWN_SPECIES_CSV, [FILE3_NAME]: FILE3_CSV };
  /** Fixture arithmetic: file two stages its four valid rows and the unknown-species row, which ingestion then keeps as unresolved. */
  const THREE_FILE_UNRESOLVED_ROWS = 1;
  const THREE_FILE_PROCESSED_ROWS = FILE1_VALID_ROW_COUNT + FILE2_VALID_ROW_COUNT + THREE_FILE_UNRESOLVED_ROWS;
  const THREE_FILE_FAILED_ROWS = FILE1_REJECT_ROW_COUNT + THREE_FILE_UNRESOLVED_ROWS + FILE3_REJECT_TAGS.length;
  const THREE_FILE_REJECT_TAGS = [...FILE3_REJECT_TAGS, FILE1_REJECT_TAG, UNKNOWN_SPECIES_TAG];
  /** Cancelling a waiting job removes the rejects of a file that never ingested and keeps the others. */
  const REJECT_TAGS_LEFT_BY_CANCEL = [FILE1_REJECT_TAG, UNKNOWN_SPECIES_TAG];
  const completedWithUnresolvedMessage = (unresolvedRows: number) =>
    `Upload job completed with ${unresolvedRows} row(s) preserved as unresolved failures for review`;
  const SIMULATED_CRASH_MESSAGE = 'simulated worker death';
  const SWEEPER_RECLAIM_REASON = 'sweeper: heartbeat expired';
  const COLLAPSER_CALL = /^\s*CALL\s+\S+\.bulkingestioncollapser/i;
  const MEASUREMENTS_SUMMARY_REFRESH = /DELETE FROM\s+\S+\.measurementssummary WHERE PlotID = \? AND CensusID = \?/i;
  const VIEW_FULL_TABLE_REFRESH = /DELETE FROM\s+\S+\.viewfulltable WHERE PlotID = \? AND CensusID = \?/i;
  const SITE_SCHEMA_DELETE = /^\s*DELETE\s/i;

  function fixtureDeps(texts: Record<string, string>, callLog?: string[]): WorkerDeps {
    return {
      fetchFileText: async (file: BackgroundJobFileRecord) => {
        callLog?.push(file.fileName);
        const text = texts[file.fileName];
        if (text === undefined) throw new Error(`[test deps] no fixture text for ${file.fileName}`);
        return text;
      }
    };
  }

  async function createCsvJob(files: Array<{ fileName: string; expectedRows: number }>, uploadMode: UploadMode = UploadMode.CLEAN_REUPLOAD): Promise<number> {
    const job = await createUploadBackgroundJob(
      catalogPool,
      {
        schema,
        plotID,
        censusID,
        uploadMode,
        sourceFormat: SourceFormat.csv,
        formType: FormType.measurements,
        payload: { selectedDelimiters: Object.fromEntries(files.map(file => [file.fileName, ','])) },
        files: files.map(file => ({ ...file, blobContainer: BLOB_CONTAINER, blobName: `uploads/${file.fileName}` }))
      },
      TEST_USER
    );
    return job.jobID;
  }

  const createThreeFileJob = () =>
    createCsvJob([
      { fileName: FILE1_NAME, expectedRows: 6 },
      { fileName: FILE2_NAME, expectedRows: 5 },
      { fileName: FILE3_NAME, expectedRows: FILE3_REJECT_TAGS.length }
    ]);

  /** Newer Clean Re-Upload B runs to completion while an older job waits; returns B's rows as they stand. */
  async function completeNewerUpload(): Promise<{ rowIdentities: RowDataPacket[]; snapshot: RowDataPacket[] }> {
    const newerJobID = await createCsvJob([{ fileName: NEWER_FILE_NAME, expectedRows: NEWER_TAGS.length }]);
    await runJobIfClaimable(newerJobID, fixtureDeps({ [NEWER_FILE_NAME]: NEWER_CSV }));
    const newerJob = await getBackgroundJob(catalogPool, newerJobID);
    expect(newerJob!.status, `the newer upload is accepted and completes while the older job waits: ${newerJob?.lastError}`).toBe('completed');
    expect(await censusTags(), 'the census holds the newer upload').toEqual(NEWER_TAGS);
    return { rowIdentities: await censusRowIdentities(), snapshot: await censusSnapshot() };
  }

  /** Someone else's live validation run appears at the moment the worker enters its validation phase. */
  function occupyValidationWhenReached(): { runID: () => number } {
    let runID: number | null = null;
    sharedState.onJobStatusWrite = async update => {
      if (update.eventType !== JOB_EVENT_VALIDATION || runID !== null) return;
      const [result] = await catalogPool.query<ResultSetHeader>(
        `INSERT INTO \`${schema}\`.validation_runs (PlotID, CensusID, TotalSteps, Status, LastHeartbeatAt) VALUES (?, ?, 1, 'running', NOW())`,
        [plotID, censusID]
      );
      runID = result.insertId;
      console.log(`[helper] foreign validation run ${runID} now owns plot ${plotID}, census ${censusID}`);
    };
    return {
      runID: () => {
        if (runID === null) throw new Error('the worker never reached its validation phase');
        return runID;
      }
    };
  }

  async function finishForeignValidationRun(runID: number): Promise<void> {
    await catalogPool.query(`UPDATE \`${schema}\`.validation_runs SET Status = 'completed', CompletedAt = NOW() WHERE RunID = ?`, [runID]);
  }

  /** Runs one attempt that loads (or resumes) and then finds the validation busy. A busy validation uses no retry budget. */
  async function parkOnBusyValidation(jobID: number, deps: WorkerDeps, retryCountBefore = 0): Promise<number> {
    const foreignRun = occupyValidationWhenReached();
    await runJobIfClaimable(jobID, deps);
    sharedState.onJobStatusWrite = null;
    const parked = await getBackgroundJob(catalogPool, jobID);
    expect(parked!.status, `job ${jobID} parked: ${parked?.lastError}`).toBe('waiting_retry');
    expect(parked!.lastError).toContain(VALIDATION_BUSY_ERROR_TEXT);
    expect(parked!.retryCount, 'a busy validation run uses no retry budget').toBe(retryCountBefore);
    return foreignRun.runID();
  }

  /** Loads the job, parks it on a busy validation run and frees the validation again: the state the bug starts from. */
  async function loadThenPark(jobID: number, deps: WorkerDeps): Promise<void> {
    await finishForeignValidationRun(await parkOnBusyValidation(jobID, deps));
  }

  /** One attempt as the code before the fix ran it: the pipeline runs whatever an earlier attempt loaded. */
  async function runAttemptAsBeforeTheFix(jobID: number, deps: WorkerDeps): Promise<void> {
    sharedState.runsAsBeforeTheFix = true;
    try {
      await runJobIfClaimable(jobID, deps);
    } finally {
      sharedState.runsAsBeforeTheFix = false;
    }
  }

  /** The worker dies at the statement `diesAt` picks: the sweeper takes the job back and the dead attempt writes nothing more. */
  function killWorkerAtSchemaStatement(jobID: number, diesAt: (sql: string, params: unknown[]) => boolean): { died: () => boolean } {
    let died = false;
    sharedState.onSchemaQuery = async (sql, params) => {
      if (died || !diesAt(sql, params)) return;
      died = true;
      expect(await finalizeJobAsSystem(catalogPool, jobID, 'waiting_retry', SWEEPER_RECLAIM_REASON)).toBe(true);
      throw new Error(SIMULATED_CRASH_MESSAGE);
    };
    return { died: () => died };
  }

  /** The worker dies as it is about to write its first progress event of type `eventType`. */
  function killWorkerAtProgressWrite(jobID: number, eventType: string): { died: () => boolean } {
    let died = false;
    sharedState.onJobStatusWrite = async update => {
      if (died || update.eventType !== eventType) return;
      died = true;
      expect(await finalizeJobAsSystem(catalogPool, jobID, 'waiting_retry', SWEEPER_RECLAIM_REASON)).toBe(true);
      throw new Error(SIMULATED_CRASH_MESSAGE);
    };
    return { died: () => died };
  }

  /** The change-log insert of a rejected row with one of `tags`: the first statement that records that reject. */
  const recordsRejectOf =
    (tags: string[]) =>
    (sql: string, params: unknown[]): boolean => {
      if (!sql.includes('INSERT INTO') || !sql.includes('unifiedchangelog') || params[0] !== 'coremeasurements' || params[2] !== 'INSERT') return false;
      const state = typeof params[4] === 'string' ? JSON.parse(params[4]) : null;
      return Boolean(state) && tags.includes(state.RawTreeTag);
    };

  async function censusTags(): Promise<string[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT t.TreeTag FROM coremeasurements cm JOIN stems s ON s.StemGUID = cm.StemGUID JOIN trees t ON t.TreeID = s.TreeID
       WHERE cm.CensusID = ? ORDER BY t.TreeTag`,
      [censusID]
    );
    return rows.map(row => String(row.TreeTag));
  }

  async function censusRejectTags(fileName?: string): Promise<string[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT RawTreeTag FROM coremeasurements WHERE CensusID = ? AND StemGUID IS NULL AND (? IS NULL OR UploadFileID = ?) ORDER BY RawTreeTag`,
      [censusID, fileName ?? null, fileName ?? null]
    );
    return rows.map(row => String(row.RawTreeTag));
  }

  /** The columns that say which measurement a row is: unchanged means the row was neither deleted nor ingested again. */
  async function censusRowIdentities(): Promise<RowDataPacket[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT CoreMeasurementID, StemGUID, MeasurementDate, MeasuredDBH, MeasuredHOM, UploadFileID, UploadBatchID, RawTreeTag, SourceRowIndex, IsActive
       FROM coremeasurements WHERE CensusID = ? ORDER BY CoreMeasurementID`,
      [censusID]
    );
    return rows;
  }

  const MEASUREMENT_VIEW_TABLES = ['measurementssummary', 'viewfulltable'] as const;

  /** What each measurement view shows for the census: the measurement rows it holds and their tree tags. */
  async function measurementViewRows(): Promise<Record<(typeof MEASUREMENT_VIEW_TABLES)[number], { measurementIDs: number[]; tags: string[] }>> {
    const readView = async (viewTable: (typeof MEASUREMENT_VIEW_TABLES)[number]) => {
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT CoreMeasurementID, TreeTag FROM ${viewTable} WHERE PlotID = ? AND CensusID = ? ORDER BY CoreMeasurementID`,
        [plotID, censusID]
      );
      return { measurementIDs: rows.map(row => Number(row.CoreMeasurementID)), tags: rows.map(row => String(row.TreeTag)).sort() };
    };
    return { measurementssummary: await readView('measurementssummary'), viewfulltable: await readView('viewfulltable') };
  }

  async function stagedRowCountOfJobFiles(fileNames: string[]): Promise<number> {
    const [rows] = await connection.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM temporarymeasurements WHERE FileID IN (?)`, [fileNames]);
    return Number(rows[0].total);
  }

  async function newestEventID(jobID: number): Promise<number> {
    const [rows] = await catalogPool.query<RowDataPacket[]>(`SELECT MAX(EventID) AS newest FROM catalog.background_job_events WHERE JobID = ?`, [jobID]);
    return Number(rows[0].newest);
  }

  async function jobEventTypes(jobID: number, afterEventID = 0): Promise<string[]> {
    const [rows] = await catalogPool.query<RowDataPacket[]>(
      `SELECT EventType FROM catalog.background_job_events WHERE JobID = ? AND EventID > ? ORDER BY EventID`,
      [jobID, afterEventID]
    );
    return rows.map(row => String(row.EventType));
  }

  /** Event types written after the job's newest collapsing event: what the worker reads to tell a pipeline ran since. */
  async function eventTypesSinceThePipelineReturned(jobID: number): Promise<string[]> {
    const [rows] = await catalogPool.query<RowDataPacket[]>(
      `SELECT MAX(EventID) AS newest FROM catalog.background_job_events WHERE JobID = ? AND EventType = ?`,
      [jobID, JOB_EVENT_COLLAPSING]
    );
    if (rows[0].newest === null) throw new Error(`job ${jobID} has no ${JOB_EVENT_COLLAPSING} event`);
    return jobEventTypes(jobID, Number(rows[0].newest));
  }

  async function completedEventMessage(jobID: number): Promise<string | null> {
    const [rows] = await catalogPool.query<RowDataPacket[]>(
      `SELECT Message FROM catalog.background_job_events WHERE JobID = ? AND EventType = ? ORDER BY EventID DESC LIMIT 1`,
      [jobID, JOB_EVENT_COMPLETED]
    );
    return rows.length > 0 ? String(rows[0].Message) : null;
  }

  async function fileRowsOfJob(jobID: number): Promise<string[]> {
    const details = await getBackgroundJobWithDetails(catalogPool, jobID);
    return details!.files.map(
      file =>
        `${file.fileName}:${file.status}(expected=${file.expectedRows},processed=${file.processedRows},failed=${file.failedRows},err=${file.errorMessage})`
    );
  }

  async function completedValidationRunIDs(): Promise<number[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT RunID FROM validation_runs WHERE PlotID = ? AND CensusID = ? AND Status = 'completed' ORDER BY RunID`,
      [plotID, censusID]
    );
    return rows.map(row => Number(row.RunID));
  }

  const countLogged = (pattern: RegExp) => sharedState.statementLog.filter(entry => pattern.test(entry.sql)).length;

  /** What the statements issued since the log was last cleared loaded into, or deleted from, the site schema. */
  function loadActivity(): { stagingInserts: number; measurementDeletes: number; metricsDeletes: number; ingestCalls: number } {
    return {
      stagingInserts: countLogged(TEMPORARY_MEASUREMENTS_INSERT),
      measurementDeletes: countLogged(CENSUS_REPLACEMENT_STATEMENT.MEASUREMENT_DELETE),
      metricsDeletes: countLogged(CENSUS_REPLACEMENT_STATEMENT.METRICS_DELETE),
      ingestCalls: countLogged(BULK_INGESTION_CALL)
    };
  }

  const NO_LOAD_ACTIVITY = { stagingInserts: 0, measurementDeletes: 0, metricsDeletes: 0, ingestCalls: 0 };

  /** The post-ingestion steps issued since the log was last cleared: the collapser call and the two view refreshes. */
  function postIngestionActivity(): { collapserCalls: number; measurementsSummaryRefreshes: number; viewFullTableRefreshes: number } {
    return {
      collapserCalls: countLogged(COLLAPSER_CALL),
      measurementsSummaryRefreshes: countLogged(MEASUREMENTS_SUMMARY_REFRESH),
      viewFullTableRefreshes: countLogged(VIEW_FULL_TABLE_REFRESH)
    };
  }

  const ONE_POST_INGESTION_PASS = { collapserCalls: 1, measurementsSummaryRefreshes: 1, viewFullTableRefreshes: 1 };
  const NO_POST_INGESTION_ACTIVITY = { collapserCalls: 0, measurementsSummaryRefreshes: 0, viewFullTableRefreshes: 0 };

  /** One attempt of a waiting job, with everything it did captured: files fetched, statements issued, events written, validation runs completed. */
  async function retryAndObserve(
    jobID: number,
    deps: (callLog: string[]) => WorkerDeps
  ): Promise<{
    status: string;
    lastError: string | null;
    retryCount: number;
    processedRows: number;
    failedRows: number;
    fetched: string[];
    load: ReturnType<typeof loadActivity>;
    postIngestion: ReturnType<typeof postIngestionActivity>;
    eventTypes: string[];
    newlyCompletedValidationRuns: number[];
  }> {
    const eventIDBefore = await newestEventID(jobID);
    const validationRunsBefore = await completedValidationRunIDs();
    await setNextAttemptPast(jobID);
    sharedState.statementLog = [];
    const fetched: string[] = [];
    await runJobIfClaimable(jobID, deps(fetched));
    const job = await getBackgroundJob(catalogPool, jobID);
    const observed = {
      status: job!.status,
      lastError: job!.lastError,
      retryCount: job!.retryCount,
      processedRows: job!.processedRows,
      failedRows: job!.failedRows,
      fetched,
      load: loadActivity(),
      postIngestion: postIngestionActivity(),
      eventTypes: await jobEventTypes(jobID, eventIDBefore),
      newlyCompletedValidationRuns: (await completedValidationRunIDs()).filter(runID => !validationRunsBefore.includes(runID))
    };
    console.log(
      `[attempt of job ${jobID}] ${JSON.stringify(observed)}\n  census tags=${JSON.stringify(await censusTags())} rejects=${JSON.stringify(await censusRejectTags())}\n` +
        `  files=${JSON.stringify(await fileRowsOfJob(jobID))}`
    );
    return observed;
  }

  const twoFileDeps = (callLog: string[]) => healthyDeps(callLog);
  const threeFileDeps = (callLog: string[]) => fixtureDeps(THREE_FILE_TEXTS, callLog);

  async function resetScenarioState(): Promise<void> {
    await cleanupTestMeasurements(connection, testData, { additionalTables: ['unifiedchangelog', 'upload_sessions', 'validation_runs'] });
    await catalogPool.query(`DELETE FROM catalog.background_job_events`);
    await catalogPool.query(`DELETE FROM catalog.background_job_files`);
    await catalogPool.query(`DELETE FROM catalog.background_jobs`);
  }

  /** A worker parks at `await gate.opened` after calling `markReached`; the test waits on `reached` and calls `open` to let it go. */
  const gate = (): { reached: Promise<void>; markReached: () => void; opened: Promise<void>; open: () => void } => {
    let markReached!: () => void;
    let open!: () => void;
    const reached = new Promise<void>(resolve => (markReached = resolve));
    const opened = new Promise<void>(resolve => (open = resolve));
    return { reached, markReached, opened, open };
  };

  describe('retry of a job whose data is already in', () => {
    it('A loads and parks on a busy validation run, newer Clean Re-Upload B completes, A retries: every row of B is unchanged and A finishes', async () => {
      const olderJobID = await createTwoFileJob();
      const foreignRunID = await parkOnBusyValidation(olderJobID, healthyDeps());
      expect(await censusTags(), "A's data is fully in when it parks").toEqual(OLDER_JOB_TAGS);
      const olderBatch1 = await batchIDForFile(olderJobID, FILE1_NAME);
      expect(await fetchUploadMetricsStatus(olderBatch1)).toEqual([UPLOADMETRICS_STATUS_COMPLETED]);

      await finishForeignValidationRun(foreignRunID);
      const newer = await completeNewerUpload();
      console.log(`[newer upload kept] A's uploadmetrics after B replaced the census: ${JSON.stringify(await fetchUploadMetricsStatus(olderBatch1))}`);

      const retry = await retryAndObserve(olderJobID, twoFileDeps);
      console.log(`[newer upload kept] census tags now: ${JSON.stringify(await censusTags())}\n  expected (B's): ${JSON.stringify(NEWER_TAGS)}`);

      expect(await censusTags(), "the census still holds B's rows, not A's").toEqual(NEWER_TAGS);
      expect(await censusRowIdentities(), 'every row of B is unchanged').toEqual(newer.rowIdentities);
      expect.soft(await censusSnapshot(), 'every column of every row of B is unchanged').toEqual(newer.snapshot);
      expect(retry.fetched, 'the retry downloads no file').toEqual([]);
      expect(retry.load, 'the retry stages, replaces and ingests nothing').toEqual(NO_LOAD_ACTIVITY);
      expect(retry.status, `A finishes: ${retry.lastError}`).toBe('completed');
      expect(retry.postIngestion, "A's retry consolidates the census once and refreshes both views once").toEqual(ONE_POST_INGESTION_PASS);
      const newerMeasurementIDs = newer.rowIdentities.map(row => Number(row.CoreMeasurementID));
      const viewsAfterRetry = await measurementViewRows();
      console.log(
        `[newer upload kept] views after A's retry: ${JSON.stringify(viewsAfterRetry)}\n  B's measurement rows: ${JSON.stringify(newerMeasurementIDs)}`
      );
      expect(newerMeasurementIDs, "B's upload holds one measurement per tag").toHaveLength(NEWER_TAGS.length);
      for (const viewTable of MEASUREMENT_VIEW_TABLES) {
        expect(viewsAfterRetry[viewTable].measurementIDs, `${viewTable} is refilled by A's retry with exactly B's measurement rows`).toEqual(
          newerMeasurementIDs
        );
        expect(viewsAfterRetry[viewTable].tags, `${viewTable} shows B's trees`).toEqual(NEWER_TAGS);
      }
      expect(retry.newlyCompletedValidationRuns, "A's retry completes a validation run of its own").toHaveLength(1);
      expect(retry.eventTypes, "A's retry goes straight to collapse, validation and view refresh").toEqual(RESUMED_ATTEMPT_EVENT_TYPES);
      expect.soft(retry.processedRows, 'A reports the rows of its own files').toBe(TWO_FILE_PROCESSED_ROWS);
      expect.soft(retry.failedRows).toBe(TWO_FILE_FAILED_ROWS);
    }, 240000);

    it('a loaded job whose retry finds another upload session on the census waits before consolidating, then finishes after the release', async () => {
      const olderJobID = await createTwoFileJob();
      await loadThenPark(olderJobID, healthyDeps());
      const newer = await completeNewerUpload();
      const owner = await createUploadSession(schema, plotID, censusID, INTERACTIVE_USER, 'interactive-upload.csv', 3);

      const refused = await retryAndObserve(olderJobID, twoFileDeps);
      expect(refused.status, 'the retry waits').toBe('waiting_retry');
      expect(refused.lastError, 'because of the session that owns the census').toContain(owner.sessionId);
      expect(refused.retryCount, 'waiting for another upload uses no retry budget').toBe(0);
      expect(refused.eventTypes, 'it stops before any phase').toEqual(PARKED_BEFORE_CONSOLIDATING_EVENT_TYPES);
      expect(refused.postIngestion, 'nothing is consolidated or refreshed while the other session owns the census').toEqual(NO_POST_INGESTION_ACTIVITY);
      expect(refused.load).toEqual(NO_LOAD_ACTIVITY);
      expect(await censusSnapshot(), "B's rows while A waits").toEqual(newer.snapshot);

      await updateSessionState(schema, owner.sessionId, UploadSessionState.COMPLETED);
      const resumed = await retryAndObserve(olderJobID, twoFileDeps);
      expect(resumed.status, `A finishes after the release: ${resumed.lastError}`).toBe('completed');
      expect(resumed.eventTypes, 'the refused attempt did not make the job load again').toEqual(RESUMED_ATTEMPT_EVENT_TYPES);
      expect(resumed.fetched).toEqual([]);
      expect(resumed.load).toEqual(NO_LOAD_ACTIVITY);
      expect(resumed.postIngestion).toEqual(ONE_POST_INGESTION_PASS);
      expect(resumed.newlyCompletedValidationRuns).toHaveLength(1);
      expect(await censusRowIdentities(), "B's rows at the end").toEqual(newer.rowIdentities);
    }, 300000);

    it('an attempt of a loaded job that lost its lease before registering its upload session changes no session and leaves none active', async () => {
      const SESSION_ROWS_SQL = `SELECT session_id, state, census_replacement_completed_at IS NOT NULL AS markerSet FROM upload_sessions ORDER BY created_at, session_id`;
      const sessionRows = async (): Promise<string[]> => {
        const [rows] = await connection.query<RowDataPacket[]>(SESSION_ROWS_SQL);
        return rows.map(row => `${row.session_id}:${row.state}:marker=${row.markerSet}`);
      };
      const isActiveSessionRow = (sessionRow: string) => ACTIVE_UPLOAD_SESSION_STATES.some(state => sessionRow.includes(`:${state}:`));

      const jobID = await createTwoFileJob();
      await loadThenPark(jobID, healthyDeps());
      await setNextAttemptPast(jobID);

      const displacedGate = gate();
      const successorGate = gate();
      const startedAttempts: Array<Promise<unknown>> = [];
      try {
        let displacedPausedAfterItsClaim = false;
        sharedState.afterJobClaim = async () => {
          sharedState.afterJobClaim = null;
          displacedPausedAfterItsClaim = true;
          displacedGate.markReached();
          await displacedGate.opened;
        };
        const displacedAttempt = runJobIfClaimable(jobID, healthyDeps());
        startedAttempts.push(displacedAttempt);
        await Promise.race([displacedGate.reached, displacedAttempt]);
        expect(displacedPausedAfterItsClaim, 'the first attempt claimed the job and stalled before doing anything else').toBe(true);
        expect(await finalizeJobAsSystem(catalogPool, jobID, 'waiting_retry', SWEEPER_RECLAIM_REASON), 'the sweeper takes the stalled job back').toBe(true);
        await setNextAttemptPast(jobID);

        let successorPaused = false;
        sharedState.onJobStatusWrite = async update => {
          if (update.eventType !== JOB_EVENT_COLLAPSING || successorPaused) return;
          successorPaused = true;
          successorGate.markReached();
          await successorGate.opened;
        };
        const successorAttempt = runJobIfClaimable(jobID, healthyDeps());
        startedAttempts.push(successorAttempt);
        await Promise.race([successorGate.reached, successorAttempt]);
        expect(successorPaused, 'the successor reached its collapsing write and paused there instead of ending first').toBe(true);
        const sessionsWhileSuccessorRuns = await sessionRows();
        console.log(`[displaced resume] successor registered and paused before consolidating: ${JSON.stringify(sessionsWhileSuccessorRuns)}`);
        expect(sessionsWhileSuccessorRuns.filter(isActiveSessionRow), 'the successor owns one active session').toHaveLength(1);

        displacedGate.open();
        await displacedAttempt;
        const sessionsAfterDisplaced = await sessionRows();
        console.log(`[displaced resume] displaced attempt woke and ended: ${JSON.stringify(sessionsAfterDisplaced)}`);
        successorGate.open();
        await successorAttempt;
        sharedState.onJobStatusWrite = null;
        const sessionsAtEnd = await sessionRows();
        const job = await getBackgroundJob(catalogPool, jobID);
        console.log(
          `[displaced resume] successor finished: status=${job?.status} retryCount=${job?.retryCount} lastError=${job?.lastError} sessions=${JSON.stringify(sessionsAtEnd)}`
        );
        expect(sessionsAfterDisplaced, 'the displaced attempt changed no session and created none').toEqual(sessionsWhileSuccessorRuns);
        expect(job!.status, `the successor finishes: ${job?.lastError}`).toBe('completed');
        expect(sessionsAtEnd.filter(isActiveSessionRow), 'no active session is left behind').toEqual([]);
        expect(sessionsAtEnd, 'no session was added after the successor registered').toHaveLength(sessionsWhileSuccessorRuns.length);
      } finally {
        displacedGate.open();
        successorGate.open();
        sharedState.onJobStatusWrite = null;
        sharedState.afterJobClaim = null;
        await Promise.allSettled(startedAttempts);
      }
    }, 300000);

    it("a displaced attempt whose lookup fails deletes nothing while its successor's cancel is pending", async () => {
      const jobID = await createThreeFileJob();
      await loadThenPark(jobID, fixtureDeps(THREE_FILE_TEXTS));
      await setNextAttemptPast(jobID);
      expect(await censusRejectTags(), 'every reject is recorded when the job parks').toEqual(THREE_FILE_REJECT_TAGS);

      const displacedGate = gate();
      const successorGate = gate();
      const startedAttempts: Array<Promise<unknown>> = [];
      try {
        let displacedPausedAfterItsClaim = false;
        sharedState.afterJobClaim = async () => {
          sharedState.afterJobClaim = null;
          displacedPausedAfterItsClaim = true;
          displacedGate.markReached();
          await displacedGate.opened;
        };
        const displacedAttempt = runJobIfClaimable(jobID, fixtureDeps(THREE_FILE_TEXTS));
        startedAttempts.push(displacedAttempt);
        await Promise.race([displacedGate.reached, displacedAttempt]);
        expect(displacedPausedAfterItsClaim, 'the first attempt claimed the job and stalled before doing anything else').toBe(true);
        expect(await finalizeJobAsSystem(catalogPool, jobID, 'waiting_retry', SWEEPER_RECLAIM_REASON), 'the sweeper takes the stalled job back').toBe(true);
        await setNextAttemptPast(jobID);

        let successorPaused = false;
        sharedState.onJobStatusWrite = async update => {
          if (update.eventType !== JOB_EVENT_COLLAPSING || successorPaused) return;
          successorPaused = true;
          successorGate.markReached();
          await successorGate.opened;
        };
        const successorAttempt = runJobIfClaimable(jobID, fixtureDeps(THREE_FILE_TEXTS));
        startedAttempts.push(successorAttempt);
        await Promise.race([successorGate.reached, successorAttempt]);
        expect(successorPaused, 'the successor reached its collapsing write and paused there instead of ending first').toBe(true);

        await requestCancel(jobID);
        const jobWhileSuccessorRuns = await getBackgroundJob(catalogPool, jobID);
        const rejectTagsWhileSuccessorRuns = await censusRejectTags();
        expect(jobWhileSuccessorRuns!.status, "the cancel is pending on the successor's job").toBe('cancel_requested');
        expect(jobWhileSuccessorRuns!.workerID, 'the successor owns the job').not.toBeNull();
        expect(rejectTagsWhileSuccessorRuns, 'the successor has not touched the rejects').toEqual(THREE_FILE_REJECT_TAGS);

        let lookupFailures = 0;
        sharedState.beforeLoadedDataLookup = () => {
          sharedState.beforeLoadedDataLookup = null;
          lookupFailures += 1;
          throw new Error(SIMULATED_CATALOG_FAILURE_MESSAGE);
        };
        sharedState.statementLog = [];
        displacedGate.open();
        await displacedAttempt;
        const siteSchemaDeletes = sharedState.statementLog
          .filter(entry => SITE_SCHEMA_DELETE.test(entry.sql))
          .map(entry => entry.sql.replace(/\s+/g, ' ').trim());
        const jobAfterDisplaced = await getBackgroundJob(catalogPool, jobID);
        const rejectTagsAfterDisplaced = await censusRejectTags();
        console.log(
          `[displaced cancel] lookup failures=${lookupFailures} site deletes=${JSON.stringify(siteSchemaDeletes)} ` +
            `status=${jobAfterDisplaced?.status} worker=${jobAfterDisplaced?.workerID} rejects before=${JSON.stringify(rejectTagsWhileSuccessorRuns)} after=${JSON.stringify(rejectTagsAfterDisplaced)}`
        );
        expect(lookupFailures, 'the displaced attempt hit the failing lookup').toBe(1);
        expect(siteSchemaDeletes, 'the displaced attempt deleted nothing from the site schema').toEqual([]);
        expect(rejectTagsAfterDisplaced, "the displaced attempt left the census's rejects as they were").toEqual(rejectTagsWhileSuccessorRuns);
        expect(jobAfterDisplaced!.status, "the successor's cancel is still pending").toBe('cancel_requested');
        expect(jobAfterDisplaced!.workerID, 'the successor still owns the job').toBe(jobWhileSuccessorRuns!.workerID);

        successorGate.open();
        await successorAttempt;
        sharedState.onJobStatusWrite = null;
        const jobAtEnd = await getBackgroundJob(catalogPool, jobID);
        expect(jobAtEnd!.status, `the successor ends the cancelled job: ${jobAtEnd?.lastError}`).toBe('cancelled');
        expect(await censusRejectTags(), 'the rejects a cancel leaves').toEqual(REJECT_TAGS_LEFT_BY_CANCEL);
      } finally {
        displacedGate.open();
        successorGate.open();
        sharedState.onJobStatusWrite = null;
        sharedState.afterJobClaim = null;
        sharedState.beforeLoadedDataLookup = null;
        await Promise.allSettled(startedAttempts);
      }
    }, 300000);

    it('with no newer upload, a retry after parking ingests nothing twice, keeps rejected rows and reports the counts of a run that never parked', async () => {
      const controlJobID = await createThreeFileJob();
      await runJobIfClaimable(controlJobID, fixtureDeps(THREE_FILE_TEXTS));
      const controlJob = await getBackgroundJob(catalogPool, controlJobID);
      const control = {
        status: controlJob!.status,
        processedRows: controlJob!.processedRows,
        failedRows: controlJob!.failedRows,
        completedMessage: await completedEventMessage(controlJobID),
        tags: await censusTags(),
        rejects: await censusRejectTags()
      };
      console.log(`[retry vs never parked] control=${JSON.stringify(control)}`);
      expect(control, 'the run that never parked reports what the fixture holds').toEqual({
        status: 'completed',
        processedRows: THREE_FILE_PROCESSED_ROWS,
        failedRows: THREE_FILE_FAILED_ROWS,
        completedMessage: completedWithUnresolvedMessage(THREE_FILE_UNRESOLVED_ROWS),
        tags: [...OLDER_JOB_TAGS],
        rejects: THREE_FILE_REJECT_TAGS
      });

      await resetScenarioState();
      const jobID = await createThreeFileJob();
      await loadThenPark(jobID, fixtureDeps(THREE_FILE_TEXTS));
      const rowsWhenParked = await censusRowIdentities();
      const [auditsWhenParked] = await connection.query<RowDataPacket[]>(
        `SELECT Operation, COUNT(*) AS total FROM unifiedchangelog WHERE TableName = 'coremeasurements' GROUP BY Operation ORDER BY Operation`
      );

      const retry = await retryAndObserve(jobID, threeFileDeps);
      const retried = {
        status: retry.status,
        processedRows: retry.processedRows,
        failedRows: retry.failedRows,
        completedMessage: await completedEventMessage(jobID),
        tags: await censusTags(),
        rejects: await censusRejectTags()
      };
      const [auditsAfterRetry] = await connection.query<RowDataPacket[]>(
        `SELECT Operation, COUNT(*) AS total FROM unifiedchangelog WHERE TableName = 'coremeasurements' GROUP BY Operation ORDER BY Operation`
      );
      const rowsAfterRetry = await censusRowIdentities();
      console.log(
        `[retry vs never parked] retried=${JSON.stringify(retried)}\n  control=${JSON.stringify(control)}\n` +
          `  row ids when parked=${JSON.stringify(rowsWhenParked.map(row => row.CoreMeasurementID))}\n  row ids after retry=${JSON.stringify(rowsAfterRetry.map(row => row.CoreMeasurementID))}\n` +
          `  coremeasurements audit rows when parked=${JSON.stringify(auditsWhenParked)} after retry=${JSON.stringify(auditsAfterRetry)}`
      );
      expect.soft(retried.status, 'the retry finishes').toBe('completed');
      expect.soft(retry.fetched, 'the retry downloads no file').toEqual([]);
      expect.soft(retry.load, 'the retry stages, replaces and ingests nothing').toEqual(NO_LOAD_ACTIVITY);
      expect.soft(rowsAfterRetry, 'no row was deleted, added or ingested again; rejected rows are the same rows').toEqual(rowsWhenParked);
      expect.soft(auditsAfterRetry, 'the retry records no row insert or delete').toEqual(auditsWhenParked);
      expect.soft(retried.processedRows, 'processed count from the fixture').toBe(THREE_FILE_PROCESSED_ROWS);
      expect.soft(retried.failedRows, 'failed count from the fixture').toBe(THREE_FILE_FAILED_ROWS);
      expect.soft(retried.completedMessage, 'unresolved count from the fixture').toBe(completedWithUnresolvedMessage(THREE_FILE_UNRESOLVED_ROWS));
      expect.soft(retried, 'everything reported matches a run that never parked').toEqual(control);
    }, 300000);

    /** A file row written before the worker stored parsed row counts holds the caller's estimate in ExpectedRows; this estimate is one above the parsed count. */
    const ESTIMATE_EXCESS_OVER_PARSED_ROWS = 1;
    const unresolvedRowsNote = (unresolvedRows: number) => `${unresolvedRows} row(s) preserved as unresolved failures during ingestion`;

    async function fileTwoOf(jobID: number): Promise<BackgroundJobFileRecord> {
      const [fileTwo] = (await getBackgroundJobWithDetails(catalogPool, jobID))!.files.filter(file => file.fileName === FILE2_NAME);
      return fileTwo;
    }

    /** Turns file two's row, the one that carries the unresolved note, into what the earlier worker code left: the note stays, ExpectedRows holds an estimate. */
    async function raiseExpectedRowsOfFileTwoToAnEstimate(jobID: number): Promise<void> {
      const fileTwoBefore = await fileTwoOf(jobID);
      console.log(`[estimate above parsed count] file rows before: ${JSON.stringify(await fileRowsOfJob(jobID))}`);
      expect(fileTwoBefore.errorMessage, 'file two carries the unresolved note the fixture produces').toBe(unresolvedRowsNote(THREE_FILE_UNRESOLVED_ROWS));
      await catalogPool.query(`UPDATE catalog.background_job_files SET ExpectedRows = ExpectedRows + ? WHERE JobFileID = ?`, [
        ESTIMATE_EXCESS_OVER_PARSED_ROWS,
        fileTwoBefore.jobFileID
      ]);
      console.log(`[estimate above parsed count] file rows after: ${JSON.stringify(await fileRowsOfJob(jobID))}`);
      expect((await fileTwoOf(jobID)).expectedRows, 'file two now holds an estimate above its parsed row count').toBe(
        fileTwoBefore.expectedRows! + ESTIMATE_EXCESS_OVER_PARSED_ROWS
      );
    }

    it('a resumed job whose file row holds a row estimate above the parsed count still reports the unresolved row its note records', async () => {
      const jobID = await createThreeFileJob();
      await loadThenPark(jobID, fixtureDeps(THREE_FILE_TEXTS));
      await raiseExpectedRowsOfFileTwoToAnEstimate(jobID);
      const noteBeforeResume = (await fileTwoOf(jobID)).errorMessage;

      const resumed = await retryAndObserve(jobID, threeFileDeps);
      const completedMessage = await completedEventMessage(jobID);
      console.log(`[estimate above parsed count] resumed: completed message=${completedMessage} file two note=${(await fileTwoOf(jobID)).errorMessage}`);
      expect(resumed.status, `the resumed attempt finishes: ${resumed.lastError}`).toBe('completed');
      expect(resumed.eventTypes, 'the attempt resumes past the files').toEqual(RESUMED_ATTEMPT_EVENT_TYPES);
      expect(completedMessage, 'the unresolved row the note records is reported').toBe(completedWithUnresolvedMessage(THREE_FILE_UNRESOLVED_ROWS));
      expect((await fileTwoOf(jobID)).errorMessage, "file two's note is unchanged").toBe(noteBeforeResume);
    }, 300000);

    it('a skipping attempt whose file row holds a row estimate above the parsed count still reports the unresolved row its note records', async () => {
      const jobID = await createThreeFileJob();
      const death = killWorkerAtSchemaStatement(jobID, recordsRejectOf(FILE3_REJECT_TAGS));
      await runJobIfClaimable(jobID, fixtureDeps(THREE_FILE_TEXTS));
      sharedState.onSchemaQuery = null;
      expect(death.died(), 'the first attempt dies after its files ingested, before the pipeline returned').toBe(true);
      await raiseExpectedRowsOfFileTwoToAnEstimate(jobID);
      const noteBeforeSkip = (await fileTwoOf(jobID)).errorMessage;

      const retry = await retryAndObserve(jobID, threeFileDeps);
      const completedMessage = await completedEventMessage(jobID);
      console.log(
        `[estimate above parsed count] skipping attempt: completed message=${completedMessage} file two note=${(await fileTwoOf(jobID)).errorMessage}`
      );
      expect(retry.status, `the retry finishes: ${retry.lastError}`).toBe('completed');
      expect(retry.load.ingestCalls, 'the retry skips the ingested files').toBe(0);
      expect(completedMessage, 'the unresolved row the note records is reported').toBe(completedWithUnresolvedMessage(THREE_FILE_UNRESOLVED_ROWS));
      expect((await fileTwoOf(jobID)).errorMessage, "file two's note is unchanged by the skip").toBe(noteBeforeSkip);
    }, 300000);

    it('a file ingested by an attempt that later died keeps its unresolved count through a skipping attempt and a resumed one', async () => {
      const jobID = await createThreeFileJob();
      const death = killWorkerAtSchemaStatement(jobID, recordsRejectOf(FILE3_REJECT_TAGS));
      await runJobIfClaimable(jobID, fixtureDeps(THREE_FILE_TEXTS));
      sharedState.onSchemaQuery = null;
      expect(death.died()).toBe(true);
      const [file2AfterDeath] = (await getBackgroundJobWithDetails(catalogPool, jobID))!.files.filter(file => file.fileName === FILE2_NAME);
      console.log(`[counts across attempts] after the death: ${JSON.stringify(await fileRowsOfJob(jobID))}`);
      expect(file2AfterDeath.errorMessage, 'file two says it kept an unresolved row').not.toBeNull();

      await setNextAttemptPast(jobID);
      const fetchedBySkippingAttempt: string[] = [];
      const retryCountAfterDeath = (await getBackgroundJob(catalogPool, jobID))!.retryCount;
      await finishForeignValidationRun(await parkOnBusyValidation(jobID, fixtureDeps(THREE_FILE_TEXTS, fetchedBySkippingAttempt), retryCountAfterDeath));
      console.log(
        `[counts across attempts] after the skipping attempt parked: fetched=${JSON.stringify(fetchedBySkippingAttempt)} ${JSON.stringify(await fileRowsOfJob(jobID))}`
      );
      expect(fetchedBySkippingAttempt, 'the second attempt skips the two ingested files and parses only the all-rejected one').toEqual([FILE3_NAME]);

      const resumed = await retryAndObserve(jobID, threeFileDeps);
      const [file2AtEnd] = (await getBackgroundJobWithDetails(catalogPool, jobID))!.files.filter(file => file.fileName === FILE2_NAME);
      expect(resumed.status, `the third attempt finishes: ${resumed.lastError}`).toBe('completed');
      expect(resumed.eventTypes).toEqual(RESUMED_ATTEMPT_EVENT_TYPES);
      expect(resumed.processedRows).toBe(THREE_FILE_PROCESSED_ROWS);
      expect(resumed.failedRows).toBe(THREE_FILE_FAILED_ROWS);
      expect(await completedEventMessage(jobID), 'the unresolved row is still reported').toBe(completedWithUnresolvedMessage(THREE_FILE_UNRESOLVED_ROWS));
      expect(file2AtEnd.errorMessage, "file two's own note is not erased by the skip").toBe(file2AfterDeath.errorMessage);
      expect(await censusRejectTags()).toEqual(THREE_FILE_REJECT_TAGS);
    }, 300000);

    it('an attempt that skips files an earlier attempt ingested and then completes reports their unresolved row and ingests nothing twice', async () => {
      const jobID = await createThreeFileJob();
      const death = killWorkerAtSchemaStatement(jobID, recordsRejectOf(FILE3_REJECT_TAGS));
      await runJobIfClaimable(jobID, fixtureDeps(THREE_FILE_TEXTS));
      sharedState.onSchemaQuery = null;
      expect(death.died()).toBe(true);
      expect(await jobEventTypes(jobID), 'the dead attempt never wrote a collapsing event, so the retry runs the pipeline').not.toContain(JOB_EVENT_COLLAPSING);
      const ingestedAtCrash = [...(await fetchIngestedIDs(FILE1_NAME)), ...(await fetchIngestedIDs(FILE2_NAME))];
      expect(ingestedAtCrash, 'the files were ingested before the crash').not.toEqual([]);

      const retry = await retryAndObserve(jobID, threeFileDeps);
      const completedMessage = await completedEventMessage(jobID);
      console.log(`[skipping attempt completes] fetched=${JSON.stringify(retry.fetched)} completed message=${completedMessage}`);
      expect(retry.status, `the retry finishes: ${retry.lastError}`).toBe('completed');
      expect(retry.fetched, 'the skipped files are not downloaded; only the all-rejected file is parsed').toEqual([FILE3_NAME]);
      expect(retry.load.ingestCalls, 'nothing is ingested again').toBe(0);
      expect(
        [...(await fetchIngestedIDs(FILE1_NAME)), ...(await fetchIngestedIDs(FILE2_NAME))],
        'the ingested rows are the ones from before the crash'
      ).toEqual(ingestedAtCrash);
      expect(retry.processedRows).toBe(THREE_FILE_PROCESSED_ROWS);
      expect(retry.failedRows).toBe(THREE_FILE_FAILED_ROWS);
      expect(completedMessage, 'the unresolved row of the skipped file is reported').toBe(completedWithUnresolvedMessage(THREE_FILE_UNRESOLVED_ROWS));
    }, 300000);

    it('a crash after the last ingest but before the deferred rejects are recorded: the retry still records them', async () => {
      const jobID = await createThreeFileJob();
      const death = killWorkerAtSchemaStatement(jobID, recordsRejectOf(FILE3_REJECT_TAGS));
      await runJobIfClaimable(jobID, fixtureDeps(THREE_FILE_TEXTS));
      sharedState.onSchemaQuery = null;
      const details = await getBackgroundJobWithDetails(catalogPool, jobID);
      const collapsingEventsAtCrash = (await jobEventTypes(jobID)).filter(type => type === JOB_EVENT_COLLAPSING).length;
      console.log(
        `[crash before rejects recorded] at crash: file statuses=${JSON.stringify(details!.files.map(file => `${file.fileName}:${file.status}`))} ` +
          `collapsing events=${collapsingEventsAtCrash} file 3 rejects recorded=${JSON.stringify(await censusRejectTags(FILE3_NAME))}`
      );
      expect(death.died()).toBe(true);
      expect(collapsingEventsAtCrash, 'the pipeline never returned, so no event says that the data is in').toBe(0);
      expect(details!.status).toBe('waiting_retry');
      expect(await censusRejectTags(FILE3_NAME), 'the deferred rejects were not recorded before the crash').toEqual([]);
      const ingestedAtCrash = [...(await fetchIngestedIDs(FILE1_NAME)), ...(await fetchIngestedIDs(FILE2_NAME))];

      const retry = await retryAndObserve(jobID, threeFileDeps);
      expect(retry.status, `the retry finishes: ${retry.lastError}`).toBe('completed');
      expect(await censusRejectTags(FILE3_NAME), 'the retry records the deferred rejects, each once').toEqual(FILE3_REJECT_TAGS);
      expect(await censusRejectTags(), 'and keeps the rejects recorded before the crash').toEqual(THREE_FILE_REJECT_TAGS);
      expect([...(await fetchIngestedIDs(FILE1_NAME)), ...(await fetchIngestedIDs(FILE2_NAME))], 'the ingested rows are not ingested again').toEqual(
        ingestedAtCrash
      );
      expect(retry.load.ingestCalls).toBe(0);
    }, 240000);

    it('a failed catalog write of the collapsing event is tried again, so the attempt still records that its data is in', async () => {
      const jobID = await createTwoFileJob();
      let failures = 0;
      sharedState.onJobStatusWrite = update => {
        if (update.eventType !== JOB_EVENT_COLLAPSING || failures > 0) return;
        failures += 1;
        throw new Error(SIMULATED_CATALOG_FAILURE_MESSAGE);
      };
      await runJobIfClaimable(jobID, healthyDeps());
      sharedState.onJobStatusWrite = null;
      const eventTypes = await jobEventTypes(jobID);
      const job = await getBackgroundJob(catalogPool, jobID);
      console.log(`[marker retry] failures=${failures} status=${job?.status} retryCount=${job?.retryCount} events=${JSON.stringify(eventTypes)}`);
      expect(failures).toBe(1);
      expect(job!.status, 'the same attempt goes on and finishes').toBe('completed');
      expect(job!.retryCount).toBe(0);
      expect(eventTypes.filter(type => type === JOB_EVENT_CLAIMED)).toHaveLength(1);
      expect(eventTypes.filter(type => type === JOB_EVENT_COLLAPSING)).toHaveLength(1);
    }, 240000);

    it('when every try of the collapsing write fails, the job parks on the last error after exactly the allowed tries', async () => {
      const jobID = await createTwoFileJob();
      let writeTries = 0;
      sharedState.onJobStatusWrite = update => {
        if (update.eventType !== JOB_EVENT_COLLAPSING) return;
        writeTries += 1;
        throw new Error(`${SIMULATED_CATALOG_FAILURE_MESSAGE} (try ${writeTries})`);
      };
      await runJobIfClaimable(jobID, healthyDeps());
      sharedState.onJobStatusWrite = null;
      const job = await getBackgroundJob(catalogPool, jobID);
      const eventTypes = await jobEventTypes(jobID);
      console.log(
        `[marker retry] tries=${writeTries} status=${job?.status} retryCount=${job?.retryCount} lastError=${job?.lastError} events=${JSON.stringify(eventTypes)}`
      );
      expect(writeTries, 'the write is tried three times and no more').toBe(3);
      expect(job!.status, 'the job parks as it would have before').toBe('waiting_retry');
      expect(job!.retryCount).toBe(1);
      expect(job!.lastError, 'the last error is the one that is reported').toContain(`${SIMULATED_CATALOG_FAILURE_MESSAGE} (try 3)`);
      expect(eventTypes, 'no event says that the data is in').not.toContain(JOB_EVENT_COLLAPSING);
    }, 240000);

    it('a lost lease during the collapsing write ends the attempt at once: the write is not tried again', async () => {
      const jobID = await createTwoFileJob();
      let writeTries = 0;
      sharedState.onJobStatusWrite = update => {
        if (update.eventType !== JOB_EVENT_COLLAPSING) return;
        writeTries += 1;
        throw new WorkerLeaseLostError(jobID, 'the worker whose lease was lost');
      };
      await runJobIfClaimable(jobID, healthyDeps());
      sharedState.onJobStatusWrite = null;
      const job = await getBackgroundJob(catalogPool, jobID);
      const eventTypes = await jobEventTypes(jobID);
      console.log(`[marker retry] tries=${writeTries} status=${job?.status} retryCount=${job?.retryCount} events=${JSON.stringify(eventTypes)}`);
      expect(writeTries).toBe(1);
      expect(job!.status, 'the displaced worker abandons the job silently and leaves it as it was').toBe('running');
      expect(eventTypes, 'the abandoned attempt does not park the job').not.toContain('waiting_retry');
      expect(job!.retryCount, 'no retry was spent').toBe(0);
    }, 240000);

    it('a cancel requested while the collapsing write waits to be tried again still ends the job as cancelled', async () => {
      const jobID = await createTwoFileJob();
      let writeTries = 0;
      sharedState.onJobStatusWrite = async update => {
        if (update.eventType !== JOB_EVENT_COLLAPSING) return;
        writeTries += 1;
        if (writeTries === 1) throw new Error(SIMULATED_CATALOG_FAILURE_MESSAGE);
        if (writeTries === 2) await requestCancel(jobID);
      };
      await runJobIfClaimable(jobID, healthyDeps());
      sharedState.onJobStatusWrite = null;
      const job = await getBackgroundJob(catalogPool, jobID);
      const eventTypes = await jobEventTypes(jobID);
      console.log(`[marker retry] tries=${writeTries} status=${job?.status} phase=${job?.phase} events=${JSON.stringify(eventTypes)}`);
      expect(writeTries, 'the write is tried again while the cancel is pending').toBe(2);
      expect(job!.status, 'the cancel is not lost to the retried write').toBe('cancelled');
      expect(eventTypes[eventTypes.length - 1]).toBe(JOB_EVENT_CANCELLED);
    }, 240000);

    it('cancelling a loaded job that waits to retry keeps its ingested rows and never runs it again', async () => {
      const jobID = await createCsvJob(
        [
          { fileName: FILE1_NAME, expectedRows: 6 },
          { fileName: FILE2_NAME, expectedRows: 5 },
          { fileName: FILE3_NAME, expectedRows: FILE3_REJECT_TAGS.length }
        ],
        UploadMode.REVISIONS
      );
      await parkOnBusyValidation(jobID, fixtureDeps(THREE_FILE_TEXTS));
      const tagsWhenParked = await censusTags();
      const rejectsWhenParked = await censusRejectTags();
      const waitingJob = await getBackgroundJobWithDetails(catalogPool, jobID);

      expect(await cancelUploadBackgroundJob(catalogPool, jobID, TEST_USER)).toBe('cancelled');
      await cleanupCancelledUnclaimedJobArtifacts(ConnectionManager.getInstance(), waitingJob!);
      const cancelled = await getBackgroundJob(catalogPool, jobID);
      const eventsAfterCancel = await jobEventTypes(jobID);
      console.log(
        `[cancel while waiting] status=${cancelled?.status} phase=${cancelled?.phase} tags before=${JSON.stringify(tagsWhenParked)} after=${JSON.stringify(await censusTags())} ` +
          `rejects before=${JSON.stringify(rejectsWhenParked)} after=${JSON.stringify(await censusRejectTags())} events=${JSON.stringify(eventsAfterCancel)}`
      );
      expect(cancelled!.status).toBe('cancelled');
      expect(cancelled!.phase).toBe('cancelled');
      expect(eventsAfterCancel[eventsAfterCancel.length - 1], 'the cancel is the last thing recorded').toBe(JOB_EVENT_CANCELLED);
      expect(eventsAfterCancel, 'a cancel deletes no event').toContain(JOB_EVENT_COLLAPSING);
      expect(rejectsWhenParked).toEqual(THREE_FILE_REJECT_TAGS);
      expect(await censusTags(), 'completed batches are left alone by a cancel').toEqual(tagsWhenParked);
      expect(await censusRejectTags(), 'the rejects that survive a cancel').toEqual(REJECT_TAGS_LEFT_BY_CANCEL);

      await setNextAttemptPast(jobID);
      sharedState.statementLog = [];
      await runJobIfClaimable(jobID, fixtureDeps(THREE_FILE_TEXTS));
      expect((await getBackgroundJob(catalogPool, jobID))!.status, 'a cancelled job is never run again').toBe('cancelled');
      expect(sharedState.statementLog, 'no statement reaches the site schema').toEqual([]);
    }, 240000);

    it('a Revisions Upload job A loads and parks, Clean Re-Upload B completes, A retries: B is unchanged and A adds nothing', async () => {
      const olderJobID = await createCsvJob(
        [
          { fileName: FILE1_NAME, expectedRows: 6 },
          { fileName: FILE2_NAME, expectedRows: 4 }
        ],
        UploadMode.REVISIONS
      );
      await loadThenPark(olderJobID, healthyDeps());
      expect(await censusTags(), "A's rows are in when it parks").toEqual(OLDER_JOB_TAGS);
      const newer = await completeNewerUpload();

      const retry = await retryAndObserve(olderJobID, twoFileDeps);
      expect(retry.status, `A finishes: ${retry.lastError}`).toBe('completed');
      expect(await censusTags(), "A's rows are not added on top of B's").toEqual(NEWER_TAGS);
      expect(await censusRowIdentities()).toEqual(newer.rowIdentities);
      expect(retry.fetched).toEqual([]);
      expect(retry.load).toEqual(NO_LOAD_ACTIVITY);
      expect(retry.eventTypes).toEqual(RESUMED_ATTEMPT_EVENT_TYPES);
    }, 240000);

    describe('jobs parked or retried by the code that had no resume rule', () => {
      it('after a retry by the old code that died while recording the rejects again, the job goes through the pipeline and the rejects are recorded', async () => {
        const jobID = await createThreeFileJob();
        await loadThenPark(jobID, fixtureDeps(THREE_FILE_TEXTS));
        const ingestedWhenParked = [...(await fetchIngestedIDs(FILE1_NAME)), ...(await fetchIngestedIDs(FILE2_NAME))];

        await setNextAttemptPast(jobID);
        const death = killWorkerAtSchemaStatement(jobID, recordsRejectOf(FILE3_REJECT_TAGS));
        await runAttemptAsBeforeTheFix(jobID, fixtureDeps(THREE_FILE_TEXTS));
        sharedState.onSchemaQuery = null;
        const leftByOldCode = {
          files: (await getBackgroundJobWithDetails(catalogPool, jobID))!.files.map(file => `${file.fileName}:${file.status}`),
          eventTypesSinceThePipelineReturned: await eventTypesSinceThePipelineReturned(jobID),
          file3Rejects: await censusRejectTags(FILE3_NAME)
        };
        console.log(`[old-code retry: rejects] died=${death.died()} left=${JSON.stringify(leftByOldCode)}`);
        expect(death.died()).toBe(true);
        expect(leftByOldCode.files, 'every file still looks final').toEqual([`${FILE1_NAME}:processed`, `${FILE2_NAME}:processed`, `${FILE3_NAME}:failed`]);
        expect(leftByOldCode.file3Rejects, 'the old retry deleted the rejects and died before recording them again').toEqual([]);
        expect(
          leftByOldCode.eventTypesSinceThePipelineReturned.filter(type => PIPELINE_EVENT_TYPES.includes(type)),
          'the old retry left staging events newer than the collapsing event and no ingestion event'
        ).toEqual(['staging', 'staging', 'staging']);

        const retry = await retryAndObserve(jobID, threeFileDeps);
        expect(retry.status, `the retry finishes: ${retry.lastError}`).toBe('completed');
        expect(retry.fetched, 'it runs the pipeline: the all-rejected file is parsed again').toEqual([FILE3_NAME]);
        expect(await censusRejectTags(FILE3_NAME), 'the rejects are back').toEqual(FILE3_REJECT_TAGS);
        expect(await censusRejectTags()).toEqual(THREE_FILE_REJECT_TAGS);
        expect([...(await fetchIngestedIDs(FILE1_NAME)), ...(await fetchIngestedIDs(FILE2_NAME))], 'nothing is ingested again').toEqual(ingestedWhenParked);
        expect(retry.failedRows).toBe(THREE_FILE_FAILED_ROWS);
      }, 300000);

      it('after a retry by the old code that loaded nothing new and parked again, the job resumes and still reports its unresolved row', async () => {
        const jobID = await createThreeFileJob();
        await loadThenPark(jobID, fixtureDeps(THREE_FILE_TEXTS));
        const rowsWhenParked = await censusRowIdentities();

        await setNextAttemptPast(jobID);
        const foreignRun = occupyValidationWhenReached();
        await runAttemptAsBeforeTheFix(jobID, fixtureDeps(THREE_FILE_TEXTS));
        sharedState.onJobStatusWrite = null;
        await finishForeignValidationRun(foreignRun.runID());
        // The skip path without the resume rule cleared the file's note and kept its counts.
        await catalogPool.query(`UPDATE catalog.background_job_files SET ErrorMessage = NULL WHERE JobID = ? AND FileName = ?`, [jobID, FILE2_NAME]);
        console.log(
          `[old-code retry: parked again] status=${(await getBackgroundJob(catalogPool, jobID))?.status} events since the newest collapsing=${JSON.stringify(await eventTypesSinceThePipelineReturned(jobID))} ` +
            `files=${JSON.stringify(await fileRowsOfJob(jobID))}`
        );
        expect((await getBackgroundJob(catalogPool, jobID))!.status).toBe('waiting_retry');
        const rowsAfterOldRetry = await censusRowIdentities();

        const retry = await retryAndObserve(jobID, threeFileDeps);
        expect(retry.status, `the retry finishes: ${retry.lastError}`).toBe('completed');
        expect(retry.eventTypes).toEqual(RESUMED_ATTEMPT_EVENT_TYPES);
        expect(retry.fetched).toEqual([]);
        expect(retry.load).toEqual(NO_LOAD_ACTIVITY);
        expect(await censusRowIdentities(), 'the resumed attempt changes no row').toEqual(rowsAfterOldRetry);
        expect(
          rowsAfterOldRetry.filter(row => row.StemGUID !== null),
          'ingested rows are the ones loaded first'
        ).toEqual(rowsWhenParked.filter(row => row.StemGUID !== null));
        expect(retry.processedRows).toBe(THREE_FILE_PROCESSED_ROWS);
        expect(retry.failedRows).toBe(THREE_FILE_FAILED_ROWS);
        expect(await completedEventMessage(jobID), 'the unresolved count is read from the file counts, not from the cleared note').toBe(
          completedWithUnresolvedMessage(THREE_FILE_UNRESOLVED_ROWS)
        );
      }, 300000);

      it('after a retry by the old code that died while staging again, the job goes through the pipeline and its stranded staged rows are removed', async () => {
        const olderJobID = await createTwoFileJob();
        await loadThenPark(olderJobID, healthyDeps());
        await completeNewerUpload();

        const originalChunkRows = process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
        process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = String(CANCEL_PROBE_CHUNK_ROWS);
        let stagingInserts = 0;
        const death = killWorkerAtSchemaStatement(olderJobID, sql => TEMPORARY_MEASUREMENTS_INSERT.test(sql) && ++stagingInserts === 2);
        try {
          await setNextAttemptPast(olderJobID);
          await runAttemptAsBeforeTheFix(olderJobID, healthyDeps());
        } finally {
          sharedState.onSchemaQuery = null;
          if (originalChunkRows === undefined) delete process.env.BACKGROUND_UPLOAD_CHUNK_ROWS;
          else process.env.BACKGROUND_UPLOAD_CHUNK_ROWS = originalChunkRows;
        }
        const leftByOldCode = {
          files: (await getBackgroundJobWithDetails(catalogPool, olderJobID))!.files.map(file => `${file.fileName}:${file.status}`),
          eventTypesSinceThePipelineReturned: await eventTypesSinceThePipelineReturned(olderJobID),
          stagedRows: await stagedRowCountOfJobFiles([FILE1_NAME, FILE2_NAME]),
          censusTags: await censusTags()
        };
        console.log(`[old-code retry: staging] died=${death.died()} left=${JSON.stringify(leftByOldCode)}`);
        expect(death.died()).toBe(true);
        expect(leftByOldCode.files, 'every file still looks final').toEqual([`${FILE1_NAME}:processed`, `${FILE2_NAME}:processed`]);
        expect(leftByOldCode.stagedRows, 'one committed chunk of file one is stranded in staging').toBe(CANCEL_PROBE_CHUNK_ROWS);
        expect(leftByOldCode.eventTypesSinceThePipelineReturned.filter(type => PIPELINE_EVENT_TYPES.includes(type))).toEqual(['staging', 'staging']);
        expect(leftByOldCode.censusTags, 'B is still whole at this point').toEqual(NEWER_TAGS);

        const retry = await retryAndObserve(olderJobID, twoFileDeps);
        expect(retry.status, `the retry finishes: ${retry.lastError}`).toBe('completed');
        expect(retry.fetched, 'it runs the pipeline, whose cleanup removes the stranded rows').toEqual([FILE1_NAME, FILE2_NAME]);
        expect(await stagedRowCountOfJobFiles([FILE1_NAME, FILE2_NAME]), 'no staged row of A is left behind').toBe(0);
        expect(await countTempRows()).toBe(0);
        expect(await censusTags(), 'the old code had begun loading A again, so A is loaded over B as it was before the resume rule').toEqual(OLDER_JOB_TAGS);
      }, 300000);
    });

    describe('the interrupted-upload warning', () => {
      const BROWSER_FILE_ID = 'browser-upload.csv';
      const JOB_SESSION_AGE_WHEN_BROWSER_UPLOAD_DIED_MINUTES = 10;
      const BROWSER_UPLOAD_AGE_AFTER_JOB_SESSION_MINUTES = 5;
      const BROWSER_UPLOAD_AGE_BEFORE_JOB_SESSION_MINUTES = 20;

      /** A browser Clean Re-Upload that died after it began replacing the census, created `minutesAgo`. */
      async function seedInterruptedBrowserUpload(label: string, minutesAgo: number): Promise<string> {
        const browserSession = await createUploadSession(
          schema,
          plotID,
          censusID,
          INTERACTIVE_USER,
          BROWSER_FILE_ID,
          3,
          `${MEASUREMENT_UPLOAD_IDEMPOTENCY_KEY_PREFIX}${label}`,
          UploadMode.CLEAN_REUPLOAD
        );
        await updateSessionState(schema, browserSession.sessionId, UploadSessionState.ABANDONED, 'the browser upload died');
        await connection.query(
          `UPDATE upload_sessions SET created_at = DATE_SUB(NOW(), INTERVAL ? MINUTE), census_replacement_completed_at = NOW() WHERE session_id = ?`,
          [minutesAgo, browserSession.sessionId]
        );
        return browserSession.sessionId;
      }

      async function sessionsOldestFirst(): Promise<string[]> {
        const [rows] = await connection.query<RowDataPacket[]>(
          `SELECT file_id, state, mode, census_replacement_completed_at IS NOT NULL AS markerSet FROM upload_sessions ORDER BY created_at, session_id`
        );
        return rows.map(row => `${row.file_id}:${row.state}:${row.mode}:marker=${row.markerSet}`);
      }

      it('a browser upload interrupted while A waits is still reported after A finishes without loading', async () => {
        const olderJobID = await createTwoFileJob();
        await loadThenPark(olderJobID, healthyDeps());
        await connection.query(`UPDATE upload_sessions SET created_at = DATE_SUB(NOW(), INTERVAL ? MINUTE) WHERE file_id = ?`, [
          JOB_SESSION_AGE_WHEN_BROWSER_UPLOAD_DIED_MINUTES,
          `${BACKGROUND_JOB_FILE_ID_PREFIX}${olderJobID}`
        ]);
        const browserSessionID = await seedInterruptedBrowserUpload('interrupted-while-waiting', BROWSER_UPLOAD_AGE_AFTER_JOB_SESSION_MINUTES);
        const connectionManager = ConnectionManager.getInstance();
        const before = await findInterruptedUpload(connectionManager, schema, plotID, censusID);

        const retry = await retryAndObserve(olderJobID, twoFileDeps);
        const after = await findInterruptedUpload(connectionManager, schema, plotID, censusID);
        console.log(
          `[interrupted while waiting] before=${JSON.stringify(before)} after=${JSON.stringify(after)} sessions=${JSON.stringify(await sessionsOldestFirst())}`
        );
        expect(before).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: browserSessionID, censusMayBeIncomplete: true });
        expect(retry.status).toBe('completed');
        expect(retry.load, 'A replaced nothing on this attempt').toEqual(NO_LOAD_ACTIVITY);
        expect(after, 'the interrupted browser upload is still reported').toEqual(before);
      }, 300000);

      it('a browser upload interrupted before A loaded is settled by A, also when A finishes on a later attempt', async () => {
        const browserSessionID = await seedInterruptedBrowserUpload('interrupted-before-the-job', BROWSER_UPLOAD_AGE_BEFORE_JOB_SESSION_MINUTES);
        const connectionManager = ConnectionManager.getInstance();
        const beforeTheJob = await findInterruptedUpload(connectionManager, schema, plotID, censusID);
        const olderJobID = await createTwoFileJob();
        await loadThenPark(olderJobID, healthyDeps());
        const whileWaiting = await findInterruptedUpload(connectionManager, schema, plotID, censusID);

        const retry = await retryAndObserve(olderJobID, twoFileDeps);
        const after = await findInterruptedUpload(connectionManager, schema, plotID, censusID);
        console.log(
          `[interrupted before the job] before=${JSON.stringify(beforeTheJob)} while A waits=${JSON.stringify(whileWaiting)} after=${JSON.stringify(after)} sessions=${JSON.stringify(await sessionsOldestFirst())}`
        );
        expect(beforeTheJob).toMatchObject({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: browserSessionID });
        expect(retry.status).toBe('completed');
        expect(retry.load).toEqual(NO_LOAD_ACTIVITY);
        expect(after, "A's first attempt replaced the census after that upload, so nothing is left to report").toEqual({
          status: INTERRUPTED_UPLOAD_STATUS.none
        });
      }, 300000);
    });

    const EVENT_WINDOW_OF_JOB_DETAILS = 100;
    const FILLER_EVENT_COUNT = EVENT_WINDOW_OF_JOB_DETAILS + 50;
    const FILLER_EVENT_TYPE = 'setup_diagnostic';

    it(`the loaded state survives ${FILLER_EVENT_COUNT} later events, a second park, a death reclaimed by the sweeper and a newer upload`, async () => {
      const olderJobID = await createTwoFileJob();
      await loadThenPark(olderJobID, healthyDeps());
      for (let filler = 0; filler < FILLER_EVENT_COUNT; filler++) {
        await catalogPool.query(`INSERT INTO catalog.background_job_events (JobID, EventType, Message) VALUES (?, ?, ?)`, [
          olderJobID,
          FILLER_EVENT_TYPE,
          `filler ${filler}`
        ]);
      }
      const windowed = await getBackgroundJobWithDetails(catalogPool, olderJobID);
      console.log(
        `[durability] events returned with the job=${windowed!.events.length}; collapsing among them=${windowed!.events.some(event => event.eventType === JOB_EVENT_COLLAPSING)}; ` +
          `collapsing rows in the table=${(await jobEventTypes(olderJobID)).filter(type => type === JOB_EVENT_COLLAPSING).length}`
      );
      expect(
        windowed!.events.some(event => event.eventType === JOB_EVENT_COLLAPSING),
        `the collapsing event is outside the ${EVENT_WINDOW_OF_JOB_DETAILS}-event window`
      ).toBe(false);
      const newer = await completeNewerUpload();

      const eventIDBeforeSecondPark = await newestEventID(olderJobID);
      await setNextAttemptPast(olderJobID);
      sharedState.statementLog = [];
      const fetches: string[] = [];
      const secondForeignRunID = await parkOnBusyValidation(olderJobID, healthyDeps(fetches));
      expect(await jobEventTypes(olderJobID, eventIDBeforeSecondPark), 'the second attempt resumes and parks again').toEqual(
        RESUMED_ATTEMPT_PARKED_ON_VALIDATION_EVENT_TYPES
      );
      expect(loadActivity()).toEqual(NO_LOAD_ACTIVITY);
      expect(await censusSnapshot(), "B's rows after A parked a second time").toEqual(newer.snapshot);
      await finishForeignValidationRun(secondForeignRunID);

      await setNextAttemptPast(olderJobID);
      const death = killWorkerAtProgressWrite(olderJobID, JOB_EVENT_COLLAPSING);
      await runJobIfClaimable(olderJobID, healthyDeps(fetches));
      sharedState.onJobStatusWrite = null;
      const reclaimed = await getBackgroundJob(catalogPool, olderJobID);
      console.log(
        `[durability] after death + sweeper reclaim: status=${reclaimed?.status} retryCount=${reclaimed?.retryCount} lastError=${reclaimed?.lastError}`
      );
      expect(death.died()).toBe(true);
      expect(reclaimed!.status).toBe('waiting_retry');
      expect(reclaimed!.retryCount, 'a reclaim uses one retry').toBe(1);
      expect(await censusSnapshot(), "B's rows after the death").toEqual(newer.snapshot);

      const lastAttempt = await retryAndObserve(olderJobID, () => healthyDeps(fetches));
      expect(lastAttempt.status, `A finishes: ${lastAttempt.lastError}`).toBe('completed');
      expect(lastAttempt.eventTypes).toEqual(RESUMED_ATTEMPT_EVENT_TYPES);
      expect(fetches, 'no attempt after the first downloaded a file').toEqual([]);
      expect(lastAttempt.load).toEqual(NO_LOAD_ACTIVITY);
      expect(
        (await jobEventTypes(olderJobID, eventIDBeforeSecondPark)).filter(type => PIPELINE_EVENT_TYPES.includes(type)),
        'no attempt after the first wrote a staging or ingestion event'
      ).toEqual([]);
      expect(await censusSnapshot(), "B's rows at the end").toEqual(newer.snapshot);
    }, 300000);
  });

  // -------------------------------------------------------------------------
  // Issue #561 — ArcGIS jobs commit as restartable units and a stale worker never touches the winner's session
  // -------------------------------------------------------------------------

  describe('ArcGIS jobs (#561)', () => {
    const ARCGIS_FILE_NAME = 'worker-arcgis-import.xlsx';
    const ARCGIS_TAG_PREFIX = 'wa-';
    const ARCGIS_IMPORT_ROW_COUNT = 4;
    const ARCGIS_PRIOR_TAGS = ['WA-PRIOR-1', 'WA-PRIOR-2', 'WA-PRIOR-3'];
    const PRIOR_STEM_TAG = '1';
    const PRIOR_DBH = 12.5;
    const PRIOR_HOM = 1.3;
    const PRIOR_X = 2.5;
    const PRIOR_Y = 3.5;
    const SESSION_STATE_COMPLETED = 'completed';
    const SESSION_STATE_FAILED = 'failed';
    const SESSION_STATE_ACTIVE_STATES = ['initialized', 'uploading', 'uploaded', 'processing', 'collapsing'];
    const JOB_STATUS_RUNNING = 'running';
    const JOB_STATUS_COMPLETED = 'completed';
    const JOB_STATUS_WAITING_RETRY = 'waiting_retry';
    const SWEEPER_REASON = 'sweeper: heartbeat expired';
    const WORKER_FINISHED_EVENT = 'upload.worker.finished';
    const SESSION_STATE_WRITE_LOG = /^\[UploadSessionTracker\] Updated session /;
    const PARK_REACHED_TIMEOUT_MS = 60_000;
    const WORKER_SETTLED_TIMEOUT_MS = 120_000;
    const TEST_TIMEOUT_MS = 240_000;
    const INJECTED_FINALIZE_FAULT_MESSAGE = 'injected fault at the commit finalization changelog insert';

    class InjectedFinalizeFault extends Error {
      constructor() {
        super(INJECTED_FINALIZE_FAULT_MESSAGE);
        this.name = 'InjectedFinalizeFault';
      }
    }

    interface JobRowSnapshot {
      status: string;
      workerID: string | null;
      retryCount: number;
      lastError: string | null;
      phase: string;
    }

    interface SessionRowSnapshot {
      sessionID: string;
      state: string;
      errorMessage: string | null;
    }

    let arcgisScope: ArcgisImportScope;
    let inFlightRuns: Array<Promise<void>> = [];

    beforeAll(async () => {
      arcgisScope = {
        schema,
        plotID,
        censusID,
        speciesCode: testData.species[0].SpeciesCode,
        quadratName: testData.quadrats[0].QuadratName
      };
      await ensureArcgisImportTables(schema);
    });

    beforeEach(async () => {
      inFlightRuns = [];
      await connection.query('DELETE FROM arcgis_import_rows');
      await connection.query('DELETE FROM arcgis_import_sessions');
    });

    afterEach(async () => {
      for (const parked of sharedState.parkedStarts) parked.release();
      sharedState.parkedStarts.length = 0;
      await Promise.allSettled(inFlightRuns);
    });

    function parkWorkerTransactionStart(when: () => boolean): ParkedTransactionStart {
      // parkNextTransactionStart only reads parkedStarts; this suite's state object carries just the fields the worker mock needs.
      return parkNextTransactionStart({ parkedStarts: sharedState.parkedStarts } as unknown as SingleConnectionState, when);
    }

    function countLoggedStatements(pattern: RegExp): number {
      return sharedState.statementLog.filter(entry => pattern.test(entry.sql)).length;
    }

    async function awaitWithin<T>(promise: Promise<T>, timeoutMs: number, description: string): Promise<T> {
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs} ms waiting for ${description}`)), timeoutMs);
      });
      try {
        return await Promise.race([promise, timeout]);
      } finally {
        clearTimeout(timer);
      }
    }

    function startWorker(jobID: number): Promise<void> {
      const run = runJobIfClaimable(jobID, {
        fetchFileText: async file => {
          throw new Error(`[test deps] an ArcGIS job must not download or parse ${file.fileName}`);
        }
      });
      inFlightRuns.push(run);
      return run;
    }

    async function createArcgisJob(seeded: SeededArcgisImport, uploadMode: UploadMode): Promise<number> {
      const job = await createUploadBackgroundJob(
        catalogPool,
        {
          schema,
          plotID,
          censusID,
          uploadMode,
          sourceFormat: SourceFormat.arcgis_xlsx,
          formType: FormType.measurements,
          payload: { arcgisImportSession: { importSessionId: seeded.importSessionId, fileName: seeded.fileName, rowCount: seeded.rowCount } },
          files: [
            {
              fileName: sanitizeUploadFileName(seeded.fileName),
              blobContainer: BLOB_CONTAINER,
              blobName: `uploads/${seeded.fileName}`,
              expectedRows: seeded.rowCount
            }
          ]
        },
        TEST_USER
      );
      console.log(`[#561 helper] created ArcGIS jobID=${job.jobID} importSession=${seeded.importSessionId} derivedBatch=${seeded.batchID} mode=${uploadMode}`);
      return job.jobID;
    }

    async function snapshotJob(jobID: number): Promise<JobRowSnapshot> {
      const job = await getBackgroundJob(catalogPool, jobID);
      if (!job) throw new Error(`job ${jobID} vanished`);
      return { status: job.status, workerID: job.workerID ?? null, retryCount: job.retryCount, lastError: job.lastError ?? null, phase: job.phase };
    }

    async function snapshotWorkerSession(jobID: number): Promise<SessionRowSnapshot> {
      const [rows] = await connection.query<RowDataPacket[]>(`SELECT session_id, state, error_message FROM upload_sessions WHERE file_id = ?`, [
        `async-job-${jobID}`
      ]);
      if (rows.length !== 1) throw new Error(`expected exactly one upload session for job ${jobID}, found ${rows.length}`);
      return { sessionID: String(rows[0].session_id), state: String(rows[0].state), errorMessage: rows[0].error_message ?? null };
    }

    async function countRealImportRows(): Promise<number> {
      const [rows] = await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS total FROM coremeasurements WHERE CensusID = ? AND UploadFileID = ? AND StemGUID IS NOT NULL`,
        [censusID, sanitizeUploadFileName(ARCGIS_FILE_NAME)]
      );
      return Number(rows[0].total);
    }

    async function logWorkerState(label: string, jobID: number): Promise<void> {
      const job = await snapshotJob(jobID);
      const session = await snapshotWorkerSession(jobID).catch(error => `no unique session: ${error instanceof Error ? error.message : String(error)}`);
      const lastStatements = sharedState.statementLog.slice(-8).map(entry => `${entry.transactionID ?? '-'} ${entry.sql.replace(/\s+/g, ' ').slice(0, 100)}`);
      console.log(`[#561 ${label}] job=${JSON.stringify(job)} session=${JSON.stringify(session)} lastStatements=\n${lastStatements.join('\n')}`);
    }

    /** Runs W1 until it is parked before its first staging-window transaction, with its heartbeat held back; returns its worker id. */
    async function parkFirstWorkerBeforeStaging(jobID: number): Promise<{ workerID: string; stagingStart: ParkedTransactionStart; settled: Promise<void> }> {
      const stagingStart = parkWorkerTransactionStart(() => countLoggedStatements(ARCGIS_COMMIT_STATEMENT.FAMILY_ID_SELECT) === 1);
      const settled = startWorker(jobID);
      await awaitWithin(stagingStart.reached, PARK_REACHED_TIMEOUT_MS, 'W1 to reach its first staging-window transaction');
      const claimed = await snapshotJob(jobID);
      expect(claimed.status).toBe(JOB_STATUS_RUNNING);
      expect(claimed.workerID, 'W1 holds the lease while parked').not.toBeNull();
      const workerID = claimed.workerID!;
      sharedState.suppressedHeartbeatWorkers.add(workerID);
      console.log(`[#561 W1] parked before its first staging window; workerID=${workerID} heartbeat suppressed`);
      return { workerID, stagingStart, settled };
    }

    async function sweepLeaseAwayAndMakeDue(jobID: number): Promise<void> {
      const reclaimed = await finalizeJobAsSystem(catalogPool, jobID, JOB_STATUS_WAITING_RETRY, SWEEPER_REASON);
      expect(reclaimed, 'the sweeper must reclaim the running job').toBe(true);
      await setNextAttemptPast(jobID);
    }

    function workerFinishedEntries(workerID: string) {
      return sharedState.logEntries.filter(
        entry => entry.message === WORKER_FINISHED_EVENT && (entry.details[0] as { workerID?: string } | undefined)?.workerID === workerID
      );
    }

    function sessionStateWritesSince(logIndex: number): string[] {
      return sharedState.logEntries
        .slice(logIndex)
        .filter(entry => SESSION_STATE_WRITE_LOG.test(entry.message))
        .map(entry => entry.message);
    }

    it(
      'WA1: an ArcGIS job that fails at the finalization retries, and the retry finishes without a second replacement (catches: restart redoing the replacement; batch not the derived one; a second or double-counted replacement summary row)',
      async () => {
        const prior = await insertDirectMeasurements(
          connection,
          testData,
          censusID,
          ARCGIS_PRIOR_TAGS.map(treeTag => ({
            treeTag,
            stemTag: PRIOR_STEM_TAG,
            speciesCode: arcgisScope.speciesCode,
            quadratName: arcgisScope.quadratName,
            x: PRIOR_X,
            y: PRIOR_Y,
            dbh: PRIOR_DBH,
            hom: PRIOR_HOM,
            date: MEASUREMENT_DATE
          }))
        );
        const priorRowCount = prior.coreMeasurementIDs.length;
        const seeded = await seedArcgisImport(arcgisScope, ARCGIS_FILE_NAME, ARCGIS_IMPORT_ROW_COUNT, ARCGIS_TAG_PREFIX, TEST_USER);
        const jobID = await createArcgisJob(seeded, UploadMode.CLEAN_REUPLOAD);
        expect(await countCensusRowsOutsideFamily(connection, censusID, seeded.batchID), 'prior rows seeded').toBe(priorRowCount);

        let finalizeFaultsInjected = 0;
        sharedState.onSchemaQuery = query => {
          if (!ARCGIS_COMMIT_STATEMENT.FILE_UPLOAD_CHANGELOG_INSERT.test(query) || finalizeFaultsInjected > 0) return;
          finalizeFaultsInjected += 1;
          throw new InjectedFinalizeFault();
        };
        await startWorker(jobID);
        sharedState.onSchemaQuery = null;

        const parked = await getBackgroundJobWithDetails(catalogPool, jobID);
        const batchAfterFailure = await batchIDForFile(jobID, sanitizeUploadFileName(ARCGIS_FILE_NAME));
        const auditAfterFailure = await deleteAuditRows(connection, censusID);
        const summariesAfterFailure = await censusReplacementSummaries(connection, censusID);
        const importAfterFailure = await readImportRow(connection, seeded.importSessionId);
        console.log(
          `[#561 WA1] after attempt 1: job=${parked?.status} lastError=${parked?.lastError} faultsInjected=${finalizeFaultsInjected} fileBatch=${batchAfterFailure} ` +
            `derivedBatch=${seeded.batchID} priorRowsLeft=${await countCensusRowsOutsideFamily(connection, censusID, seeded.batchID)} ` +
            `audit=${JSON.stringify(auditAfterFailure)} replacementSummaries=${JSON.stringify(summariesAfterFailure)} importState=${importAfterFailure.state} cursor=${importAfterFailure.staging_next_row_index} ` +
            `marker=${importAfterFailure.census_replacement_completed_at}`
        );
        expect(finalizeFaultsInjected).toBe(1);
        expect(parked!.status).toBe(JOB_STATUS_WAITING_RETRY);
        expect(parked!.lastError).toContain(INJECTED_FINALIZE_FAULT_MESSAGE);
        expect(batchAfterFailure).toBe(seeded.batchID);
        expect(await countCensusRowsOutsideFamily(connection, censusID, seeded.batchID), 'the census was replaced before the finalization failed').toBe(0);
        expect(summariesAfterFailure, 'the replacement committed its one summary row before the finalization failed').toEqual([
          expectedArcgisReplacementSummary(seeded, priorRowCount, TEST_USER)
        ]);
        expect(auditAfterFailure, 'a census replacement writes no per-row DELETE audit').toEqual(NO_PER_ROW_DELETE_AUDITS);
        expect(importAfterFailure.state, 'the import is not committed until the finalization succeeds').toBe(ARCGIS_IMPORT_SESSION_STATE.COMMITTING);

        await setNextAttemptPast(jobID);
        await startWorker(jobID);

        const completed = await getBackgroundJob(catalogPool, jobID);
        const auditAfterRetry = await deleteAuditRows(connection, censusID);
        const summariesAfterRetry = await censusReplacementSummaries(connection, censusID);
        const importAfterRetry = await readImportRow(connection, seeded.importSessionId);
        const realRows = await countRealImportRows();
        console.log(
          `[#561 WA1] after attempt 2: job=${completed?.status} audit=${JSON.stringify(auditAfterRetry)} replacementSummaries=${JSON.stringify(summariesAfterRetry)} importState=${importAfterRetry.state} ` +
            `committedBatch=${importAfterRetry.committed_batch_id} realImportRows=${realRows} stagedLeft=${await countTempRows(sanitizeUploadFileName(ARCGIS_FILE_NAME))}`
        );
        expect(completed!.status).toBe(JOB_STATUS_COMPLETED);
        expect(importAfterRetry.state).toBe(ARCGIS_IMPORT_SESSION_STATE.COMMITTED);
        expect(importAfterRetry.committed_batch_id).toBe(seeded.batchID);
        expect(summariesAfterRetry, 'the retry runs under a new upload session and must neither add to the row nor open a second one').toEqual([
          expectedArcgisReplacementSummary(seeded, priorRowCount, TEST_USER)
        ]);
        expect(auditAfterRetry).toEqual(NO_PER_ROW_DELETE_AUDITS);
        expect(realRows).toBe(ARCGIS_IMPORT_ROW_COUNT);
        expect(await countTempRows(sanitizeUploadFileName(ARCGIS_FILE_NAME))).toBe(0);
        expect(await batchIDForFile(jobID, sanitizeUploadFileName(ARCGIS_FILE_NAME))).toBe(seeded.batchID);
      },
      TEST_TIMEOUT_MS
    );

    it(
      'WA2: a worker that lost the job to a newer attempt is superseded and leaves the winner upload session alone (catches: a superseded worker releasing the reused session as failed)',
      async () => {
        const seeded = await seedArcgisImport(arcgisScope, ARCGIS_FILE_NAME, ARCGIS_IMPORT_ROW_COUNT, ARCGIS_TAG_PREFIX, TEST_USER);
        const jobID = await createArcgisJob(seeded, UploadMode.REVISIONS);
        sharedState.statementLog = [];

        const w1 = await parkFirstWorkerBeforeStaging(jobID);
        await sweepLeaseAwayAndMakeDue(jobID);

        const finalizeStart = parkWorkerTransactionStart(() => countLoggedStatements(ARCGIS_COMMIT_STATEMENT.CURSOR_CAS) === 1);
        const w2Settled = startWorker(jobID);
        await awaitWithin(finalizeStart.reached, PARK_REACHED_TIMEOUT_MS, 'W2 to reach its finalization transaction');
        const w2Job = await snapshotJob(jobID);
        const sessionBeforeRelease = await snapshotWorkerSession(jobID);
        console.log(`[#561 WA2] W2 parked before its finalization; job=${JSON.stringify(w2Job)} session=${JSON.stringify(sessionBeforeRelease)}`);
        expect(w2Job.status).toBe(JOB_STATUS_RUNNING);
        expect(w2Job.workerID, 'W2 took the lease').not.toBe(w1.workerID);
        expect(SESSION_STATE_ACTIVE_STATES, 'W2 reused the active upload session').toContain(sessionBeforeRelease.state);

        const logIndexAtRelease = sharedState.logEntries.length;
        w1.stagingStart.release();
        try {
          await awaitWithin(w1.settled, WORKER_SETTLED_TIMEOUT_MS, 'the superseded W1 to finish');
        } catch (error) {
          await logWorkerState('WA2 W1 did not settle', jobID);
          throw error;
        }

        const w1Finished = workerFinishedEntries(w1.workerID);
        const jobAfterW1 = await snapshotJob(jobID);
        const sessionAfterW1 = await snapshotWorkerSession(jobID);
        const w1SessionWrites = sessionStateWritesSince(logIndexAtRelease);
        console.log(
          `[#561 WA2] after W1 settled: w1Finished=${JSON.stringify(w1Finished.map(entry => entry.details[0]))} job=${JSON.stringify(jobAfterW1)} ` +
            `session=${JSON.stringify(sessionAfterW1)} sessionStateWritesSinceRelease=${JSON.stringify(w1SessionWrites)}`
        );
        expect(w1Finished).toHaveLength(1);
        expect(w1Finished[0].details[0]).toMatchObject({ completed: false, leaseLost: true });
        expect(jobAfterW1, 'W1 wrote nothing to the job row').toEqual(w2Job);
        expect(w1SessionWrites, 'W1 wrote nothing to any upload session').toEqual([]);
        expect(sessionAfterW1, 'the winner session is untouched').toEqual(sessionBeforeRelease);
        expect(sessionAfterW1.errorMessage ?? '').not.toContain(`Released by worker ${w1.workerID}`);

        finalizeStart.release();
        try {
          await awaitWithin(w2Settled, WORKER_SETTLED_TIMEOUT_MS, 'W2 to finish');
        } catch (error) {
          await logWorkerState('WA2 W2 did not settle', jobID);
          throw error;
        }

        const finalJob = await snapshotJob(jobID);
        const finalSession = await snapshotWorkerSession(jobID);
        const importRow = await readImportRow(connection, seeded.importSessionId);
        console.log(
          `[#561 WA2] final: job=${JSON.stringify(finalJob)} session=${JSON.stringify(finalSession)} importState=${importRow.state} realImportRows=${await countRealImportRows()}`
        );
        expect(finalJob.status).toBe(JOB_STATUS_COMPLETED);
        expect(finalSession.state).toBe(SESSION_STATE_COMPLETED);
        expect(importRow.state).toBe(ARCGIS_IMPORT_SESSION_STATE.COMMITTED);
        expect(await countRealImportRows()).toBe(ARCGIS_IMPORT_ROW_COUNT);
      },
      TEST_TIMEOUT_MS
    );

    it(
      'WA2 variant: a worker that wakes after the winner committed sees the commit, fails its fenced write as a lost lease and leaves the completed session alone (catches: a stale worker re-failing the winner session)',
      async () => {
        const seeded = await seedArcgisImport(arcgisScope, ARCGIS_FILE_NAME, ARCGIS_IMPORT_ROW_COUNT, ARCGIS_TAG_PREFIX, TEST_USER);
        const jobID = await createArcgisJob(seeded, UploadMode.REVISIONS);
        sharedState.statementLog = [];

        const w1 = await parkFirstWorkerBeforeStaging(jobID);
        await sweepLeaseAwayAndMakeDue(jobID);

        try {
          await awaitWithin(startWorker(jobID), WORKER_SETTLED_TIMEOUT_MS, 'W2 to run the job to completion');
        } catch (error) {
          await logWorkerState('WA2 variant W2 did not settle', jobID);
          throw error;
        }
        const jobAfterW2 = await snapshotJob(jobID);
        const sessionAfterW2 = await snapshotWorkerSession(jobID);
        const importAfterW2 = await readImportRow(connection, seeded.importSessionId);
        const rowsAfterW2 = await countRealImportRows();
        console.log(
          `[#561 WA2 variant] W2 done: job=${JSON.stringify(jobAfterW2)} session=${JSON.stringify(sessionAfterW2)} importState=${importAfterW2.state} realImportRows=${rowsAfterW2}`
        );
        expect(jobAfterW2.status).toBe(JOB_STATUS_COMPLETED);
        expect(sessionAfterW2.state).toBe(SESSION_STATE_COMPLETED);
        expect(importAfterW2.state).toBe(ARCGIS_IMPORT_SESSION_STATE.COMMITTED);

        const logIndexAtRelease = sharedState.logEntries.length;
        w1.stagingStart.release();
        try {
          await awaitWithin(w1.settled, WORKER_SETTLED_TIMEOUT_MS, 'the stale W1 to finish');
        } catch (error) {
          await logWorkerState('WA2 variant W1 did not settle', jobID);
          throw error;
        }

        const w1Finished = workerFinishedEntries(w1.workerID);
        const w1CommitEvents = sharedState.logEntries
          .slice(logIndexAtRelease)
          .filter(entry => entry.message === ARCGIS_COMMIT_COMPLETED_EVENT)
          .map(entry => entry.details[0]);
        const w1SessionWrites = sessionStateWritesSince(logIndexAtRelease);
        const jobAfterW1 = await snapshotJob(jobID);
        const sessionAfterW1 = await snapshotWorkerSession(jobID);
        console.log(
          `[#561 WA2 variant] after W1 settled: w1Finished=${JSON.stringify(w1Finished.map(entry => entry.details[0]))} w1CommitEvents=${JSON.stringify(w1CommitEvents)} ` +
            `job=${JSON.stringify(jobAfterW1)} session=${JSON.stringify(sessionAfterW1)} sessionStateWritesSinceRelease=${JSON.stringify(w1SessionWrites)}`
        );
        expect(w1CommitEvents, 'the stale commit must report the already-committed import').toEqual([expect.objectContaining({ alreadyCommitted: true })]);
        expect(w1Finished).toHaveLength(1);
        expect(w1Finished[0].details[0]).toMatchObject({ completed: false, leaseLost: true });
        expect(w1SessionWrites, 'W1 made zero session writes').toEqual([]);
        expect(sessionAfterW1).toEqual(sessionAfterW2);
        expect(sessionAfterW1.state).not.toBe(SESSION_STATE_FAILED);
        expect(jobAfterW1, 'W1 wrote nothing to the job row').toEqual(jobAfterW2);
        expect(await countRealImportRows(), 'W1 added no rows').toBe(rowsAfterW2);
      },
      TEST_TIMEOUT_MS
    );

    it(
      'an ArcGIS job loads and parks on a busy validation run, a newer CSV Clean Re-Upload completes, the ArcGIS job retries: the newer rows are unchanged and the job finishes',
      async () => {
        const seeded = await seedArcgisImport(arcgisScope, ARCGIS_FILE_NAME, ARCGIS_IMPORT_ROW_COUNT, ARCGIS_TAG_PREFIX, TEST_USER);
        const arcgisJobID = await createArcgisJob(seeded, UploadMode.CLEAN_REUPLOAD);
        const foreignRun = occupyValidationWhenReached();
        await startWorker(arcgisJobID);
        sharedState.onJobStatusWrite = null;
        const parked = await getBackgroundJob(catalogPool, arcgisJobID);
        expect(parked!.status).toBe(JOB_STATUS_WAITING_RETRY);
        expect(parked!.lastError).toContain(VALIDATION_BUSY_ERROR_TEXT);
        expect(await countRealImportRows(), 'the ArcGIS rows are fully in when the job parks').toBe(ARCGIS_IMPORT_ROW_COUNT);

        await finishForeignValidationRun(foreignRun.runID());
        const newer = await completeNewerUpload();

        const logIndexBeforeRetry = sharedState.logEntries.length;
        const retry = await retryAndObserve(arcgisJobID, () => ({
          fetchFileText: async file => {
            throw new Error(`[test deps] an ArcGIS job must not download or parse ${file.fileName}`);
          }
        }));
        const commitOutcomesOfRetry = sharedState.logEntries
          .slice(logIndexBeforeRetry)
          .filter(entry => entry.message === ARCGIS_COMMIT_COMPLETED_EVENT)
          .map(entry => entry.details[0]);
        console.log(`[arcgis retry] commit outcomes of the retry=${JSON.stringify(commitOutcomesOfRetry)}`);
        expect(await censusTags(), "the census still holds the newer upload's rows").toEqual(NEWER_TAGS);
        expect(await censusRowIdentities(), 'every row of the newer upload is unchanged').toEqual(newer.rowIdentities);
        expect(retry.load, 'the retry stages, replaces and ingests nothing').toEqual(NO_LOAD_ACTIVITY);
        expect(commitOutcomesOfRetry, 'the retry replays the committed import instead of loading it again').toEqual([
          expect.objectContaining({ alreadyCommitted: true })
        ]);
        expect(retry.status, `the ArcGIS job finishes: ${retry.lastError}`).toBe(JOB_STATUS_COMPLETED);
        expect(retry.processedRows).toBe(ARCGIS_IMPORT_ROW_COUNT);
      },
      TEST_TIMEOUT_MS
    );

    it(
      'an ArcGIS job writes the collapsing event once: a failed write is not tried again',
      async () => {
        const seeded = await seedArcgisImport(arcgisScope, ARCGIS_FILE_NAME, ARCGIS_IMPORT_ROW_COUNT, ARCGIS_TAG_PREFIX, TEST_USER);
        const arcgisJobID = await createArcgisJob(seeded, UploadMode.CLEAN_REUPLOAD);
        let writeTries = 0;
        sharedState.onJobStatusWrite = update => {
          if (update.eventType !== JOB_EVENT_COLLAPSING) return;
          writeTries += 1;
          throw new Error(SIMULATED_CATALOG_FAILURE_MESSAGE);
        };
        await startWorker(arcgisJobID);
        sharedState.onJobStatusWrite = null;
        const job = await getBackgroundJob(catalogPool, arcgisJobID);
        console.log(`[marker retry] ArcGIS tries=${writeTries} status=${job?.status} lastError=${job?.lastError}`);
        expect(writeTries, 'no ArcGIS attempt reads the event, so its write is tried once').toBe(1);
        expect(job!.status).toBe(JOB_STATUS_WAITING_RETRY);
        expect(job!.lastError).toContain(SIMULATED_CATALOG_FAILURE_MESSAGE);
      },
      TEST_TIMEOUT_MS
    );
  });
});
