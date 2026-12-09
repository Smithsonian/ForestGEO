/**
 * Validation-run heartbeat (#611): liveness, takeover, fenced writes, the request contract of
 * /api/validations/run, and both consumers of the scope probe, on the real ConnectionManager and local MySQL.
 *
 * Rows are aged in SQL (DATE_SUB(NOW(), ...)), never with a JavaScript clock, because liveness is decided by
 * the database clock. Every case prints the validation_runs rows before and after.
 *
 * Prerequisites: docker compose up -d mysql. Run only through the relay's integration lock script.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Session } from 'next-auth';
import type { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { cleanupTestMeasurements, setupTestDatabase, teardownTestDatabase, type TestData } from '../setup/local-db-setup';
import { HTTPResponses } from '@/config/macros';

vi.mock('@/auth', () => ({
  auth: vi.fn(async () => ({ user: { email: 'heartbeat-admin@forestgeo.test', userStatus: 'global', sites: [] } }))
}));

vi.mock('@/ailogger', () => ({
  default: {
    info: (message: string) => console.log(`[ailogger.info] ${message}`),
    warn: (message: string) => console.log(`[ailogger.warn] ${message}`),
    error: (message: string, ...rest: unknown[]) => console.log(`[ailogger.error] ${message}`, ...rest)
  }
}));

vi.mock('@/config/uploadsessiontracker', async () => {
  const actual = await vi.importActual<typeof import('@/config/uploadsessiontracker')>('@/config/uploadsessiontracker');
  return { ...actual, ensureUploadSessionsTable: async () => undefined };
});

vi.mock('@/config/editplan/authorization', async () => {
  const actual = await vi.importActual<typeof import('@/config/editplan/authorization')>('@/config/editplan/authorization');
  return { ...actual, createFreshAuthorizationCheck: () => async () => undefined };
});

import { auth } from '@/auth';
import ConnectionManager from '@/lib/db/connectionmanager';
import { safeFormatQuery } from '@/lib/db/sqlsecurity';
import { GET, PATCH, POST } from '@/app/api/validations/run/route';
import { POST as matchPOST } from '@/app/api/revisionupload/route';
import { POST as applyPOST } from '@/app/api/revisionupload/apply/route';
import { createValidationRunRecord, LEGACY_RUN_STALE_THRESHOLD_MINUTES, VALIDATION_RUN_ALIVE_PREDICATE_SQL } from '@/lib/validations/run-records';
import { openSideConnection } from '../setup/unresolved-measurement-fixtures';
import { assertNoActiveMeasurementScopeConflict, ScopeBusyError } from '@/config/editplan/scopeguard';
import { runInLockedMeasurementScope } from '@/lib/validations/locked-measurement-scope';
import { ensureEditOperationsTable } from '@/config/editoperations';

process.env.AUTH_SECRET ??= 'test_secret';

const LOCAL_SQL_HOSTS = ['localhost', '127.0.0.1'];
const RUN_ENDPOINT = 'http://localhost/api/validations/run';
const EMPTY_ROUTE_CONTEXT = { params: Promise.resolve({}) };
const ADMIN_SESSION = { user: { email: 'heartbeat-admin@forestgeo.test', userStatus: 'global', sites: [] } } as unknown as Session;
const OUT_OF_SCOPE_SCHEMA = 'forestgeo_panama';
const NOT_ACTIVE_CODE = 'VALIDATION_RUN_NOT_ACTIVE';

const TOTAL_STEPS = 12;
const HEARTBEAT_TIMEOUT_SECONDS = 150;
const ONE_SECOND_PAST_THE_TIMEOUT = HEARTBEAT_TIMEOUT_SECONDS + 1;
const FIVE_MINUTES_SECONDS = 5 * 60;
const THREE_MINUTES_SECONDS = 3 * 60;
const THREE_HOURS_SECONDS = 3 * 60 * 60;
const FOURTEEN_MINUTES_SECONDS = 14 * 60;
const SIXTEEN_MINUTES_SECONDS = 16 * 60;
const FRESH_HEARTBEAT_SECONDS = 10;
const LIVE_RUN_COMPLETED_STEPS = 5;
const CONCURRENT_STARTERS = 6;
const ONE_ABOVE_MYSQL_SIGNED_INT_MAX = 2_147_483_648;
const CURRENT_STEP_ONE_OVER_THE_COLUMN = 'x'.repeat(101);
const REVISION_TREE_TAG = 'HEARTBEAT01';
const REVISION_STEM_TAG = 'HBSTEM01';
const CENSUS_DESCRIPTION_MARKER = 'issue-611 guarded mutation';

type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

interface RunSnapshot extends RowDataPacket {
  RunID: number;
  Status: RunStatus;
  CompletedSteps: number;
  FailedSteps: number;
  CurrentStep: string | null;
  StartedAt: string;
  LastHeartbeatAt: string | null;
  CompletedAt: string | null;
  startedSecondsAgo: number;
  heartbeatSecondsAgo: number | null;
}

describe('validation run heartbeat (#611)', () => {
  let connection: Connection;
  let testData: TestData;
  let config: { database: string };
  let schema: string;
  let plotID: number;
  let censusID: number;
  const connectionManager = ConnectionManager.getInstance();

  beforeAll(async () => {
    if (!LOCAL_SQL_HOSTS.includes(process.env.AZURE_SQL_SERVER ?? '')) throw new Error('Real ConnectionManager requires a local database');
    const setup = await setupTestDatabase();
    connection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    schema = config.database;
    plotID = testData.plots[0].plotID;
    censusID = testData.census[0].censusID;
    await ensureEditOperationsTable(connectionManager, schema);
    console.log(`[setup] schema=${schema} plot=${plotID} census=${censusID}`);
  }, 120_000);

  afterAll(async () => {
    await connectionManager.closeConnection();
    await teardownTestDatabase(connection, config);
  });

  beforeEach(async () => {
    await cleanupTestMeasurements(connection, testData);
    await connection.query('DELETE FROM validation_runs');
    await connection.query('DELETE FROM unifiedchangelog');
    await connection.query('DELETE FROM edit_operations');
  });

  async function seedRun(row: { status?: RunStatus; startedSecondsAgo: number; heartbeatSecondsAgo: number | null; completedSteps?: number }): Promise<number> {
    const [result] = await connection.query<ResultSetHeader>(
      `INSERT INTO validation_runs (PlotID, CensusID, TotalSteps, CompletedSteps, Status, StartedAt, LastHeartbeatAt)
       VALUES (?, ?, ?, ?, ?, DATE_SUB(NOW(), INTERVAL ? SECOND), IF(? IS NULL, NULL, DATE_SUB(NOW(), INTERVAL ? SECOND)))`,
      [plotID, censusID, TOTAL_STEPS, row.completedSteps ?? 0, row.status ?? 'running', row.startedSecondsAgo, row.heartbeatSecondsAgo, row.heartbeatSecondsAgo]
    );
    return result.insertId;
  }

  async function readRuns(): Promise<RunSnapshot[]> {
    const [rows] = await connection.query<RunSnapshot[]>(
      `SELECT RunID, Status, CompletedSteps, FailedSteps, CurrentStep,
              DATE_FORMAT(StartedAt, '%Y-%m-%d %H:%i:%s') AS StartedAt,
              DATE_FORMAT(LastHeartbeatAt, '%Y-%m-%d %H:%i:%s') AS LastHeartbeatAt,
              DATE_FORMAT(CompletedAt, '%Y-%m-%d %H:%i:%s') AS CompletedAt,
              TIMESTAMPDIFF(SECOND, StartedAt, NOW()) AS startedSecondsAgo,
              TIMESTAMPDIFF(SECOND, LastHeartbeatAt, NOW()) AS heartbeatSecondsAgo
       FROM validation_runs ORDER BY RunID`
    );
    return rows;
  }

  async function readRun(runID: number): Promise<RunSnapshot> {
    const run = (await readRuns()).find(row => row.RunID === runID);
    if (!run) throw new Error(`validation run ${runID} is gone`);
    return run;
  }

  /** The columns a refused write must leave alone (the two "seconds ago" readings move with the clock). */
  function storedColumns(run: RunSnapshot) {
    const { startedSecondsAgo: _started, heartbeatSecondsAgo: _heartbeat, ...stored } = run;
    return stored;
  }

  async function printRuns(label: string): Promise<void> {
    console.log(`[validation_runs ${label}] ${JSON.stringify(await readRuns())}`);
  }

  function runRequest(method: 'POST' | 'PATCH', body: Record<string, unknown>): NextRequest {
    return new NextRequest(RUN_ENDPOINT, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }

  async function send(method: 'POST' | 'PATCH', body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    const handler = method === 'POST' ? POST : PATCH;
    const response = await handler(runRequest(method, body) as never, EMPTY_ROUTE_CONTEXT);
    const responseBody = (await response.json()) as Record<string, unknown>;
    console.log(`[${method} /api/validations/run] ${JSON.stringify(body)} -> ${response.status} ${JSON.stringify(responseBody)}`);
    return { status: response.status, body: responseBody };
  }

  const scope = () => ({ schema, plotID, censusID });

  describe('takeover (AC 2)', () => {
    it('(a) takes over a run started 5 minutes ago and last renewed 3 minutes ago', async () => {
      const deadRunID = await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: THREE_MINUTES_SECONDS });
      await printRuns('before');

      const result = await createValidationRunRecord(connectionManager, schema, plotID, censusID, TOTAL_STEPS, true);

      await printRuns('after');
      expect(result).toMatchObject({ conflict: false });
      expect(result.runID).toBeGreaterThan(deadRunID);
      const dead = await readRun(deadRunID);
      expect(dead.Status).toBe('cancelled');
      expect(dead.CompletedAt).not.toBeNull();
      expect((await readRun(result.runID as number)).heartbeatSecondsAgo).not.toBeNull();
    });

    it('(b) does not take over a run started 3 hours ago whose heartbeat is 10 seconds old', async () => {
      const liveRunID = await seedRun({ startedSecondsAgo: THREE_HOURS_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS });
      const before = storedColumns(await readRun(liveRunID));
      await printRuns('before');

      const result = await createValidationRunRecord(connectionManager, schema, plotID, censusID, TOTAL_STEPS, true);

      await printRuns('after');
      expect(result.conflict).toBe(true);
      expect(result.existingRunID).toBe(liveRunID);
      expect(storedColumns(await readRun(liveRunID))).toEqual(before);
      expect(await readRuns()).toHaveLength(1);
    });

    it("(b2) names the live winner's progress in its refusal, from the record and from the route", async () => {
      const liveRunID = await seedRun({
        startedSecondsAgo: THREE_MINUTES_SECONDS,
        heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS,
        completedSteps: LIVE_RUN_COMPLETED_STEPS
      });
      await printRuns('before');

      const result = await createValidationRunRecord(connectionManager, schema, plotID, censusID, TOTAL_STEPS, true);
      const answer = await send('POST', { ...scope(), totalSteps: TOTAL_STEPS, heartbeat: true });

      expect(result).toMatchObject({
        conflict: true,
        existingRunID: liveRunID,
        existingRunCompletedSteps: LIVE_RUN_COMPLETED_STEPS,
        existingRunTotalSteps: TOTAL_STEPS
      });
      expect(answer.body).toEqual({
        conflict: true,
        existingRunID: liveRunID,
        existingRunCompletedSteps: LIVE_RUN_COMPLETED_STEPS,
        existingRunTotalSteps: TOTAL_STEPS
      });
    });

    it('(c) keeps the 15-minute rule for a run with no heartbeat [green guard]', async () => {
      const youngLegacyRunID = await seedRun({ startedSecondsAgo: FOURTEEN_MINUTES_SECONDS, heartbeatSecondsAgo: null });
      const blocked = await createValidationRunRecord(connectionManager, schema, plotID, censusID, TOTAL_STEPS, true);
      await printRuns('14-minute legacy run');
      expect(blocked).toMatchObject({ conflict: true, existingRunID: youngLegacyRunID });

      await connection.query('UPDATE validation_runs SET StartedAt = DATE_SUB(NOW(), INTERVAL ? SECOND) WHERE RunID = ?', [
        SIXTEEN_MINUTES_SECONDS,
        youngLegacyRunID
      ]);
      const takenOver = await createValidationRunRecord(connectionManager, schema, plotID, censusID, TOTAL_STEPS, true);
      await printRuns('16-minute legacy run');
      expect(takenOver.conflict).toBe(false);
      expect((await readRun(youngLegacyRunID)).Status).toBe('cancelled');
    });

    it('a run created without the heartbeat flag has a NULL heartbeat [green guard]', async () => {
      const result = await createValidationRunRecord(connectionManager, schema, plotID, censusID, TOTAL_STEPS, false);
      await printRuns('after');
      expect((await readRun(result.runID as number)).LastHeartbeatAt).toBeNull();
    });
  });

  describe('concurrent starters (AC 3)', () => {
    it('six starts against one dead run give exactly one winner and one running row', async () => {
      await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: THREE_MINUTES_SECONDS });
      await printRuns('before');

      const results = await Promise.all(
        Array.from({ length: CONCURRENT_STARTERS }, () => createValidationRunRecord(connectionManager, schema, plotID, censusID, TOTAL_STEPS, true))
      );

      console.log(`[concurrent starters] ${JSON.stringify(results)}`);
      await printRuns('after');
      expect(results.filter(result => result.runID !== null).length).toBe(1);
      expect((await readRuns()).filter(run => run.Status === 'running')).toHaveLength(1);
    });
  });

  describe('the boundary second (H2)', () => {
    const PINNED_STATEMENT_CLOCK = 1_800_000_000;
    const SIDE_LOCK_WAIT_SECONDS = 5;

    it('a heartbeat exactly 150 seconds old reads alive and one 151 seconds old reads dead, on the statement clock', async () => {
      const side = await openSideConnection(schema, SIDE_LOCK_WAIT_SECONDS);
      try {
        const atTheTimeout = await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS });
        const oneSecondPast = await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS });
        await side.query('SET timestamp = ?', [PINNED_STATEMENT_CLOCK]);
        await side.query('UPDATE validation_runs SET LastHeartbeatAt = FROM_UNIXTIME(?) WHERE RunID = ?', [
          PINNED_STATEMENT_CLOCK - HEARTBEAT_TIMEOUT_SECONDS,
          atTheTimeout
        ]);
        await side.query('UPDATE validation_runs SET LastHeartbeatAt = FROM_UNIXTIME(?) WHERE RunID = ?', [
          PINNED_STATEMENT_CLOCK - ONE_SECOND_PAST_THE_TIMEOUT,
          oneSecondPast
        ]);

        const [rows] = await side.query<RowDataPacket[]>(
          `SELECT RunID, TIMESTAMPDIFF(SECOND, LastHeartbeatAt, NOW()) AS heartbeatSecondsAgo, ${VALIDATION_RUN_ALIVE_PREDICATE_SQL} AS IsAlive
           FROM validation_runs WHERE RunID IN (?, ?) ORDER BY RunID`,
          [HEARTBEAT_TIMEOUT_SECONDS, LEGACY_RUN_STALE_THRESHOLD_MINUTES, atTheTimeout, oneSecondPast]
        );

        console.log(`[boundary] ${JSON.stringify(rows)}`);
        expect(rows.map(row => ({ heartbeatSecondsAgo: Number(row.heartbeatSecondsAgo), isAlive: Number(row.IsAlive) }))).toEqual([
          { heartbeatSecondsAgo: HEARTBEAT_TIMEOUT_SECONDS, isAlive: 1 },
          { heartbeatSecondsAgo: ONE_SECOND_PAST_THE_TIMEOUT, isAlive: 0 }
        ]);
      } finally {
        await side.end();
      }
    });
  });

  describe('heartbeat write (AC 4)', () => {
    it('renews a running row with a fresh heartbeat', async () => {
      const runID = await seedRun({ startedSecondsAgo: THREE_HOURS_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS });
      await printRuns('before');

      const response = await send('PATCH', { schema, runID, heartbeat: true });

      await printRuns('after');
      expect(response.status).toBe(HTTPResponses.OK);
      expect((await readRun(runID)).heartbeatSecondsAgo).toBeLessThan(FRESH_HEARTBEAT_SECONDS);
    });

    it('answers 200 to two heartbeats sent back to back to a live run, even when both land in the same database second', async () => {
      const runID = await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: 0 });
      await printRuns('before');

      const first = await send('PATCH', { schema, runID, heartbeat: true });
      const second = await send('PATCH', { schema, runID, heartbeat: true });

      await printRuns('after');
      expect(first.status).toBe(HTTPResponses.OK);
      expect(second.status).toBe(HTTPResponses.OK);
      expect((await readRun(runID)).Status).toBe('running');
    });

    it.each([
      ['an expired run', { startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: THREE_MINUTES_SECONDS }],
      ['a cancelled run', { status: 'cancelled' as const, startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS }],
      ['a completed run', { status: 'completed' as const, startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS }],
      ['a failed run', { status: 'failed' as const, startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS }],
      ['a running run that sends no heartbeats', { startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: null }]
    ])('is refused with 409 by %s and changes no column', async (_label, row) => {
      const runID = await seedRun(row);
      const before = storedColumns(await readRun(runID));
      await printRuns('before');

      const response = await send('PATCH', { schema, runID, heartbeat: true });

      await printRuns('after');
      expect(response.status).toBe(HTTPResponses.CONFLICT);
      expect(response.body.code).toBe(NOT_ACTIVE_CODE);
      expect(storedColumns(await readRun(runID))).toEqual(before);
    });
  });

  describe('fenced writes (AC 5)', () => {
    it.each([
      ['a progress write', { completedSteps: 3, failedSteps: 0 }],
      ['a terminal write', { status: 'completed', completedSteps: TOTAL_STEPS, failedSteps: 0 }]
    ])('%s to a cancelled run answers 409 and the row stays cancelled', async (_label, update) => {
      const runID = await seedRun({ status: 'cancelled', startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS });
      const before = storedColumns(await readRun(runID));

      const response = await send('PATCH', { schema, runID, ...update });

      await printRuns('after');
      expect(response.status).toBe(HTTPResponses.CONFLICT);
      expect(response.body.code).toBe(NOT_ACTIVE_CODE);
      expect(storedColumns(await readRun(runID))).toEqual(before);
    });

    it.each([
      ['a progress write', { completedSteps: 3, failedSteps: 0 }],
      ['a terminal write', { status: 'completed', completedSteps: TOTAL_STEPS, failedSteps: 0 }]
    ])('%s to a heartbeat-managed run whose heartbeat has expired answers 409 and changes nothing', async (_label, update) => {
      const runID = await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: ONE_SECOND_PAST_THE_TIMEOUT });
      const before = storedColumns(await readRun(runID));

      const response = await send('PATCH', { schema, runID, ...update });

      await printRuns('after');
      expect(response.status).toBe(HTTPResponses.CONFLICT);
      expect(response.body.code).toBe(NOT_ACTIVE_CODE);
      expect(storedColumns(await readRun(runID))).toEqual(before);
    });

    it.each([
      ['14 minutes old', FOURTEEN_MINUTES_SECONDS],
      ['16 minutes old', SIXTEEN_MINUTES_SECONDS]
    ])('a progress write is applied to a running run with no heartbeat that is %s [green guard]', async (_label, startedSecondsAgo) => {
      const runID = await seedRun({ startedSecondsAgo, heartbeatSecondsAgo: null });

      const response = await send('PATCH', { schema, runID, completedSteps: 3, failedSteps: 0 });

      await printRuns('after');
      expect(response.status).toBe(HTTPResponses.OK);
      expect((await readRun(runID)).CompletedSteps).toBe(3);
    });

    it('a terminal write is applied to a running run with no heartbeat that is 16 minutes old and stamps CompletedAt [green guard]', async () => {
      const runID = await seedRun({ startedSecondsAgo: SIXTEEN_MINUTES_SECONDS, heartbeatSecondsAgo: null });
      await printRuns('before');

      const response = await send('PATCH', { schema, runID, status: 'completed', completedSteps: TOTAL_STEPS, failedSteps: 0 });

      await printRuns('after');
      expect(response.status).toBe(HTTPResponses.OK);
      const completed = await readRun(runID);
      expect(completed.Status).toBe('completed');
      expect(completed.CompletedAt).not.toBeNull();
    });

    it('the same progress write sent twice to a live heartbeat run answers 200 both times, because an unchanged row is not a run that is not active', async () => {
      const runID = await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS });
      const progress = { schema, runID, completedSteps: 3, failedSteps: 0 };

      const first = await send('PATCH', progress);
      const second = await send('PATCH', progress);

      await printRuns('after');
      expect(first.status).toBe(HTTPResponses.OK);
      expect(second.status).toBe(HTTPResponses.OK);
      expect((await readRun(runID)).CompletedSteps).toBe(3);
    });

    it('cancelling a live run sets cancelled and stamps CompletedAt', async () => {
      const runID = await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS });

      const response = await send('PATCH', { schema, runID, status: 'cancelled' });

      await printRuns('after');
      expect(response.status).toBe(HTTPResponses.OK);
      const cancelled = await readRun(runID);
      expect(cancelled.Status).toBe('cancelled');
      expect(cancelled.CompletedAt).not.toBeNull();
    });
  });

  describe('request contract (AC 6)', () => {
    const malformedPosts = (): Array<[string, Record<string, unknown>]> => [
      ['heartbeat: false', { ...scope(), totalSteps: TOTAL_STEPS, heartbeat: false }],
      ['heartbeat: "true"', { ...scope(), totalSteps: TOTAL_STEPS, heartbeat: 'true' }],
      ['an unknown key', { ...scope(), totalSteps: TOTAL_STEPS, startedBy: 'someone' }],
      ['plotID zero', { ...scope(), plotID: 0 }],
      ['plotID one above the signed INT maximum', { ...scope(), plotID: ONE_ABOVE_MYSQL_SIGNED_INT_MAX }],
      ['totalSteps one above the signed INT maximum', { ...scope(), totalSteps: ONE_ABOVE_MYSQL_SIGNED_INT_MAX }]
    ];
    const malformedPatches = (runID: number): Array<[string, Record<string, unknown>]> => [
      ['heartbeat beside a progress field', { schema, runID, heartbeat: true, completedSteps: 1 }],
      ['heartbeat beside a status', { schema, runID, heartbeat: true, status: 'completed' }],
      ['heartbeat: false', { schema, runID, heartbeat: false }],
      ['runID zero', { schema, runID: 0, completedSteps: 1 }],
      ['runID as a string', { schema, runID: String(runID), completedSteps: 1 }],
      ['runID one above the signed INT maximum', { schema, runID: ONE_ABOVE_MYSQL_SIGNED_INT_MAX, completedSteps: 1 }],
      ['status running', { schema, runID, status: 'running' }],
      ['an unknown key', { schema, runID, completedSteps: 1, startedBy: 'someone' }],
      ['an empty update', { schema, runID }],
      ['completedSteps one above the signed INT maximum', { schema, runID, completedSteps: ONE_ABOVE_MYSQL_SIGNED_INT_MAX }],
      ['a 101-character currentStep', { schema, runID, currentStep: CURRENT_STEP_ONE_OVER_THE_COLUMN }]
    ];

    async function expectRefusedBeforeTheTable(method: 'POST' | 'PATCH', label: string, body: Record<string, unknown>): Promise<string | null> {
      const before = JSON.stringify((await readRuns()).map(storedColumns));
      const executeQuerySpy = vi.spyOn(connectionManager, 'executeQuery');
      let status: number;
      let statementsOnTheTable: string[];
      try {
        status = (await send(method, body)).status;
        statementsOnTheTable = executeQuerySpy.mock.calls.map(([sql]) => String(sql)).filter(sql => /validation_runs/.test(sql));
      } finally {
        executeQuerySpy.mockRestore();
      }
      const after = JSON.stringify((await readRuns()).map(storedColumns));
      const problems = [
        status !== HTTPResponses.INVALID_REQUEST ? `status ${status}` : null,
        statementsOnTheTable.length > 0 ? `${statementsOnTheTable.length} statement(s) on validation_runs` : null,
        after !== before ? `rows changed to ${after}` : null
      ].filter(Boolean);
      await connection.query("DELETE FROM validation_runs WHERE Status = 'running' AND LastHeartbeatAt IS NULL AND CurrentStep IS NULL AND CompletedSteps = 0");
      return problems.length > 0 ? `${method} ${label}: ${problems.join('; ')}` : null;
    }

    it('answers 400 to every malformed POST before any statement on validation_runs', async () => {
      const failures: string[] = [];
      for (const [label, body] of malformedPosts()) {
        const failure = await expectRefusedBeforeTheTable('POST', label, body);
        if (failure) failures.push(failure);
      }
      expect(failures).toEqual([]);
    });

    it('answers 400 to every malformed PATCH before any statement on validation_runs', async () => {
      const runID = await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS });
      const failures: string[] = [];
      for (const [label, body] of malformedPatches(runID)) {
        const failure = await expectRefusedBeforeTheTable('PATCH', label, body);
        if (failure) failures.push(failure);
      }
      expect(failures).toEqual([]);
    });

    it('still answers 403 for a schema outside the caller sites [green guard]', async () => {
      vi.mocked(auth).mockResolvedValueOnce({ user: { email: 'outsider@forestgeo.test', userStatus: 'field crew', sites: [{ schemaName: schema }] } } as never);
      const response = await send('PATCH', { schema: OUT_OF_SCOPE_SCHEMA, runID: 1, heartbeat: true });
      expect(response.status).toBe(HTTPResponses.FORBIDDEN);
    });

    it('answers 403, not 400, to a malformed body for a schema outside the caller sites', async () => {
      vi.mocked(auth).mockResolvedValueOnce({ user: { email: 'outsider@forestgeo.test', userStatus: 'field crew', sites: [{ schemaName: schema }] } } as never);
      const response = await send('PATCH', { schema: OUT_OF_SCOPE_SCHEMA, runID: 0, heartbeat: 'true', startedBy: 'someone' });
      expect(response.status).toBe(HTTPResponses.FORBIDDEN);
    });

    it('a start request with heartbeat: true creates a row with a recent heartbeat', async () => {
      const created = await send('POST', { ...scope(), totalSteps: TOTAL_STEPS, heartbeat: true });

      await printRuns('after');
      expect(created.status).toBe(HTTPResponses.OK);
      const run = await readRun(created.body.runID as number);
      expect(run.LastHeartbeatAt).not.toBeNull();
      expect(run.heartbeatSecondsAgo).toBeLessThan(FRESH_HEARTBEAT_SECONDS);
    });

    it('accepts the bodies the pre-heartbeat browser sends [green guard]', async () => {
      const created = await send('POST', { ...scope(), totalSteps: TOTAL_STEPS });
      expect(created.status).toBe(HTTPResponses.OK);
      const runID = created.body.runID as number;
      expect((await send('PATCH', { schema, runID, currentStep: 'ValidateFindAllInvalidSpeciesCodes' })).status).toBe(HTTPResponses.OK);
      expect((await send('PATCH', { schema, runID, completedSteps: 1, failedSteps: 0 })).status).toBe(HTTPResponses.OK);
      expect((await send('PATCH', { schema, runID, status: 'completed', completedSteps: TOTAL_STEPS, failedSteps: 0 })).status).toBe(HTTPResponses.OK);
      await printRuns('after the legacy sequence');
      expect((await readRun(runID)).LastHeartbeatAt).toBeNull();
    });

    it('GET reports IsAlive for the newest run', async () => {
      const deadRunID = await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: THREE_MINUTES_SECONDS });
      const readNewest = async () => {
        const response = await GET(new NextRequest(`${RUN_ENDPOINT}?schema=${schema}&plotID=${plotID}&censusID=${censusID}`) as never, EMPTY_ROUTE_CONTEXT);
        const body = (await response.json()) as { run: { RunID: number; IsAlive: boolean } | null };
        console.log(`[GET /api/validations/run] -> ${response.status} ${JSON.stringify(body)}`);
        return body.run;
      };

      expect(await readNewest()).toMatchObject({ RunID: deadRunID, IsAlive: false });
      await connection.query('UPDATE validation_runs SET LastHeartbeatAt = NOW() WHERE RunID = ?', [deadRunID]);
      expect(await readNewest()).toMatchObject({ RunID: deadRunID, IsAlive: true });
      await connection.query("UPDATE validation_runs SET Status = 'completed' WHERE RunID = ?", [deadRunID]);
      expect(await readNewest()).toMatchObject({ RunID: deadRunID, IsAlive: false });
    });
  });

  describe('paused driver (AC 7)', () => {
    it('a mutation is admitted against an expired run, which then refuses every driver write sent after the guard committed (no driver write already on its way) and is taken over', async () => {
      const expiredRunID = await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: ONE_SECOND_PAST_THE_TIMEOUT });
      const before = storedColumns(await readRun(expiredRunID));
      await printRuns('before the guarded mutation');

      await runInLockedMeasurementScope(connectionManager, ADMIN_SESSION, scope(), async transactionID => {
        await connectionManager.executeQuery(
          safeFormatQuery(schema, 'UPDATE ??.census SET Description = ? WHERE CensusID = ?'),
          [CENSUS_DESCRIPTION_MARKER, censusID],
          transactionID
        );
      });

      await printRuns('after the guarded mutation committed');
      const [census] = await connection.query<RowDataPacket[]>('SELECT Description FROM census WHERE CensusID = ?', [censusID]);
      expect(census[0].Description).toBe(CENSUS_DESCRIPTION_MARKER);
      expect(storedColumns(await readRun(expiredRunID))).toEqual(before);

      for (const update of [{ heartbeat: true }, { completedSteps: 3, failedSteps: 0 }, { status: 'completed', completedSteps: TOTAL_STEPS, failedSteps: 0 }]) {
        const response = await send('PATCH', { schema, runID: expiredRunID, ...update });
        expect(response.status, JSON.stringify(update)).toBe(HTTPResponses.CONFLICT);
        expect(response.body.code, JSON.stringify(update)).toBe(NOT_ACTIVE_CODE);
        expect(storedColumns(await readRun(expiredRunID))).toEqual(before);
      }

      const takeover = await createValidationRunRecord(connectionManager, schema, plotID, censusID, TOTAL_STEPS, true);
      await printRuns('after the takeover');
      expect(takeover.conflict).toBe(false);
      expect((await readRun(expiredRunID)).Status).toBe('cancelled');
    });
  });

  describe('scope probe (AC 8)', () => {
    async function applyAnInvalidOnlyRevision(
      seedBlockingRun: () => Promise<number>
    ): Promise<{ status: number; body: Record<string, unknown>; runID: number }> {
      const matchResponse = await matchPOST(
        new Request('http://localhost/api/revisionupload', {
          method: 'POST',
          body: JSON.stringify({ rows: [{ tag: REVISION_TREE_TAG, stemtag: REVISION_STEM_TAG, dbh: '11.0' }], plotID, censusID, schema })
        }) as never
      );
      expect(matchResponse.status).toBe(HTTPResponses.OK);
      const match = (await matchResponse.json()) as {
        invalidRows: unknown[];
        bulkPlan: { planHash: string };
        uploadAttemptID: string;
        invalidRowsIntegrityHash: string;
      };
      const runID = await seedBlockingRun();
      await printRuns('before the apply');
      const applyResponse = await applyPOST(
        new Request('http://localhost/api/revisionupload/apply', {
          method: 'POST',
          body: JSON.stringify({
            matchedRows: [],
            newRows: [],
            invalidRows: match.invalidRows,
            confirmNewRows: false,
            duplicateMeasurementIDsToDelete: [],
            schema,
            plotID,
            censusID,
            bulkPlanHash: match.bulkPlan.planHash,
            uploadAttemptID: match.uploadAttemptID,
            invalidRowsIntegrityHash: match.invalidRowsIntegrityHash
          })
        }) as never
      );
      const body = (await applyResponse.json()) as Record<string, unknown>;
      console.log(`[POST /api/revisionupload/apply] -> ${applyResponse.status} ${JSON.stringify(body).slice(0, 300)}`);
      return { status: applyResponse.status, body, runID };
    }

    it('a run started 5 minutes ago whose heartbeat has expired does not block the edit probe', async () => {
      await seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: THREE_MINUTES_SECONDS });
      await printRuns('before');
      await expect(assertNoActiveMeasurementScopeConflict(connectionManager, scope())).resolves.toBeUndefined();
    });

    it('a run started 3 hours ago and renewed 10 seconds ago blocks the edit probe', async () => {
      await seedRun({ startedSecondsAgo: THREE_HOURS_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS });
      await printRuns('before');
      await expect(assertNoActiveMeasurementScopeConflict(connectionManager, scope())).rejects.toBeInstanceOf(ScopeBusyError);
    });

    it('a run whose heartbeat has expired does not block Revisions apply, and is left as it was', async () => {
      const applied = await applyAnInvalidOnlyRevision(() => seedRun({ startedSecondsAgo: FIVE_MINUTES_SECONDS, heartbeatSecondsAgo: THREE_MINUTES_SECONDS }));
      await printRuns('after the apply');
      expect(applied.status).toBe(HTTPResponses.OK);
      expect((await readRun(applied.runID)).Status).toBe('running');
    });

    it('a run started 3 hours ago and renewed 10 seconds ago blocks Revisions apply with 423', async () => {
      const refused = await applyAnInvalidOnlyRevision(() => seedRun({ startedSecondsAgo: THREE_HOURS_SECONDS, heartbeatSecondsAgo: FRESH_HEARTBEAT_SECONDS }));
      expect(refused.status).toBe(HTTPResponses.LOCKED);
      expect(refused.body.error).toBe(`Cannot apply revisions while validation run ${refused.runID} is active for plot ${plotID}, census ${censusID}`);
    });
  });
});
