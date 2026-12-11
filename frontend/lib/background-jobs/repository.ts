import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { ensureBackgroundJobCatalogTables } from './catalog';
import {
  BackgroundJobScopeUnavailableError,
  CancelRequestedBeforeReplacementError,
  IdempotencyKeyConflictError,
  JobFileNotFoundError,
  UploadJobBusyError,
  UploadJobCancelRefusedError,
  WorkerLeaseLostError
} from './errors';
import { releaseSchemaOperationLock, tryAcquireSchemaOperationLock } from '@/lib/provisioning/schema-operation-lock';
import { buildInPlaceholders } from '@/lib/db/sqlsecurity';
import type { TxExecutor } from '@/lib/db/connectionmanager';
import type {
  BackgroundJobEventRecord,
  BackgroundJobFileRecord,
  BackgroundJobRecord,
  BackgroundJobStatus,
  BackgroundJobType,
  BackgroundJobWithDetails,
  CreateUploadJobInput,
  UploadJobPhase,
  UploadJobFailureContext
} from './types';
import { CENSUS_REPLACEMENT_STARTED_JOB_EVENT, UPLOAD_JOB_MAX_RETRIES, UPLOAD_JOB_PHASE_PROGRESS, type CancelUploadJobOutcome } from './types';

// Statuses in which a worker lease is considered active. cancel_requested is
// included so the owning worker can still write cleanup progress and the
// terminal 'cancelled' state before releasing the lease.
const FENCED_WRITE_STATUSES = ['running', 'cancel_requested'] as const;

const ACTIVE_JOB_STATUSES: BackgroundJobStatus[] = ['queued', 'running', 'cancel_requested', 'waiting_retry'];

// MySQL error number for duplicate key violations (ER_DUP_ENTRY).
const MYSQL_ERRNO_DUPLICATE_ENTRY = 1062;

// Row shapes for the three catalog.background_job* tables. mysql2 hands back a
// DATETIME as a Date and a JSON column as either a parsed object or a string
// depending on driver settings, so the timestamp/JSON columns stay wide and the
// map* helpers below narrow them.
type SqlTimestamp = Date | string | null;

interface BackgroundJobRow extends RowDataPacket {
  CensusReplacementStarted?: number | boolean | null;
  JobID: number;
  JobType: BackgroundJobType;
  Status: BackgroundJobStatus;
  Phase: UploadJobPhase;
  SchemaName: string;
  PlotID: number;
  CensusID: number;
  UploadMode: string | null;
  SourceFormat: string | null;
  FormType: string | null;
  CreatedBy: string;
  IdempotencyKey: string | null;
  PercentComplete: number | null;
  TotalFiles: number | null;
  TotalRows: number | null;
  ProcessedRows: number | null;
  FailedRows: number | null;
  RetryCount: number | null;
  MaxRetries: number | null;
  NextAttemptAt: SqlTimestamp;
  LastError: string | null;
  WorkerID: string | null;
  WorkerHeartbeatAt: SqlTimestamp;
  Payload: unknown;
  CreatedAt: SqlTimestamp;
  UpdatedAt: SqlTimestamp;
  StartedAt: SqlTimestamp;
  FinishedAt: SqlTimestamp;
}

interface BackgroundJobFileRow extends RowDataPacket {
  JobFileID: number;
  JobID: number;
  FileName: string;
  BlobContainer: string;
  BlobName: string;
  ContentType: string | null;
  ByteSize: number | null;
  ChecksumSHA256: string | null;
  SourceFormat: string | null;
  FormType: string | null;
  BatchID: string | null;
  ExpectedRows: number | null;
  ProcessedRows: number | null;
  FailedRows: number | null;
  Status: BackgroundJobFileRecord['status'];
  ErrorMessage: string | null;
  CreatedAt: SqlTimestamp;
  UpdatedAt: SqlTimestamp;
}

interface BackgroundJobEventRow extends RowDataPacket {
  EventID: number;
  JobID: number;
  EventType: string;
  Message: string | null;
  Details: unknown;
  CreatedAt: SqlTimestamp;
}

interface StaleRunningJobRow extends RowDataPacket {
  JobID: number;
  RetryCount: number | null;
  MaxRetries: number | null;
}

interface JobIDRow extends RowDataPacket {
  JobID: number;
}

interface FileBatchIDRow extends RowDataPacket {
  BatchID: string | null;
}

/**
 * mysql2 rejects a duplicate-key INSERT with an Error carrying a numeric
 * `errno`. Narrows the unknown catch binding without asserting `any`.
 */
function isDuplicateEntryError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { errno?: number }).errno === MYSQL_ERRNO_DUPLICATE_ENTRY;
}

function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (!value) return null;
  if (typeof value === 'object') return value as Record<string, unknown>;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map(key => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

function idempotentRequestMatches(existing: BackgroundJobRow, existingFiles: BackgroundJobFileRow[], input: CreateUploadJobInput): boolean {
  if (
    existing.SchemaName !== input.schema ||
    Number(existing.PlotID) !== input.plotID ||
    Number(existing.CensusID) !== input.censusID ||
    (existing.UploadMode ?? null) !== (input.uploadMode ?? null) ||
    (existing.SourceFormat ?? null) !== (input.sourceFormat ?? null) ||
    (existing.FormType ?? null) !== (input.formType ?? null) ||
    stableJson(parseJsonObject(existing.Payload)) !== stableJson(input.payload ?? null) ||
    existingFiles.length !== input.files.length
  ) {
    return false;
  }

  // Compared as a NAME-KEYED SET, not pairwise by position. The stored rows come
  // back `ORDER BY JobFileID` while the request carries whatever order the
  // caller sent, so a genuinely identical retry that listed its files in a
  // different order was judged a mismatch and got a 409 instead of the replay
  // idempotency exists to provide. File names are already unique within a job.
  const requestedByName = new Map(input.files.map(file => [file.fileName, file]));

  return existingFiles.every(file => {
    const requested = requestedByName.get(file.FileName);
    if (!requested) return false;
    return (
      file.BlobContainer === requested.blobContainer &&
      file.BlobName === requested.blobName &&
      (file.ContentType ?? null) === (requested.contentType ?? null) &&
      (file.ByteSize === null ? null : Number(file.ByteSize)) === (requested.byteSize ?? null) &&
      (file.ChecksumSHA256 ?? null) === (requested.checksumSha256 ?? null) &&
      (file.SourceFormat ?? null) === (requested.sourceFormat ?? input.sourceFormat ?? null) &&
      (file.FormType ?? null) === (requested.formType ?? input.formType ?? null)
    );
  });
}

function toDate(value: unknown): Date | null {
  if (!value) return null;
  return value instanceof Date ? value : new Date(String(value));
}

/**
 * Every read that feeds mapJob selects this, so the badge flag is never missing. It is an EXISTS, not a read of the newest
 * 100 events (getBackgroundJobWithDetails), and it is a plain read: display only, the cancel decides under its own locks.
 */
const BACKGROUND_JOB_SELECT_COLUMNS = `background_jobs.*,
  EXISTS (SELECT 1 FROM catalog.background_job_events e WHERE e.JobID = background_jobs.JobID AND e.EventType = '${CENSUS_REPLACEMENT_STARTED_JOB_EVENT}') AS CensusReplacementStarted`;

function mapJob(row: BackgroundJobRow): BackgroundJobRecord {
  return {
    jobID: Number(row.JobID),
    jobType: row.JobType,
    status: row.Status,
    phase: row.Phase,
    schemaName: row.SchemaName,
    plotID: Number(row.PlotID),
    censusID: Number(row.CensusID),
    uploadMode: row.UploadMode ?? null,
    sourceFormat: row.SourceFormat ?? null,
    formType: row.FormType ?? null,
    createdBy: row.CreatedBy,
    idempotencyKey: row.IdempotencyKey ?? null,
    percentComplete: Number(row.PercentComplete ?? 0),
    totalFiles: Number(row.TotalFiles ?? 0),
    totalRows: Number(row.TotalRows ?? 0),
    processedRows: Number(row.ProcessedRows ?? 0),
    failedRows: Number(row.FailedRows ?? 0),
    retryCount: Number(row.RetryCount ?? 0),
    maxRetries: Number(row.MaxRetries ?? UPLOAD_JOB_MAX_RETRIES),
    nextAttemptAt: toDate(row.NextAttemptAt),
    lastError: row.LastError ?? null,
    workerID: row.WorkerID ?? null,
    workerHeartbeatAt: toDate(row.WorkerHeartbeatAt),
    payload: parseJsonObject(row.Payload),
    createdAt: toDate(row.CreatedAt) ?? new Date(0),
    updatedAt: toDate(row.UpdatedAt) ?? new Date(0),
    startedAt: toDate(row.StartedAt),
    finishedAt: toDate(row.FinishedAt),
    censusReplacementStarted: Boolean(Number(row.CensusReplacementStarted ?? 0))
  };
}

function mapFile(row: BackgroundJobFileRow): BackgroundJobFileRecord {
  return {
    jobFileID: Number(row.JobFileID),
    jobID: Number(row.JobID),
    fileName: row.FileName,
    blobContainer: row.BlobContainer,
    blobName: row.BlobName,
    contentType: row.ContentType ?? null,
    byteSize: row.ByteSize === null || row.ByteSize === undefined ? null : Number(row.ByteSize),
    checksumSha256: row.ChecksumSHA256 ?? null,
    sourceFormat: row.SourceFormat ?? null,
    formType: row.FormType ?? null,
    batchID: row.BatchID ?? null,
    expectedRows: row.ExpectedRows === null || row.ExpectedRows === undefined ? null : Number(row.ExpectedRows),
    processedRows: Number(row.ProcessedRows ?? 0),
    failedRows: Number(row.FailedRows ?? 0),
    status: row.Status,
    errorMessage: row.ErrorMessage ?? null,
    createdAt: toDate(row.CreatedAt) ?? new Date(0),
    updatedAt: toDate(row.UpdatedAt) ?? new Date(0)
  };
}

function mapEvent(row: BackgroundJobEventRow): BackgroundJobEventRecord {
  return {
    eventID: Number(row.EventID),
    jobID: Number(row.JobID),
    eventType: row.EventType,
    message: row.Message ?? null,
    details: parseJsonObject(row.Details),
    createdAt: toDate(row.CreatedAt) ?? new Date(0)
  };
}

/** Accepts a pool, a pooled connection, or a site transaction's tx.query: the event is written in whichever transaction the caller is in. */
interface JobEventExecutor {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

async function addJobEvent(conn: JobEventExecutor, jobID: number, eventType: string, message?: string, details?: Record<string, unknown>): Promise<void> {
  await conn.query(`INSERT INTO catalog.background_job_events (JobID, EventType, Message, Details) VALUES (?, ?, ?, ?)`, [
    jobID,
    eventType,
    message ?? null,
    details ? JSON.stringify(details) : null
  ]);
}

export const PIPELINE_RETURNED_EVENT_TYPE: UploadJobPhase = 'collapsing';
const PIPELINE_RUNNING_EVENT_TYPES: readonly UploadJobPhase[] = ['staging', 'ingestion'];

/**
 * True when a pipeline of this job returned and no attempt has run a pipeline since: every attempt that runs one writes a
 * staging event before anything else. A newer upload deletes the job's uploadmetrics rows and never its events, so only the
 * catalog can answer this. Queried directly because getBackgroundJobWithDetails returns only the newest 100 events.
 */
export async function hasBackgroundJobLoadedItsData(catalogPool: Pool, jobID: number): Promise<boolean> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  const [rows] = await catalogPool.query<RowDataPacket[]>(
    `SELECT 1 FROM catalog.background_job_events pipelineReturned
     WHERE pipelineReturned.JobID = ? AND pipelineReturned.EventType = ?
       AND NOT EXISTS (
         SELECT 1 FROM catalog.background_job_events pipelineRunning
         WHERE pipelineRunning.JobID = pipelineReturned.JobID
           AND pipelineRunning.EventID > pipelineReturned.EventID
           AND pipelineRunning.EventType IN (${buildInPlaceholders(PIPELINE_RUNNING_EVENT_TYPES.length)})
       )
     LIMIT 1`,
    [jobID, PIPELINE_RETURNED_EVENT_TYPE, ...PIPELINE_RUNNING_EVENT_TYPES]
  );
  return rows.length > 0;
}

export async function recordSetupDiagnostic(
  catalogPool: Pool,
  jobID: number,
  details: {
    attemptID: string;
    fileID: string;
    batchID: string;
    schema: string;
    plotID: number;
    censusID: number;
    step: string;
    durationMs?: number;
    outcome?: string;
    rowCount?: number;
    assignedRows?: number;
    completedBatches?: number;
    terminal?: boolean;
    code?: string;
    summary?: string;
    detail?: string;
  }
): Promise<void> {
  const safe = {
    attemptID: details.attemptID.slice(0, 100),
    fileID: details.fileID.slice(0, 255),
    batchID: details.batchID.slice(0, 255),
    schema: details.schema.slice(0, 64),
    plotID: details.plotID,
    censusID: details.censusID,
    step: details.step.slice(0, 64),
    ...(Number.isFinite(details.durationMs) ? { durationMs: Math.max(0, Math.min(details.durationMs!, 86_400_000)) } : {}),
    ...(typeof details.outcome === 'string' ? { outcome: details.outcome.slice(0, 40) } : {}),
    ...boundedCount('rowCount', details.rowCount),
    ...boundedCount('assignedRows', details.assignedRows),
    ...boundedCount('completedBatches', details.completedBatches),
    ...(details.terminal ? { terminal: true } : {}),
    ...(details.code && /^[A-Z0-9_]{1,80}$/.test(details.code) ? { code: details.code } : {}),
    ...(details.summary ? { summary: details.summary.slice(0, 500) } : {}),
    ...(details.detail ? { detail: details.detail.slice(0, 500) } : {})
  };
  await addJobEvent(catalogPool, jobID, 'setup_diagnostic', safe.summary ?? `Setup ${safe.step}`, safe);
}

function boundedCount(key: 'rowCount' | 'assignedRows' | 'completedBatches', value?: number): Record<string, number> {
  return Number.isSafeInteger(value) && value! >= 0 && value! <= 1_000_000_000 ? { [key]: value! } : {};
}

/**
 * Confirms that a worker still holds the lease on a job. Returns true when the
 * lease is intact, false when it is not.
 *
 * This pool runs with mysql2's default CLIENT_FOUND_ROWS flag, so UPDATE
 * affectedRows counts matched rows, not changed rows. affectedRows=0 on a
 * fenced UPDATE therefore means the WHERE predicate (JobID + WorkerID + Status
 * IN fenced list) did not match — i.e., the lease was lost. This confirm
 * SELECT exists for two reasons:
 *   (a) Defense-in-depth in case pool flags change and affectedRows reverts to
 *       "changed rows" semantics (a no-op write would then return 0 even with
 *       the lease intact).
 *   (b) Disambiguation for caller bugs in updateBackgroundJobFileStatus, where
 *       a lease-intact + affectedRows=0 result can also indicate a missing or
 *       mis-routed file record.
 */
async function isLeaseIntact(conn: Pool | PoolConnection, jobID: number, workerID: string): Promise<boolean> {
  const [rows] = await conn.query<RowDataPacket[]>(
    `SELECT 1 FROM catalog.background_jobs WHERE JobID = ? AND WorkerID = ? AND Status IN (${FENCED_WRITE_STATUSES.map(() => '?').join(', ')}) LIMIT 1`,
    [jobID, workerID, ...FENCED_WRITE_STATUSES]
  );
  return rows.length > 0;
}

/** Run one small catalog transition without returning an uncertain connection to the pool. */
async function withCatalogTransition<T>(pool: Pool, operation: (conn: PoolConnection) => Promise<T>): Promise<T> {
  const conn = await pool.getConnection();
  let begun = false;
  let commitStarted = false;
  let reusable = true;
  let result!: T;
  let primaryError: unknown;
  try {
    await conn.beginTransaction();
    begun = true;
    result = await operation(conn);
    commitStarted = true;
    await conn.commit();
  } catch (error) {
    primaryError = error;
    if (begun && !commitStarted) {
      try {
        await conn.rollback();
      } catch {
        reusable = false;
      }
    } else {
      // A lost COMMIT acknowledgement has an unknown server outcome.
      reusable = false;
    }
  } finally {
    if (reusable) {
      try {
        conn.release();
      } catch {
        reusable = false;
      }
    }
    if (!reusable) {
      try {
        conn.destroy();
      } catch {
        /* cleanup must not replace the transition outcome */
      }
    }
  }
  if (primaryError !== undefined) throw primaryError;
  return result;
}

export async function createUploadBackgroundJob(catalogPool: Pool, input: CreateUploadJobInput, createdBy: string): Promise<BackgroundJobRecord> {
  await ensureBackgroundJobCatalogTables(catalogPool);

  const conn = await catalogPool.getConnection();
  let schemaLockHeld = false;
  try {
    schemaLockHeld = await tryAcquireSchemaOperationLock(conn, input.schema);
    if (!schemaLockHeld) {
      throw new BackgroundJobScopeUnavailableError(input.schema, 'operation_in_progress');
    }

    await conn.beginTransaction();

    // Authorization happens before this repository call and can race with an
    // admin teardown. Recheck after acquiring the same lock as teardown: if
    // teardown won, its catalog-site delete is now visible and no runnable job
    // may be inserted for the dropped schema.
    const [siteRows] = await conn.query<RowDataPacket[]>(`SELECT SiteID FROM catalog.sites WHERE SchemaName = ? LIMIT 1`, [input.schema]);
    if (siteRows.length === 0) {
      throw new BackgroundJobScopeUnavailableError(input.schema, 'site_not_registered');
    }

    const totalRows = input.files.reduce((sum, file) => sum + Number(file.expectedRows ?? 0), 0);
    let jobID: number;
    try {
      const [insertResult] = await conn.query<ResultSetHeader>(
        `INSERT INTO catalog.background_jobs
         (JobType, Status, Phase, SchemaName, PlotID, CensusID, UploadMode, SourceFormat, FormType,
          CreatedBy, IdempotencyKey, TotalFiles, TotalRows, Payload)
         VALUES ('upload_validation', 'queued', 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.schema,
          input.plotID,
          input.censusID,
          input.uploadMode ?? null,
          input.sourceFormat ?? null,
          input.formType ?? null,
          createdBy,
          input.idempotencyKey ?? null,
          input.files.length,
          totalRows,
          input.payload ? JSON.stringify(input.payload) : null
        ]
      );
      jobID = Number(insertResult.insertId);
    } catch (err) {
      if (isDuplicateEntryError(err) && input.idempotencyKey) {
        await conn.rollback();
        const [existingRows] = await conn.query<BackgroundJobRow[]>(
          `SELECT ${BACKGROUND_JOB_SELECT_COLUMNS} FROM catalog.background_jobs WHERE CreatedBy = ? AND IdempotencyKey = ? LIMIT 1`,
          [createdBy, input.idempotencyKey]
        );
        if (existingRows.length > 0) {
          const existing = existingRows[0];
          const [existingFiles] = await conn.query<BackgroundJobFileRow[]>(`SELECT * FROM catalog.background_job_files WHERE JobID = ? ORDER BY JobFileID`, [
            existing.JobID
          ]);
          if (!idempotentRequestMatches(existing, existingFiles, input)) {
            throw new IdempotencyKeyConflictError(input.idempotencyKey);
          }
          return mapJob(existing);
        }
      }
      throw err;
    }

    for (const file of input.files) {
      await conn.query(
        `INSERT INTO catalog.background_job_files
         (JobID, FileName, BlobContainer, BlobName, ContentType, ByteSize, ChecksumSHA256,
          SourceFormat, FormType, ExpectedRows)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          jobID,
          file.fileName,
          file.blobContainer,
          file.blobName,
          file.contentType ?? null,
          file.byteSize ?? null,
          file.checksumSha256 ?? null,
          file.sourceFormat ?? input.sourceFormat ?? null,
          file.formType ?? input.formType ?? null,
          file.expectedRows ?? null
        ]
      );
    }

    await addJobEvent(conn, jobID, 'queued', 'Upload job created and queued', {
      fileCount: input.files.length,
      totalRows
    });
    await conn.commit();

    const job = await getBackgroundJob(catalogPool, jobID);
    if (!job) throw new Error(`Background job ${jobID} was created but could not be loaded`);
    return job;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    if (schemaLockHeld) await releaseSchemaOperationLock(conn, input.schema);
    conn.release();
  }
}

export async function getBackgroundJob(catalogPool: Pool, jobID: number): Promise<BackgroundJobRecord | null> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  const [rows] = await catalogPool.query<BackgroundJobRow[]>(`SELECT ${BACKGROUND_JOB_SELECT_COLUMNS} FROM catalog.background_jobs WHERE JobID = ?`, [jobID]);
  return rows.length > 0 ? mapJob(rows[0]) : null;
}

export async function getBackgroundJobWithDetails(catalogPool: Pool, jobID: number): Promise<BackgroundJobWithDetails | null> {
  const job = await getBackgroundJob(catalogPool, jobID);
  if (!job) return null;

  const [fileRows] = await catalogPool.query<BackgroundJobFileRow[]>(`SELECT * FROM catalog.background_job_files WHERE JobID = ? ORDER BY JobFileID`, [jobID]);
  const [eventRows] = await catalogPool.query<BackgroundJobEventRow[]>(
    `SELECT * FROM catalog.background_job_events WHERE JobID = ? ORDER BY EventID DESC LIMIT 100`,
    [jobID]
  );

  return {
    ...job,
    files: fileRows.map(mapFile),
    events: eventRows.map(mapEvent)
  };
}

const FAILURE_STEPS = new Set(['discovery', 'lock_wait', 'recovery', 'cleanup', 'splitting', 'commit']);
const FAILURE_CONTEXT_EVENT_WINDOW = 100;
const FAILURE_TRANSITIONS = new Set(['failed', 'waiting_retry', 'cancelled']);

/** Resolve status text only from the event for the current authoritative transition and its attempt. */
export function selectFailureContext(job: BackgroundJobRecord, events: BackgroundJobEventRecord[]): UploadJobFailureContext | null {
  if (!FAILURE_TRANSITIONS.has(job.status)) return null;
  const transitionKinds = new Set(['failed', 'waiting_retry', 'cancelled', 'completed', 'claimed', 'reclaimed']);
  const latestTransition = events.find(event => transitionKinds.has(event.eventType));
  const transitionMatches =
    latestTransition?.eventType === job.status || (latestTransition?.eventType === 'reclaimed' && latestTransition.details?.finalStatus === job.status);
  const transition = transitionMatches ? latestTransition : undefined;
  if (!transition) return job.lastError ? { summary: job.lastError.slice(0, 500) } : null;
  const transitionDetails = transition.details ?? {};
  const transitionAttempt = typeof transitionDetails.attemptID === 'string' ? transitionDetails.attemptID : undefined;
  const transitionFile = typeof transitionDetails.fileID === 'string' ? transitionDetails.fileID : undefined;
  const transitionBatch = typeof transitionDetails.batchID === 'string' ? transitionDetails.batchID : undefined;
  const embedded = transitionDetails.failureContext;
  if (embedded && typeof embedded === 'object' && !Array.isArray(embedded)) {
    const value = embedded as Record<string, unknown>;
    if (
      (typeof value.attemptID === 'string' && value.attemptID !== transitionAttempt) ||
      !transitionFile ||
      !transitionBatch ||
      value.fileID !== transitionFile ||
      value.batchID !== transitionBatch
    ) {
      return job.lastError ? { summary: job.lastError.slice(0, 500) } : null;
    }
    const hasSafeSummary = typeof value.summary === 'string' && value.summary.length > 0;
    const step = hasSafeSummary && typeof value.step === 'string' && FAILURE_STEPS.has(value.step) ? value.step : undefined;
    return {
      ...(typeof value.code === 'string' && /^[A-Z0-9_]{1,80}$/.test(value.code) ? { code: value.code } : {}),
      summary: typeof value.summary === 'string' ? value.summary.slice(0, 500) : (job.lastError ?? 'Upload processing failed').slice(0, 500),
      ...(step ? { step } : {}),
      ...(typeof value.detail === 'string' ? { detail: value.detail.slice(0, 500) } : {}),
      ...(transitionAttempt ? { attemptID: transitionAttempt } : {}),
      ...(typeof value.fileID === 'string' ? { fileID: value.fileID.slice(0, 255) } : {}),
      ...(typeof value.batchID === 'string' ? { batchID: value.batchID.slice(0, 255) } : {})
    };
  }
  if (transitionAttempt && transitionFile && transitionBatch) {
    const diagnostics = events.filter(
      event =>
        event.eventType === 'setup_diagnostic' &&
        event.details?.attemptID === transitionAttempt &&
        event.details?.fileID === transitionFile &&
        event.details?.batchID === transitionBatch
    );
    const terminal = diagnostics.find(event => event.details?.terminal === true);
    if (terminal && terminal.details && terminal.details.outcome === 'failed') {
      const d = terminal.details;
      const hasSafeSummary = typeof d.summary === 'string' && d.summary.length > 0;
      const step = hasSafeSummary && typeof d.step === 'string' && FAILURE_STEPS.has(d.step) ? d.step : undefined;
      return {
        ...(typeof d.code === 'string' ? { code: d.code.slice(0, 80) } : {}),
        summary: typeof d.summary === 'string' ? d.summary.slice(0, 500) : (job.lastError ?? 'Upload processing failed').slice(0, 500),
        ...(step ? { step } : {}),
        ...(typeof d.detail === 'string' ? { detail: d.detail.slice(0, 500) } : {}),
        attemptID: transitionAttempt,
        ...(typeof d.fileID === 'string' ? { fileID: d.fileID.slice(0, 255) } : {}),
        ...(typeof d.batchID === 'string' ? { batchID: d.batchID.slice(0, 255) } : {})
      };
    }
  }
  return job.lastError ? { summary: job.lastError.slice(0, 500) } : null;
}

/** Bounded event lookup for the jobs that can carry failure context; other jobs cost no query. */
export async function attachFailureContexts(catalogPool: Pool, jobs: BackgroundJobRecord[]): Promise<BackgroundJobRecord[]> {
  const failingJobIDs = jobs.filter(job => FAILURE_TRANSITIONS.has(job.status)).map(job => job.jobID);
  if (failingJobIDs.length === 0) return jobs;
  const [rows] = await catalogPool.query<BackgroundJobEventRow[]>(
    `SELECT EventID, JobID, EventType, Message, Details, CreatedAt FROM (
       SELECT EventID, JobID, EventType, Message, Details, CreatedAt,
         ROW_NUMBER() OVER (PARTITION BY JobID ORDER BY EventID DESC) AS rowRank
       FROM catalog.background_job_events WHERE JobID IN (${buildInPlaceholders(failingJobIDs.length)})
     ) ranked WHERE rowRank <= ${FAILURE_CONTEXT_EVENT_WINDOW} ORDER BY JobID, EventID DESC`,
    failingJobIDs
  );
  const grouped = new Map<number, BackgroundJobEventRecord[]>();
  for (const row of rows) {
    const event = mapEvent(row);
    grouped.set(event.jobID, [...(grouped.get(event.jobID) ?? []), event]);
  }
  return jobs.map(job => (FAILURE_TRANSITIONS.has(job.status) ? { ...job, failureContext: selectFailureContext(job, grouped.get(job.jobID) ?? []) } : job));
}

export interface ListBackgroundJobsOptions {
  userID: string;
  includeAllUsers?: boolean;
  activeOnly?: boolean;
  schema?: string;
  plotID?: number;
  censusID?: number;
  limit?: number;
}

export async function listBackgroundJobs(catalogPool: Pool, options: ListBackgroundJobsOptions): Promise<BackgroundJobRecord[]> {
  await ensureBackgroundJobCatalogTables(catalogPool);

  const where: string[] = [];
  const params: unknown[] = [];

  if (!options.includeAllUsers) {
    where.push('CreatedBy = ?');
    params.push(options.userID);
  }
  if (options.activeOnly !== false) {
    where.push(`Status IN (${ACTIVE_JOB_STATUSES.map(() => '?').join(', ')})`);
    params.push(...ACTIVE_JOB_STATUSES);
  }
  if (options.schema) {
    where.push('SchemaName = ?');
    params.push(options.schema);
  }
  if (options.plotID !== undefined) {
    where.push('PlotID = ?');
    params.push(options.plotID);
  }
  if (options.censusID !== undefined) {
    where.push('CensusID = ?');
    params.push(options.censusID);
  }

  const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
  params.push(limit);

  const [rows] = await catalogPool.query<BackgroundJobRow[]>(
    `SELECT ${BACKGROUND_JOB_SELECT_COLUMNS} FROM catalog.background_jobs
     ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY UpdatedAt DESC, JobID DESC
     LIMIT ?`,
    params
  );

  return rows.map(mapJob);
}

const CANCELLABLE_UPLOAD_JOB_STATUSES = ['queued', 'running', 'waiting_retry'] as const;
/** ER_LOCK_NOWAIT: the job row or its events are locked at this moment, usually by the worker's progress write or heartbeat, for milliseconds. */
const ER_LOCK_NOWAIT = 3572;
const ER_LOCK_WAIT_TIMEOUT = 1205;
const ER_LOCK_DEADLOCK = 1213;
/** ER_LOCK_NOWAIT, ER_LOCK_WAIT_TIMEOUT, ER_LOCK_DEADLOCK: the cancel transaction changed nothing. Only the first is tried again. */
const CANCEL_LOCK_BUSY_ERRNOS: readonly number[] = [ER_LOCK_NOWAIT, ER_LOCK_WAIT_TIMEOUT, ER_LOCK_DEADLOCK];
/** The approximate time Cancel keeps starting over on ER_LOCK_NOWAIT before it answers busy, and the pause between starts (no lock, no connection held). */
const CANCEL_LOCK_RETRY_BUDGET_MS = 1_000;
const CANCEL_LOCK_RETRY_PAUSE_MS = 25;

/** One locked decision. Both reads use NOWAIT: Cancel never waits for the row or the evidence while it holds the job row. */
async function decideUploadJobCancel(conn: PoolConnection, jobID: number, userID: string): Promise<CancelUploadJobOutcome> {
  const [jobs] = await conn.query<RowDataPacket[]>(`SELECT Status FROM catalog.background_jobs WHERE JobID = ? FOR UPDATE NOWAIT`, [jobID]);
  if (jobs.length === 0) return 'not_cancellable';
  const status = String(jobs[0].Status);
  if (status === 'cancel_requested') return 'cancel_requested';
  if (!(CANCELLABLE_UPLOAD_JOB_STATUSES as readonly string[]).includes(status)) return 'not_cancellable';
  const [evidence] = await conn.query<RowDataPacket[]>(
    `SELECT 1 FROM catalog.background_job_events WHERE JobID = ? AND EventType = ? LIMIT 1 FOR SHARE NOWAIT`,
    [jobID, CENSUS_REPLACEMENT_STARTED_JOB_EVENT]
  );
  if (evidence.length > 0) throw new UploadJobCancelRefusedError(jobID);
  if (status === 'running') {
    await conn.query(`UPDATE catalog.background_jobs SET Status = 'cancel_requested' WHERE JobID = ?`, [jobID]);
    await addJobEvent(conn, jobID, 'cancel_requested', 'Upload job cancellation requested', { requestedBy: userID });
    return 'cancel_requested';
  }
  await conn.query(`UPDATE catalog.background_jobs SET Status = 'cancelled', Phase = 'cancelled', FinishedAt = NOW(), LastError = NULL WHERE JobID = ?`, [
    jobID
  ]);
  await addJobEvent(conn, jobID, 'cancelled', 'Upload job cancelled', { cancelledBy: userID });
  return 'cancelled';
}

/**
 * Cancel decides in one transaction, so a busy lock rolls it back whole. On ER_LOCK_NOWAIT the whole transaction runs again after a pause,
 * and each run reads the status and the evidence afresh. The retry budget is approximate: no new try starts once CANCEL_LOCK_RETRY_BUDGET_MS
 * (a monotonic clock) is used up, checked again after the pause and, for a retry, once its connection is held and before it reads or writes
 * anything; a try already running, or a slow checkout, can still end after the budget. The first try is never refused for time.
 */
export async function cancelUploadBackgroundJob(catalogPool: Pool, jobID: number, userID: string): Promise<CancelUploadJobOutcome> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  const startedAt = performance.now();
  const budgetLeftMs = () => CANCEL_LOCK_RETRY_BUDGET_MS - (performance.now() - startedAt);
  let lockError: unknown;
  for (;;) {
    try {
      return await withCatalogTransition(catalogPool, conn => {
        if (lockError !== undefined && budgetLeftMs() <= 0) throw new UploadJobBusyError(jobID, { cause: lockError });
        return decideUploadJobCancel(conn, jobID, userID);
      });
    } catch (error: unknown) {
      const errno = (error as { errno?: unknown } | null)?.errno;
      if (errno === ER_LOCK_NOWAIT && budgetLeftMs() > CANCEL_LOCK_RETRY_PAUSE_MS) {
        lockError = error;
        await new Promise(resolve => setTimeout(resolve, CANCEL_LOCK_RETRY_PAUSE_MS));
        if (budgetLeftMs() > 0) continue;
      }
      if (typeof errno === 'number' && CANCEL_LOCK_BUSY_ERRNOS.includes(errno)) throw new UploadJobBusyError(jobID, { cause: error });
      throw error;
    }
  }
}

/**
 * Runs in every census-replacement transaction until this attempt is marked, after the transaction has locked its upload session
 * row. The lock order of a unit is: upload session row, job row, census rows. The UPDATE renews the lease and takes the job row's
 * X lock, so the stale-lease clock restarts when the window starts; the locked read then decides.
 * A Cancel accepted before this transaction commits stops this job's replacement from starting; nothing wider is promised.
 */
export async function lockJobForCensusReplacement(tx: Pick<TxExecutor, 'query'>, jobID: number, workerID: string): Promise<void> {
  await tx.query(
    `UPDATE catalog.background_jobs SET WorkerHeartbeatAt = NOW()
     WHERE JobID = ? AND WorkerID = ? AND Status IN (${FENCED_WRITE_STATUSES.map(() => '?').join(', ')})`,
    [jobID, workerID, ...FENCED_WRITE_STATUSES]
  );
  const rows = (await tx.query(`SELECT Status, WorkerID FROM catalog.background_jobs WHERE JobID = ? FOR UPDATE`, [jobID])) as RowDataPacket[];
  const status = rows[0]?.Status;
  if (rows.length === 0 || rows[0].WorkerID !== workerID || !(FENCED_WRITE_STATUSES as readonly string[]).includes(String(status))) {
    throw new WorkerLeaseLostError(jobID, workerID);
  }
  if (status === 'cancel_requested') throw new CancelRequestedBeforeReplacementError(jobID);
}

export async function recordCensusReplacementStarted(
  tx: Pick<TxExecutor, 'query'>,
  jobID: number,
  details: { attemptID: string; uploadSessionID: string }
): Promise<void> {
  await addJobEvent(tx, jobID, CENSUS_REPLACEMENT_STARTED_JOB_EVENT, 'The census replacement started; the job can no longer be cancelled', details);
}

export async function setBackgroundJobStatus(
  catalogPool: Pool,
  jobID: number,
  workerID: string,
  update: {
    status: BackgroundJobStatus;
    phase: UploadJobPhase;
    percentComplete?: number;
    processedRows?: number;
    failedRows?: number;
    lastError?: string | null;
    eventType?: string;
    eventMessage?: string;
    eventDetails?: Record<string, unknown>;
    attemptID?: string;
  }
): Promise<void> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  const terminalStatuses: BackgroundJobStatus[] = ['completed', 'failed', 'cancelled'];
  const terminal = terminalStatuses.includes(update.status);
  // Status is "sticky" for cancel_requested: a progress write (status='running')
  // from the owning worker must NOT flip a cancel_requested job back to running,
  // or a user's cancellation racing a progress update would be silently lost.
  // The worker only observes cancellation at stage boundaries, so progress
  // writes can land while the cancel flag is set. Terminal/explicit statuses
  // (cancelled/failed/completed/waiting_retry) still overwrite normally.
  let affectedRows = 0;
  await withCatalogTransition(catalogPool, async conn => {
    const [result] = await conn.query<ResultSetHeader>(
      `UPDATE catalog.background_jobs
     SET Status = IF(Status = 'cancel_requested' AND ? = 'running', 'cancel_requested', ?),
         Phase = ?, PercentComplete = COALESCE(?, PercentComplete),
         ProcessedRows = COALESCE(?, ProcessedRows), FailedRows = COALESCE(?, FailedRows),
         LastError = ?, StartedAt = IF(StartedAt IS NULL AND ? = 'running', NOW(), StartedAt),
         FinishedAt = IF(?, NOW(), FinishedAt)
     WHERE JobID = ? AND WorkerID = ? AND Status IN (${FENCED_WRITE_STATUSES.map(() => '?').join(', ')})`,
      [
        update.status,
        update.status,
        update.phase,
        update.percentComplete ?? null,
        update.processedRows ?? null,
        update.failedRows ?? null,
        update.lastError ?? null,
        update.status,
        terminal,
        jobID,
        workerID,
        ...FENCED_WRITE_STATUSES
      ]
    );
    affectedRows = result.affectedRows;
    if (affectedRows > 0 && update.eventType) {
      await addJobEvent(conn, jobID, update.eventType, update.eventMessage, {
        ...(update.eventDetails ?? {}),
        attemptID: update.attemptID ?? workerID
      });
    }
  });
  if (affectedRows === 0) {
    // Under this pool's CLIENT_FOUND_ROWS flag affectedRows counts matched rows,
    // so 0 strictly means the lease predicate (JobID + WorkerID + Status IN
    // fenced list) did not match. The isLeaseIntact confirm below exists as
    // defense-in-depth if pool flags ever change (fix a) and to aid caller-bug
    // disambiguation in updateBackgroundJobFileStatus (fix b).
    const leaseIntact = await isLeaseIntact(catalogPool, jobID, workerID);
    if (!leaseIntact) throw new WorkerLeaseLostError(jobID, workerID);
    // Lease is intact — under current pool flags this path is only reachable if
    // flags change and affectedRows reverts to "changed rows" semantics.
    // Accept silently; skip event to avoid duplicate progress entries on retry.
    return;
  }
}

/**
 * Atomically claims a queued or waiting_retry job for the given worker. Returns
 * the job with its files on success, or null if the job is not claimable (wrong
 * status, NextAttemptAt in the future, or does not exist).
 *
 * INVARIANT: workerID MUST be unique per claim attempt, e.g.
 *   `${process.pid}:${randomUUID()}`
 * The confirm-then-throw fencing pattern in setBackgroundJobStatus and
 * updateBackgroundJobFileStatus is race-free only when this invariant holds. If
 * the same workerID is reused across claim attempts, a re-claim that races
 * between the fenced UPDATE and its subsequent isLeaseIntact confirm SELECT
 * would appear as a lease-intact no-op, silently swallowing a lost write.
 */
export async function claimBackgroundJobForWorker(catalogPool: Pool, jobID: number, workerID: string): Promise<BackgroundJobWithDetails | null> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  let claimed = false;
  await withCatalogTransition(catalogPool, async conn => {
    const [result] = await conn.query<ResultSetHeader>(
      `UPDATE catalog.background_jobs
     SET Status = 'running',
         Phase = 'staging',
         WorkerID = ?,
         WorkerHeartbeatAt = NOW(),
         StartedAt = COALESCE(StartedAt, NOW()),
         LastError = NULL
     WHERE JobID = ?
       AND Status IN ('queued', 'waiting_retry')
       AND (NextAttemptAt IS NULL OR NextAttemptAt <= NOW())`,
      [workerID, jobID]
    );

    claimed = result.affectedRows > 0;
    if (claimed) {
      await addJobEvent(conn, jobID, 'claimed', 'Upload job claimed by worker', { workerID, attemptID: workerID });
    }
  });
  if (!claimed) return null;
  return getBackgroundJobWithDetails(catalogPool, jobID);
}

export async function heartbeatBackgroundJob(catalogPool: Pool, jobID: number, workerID: string): Promise<boolean> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  const [result] = await catalogPool.query<ResultSetHeader>(
    `UPDATE catalog.background_jobs
     SET WorkerHeartbeatAt = NOW()
     WHERE JobID = ? AND WorkerID = ? AND Status IN (${FENCED_WRITE_STATUSES.map(() => '?').join(', ')})`,
    [jobID, workerID, ...FENCED_WRITE_STATUSES]
  );
  return result.affectedRows > 0;
}

export interface WaitingRetryOptions {
  /**
   * When false the transition does not consume retry budget. Used for external
   * contention (an interactive upload session or validation run owns the
   * plot/census scope) where the job itself did nothing wrong. Defaults to true.
   */
  incrementRetry?: boolean;
  attemptID?: string;
  failureContext?: UploadJobFailureContext;
}

/**
 * Fenced worker transition to waiting_retry — or directly to failed when the
 * retry budget is exhausted. The RetryCount arithmetic and the
 * failed-vs-waiting_retry decision both live IN the UPDATE statement so the
 * read-decide-write race of the old unfenced markBackgroundJobWaitingRetry
 * cannot occur.
 *
 * CANCEL BACKSTOP: if the user requested cancellation while the failing
 * attempt was unwinding (Status='cancel_requested'), parking the job to
 * waiting_retry would silently erase the cancel. The worker re-checks status
 * before calling this, but the check races a concurrent cancel — so the SQL
 * itself finalizes the job as terminal 'cancelled' in that case.
 *
 * MySQL evaluates SET assignments left-to-right and later assignments observe
 * earlier ones. Two columns are therefore assigned at the END, after every
 * expression that needs their PRE-update values:
 *   - Status is second-to-last (Phase/NextAttemptAt/FinishedAt all branch on
 *     the pre-update Status for the cancel backstop), and
 *   - RetryCount is last (every earlier expression recomputes the prospective
 *     value RetryCount + IF(increment,1,0) against the pre-update column).
 *
 * Throws WorkerLeaseLostError when the caller no longer owns the lease
 * (confirm-then-throw, same pattern as setBackgroundJobStatus).
 */
export async function markBackgroundJobWaitingRetryAsWorker(
  catalogPool: Pool,
  jobID: number,
  workerID: string,
  error: Error,
  retryDelaySeconds: number,
  opts: WaitingRetryOptions = {}
): Promise<BackgroundJobRecord | null> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  const incrementRetry = opts.incrementRetry !== false;
  const nextAttemptAt = new Date(Date.now() + Math.max(retryDelaySeconds, 1) * 1000);
  let affectedRows = 0;
  let transitionedJob: BackgroundJobRecord | null = null;
  await withCatalogTransition(catalogPool, async conn => {
    const [result] = await conn.query<ResultSetHeader>(
      `UPDATE catalog.background_jobs
     SET Phase = IF(Status = 'cancel_requested', 'cancelled', IF(RetryCount + IF(?, 1, 0) >= MaxRetries, 'failed', 'staging')),
         LastError = ?,
         NextAttemptAt = IF(Status = 'cancel_requested' OR RetryCount + IF(?, 1, 0) >= MaxRetries, NULL, ?),
         FinishedAt = IF(Status = 'cancel_requested' OR RetryCount + IF(?, 1, 0) >= MaxRetries, NOW(), FinishedAt),
         WorkerID = NULL,
         WorkerHeartbeatAt = NULL,
         Status = IF(Status = 'cancel_requested', 'cancelled', IF(RetryCount + IF(?, 1, 0) >= MaxRetries, 'failed', 'waiting_retry')),
         RetryCount = RetryCount + IF(?, 1, 0)
     WHERE JobID = ? AND WorkerID = ? AND Status IN (${FENCED_WRITE_STATUSES.map(() => '?').join(', ')})`,
      [incrementRetry, error.message, incrementRetry, nextAttemptAt, incrementRetry, incrementRetry, incrementRetry, jobID, workerID, ...FENCED_WRITE_STATUSES]
    );

    affectedRows = result.affectedRows;
    if (affectedRows > 0) {
      const [rows] = await conn.query<BackgroundJobRow[]>(`SELECT ${BACKGROUND_JOB_SELECT_COLUMNS} FROM catalog.background_jobs WHERE JobID = ?`, [jobID]);
      transitionedJob = rows.length ? mapJob(rows[0]) : null;
      const eventType = transitionedJob?.status === 'failed' ? 'failed' : transitionedJob?.status === 'cancelled' ? 'cancelled' : 'waiting_retry';
      await addJobEvent(conn, jobID, eventType, error.message, {
        attemptID: opts.attemptID ?? workerID,
        ...(opts.failureContext ? { failureContext: opts.failureContext, fileID: opts.failureContext.fileID, batchID: opts.failureContext.batchID } : {}),
        retryCount: transitionedJob?.retryCount ?? null,
        incrementRetry,
        nextAttemptAt: transitionedJob?.status === 'waiting_retry' ? nextAttemptAt.toISOString() : null
      });
    }
  });

  if (affectedRows === 0) {
    // See setBackgroundJobStatus for the CLIENT_FOUND_ROWS rationale: 0 matched
    // rows means the lease predicate did not match. Confirm before throwing.
    const leaseIntact = await isLeaseIntact(catalogPool, jobID, workerID);
    if (!leaseIntact) throw new WorkerLeaseLostError(jobID, workerID);
    return getBackgroundJob(catalogPool, jobID);
  }

  return transitionedJob;
}

export async function markBackgroundJobCompleted(
  catalogPool: Pool,
  jobID: number,
  workerID: string,
  outcome: { failedRows?: number; unresolvedRows?: number; attemptID?: string } = {}
): Promise<void> {
  const unresolvedRows = outcome.unresolvedRows ?? 0;
  await setBackgroundJobStatus(catalogPool, jobID, workerID, {
    status: 'completed',
    phase: 'completed',
    percentComplete: UPLOAD_JOB_PHASE_PROGRESS.completed,
    ...(outcome.failedRows !== undefined ? { failedRows: outcome.failedRows } : {}),
    lastError: null,
    eventType: 'completed',
    attemptID: outcome.attemptID,
    eventMessage:
      unresolvedRows > 0 ? `Upload job completed with ${unresolvedRows} row(s) preserved as unresolved failures for review` : 'Upload job completed',
    eventDetails: outcome.attemptID ? { attemptID: outcome.attemptID } : undefined
  });
}

export async function markBackgroundJobFailed(
  catalogPool: Pool,
  jobID: number,
  workerID: string,
  error: Error,
  attemptID?: string,
  failureContext?: UploadJobFailureContext
): Promise<void> {
  await setBackgroundJobStatus(catalogPool, jobID, workerID, {
    status: 'failed',
    phase: 'failed',
    lastError: error.message,
    eventType: 'failed',
    eventMessage: error.message,
    attemptID,
    eventDetails: {
      ...(attemptID ? { attemptID } : {}),
      ...(failureContext ? { failureContext, fileID: failureContext.fileID, batchID: failureContext.batchID } : {})
    }
  });
}

/**
 * Unfenced transition used by the sweeper to recover jobs whose worker died.
 * Unlike the fenced writes, this does NOT require the caller to own the lease.
 * It guards its WHERE with Status = 'running' to prevent stomping terminal
 * states (completed/failed/cancelled/waiting_retry are all left untouched).
 * With staleSeconds it also re-reads the heartbeat under the row lock, so a
 * lease renewed since the stale scan stays with its worker.
 *
 * Returns true when the job was moved, false when the guard prevented the
 * update (job is not in 'running' state or does not exist).
 */
export async function finalizeJobAsSystem(
  catalogPool: Pool,
  jobID: number,
  status: 'failed' | 'waiting_retry',
  reason: string,
  nextAttemptAt?: Date,
  staleSeconds?: number
): Promise<boolean> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  let transitioned = false;
  await withCatalogTransition(catalogPool, async conn => {
    const [claimRows] = await conn.query<RowDataPacket[]>(
      `SELECT WorkerID FROM catalog.background_jobs
     WHERE JobID = ? AND Status = 'running'
       AND (? IS NULL OR WorkerHeartbeatAt IS NULL OR WorkerHeartbeatAt < NOW() - INTERVAL ? SECOND)
     FOR UPDATE`,
      [jobID, staleSeconds ?? null, staleSeconds ?? null]
    );
    if (!claimRows.length) return false;
    const displacedWorkerID = typeof claimRows[0].WorkerID === 'string' ? claimRows[0].WorkerID : undefined;
    const phase = status === 'failed' ? 'failed' : 'staging';
    const isTerminal = status === 'failed';
    const [result] = await conn.query<ResultSetHeader>(
      `UPDATE catalog.background_jobs
     SET Status = ?,
         Phase = ?,
         LastError = ?,
         WorkerID = NULL,
         WorkerHeartbeatAt = NULL,
         NextAttemptAt = ?,
         RetryCount = RetryCount + 1,
         FinishedAt = IF(?, NOW(), FinishedAt),
         UpdatedAt = NOW()
     WHERE JobID = ? AND Status = 'running'`,
      [status, phase, reason, status === 'failed' ? null : (nextAttemptAt ?? null), isTerminal, jobID]
    );
    transitioned = result.affectedRows > 0;
    if (transitioned) {
      await addJobEvent(conn, jobID, 'reclaimed', reason, {
        finalStatus: status,
        nextAttemptAt: status === 'waiting_retry' ? (nextAttemptAt?.toISOString() ?? null) : null,
        ...(displacedWorkerID ? { displacedWorkerID, attemptID: displacedWorkerID } : {})
      });
    }
  });
  return transitioned;
}

export interface StaleRunningJob {
  jobID: number;
  retryCount: number;
  maxRetries: number;
}

/**
 * Sweeper reclaim query: 'running' jobs whose worker heartbeat is missing or
 * older than staleSeconds. Pure read — the caller decides waiting_retry vs
 * failed from retryCount/maxRetries and applies it via finalizeJobAsSystem.
 */
export async function findStaleRunningJobs(catalogPool: Pool, staleSeconds: number): Promise<StaleRunningJob[]> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  const [rows] = await catalogPool.query<StaleRunningJobRow[]>(
    `SELECT JobID, RetryCount, MaxRetries FROM catalog.background_jobs
     WHERE Status = 'running'
       AND (WorkerHeartbeatAt IS NULL OR WorkerHeartbeatAt < NOW() - INTERVAL ? SECOND)
     ORDER BY JobID`,
    [staleSeconds]
  );
  return rows.map(row => ({
    jobID: Number(row.JobID),
    retryCount: Number(row.RetryCount ?? 0),
    maxRetries: Number(row.MaxRetries ?? UPLOAD_JOB_MAX_RETRIES)
  }));
}

/**
 * Sweeper dispatch query: jobs a worker could claim right now — queued, or
 * waiting_retry whose NextAttemptAt has passed (or was never set). Ordered by
 * JobID so older jobs are dispatched first.
 */
export async function findRunnableJobIDs(catalogPool: Pool, limit: number): Promise<number[]> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  const [rows] = await catalogPool.query<JobIDRow[]>(
    `SELECT JobID FROM catalog.background_jobs
     WHERE Status = 'queued'
        OR (Status = 'waiting_retry' AND (NextAttemptAt IS NULL OR NextAttemptAt <= NOW()))
     ORDER BY JobID
     LIMIT ?`,
    [limit]
  );
  return rows.map(row => Number(row.JobID));
}

export async function updateBackgroundJobFileStatus(
  catalogPool: Pool,
  jobID: number,
  workerID: string,
  jobFileID: number,
  update: {
    status: BackgroundJobFileRecord['status'];
    processedRows?: number;
    failedRows?: number;
    errorMessage?: string | null;
  }
): Promise<void> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  const [result] = await catalogPool.query<ResultSetHeader>(
    `UPDATE catalog.background_job_files f
     JOIN catalog.background_jobs j ON j.JobID = f.JobID
     SET f.Status = ?,
         f.ProcessedRows = COALESCE(?, f.ProcessedRows),
         f.FailedRows = COALESCE(?, f.FailedRows),
         f.ErrorMessage = ?
     WHERE f.JobFileID = ? AND j.JobID = ? AND j.WorkerID = ? AND j.Status IN (${FENCED_WRITE_STATUSES.map(() => '?').join(', ')})`,
    [update.status, update.processedRows ?? null, update.failedRows ?? null, update.errorMessage ?? null, jobFileID, jobID, workerID, ...FENCED_WRITE_STATUSES]
  );
  if (result.affectedRows === 0) {
    // Under this pool's CLIENT_FOUND_ROWS flag, affectedRows=0 means the WHERE
    // predicate didn't match at all. The lease confirm below distinguishes two
    // failure modes:
    //   - Lease lost: WorkerID or Status predicate failed → throw WorkerLeaseLostError
    //   - Lease intact + file missing: caller bug (wrong jobFileID or jobID) → throw JobFileNotFoundError
    //   - Lease intact + file present: only reachable if pool flags change and
    //     affectedRows reverts to "changed rows" semantics (no-op write) → accept silently
    const leaseIntact = await isLeaseIntact(catalogPool, jobID, workerID);
    if (!leaseIntact) throw new WorkerLeaseLostError(jobID, workerID);
    const [fileRows] = await catalogPool.query<RowDataPacket[]>(`SELECT 1 FROM catalog.background_job_files WHERE JobFileID = ? AND JobID = ?`, [
      jobFileID,
      jobID
    ]);
    if (fileRows.length === 0) throw new JobFileNotFoundError(jobID, jobFileID);
    // File exists and lease is intact — genuine no-op (only reachable if pool flags change).
  }
}

/**
 * Records a file's parsed row count and recomputes the job's TotalRows from its files, inside the
 * worker lease fence. The count is set, never added, so a retry that re-parses a file overwrites it.
 * Files not parsed yet contribute their client value (NULL counts as 0). Status is never written.
 */
export async function updateBackgroundJobFileExpectedRows(
  catalogPool: Pool,
  jobID: number,
  workerID: string,
  jobFileID: number,
  expectedRows: number
): Promise<void> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  await withCatalogTransition(catalogPool, async conn => {
    // The fence every worker write uses, taken as a row lock (like finalizeJobAsSystem).
    const [leaseRows] = await conn.query<RowDataPacket[]>(
      `SELECT JobID FROM catalog.background_jobs
       WHERE JobID = ? AND WorkerID = ? AND Status IN (${FENCED_WRITE_STATUSES.map(() => '?').join(', ')})
       FOR UPDATE`,
      [jobID, workerID, ...FENCED_WRITE_STATUSES]
    );
    if (leaseRows.length === 0) throw new WorkerLeaseLostError(jobID, workerID);

    const [fileUpdate] = await conn.query<ResultSetHeader>(`UPDATE catalog.background_job_files SET ExpectedRows = ? WHERE JobFileID = ? AND JobID = ?`, [
      expectedRows,
      jobFileID,
      jobID
    ]);
    if (fileUpdate.affectedRows === 0) {
      const [fileRows] = await conn.query<RowDataPacket[]>(`SELECT 1 FROM catalog.background_job_files WHERE JobFileID = ? AND JobID = ?`, [jobFileID, jobID]);
      if (fileRows.length === 0) throw new JobFileNotFoundError(jobID, jobFileID);
    }

    // TotalRows is INT NOT NULL (catalog migration 2026-07-27-01), hence the COALESCE.
    await conn.query(
      `UPDATE catalog.background_jobs
       SET TotalRows = (SELECT COALESCE(SUM(ExpectedRows), 0) FROM catalog.background_job_files WHERE JobID = ?)
       WHERE JobID = ?`,
      [jobID, jobID]
    );
  });
}

/**
 * Assigns a BatchID to a file record. The first caller wins — subsequent calls
 * with a different value are ignored and the original BatchID is returned.
 * This durability guarantee means retrying workers always use the same batch.
 */
export async function assignFileBatchID(catalogPool: Pool, jobFileID: number, batchID: string): Promise<string> {
  await ensureBackgroundJobCatalogTables(catalogPool);
  // Only update when no BatchID has been assigned yet (first assignment wins).
  await catalogPool.query(`UPDATE catalog.background_job_files SET BatchID = ? WHERE JobFileID = ? AND BatchID IS NULL`, [batchID, jobFileID]);
  const [rows] = await catalogPool.query<FileBatchIDRow[]>(`SELECT BatchID FROM catalog.background_job_files WHERE JobFileID = ?`, [jobFileID]);
  if (rows.length === 0) throw new Error(`background_job_files row ${jobFileID} not found`);
  const assignedBatchID = rows[0].BatchID;
  if (assignedBatchID === null) throw new Error(`background_job_files row ${jobFileID} has no BatchID after assignment`);
  return assignedBatchID;
}
