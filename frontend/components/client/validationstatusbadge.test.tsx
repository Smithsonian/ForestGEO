import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, fireEvent, render, screen, type RenderResult } from '@testing-library/react';
import {
  HTTP_OK,
  installValidationFetchStub,
  RUN_PATH,
  runRow,
  SCOPE,
  STEPS,
  stepPath,
  stubHealthyServerOn,
  viewOf,
  type StubbedRunRow,
  type StubReply,
  type ValidationFetchStub
} from '@/tests/setup/validation-run-fetch-stub';
import type { ValidationRunScope } from '@/config/validation-runner-utils';
import { VALIDATION_RUN_MESSAGES } from '@/config/validationrunmessages';

vi.mock('@/ailogger', () => ({
  default: {
    info: (message: string) => console.log(`[ailogger.info] ${message}`),
    warn: (message: string) => console.log(`[ailogger.warn] ${message}`),
    error: (message: string, ...rest: unknown[]) => console.log(`[ailogger.error] ${message}`, ...rest)
  }
}));

const OTHER_CENSUS: ValidationRunScope = { ...SCOPE, censusID: 2 };
const OTHER_TABS_RUN_ID = 9;
const WATCHED_COMPLETED_STEPS = 5;
const WATCHED_TOTAL_STEPS = 12;
const POLL_INTERVAL_MS = 10_000;
const POLL_TICKS = 3;
const SUCCESS_ICON_TEST_ID = 'CheckCircleOutlinedIcon';
const STATUS_BUTTON_NAME = /^Validation (status|waiting|not started)$/;
const VISIBILITY_EVENT = 'visibilitychange';
const CONFLICT_WITH_ANOTHER_TABS_RUN: StubReply = { status: HTTP_OK, json: { conflict: true, existingRunID: OTHER_TABS_RUN_ID } };
const SCOPE_LOCKED: StubReply = { status: HTTP_OK, json: { conflict: true, reason: 'locked' } };

type Runner = (typeof import('@/config/validation-runner'))['ValidationRunner'];
type Store = (typeof import('@/config/store/appstore'))['useAppStore'];
type BadgeComponent = (typeof import('@/components/client/validationstatusbadge'))['default'];

function setDocumentHidden(hidden: boolean): void {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
}

describe('ValidationStatusBadge (#611)', () => {
  let stub: ValidationFetchStub;
  let runner: Runner;
  let store: Store;
  let Badge: BadgeComponent;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    setDocumentHidden(false);
    stub = installValidationFetchStub();
    runner = (await import('@/config/validation-runner')).ValidationRunner;
    store = (await import('@/config/store/appstore')).useAppStore;
    Badge = (await import('@/components/client/validationstatusbadge')).default;
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
    stubHealthyServerOn(stub);
  });

  afterEach(context => {
    if (context.task.result?.state === 'fail') console.log(`[calls]\n${stub.describeCalls()}`);
    Reflect.deleteProperty(document, 'hidden');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  async function settle(): Promise<void> {
    await act(async () => {
      await stub.settle();
    });
  }

  async function advancePollTicks(ticks: number): Promise<void> {
    for (let tick = 0; tick < ticks; tick++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(POLL_INTERVAL_MS);
        await stub.settle();
      });
    }
  }

  function renderBadge(scope: ValidationRunScope = SCOPE): RenderResult {
    return render(createElement(Badge, { schema: scope.schema, plotID: scope.plotID, censusID: scope.censusID }));
  }

  async function actAndSettle(action: () => void): Promise<void> {
    await act(async () => {
      action();
      await stub.settle();
    });
  }

  const newestRunIs = (row: StubbedRunRow | null) => stub.on('GET', RUN_PATH, { status: HTTP_OK, json: { run: row } });
  const creations = () => stub.callsTo('POST', RUN_PATH);
  const runReads = () => stub.callsTo('GET', RUN_PATH);
  const watchedRun = () => runRow({ RunID: OTHER_TABS_RUN_ID, CompletedSteps: WATCHED_COMPLETED_STEPS, TotalSteps: WATCHED_TOTAL_STEPS });

  async function openSheet(): Promise<void> {
    await actAndSettle(() => fireEvent.click(screen.getByRole('button', { name: STATUS_BUTTON_NAME })));
  }

  describe('what it shows', () => {
    it('an upload waiting behind another tab’s run shows Validation waiting, its sentence and a Run validation button that sends a creation POST', async () => {
      newestRunIs(watchedRun());
      stub.on('POST', RUN_PATH, CONFLICT_WITH_ANOTHER_TABS_RUN);
      renderBadge();
      await settle();
      await actAndSettle(() => runner.start(SCOPE));

      expect(screen.getByText(VALIDATION_RUN_MESSAGES.waitingChip)).toBeVisible();
      await openSheet();
      expect(screen.getByText(VALIDATION_RUN_MESSAGES.waiting)).toBeVisible();

      stubHealthyServerOn(stub);
      await actAndSettle(() => fireEvent.click(screen.getByRole('button', { name: VALIDATION_RUN_MESSAGES.runValidationButton })));
      console.log(`[after Run validation] ${JSON.stringify(viewOf(store))}`);
      expect(creations(), 'the button sent one more creation POST').toHaveLength(2);
      expect(store.getState().validationStatus).toBe('completed');
    });

    it('a run of another tab shows its n/m and the watching sentence, and no Run validation button', async () => {
      newestRunIs(watchedRun());
      renderBadge();
      await settle();

      expect(screen.getByText(`${WATCHED_COMPLETED_STEPS}/${WATCHED_TOTAL_STEPS}`)).toBeVisible();
      await openSheet();
      expect(screen.getByText(VALIDATION_RUN_MESSAGES.watching)).toBeVisible();
      expect(screen.queryByRole('button', { name: VALIDATION_RUN_MESSAGES.runValidationButton })).toBeNull();
    });

    it('a start refused by the scope lock shows Validation not started with the lock sentence and the button', async () => {
      stub.on('POST', RUN_PATH, SCOPE_LOCKED);
      renderBadge();
      await settle();
      await actAndSettle(() => runner.start(SCOPE));

      expect(screen.getByText(VALIDATION_RUN_MESSAGES.notStartedChip)).toBeVisible();
      await openSheet();
      expect(screen.getByText(VALIDATION_RUN_MESSAGES.notStartedScopeLocked)).toBeVisible();
      expect(screen.getByRole('button', { name: VALIDATION_RUN_MESSAGES.runValidationButton })).toBeVisible();
    });
  });

  describe('when it reads the run', () => {
    it('polls once per interval while watching another tab’s run, and stops at its result', async () => {
      newestRunIs(watchedRun());
      renderBadge();
      await settle();
      const readsAtMount = runReads().length;

      await advancePollTicks(POLL_TICKS);
      expect(runReads().length - readsAtMount, 'one read per tick while watching').toBe(POLL_TICKS);

      newestRunIs({ ...watchedRun(), Status: 'completed', IsAlive: false, CompletedSteps: WATCHED_TOTAL_STEPS });
      await advancePollTicks(1);
      expect(screen.getByTestId(SUCCESS_ICON_TEST_ID), 'the result is shown').toBeVisible();

      const readsAtTheResult = runReads().length;
      await advancePollTicks(POLL_TICKS);
      expect(runReads().length - readsAtTheResult, 'no read after the result').toBe(0);
    });

    it('does not poll while this tab drives the run', async () => {
      renderBadge();
      await settle();
      stub.on('POST', stepPath(STEPS[0]), () => 'hold');
      await actAndSettle(() => runner.start(SCOPE));
      expect(store.getState()).toMatchObject({ validationStatus: 'running', validationDrivenByThisTab: true });
      const readsWhileDriving = runReads().length;

      await advancePollTicks(POLL_TICKS);

      expect(runReads().length - readsWhileDriving).toBe(0);
    });

    it('reads once when the tab becomes visible, and not when it is hidden', async () => {
      newestRunIs(watchedRun());
      renderBadge();
      await settle();
      const readsBefore = runReads().length;

      setDocumentHidden(true);
      await actAndSettle(() => document.dispatchEvent(new Event(VISIBILITY_EVENT)));
      expect(runReads().length - readsBefore, 'a hidden tab reads nothing').toBe(0);

      setDocumentHidden(false);
      await actAndSettle(() => document.dispatchEvent(new Event(VISIBILITY_EVENT)));
      expect(runReads().length - readsBefore).toBe(1);
    });

    it('shows the state of the census it is given, and reads it when the census changes', async () => {
      newestRunIs(watchedRun());
      const rendered = renderBadge();
      await settle();
      expect(screen.getByText(`${WATCHED_COMPLETED_STEPS}/${WATCHED_TOTAL_STEPS}`)).toBeVisible();

      newestRunIs(null);
      rendered.rerender(createElement(Badge, { schema: OTHER_CENSUS.schema, plotID: OTHER_CENSUS.plotID, censusID: OTHER_CENSUS.censusID }));
      await settle();

      const lastRead = runReads().slice(-1)[0];
      expect(new URLSearchParams(lastRead.search).get('censusID')).toBe(String(OTHER_CENSUS.censusID));
      expect(screen.queryByRole('button', { name: STATUS_BUTTON_NAME }), 'nothing to show for a census with no run').toBeNull();
    });

    it('unmount removes the poll interval and the visibility listener', async () => {
      newestRunIs(watchedRun());
      const timersBeforeRender = vi.getTimerCount();
      const rendered = renderBadge();
      await settle();
      expect(vi.getTimerCount(), 'the poll interval exists while watching').toBe(timersBeforeRender + 1);

      rendered.unmount();
      expect(vi.getTimerCount()).toBe(timersBeforeRender);

      const readsAfterUnmount = runReads().length;
      await actAndSettle(() => document.dispatchEvent(new Event(VISIBILITY_EVENT)));
      await advancePollTicks(POLL_TICKS);
      expect(runReads().length, 'nothing is read after the unmount').toBe(readsAfterUnmount);
    });
  });
});
