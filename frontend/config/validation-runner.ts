/**
 * Module-level singleton that owns background validation execution.
 *
 * Unlike a React hook, this lives in module scope: it survives component
 * unmounts, route transitions, and re-renders.  Upload components call
 * `ValidationRunner.start()` and forget; the runner updates Zustand and
 * the DB as it progresses.  Attempts are keyed by census: a second start for a
 * census closes the run of the earlier attempt, a start for another census
 * leaves it alone.
 *
 * The run this tab drives renews a heartbeat on the server; a run whose
 * heartbeat stops is dead, and the next tab that looks at the census takes it
 * over (#611).
 */

import { useAppStore, type BackgroundValidationView, type ValidationNotStartedReason } from '@/config/store/appstore';
import { readValidationStream } from '@/components/processors/readvalidationstream';
import { isNetworkValidationFetchFailure } from '@/components/client/validationcore';
import ailogger from '@/ailogger';
import {
  ABORT_ERROR_NAME,
  createDeadline,
  DEFAULT_VALIDATION_TASK_TIMEOUT_MS,
  getErrorName,
  getValidationTaskTimeoutMs,
  TIMEOUT_ERROR_NAME,
  VALIDATION_RUN_CONTROL_REQUEST_TIMEOUT_MS,
  VALIDATION_RUN_CURRENT_STEP_MAX_LENGTH,
  VALIDATION_RUN_HEARTBEAT_INTERVAL_MS,
  VALIDATION_RUN_HEARTBEAT_TIMEOUT_SECONDS,
  type RunProgressCounts,
  type ValidationRunScope
} from '@/config/validation-runner-utils';
import { createRun, gotNoAnswer, heartbeatRun, observeRun, patchRun, type RunObservation, type RunWriteOutcome } from '@/config/validation-run-client';
import { decideValidationAction, type ReconcileTrigger, type ValidationDecision } from '@/config/validation-run-decision';
import { toError } from '@/lib/errorhelpers';

const HEARTBEAT_TIMEOUT_MS = VALIDATION_RUN_HEARTBEAT_TIMEOUT_SECONDS * 1000;
const DBH_GROWTH_PROCEDURE = 'ValidateDBHGrowthExceedsMax';
const DBH_SHRINKAGE_PROCEDURE = 'ValidateDBHShrinkageExceedsMax';
const QUADRAT_MISMATCH_PROCEDURE = 'ValidateQuadratMismatchAcrossCensuses';
const COORDINATE_DRIFT_PROCEDURE = 'ValidateCoordinateDriftAcrossCensuses';

type ValidationMessages = Record<string, { id: number; description: string; definition: string }>;

type ValidationListOutcome = { kind: 'defined'; messages: ValidationMessages } | { kind: 'unusable'; reason: string };

interface ValidationTask {
  name: string;
  run: (signal: AbortSignal) => Promise<boolean>;
}

// ─── Module-level state ──────────────────────────────────────────────────────

export type ValidationRunParams = ValidationRunScope;

/** One start for one census. A census has at most one attempt that has not ended. */
interface ValidationAttempt {
  serial: number;
  scope: ValidationRunScope;
  /** What this attempt would show; written to the store only while its census is the one on screen. */
  view: Partial<BackgroundValidationView>;
  abortController: AbortController;
  /** Set only from a run this attempt created; never from a conflict, whose run belongs to another driver. */
  runID: number | null;
  ended: boolean;
  lost: boolean;
  /** Started only because the newest run was dead; neither an upload nor the user in this tab asked for it. */
  takesOverForWatcher: boolean;
  heartbeatTimer: ReturnType<typeof setInterval> | null;
  heartbeatInFlight: Promise<void> | null;
  /** Settles when the creation POST was answered or reached its deadline, or the attempt ended without sending one. */
  creationSettled: Promise<void>;
  settleCreation: () => void;
}

const attempts = new Map<string, ValidationAttempt>();
/** Censuses an upload in this tab asked to validate and no run of this tab has finished since. A reload forgets them. */
const pendingRequests = new Set<string>();
let attemptSerial = 0;

function scopeKey(scope: ValidationRunScope): string {
  return `${scope.schema}:${scope.plotID}:${scope.censusID}`;
}

function createAttempt(scope: ValidationRunScope, takesOverForWatcher: boolean): ValidationAttempt {
  let settleCreation: () => void = () => undefined;
  const creationSettled = new Promise<void>(resolve => {
    settleCreation = resolve;
  });
  return {
    serial: ++attemptSerial,
    scope,
    view: {},
    abortController: new AbortController(),
    runID: null,
    ended: false,
    lost: false,
    takesOverForWatcher,
    heartbeatTimer: null,
    heartbeatInFlight: null,
    creationSettled,
    settleCreation
  };
}

function getStore() {
  return useAppStore.getState();
}

const EMPTY_PROGRESS = { completed: 0, total: 0, current: null };

const IDLE_VIEW: Omit<BackgroundValidationView, 'validationScope' | 'validationAttempt'> = {
  validationRunID: null,
  validationStatus: 'idle',
  validationProgress: EMPTY_PROGRESS,
  validationErrors: [],
  validationDrivenByThisTab: false,
  validationNotStartedReason: null,
  validationHasPendingRequest: false
};

function sameScope(left: ValidationRunScope, right: ValidationRunScope): boolean {
  return scopeKey(left) === scopeKey(right);
}

function hasPendingRequest(scope: ValidationRunScope): boolean {
  return pendingRequests.has(scopeKey(scope));
}

/** A reply is applied only if the census and the attempt number captured when it was sent are still the ones on screen. */
function isViewCurrent(scope: ValidationRunScope, serial: number | null): boolean {
  const { validationScope, validationAttempt } = getStore();
  return validationScope !== null && sameScope(validationScope, scope) && validationAttempt === serial;
}

/** Remembers what the attempt would show, and shows it when its census is the one on screen. */
function publish(attempt: ValidationAttempt, patch: Partial<BackgroundValidationView>): void {
  attempt.view = { ...attempt.view, ...patch };
  if (!attempt.ended && isViewCurrent(attempt.scope, attempt.serial)) getStore().setBackgroundValidation(patch);
}

function publishProgress(attempt: ValidationAttempt, update: Partial<BackgroundValidationView['validationProgress']>, errors?: string[]): void {
  const validationProgress = { ...(attempt.view.validationProgress ?? EMPTY_PROGRESS), ...update };
  publish(attempt, errors ? { validationProgress, validationErrors: errors } : { validationProgress });
}

function publishNotStarted(attempt: ValidationAttempt, reason: ValidationNotStartedReason): void {
  publish(attempt, {
    ...IDLE_VIEW,
    validationStatus: 'not_started',
    validationNotStartedReason: reason,
    validationHasPendingRequest: hasPendingRequest(attempt.scope)
  });
}

/** The attempt takes the view of its census; when another census is on screen it runs unseen. The store keeps the scope object it already holds. */
function claimView(attempt: ValidationAttempt): void {
  const { validationScope } = getStore();
  if (validationScope !== null && !sameScope(validationScope, attempt.scope)) return;
  getStore().setBackgroundValidation({ validationScope: validationScope ?? attempt.scope, validationAttempt: attempt.serial });
}

async function readResponsePayload(response: Response) {
  try {
    return await response.clone().json();
  } catch {
    try {
      const text = await response.text();
      return text ? { error: text } : null;
    } catch {
      return null;
    }
  }
}

/** An attempt that has ended writes nothing: its run is being closed by the attempt that replaced it. */
function patchRunUnlessEnded(attempt: ValidationAttempt, runID: number, update: Record<string, unknown>): Promise<RunWriteOutcome> {
  return attempt.ended ? Promise.resolve('accepted') : patchRun(attempt.scope.schema, runID, update);
}

function stopHeartbeat(attempt: ValidationAttempt): void {
  if (attempt.heartbeatTimer === null) return;
  clearInterval(attempt.heartbeatTimer);
  attempt.heartbeatTimer = null;
}

/** Ends an attempt this tab is replacing: stops its loop, waits for its creation POST, and closes a run it created. */
async function retireAttempt(previous: ValidationAttempt): Promise<void> {
  previous.ended = true;
  stopHeartbeat(previous);
  previous.abortController.abort();
  await previous.creationSettled;
  if (previous.runID === null) return;
  const outcome = await patchRun(previous.scope.schema, previous.runID, { status: 'cancelled' });
  if (outcome === 'failed') ailogger.warn(`[ValidationRunner] Could not close run ${previous.runID}; it blocks this census until its heartbeat expires`);
}

/** The run was cancelled, finished elsewhere or expired: stop renewing it and cut the request in flight. The badge's next poll decides what follows. */
function markRunLost(attempt: ValidationAttempt): void {
  ailogger.warn(`[ValidationRunner] Run ${attempt.runID} is no longer this tab's — stopping without further work`);
  attempt.lost = true;
  stopHeartbeat(attempt);
  attempt.abortController.abort();
  publish(attempt, { validationDrivenByThisTab: false });
}

async function sendHeartbeat(attempt: ValidationAttempt, runID: number): Promise<void> {
  try {
    const outcome = await heartbeatRun(attempt.scope.schema, runID);
    if (attempt.ended || attempt.lost) return;
    if (outcome === 'not-active') markRunLost(attempt);
    if (outcome === 'failed') ailogger.warn(`[ValidationRunner] Heartbeat for run ${runID} got no usable answer; the next tick sends again`);
  } catch (error: unknown) {
    ailogger.error(`[ValidationRunner] Heartbeat for run ${runID} failed unexpectedly; the next tick sends again`, toError(error));
  } finally {
    attempt.heartbeatInFlight = null;
  }
}

/** One timer per attempt. A tick is skipped while the previous heartbeat is unanswered. */
function startHeartbeat(attempt: ValidationAttempt, runID: number): void {
  attempt.heartbeatTimer = setInterval(() => {
    if (attempt.heartbeatInFlight) return;
    attempt.heartbeatInFlight = sendHeartbeat(attempt, runID);
  }, VALIDATION_RUN_HEARTBEAT_INTERVAL_MS);
}

/** Waits at most `waitMs`, or less when the attempt is aborted. */
function waitBeforeNextGate(signal: AbortSignal, waitMs: number): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, waitMs);
    signal.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Work is dispatched only after a fenced write confirmed the run is still this tab's. A write that got no usable
 * answer is retried each interval until the heartbeat timeout. An acceptance that arrived the timeout or more after
 * it was sent (the tab was suspended) says nothing about now, so it is confirmed again.
 */
async function passGate(attempt: ValidationAttempt, sendGate: () => Promise<RunWriteOutcome>): Promise<boolean> {
  const givingUpAt = performance.now() + HEARTBEAT_TIMEOUT_MS;

  for (;;) {
    const sentAt = performance.now();
    const outcome = await sendGate();
    if (attempt.ended || attempt.lost || outcome === 'not-active') return false;
    if (outcome === 'accepted' && performance.now() - sentAt < HEARTBEAT_TIMEOUT_MS) return true;
    if (outcome === 'failed') {
      const msLeft = givingUpAt - performance.now();
      if (msLeft <= 0) return false;
      await waitBeforeNextGate(attempt.abortController.signal, Math.min(VALIDATION_RUN_HEARTBEAT_INTERVAL_MS, msLeft));
      if (attempt.ended || attempt.lost || performance.now() >= givingUpAt) return false;
    }
  }
}

/** A terminal write whose answer was lost may still have landed; the refused retry alone cannot tell the two apart. */
async function isTerminalStatusRecorded(attempt: ValidationAttempt, runID: number, finalStatus: 'completed' | 'failed'): Promise<boolean> {
  if (attempt.ended || attempt.lost) return false;
  const observation = await observeRun(attempt.scope);
  return observation.kind === 'run' && observation.run.runID === runID && observation.run.status === finalStatus;
}

/** A refused gate stops the attempt; an attempt that was replaced is not lost, the attempt that replaced it closes its run. */
async function passGateOrStop(attempt: ValidationAttempt, sendGate: () => Promise<RunWriteOutcome>): Promise<boolean> {
  if (await passGate(attempt, sendGate)) return true;
  if (!attempt.ended && !attempt.lost) markRunLost(attempt);
  return false;
}

async function withBudget<T>(attemptSignal: AbortSignal, budgetMs: number, send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const deadline = createDeadline(budgetMs);
  try {
    return await send(AbortSignal.any([attemptSignal, deadline.signal]));
  } finally {
    deadline.clear();
  }
}

/** An error answer or a body that is not an object of validations is "unusable", never "no validations defined". */
async function fetchValidationList(schema: string, signal: AbortSignal): Promise<ValidationListOutcome> {
  const response = await fetch(`/api/validations/validationlist?schema=${schema}`, { signal });
  if (!response.ok) {
    await response.body?.cancel();
    return { kind: 'unusable', reason: `HTTP ${response.status}` };
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return { kind: 'unusable', reason: 'the answer is not JSON' };
    throw error;
  }
  const coreValidations = typeof body === 'object' && body !== null && 'coreValidations' in body ? body.coreValidations : undefined;
  if (typeof coreValidations !== 'object' || coreValidations === null || Array.isArray(coreValidations)) {
    return { kind: 'unusable', reason: 'the answer has no coreValidations object' };
  }
  return { kind: 'defined', messages: coreValidations as ValidationMessages };
}

async function refreshMeasurementsSummary(schema: string, plotID: number, censusID: number, signal: AbortSignal) {
  const response = await fetch(`/api/refreshviews/measurementssummary/${schema}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({ plotID, censusID })
  });

  if (!response.ok) {
    const body = await readResponsePayload(response);
    throw new Error(body?.error || `HTTP ${response.status}`);
  }
}

async function refreshViewFullTable(schema: string, plotID: number, censusID: number, signal: AbortSignal) {
  const response = await fetch(`/api/refreshviews/viewfulltable/${schema}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    signal,
    body: JSON.stringify({ plotID, censusID })
  });

  if (!response.ok) {
    const body = await readResponsePayload(response);
    throw new Error(body?.error || `HTTP ${response.status}`);
  }
}

/** The first failure cuts off the refresh still open, so no request outlives the deadline that was cleared with it. */
async function refreshBothViews(schema: string, plotID: number, censusID: number, budgetSignal: AbortSignal): Promise<void> {
  const cutOffSibling = new AbortController();
  const signal = AbortSignal.any([budgetSignal, cutOffSibling.signal]);
  try {
    await Promise.all([refreshMeasurementsSummary(schema, plotID, censusID, signal), refreshViewFullTable(schema, plotID, censusID, signal)]);
  } catch (error: unknown) {
    cutOffSibling.abort();
    throw error;
  }
}

function buildValidationTasks(validationMessages: ValidationMessages, schema: string, plotID: number, censusID: number): ValidationTask[] {
  const allNames = Object.keys(validationMessages);
  const hasCombinedDBH = Boolean(validationMessages[DBH_GROWTH_PROCEDURE] && validationMessages[DBH_SHRINKAGE_PROCEDURE]);
  const hasCombinedCrossCensus = Boolean(validationMessages[QUADRAT_MISMATCH_PROCEDURE] && validationMessages[COORDINATE_DRIFT_PROCEDURE]);

  const combinedNames = new Set<string>();
  if (hasCombinedDBH) {
    combinedNames.add(DBH_GROWTH_PROCEDURE);
    combinedNames.add(DBH_SHRINKAGE_PROCEDURE);
  }
  if (hasCombinedCrossCensus) {
    combinedNames.add(QUADRAT_MISMATCH_PROCEDURE);
    combinedNames.add(COORDINATE_DRIFT_PROCEDURE);
  }

  const tasks: ValidationTask[] = [];

  for (const procedureName of allNames) {
    if (combinedNames.has(procedureName)) continue;

    const { id: validationProcedureID } = validationMessages[procedureName];
    tasks.push({
      name: procedureName,
      run: async (signal: AbortSignal) => {
        const response = await fetch(`/api/validations/procedures/${procedureName}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify({ schema, validationProcedureID, p_CensusID: censusID, p_PlotID: plotID })
        });
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error || `HTTP ${response.status}`);
        }
        return readValidationStream<boolean>(response, signal);
      }
    });
  }

  if (hasCombinedDBH) {
    tasks.push({
      name: `${DBH_GROWTH_PROCEDURE}+${DBH_SHRINKAGE_PROCEDURE}`,
      run: async (signal: AbortSignal) => {
        const response = await fetch('/api/validations/procedures/shared-dbh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify({ schema, p_CensusID: censusID, p_PlotID: plotID })
        });
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error || `HTTP ${response.status}`);
        }
        const result = await readValidationStream<{ success: boolean; error?: string }>(response, signal);
        if (!result.success) throw new Error(result.error ?? 'Shared DBH validation failed');
        return true;
      }
    });
  }

  if (hasCombinedCrossCensus) {
    tasks.push({
      name: `${QUADRAT_MISMATCH_PROCEDURE}+${COORDINATE_DRIFT_PROCEDURE}`,
      run: async (signal: AbortSignal) => {
        const response = await fetch('/api/validations/procedures/shared-cross-census-location', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify({ schema, p_CensusID: censusID, p_PlotID: plotID })
        });
        if (!response.ok) {
          const body = await response.json().catch(() => null);
          throw new Error(body?.error || `HTTP ${response.status}`);
        }
        const result = await readValidationStream<{ success: boolean; error?: string }>(response, signal);
        if (!result.success) throw new Error(result.error ?? 'Shared cross-census validation failed');
        return true;
      }
    });
  }

  return tasks;
}

/** A tab with a pending request is Waiting behind the run that won; any other tab Watches it. The badge's next poll refines this. */
function publishWinnerOfConflict(attempt: ValidationAttempt, winnerRunID: number, ownTotalSteps: number, winnerProgress?: RunProgressCounts): void {
  if (hasPendingRequest(attempt.scope)) {
    publish(attempt, { ...IDLE_VIEW, validationRunID: winnerRunID, validationStatus: 'waiting', validationHasPendingRequest: true });
    return;
  }
  publish(attempt, {
    ...IDLE_VIEW,
    validationRunID: winnerRunID,
    validationStatus: 'running',
    validationProgress: winnerProgress
      ? { ...EMPTY_PROGRESS, completed: winnerProgress.completedSteps, total: winnerProgress.totalSteps }
      : { ...EMPTY_PROGRESS, total: ownTotalSteps }
  });
}

async function readValidationList(attempt: ValidationAttempt): Promise<ValidationListOutcome> {
  const signal = attempt.abortController.signal;
  try {
    return await withBudget(signal, VALIDATION_RUN_CONTROL_REQUEST_TIMEOUT_MS, budgetSignal => fetchValidationList(attempt.scope.schema, budgetSignal));
  } catch (error: unknown) {
    if (signal.aborted || !gotNoAnswer(error)) throw error;
    return { kind: 'unusable', reason: `no answer: ${toError(error).message}` };
  }
}

async function executeRun(attempt: ValidationAttempt): Promise<void> {
  const { schema, plotID, censusID } = attempt.scope;

  ailogger.info('[ValidationRunner] Fetching validation list');
  const listOutcome = await readValidationList(attempt);
  if (listOutcome.kind === 'unusable') {
    ailogger.warn(`[ValidationRunner] The validation list is unusable, so nothing is validated: ${listOutcome.reason}`);
    publishNotStarted(attempt, 'creation-failed');
    return;
  }
  const tasks = buildValidationTasks(listOutcome.messages, schema, plotID, censusID);

  if (tasks.length === 0) {
    ailogger.info('[ValidationRunner] No validations defined — completing immediately');
    pendingRequests.delete(scopeKey(attempt.scope));
    publish(attempt, { ...IDLE_VIEW, validationStatus: 'completed' });
    return;
  }

  if (attempt.ended) return;
  const creation = await createRun(attempt.scope, tasks.length);
  if (creation.kind === 'created') attempt.runID = creation.runID;
  attempt.settleCreation();
  if (attempt.ended) return;

  switch (creation.kind) {
    case 'run-conflict':
      ailogger.warn(`[ValidationRunner] Run ${creation.existingRunID} is already executing for this plot+census — not starting another`);
      publishWinnerOfConflict(attempt, creation.existingRunID, tasks.length, creation.existingRunProgress);
      return;
    case 'scope-locked':
      ailogger.warn('[ValidationRunner] Another measurement operation holds this plot+census — not starting');
      if (attempt.takesOverForWatcher && !hasPendingRequest(attempt.scope)) return;
      publishNotStarted(attempt, 'scope-locked');
      return;
    case 'failed':
    case 'unanswered':
      ailogger.warn(`[ValidationRunner] The run could not be recorded, so nothing is validated: ${creation.reason}`);
      publishNotStarted(attempt, 'creation-failed');
      return;
    case 'created':
      await driveRun(attempt, creation.runID, tasks);
  }
}

async function driveRun(attempt: ValidationAttempt, runID: number, tasks: ValidationTask[]): Promise<void> {
  const { schema, plotID, censusID } = attempt.scope;
  const signal = attempt.abortController.signal;
  const isStopped = () => attempt.ended || attempt.lost;

  startHeartbeat(attempt, runID);

  publish(attempt, {
    ...IDLE_VIEW,
    validationRunID: runID,
    validationStatus: 'running',
    validationDrivenByThisTab: true,
    validationProgress: { ...EMPTY_PROGRESS, total: tasks.length },
    validationHasPendingRequest: hasPendingRequest(attempt.scope)
  });

  let completedSteps = 0;
  let failedSteps = 0;
  const errorMessages: string[] = [];
  let hadBlockingFailure = false;

  for (const task of tasks) {
    if (isStopped()) return;

    publishProgress(attempt, { current: task.name });
    if (
      !(await passGateOrStop(attempt, () => patchRunUnlessEnded(attempt, runID, { currentStep: task.name.slice(0, VALIDATION_RUN_CURRENT_STEP_MAX_LENGTH) })))
    )
      return;
    const taskTimeoutMs = getValidationTaskTimeoutMs(task.name);

    try {
      const result = await withBudget(signal, taskTimeoutMs, budgetSignal => task.run(budgetSignal));
      if (result === false) {
        throw new Error(`Validation returned failure for ${task.name}`);
      }
      completedSteps++;
    } catch (err: unknown) {
      if (signal.aborted) {
        ailogger.info(`[ValidationRunner] Aborted during ${task.name}`);
        return;
      }
      // The attempt's own abort returned above, so an AbortError here is the stream reader seeing the step's expired budget between two chunks.
      const errorName = getErrorName(err);
      const budgetExpired = errorName === TIMEOUT_ERROR_NAME || errorName === ABORT_ERROR_NAME;
      failedSteps++;
      hadBlockingFailure = true;
      const message = budgetExpired ? `Timed out after ${taskTimeoutMs / 60_000} minutes: ${task.name}` : `Failed: ${task.name} — ${toError(err).message}`;
      errorMessages.push(message);
      ailogger.error(`[ValidationRunner] ${message}`);

      if (!budgetExpired && isNetworkValidationFetchFailure(err)) {
        ailogger.warn(`[ValidationRunner] Network failure on ${task.name}, continuing`);
        hadBlockingFailure = false;
      }
    }

    if (isStopped()) return;

    const errors = errorMessages.length > 0 ? errorMessages : undefined;
    publishProgress(attempt, { completed: completedSteps }, errors);
    const progress = await patchRunUnlessEnded(attempt, runID, { completedSteps, failedSteps, errorMessages: errors });
    if (progress === 'not-active' && !attempt.ended) {
      markRunLost(attempt);
      return;
    }
  }

  if (isStopped()) return;

  if (!hadBlockingFailure && failedSteps === 0) {
    if (!(await passGateOrStop(attempt, () => heartbeatRun(schema, runID)))) return;

    ailogger.info('[ValidationRunner] All validations passed — updating validated rows');
    try {
      await withBudget(signal, DEFAULT_VALIDATION_TASK_TIMEOUT_MS, async budgetSignal => {
        const response = await fetch('/api/validations/updatepassedvalidations', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: budgetSignal,
          body: JSON.stringify({ schema, plotID, censusID })
        });
        if (!response.ok) {
          const body = await readResponsePayload(response);
          throw new Error(body?.error || `HTTP ${response.status}`);
        }
      });
    } catch (err: unknown) {
      if (signal.aborted) return;
      ailogger.error('[ValidationRunner] Failed to update passed validations:', toError(err));
      failedSteps++;
      errorMessages.push(`Failed to update validated rows: ${toError(err).message}`);
    }
  }

  try {
    await withBudget(signal, DEFAULT_VALIDATION_TASK_TIMEOUT_MS, budgetSignal => refreshBothViews(schema, plotID, censusID, budgetSignal));
  } catch (err: unknown) {
    if (signal.aborted) return;
    ailogger.error('[ValidationRunner] Failed to refresh summary views:', toError(err));
    failedSteps++;
    errorMessages.push(`Failed to refresh summary views: ${toError(err).message}`);
  }

  stopHeartbeat(attempt);
  await attempt.heartbeatInFlight;
  if (isStopped()) return;

  const finalStatus = failedSteps > 0 ? 'failed' : 'completed';
  const errors = errorMessages.length > 0 ? errorMessages : undefined;
  const terminalWritten =
    (await passGate(attempt, () => patchRunUnlessEnded(attempt, runID, { status: finalStatus, completedSteps, failedSteps, errorMessages: errors }))) ||
    (await isTerminalStatusRecorded(attempt, runID, finalStatus));
  if (!terminalWritten) {
    if (!attempt.ended && !attempt.lost) markRunLost(attempt);
    return;
  }

  pendingRequests.delete(scopeKey(attempt.scope));
  publish(attempt, {
    validationStatus: finalStatus,
    validationDrivenByThisTab: false,
    validationErrors: errorMessages,
    validationHasPendingRequest: false
  });
  publishProgress(attempt, { current: null });

  ailogger.info(`[ValidationRunner] Run complete: ${completedSteps} passed, ${failedSteps} failed`);
}

// ─── Public API ──────────────────────────────────────────────────────────────

async function runAttempt(attempt: ValidationAttempt, previous: ValidationAttempt | undefined): Promise<void> {
  try {
    const previousRetired = previous ? retireAttempt(previous) : null;
    claimView(attempt);
    await previousRetired;
    await executeRun(attempt);
  } catch (error: unknown) {
    if (getErrorName(error) === ABORT_ERROR_NAME) {
      ailogger.info('[ValidationRunner] Run aborted');
    } else {
      // A bug, not a server answer: the request is dropped so the badge's poll does not start the same failing run every tick.
      ailogger.error('[ValidationRunner] Unexpected error:', toError(error));
      pendingRequests.delete(scopeKey(attempt.scope));
      publish(attempt, {
        validationStatus: 'failed',
        validationDrivenByThisTab: false,
        validationHasPendingRequest: false,
        validationErrors: [toError(error).message]
      });
    }
  } finally {
    stopHeartbeat(attempt);
    attempt.settleCreation();
    attempt.ended = true;
    if (attempts.get(scopeKey(attempt.scope)) === attempt) attempts.delete(scopeKey(attempt.scope));
  }
}

function beginAttempt(scope: ValidationRunScope, takesOverForWatcher = false): void {
  const key = scopeKey(scope);
  const previous = attempts.get(key);
  const attempt = createAttempt(scope, takesOverForWatcher);
  attempts.set(key, attempt);
  void runAttempt(attempt, previous);
}

function showScope(scope: ValidationRunScope): void {
  const { validationScope } = getStore();
  if (validationScope !== null && sameScope(validationScope, scope)) return;
  getStore().setBackgroundValidation({ ...IDLE_VIEW, validationScope: scope, validationAttempt: ++attemptSerial });
}

function applyDecision(scope: ValidationRunScope, decision: ValidationDecision, observation: RunObservation): void {
  const store = getStore();
  const run = observation.kind === 'run' ? observation.run : null;
  const pending = hasPendingRequest(scope);
  const observed = run
    ? {
        validationRunID: run.runID,
        validationProgress: { completed: run.completedSteps, total: run.totalSteps, current: run.currentStep },
        validationErrors: run.errorMessages
      }
    : {};

  switch (decision) {
    case 'keep':
      return;
    case 'idle':
      store.setBackgroundValidation(IDLE_VIEW);
      return;
    case 'watch':
      store.setBackgroundValidation({ ...IDLE_VIEW, ...observed, validationStatus: 'running' });
      return;
    case 'wait':
      store.setBackgroundValidation({ ...IDLE_VIEW, ...observed, validationStatus: 'waiting', validationHasPendingRequest: true });
      return;
    case 'show-result':
      if (run?.status === 'completed' || run?.status === 'failed') {
        store.setBackgroundValidation({ ...IDLE_VIEW, ...observed, validationStatus: run.status });
      }
      return;
    case 'await-user':
      store.setBackgroundValidation({
        ...IDLE_VIEW,
        validationStatus: 'not_started',
        validationNotStartedReason: store.validationStatus === 'not_started' ? store.validationNotStartedReason : null,
        validationHasPendingRequest: pending
      });
      return;
    case 'start':
      beginAttempt(scope, !pending);
      return;
  }
}

async function reconcileScope(scope: ValidationRunScope, trigger: ReconcileTrigger): Promise<void> {
  if (trigger === 'page-load') showScope(scope);
  const driving = attempts.get(scopeKey(scope));
  if (driving) {
    if (trigger === 'page-load') getStore().setBackgroundValidation({ validationAttempt: driving.serial, ...driving.view });
    return;
  }

  const viewSerial = getStore().validationAttempt;
  const observation = await observeRun(scope);
  if (!isViewCurrent(scope, viewSerial)) return;

  const { validationStatus, validationNotStartedReason } = getStore();
  const creationFailed = validationStatus === 'not_started' && validationNotStartedReason === 'creation-failed';
  applyDecision(scope, decideValidationAction(observation, { hasPendingRequest: hasPendingRequest(scope), creationFailed }, trigger), observation);
}

export const ValidationRunner = {
  /**
   * An upload asks for validation of its census. The request is remembered until a run of this tab finishes it, so
   * a start refused by another run is served once that run ends. A run this tab is already driving for the same
   * census is stopped and its row closed first; a run for another census is left alone. Fire and forget.
   */
  start(params: ValidationRunParams): void {
    pendingRequests.add(scopeKey(params));
    beginAttempt(params);
  },

  /** The "Run validation" action. Ignored while this tab is already starting or driving a run for the census. */
  runNow(params: ValidationRunParams): void {
    if (attempts.has(scopeKey(params))) return;
    beginAttempt(params);
  },

  /**
   * Reads the newest run of the census and decides once: watch it, take it over, start the validation an upload
   * asked for, show a result, or wait for the user. A reply is dropped when the census or the attempt on screen
   * changed while it was on its way.
   */
  reconcile(params: ValidationRunParams, trigger: ReconcileTrigger): Promise<void> {
    return reconcileScope(params, trigger);
  }
};
