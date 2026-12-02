import { describe, expect, it } from 'vitest';
import { decideValidationAction, type ReconcileTrigger, type ValidationDecision } from '@/config/validation-run-decision';
import type { ObservedRun, RunObservation } from '@/config/validation-run-client';

const RUN_ID = 9;

function observedRun(status: ObservedRun['status'], isAlive: boolean): RunObservation {
  return { kind: 'run', run: { runID: RUN_ID, status, isAlive, totalSteps: 12, completedSteps: 3, currentStep: null, errorMessages: [] } };
}

const UNREADABLE: RunObservation = { kind: 'unreadable' };
const NO_RUN: RunObservation = { kind: 'none' };
const LIVE = observedRun('running', true);
const DEAD = observedRun('running', false);
const COMPLETED = observedRun('completed', false);
const CANCELLED = observedRun('cancelled', false);

const NOTHING_OWED = { hasPendingRequest: false, creationFailed: false };
const REQUEST_PENDING = { hasPendingRequest: true, creationFailed: false };
const REQUEST_PENDING_AFTER_A_FAILED_CREATION = { hasPendingRequest: true, creationFailed: true };
const NOTHING_OWED_AFTER_A_FAILED_CREATION = { hasPendingRequest: false, creationFailed: true };

describe('decideValidationAction (#611)', () => {
  it.each<[string, RunObservation, typeof NOTHING_OWED, ReconcileTrigger, ValidationDecision]>([
    ['an unreadable answer changes nothing', UNREADABLE, REQUEST_PENDING, 'poll', 'keep'],
    ['no run and nothing owed is idle', NO_RUN, NOTHING_OWED, 'poll', 'idle'],
    ['no run with a request starts it', NO_RUN, REQUEST_PENDING, 'poll', 'start'],
    ['a cancelled run with a request starts it', CANCELLED, REQUEST_PENDING, 'poll', 'start'],
    ['a live run with nothing owed is watched', LIVE, NOTHING_OWED, 'poll', 'watch'],
    ['a live run with a request is waited for', LIVE, REQUEST_PENDING, 'poll', 'wait'],
    ['a live run is waited for even after a failed creation', LIVE, REQUEST_PENDING_AFTER_A_FAILED_CREATION, 'visible', 'wait'],
    ['a dead run is taken over by a poll', DEAD, NOTHING_OWED, 'poll', 'start'],
    ['a dead run is taken over on a page load', DEAD, NOTHING_OWED, 'page-load', 'start'],
    ['a finished run with nothing owed is shown', COMPLETED, NOTHING_OWED, 'poll', 'show-result'],
    ['a finished run another tab drove does not serve this tab’s request', COMPLETED, REQUEST_PENDING, 'poll', 'start'],
    ['after a failed creation a poll does not take a dead run over', DEAD, NOTHING_OWED_AFTER_A_FAILED_CREATION, 'poll', 'await-user'],
    ['after a failed creation a poll does not serve a request', NO_RUN, REQUEST_PENDING_AFTER_A_FAILED_CREATION, 'poll', 'await-user'],
    ['after a failed creation a return to the tab retries', NO_RUN, REQUEST_PENDING_AFTER_A_FAILED_CREATION, 'visible', 'start'],
    ['after a failed creation a page load retries', DEAD, NOTHING_OWED_AFTER_A_FAILED_CREATION, 'page-load', 'start']
  ])('%s', (_label, observation, context, trigger, expected) => {
    const decision = decideValidationAction(observation, context, trigger);
    console.log(`[decision] ${JSON.stringify({ observation: observation.kind === 'run' ? observation.run : observation.kind, context, trigger, decision })}`);
    expect(decision).toBe(expected);
  });
});
