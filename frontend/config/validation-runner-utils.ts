const SHARED_CROSS_CENSUS_TASK_NAME = 'ValidateQuadratMismatchAcrossCensuses+ValidateCoordinateDriftAcrossCensuses';

export const DEFAULT_VALIDATION_TASK_TIMEOUT_MS = 11 * 60 * 1000;
export const SHARED_CROSS_CENSUS_TASK_TIMEOUT_MS = 26 * 60 * 1000;
export const VALIDATION_RUN_HEARTBEAT_INTERVAL_MS = 30_000;
export const VALIDATION_RUN_HEARTBEAT_TIMEOUT_SECONDS = 150;
export const VALIDATION_RUN_CONTROL_REQUEST_TIMEOUT_MS = VALIDATION_RUN_HEARTBEAT_INTERVAL_MS;
/** validation_runs.CurrentStep is varchar(100). */
export const VALIDATION_RUN_CURRENT_STEP_MAX_LENGTH = 100;
export const VALIDATION_RUN_NOT_ACTIVE_CODE = 'VALIDATION_RUN_NOT_ACTIVE';

export const isStepCount = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0;

export interface ValidationRunScope {
  schema: string;
  plotID: number;
  censusID: number;
}

export interface RunProgressCounts {
  completedSteps: number;
  totalSteps: number;
}

export type RunCreationOutcome =
  | { kind: 'created'; runID: number }
  | { kind: 'run-conflict'; existingRunID: number; existingRunProgress?: RunProgressCounts }
  | { kind: 'scope-locked' }
  /** The server answered, and the answer is a failure: an HTTP error, or a 200 that names no run. */
  | { kind: 'failed'; reason: string }
  /** No answer: the fetch was rejected or cut off at its deadline. Whether a run was created is unknown. */
  | { kind: 'unanswered'; reason: string };

const RUN_ID_MISSING_REASON = 'Validation run API did not return a runID';
const RUN_REQUEST_FAILED_REASON = 'Validation run API request failed';

function normalizeNumericID(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }

  return null;
}

export function getValidationTaskTimeoutMs(taskName: string): number {
  return taskName === SHARED_CROSS_CENSUS_TASK_NAME ? SHARED_CROSS_CENSUS_TASK_TIMEOUT_MS : DEFAULT_VALIDATION_TASK_TIMEOUT_MS;
}

/** Reads the answer of POST /api/validations/run. A conflict that names no run is the scope lock. */
export function resolveValidationRunCreation(responseOK: boolean, payload: unknown): RunCreationOutcome {
  const data = payload && typeof payload === 'object' ? (payload as Record<string, unknown>) : {};

  if (data.conflict === true) {
    const existingRunID = normalizeNumericID(data.existingRunID);
    if (existingRunID === null) return { kind: 'scope-locked' };
    const { existingRunCompletedSteps: completedSteps, existingRunTotalSteps: totalSteps } = data;
    return isStepCount(completedSteps) && isStepCount(totalSteps)
      ? { kind: 'run-conflict', existingRunID, existingRunProgress: { completedSteps, totalSteps } }
      : { kind: 'run-conflict', existingRunID };
  }

  const runID = normalizeNumericID(data.runID);
  if (responseOK && runID !== null) return { kind: 'created', runID };

  const reason = typeof data.error === 'string' && data.error.trim() !== '' ? data.error : responseOK ? RUN_ID_MISSING_REASON : RUN_REQUEST_FAILED_REASON;
  return { kind: 'failed', reason };
}

export interface Deadline {
  signal: AbortSignal;
  clear: () => void;
}

export const ABORT_ERROR_NAME = 'AbortError';
export const TIMEOUT_ERROR_NAME = 'TimeoutError';
export const TYPE_ERROR_NAME = 'TypeError';
const MS_PER_SECOND = 1000;

/**
 * A signal that aborts with a TimeoutError after `milliseconds`. Built on setTimeout so a caller can clear it when
 * its request settles, and so fake timers can drive it.
 */
export function createDeadline(milliseconds: number): Deadline {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException(`no answer within ${milliseconds / MS_PER_SECOND} s`, TIMEOUT_ERROR_NAME)), milliseconds);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

/**
 * The name of a rejection, read without `instanceof Error`: the DOMException of an aborted or timed-out request is
 * not an Error in every realm (jsdom's is not one under Vitest), so a deadline or an abort is recognised by name alone.
 */
export function getErrorName(error: unknown): string | null {
  if (typeof error !== 'object' || error === null || !('name' in error)) return null;
  return typeof error.name === 'string' ? error.name : null;
}
