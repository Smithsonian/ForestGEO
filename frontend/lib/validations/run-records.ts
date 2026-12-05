/**
 * Validation run-record lifecycle (validation_runs table): the liveness rule and the fenced writes.
 * Shared by app/api/validations/run/route.ts and the in-process upload worker, so neither needs HTTP.
 */
import type ConnectionManager from '@/lib/db/connectionmanager';
import { safeFormatQuery } from '@/lib/db/sqlsecurity';
import { buildMeasurementScopeLockName, MEASUREMENT_SCOPE_LOCK_TIMEOUT_MS } from '@/config/measurementscopelock';
import { VALIDATION_RUN_HEARTBEAT_TIMEOUT_SECONDS } from '@/config/validation-runner-utils';

/** A running row whose driver sends no heartbeats (LastHeartbeatAt IS NULL) is judged from StartedAt, as before #611. */
export const LEGACY_RUN_STALE_THRESHOLD_MINUTES = 15;

/**
 * True for a row whose driver wrote within the timeout, or that sends no heartbeats and is younger than the legacy
 * threshold. Both sides are the database clock. A cancelled or finished row with a fresh heartbeat also satisfies
 * it, so every use pairs it with Status = 'running'. Bind order: timeout in seconds, legacy threshold in minutes.
 */
export const VALIDATION_RUN_ALIVE_PREDICATE_SQL = `(
  (LastHeartbeatAt IS NOT NULL AND LastHeartbeatAt >= DATE_SUB(NOW(), INTERVAL ? SECOND))
  OR (LastHeartbeatAt IS NULL AND StartedAt >= DATE_SUB(NOW(), INTERVAL ? MINUTE))
)`;

const ALIVE_PREDICATE_PARAMS = [VALIDATION_RUN_HEARTBEAT_TIMEOUT_SECONDS, LEGACY_RUN_STALE_THRESHOLD_MINUTES] as const;

/** Terminal rows retained per plot+census when pruning validation_runs. */
const TERMINAL_RUN_RETENTION_COUNT = 5;

export type ValidationRunTerminalStatus = 'completed' | 'failed' | 'cancelled';

export interface RunningValidationRun {
  runID: number;
  isAlive: boolean;
  completedSteps: number;
  totalSteps: number;
}

export interface ValidationRunCreateResult {
  runID: number | null;
  conflict: boolean;
  /** True when the measurement scope lock is held by another operation. */
  scopeLocked?: boolean;
  /** Set when a running row that is alive already exists, with how far that run has got. */
  existingRunID?: number;
  existingRunCompletedSteps?: number;
  existingRunTotalSteps?: number;
}

export interface ValidationRunUpdate {
  currentStep?: string;
  completedSteps?: number;
  failedSteps?: number;
  errorMessages?: string[];
  status?: ValidationRunTerminalStatus;
}

/** Thrown when an update is requested with no fields set — callers map this to a 400. */
export class EmptyValidationRunUpdateError extends Error {
  constructor() {
    super('No fields to update');
    this.name = 'EmptyValidationRunUpdateError';
  }
}

/**
 * The newest running row of a plot+census with its liveness computed by the database. The only reader of
 * "is a validation run active here": the creator, the edit-scope probe and Revisions apply all call it.
 * Pass the transaction ID to lock the row FOR UPDATE.
 */
export async function readNewestRunningValidationRun(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  censusID: number,
  transactionID?: string
): Promise<RunningValidationRun | null> {
  const lockClause = transactionID ? ' FOR UPDATE' : '';
  const rows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT RunID, CompletedSteps, TotalSteps, ${VALIDATION_RUN_ALIVE_PREDICATE_SQL} AS IsAlive
       FROM ??.validation_runs
       WHERE PlotID = ? AND CensusID = ? AND Status = 'running'
       ORDER BY RunID DESC
       LIMIT 1${lockClause}`
    ),
    [...ALIVE_PREDICATE_PARAMS, plotID, censusID],
    transactionID
  );
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return {
    runID: Number(rows[0].RunID),
    isAlive: Number(rows[0].IsAlive) === 1,
    completedSteps: Number(rows[0].CompletedSteps),
    totalSteps: Number(rows[0].TotalSteps)
  };
}

/**
 * Create a new validation run row.
 *
 * Holds the measurement scope lock for its whole transaction, so two concurrent starts cannot both win. A running
 * row that is alive yields a conflict; one that is dead is cancelled and taken over. `declaresHeartbeat` says the
 * driver will renew the row on a timer: only then does the row start with a heartbeat. A driver that does not
 * declare it gets NULL and the legacy StartedAt rule. Terminal rows are pruned to the most recent
 * TERMINAL_RUN_RETENTION_COUNT per plot+census.
 *
 * Owns its transaction: commits on every non-throwing path, rolls back and rethrows on error.
 */
export async function createValidationRunRecord(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  censusID: number,
  totalSteps: number,
  declaresHeartbeat: boolean
): Promise<ValidationRunCreateResult> {
  const transactionID = await connectionManager.beginTransaction();

  try {
    const scopeLockAcquired = await connectionManager.acquireApplicationLock(
      buildMeasurementScopeLockName(schema, plotID, censusID),
      transactionID,
      MEASUREMENT_SCOPE_LOCK_TIMEOUT_MS
    );
    if (!scopeLockAcquired) {
      await connectionManager.commitTransaction(transactionID);
      return { runID: null, conflict: true, scopeLocked: true };
    }

    const runningRun = await readNewestRunningValidationRun(connectionManager, schema, plotID, censusID, transactionID);

    if (runningRun?.isAlive) {
      await connectionManager.commitTransaction(transactionID);
      return {
        runID: null,
        conflict: true,
        existingRunID: runningRun.runID,
        existingRunCompletedSteps: runningRun.completedSteps,
        existingRunTotalSteps: runningRun.totalSteps
      };
    }

    if (runningRun) {
      const cancelQuery = safeFormatQuery(
        schema,
        `UPDATE ??.validation_runs
         SET Status = 'cancelled', CompletedAt = NOW()
         WHERE RunID = ?`
      );
      await connectionManager.executeQuery(cancelQuery, [runningRun.runID], transactionID);
    }

    const insertQuery = safeFormatQuery(
      schema,
      `INSERT INTO ??.validation_runs (PlotID, CensusID, TotalSteps, Status, LastHeartbeatAt)
       VALUES (?, ?, ?, 'running', IF(?, NOW(), NULL))`
    );
    const result = await connectionManager.executeQuery(insertQuery, [plotID, censusID, totalSteps, declaresHeartbeat], transactionID);

    // Prune old terminal rows for this plot+census, keeping only the most recent.
    // This prevents unbounded table growth over months of usage.
    const pruneQuery = safeFormatQuery(
      schema,
      `DELETE FROM ??.validation_runs
       WHERE PlotID = ? AND CensusID = ? AND Status IN ('completed', 'failed', 'cancelled')
         AND RunID NOT IN (
           SELECT RunID FROM (
             SELECT RunID FROM ??.validation_runs
             WHERE PlotID = ? AND CensusID = ? AND Status IN ('completed', 'failed', 'cancelled')
             ORDER BY RunID DESC
             LIMIT ${TERMINAL_RUN_RETENTION_COUNT}
           ) AS recent
         )`
    );
    await connectionManager.executeQuery(pruneQuery, [plotID, censusID, plotID, censusID], transactionID);

    await connectionManager.commitTransaction(transactionID);

    return { runID: result.insertId, conflict: false };
  } catch (error) {
    await connectionManager.rollbackTransaction(transactionID);
    throw error;
  }
}

const DRIVER_WRITE_FENCE_SQL = `RunID = ? AND Status = 'running'`;

function matchedARow(result: unknown): boolean {
  return Number((result as { affectedRows?: number })?.affectedRows ?? 0) > 0;
}

/**
 * Update a running validation run. Returns false, and changes nothing, when the row is not running or is a
 * heartbeat-managed row whose heartbeat has expired on this statement's clock: the driver lost its run. A row
 * that sends no heartbeats is fenced on its status alone. Does not renew the heartbeat. CompletedAt is stamped
 * with every terminal status.
 *
 * `affectedRows` counts matched rows under mysql2's default CLIENT_FOUND_ROWS flag, so rewriting the same values
 * still reports 1.
 *
 * @throws EmptyValidationRunUpdateError when no fields are provided.
 */
export async function updateValidationRunRecord(
  connectionManager: ConnectionManager,
  schema: string,
  runID: number,
  update: ValidationRunUpdate
): Promise<boolean> {
  const setClauses: string[] = [];
  const params: unknown[] = [];

  if (update.completedSteps !== undefined) {
    setClauses.push('CompletedSteps = ?');
    params.push(update.completedSteps);
  }
  if (update.failedSteps !== undefined) {
    setClauses.push('FailedSteps = ?');
    params.push(update.failedSteps);
  }
  if (update.currentStep !== undefined) {
    setClauses.push('CurrentStep = ?');
    params.push(update.currentStep);
  }
  if (update.status !== undefined) {
    setClauses.push('Status = ?', 'CompletedAt = NOW()');
    params.push(update.status);
  }
  if (update.errorMessages !== undefined) {
    setClauses.push('ErrorMessages = ?');
    params.push(JSON.stringify(update.errorMessages));
  }

  if (setClauses.length === 0) {
    throw new EmptyValidationRunUpdateError();
  }

  const query = safeFormatQuery(
    schema,
    `UPDATE ??.validation_runs SET ${setClauses.join(', ')}
     WHERE ${DRIVER_WRITE_FENCE_SQL}
       AND (LastHeartbeatAt IS NULL OR LastHeartbeatAt >= DATE_SUB(NOW(), INTERVAL ? SECOND))`
  );
  return matchedARow(await connectionManager.executeQuery(query, [...params, runID, VALIDATION_RUN_HEARTBEAT_TIMEOUT_SECONDS]));
}

export interface LatestValidationRun {
  RunID: number;
  PlotID: number;
  CensusID: number;
  Status: 'running' | ValidationRunTerminalStatus;
  TotalSteps: number;
  CompletedSteps: number;
  FailedSteps: number;
  CurrentStep: string | null;
  ErrorMessages: string[] | null;
  StartedAt: string;
  CompletedAt: string | null;
  /** Running and alive by VALIDATION_RUN_ALIVE_PREDICATE_SQL. Always false for a row that is not running. */
  IsAlive: boolean;
}

/** The newest run of a plot+census, whatever its status, with whether it is running and alive. */
export async function readLatestValidationRun(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  censusID: number
): Promise<LatestValidationRun | null> {
  const rows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT RunID, PlotID, CensusID, Status, TotalSteps, CompletedSteps,
              FailedSteps, CurrentStep, ErrorMessages, StartedAt, CompletedAt,
              (Status = 'running' AND ${VALIDATION_RUN_ALIVE_PREDICATE_SQL}) AS IsAlive
       FROM ??.validation_runs
       WHERE PlotID = ? AND CensusID = ?
       ORDER BY RunID DESC
       LIMIT 1`
    ),
    [...ALIVE_PREDICATE_PARAMS, plotID, censusID]
  );
  if (!Array.isArray(rows) || rows.length === 0) return null;
  return { ...rows[0], IsAlive: Number(rows[0].IsAlive) === 1 };
}

/**
 * Renew a run's heartbeat. Returns false, and changes nothing, when the row is not running, has already expired,
 * or sends no heartbeats: a legacy run is never converted into a heartbeat-managed one.
 */
export async function heartbeatValidationRunRecord(connectionManager: ConnectionManager, schema: string, runID: number): Promise<boolean> {
  const query = safeFormatQuery(
    schema,
    `UPDATE ??.validation_runs SET LastHeartbeatAt = NOW()
     WHERE ${DRIVER_WRITE_FENCE_SQL}
       AND LastHeartbeatAt IS NOT NULL
       AND LastHeartbeatAt >= DATE_SUB(NOW(), INTERVAL ? SECOND)`
  );
  return matchedARow(await connectionManager.executeQuery(query, [runID, VALIDATION_RUN_HEARTBEAT_TIMEOUT_SECONDS]));
}
