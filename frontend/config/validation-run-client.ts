import { HTTPResponses } from '@/config/macros';
import {
  ABORT_ERROR_NAME,
  createDeadline,
  getErrorName,
  isStepCount,
  resolveValidationRunCreation,
  TIMEOUT_ERROR_NAME,
  TYPE_ERROR_NAME,
  VALIDATION_RUN_CONTROL_REQUEST_TIMEOUT_MS,
  VALIDATION_RUN_NOT_ACTIVE_CODE,
  type RunCreationOutcome,
  type ValidationRunScope
} from '@/config/validation-runner-utils';

const RUN_ENDPOINT = '/api/validations/run';
const JSON_HEADERS = { 'Content-Type': 'application/json' };
export const NO_ANSWER_REASON = 'Validation run API did not answer';

/** accepted: applied. not-active: the run is cancelled, finished or expired. failed: no usable answer; may be retried. */
export type RunWriteOutcome = 'accepted' | 'not-active' | 'failed';

export interface ObservedRun {
  runID: number;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  isAlive: boolean;
  totalSteps: number;
  completedSteps: number;
  currentStep: string | null;
  errorMessages: string[];
}

export type RunObservation = { kind: 'unreadable' } | { kind: 'none' } | { kind: 'run'; run: ObservedRun };

const NO_ANSWER_ERROR_NAMES: ReadonlySet<string> = new Set([TYPE_ERROR_NAME, ABORT_ERROR_NAME, TIMEOUT_ERROR_NAME]);

/** A network failure (TypeError) or a request cut off by its deadline, recognised by name so an error from another realm counts too. Anything else is a bug and propagates. */
export function gotNoAnswer(error: unknown): boolean {
  const name = getErrorName(error);
  return name !== null && NO_ANSWER_ERROR_NAMES.has(name);
}

interface ControlReply {
  ok: boolean;
  status: number;
  /** The answer's JSON object, or null when the body is not one. */
  body: Record<string, unknown> | null;
}

async function readJsonObject(response: Response): Promise<Record<string, unknown> | null> {
  try {
    const body: unknown = await response.json();
    return body !== null && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

/**
 * Every request that is not validation work has a deadline; null means no answer arrived by it. The body is read
 * before the deadline is cleared, so headers followed by a body that never finishes are also "no answer".
 */
async function sendControlRequest(url: string, init: RequestInit): Promise<ControlReply | null> {
  const deadline = createDeadline(VALIDATION_RUN_CONTROL_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, signal: deadline.signal });
    return { ok: response.ok, status: response.status, body: await readJsonObject(response) };
  } catch (error: unknown) {
    if (gotNoAnswer(error)) return null;
    throw error;
  } finally {
    deadline.clear();
  }
}

export async function createRun(scope: ValidationRunScope, totalSteps: number): Promise<RunCreationOutcome> {
  const reply = await sendControlRequest(RUN_ENDPOINT, {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify({ ...scope, totalSteps, heartbeat: true })
  });
  if (reply === null) return { kind: 'unanswered', reason: NO_ANSWER_REASON };
  return resolveValidationRunCreation(reply.ok, reply.body);
}

export async function patchRun(schema: string, runID: number, update: Record<string, unknown>): Promise<RunWriteOutcome> {
  const reply = await sendControlRequest(RUN_ENDPOINT, { method: 'PATCH', headers: JSON_HEADERS, body: JSON.stringify({ schema, runID, ...update }) });
  if (reply === null) return 'failed';
  if (reply.ok) return reply.body?.success === true ? 'accepted' : 'failed';
  if (reply.status !== HTTPResponses.CONFLICT) return 'failed';
  return reply.body?.code === VALIDATION_RUN_NOT_ACTIVE_CODE ? 'not-active' : 'failed';
}

export function heartbeatRun(schema: string, runID: number): Promise<RunWriteOutcome> {
  return patchRun(schema, runID, { heartbeat: true });
}

const RUN_STATUSES: ReadonlySet<unknown> = new Set<ObservedRun['status']>(['running', 'completed', 'failed', 'cancelled']);

function isRunRow(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return typeof row.RunID === 'number' && RUN_STATUSES.has(row.Status) && isStepCount(row.TotalSteps) && isStepCount(row.CompletedSteps);
}

export async function observeRun(scope: ValidationRunScope): Promise<RunObservation> {
  const { schema, plotID, censusID } = scope;
  const reply = await sendControlRequest(`${RUN_ENDPOINT}?schema=${schema}&plotID=${plotID}&censusID=${censusID}`, { method: 'GET' });
  if (reply === null || !reply.ok) return { kind: 'unreadable' };
  const { body } = reply;
  if (body === null || !('run' in body)) return { kind: 'unreadable' };
  if (body.run === null) return { kind: 'none' };
  if (!isRunRow(body.run)) return { kind: 'unreadable' };
  const run = body.run;
  // A server from before the heartbeat omits IsAlive: a running row from it cannot be told from a dead one, so it decides nothing.
  if (run.Status === 'running' && typeof run.IsAlive !== 'boolean') return { kind: 'unreadable' };
  return {
    kind: 'run',
    run: {
      runID: Number(run.RunID),
      status: run.Status as ObservedRun['status'],
      isAlive: run.IsAlive === true,
      totalSteps: Number(run.TotalSteps),
      completedSteps: Number(run.CompletedSteps),
      currentStep: typeof run.CurrentStep === 'string' ? run.CurrentStep : null,
      errorMessages: Array.isArray(run.ErrorMessages) ? run.ErrorMessages.filter((message): message is string => typeof message === 'string') : []
    }
  };
}
