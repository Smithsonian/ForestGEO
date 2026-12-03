import type { RunObservation } from '@/config/validation-run-client';

/** What made the tab look: the census was opened, a poll tick, or the tab became visible again. */
export type ReconcileTrigger = 'page-load' | 'poll' | 'visible';

export type ValidationDecision = 'keep' | 'idle' | 'watch' | 'wait' | 'show-result' | 'start' | 'await-user';

export interface TabValidationContext {
  /** An upload in this tab asked to validate the census and no run of this tab has finished since. */
  hasPendingRequest: boolean;
  /** The tab's last start failed for a reason other than the scope lock. */
  creationFailed: boolean;
}

/** A poll tick never retries a failed creation: a persistent 500 would otherwise take the scope lock every tick. */
const TRIGGERS_THAT_RETRY_A_FAILED_CREATION: ReadonlySet<ReconcileTrigger> = new Set<ReconcileTrigger>(['page-load', 'visible']);

/** Pure: reads nothing and starts nothing. A dead run is taken over, a pending request is served once nothing live blocks it. */
export function decideValidationAction(observation: RunObservation, context: TabValidationContext, trigger: ReconcileTrigger): ValidationDecision {
  if (observation.kind === 'unreadable') return 'keep';

  const mayStart = !context.creationFailed || TRIGGERS_THAT_RETRY_A_FAILED_CREATION.has(trigger);
  const serveRequest: ValidationDecision = mayStart ? 'start' : 'await-user';

  if (observation.kind === 'none' || observation.run.status === 'cancelled') return context.hasPendingRequest ? serveRequest : 'idle';
  const { run } = observation;
  if (run.status === 'running' && run.isAlive) return context.hasPendingRequest ? 'wait' : 'watch';
  if (run.status === 'running') return serveRequest;
  return context.hasPendingRequest ? serveRequest : 'show-result';
}
