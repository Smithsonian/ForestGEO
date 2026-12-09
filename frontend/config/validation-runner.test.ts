import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createdRun,
  expectNothingDispatchedIn,
  FETCH_FAILURE,
  FIRST_CREATED_RUN_ID,
  HTTP_BAD_REQUEST,
  HTTP_OK,
  installValidationFetchStub,
  LIST_PATH,
  MARKING_PATH,
  NOT_ACTIVE,
  OK,
  PROCEDURE_PATH,
  REFRESH_PATH,
  RUN_PATH,
  runRow,
  SCOPE,
  SERVER_ERROR,
  STEP_PASSED,
  STEPS,
  stepPath,
  stubHealthyServerOn,
  validationListOf,
  viewOf,
  type RecordedCall,
  type StubReply,
  type ValidationFetchStub
} from '@/tests/setup/validation-run-fetch-stub';
import {
  DEFAULT_VALIDATION_TASK_TIMEOUT_MS,
  VALIDATION_RUN_CONTROL_REQUEST_TIMEOUT_MS,
  VALIDATION_RUN_CURRENT_STEP_MAX_LENGTH,
  VALIDATION_RUN_HEARTBEAT_INTERVAL_MS,
  VALIDATION_RUN_HEARTBEAT_TIMEOUT_SECONDS
} from '@/config/validation-runner-utils';

vi.mock('@/ailogger', () => ({
  default: {
    info: (message: string) => console.log(`[ailogger.info] ${message}`),
    warn: (message: string) => console.log(`[ailogger.warn] ${message}`),
    error: (message: string, ...rest: unknown[]) => console.log(`[ailogger.error] ${message}`, ...rest)
  }
}));

const OTHER_CENSUS = { ...SCOPE, censusID: 2 };
const ONE_STEP = [STEPS[0]] as const;
const INTERVAL = VALIDATION_RUN_HEARTBEAT_INTERVAL_MS;
const TIMEOUT_MS = VALIDATION_RUN_HEARTBEAT_TIMEOUT_SECONDS * 1000;
const CONTROL_DEADLINE = VALIDATION_RUN_CONTROL_REQUEST_TIMEOUT_MS;
const TASK_BUDGET = DEFAULT_VALIDATION_TASK_TIMEOUT_MS;
const SECOND_CREATED_RUN_ID = FIRST_CREATED_RUN_ID + 1;
const OTHER_TABS_RUN_ID = 9;
const OTHER_TABS_COMPLETED_STEPS = 5;
const OTHER_TABS_TOTAL_STEPS = 12;
const POLL_TICKS = 5;
const LOGIN_PAGE_HTML = '<html><body>Sign in to continue</body></html>';

const runReply = (run: ReturnType<typeof runRow> | null): StubReply => ({ status: HTTP_OK, json: { run } });
const LIVE_RUN_OF_ANOTHER_TAB = runReply(runRow({ RunID: OTHER_TABS_RUN_ID, CompletedSteps: OTHER_TABS_COMPLETED_STEPS, TotalSteps: OTHER_TABS_TOTAL_STEPS }));
const DEAD_RUN_OF_ANOTHER_TAB = runReply(runRow({ RunID: OTHER_TABS_RUN_ID, IsAlive: false }));
const COMPLETED_RUN_OF_ANOTHER_TAB = runReply(runRow({ RunID: OTHER_TABS_RUN_ID, Status: 'completed', IsAlive: false, CompletedSteps: 12 }));
const CONFLICT_WITH_ANOTHER_TABS_RUN: StubReply = {
  status: HTTP_OK,
  json: {
    conflict: true,
    existingRunID: OTHER_TABS_RUN_ID,
    existingRunCompletedSteps: OTHER_TABS_COMPLETED_STEPS,
    existingRunTotalSteps: OTHER_TABS_TOTAL_STEPS
  }
};
const SCOPE_LOCKED: StubReply = { status: HTTP_OK, json: { conflict: true, reason: 'locked' } };

type Runner = (typeof import('@/config/validation-runner'))['ValidationRunner'];
type Store = (typeof import('@/config/store/appstore'))['useAppStore'];

describe('ValidationRunner (#611)', () => {
  let stub: ValidationFetchStub;
  let runner: Runner;
  let store: Store;
  let startedAt: number;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    stub = installValidationFetchStub();
    runner = (await import('@/config/validation-runner')).ValidationRunner;
    store = (await import('@/config/store/appstore')).useAppStore;
    startedAt = Date.now();
    // The gate measures reply age with performance.now(); under fake timers it must follow the fake clock.
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
  });

  afterEach(context => {
    if (context.task.result?.state === 'fail') console.log(`[calls]\n${stub.describeCalls()}`);
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const settle = () => stub.settle();

  /** Moves the fake clock, then lets every continuation that became due run. */
  async function advance(milliseconds: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(milliseconds);
    await stub.settle();
  }

  /** A server on which a run of the given steps goes through; each creation gets the next run ID. */
  function stubHealthyServer(steps: readonly string[] = STEPS): { createdRunIDs: number[] } {
    stubHealthyServerOn(stub, steps);
    const createdRunIDs: number[] = [];
    stub.on('POST', RUN_PATH, () => {
      const runID = FIRST_CREATED_RUN_ID + createdRunIDs.length;
      createdRunIDs.push(runID);
      return createdRun(runID);
    });
    return { createdRunIDs };
  }

  const elapsed = (call: RecordedCall) => call.sentAt - startedAt;
  const orderOf = (call: RecordedCall) => stub.calls.indexOf(call);
  const sentAfter = (reference: RecordedCall, candidates: RecordedCall[]) => candidates.filter(call => orderOf(call) > orderOf(reference));
  const isHeartbeat = (call: RecordedCall) => call.body?.heartbeat === true;
  const isGate = (call: RecordedCall) => typeof call.body?.currentStep === 'string';
  const isProgress = (call: RecordedCall) => call.body?.completedSteps !== undefined && !isHeartbeat(call) && call.body?.status === undefined;
  const isTerminal = (call: RecordedCall) => call.body?.status === 'completed' || call.body?.status === 'failed';
  const patches = () => stub.callsTo('PATCH', RUN_PATH);
  const heartbeats = () => patches().filter(isHeartbeat);
  const gatePatches = () => patches().filter(isGate);
  const progressPatches = () => patches().filter(isProgress);
  const terminalPatches = () => patches().filter(isTerminal);
  const cancelPatches = () => patches().filter(call => call.body?.status === 'cancelled');
  const creations = () => stub.callsTo('POST', RUN_PATH);
  const procedureCalls = () => stub.callsTo('POST', PROCEDURE_PATH);
  const markingCalls = () => stub.callsTo('POST', MARKING_PATH);

  /** Starts a run and parks it in its first step; returns the held step request. */
  async function startAndParkInFirstStep(scope = SCOPE) {
    stub.on('POST', stepPath(STEPS[0]), () => 'hold');
    runner.start(scope);
    await settle();
    const [heldStep] = stub.heldTo('POST', stepPath(STEPS[0])).slice(-1);
    expect(heldStep, 'the first step was dispatched and is pending').toBeDefined();
    return heldStep;
  }

  async function poll(times = 1): Promise<void> {
    for (let tick = 0; tick < times; tick++) {
      await runner.reconcile(SCOPE, 'poll');
      await settle();
    }
  }

  describe('driving a run', () => {
    it('declares heartbeats, runs every step, marks rows, refreshes the views and finishes completed', async () => {
      stubHealthyServer();
      runner.start(SCOPE);
      await settle();

      expect(creations().map(call => call.body)).toEqual([{ ...SCOPE, totalSteps: STEPS.length, heartbeat: true }]);
      expect(procedureCalls().map(call => call.path)).toEqual(STEPS.map(stepPath));
      expect(
        gatePatches().map(call => call.body?.currentStep),
        'each step was gated by a currentStep PATCH'
      ).toEqual([...STEPS]);
      expect(markingCalls()).toHaveLength(1);
      expect(terminalPatches().map(call => call.body)).toEqual([
        { schema: SCOPE.schema, runID: FIRST_CREATED_RUN_ID, status: 'completed', completedSteps: STEPS.length, failedSteps: 0 }
      ]);
      expect(viewOf(store)).toMatchObject({
        validationStatus: 'completed',
        validationRunID: FIRST_CREATED_RUN_ID,
        validationDrivenByThisTab: false,
        validationHasPendingRequest: false
      });
    });

    it('sends one heartbeat per interval while a step is pending, none once the run has ended, and never two at once', async () => {
      stubHealthyServer();
      const heldStep = await startAndParkInFirstStep();
      let heartbeatsSeen = 0;
      stub.on('PATCH', RUN_PATH, call => {
        if (!isHeartbeat(call)) return OK;
        heartbeatsSeen += 1;
        return heartbeatsSeen === 2 ? 'hold' : OK;
      });

      await advance(INTERVAL);
      await advance(INTERVAL);
      await advance(INTERVAL);
      console.log(`[heartbeats] at ${JSON.stringify(heartbeats().map(elapsed))}`);
      expect(heartbeats().map(elapsed), 'the tick while the second heartbeat is unanswered sends none').toEqual([INTERVAL, 2 * INTERVAL]);

      stub.heldTo('PATCH', RUN_PATH)[0].reply(OK);
      await advance(INTERVAL);
      expect(heartbeats().map(elapsed)).toEqual([INTERVAL, 2 * INTERVAL, 4 * INTERVAL]);

      heldStep.reply(STEP_PASSED);
      await settle();
      expect(terminalPatches().map(call => call.body?.status)).toEqual(['completed']);
      await advance(3 * INTERVAL);
      expect(sentAfter(terminalPatches()[0], heartbeats()), 'no heartbeat after the run ended').toEqual([]);
    });

    it('a refresh that never answers is cut off at its budget and the run ends failed', async () => {
      stubHealthyServer(ONE_STEP);
      stub.on('POST', REFRESH_PATH, () => 'hold');
      runner.start(SCOPE);
      await settle();

      await advance(TASK_BUDGET - 1);
      expect(terminalPatches(), 'nothing is finished one millisecond before the budget').toEqual([]);
      await advance(2);

      const heldRefreshes = stub.heldTo('POST', REFRESH_PATH);
      console.log(`[refresh] aborted=${JSON.stringify(heldRefreshes.map(request => request.call.signal?.aborted))}`);
      expect(heldRefreshes.map(request => Boolean(request.call.signal?.aborted))).toEqual([true, true]);
      expect(terminalPatches().map(call => call.body?.status)).toEqual(['failed']);
      expect(store.getState().validationStatus).toBe('failed');
    });
  });

  describe('gates: work is dispatched only while the run is still this tab’s', () => {
    it('a gate answered 500 is sent again each interval and the step waits for the acceptance', async () => {
      stubHealthyServer();
      let gatesSeen = 0;
      stub.on('PATCH', RUN_PATH, call => {
        if (!isGate(call)) return OK;
        gatesSeen += 1;
        return gatesSeen <= 2 ? SERVER_ERROR : OK;
      });

      runner.start(SCOPE);
      await settle();
      await advance(2 * INTERVAL);

      const firstStepGates = gatePatches().filter(call => call.body?.currentStep === STEPS[0]);
      expect(firstStepGates.map(elapsed)).toEqual([0, INTERVAL, 2 * INTERVAL]);
      expect(orderOf(procedureCalls()[0]), 'the step was dispatched only after the third gate').toBeGreaterThan(orderOf(firstStepGates[2]));
    });

    it('a gate never accepted within the heartbeat timeout loses the run: nothing is dispatched and no gate follows', async () => {
      stubHealthyServer();
      stub.on('PATCH', RUN_PATH, call => (isGate(call) ? SERVER_ERROR : OK));

      runner.start(SCOPE);
      await settle();
      await advance(TIMEOUT_MS + INTERVAL);
      const gatesAtTheGiveUp = gatePatches().length;
      await advance(3 * INTERVAL);

      console.log(`[give-up] gates=${gatesAtTheGiveUp} last at ${elapsed(gatePatches().slice(-1)[0])}`);
      expect(elapsed(gatePatches().slice(-1)[0]), 'the last gate was sent before the timeout').toBeLessThan(TIMEOUT_MS);
      expect(gatePatches().length, 'no gate after the give-up').toBe(gatesAtTheGiveUp);
      expect(procedureCalls()).toEqual([]);
      expect(viewOf(store).validationDrivenByThisTab).toBe(false);
    });

    it('an acceptance that arrives the timeout after it was sent (a suspended tab) is confirmed again, and a refusal then dispatches nothing', async () => {
      stubHealthyServer();
      let monotonicNow = 0;
      vi.mocked(performance.now).mockImplementation(() => monotonicNow);
      let gatesSeen = 0;
      stub.on('PATCH', RUN_PATH, call => {
        if (!isGate(call)) return OK;
        gatesSeen += 1;
        if (gatesSeen > 1) return NOT_ACTIVE;
        monotonicNow += TIMEOUT_MS;
        return OK;
      });

      runner.start(SCOPE);
      await settle();

      expect(gatesSeen, 'the stale acceptance was confirmed again before any dispatch').toBe(2);
      expect(procedureCalls()).toEqual([]);
    });

    it('the marking waits for a heartbeat accepted after the last step, and a refused one marks nothing', async () => {
      stubHealthyServer();
      stub.on('PATCH', RUN_PATH, call => (isHeartbeat(call) ? NOT_ACTIVE : OK));

      runner.start(SCOPE);
      await settle();

      const lastProgress = progressPatches().slice(-1)[0];
      console.log(`[marking gate] heartbeats after the last step: ${sentAfter(lastProgress, heartbeats()).length}`);
      expect(sentAfter(lastProgress, heartbeats()), 'a heartbeat was sent as the marking gate').toHaveLength(1);
      expect(markingCalls()).toEqual([]);
      expect(terminalPatches()).toEqual([]);
    });

    it('a terminal PATCH answered 500 once is sent again one interval later and the run ends completed', async () => {
      stubHealthyServer();
      const terminalReplies: StubReply[] = [SERVER_ERROR, OK];
      stub.on('PATCH', RUN_PATH, call => (isTerminal(call) ? (terminalReplies.shift() ?? OK) : OK));

      runner.start(SCOPE);
      await settle();
      await advance(INTERVAL);

      expect(terminalPatches().map(call => call.body?.status)).toEqual(['completed', 'completed']);
      expect(elapsed(terminalPatches()[1]) - elapsed(terminalPatches()[0])).toBe(INTERVAL);
      expect(creations(), 'no second run was created').toHaveLength(1);
      expect(store.getState().validationStatus).toBe('completed');
    });

    it('a terminal PATCH the server applied but whose answer was lost ends the run completed, and later polls start nothing', async () => {
      stubHealthyServer();
      let terminalApplied = false;
      stub.on('PATCH', RUN_PATH, call => {
        if (!isTerminal(call)) return OK;
        if (terminalApplied) return NOT_ACTIVE;
        terminalApplied = true;
        return SERVER_ERROR;
      });
      stub.on('GET', RUN_PATH, () =>
        runReply(
          runRow({
            RunID: FIRST_CREATED_RUN_ID,
            Status: terminalApplied ? 'completed' : 'running',
            IsAlive: !terminalApplied,
            CompletedSteps: STEPS.length,
            TotalSteps: STEPS.length
          })
        )
      );

      runner.start(SCOPE);
      await settle();
      await advance(INTERVAL);

      console.log(`[applied terminal] terminal PATCH statuses: ${JSON.stringify(terminalPatches().map(call => call.body?.status))}`);
      expect(
        terminalPatches().map(call => call.body?.status),
        'the retry was refused because the first write had landed'
      ).toEqual(['completed', 'completed']);
      expect(viewOf(store)).toMatchObject({ validationStatus: 'completed', validationRunID: FIRST_CREATED_RUN_ID, validationHasPendingRequest: false });

      await poll(POLL_TICKS);
      console.log(`[applied terminal] creations after ${POLL_TICKS} polls: ${creations().length}`);
      expect(creations(), 'the upload’s request was served by the completed run, so no second run starts').toHaveLength(1);
      expect(procedureCalls(), 'each step ran once').toHaveLength(STEPS.length);
    });

    it('a step whose name is longer than the run row holds is reported truncated, and the run completes', async () => {
      const longStepName = `Validate${'X'.repeat(VALIDATION_RUN_CURRENT_STEP_MAX_LENGTH)}`;
      stubHealthyServer([longStepName]);
      stub.on('PATCH', RUN_PATH, call =>
        typeof call.body?.currentStep === 'string' && call.body.currentStep.length > VALIDATION_RUN_CURRENT_STEP_MAX_LENGTH
          ? { status: HTTP_BAD_REQUEST, json: { error: 'currentStep is too long' } }
          : OK
      );

      runner.start(SCOPE);
      await settle();

      const sentSteps = gatePatches().map(call => call.body?.currentStep as string);
      console.log(`[long step] gate currentStep lengths: ${JSON.stringify(sentSteps.map(step => step.length))}`);
      expect(sentSteps).toEqual([longStepName.slice(0, VALIDATION_RUN_CURRENT_STEP_MAX_LENGTH)]);
      expect(procedureCalls(), 'the step was dispatched').toHaveLength(1);
      expect(terminalPatches().map(call => call.body?.status)).toEqual(['completed']);
      expect(store.getState().validationStatus).toBe('completed');
    });

    it('no heartbeat is unanswered when the terminal PATCH is sent', async () => {
      stubHealthyServer(ONE_STEP);
      const heldStep = await startAndParkInFirstStep();
      let heartbeatsSeen = 0;
      stub.on('PATCH', RUN_PATH, call => {
        if (!isHeartbeat(call)) return OK;
        heartbeatsSeen += 1;
        return heartbeatsSeen === 1 ? 'hold' : OK;
      });
      await advance(INTERVAL);
      const [heldHeartbeat] = stub.heldTo('PATCH', RUN_PATH);
      expect(heldHeartbeat, 'the timer heartbeat is unanswered').toBeDefined();

      heldStep.reply(STEP_PASSED);
      await settle();
      expect(terminalPatches(), 'no terminal PATCH while a heartbeat is unanswered').toEqual([]);

      heldHeartbeat.reply(OK);
      await settle();
      expect(terminalPatches()).toHaveLength(1);
    });
  });

  describe('a run this tab lost', () => {
    it('a heartbeat answered 409 aborts the step in flight, sends nothing more and stops claiming the run', async () => {
      stubHealthyServer();
      const heldStep = await startAndParkInFirstStep();
      stub.on('PATCH', RUN_PATH, call => (isHeartbeat(call) ? NOT_ACTIVE : OK));

      await advance(INTERVAL);
      const refusedHeartbeat = heartbeats()[0];
      await advance(3 * INTERVAL);

      expect(Boolean(heldStep.call.signal?.aborted), 'the step in flight was aborted').toBe(true);
      expect(procedureCalls()).toHaveLength(1);
      expect(sentAfter(refusedHeartbeat, patches()), 'no write after the refusal').toEqual([]);
      expect(viewOf(store)).toMatchObject({ validationStatus: 'running', validationDrivenByThisTab: false });
    });

    it('a progress PATCH answered 409 stops the loop before the next step', async () => {
      stubHealthyServer();
      stub.on('PATCH', RUN_PATH, call => (isProgress(call) ? NOT_ACTIVE : OK));

      runner.start(SCOPE);
      await settle();

      expect(procedureCalls().map(call => call.path)).toEqual([stepPath(STEPS[0])]);
      expect(markingCalls()).toEqual([]);
      expect(terminalPatches()).toEqual([]);
    });

    it('a refused terminal PATCH claims no result', async () => {
      stubHealthyServer();
      stub.on('PATCH', RUN_PATH, call => (isTerminal(call) ? NOT_ACTIVE : OK));
      const statusesSeen: string[] = [];
      const stopWatching = store.subscribe(state => statusesSeen.push(state.validationStatus));

      runner.start(SCOPE);
      await settle();
      stopWatching();

      console.log(`[statuses] ${JSON.stringify(statusesSeen)}`);
      expect(statusesSeen).not.toContain('completed');
      expect(statusesSeen).not.toContain('failed');
    });

    it('after the loss, the next poll that reads the run dead takes it over, and the upload’s request is served by that run', async () => {
      stubHealthyServer();
      await startAndParkInFirstStep();
      stub.on('PATCH', RUN_PATH, call => (isHeartbeat(call) ? NOT_ACTIVE : OK));
      await advance(INTERVAL);
      expect(store.getState().validationHasPendingRequest, 'the request survives the loss').toBe(true);

      stub.on('PATCH', RUN_PATH, OK);
      stub.on('POST', stepPath(STEPS[0]), STEP_PASSED);
      stub.on('GET', RUN_PATH, runReply(runRow({ RunID: FIRST_CREATED_RUN_ID, IsAlive: false })));
      await poll();

      expect(creations().map(call => call.body?.censusID)).toEqual([SCOPE.censusID, SCOPE.censusID]);
      expect(viewOf(store)).toMatchObject({ validationStatus: 'completed', validationRunID: SECOND_CREATED_RUN_ID, validationHasPendingRequest: false });
    });
  });

  describe('a start that is refused or cannot be recorded', () => {
    it('an uploader refused by another tab’s live run is Waiting, then starts once when that run completes, and later polls send nothing', async () => {
      stubHealthyServer();
      stub.on('POST', RUN_PATH, CONFLICT_WITH_ANOTHER_TABS_RUN);
      stub.on('GET', RUN_PATH, LIVE_RUN_OF_ANOTHER_TAB);
      runner.start(SCOPE);
      await settle();
      expect(viewOf(store)).toMatchObject({ validationStatus: 'waiting', validationHasPendingRequest: true });
      expectNothingDispatchedIn(stub);

      await poll(POLL_TICKS);
      expect(creations(), 'polls while the blocker is alive send no POST').toHaveLength(1);
      expect(store.getState().validationStatus).toBe('waiting');

      stubHealthyServer();
      stub.on('GET', RUN_PATH, COMPLETED_RUN_OF_ANOTHER_TAB);
      await poll();
      expect(creations(), 'one POST once the blocker completed').toHaveLength(2);
      expect(viewOf(store)).toMatchObject({ validationStatus: 'completed', validationRunID: FIRST_CREATED_RUN_ID, validationHasPendingRequest: false });

      await poll(POLL_TICKS);
      expect(creations(), 'the request was served, so no further POST').toHaveLength(2);
    });

    it('a tab with no request that tries to take over a dead run and finds the census locked shows no warning and keeps watching', async () => {
      stubHealthyServer();
      stub.on('GET', RUN_PATH, LIVE_RUN_OF_ANOTHER_TAB);
      await runner.reconcile(SCOPE, 'page-load');
      await settle();
      expect(viewOf(store)).toMatchObject({ validationStatus: 'running', validationRunID: OTHER_TABS_RUN_ID, validationDrivenByThisTab: false });

      stub.on('GET', RUN_PATH, DEAD_RUN_OF_ANOTHER_TAB);
      stub.on('POST', RUN_PATH, SCOPE_LOCKED);
      await poll();

      console.log(`[takeover locked] creations: ${creations().length}, view: ${JSON.stringify(viewOf(store))}`);
      expect(creations(), 'the takeover was attempted').toHaveLength(1);
      expect(store.getState().validationStatus, 'no not-started warning for a census this tab never asked to validate').not.toBe('not_started');
      expect(store.getState().validationNotStartedReason).toBeNull();
      expectNothingDispatchedIn(stub);
    });

    it('a tab with no request refused by a live run Watches it with the progress the refusal names', async () => {
      stubHealthyServer();
      stub.on('POST', RUN_PATH, CONFLICT_WITH_ANOTHER_TABS_RUN);
      runner.runNow(SCOPE);
      await settle();

      expect(viewOf(store)).toMatchObject({ validationStatus: 'running', validationRunID: OTHER_TABS_RUN_ID, validationDrivenByThisTab: false });
      expect(store.getState().validationProgress).toMatchObject({ completed: OTHER_TABS_COMPLETED_STEPS, total: OTHER_TABS_TOTAL_STEPS });
    });

    it('a start refused by the scope lock is Not started, and the next poll tick tries again', async () => {
      stubHealthyServer();
      stub.on('POST', RUN_PATH, SCOPE_LOCKED);
      runner.start(SCOPE);
      await settle();
      expect(viewOf(store)).toMatchObject({ validationStatus: 'not_started', validationNotStartedReason: 'scope-locked', validationHasPendingRequest: true });

      stubHealthyServer();
      await poll();
      expect(creations()).toHaveLength(2);
      expect(store.getState().validationStatus).toBe('completed');
    });

    it.each([
      ['answered 500', () => stub.on('POST', RUN_PATH, SERVER_ERROR)],
      ['answered 200 without a runID', () => stub.on('POST', RUN_PATH, { status: HTTP_OK, json: { conflict: false } })],
      [
        'rejected by the network',
        () =>
          stub.on('POST', RUN_PATH, () => {
            throw FETCH_FAILURE();
          })
      ]
    ])('a creation %s validates nothing, is Not started, and is retried by a return to the tab but not by a poll tick', async (_label, stubCreation) => {
      stubHealthyServer();
      stubCreation();
      runner.start(SCOPE);
      await settle();

      expectNothingDispatchedIn(stub);
      expect(viewOf(store)).toMatchObject({
        validationStatus: 'not_started',
        validationNotStartedReason: 'creation-failed',
        validationHasPendingRequest: true
      });

      await poll(POLL_TICKS);
      expect(creations(), 'a persistent failure is not retried every tick').toHaveLength(1);

      await runner.reconcile(SCOPE, 'visible');
      await settle();
      expect(creations(), 'a return to the tab retries once').toHaveLength(2);
    });

    it('a creation unanswered at the control deadline is Not started at the deadline, not before', async () => {
      stubHealthyServer();
      stub.on('POST', RUN_PATH, () => 'hold');
      runner.start(SCOPE);
      await settle();

      await advance(CONTROL_DEADLINE - 1);
      expect(store.getState().validationStatus).toBe('idle');
      await advance(1);
      expect(viewOf(store)).toMatchObject({ validationStatus: 'not_started', validationNotStartedReason: 'creation-failed' });
      expectNothingDispatchedIn(stub);
    });
  });

  describe('the validation list', () => {
    it.each([
      ['answered 500', SERVER_ERROR],
      ['a 200 that is not JSON, such as a login page', { status: HTTP_OK, text: LOGIN_PAGE_HTML }],
      ['a 200 with no coreValidations', { status: HTTP_OK, json: {} }],
      ['a 500 that carries a list of validations', { ...SERVER_ERROR, json: validationListOf(STEPS) }]
    ])('%s is not "no validations": no creation POST and Not started, never Completed', async (_label, listReply) => {
      stubHealthyServer();
      stub.on('GET', LIST_PATH, listReply);
      runner.start(SCOPE);
      await settle();

      expect(creations()).toEqual([]);
      expect(viewOf(store)).toMatchObject({
        validationStatus: 'not_started',
        validationNotStartedReason: 'creation-failed',
        validationHasPendingRequest: true
      });
    });

    it('a well-formed empty list completes at once and leaves no request', async () => {
      stubHealthyServer([]);
      runner.start(SCOPE);
      await settle();

      expect(creations()).toEqual([]);
      expect(viewOf(store)).toMatchObject({ validationStatus: 'completed', validationHasPendingRequest: false });
    });
  });

  describe('reconcile: what an open tab does with the newest run', () => {
    it('a page load sends no POST for a live run and shows its progress', async () => {
      stubHealthyServer();
      stub.on('GET', RUN_PATH, LIVE_RUN_OF_ANOTHER_TAB);
      await runner.reconcile(SCOPE, 'page-load');
      await settle();

      expect(creations()).toEqual([]);
      expect(viewOf(store)).toMatchObject({ validationStatus: 'running', validationRunID: OTHER_TABS_RUN_ID, validationDrivenByThisTab: false });
      expect(store.getState().validationProgress).toMatchObject({ completed: OTHER_TABS_COMPLETED_STEPS, total: OTHER_TABS_TOTAL_STEPS });
    });

    it.each(['page-load', 'poll', 'visible'] as const)('a %s that reads a dead run takes it over with one POST and drives it to the end', async trigger => {
      stubHealthyServer();
      stub.on('GET', RUN_PATH, DEAD_RUN_OF_ANOTHER_TAB);
      await runner.reconcile(SCOPE, 'page-load');
      if (trigger !== 'page-load') await runner.reconcile(SCOPE, trigger);
      await settle();

      expect(creations()).toHaveLength(1);
      expect(viewOf(store)).toMatchObject({ validationStatus: 'completed', validationRunID: FIRST_CREATED_RUN_ID });
    });

    it('a running row from a server without IsAlive (a rollback) is never taken over', async () => {
      stubHealthyServer();
      const { IsAlive: _omitted, ...rowWithoutLiveness } = runRow({ RunID: OTHER_TABS_RUN_ID });
      stub.on('GET', RUN_PATH, { status: HTTP_OK, json: { run: rowWithoutLiveness } });
      await runner.reconcile(SCOPE, 'page-load');
      await poll(POLL_TICKS);

      expect(creations()).toEqual([]);
      expectNothingDispatchedIn(stub);
    });

    it('a finished run with no request pending is shown as the result and nothing starts', async () => {
      stubHealthyServer();
      stub.on('GET', RUN_PATH, COMPLETED_RUN_OF_ANOTHER_TAB);
      await runner.reconcile(SCOPE, 'page-load');
      await poll(POLL_TICKS);

      expect(creations()).toEqual([]);
      expect(viewOf(store)).toMatchObject({ validationStatus: 'completed', validationRunID: OTHER_TABS_RUN_ID });
    });

    it('a reply for census 1 that arrives after census 2 was opened changes nothing on screen', async () => {
      stubHealthyServer();
      await runner.reconcile(SCOPE, 'page-load');
      stub.on('GET', RUN_PATH, () => 'hold');
      const firstCensusReply = runner.reconcile(SCOPE, 'poll');
      await settle();
      const [heldRead] = stub.heldTo('GET', RUN_PATH);

      stub.on('GET', RUN_PATH, runReply(null));
      await runner.reconcile(OTHER_CENSUS, 'page-load');
      heldRead.reply(DEAD_RUN_OF_ANOTHER_TAB);
      await firstCensusReply;
      await settle();

      expect(creations(), 'the late reply did not take census 1 over').toEqual([]);
      expect(viewOf(store)).toMatchObject({ validationScope: OTHER_CENSUS, validationStatus: 'idle' });
    });
  });

  describe('starts in this tab', () => {
    it('a second start for the same census closes the first run before its creation POST', async () => {
      const { createdRunIDs } = stubHealthyServer();
      const heldStep = await startAndParkInFirstStep();

      runner.start(SCOPE);
      await settle();

      expect(Boolean(heldStep.call.signal?.aborted), 'the first run’s step was aborted').toBe(true);
      expect(cancelPatches().map(call => call.body)).toEqual([{ schema: SCOPE.schema, runID: FIRST_CREATED_RUN_ID, status: 'cancelled' }]);
      expect(createdRunIDs).toEqual([FIRST_CREATED_RUN_ID, SECOND_CREATED_RUN_ID]);
      expect(orderOf(cancelPatches()[0])).toBeLessThan(orderOf(creations()[1]));
    });

    it('a second start during the first creation POST waits for it and closes the run it created', async () => {
      stubHealthyServer();
      stub.on('POST', RUN_PATH, () => 'hold');
      runner.start(SCOPE);
      await settle();
      const [heldCreation] = stub.heldTo('POST', RUN_PATH);

      stub.on('POST', RUN_PATH, createdRun(SECOND_CREATED_RUN_ID));
      runner.start(SCOPE);
      await settle();
      expect(creations(), 'no second creation POST while the first is unanswered').toHaveLength(1);

      heldCreation.reply(createdRun(FIRST_CREATED_RUN_ID));
      await settle();

      expect(cancelPatches().map(call => call.body?.runID)).toEqual([FIRST_CREATED_RUN_ID]);
      expect(orderOf(cancelPatches()[0])).toBeLessThan(orderOf(creations()[1]));
      expect(viewOf(store)).toMatchObject({ validationStatus: 'completed', validationRunID: SECOND_CREATED_RUN_ID });
    });

    it('a start for another census leaves the first run driven', async () => {
      stubHealthyServer();
      const heldStep = await startAndParkInFirstStep();
      stub.on('POST', stepPath(STEPS[0]), STEP_PASSED);

      runner.start(OTHER_CENSUS);
      await settle();
      expect(Boolean(heldStep.call.signal?.aborted)).toBe(false);
      expect(cancelPatches()).toEqual([]);

      heldStep.reply(STEP_PASSED);
      await settle();
      expect(
        terminalPatches()
          .map(call => call.body?.runID)
          .sort()
      ).toEqual([FIRST_CREATED_RUN_ID, SECOND_CREATED_RUN_ID]);
    });

    it('Run validation is ignored while this tab is starting or driving a run for the census', async () => {
      stubHealthyServer();
      await startAndParkInFirstStep();

      runner.runNow(SCOPE);
      await settle();

      expect(creations()).toHaveLength(1);
      expect(cancelPatches()).toEqual([]);
    });
  });
});
