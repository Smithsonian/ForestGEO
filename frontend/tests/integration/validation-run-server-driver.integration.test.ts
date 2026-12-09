/**
 * runCensusValidations as the driver of its validation run (#611): heartbeat, exits, and what it does when it
 * loses the run. Real pooled ConnectionManager, the statement harness and a side connection: the cases park a
 * step or a record write at a barrier before its statement reaches a connection, and prove through the statement
 * log and the run row, read on the side connection, that the heartbeat timer keeps renewing the run meanwhile.
 *
 * Prerequisites: docker compose up -d mysql. Run only through the relay's integration lock script.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import ConnectionManager from '@/lib/db/connectionmanager';
import { getPoolMonitorInstance } from '@/lib/db/poolmonitorsingleton';
import { cleanupTestMeasurements, setupTestDatabase, teardownTestDatabase, type TestData, type TestDatabaseConfig } from '../setup/local-db-setup';
import {
  type Barrier,
  BARRIER_DEADLINE_MS,
  BarrierDeadlineError,
  createStatementHarness,
  matching,
  runBarrierScenario,
  sleep,
  withinDeadline,
  type RecordedStatement,
  type StatementHarness
} from '../setup/core-measurement-window-harness';
import { CLEAN_FIXTURE_ROW_COUNT, countOf, openSideConnection, stageCleanFixtureRows } from '../setup/unresolved-measurement-fixtures';
import { ingestBatch } from '@/lib/uploads/ingest-batch';
import { runCensusValidations, type CensusValidationSummary, type RunCensusValidationsParams } from '@/lib/uploads/validation-orchestrator';

vi.mock('@/ailogger', () => ({
  default: {
    info: (message: string) => console.log(`[ailogger.info] ${message}`),
    warn: (message: string) => console.log(`[ailogger.warn] ${message}`),
    error: (message: string, ...rest: unknown[]) => console.log(`[ailogger.error] ${message}`, ...rest)
  }
}));

const LOCAL_SQL_HOSTS = ['localhost', '127.0.0.1'];
const SIDE_LOCK_WAIT_SECONDS = 10;
const CLEAN_FILE = 'server-driver-clean.csv';
const CLEAN_BATCH = 'serverdriverbatch';
const CHANGED_BY = 'server-driver@forestgeo.test';
const SHORT_HEARTBEAT_INTERVAL_MS = 400;
/** Longer than any case runs, so no heartbeat fires and the terminal write is the only detector. */
const NO_HEARTBEAT_INTERVAL_MS = 10 * 60 * 1000;
/** DATETIME has one-second precision: parked this long, at least two distinct seconds are written. */
const STEP_PARKED_MS = 2_500;
const ONE_SECOND = 1;
const MACROTASK = 0;
const FIRST_OCCURRENCE = 1;
const STATEMENT_POLL_INTERVAL_MS = 50;
/** Three ticks of the short interval: a second tick would have started by then if the first beat did not block it. */
const SLOW_HEARTBEAT_PARKED_MS = 3 * SHORT_HEARTBEAT_INTERVAL_MS;
const SERVER_DRIVER_TEST_TIMEOUT_MS = 120_000;
const SETUP_TIMEOUT_MS = 120_000;
const PENDING_ROWS_SQL = 'SELECT COUNT(*) AS total FROM coremeasurements WHERE CensusID = ? AND StemGUID IS NOT NULL AND IsValidated IS NULL';

const HEARTBEAT_STATEMENT = matching(/SET LastHeartbeatAt = NOW\(\)/);
const STEP_STATEMENT = matching(/insert\s+into\s+\S*measurement_error_log/i);
const CURRENT_STEP_STATEMENT = matching(/SET CurrentStep = \?/);
const TERMINAL_STATEMENT = matching(/SET Status = \?, CompletedAt = NOW\(\)/);
const PROGRESS_STATEMENT = matching(/SET CompletedSteps = \?, FailedSteps = \?/);
const MARKING_STATEMENT = matching(/SET cm\.IsValidated = CASE/);
const SUMMARY_REFRESH_STATEMENT = matching(/DELETE FROM \S*measurementssummary WHERE PlotID = \? AND CensusID = \?/);
const FULL_TABLE_REFRESH_STATEMENT = matching(/DELETE FROM \S*viewfulltable WHERE PlotID = \? AND CensusID = \?/);

class InjectedProgressFailure extends Error {
  constructor() {
    super('injected progress failure');
    this.name = 'InjectedProgressFailure';
  }
}

class InjectedGateFailure extends Error {
  constructor() {
    super('injected step gate failure');
    this.name = 'InjectedGateFailure';
  }
}

class InjectedHeartbeatFailure extends Error {
  constructor() {
    super('injected heartbeat failure');
    this.name = 'InjectedHeartbeatFailure';
  }
}

interface RunSnapshot extends RowDataPacket {
  RunID: number;
  Status: string;
  CompletedSteps: number;
  FailedSteps: number;
  CurrentStep: string | null;
  StartedAt: string;
  LastHeartbeatAt: string | null;
  CompletedAt: string | null;
}

describe('runCensusValidations as the driver of its run (#611)', () => {
  let connection: Connection;
  let side: Connection;
  let testData: TestData;
  let config: TestDatabaseConfig;
  let schema: string;
  let plotID: number;
  let censusID: number;
  let realManager: ConnectionManager;

  beforeAll(async () => {
    if (!LOCAL_SQL_HOSTS.includes(process.env.AZURE_SQL_SERVER ?? '')) throw new Error('Real ConnectionManager requires a local database');
    const setup = await setupTestDatabase();
    connection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    schema = config.database;
    plotID = testData.plots[0].plotID;
    censusID = testData.census[0].censusID;
    realManager = ConnectionManager.getInstance();
    side = await openSideConnection(schema, SIDE_LOCK_WAIT_SECONDS);
    console.log(`[setup] schema=${schema} plot=${plotID} census=${censusID}`);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await side.end();
      await getPoolMonitorInstance().closeAllConnections();
    } finally {
      await teardownTestDatabase(connection, config);
    }
  });

  beforeEach(async () => {
    await cleanupTestMeasurements(connection, testData, { additionalTables: ['unifiedchangelog'] });
    await connection.query('DELETE FROM validation_runs');
    const staged = await stageCleanFixtureRows(realManager, { schema, fileName: CLEAN_FILE, batchID: CLEAN_BATCH, plotID, censusID, changedBy: CHANGED_BY });
    expect(staged).toBe(CLEAN_FIXTURE_ROW_COUNT);
    await ingestBatch(realManager, { schema, fileID: CLEAN_FILE, batchID: CLEAN_BATCH, expectedScope: { plotID, censusID }, changedBy: CHANGED_BY });
    expect(await pendingRowCount()).toBe(CLEAN_FIXTURE_ROW_COUNT);
  });

  async function readRun(): Promise<RunSnapshot> {
    const [rows] = await side.query<RunSnapshot[]>(
      `SELECT RunID, Status, CompletedSteps, FailedSteps, CurrentStep,
              DATE_FORMAT(StartedAt, '%Y-%m-%d %H:%i:%s') AS StartedAt,
              DATE_FORMAT(LastHeartbeatAt, '%Y-%m-%d %H:%i:%s') AS LastHeartbeatAt,
              DATE_FORMAT(CompletedAt, '%Y-%m-%d %H:%i:%s') AS CompletedAt
       FROM validation_runs ORDER BY RunID DESC LIMIT 1`
    );
    if (rows.length === 0) throw new Error('no validation run row exists');
    return rows[0];
  }

  async function pendingRowCount(): Promise<number> {
    return countOf(side, PENDING_ROWS_SQL, [censusID]);
  }

  async function secondsBetween(earlier: string, later: string): Promise<number> {
    const [rows] = await side.query<RowDataPacket[]>('SELECT TIMESTAMPDIFF(SECOND, ?, ?) AS seconds', [earlier, later]);
    return Number(rows[0].seconds);
  }

  function heartbeatStatementsAfter(harness: StatementHarness, sequence: number) {
    return harness.statements.filter(statement => statement.sequence > sequence && HEARTBEAT_STATEMENT(statement));
  }

  function statementCount(harness: StatementHarness, matcher: ReturnType<typeof matching>): number {
    return harness.statements.filter(matcher).length;
  }

  async function untilStatementLogged(harness: StatementHarness, isAwaited: (statement: RecordedStatement) => boolean): Promise<RecordedStatement> {
    const giveUpAt = Date.now() + BARRIER_DEADLINE_MS;
    while (Date.now() < giveUpAt) {
      const found = harness.statements.find(isAwaited);
      if (found) return found;
      await sleep(STATEMENT_POLL_INTERVAL_MS);
    }
    throw new BarrierDeadlineError('an awaited statement to be logged', harness.renderStatementLog());
  }

  async function cancelRunFromTheSide(): Promise<void> {
    await side.query(`UPDATE validation_runs SET Status = 'cancelled', CompletedAt = NOW() WHERE Status = 'running'`);
  }

  async function printScenario(label: string, harness: StatementHarness): Promise<void> {
    console.log(`[${label}] run row: ${JSON.stringify(await readRun())}`);
    console.log(`[${label}] statements:\n${harness.renderStatementLog()}`);
  }

  function startDriver(
    harness: StatementHarness,
    heartbeatIntervalMs: number,
    onStep?: RunCensusValidationsParams['onStep']
  ): Promise<CensusValidationSummary> {
    return harness.track(runCensusValidations(realManager, { schema, plotID, censusID, heartbeatIntervalMs, onStep }));
  }

  async function untilRefusedHeartbeatAfterCancel(harness: StatementHarness): Promise<void> {
    await cancelRunFromTheSide();
    const cancelSequence = harness.statements.length;
    await untilStatementLogged(harness, statement => statement.sequence > cancelSequence && HEARTBEAT_STATEMENT(statement) && statement.settled);
    await sleep(MACROTASK);
  }

  async function totalStepsOfTheRun(): Promise<number> {
    const [rows] = await side.query<RowDataPacket[]>('SELECT TotalSteps FROM validation_runs ORDER BY RunID DESC LIMIT 1');
    return Number(rows[0].TotalSteps);
  }

  describe('heartbeat', () => {
    it(
      "renews the run while a step's statement is parked, then completes",
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          const stepBarrier = harness.placeBarrier(STEP_STATEMENT, FIRST_OCCURRENCE, 'before');
          const summaryPromise = startDriver(harness, SHORT_HEARTBEAT_INTERVAL_MS);
          await withinDeadline(stepBarrier.reached, 'first step statement reached', harness.renderStatementLog);

          const first = await readRun();
          await sleep(STEP_PARKED_MS);
          const second = await readRun();
          console.log(`[heartbeat] while parked: first=${JSON.stringify(first)} second=${JSON.stringify(second)}`);
          stepBarrier.release();
          const summary = await withinDeadline(summaryPromise, 'driver to finish after release', harness.renderStatementLog);
          const lastSequenceAtReturn = harness.statements.length;
          await sleep(2 * SHORT_HEARTBEAT_INTERVAL_MS);
          await printScenario('heartbeat', harness);

          expect(first.Status).toBe('running');
          expect(first.LastHeartbeatAt).not.toBeNull();
          expect(second.CurrentStep).toBe(first.CurrentStep);
          expect(await secondsBetween(first.LastHeartbeatAt as string, second.LastHeartbeatAt as string)).toBeGreaterThanOrEqual(ONE_SECOND);
          expect(summary.conflict).toBe(false);
          expect((await readRun()).Status).toBe('completed');
          expect(await pendingRowCount()).toBe(0);
          expect(heartbeatStatementsAfter(harness, lastSequenceAtReturn)).toEqual([]);
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );
  });

  describe('heartbeat resilience', () => {
    it(
      'a heartbeat that throws is retried and does not lose the run',
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          const failedHeartbeat = harness.injectAfter(HEARTBEAT_STATEMENT, FIRST_OCCURRENCE, () => new InjectedHeartbeatFailure());
          const stepBarrier = harness.placeBarrier(STEP_STATEMENT, FIRST_OCCURRENCE, 'before');
          const summaryPromise = startDriver(harness, SHORT_HEARTBEAT_INTERVAL_MS);
          await withinDeadline(stepBarrier.reached, 'first step statement reached', harness.renderStatementLog);

          const throwingHeartbeat = await withinDeadline(
            untilStatementLogged(harness, HEARTBEAT_STATEMENT),
            'the heartbeat that is made to throw',
            harness.renderStatementLog
          );
          const retriedHeartbeat = await withinDeadline(
            untilStatementLogged(harness, statement => statement.sequence > throwingHeartbeat.sequence && HEARTBEAT_STATEMENT(statement) && statement.settled),
            'a heartbeat issued after the thrown one to settle',
            harness.renderStatementLog
          );
          stepBarrier.release();
          const summary = await withinDeadline(summaryPromise, 'driver to finish after the retried heartbeat', harness.renderStatementLog);
          await printScenario('heartbeat that throws', harness);
          console.log(`[heartbeat that throws] thrown=#${throwingHeartbeat.sequence} retried=#${retriedHeartbeat.sequence}`);

          expect(failedHeartbeat.fired()).toBe(true);
          expect(retriedHeartbeat.sequence).toBeGreaterThan(throwingHeartbeat.sequence);
          expect(summary.conflict).toBe(false);
          expect((await readRun()).Status).toBe('completed');
          expect(await pendingRowCount()).toBe(0);
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );

    it(
      'a slow heartbeat is not overlapped by the next tick',
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          const stepBarrier = harness.placeBarrier(STEP_STATEMENT, FIRST_OCCURRENCE, 'before');
          const heartbeatBarrier = harness.placeBarrier(HEARTBEAT_STATEMENT, FIRST_OCCURRENCE, 'before');
          const summaryPromise = startDriver(harness, SHORT_HEARTBEAT_INTERVAL_MS);
          await withinDeadline(stepBarrier.reached, 'first step statement reached', harness.renderStatementLog);
          await withinDeadline(heartbeatBarrier.reached, 'first heartbeat statement parked', harness.renderStatementLog);

          await sleep(SLOW_HEARTBEAT_PARKED_MS);
          const heartbeatsWhileParked = statementCount(harness, HEARTBEAT_STATEMENT);
          const parkedHeartbeatSequence = harness.statements.filter(HEARTBEAT_STATEMENT)[0].sequence;
          heartbeatBarrier.release();
          const nextHeartbeat = await withinDeadline(
            untilStatementLogged(harness, statement => statement.sequence > parkedHeartbeatSequence && HEARTBEAT_STATEMENT(statement) && statement.settled),
            'a heartbeat after the parked one to settle',
            harness.renderStatementLog
          );
          stepBarrier.release();
          const summary = await withinDeadline(summaryPromise, 'driver to finish after the slow heartbeat', harness.renderStatementLog);
          await printScenario('slow heartbeat', harness);
          console.log(`[slow heartbeat] heartbeats while parked=${heartbeatsWhileParked} next=#${nextHeartbeat.sequence}`);

          expect(heartbeatsWhileParked).toBe(FIRST_OCCURRENCE);
          expect(nextHeartbeat.sequence).toBeGreaterThan(parkedHeartbeatSequence);
          expect(summary.conflict).toBe(false);
          expect((await readRun()).Status).toBe('completed');
          expect(await pendingRowCount()).toBe(0);
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );
  });

  describe('exits', () => {
    it(
      'a thrown record write rejects and leaves no heartbeat behind',
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          harness.injectAfter(PROGRESS_STATEMENT, FIRST_OCCURRENCE, () => new InjectedProgressFailure());
          const summaryPromise = startDriver(harness, SHORT_HEARTBEAT_INTERVAL_MS);

          await expect(withinDeadline(summaryPromise, 'driver to reject', harness.renderStatementLog)).rejects.toBeInstanceOf(InjectedProgressFailure);
          const lastSequenceAtRejection = harness.statements.length;
          await sleep(2 * SHORT_HEARTBEAT_INTERVAL_MS);
          await printScenario('thrown exit', harness);

          expect(heartbeatStatementsAfter(harness, lastSequenceAtRejection)).toEqual([]);
          expect((await readRun()).Status).toBe('failed');
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );
  });

  describe('lost run (a)', () => {
    it(
      'a run cancelled during a step starts no later step, marks nothing and refreshes nothing',
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          const stepBarrier = harness.placeBarrier(STEP_STATEMENT, FIRST_OCCURRENCE, 'before');
          const summaryPromise = startDriver(harness, NO_HEARTBEAT_INTERVAL_MS);
          await withinDeadline(stepBarrier.reached, 'first step statement reached', harness.renderStatementLog);

          await cancelRunFromTheSide();
          const cancelled = await readRun();
          const currentStepWritesAtCancel = statementCount(harness, CURRENT_STEP_STATEMENT);
          stepBarrier.release();
          const summary = await withinDeadline(summaryPromise, 'driver to stop after the cancel', harness.renderStatementLog);
          await printScenario('lost run (a)', harness);

          expect(summary.conflict).toBe(true);
          expect(currentStepWritesAtCancel).toBe(FIRST_OCCURRENCE);
          expect(statementCount(harness, CURRENT_STEP_STATEMENT)).toBe(currentStepWritesAtCancel);
          expect(statementCount(harness, MARKING_STATEMENT)).toBe(0);
          expect(statementCount(harness, SUMMARY_REFRESH_STATEMENT)).toBe(0);
          expect(statementCount(harness, FULL_TABLE_REFRESH_STATEMENT)).toBe(0);
          expect(await pendingRowCount()).toBe(CLEAN_FIXTURE_ROW_COUNT);
          expect(await readRun()).toEqual(cancelled);
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );
  });

  describe('drain', () => {
    it(
      'a heartbeat still in flight at the end is awaited and none follows',
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          const refreshBarrier = harness.placeBarrier(FULL_TABLE_REFRESH_STATEMENT, FIRST_OCCURRENCE, 'before');
          const summaryPromise = startDriver(harness, SHORT_HEARTBEAT_INTERVAL_MS);
          await withinDeadline(refreshBarrier.reached, 'last record write reached', harness.renderStatementLog);

          const heartbeatBarrier = harness.placeBarrier(HEARTBEAT_STATEMENT, FIRST_OCCURRENCE, 'before');
          await withinDeadline(heartbeatBarrier.reached, 'a heartbeat statement parked', harness.renderStatementLog);
          const parkedHeartbeatSequence = harness.statements.filter(HEARTBEAT_STATEMENT).at(-1)!.sequence;
          refreshBarrier.release();

          let settled = false;
          summaryPromise.then(
            () => (settled = true),
            () => (settled = true)
          );
          await sleep(SHORT_HEARTBEAT_INTERVAL_MS);
          const settledWhileHeartbeatParked = settled;
          heartbeatBarrier.release();
          const summary = await withinDeadline(summaryPromise, 'driver to finish after the heartbeat is released', harness.renderStatementLog);
          await sleep(2 * SHORT_HEARTBEAT_INTERVAL_MS);
          await printScenario('drain', harness);

          expect(settledWhileHeartbeatParked).toBe(false);
          expect(summary.conflict).toBe(false);
          expect(heartbeatStatementsAfter(harness, parkedHeartbeatSequence)).toEqual([]);
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );
  });

  describe('lost run (b)', () => {
    it(
      'a heartbeat refused while the marking is in flight stops the run before any refresh',
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          const markingBarrier = harness.placeBarrier(MARKING_STATEMENT, FIRST_OCCURRENCE, 'before');
          const summaryPromise = startDriver(harness, SHORT_HEARTBEAT_INTERVAL_MS);
          await withinDeadline(markingBarrier.reached, 'marking statement reached', harness.renderStatementLog);

          await cancelRunFromTheSide();
          const cancelSequence = harness.statements.length;
          await untilStatementLogged(harness, statement => statement.sequence > cancelSequence && HEARTBEAT_STATEMENT(statement) && statement.settled);
          await sleep(MACROTASK);
          markingBarrier.release();
          const summary = await withinDeadline(summaryPromise, 'driver to stop after the refused heartbeat', harness.renderStatementLog);
          await printScenario('lost run (b)', harness);

          expect(summary.conflict).toBe(true);
          expect(statementCount(harness, SUMMARY_REFRESH_STATEMENT)).toBe(0);
          expect(statementCount(harness, FULL_TABLE_REFRESH_STATEMENT)).toBe(0);
          expect((await readRun()).Status).toBe('cancelled');
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );
  });

  describe('lost run (c)', () => {
    it(
      'a terminal write that matches nothing returns a conflict and throws nothing',
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          const refreshBarrier = harness.placeBarrier(FULL_TABLE_REFRESH_STATEMENT, FIRST_OCCURRENCE, 'before');
          const summaryPromise = startDriver(harness, NO_HEARTBEAT_INTERVAL_MS);
          await withinDeadline(refreshBarrier.reached, 'last record write reached', harness.renderStatementLog);

          await cancelRunFromTheSide();
          const cancelled = await readRun();
          refreshBarrier.release();
          const summary = await withinDeadline(summaryPromise, 'driver to return after its terminal write was refused', harness.renderStatementLog);
          await printScenario('lost run (c)', harness);

          expect(summary.conflict).toBe(true);
          expect(await pendingRowCount()).toBe(0);
          const finalRun = await readRun();
          expect(finalRun.Status).toBe('cancelled');
          expect(finalRun.CompletedAt).toBe(cancelled.CompletedAt);
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );
  });

  describe('lost run (d): a reply that reaches the driver after the timer saw the refusal', () => {
    it(
      'an accepted step gate whose reply is held until the refusal was handled dispatches no step',
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          const gateReplyBarrier = harness.placeBarrier(CURRENT_STEP_STATEMENT, FIRST_OCCURRENCE, 'after');
          const summaryPromise = startDriver(harness, SHORT_HEARTBEAT_INTERVAL_MS);
          await withinDeadline(gateReplyBarrier.reached, 'step gate accepted and its reply held', harness.renderStatementLog);

          await untilRefusedHeartbeatAfterCancel(harness);
          const sequenceBeforeRelease = harness.statements.length;
          gateReplyBarrier.release();
          const summary = await withinDeadline(summaryPromise, 'driver to stop after the held reply is released', harness.renderStatementLog);
          const statementsAfterRelease = harness.statements.filter(statement => statement.sequence > sequenceBeforeRelease && !HEARTBEAT_STATEMENT(statement));
          await printScenario('lost run (d) step gate', harness);

          expect(summary.conflict).toBe(true);
          expect(summary.runLost).toBe(true);
          expect(statementsAfterRelease.map(statement => statement.sql)).toEqual([]);
          expect(await pendingRowCount()).toBe(CLEAN_FIXTURE_ROW_COUNT);
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );

    it(
      'an accepted marking gate whose reply is held until the refusal was handled marks nothing',
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          let markingGateReplyBarrier!: Barrier;
          let markingGateReplyHeld!: () => void;
          const markingGateReplyPlaced = new Promise<void>(resolve => (markingGateReplyHeld = resolve));
          const holdTheGateAfterTheLastStep = async (_stepName: string, completedSteps: number, failedSteps: number) => {
            if (completedSteps + failedSteps < (await totalStepsOfTheRun())) return;
            const stepsEndedAt = harness.statements.length;
            await untilStatementLogged(harness, statement => statement.sequence > stepsEndedAt && HEARTBEAT_STATEMENT(statement) && statement.settled);
            const timerBeatEndedAt = harness.statements.length;
            markingGateReplyBarrier = harness.placeBarrier(
              matching(/SET LastHeartbeatAt = NOW\(\)/, statement => statement.sequence > timerBeatEndedAt),
              FIRST_OCCURRENCE,
              'after'
            );
            markingGateReplyHeld();
          };
          const summaryPromise = startDriver(harness, SHORT_HEARTBEAT_INTERVAL_MS, holdTheGateAfterTheLastStep);
          await withinDeadline(markingGateReplyPlaced, 'barrier on the marking gate placed after the last step', harness.renderStatementLog);
          await withinDeadline(markingGateReplyBarrier.reached, 'marking gate accepted and its reply held', harness.renderStatementLog);

          await untilRefusedHeartbeatAfterCancel(harness);
          markingGateReplyBarrier.release();
          const summary = await withinDeadline(summaryPromise, 'driver to stop after the held reply is released', harness.renderStatementLog);
          await printScenario('lost run (d) marking gate', harness);

          expect(summary.conflict).toBe(true);
          expect(summary.runLost).toBe(true);
          expect(statementCount(harness, MARKING_STATEMENT)).toBe(0);
          expect(await pendingRowCount()).toBe(CLEAN_FIXTURE_ROW_COUNT);
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );

    it(
      'a step gate that throws after the refusal was seen returns the lost run and attempts no terminal write',
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          const failedGate = harness.injectAfter(CURRENT_STEP_STATEMENT, FIRST_OCCURRENCE, () => new InjectedGateFailure());
          const gateReplyBarrier = harness.placeBarrier(CURRENT_STEP_STATEMENT, FIRST_OCCURRENCE, 'after');
          const summaryPromise = startDriver(harness, SHORT_HEARTBEAT_INTERVAL_MS);
          await withinDeadline(gateReplyBarrier.reached, 'step gate accepted and its reply held', harness.renderStatementLog);

          await untilRefusedHeartbeatAfterCancel(harness);
          gateReplyBarrier.release();
          const summary = await withinDeadline(summaryPromise, 'driver to return after the gate threw', harness.renderStatementLog);
          await printScenario('lost run (d) gate throws', harness);

          expect(failedGate.fired()).toBe(true);
          expect(summary.conflict).toBe(true);
          expect(summary.runLost).toBe(true);
          expect(statementCount(harness, TERMINAL_STATEMENT)).toBe(0);
          expect((await readRun()).Status).toBe('cancelled');
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );

    it(
      'a step gate that throws with the run still active rejects and marks the run failed',
      async () => {
        const harness = createStatementHarness(realManager);
        await runBarrierScenario(harness, async () => {
          harness.injectAfter(CURRENT_STEP_STATEMENT, FIRST_OCCURRENCE, () => new InjectedGateFailure());
          const summaryPromise = startDriver(harness, SHORT_HEARTBEAT_INTERVAL_MS);

          await expect(withinDeadline(summaryPromise, 'driver to reject', harness.renderStatementLog)).rejects.toBeInstanceOf(InjectedGateFailure);
          await printScenario('gate throws, run active', harness);

          expect(statementCount(harness, TERMINAL_STATEMENT)).toBe(FIRST_OCCURRENCE);
          expect((await readRun()).Status).toBe('failed');
        });
      },
      SERVER_DRIVER_TEST_TIMEOUT_MS
    );
  });
});
