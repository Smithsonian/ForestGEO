/**
 * Background Jobs Repository — Integration Tests
 *
 * Exercises the repository layer against a real MySQL instance.
 * No mocks — every assertion reflects actual DB state.
 *
 * Prerequisites: docker compose up -d mysql
 *
 * Run in isolation:
 *   npx vitest run --config vitest.integration.config.mts tests/integration/background-jobs-repository.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import { applyCatalogMigrationsForTests } from '../setup/catalog-migrations';
import {
  BackgroundJobScopeUnavailableError,
  IdempotencyKeyConflictError,
  JobFileNotFoundError,
  UploadJobBusyError,
  UploadJobCancelRefusedError,
  WorkerLeaseLostError
} from '@/lib/background-jobs/errors';
import {
  assignFileBatchID,
  cancelBackgroundJob,
  cancelUploadBackgroundJob,
  claimBackgroundJobForWorker,
  createUploadBackgroundJob,
  finalizeJobAsSystem,
  getBackgroundJob,
  getBackgroundJobWithDetails,
  heartbeatBackgroundJob,
  listBackgroundJobs,
  markBackgroundJobWaitingRetryAsWorker,
  setBackgroundJobStatus,
  updateBackgroundJobFileExpectedRows,
  updateBackgroundJobFileStatus
} from '@/lib/background-jobs/repository';
import type { CreateUploadJobInput } from '@/lib/background-jobs/types';
import { CENSUS_REPLACEMENT_STARTED_JOB_EVENT, UPLOAD_JOB_MAX_RETRIES } from '@/lib/background-jobs/types';
import { releaseSchemaOperationLock, tryAcquireSchemaOperationLock } from '@/lib/provisioning/schema-operation-lock';
import { seedCatalogTables } from './admin-provision/_shared';
import { testDbServerOptions } from '../setup/test-db-connection';

// ---------------------------------------------------------------------------
// Safety guard — this suite DELETEs from the shared `catalog` schema and must
// never run against a remote database.
// ---------------------------------------------------------------------------

const TEST_DB_HOST = process.env.TEST_DB_HOST || 'localhost';

if (!['localhost', '127.0.0.1', '::1'].includes(TEST_DB_HOST)) {
  throw new Error(
    `[background-jobs-repository] Refusing to run: TEST_DB_HOST="${TEST_DB_HOST}" is not a local address. ` +
      `This suite deletes all rows from catalog.background_jobs and must only run against a local test database.`
  );
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const TEST_USER_A = 'user-a@forestgeo.test';
const TEST_USER_B = 'user-b@forestgeo.test';

const TEST_SCHEMA = 'forestgeo_testing_bgjobs';
const OTHER_TEST_SCHEMA = 'forestgeo_other';
const FILTER_TEST_SCHEMA_A = 'forestgeo_site_alpha';
const FILTER_TEST_SCHEMA_B = 'forestgeo_site_beta';
const REGISTERED_TEST_SCHEMAS = [TEST_SCHEMA, OTHER_TEST_SCHEMA, FILTER_TEST_SCHEMA_A, FILTER_TEST_SCHEMA_B] as const;
const TEST_PLOT_ID = 1;
const TEST_CENSUS_ID = 2;

const BLOB_CONTAINER = 'forestgeo-testing-storage';

const WORKER_A = 'worker-alpha-001';
const WORKER_B = 'worker-beta-002';

// The repository computes NextAttemptAt in JS (Date.now() + retryDelay) and
// binds it, so reading it back against the server clock fails if mysql2
// serializes the bind in the runtime's local zone instead of UTC. The slack
// covers the client/server round trip and MySQL rounding the bound
// fractional second into the DATETIME(0) column.
const RETRY_SCHEDULING_SLACK_SECONDS = 5;

// ---------------------------------------------------------------------------
// Pool lifecycle
// ---------------------------------------------------------------------------

let pool: Pool;

beforeAll(async () => {
  pool = mysql.createPool({
    ...testDbServerOptions(),
    connectionLimit: 5
  });

  // Bootstrap tables (idempotent — safe to call on a clean or existing DB).
  await seedCatalogTables(pool);
  await applyCatalogMigrationsForTests();

  console.log('[background-jobs-repository] catalog tables ensured');
});

afterAll(async () => {
  if (!pool) return;
  try {
    await deleteBackgroundJobTestRows();
  } finally {
    await pool.end();
  }
});

// ---------------------------------------------------------------------------
// Row cleanup between tests
// ---------------------------------------------------------------------------

// Leftover sites rows sort ahead of "E2E Test Site", so the next
// census-creation e2e run would pick a site whose schema does not exist.
async function deleteBackgroundJobTestRows(): Promise<void> {
  // Delete in FK-safe order: events → files → jobs → sites.
  await pool.query(`DELETE FROM catalog.background_job_events`);
  await pool.query(`DELETE FROM catalog.background_job_files`);
  await pool.query(`DELETE FROM catalog.background_jobs`);
  await pool.query(`DELETE FROM catalog.sites WHERE SchemaName IN (?)`, [[...REGISTERED_TEST_SCHEMAS]]);
}

beforeEach(async () => {
  await deleteBackgroundJobTestRows();
  for (const schemaName of REGISTERED_TEST_SCHEMAS) {
    await pool.query(
      `INSERT INTO catalog.sites
         (SiteName, SchemaName, SQDimX, SQDimY, DefaultUOMDBH, DefaultUOMHOM, DoubleDataEntry)
       VALUES (?, ?, 20, 20, 'cm', 'm', 0)`,
      [`Background Job Test Site (${schemaName})`, schemaName]
    );
  }
  console.log('[background-jobs-repository] catalog rows cleared');
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeJobInput(overrides: Partial<CreateUploadJobInput> = {}): CreateUploadJobInput {
  return {
    schema: TEST_SCHEMA,
    plotID: TEST_PLOT_ID,
    censusID: TEST_CENSUS_ID,
    uploadMode: 'clean_reupload',
    sourceFormat: 'csv',
    formType: 'measurements',
    files: [
      {
        fileName: 'measurements.csv',
        blobContainer: BLOB_CONTAINER,
        blobName: 'uploads/test-run/measurements.csv',
        contentType: 'text/csv',
        byteSize: 512,
        expectedRows: 10
      },
      {
        fileName: 'attributes.csv',
        blobContainer: BLOB_CONTAINER,
        blobName: 'uploads/test-run/attributes.csv',
        contentType: 'text/csv',
        byteSize: 128,
        expectedRows: 5
      }
    ],
    ...overrides
  };
}

/** Creates a job and claims it for the given worker. Returns both job and its file IDs. */
async function createAndClaimJob(workerID: string): Promise<{ jobID: number; fileIDs: number[] }> {
  const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
  const claimed = await claimBackgroundJobForWorker(pool, job.jobID, workerID);
  if (!claimed) throw new Error(`[test helper] Failed to claim jobID=${job.jobID} for worker=${workerID}`);
  const fileIDs = claimed.files.map(f => f.jobFileID);
  console.log(`[helper] created jobID=${job.jobID}, claimed by ${workerID}, fileIDs=[${fileIDs.join(', ')}]`);
  return { jobID: job.jobID, fileIDs };
}

// ---------------------------------------------------------------------------
// Test suites
// ---------------------------------------------------------------------------

describe('createUploadBackgroundJob — create and fetch roundtrip', () => {
  it('inserts a job with two files and maps every field correctly', async () => {
    const input = makeJobInput({ idempotencyKey: 'roundtrip-test-key' });
    const job = await createUploadBackgroundJob(pool, input, TEST_USER_A);

    console.log(`[roundtrip] created jobID=${job.jobID} status=${job.status} phase=${job.phase}`);

    // Core scalar fields
    expect(job.jobID).toBeGreaterThan(0);
    expect(job.jobType).toBe('upload_validation');
    expect(job.status).toBe('queued');
    expect(job.phase).toBe('queued');
    expect(job.schemaName).toBe(TEST_SCHEMA);
    expect(job.plotID).toBe(TEST_PLOT_ID);
    expect(job.censusID).toBe(TEST_CENSUS_ID);
    expect(job.uploadMode).toBe('clean_reupload');
    expect(job.sourceFormat).toBe('csv');
    expect(job.formType).toBe('measurements');
    expect(job.createdBy).toBe(TEST_USER_A);
    expect(job.idempotencyKey).toBe('roundtrip-test-key');
    expect(job.totalFiles).toBe(2);
    expect(job.totalRows).toBe(15); // 10 + 5
    expect(job.processedRows).toBe(0);
    expect(job.failedRows).toBe(0);
    expect(job.retryCount).toBe(0);
    expect(job.maxRetries).toBe(UPLOAD_JOB_MAX_RETRIES);
    expect(job.percentComplete).toBe(0);
    expect(job.lastError).toBeNull();
    expect(job.workerID).toBeNull();
    expect(job.workerHeartbeatAt).toBeNull();
    expect(job.startedAt).toBeNull();
    expect(job.finishedAt).toBeNull();
    expect(job.createdAt).toBeInstanceOf(Date);
    expect(job.updatedAt).toBeInstanceOf(Date);

    // Fetch with details and verify files
    const details = await getBackgroundJobWithDetails(pool, job.jobID);
    expect(details).not.toBeNull();
    expect(details!.files).toHaveLength(2);

    const fileA = details!.files.find(f => f.fileName === 'measurements.csv');
    const fileB = details!.files.find(f => f.fileName === 'attributes.csv');
    expect(fileA).toBeDefined();
    expect(fileB).toBeDefined();

    console.log(`[roundtrip] file IDs: ${details!.files.map(f => `${f.fileName}→${f.jobFileID}`).join(', ')}`);

    expect(fileA!.blobContainer).toBe(BLOB_CONTAINER);
    expect(fileA!.blobName).toBe('uploads/test-run/measurements.csv');
    expect(fileA!.expectedRows).toBe(10);
    expect(fileA!.processedRows).toBe(0);
    expect(fileA!.failedRows).toBe(0);
    expect(fileA!.status).toBe('pending');
    expect(fileA!.batchID).toBeNull();
    expect(fileA!.formType).toBe('measurements');

    expect(fileB!.expectedRows).toBe(5);

    // Verify the creation event was logged
    expect(details!.events).toHaveLength(1);
    expect(details!.events[0].eventType).toBe('queued');
    console.log(`[roundtrip] event: type=${details!.events[0].eventType} message="${details!.events[0].message}"`);
  });
});

describe('createUploadBackgroundJob — schema lifecycle exclusion', () => {
  it('rechecks site registration after waiting for teardown to release the schema lock', async () => {
    const teardownConnection = await pool.getConnection();
    expect(await tryAcquireSchemaOperationLock(teardownConnection, TEST_SCHEMA, 1)).toBe(true);

    try {
      const creation = createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);

      const earlyOutcome = await Promise.race([
        creation.then(
          () => 'settled',
          () => 'settled'
        ),
        new Promise<'blocked'>(resolve => setTimeout(() => resolve('blocked'), 50))
      ]);
      expect(earlyOutcome, 'job creation did not wait for the schema lifecycle lock').toBe('blocked');

      // Model teardown's catalog phase while creation is excluded by the same
      // connection-scoped lock. Once released, creation must observe the delete
      // instead of inserting a queued job for a schema that is disappearing.
      await teardownConnection.query(`DELETE FROM catalog.sites WHERE SchemaName = ?`, [TEST_SCHEMA]);
      await releaseSchemaOperationLock(teardownConnection, TEST_SCHEMA);

      await expect(creation).rejects.toMatchObject({
        name: 'BackgroundJobScopeUnavailableError',
        reason: 'site_not_registered'
      } satisfies Partial<BackgroundJobScopeUnavailableError>);

      const [rows]: any = await pool.query(`SELECT COUNT(*) AS count FROM catalog.background_jobs WHERE SchemaName = ?`, [TEST_SCHEMA]);
      expect(Number(rows[0].count)).toBe(0);
    } finally {
      await releaseSchemaOperationLock(teardownConnection, TEST_SCHEMA);
      teardownConnection.release();
    }
  });
});

describe('createUploadBackgroundJob — duplicate idempotency key', () => {
  it('concurrent creates with the same (user, key) both resolve to the same jobID with exactly one DB row', async () => {
    const idempotencyKey = 'concurrent-dedup-test-key';
    const input = makeJobInput({ idempotencyKey });

    // Fire two creates at exactly the same time.
    const [jobA, jobB] = await Promise.all([createUploadBackgroundJob(pool, input, TEST_USER_A), createUploadBackgroundJob(pool, input, TEST_USER_A)]);

    console.log(`[idempotency] jobA.jobID=${jobA.jobID} jobB.jobID=${jobB.jobID}`);

    expect(jobA.jobID).toBe(jobB.jobID);
    expect(jobA.idempotencyKey).toBe(idempotencyKey);
    expect(jobB.idempotencyKey).toBe(idempotencyKey);

    // Exactly one row in the DB for this user+key.
    const [rows]: any = await pool.query(`SELECT COUNT(*) AS cnt FROM catalog.background_jobs WHERE CreatedBy = ? AND IdempotencyKey = ?`, [
      TEST_USER_A,
      idempotencyKey
    ]);
    const rowCount = Number(rows[0].cnt);
    console.log(`[idempotency] DB row count for key="${idempotencyKey}": ${rowCount}`);
    expect(rowCount).toBe(1);
  });

  /**
   * A retry that lists the same files in a different order is the SAME request.
   * The stored rows come back ORDER BY JobFileID while the request carries
   * whatever order the client built, and the comparison used to be pairwise by
   * position — so a genuinely identical retry was judged a mismatch and got a
   * 409 instead of the replay idempotency exists to provide.
   */
  it('replays an identical retry whose files are listed in a different order', async () => {
    const idempotencyKey = 'reordered-identical-retry';
    const original = makeJobInput({ idempotencyKey });
    const first = await createUploadBackgroundJob(pool, original, TEST_USER_A);

    const reordered = { ...original, files: [...original.files].reverse() };
    expect(
      reordered.files.map(file => file.fileName),
      'the retry must actually be reordered'
    ).not.toEqual(original.files.map(file => file.fileName));

    const replayed = await createUploadBackgroundJob(pool, reordered, TEST_USER_A);
    console.log(`[reordered-idempotency] first jobID=${first.jobID} replayed jobID=${replayed.jobID}`);

    expect(replayed.jobID).toBe(first.jobID);
    const [rows]: any = await pool.query(`SELECT COUNT(*) AS cnt FROM catalog.background_jobs WHERE IdempotencyKey = ?`, [idempotencyKey]);
    expect(Number(rows[0].cnt), 'a replay must not create a second job').toBe(1);
  });

  it('still rejects a reordered retry whose file CONTENT differs', async () => {
    // Order-insensitivity must not become blindness: same names, different blob.
    const idempotencyKey = 'reordered-but-different';
    const original = makeJobInput({ idempotencyKey });
    await createUploadBackgroundJob(pool, original, TEST_USER_A);

    const tampered = {
      ...original,
      files: [...original.files].reverse().map((file, index) => (index === 0 ? { ...file, blobName: 'uploads/somewhere-else/measurements.csv' } : file))
    };

    await expect(createUploadBackgroundJob(pool, tampered, TEST_USER_A)).rejects.toBeInstanceOf(IdempotencyKeyConflictError);
  });

  it('rejects a retry that renames a file, even with the same file count', async () => {
    const idempotencyKey = 'renamed-file-retry';
    const original = makeJobInput({ idempotencyKey });
    await createUploadBackgroundJob(pool, original, TEST_USER_A);

    const renamed = {
      ...original,
      files: original.files.map((file, index) => (index === 0 ? { ...file, fileName: 'renamed.csv' } : file))
    };

    await expect(createUploadBackgroundJob(pool, renamed, TEST_USER_A)).rejects.toBeInstanceOf(IdempotencyKeyConflictError);
  });

  it('replays an identical create request after the worker has overwritten ExpectedRows with the parsed count', async () => {
    const idempotencyKey = 'replay-after-parsed-row-count';
    const PARSED_FILE_ROWS = 42;
    const original = makeJobInput({ idempotencyKey });
    const requestWithoutRowCounts = { ...original, files: original.files.map(file => ({ ...file, expectedRows: null })) };
    const first = await createUploadBackgroundJob(pool, requestWithoutRowCounts, TEST_USER_A);
    const claimed = await claimBackgroundJobForWorker(pool, first.jobID, WORKER_A);
    if (!claimed) throw new Error(`[replay-after-parsed] failed to claim jobID=${first.jobID}`);
    await updateBackgroundJobFileExpectedRows(pool, first.jobID, WORKER_A, claimed.files[0].jobFileID, PARSED_FILE_ROWS);

    const [storedRows] = await pool.query<RowDataPacket[]>(
      `SELECT JobFileID, ExpectedRows FROM catalog.background_job_files WHERE JobID = ? ORDER BY JobFileID`,
      [first.jobID]
    );
    console.log(`[replay-after-parsed] stored ExpectedRows=${JSON.stringify(storedRows)}`);
    expect(Number(storedRows[0].ExpectedRows), 'the worker write must have changed the stored count').toBe(PARSED_FILE_ROWS);

    const replayed = await createUploadBackgroundJob(pool, requestWithoutRowCounts, TEST_USER_A);
    console.log(`[replay-after-parsed] first jobID=${first.jobID} replayed jobID=${replayed.jobID}`);
    expect(replayed.jobID).toBe(first.jobID);
  });

  it('creates separate jobs for different users sharing the same idempotency key', async () => {
    const idempotencyKey = 'shared-key-different-users';
    const input = makeJobInput({ idempotencyKey });

    const jobA = await createUploadBackgroundJob(pool, input, TEST_USER_A);
    const jobB = await createUploadBackgroundJob(pool, input, TEST_USER_B);

    console.log(`[idempotency-users] userA jobID=${jobA.jobID} userB jobID=${jobB.jobID}`);

    expect(jobA.jobID).not.toBe(jobB.jobID);

    const [rows]: any = await pool.query(`SELECT COUNT(*) AS cnt FROM catalog.background_jobs WHERE IdempotencyKey = ?`, [idempotencyKey]);
    expect(Number(rows[0].cnt)).toBe(2);
  });

  it('rejects reuse of a key for a different request instead of returning an unrelated job', async () => {
    const idempotencyKey = 'conflicting-request-key';
    await createUploadBackgroundJob(pool, makeJobInput({ idempotencyKey }), TEST_USER_A);

    await expect(createUploadBackgroundJob(pool, makeJobInput({ idempotencyKey, schema: 'forestgeo_other', plotID: 99 }), TEST_USER_A)).rejects.toBeInstanceOf(
      IdempotencyKeyConflictError
    );
  });
});

describe('assignFileBatchID — first assignment wins', () => {
  it('returns the first BatchID on both calls when called twice with different values', async () => {
    const input = makeJobInput();
    const job = await createUploadBackgroundJob(pool, input, TEST_USER_A);
    const details = await getBackgroundJobWithDetails(pool, job.jobID);
    const fileID = details!.files[0].jobFileID;

    const FIRST_BATCH_ID = 'aaaaaaaa-1111-2222-3333-444444444444';
    const SECOND_BATCH_ID = 'bbbbbbbb-5555-6666-7777-888888888888';

    const resultFirst = await assignFileBatchID(pool, fileID, FIRST_BATCH_ID);
    const resultSecond = await assignFileBatchID(pool, fileID, SECOND_BATCH_ID);

    console.log(`[batchID] fileID=${fileID} first="${resultFirst}" second="${resultSecond}"`);

    expect(resultFirst).toBe(FIRST_BATCH_ID);
    // Second call must return the original value, not the new one.
    expect(resultSecond).toBe(FIRST_BATCH_ID);

    // Verify the DB column was never overwritten.
    const [rows]: any = await pool.query(`SELECT BatchID FROM catalog.background_job_files WHERE JobFileID = ?`, [fileID]);
    expect(rows[0].BatchID).toBe(FIRST_BATCH_ID);
  });
});

describe('listBackgroundJobs — filtering', () => {
  it('excludes completed/failed/cancelled jobs when activeOnly=true', async () => {
    const activeJob = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    const completedJob = await createUploadBackgroundJob(
      pool,
      makeJobInput({ files: [{ fileName: 'x.csv', blobContainer: BLOB_CONTAINER, blobName: 'uploads/x.csv' }] }),
      TEST_USER_A
    );
    const failedJob = await createUploadBackgroundJob(
      pool,
      makeJobInput({ files: [{ fileName: 'y.csv', blobContainer: BLOB_CONTAINER, blobName: 'uploads/y.csv' }] }),
      TEST_USER_A
    );

    // Manually push one to completed and one to failed.
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'completed', Phase = 'completed', FinishedAt = NOW() WHERE JobID = ?`, [completedJob.jobID]);
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'failed', Phase = 'failed', FinishedAt = NOW() WHERE JobID = ?`, [failedJob.jobID]);

    console.log(`[list-activeOnly] active=${activeJob.jobID} completed=${completedJob.jobID} failed=${failedJob.jobID}`);

    const activeResults = await listBackgroundJobs(pool, { userID: TEST_USER_A, activeOnly: true });
    const activeIDs = activeResults.map(j => j.jobID);
    console.log(`[list-activeOnly] returned IDs: ${activeIDs.join(', ')}`);

    expect(activeIDs).toContain(activeJob.jobID);
    expect(activeIDs).not.toContain(completedJob.jobID);
    expect(activeIDs).not.toContain(failedJob.jobID);
  });

  it('includes all statuses when activeOnly=false', async () => {
    const activeJob = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    const cancelledJob = await createUploadBackgroundJob(
      pool,
      makeJobInput({ files: [{ fileName: 'z.csv', blobContainer: BLOB_CONTAINER, blobName: 'uploads/z.csv' }] }),
      TEST_USER_A
    );
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'cancelled', Phase = 'cancelled', FinishedAt = NOW() WHERE JobID = ?`, [cancelledJob.jobID]);

    const all = await listBackgroundJobs(pool, { userID: TEST_USER_A, activeOnly: false });
    const allIDs = all.map(j => j.jobID);
    console.log(`[list-all] returned IDs: ${allIDs.join(', ')}`);

    expect(allIDs).toContain(activeJob.jobID);
    expect(allIDs).toContain(cancelledJob.jobID);
  });

  it('filters by schema, plotID, and censusID', async () => {
    const targetJob = await createUploadBackgroundJob(pool, makeJobInput({ schema: 'forestgeo_site_alpha', plotID: 99, censusID: 77 }), TEST_USER_A);
    // Noise: same user, different scope
    await createUploadBackgroundJob(pool, makeJobInput({ schema: 'forestgeo_site_beta', plotID: 1, censusID: 1 }), TEST_USER_A);

    const results = await listBackgroundJobs(pool, {
      userID: TEST_USER_A,
      activeOnly: false,
      schema: 'forestgeo_site_alpha',
      plotID: 99,
      censusID: 77
    });

    console.log(`[list-filter] schema/plot/census filter returned IDs: ${results.map(j => j.jobID).join(', ')}`);
    expect(results).toHaveLength(1);
    expect(results[0].jobID).toBe(targetJob.jobID);
  });
});

describe('cancelBackgroundJob', () => {
  it('cancels a queued job and returns true', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    console.log(`[cancel] attempting cancel of queued jobID=${job.jobID}`);

    const cancelled = await cancelBackgroundJob(pool, job.jobID, TEST_USER_A);
    expect(cancelled).toBe(true);

    const updated = await getBackgroundJob(pool, job.jobID);
    console.log(`[cancel] post-cancel status=${updated?.status} phase=${updated?.phase}`);
    expect(updated!.status).toBe('cancelled');
    expect(updated!.phase).toBe('cancelled');
    expect(updated!.finishedAt).toBeInstanceOf(Date);
  });

  it('refuses to cancel a running job and returns false', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    // Simulate the worker claiming the job.
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'running', Phase = 'staging', StartedAt = NOW(), WorkerID = 'worker-1' WHERE JobID = ?`, [
      job.jobID
    ]);
    console.log(`[cancel] attempting cancel of running jobID=${job.jobID}`);

    const cancelled = await cancelBackgroundJob(pool, job.jobID, TEST_USER_A);
    expect(cancelled).toBe(false);

    const unchanged = await getBackgroundJob(pool, job.jobID);
    console.log(`[cancel] status after refused cancel: ${unchanged?.status}`);
    expect(unchanged!.status).toBe('running');
  });
});

describe('cancelUploadBackgroundJob (#641)', () => {
  const eventTypes = async (jobID: number): Promise<string[]> => {
    const [rows] = await pool.query<RowDataPacket[]>(`SELECT EventType FROM catalog.background_job_events WHERE JobID = ? ORDER BY EventID`, [jobID]);
    return rows.map(row => String(row.EventType));
  };
  const setStatus = async (jobID: number, status: string): Promise<void> => {
    await pool.query(`UPDATE catalog.background_jobs SET Status = ?, WorkerID = 'worker-1' WHERE JobID = ?`, [status, jobID]);
  };
  const markReplacementStarted = async (jobID: number): Promise<void> => {
    await pool.query(`INSERT INTO catalog.background_job_events (JobID, EventType, Message, Details) VALUES (?, ?, 'started', '{}')`, [
      jobID,
      CENSUS_REPLACEMENT_STARTED_JOB_EVENT
    ]);
  };
  /** Every cancel attempt checks one connection out of the pool; `beforeCheckout` can hold an attempt back, as a busy pool would. */
  const observedPool = (source: Pool, beforeCheckout: (checkout: number) => Promise<void> = async () => undefined) => {
    let checkouts = 0;
    const observed = new Proxy(source, {
      get(target, property) {
        if (property === 'getConnection') {
          return async () => {
            checkouts += 1;
            await beforeCheckout(checkouts);
            return target.getConnection();
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
    });
    return { pool: observed, checkouts: () => checkouts };
  };
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

  it('cancels a queued job directly', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);

    expect(await cancelUploadBackgroundJob(pool, job.jobID, TEST_USER_A)).toBe('cancelled');

    const updated = await getBackgroundJob(pool, job.jobID);
    expect(updated!.status).toBe('cancelled');
    expect(updated!.phase).toBe('cancelled');
    expect(updated!.finishedAt).toBeInstanceOf(Date);
    expect(await eventTypes(job.jobID)).toContain('cancelled');
  });

  it('cancels a waiting_retry job directly', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await setStatus(job.jobID, 'waiting_retry');

    expect(await cancelUploadBackgroundJob(pool, job.jobID, TEST_USER_A)).toBe('cancelled');

    expect((await getBackgroundJob(pool, job.jobID))!.status).toBe('cancelled');
  });

  it('asks the worker to stop a running job: cancel_requested, one event, no terminal write', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await setStatus(job.jobID, 'running');

    expect(await cancelUploadBackgroundJob(pool, job.jobID, TEST_USER_A)).toBe('cancel_requested');

    const updated = await getBackgroundJob(pool, job.jobID);
    expect(updated!.status).toBe('cancel_requested');
    expect(updated!.finishedAt).toBeNull();
    expect((await eventTypes(job.jobID)).filter(type => type === 'cancel_requested')).toHaveLength(1);
  });

  it('answers cancel_requested for a repeat cancel and writes nothing', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await setStatus(job.jobID, 'running');
    await cancelUploadBackgroundJob(pool, job.jobID, TEST_USER_A);
    const eventsBefore = await eventTypes(job.jobID);

    expect(await cancelUploadBackgroundJob(pool, job.jobID, TEST_USER_A)).toBe('cancel_requested');

    expect(await eventTypes(job.jobID)).toEqual(eventsBefore);
  });

  it('answers not_cancellable for a terminal job and for an unknown job, changing nothing', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await setStatus(job.jobID, 'completed');
    const eventsBefore = await eventTypes(job.jobID);

    expect(await cancelUploadBackgroundJob(pool, job.jobID, TEST_USER_A)).toBe('not_cancellable');
    expect(await cancelUploadBackgroundJob(pool, 987654321, TEST_USER_A)).toBe('not_cancellable');

    expect((await getBackgroundJob(pool, job.jobID))!.status).toBe('completed');
    expect(await eventTypes(job.jobID)).toEqual(eventsBefore);
  });

  it.each(['queued', 'running', 'waiting_retry'])('refuses a %s job whose census replacement started, and writes nothing', async status => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await setStatus(job.jobID, status);
    await markReplacementStarted(job.jobID);
    const eventsBefore = await eventTypes(job.jobID);

    await expect(cancelUploadBackgroundJob(pool, job.jobID, TEST_USER_A)).rejects.toBeInstanceOf(UploadJobCancelRefusedError);

    expect((await getBackgroundJob(pool, job.jobID))!.status).toBe(status);
    expect(await eventTypes(job.jobID)).toEqual(eventsBefore);
  });

  it('answers busy after trying again for about a second, writing nothing, while another transaction holds the job row', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await setStatus(job.jobID, 'running');
    const holder = await pool.getConnection();
    const observed = observedPool(pool);
    try {
      await holder.beginTransaction();
      await holder.query(`SELECT JobID FROM catalog.background_jobs WHERE JobID = ? FOR UPDATE`, [job.jobID]);

      const startedAt = Date.now();
      const failure = await cancelUploadBackgroundJob(observed.pool, job.jobID, TEST_USER_A).catch((error: unknown) => error);
      const waitedMs = Date.now() - startedAt;

      expect(failure).toBeInstanceOf(UploadJobBusyError);
      expect((failure as UploadJobBusyError).jobID).toBe(job.jobID);
      expect(((failure as UploadJobBusyError).cause as { errno?: number }).errno).toBe(3572);
      expect(waitedMs, 'the cancel tried again for about a second').toBeGreaterThanOrEqual(900);
      expect(waitedMs, 'the cancel does not wait for the holder to let go (a local sanity bound)').toBeLessThan(2000);
      expect(observed.checkouts(), 'the cancel started over more than once').toBeGreaterThan(1);
      expect(observed.checkouts(), 'a pause of 25 ms separates the tries, so a second of budget allows about 40').toBeLessThanOrEqual(45);
    } finally {
      try {
        await holder.rollback();
      } finally {
        holder.release();
      }
    }
    expect((await getBackgroundJob(pool, job.jobID))!.status).toBe('running');
    expect(await cancelUploadBackgroundJob(pool, job.jobID, TEST_USER_A)).toBe('cancel_requested');
  });

  it('writes nothing and answers busy when a retry gets its connection only after the retry budget has passed, even if the row is free by then', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await setStatus(job.jobID, 'running');
    const eventsBefore = await eventTypes(job.jobID);
    const holder = await pool.getConnection();
    try {
      await holder.beginTransaction();
      await holder.query(`SELECT JobID FROM catalog.background_jobs WHERE JobID = ? FOR UPDATE`, [job.jobID]);
      const observed = observedPool(pool, async checkout => {
        if (checkout !== 2) return;
        await pause(200);
        await holder.rollback();
        await pause(1000);
      });

      const startedAt = Date.now();
      const failure = await cancelUploadBackgroundJob(observed.pool, job.jobID, TEST_USER_A).catch((error: unknown) => error);
      const elapsedMs = Date.now() - startedAt;

      expect(failure, 'a retry that starts after the budget is over is not run').toBeInstanceOf(UploadJobBusyError);
      expect(elapsedMs).toBeGreaterThanOrEqual(1000);
      expect((await getBackgroundJob(pool, job.jobID))!.status).toBe('running');
      expect(await eventTypes(job.jobID)).toEqual(eventsBefore);
    } finally {
      try {
        await holder.rollback();
      } finally {
        holder.release();
      }
    }
  });

  describe('lock errors raised by the cancel transaction', () => {
    const triggerName = 'test_cancel_event_insert_failure';
    const failEventInsertWith = async (errno: number): Promise<void> => {
      await pool.query(`DROP TRIGGER IF EXISTS catalog.${triggerName}`);
      await pool.query(
        `CREATE TRIGGER catalog.${triggerName} BEFORE INSERT ON catalog.background_job_events
         FOR EACH ROW SIGNAL SQLSTATE '45000' SET MYSQL_ERRNO = ${errno}, MESSAGE_TEXT = 'injected cancel failure'`
      );
    };
    afterEach(async () => {
      await pool.query(`DROP TRIGGER IF EXISTS catalog.${triggerName}`);
    });

    it.each([1205, 1213])('maps errno %i to UploadJobBusyError and keeps the job as it was', async errno => {
      const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
      await setStatus(job.jobID, 'running');
      await failEventInsertWith(errno);
      const observed = observedPool(pool);

      const startedAt = Date.now();
      const failure = await cancelUploadBackgroundJob(observed.pool, job.jobID, TEST_USER_A).catch((error: unknown) => error);
      const elapsedMs = Date.now() - startedAt;

      expect(failure).toBeInstanceOf(UploadJobBusyError);
      expect(((failure as UploadJobBusyError).cause as { errno?: number }).errno).toBe(errno);
      expect(observed.checkouts(), 'a lock wait timeout or a deadlock is tried exactly once').toBe(1);
      expect(elapsedMs, 'and no pause was spent on a retry').toBeLessThan(500);
      expect((await getBackgroundJob(pool, job.jobID))!.status).toBe('running');
    });

    it('lets any other database error through unchanged', async () => {
      const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
      await setStatus(job.jobID, 'running');
      await failEventInsertWith(1644);

      const failure = await cancelUploadBackgroundJob(pool, job.jobID, TEST_USER_A).catch((error: unknown) => error);

      expect(failure).not.toBeInstanceOf(UploadJobBusyError);
      expect((failure as Error).message).toContain('injected cancel failure');
      expect((await getBackgroundJob(pool, job.jobID))!.status).toBe('running');
    });
  });
});

describe('censusReplacementStarted flag (#641)', () => {
  const markStarted = async (jobID: number): Promise<void> => {
    await pool.query(`INSERT INTO catalog.background_job_events (JobID, EventType, Message, Details) VALUES (?, ?, 'started', '{}')`, [
      jobID,
      CENSUS_REPLACEMENT_STARTED_JOB_EVENT
    ]);
  };

  it('is false before the event and true after it, on every read that maps a job', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput({ idempotencyKey: 'flag-replay' }), TEST_USER_A);
    expect(job.censusReplacementStarted).toBe(false);
    expect((await getBackgroundJob(pool, job.jobID))!.censusReplacementStarted).toBe(false);

    await markStarted(job.jobID);

    expect((await getBackgroundJob(pool, job.jobID))!.censusReplacementStarted).toBe(true);
    expect((await getBackgroundJobWithDetails(pool, job.jobID))!.censusReplacementStarted).toBe(true);
    const listed = await listBackgroundJobs(pool, { userID: TEST_USER_A, activeOnly: false });
    expect(listed.find(candidate => candidate.jobID === job.jobID)!.censusReplacementStarted).toBe(true);
    const replay = await createUploadBackgroundJob(pool, makeJobInput({ idempotencyKey: 'flag-replay' }), TEST_USER_A);
    expect(replay.jobID).toBe(job.jobID);
    expect(replay.censusReplacementStarted).toBe(true);
  });

  it('survives more than 100 later events, which push the event out of the detail view', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await markStarted(job.jobID);
    for (let index = 0; index < 101; index += 1) {
      await pool.query(`INSERT INTO catalog.background_job_events (JobID, EventType, Message) VALUES (?, 'progress', 'later')`, [job.jobID]);
    }

    const detail = await getBackgroundJobWithDetails(pool, job.jobID);

    expect(detail!.events.some(event => event.eventType === CENSUS_REPLACEMENT_STARTED_JOB_EVENT)).toBe(false);
    expect(detail!.censusReplacementStarted).toBe(true);
  });

  it('is on the job a retry transition returns', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);
    await markStarted(jobID);

    const parked = await markBackgroundJobWaitingRetryAsWorker(pool, jobID, WORKER_A, new Error('parked after the replacement'), 30);

    expect(parked!.status).toBe('waiting_retry');
    expect(parked!.censusReplacementStarted).toBe(true);
  });
});

describe('markBackgroundJobWaitingRetryAsWorker — fenced retry transitions', () => {
  it('rolls back the guarded status update when the authoritative event insert fails', async () => {
    const triggerName = 'test_fail_waiting_retry_event';
    const { jobID } = await createAndClaimJob(WORKER_A);
    await pool.query(`DROP TRIGGER IF EXISTS catalog.${triggerName}`);
    await pool.query(
      `CREATE TRIGGER catalog.${triggerName} BEFORE INSERT ON catalog.background_job_events
       FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected event insert failure'`
    );
    try {
      await expect(markBackgroundJobWaitingRetryAsWorker(pool, jobID, WORKER_A, new Error('retry after setup failure'), 30)).rejects.toThrow(
        'injected event insert failure'
      );

      const job = await getBackgroundJob(pool, jobID);
      expect(job?.status).toBe('running');
      expect(job?.workerID).toBe(WORKER_A);
      expect(job?.retryCount).toBe(0);
      const [events] = await pool.query<RowDataPacket[]>(`SELECT EventType FROM catalog.background_job_events WHERE JobID = ? ORDER BY EventID`, [jobID]);
      expect(events.some(event => event.EventType === 'waiting_retry')).toBe(false);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS catalog.${triggerName}`);
    }
  });

  it('transitions directly to failed when retry budget is exhausted (budget arithmetic in SQL)', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);

    // Exhaust all retries by setting RetryCount to maxRetries - 1, so the next
    // call pushes it to maxRetries and triggers permanent failure.
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'running', Phase = 'staging', RetryCount = ?, WorkerID = ? WHERE JobID = ?`, [
      UPLOAD_JOB_MAX_RETRIES - 1,
      WORKER_A,
      job.jobID
    ]);

    console.log(`[retry-budget] jobID=${job.jobID} RetryCount before call: ${UPLOAD_JOB_MAX_RETRIES - 1} maxRetries=${UPLOAD_JOB_MAX_RETRIES}`);

    const budgetError = new Error('Persistent validation failure — budget exhausted');
    const result = await markBackgroundJobWaitingRetryAsWorker(pool, job.jobID, WORKER_A, budgetError, 30);

    console.log(`[retry-budget] result status=${result?.status} phase=${result?.phase} retryCount=${result?.retryCount}`);

    expect(result).not.toBeNull();
    expect(result!.status).toBe('failed');
    expect(result!.phase).toBe('failed');
    expect(result!.retryCount).toBe(UPLOAD_JOB_MAX_RETRIES);
    expect(result!.lastError).toBe(budgetError.message);
    expect(result!.finishedAt).toBeInstanceOf(Date);
    expect(result!.nextAttemptAt).toBeNull();
    expect(result!.workerID).toBeNull();

    // Verify event was logged
    const details = await getBackgroundJobWithDetails(pool, job.jobID);
    const failedEvent = details!.events.find(e => e.eventType === 'failed');
    console.log(`[retry-budget] events: ${details!.events.map(e => e.eventType).join(', ')}`);
    expect(failedEvent).toBeDefined();
    expect(failedEvent!.message).toBe(budgetError.message);
  });

  it('transitions to waiting_retry when budget remains, releasing the lease', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'running', Phase = 'staging', WorkerID = ? WHERE JobID = ?`, [WORKER_A, job.jobID]);

    const retryError = new Error('Transient staging failure');
    const retryDelay = 60;
    const result = await markBackgroundJobWaitingRetryAsWorker(pool, job.jobID, WORKER_A, retryError, retryDelay);

    console.log(`[retry-budget] result status=${result?.status} retryCount=${result?.retryCount}`);

    expect(result).not.toBeNull();
    expect(result!.status).toBe('waiting_retry');
    expect(result!.phase).toBe('staging');
    expect(result!.retryCount).toBe(1);
    expect(result!.nextAttemptAt).toBeInstanceOf(Date);
    expect(result!.workerID).toBeNull();
    expect(result!.finishedAt).toBeNull();

    const [skewRows] = await pool.query<RowDataPacket[]>('SELECT TIMESTAMPDIFF(SECOND, ?, NOW()) AS clockSkewSeconds', [new Date()]);
    const [timingRows] = await pool.query<RowDataPacket[]>(
      'SELECT TIMESTAMPDIFF(SECOND, NOW(), NextAttemptAt) AS secondsUntilRetry FROM catalog.background_jobs WHERE JobID = ?',
      [job.jobID]
    );
    const secondsUntilRetry = Number(timingRows[0].secondsUntilRetry);
    console.log(
      `[retry-budget] jobID=${job.jobID} server clock: retry is ${secondsUntilRetry}s away (requested ${retryDelay}s, host-vs-server skew ${skewRows[0].clockSkewSeconds}s, runtime offset ${new Date().getTimezoneOffset()} min)`
    );
    expect(
      secondsUntilRetry,
      'NextAttemptAt must be bound as UTC so the sweeper predicate NextAttemptAt <= NOW() reopens the job after retryDelay, not hours later'
    ).toBeGreaterThan(retryDelay - RETRY_SCHEDULING_SLACK_SECONDS);
    expect(secondsUntilRetry, 'NextAttemptAt must not be scheduled more than RETRY_SCHEDULING_SLACK_SECONDS beyond NOW() + retryDelay').toBeLessThanOrEqual(
      retryDelay + RETRY_SCHEDULING_SLACK_SECONDS
    );

    const details = await getBackgroundJobWithDetails(pool, job.jobID);
    const retryEvent = details!.events.find(e => e.eventType === 'waiting_retry');
    expect(retryEvent).toBeDefined();
  });

  it('does not consume retry budget when incrementRetry is false (scope-conflict parking)', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'running', Phase = 'staging', WorkerID = ? WHERE JobID = ?`, [WORKER_A, job.jobID]);

    const conflictError = new Error('Another upload session owns this plot/census');
    const result = await markBackgroundJobWaitingRetryAsWorker(pool, job.jobID, WORKER_A, conflictError, 120, { incrementRetry: false });

    console.log(`[retry-no-burn] result status=${result?.status} retryCount=${result?.retryCount} nextAttemptAt=${result?.nextAttemptAt?.toISOString()}`);

    expect(result).not.toBeNull();
    expect(result!.status).toBe('waiting_retry');
    expect(result!.retryCount).toBe(0); // budget untouched
    expect(result!.nextAttemptAt).toBeInstanceOf(Date);
    expect(result!.workerID).toBeNull();
  });

  it('incrementRetry=false at RetryCount = MaxRetries - 1 still parks as waiting_retry (no spurious fail)', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'running', Phase = 'staging', RetryCount = ?, WorkerID = ? WHERE JobID = ?`, [
      UPLOAD_JOB_MAX_RETRIES - 1,
      WORKER_A,
      job.jobID
    ]);

    const conflictError = new Error('Scope conflict on last-budget job');
    const result = await markBackgroundJobWaitingRetryAsWorker(pool, job.jobID, WORKER_A, conflictError, 120, { incrementRetry: false });

    console.log(`[retry-no-burn-edge] result status=${result?.status} retryCount=${result?.retryCount}`);
    expect(result!.status).toBe('waiting_retry');
    expect(result!.retryCount).toBe(UPLOAD_JOB_MAX_RETRIES - 1);
  });

  it('SQL backstop: a park attempt on a cancel_requested job finalizes as cancelled, not waiting_retry', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);

    // The user cancels while the worker's failing attempt is unwinding — the
    // park write itself must observe the cancel and finalize terminally.
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'cancel_requested' WHERE JobID = ?`, [jobID]);

    const raceError = new Error('transient failure racing a user cancel');
    const result = await markBackgroundJobWaitingRetryAsWorker(pool, jobID, WORKER_A, raceError, 60);

    console.log(
      `[cancel-backstop] result status=${result?.status} phase=${result?.phase} nextAttemptAt=${result?.nextAttemptAt} finishedAt=${result?.finishedAt}`
    );

    expect(result).not.toBeNull();
    expect(result!.status).toBe('cancelled');
    expect(result!.phase).toBe('cancelled');
    expect(result!.finishedAt).toBeInstanceOf(Date);
    expect(result!.nextAttemptAt).toBeNull();
    expect(result!.workerID).toBeNull();

    const details = await getBackgroundJobWithDetails(pool, jobID);
    const cancelledEvent = details!.events.find(e => e.eventType === 'cancelled');
    console.log(`[cancel-backstop] events: ${details!.events.map(e => e.eventType).join(', ')}`);
    expect(cancelledEvent).toBeDefined();

    // The job must NOT be claimable again — cancelled is terminal.
    const reclaim = await claimBackgroundJobForWorker(pool, jobID, WORKER_B);
    expect(reclaim).toBeNull();
  });

  it('throws WorkerLeaseLostError when called by a worker that does not own the lease; row unchanged', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);

    console.log(`[retry-fence] WORKER_B=${WORKER_B} attempts waiting_retry on jobID=${jobID} owned by WORKER_A=${WORKER_A}`);

    await expect(markBackgroundJobWaitingRetryAsWorker(pool, jobID, WORKER_B, new Error('stale worker write'), 60)).rejects.toThrow(WorkerLeaseLostError);

    const row = await getBackgroundJob(pool, jobID);
    console.log(`[retry-fence] post-reject: status=${row?.status} retryCount=${row?.retryCount} workerID=${row?.workerID}`);
    expect(row!.status).toBe('running');
    expect(row!.retryCount).toBe(0);
    expect(row!.workerID).toBe(WORKER_A);
    expect(row!.lastError).toBeNull();
  });
});

describe('lease fencing — setBackgroundJobStatus', () => {
  it('worker B cannot write to a job owned by worker A — throws WorkerLeaseLostError; row is unchanged', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);

    console.log(`[fence-status] writing as WORKER_B=${WORKER_B} on jobID=${jobID} owned by WORKER_A=${WORKER_A}`);

    await expect(
      setBackgroundJobStatus(pool, jobID, WORKER_B, {
        status: 'running',
        phase: 'ingestion',
        percentComplete: 50,
        eventType: 'progress'
      })
    ).rejects.toThrow(WorkerLeaseLostError);

    // Row must be unchanged — still in staging phase, 0% complete.
    const row = await getBackgroundJob(pool, jobID);
    console.log(`[fence-status] post-reject: status=${row?.status} phase=${row?.phase} pct=${row?.percentComplete}`);
    expect(row!.phase).toBe('staging');
    expect(row!.percentComplete).toBe(0);
    expect(row!.workerID).toBe(WORKER_A);
  });

  it('worker A can write to its own job', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);

    await setBackgroundJobStatus(pool, jobID, WORKER_A, {
      status: 'running',
      phase: 'ingestion',
      percentComplete: 42,
      processedRows: 7,
      eventType: 'progress',
      eventMessage: 'Processing batch'
    });

    const row = await getBackgroundJob(pool, jobID);
    console.log(`[fence-status] post-write: status=${row?.status} phase=${row?.phase} pct=${row?.percentComplete}`);
    expect(row!.phase).toBe('ingestion');
    expect(row!.percentComplete).toBe(42);
    expect(row!.processedRows).toBe(7);
  });

  it('no-op write (identical values) by the owning worker does NOT throw', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);

    // Write specific values once.
    await setBackgroundJobStatus(pool, jobID, WORKER_A, {
      status: 'running',
      phase: 'ingestion',
      percentComplete: 25
    });

    // Write the exact same values again — must not throw.
    await expect(
      setBackgroundJobStatus(pool, jobID, WORKER_A, {
        status: 'running',
        phase: 'ingestion',
        percentComplete: 25
      })
    ).resolves.toBeUndefined();

    const row = await getBackgroundJob(pool, jobID);
    console.log(`[fence-status] no-op: status=${row?.status} phase=${row?.phase} pct=${row?.percentComplete}`);
    expect(row!.percentComplete).toBe(25);
  });
});

describe('lease fencing — updateBackgroundJobFileStatus', () => {
  it('worker B cannot update a file on a job owned by worker A — throws WorkerLeaseLostError', async () => {
    const { jobID, fileIDs } = await createAndClaimJob(WORKER_A);
    const fileID = fileIDs[0];

    console.log(`[fence-file] writing file ${fileID} as WORKER_B on jobID=${jobID} owned by WORKER_A`);

    await expect(
      updateBackgroundJobFileStatus(pool, jobID, WORKER_B, fileID, {
        status: 'staged',
        processedRows: 5
      })
    ).rejects.toThrow(WorkerLeaseLostError);

    // File row must be unchanged.
    const details = await getBackgroundJobWithDetails(pool, jobID);
    const file = details!.files.find(f => f.jobFileID === fileID);
    console.log(`[fence-file] post-reject: file.status=${file?.status} processedRows=${file?.processedRows}`);
    expect(file!.status).toBe('pending');
    expect(file!.processedRows).toBe(0);
  });

  it('worker A can update a file on its own job', async () => {
    const { jobID, fileIDs } = await createAndClaimJob(WORKER_A);
    const fileID = fileIDs[0];

    await updateBackgroundJobFileStatus(pool, jobID, WORKER_A, fileID, {
      status: 'processed',
      processedRows: 10,
      failedRows: 1,
      errorMessage: null
    });

    const details = await getBackgroundJobWithDetails(pool, jobID);
    const file = details!.files.find(f => f.jobFileID === fileID);
    console.log(`[fence-file] post-write: file.status=${file?.status} processedRows=${file?.processedRows}`);
    expect(file!.status).toBe('processed');
    expect(file!.processedRows).toBe(10);
    expect(file!.failedRows).toBe(1);
  });

  it('throws JobFileNotFoundError when jobFileID does not belong to the given job', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);

    // Use an ID that cannot belong to this job (0 is never a valid auto-increment ID).
    const nonExistentFileID = 0;

    console.log(`[fence-file] writing non-existent fileID=${nonExistentFileID} as WORKER_A on jobID=${jobID}`);

    await expect(
      updateBackgroundJobFileStatus(pool, jobID, WORKER_A, nonExistentFileID, {
        status: 'staged',
        processedRows: 1
      })
    ).rejects.toThrow(JobFileNotFoundError);
  });

  it('no-op file write (identical values) by the owning worker does NOT throw', async () => {
    const { jobID, fileIDs } = await createAndClaimJob(WORKER_A);
    const fileID = fileIDs[0];

    // Write once.
    await updateBackgroundJobFileStatus(pool, jobID, WORKER_A, fileID, {
      status: 'staged',
      processedRows: 3
    });

    // Write the exact same values again — must not throw.
    await expect(
      updateBackgroundJobFileStatus(pool, jobID, WORKER_A, fileID, {
        status: 'staged',
        processedRows: 3
      })
    ).resolves.toBeUndefined();

    const details = await getBackgroundJobWithDetails(pool, jobID);
    const file = details!.files.find(f => f.jobFileID === fileID);
    expect(file!.status).toBe('staged');
    expect(file!.processedRows).toBe(3);
  });
});

describe('updateBackgroundJobFileExpectedRows — parsed row count (#524 item 7)', () => {
  const PARSED_FIRST_FILE_ROWS = 20;
  const PARSED_SECOND_FILE_ROWS = 7;
  const REPARSED_FIRST_FILE_ROWS = 18;

  function nullExpectedRowsJobInput(): CreateUploadJobInput {
    const base = makeJobInput();
    return { ...base, files: base.files.map(file => ({ ...file, expectedRows: null })) };
  }

  async function createAndClaimNullCountJob(workerID: string): Promise<{ jobID: number; fileIDs: number[] }> {
    const job = await createUploadBackgroundJob(pool, nullExpectedRowsJobInput(), TEST_USER_A);
    const claimed = await claimBackgroundJobForWorker(pool, job.jobID, workerID);
    if (!claimed) throw new Error(`[expected-rows helper] failed to claim jobID=${job.jobID} for ${workerID}`);
    return { jobID: job.jobID, fileIDs: claimed.files.map(file => file.jobFileID) };
  }

  async function readCounts(jobID: number): Promise<{ totalRows: number; status: string; expectedRowsByFile: Record<number, number | null> }> {
    const [jobRows] = await pool.query<RowDataPacket[]>(`SELECT TotalRows, Status FROM catalog.background_jobs WHERE JobID = ?`, [jobID]);
    const [fileRows] = await pool.query<RowDataPacket[]>(
      `SELECT JobFileID, ExpectedRows FROM catalog.background_job_files WHERE JobID = ? ORDER BY JobFileID`,
      [jobID]
    );
    return {
      totalRows: Number(jobRows[0].TotalRows),
      status: String(jobRows[0].Status),
      expectedRowsByFile: Object.fromEntries(fileRows.map(row => [Number(row.JobFileID), row.ExpectedRows === null ? null : Number(row.ExpectedRows)]))
    };
  }

  it('lease lost: a non-owning worker is rejected before either table changes', async () => {
    const { jobID, fileIDs } = await createAndClaimJob(WORKER_A);
    const before = await readCounts(jobID);

    await expect(updateBackgroundJobFileExpectedRows(pool, jobID, WORKER_B, fileIDs[0], PARSED_FIRST_FILE_ROWS)).rejects.toThrow(WorkerLeaseLostError);

    const after = await readCounts(jobID);
    console.log(`[expected-rows lease-lost] before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);
    expect(after).toEqual(before);
  });

  it('multi-file: TotalRows is the sum of every recorded file count, with NULL counting as 0', async () => {
    const { jobID, fileIDs } = await createAndClaimNullCountJob(WORKER_A);
    const initial = await readCounts(jobID);

    await updateBackgroundJobFileExpectedRows(pool, jobID, WORKER_A, fileIDs[0], PARSED_FIRST_FILE_ROWS);
    const afterFirst = await readCounts(jobID);
    await updateBackgroundJobFileExpectedRows(pool, jobID, WORKER_A, fileIDs[1], PARSED_SECOND_FILE_ROWS);
    const afterSecond = await readCounts(jobID);

    console.log(
      `[expected-rows multi-file] initial=${JSON.stringify(initial)} afterFirst=${JSON.stringify(afterFirst)} afterSecond=${JSON.stringify(afterSecond)}`
    );
    expect(initial.totalRows).toBe(0);
    expect(afterFirst.totalRows).toBe(PARSED_FIRST_FILE_ROWS);
    expect(afterSecond.totalRows).toBe(PARSED_FIRST_FILE_ROWS + PARSED_SECOND_FILE_ROWS);
    expect(afterSecond.expectedRowsByFile[fileIDs[0]]).toBe(PARSED_FIRST_FILE_ROWS);
    expect(afterSecond.expectedRowsByFile[fileIDs[1]]).toBe(PARSED_SECOND_FILE_ROWS);
  });

  it('repeat and retry: the count is set, never added, so a repeat keeps 20 and a re-parse to 18 gives 18', async () => {
    const { jobID, fileIDs } = await createAndClaimNullCountJob(WORKER_A);

    await updateBackgroundJobFileExpectedRows(pool, jobID, WORKER_A, fileIDs[0], PARSED_FIRST_FILE_ROWS);
    await updateBackgroundJobFileExpectedRows(pool, jobID, WORKER_A, fileIDs[0], PARSED_FIRST_FILE_ROWS);
    const afterRepeat = await readCounts(jobID);
    await updateBackgroundJobFileExpectedRows(pool, jobID, WORKER_A, fileIDs[0], REPARSED_FIRST_FILE_ROWS);
    const afterReparse = await readCounts(jobID);

    console.log(`[expected-rows repeat] afterRepeat=${JSON.stringify(afterRepeat)} afterReparse=${JSON.stringify(afterReparse)}`);
    expect(afterRepeat.totalRows).toBe(PARSED_FIRST_FILE_ROWS);
    expect(afterReparse.totalRows).toBe(REPARSED_FIRST_FILE_ROWS);
  });

  it('rolls back the file write when the TotalRows write fails', async () => {
    const triggerName = 'test_fail_total_rows_update';
    const { jobID, fileIDs } = await createAndClaimNullCountJob(WORKER_A);
    await pool.query(`DROP TRIGGER IF EXISTS catalog.${triggerName}`);
    await pool.query(
      `CREATE TRIGGER catalog.${triggerName} BEFORE UPDATE ON catalog.background_jobs
       FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected total rows failure'`
    );
    try {
      await expect(updateBackgroundJobFileExpectedRows(pool, jobID, WORKER_A, fileIDs[0], PARSED_FIRST_FILE_ROWS)).rejects.toThrow(
        'injected total rows failure'
      );
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS catalog.${triggerName}`);
    }

    const after = await readCounts(jobID);
    console.log(`[expected-rows rollback] after=${JSON.stringify(after)}`);
    expect(after.expectedRowsByFile[fileIDs[0]], 'the file write must roll back with the job write').toBeNull();
    expect(after.totalRows).toBe(0);
  });

  it('cancel requested: the owning worker can still record the count, and Status stays cancel_requested', async () => {
    const { jobID, fileIDs } = await createAndClaimNullCountJob(WORKER_A);
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'cancel_requested' WHERE JobID = ?`, [jobID]);

    await updateBackgroundJobFileExpectedRows(pool, jobID, WORKER_A, fileIDs[0], PARSED_FIRST_FILE_ROWS);

    const after = await readCounts(jobID);
    console.log(`[expected-rows cancel] after=${JSON.stringify(after)}`);
    expect(after.status).toBe('cancel_requested');
    expect(after.totalRows).toBe(PARSED_FIRST_FILE_ROWS);
  });

  it("wrong file: another job's file ID throws JobFileNotFoundError and changes nothing", async () => {
    const owned = await createAndClaimNullCountJob(WORKER_A);
    const other = await createUploadBackgroundJob(pool, nullExpectedRowsJobInput(), TEST_USER_A);
    const otherDetails = await getBackgroundJobWithDetails(pool, other.jobID);
    const foreignFileID = otherDetails!.files[0].jobFileID;
    const ownedBefore = await readCounts(owned.jobID);
    const otherBefore = await readCounts(other.jobID);

    await expect(updateBackgroundJobFileExpectedRows(pool, owned.jobID, WORKER_A, foreignFileID, PARSED_FIRST_FILE_ROWS)).rejects.toThrow(JobFileNotFoundError);

    const ownedAfter = await readCounts(owned.jobID);
    const otherAfter = await readCounts(other.jobID);
    console.log(
      `[expected-rows wrong-file] owned ${JSON.stringify(ownedBefore)} -> ${JSON.stringify(ownedAfter)}; other ${JSON.stringify(otherBefore)} -> ${JSON.stringify(otherAfter)}`
    );
    expect(ownedAfter).toEqual(ownedBefore);
    expect(otherAfter).toEqual(otherBefore);
  });
});

describe('lease fencing — heartbeatBackgroundJob', () => {
  it('heartbeat from worker B returns false for a job owned by worker A', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);

    const result = await heartbeatBackgroundJob(pool, jobID, WORKER_B);
    console.log(`[fence-heartbeat] WORKER_B heartbeat result=${result}`);
    expect(result).toBe(false);
  });

  it('heartbeat from worker A returns true and updates WorkerHeartbeatAt', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);

    // Small delay to ensure heartbeat timestamp changes.
    await new Promise(resolve => setTimeout(resolve, 1100));

    const beforeRow = await getBackgroundJob(pool, jobID);
    const heartbeatBefore = beforeRow!.workerHeartbeatAt!.getTime();

    const result = await heartbeatBackgroundJob(pool, jobID, WORKER_A);
    console.log(`[fence-heartbeat] WORKER_A heartbeat result=${result}`);
    expect(result).toBe(true);

    const afterRow = await getBackgroundJob(pool, jobID);
    const heartbeatAfter = afterRow!.workerHeartbeatAt!.getTime();
    console.log(`[fence-heartbeat] heartbeatBefore=${heartbeatBefore} heartbeatAfter=${heartbeatAfter}`);
    expect(heartbeatAfter).toBeGreaterThan(heartbeatBefore);
  });

  it('heartbeat succeeds when job is in cancel_requested state (owning worker can still write)', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);

    // Transition to cancel_requested (the user cancelled while the worker is running).
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'cancel_requested' WHERE JobID = ?`, [jobID]);

    const result = await heartbeatBackgroundJob(pool, jobID, WORKER_A);
    console.log(`[fence-heartbeat] cancel_requested heartbeat result=${result}`);
    expect(result).toBe(true);
  });
});

describe('finalizeJobAsSystem — sweeper recovery', () => {
  it('moves a running job to waiting_retry, clears WorkerID, increments RetryCount', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);
    const nextAttempt = new Date(Date.now() + 120_000);

    console.log(`[finalize-system] finalizing jobID=${jobID} as waiting_retry`);

    const moved = await finalizeJobAsSystem(pool, jobID, 'waiting_retry', 'Worker heartbeat expired', nextAttempt);
    expect(moved).toBe(true);

    const row = await getBackgroundJob(pool, jobID);
    console.log(`[finalize-system] post-finalize: status=${row?.status} workerID=${row?.workerID} retryCount=${row?.retryCount}`);
    expect(row!.status).toBe('waiting_retry');
    expect(row!.phase).toBe('staging');
    expect(row!.workerID).toBeNull();
    expect(row!.workerHeartbeatAt).toBeNull();
    expect(row!.retryCount).toBe(1);
    expect(row!.lastError).toBe('Worker heartbeat expired');
    expect(row!.nextAttemptAt).toBeInstanceOf(Date);
    expect(row!.finishedAt).toBeNull(); // waiting_retry does NOT set finishedAt

    // Reclaimed event must be logged.
    const details = await getBackgroundJobWithDetails(pool, jobID);
    const reclaimedEvent = details!.events.find(e => e.eventType === 'reclaimed');
    console.log(`[finalize-system] events: ${details!.events.map(e => e.eventType).join(', ')}`);
    expect(reclaimedEvent).toBeDefined();
  });

  it('moves a running job to failed, sets FinishedAt, and increments RetryCount', async () => {
    const { jobID } = await createAndClaimJob(WORKER_A);

    const moved = await finalizeJobAsSystem(pool, jobID, 'failed', 'Worker process crashed');
    expect(moved).toBe(true);

    const row = await getBackgroundJob(pool, jobID);
    console.log(`[finalize-system] post-finalize-failed: status=${row?.status} finishedAt=${row?.finishedAt} retryCount=${row?.retryCount}`);
    expect(row!.status).toBe('failed');
    expect(row!.phase).toBe('failed');
    expect(row!.finishedAt).toBeInstanceOf(Date);
    expect(row!.workerID).toBeNull();
    expect(row!.retryCount).toBe(1);
  });

  it('lease-loss composition: system finalizes running job, original worker then throws WorkerLeaseLostError; job is claimable by new worker', async () => {
    // Worker A claims the job.
    const { jobID } = await createAndClaimJob(WORKER_A);

    console.log(`[lease-composition] jobID=${jobID} claimed by WORKER_A=${WORKER_A}`);

    // System sweeper forcibly recovers the job (simulates heartbeat timeout).
    const finalized = await finalizeJobAsSystem(pool, jobID, 'waiting_retry', 'heartbeat lost');
    expect(finalized).toBe(true);

    const midRow = await getBackgroundJob(pool, jobID);
    console.log(`[lease-composition] after sweeper: status=${midRow?.status} workerID=${midRow?.workerID}`);
    expect(midRow!.status).toBe('waiting_retry');
    expect(midRow!.workerID).toBeNull();

    // Worker A (stale) attempts to write progress — must be rejected with WorkerLeaseLostError.
    // The fenced WHERE requires Status IN ('running', 'cancel_requested') AND WorkerID = WORKER_A.
    // After finalizeJobAsSystem: Status='waiting_retry' and WorkerID=NULL, so neither predicate matches.
    await expect(
      setBackgroundJobStatus(pool, jobID, WORKER_A, {
        status: 'running',
        phase: 'ingestion',
        percentComplete: 80,
        eventType: 'progress',
        eventMessage: 'Stale write from dead worker'
      })
    ).rejects.toThrow(WorkerLeaseLostError);

    const afterStaleWrite = await getBackgroundJob(pool, jobID);
    console.log(`[lease-composition] after stale write attempt: status=${afterStaleWrite?.status} pct=${afterStaleWrite?.percentComplete}`);
    // Row must be unmodified by the stale write.
    expect(afterStaleWrite!.status).toBe('waiting_retry');
    expect(afterStaleWrite!.percentComplete).toBe(0);

    // A new worker B can now claim the job (waiting_retry is claimable when NextAttemptAt is null or past).
    const WORKER_B_CLAIM = 'worker-beta-new-claim-001';
    const reclaimed = await claimBackgroundJobForWorker(pool, jobID, WORKER_B_CLAIM);
    console.log(`[lease-composition] WORKER_B claim result: jobID=${reclaimed?.jobID} workerID=${reclaimed?.workerID}`);
    expect(reclaimed).not.toBeNull();
    expect(reclaimed!.workerID).toBe(WORKER_B_CLAIM);
    expect(reclaimed!.status).toBe('running');
  });

  it('returns false and leaves row untouched when job is already in a terminal state', async () => {
    const job = await createUploadBackgroundJob(pool, makeJobInput(), TEST_USER_A);
    await pool.query(`UPDATE catalog.background_jobs SET Status = 'completed', Phase = 'completed', FinishedAt = NOW() WHERE JobID = ?`, [job.jobID]);

    console.log(`[finalize-system] attempting finalize on completed jobID=${job.jobID}`);

    const moved = await finalizeJobAsSystem(pool, job.jobID, 'failed', 'Should not overwrite');
    expect(moved).toBe(false);

    const row = await getBackgroundJob(pool, job.jobID);
    console.log(`[finalize-system] post-no-op: status=${row?.status}`);
    expect(row!.status).toBe('completed');
    expect(row!.lastError).toBeNull();
  });
});
