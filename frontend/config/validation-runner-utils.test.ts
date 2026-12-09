import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_VALIDATION_TASK_TIMEOUT_MS,
  createDeadline,
  getErrorName,
  getValidationTaskTimeoutMs,
  resolveValidationRunCreation,
  SHARED_CROSS_CENSUS_TASK_TIMEOUT_MS
} from './validation-runner-utils';

describe('validation-runner-utils', () => {
  it('uses the longer timeout budget for shared cross-census validations', () => {
    expect(getValidationTaskTimeoutMs('ValidateQuadratMismatchAcrossCensuses+ValidateCoordinateDriftAcrossCensuses')).toBe(SHARED_CROSS_CENSUS_TASK_TIMEOUT_MS);
    expect(getValidationTaskTimeoutMs('ValidateDBHGrowthExceedsMax+ValidateDBHShrinkageExceedsMax')).toBe(DEFAULT_VALIDATION_TASK_TIMEOUT_MS);
  });

  it.each([
    ['a created run', true, { runID: 17, conflict: false }, { kind: 'created', runID: 17 }],
    ['a conflict with a run', true, { conflict: true, existingRunID: '42' }, { kind: 'run-conflict', existingRunID: 42 }],
    [
      "a conflict that names the winner's progress",
      true,
      { conflict: true, existingRunID: 42, existingRunCompletedSteps: 4, existingRunTotalSteps: 7 },
      { kind: 'run-conflict', existingRunID: 42, existingRunProgress: { completedSteps: 4, totalSteps: 7 } }
    ],
    [
      "a conflict that names only one of the winner's counts",
      true,
      { conflict: true, existingRunID: 42, existingRunCompletedSteps: 4 },
      { kind: 'run-conflict', existingRunID: 42 }
    ],
    [
      'a conflict whose winner counts are not step counts',
      true,
      { conflict: true, existingRunID: 42, existingRunCompletedSteps: -1, existingRunTotalSteps: 'seven' },
      { kind: 'run-conflict', existingRunID: 42 }
    ],
    ['a conflict that names no run (the scope lock)', true, { conflict: true, reason: 'locked' }, { kind: 'scope-locked' }],
    ['an HTTP error', false, { error: 'Internal server error' }, { kind: 'failed', reason: 'Internal server error' }],
    ['a 200 without a runID', true, {}, { kind: 'failed', reason: 'Validation run API did not return a runID' }]
  ])('reads %s', (_label, responseOK, payload, expected) => {
    expect(resolveValidationRunCreation(responseOK, payload)).toEqual(expected);
  });

  it('a deadline aborts with a TimeoutError at its time, and not after it is cleared', () => {
    vi.useFakeTimers();
    try {
      const fired = createDeadline(1_000);
      const cleared = createDeadline(1_000);
      cleared.clear();
      vi.advanceTimersByTime(1_000);
      expect(fired.signal.aborted).toBe(true);
      expect((fired.signal.reason as DOMException).name).toBe('TimeoutError');
      expect(cleared.signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads the name of a rejection that is not an Error, and null where there is no string name', () => {
    const timeout = new DOMException('no answer within 30 s', 'TimeoutError');
    console.log(`[name] DOMException instanceof Error: ${timeout instanceof Error}; getErrorName: ${getErrorName(timeout)}`);
    expect(getErrorName(timeout)).toBe('TimeoutError');
    expect(getErrorName(new TypeError('Failed to fetch'))).toBe('TypeError');
    expect([getErrorName('TimeoutError'), getErrorName(null), getErrorName(undefined), getErrorName({ name: 7 }), getErrorName({})]).toEqual([
      null,
      null,
      null,
      null,
      null
    ]);
  });
});
