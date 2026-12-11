/**
 * Manual quadrat entry, two Finalizes on one plot - Integration Test
 *
 * X1  Two researchers finalize one quadrat each for the same plot. The second Finalize must wait on the plot row
 *     until the first has committed, then see the first one's quadrat and report the overlap between them.
 *
 * Runs the real route on the real ConnectionManager (one pooled connection per transaction) against local MySQL,
 * with test-side barriers around its executeQuery.
 *
 * Prerequisites: docker compose up -d mysql. Run only through the relay's integration lock script.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { HTTPResponses } from '@/config/macros';
import { auth } from '@/auth';
import { POST } from '@/app/api/bulkcrud/route';
import ConnectionManager from '@/lib/db/connectionmanager';
import { getPoolMonitorInstance } from '@/lib/db/poolmonitorsingleton';
import { DEFAULT_TEST_CONFIG, setupTestDatabase, teardownTestDatabase, type TestData, type TestDatabaseConfig } from '../setup/local-db-setup';
import { createStatementHarness, matching, runBarrierScenario, waitForLockWait, withinDeadline } from '../setup/core-measurement-window-harness';
import { openSideConnection } from '../setup/unresolved-measurement-fixtures';

vi.mock('@/auth', () => ({ auth: vi.fn() }));

vi.mock('@/ailogger', () => ({
  default: {
    info: (message: string) => console.log(`[ailogger.info] ${message}`),
    warn: (message: string) => console.log(`[ailogger.warn] ${message}`),
    error: (message: string) => console.log(`[ailogger.error] ${message}`),
    debug: () => undefined
  }
}));

const LOCAL_HOSTS = ['127.0.0.1', 'localhost', '::1'];
const connectionHost = process.env.AZURE_SQL_SERVER;
if (!connectionHost || !LOCAL_HOSTS.includes(connectionHost)) {
  throw new Error(`REFUSING TO RUN: ConnectionManager host is '${connectionHost}', not local. This suite writes quadrats and changelog rows.`);
}

const SETUP_TIMEOUT_MS = 90_000;
const SCENARIO_TIMEOUT_MS = 60_000;
const OBSERVER_LOCK_WAIT_SECONDS = 30;
const FIRST_USER_EMAIL = 'manual-entry-first@forestgeo.test';
const SECOND_USER_EMAIL = 'manual-entry-second@forestgeo.test';
const OVERLAP_WARNING_CHANGELOG_TABLE = 'quadrat_overlap_warning';
const FIRST_QUADRAT = { quadrat: 'S1CA', startx: '200', starty: '200', dimx: '20', dimy: '20', area: '400', quadratshape: 'square' };
const SECOND_QUADRAT = { quadrat: 'S1CB', startx: '210', starty: '210', dimx: '20', dimy: '20', area: '400', quadratshape: 'square' };
const QUADRAT_INSERT_STATEMENT = /^\s*INSERT INTO\s+\S*quadrats/i;

type SubmitReply = {
  status: number;
  body: { overlapSummary?: { pairs: { message: string }[] } | null };
};

describe('two manual quadrat Finalizes on one plot (X1)', () => {
  let connection: Connection;
  let observer: Connection;
  let testData: TestData;
  let config: TestDatabaseConfig;
  let schema: string;
  let plotID: number;

  beforeAll(async () => {
    const setup = await setupTestDatabase(DEFAULT_TEST_CONFIG);
    connection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    schema = config.database;
    plotID = testData.plots[0].plotID;
    observer = await openSideConnection(schema, OBSERVER_LOCK_WAIT_SECONDS);
    console.log(`[setup] schema=${schema} plot=${plotID}`);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    try {
      await observer?.end();
      await getPoolMonitorInstance().closeAllConnections();
    } finally {
      await teardownTestDatabase(connection, config);
    }
  });

  beforeEach(async () => {
    await connection.query('DELETE FROM unifiedchangelog');
    await connection.query("DELETE FROM quadrats WHERE QuadratName LIKE 'S1C%'");
  });

  async function submitQuadrat(row: Record<string, string>): Promise<SubmitReply> {
    const census = testData.census[0];
    const requestBody = {
      gridType: 'quadrats',
      schema,
      plot: { plotID, plotName: testData.plots[0].plotName },
      census: { plotCensusNumber: census.plotCensusNumber, dateRanges: [{ censusID: census.censusID }] },
      fileRowSet: { 'row-1': { ...row, isNew: 'false', _error: 'false' } }
    };
    const response = await POST(
      new Request('http://localhost/api/bulkcrud', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(requestBody)
      }) as never
    );
    const body = await response.json();
    console.log(`[X1] ${row.quadrat} -> HTTP ${response.status} ${JSON.stringify(body)}`);
    return { status: response.status, body };
  }

  it(
    'quadrats: a second Finalize for the same plot waits for the first and then reports the overlap between them',
    async () => {
      vi.mocked(auth).mockResolvedValueOnce({ user: { email: FIRST_USER_EMAIL, userStatus: 'global', sites: [] } } as never);
      vi.mocked(auth).mockResolvedValueOnce({ user: { email: SECOND_USER_EMAIL, userStatus: 'global', sites: [] } } as never);
      const manager = ConnectionManager.getInstance();
      const harness = createStatementHarness(manager);

      await runBarrierScenario(harness, async () => {
        const firstHoldsPlotLock = harness.placeBarrier(matching(QUADRAT_INSERT_STATEMENT), 1, 'after');
        const first = harness.track(submitQuadrat(FIRST_QUADRAT));
        const firstSettled = first.then(
          reply => ({ reply, error: null }),
          (error: unknown) => ({ reply: null, error })
        );
        await withinDeadline(
          Promise.race([
            firstHoldsPlotLock.reached,
            firstSettled.then(({ reply, error }) => {
              throw new Error(
                `request 1 answered before it reached its barrier: ${error ? String(error) : `HTTP ${reply?.status} ${JSON.stringify(reply?.body)}`}`
              );
            })
          ]),
          'request 1 holding the plot lock after its quadrat insert',
          harness.renderStatementLog
        );

        const second = harness.track(submitQuadrat(SECOND_QUADRAT));
        await waitForLockWait(observer, { schema, table: 'plots', lockData: String(plotID) }, harness, 'request 2 waiting on the plot row');
        firstHoldsPlotLock.release();
        const [firstReply, secondReply] = await Promise.all([first, second]);

        const [changelogRows] = await connection.query<RowDataPacket[]>('SELECT TableName, ChangedBy FROM unifiedchangelog WHERE TableName = ?', [
          OVERLAP_WARNING_CHANGELOG_TABLE
        ]);
        console.log(
          `[X1] first=${JSON.stringify(firstReply)} second=${JSON.stringify(secondReply)} warnings=${JSON.stringify(changelogRows)}\n${harness.renderStatementLog()}`
        );

        expect(firstReply.status, JSON.stringify(firstReply.body)).toBe(HTTPResponses.OK);
        expect(secondReply.status, JSON.stringify(secondReply.body)).toBe(HTTPResponses.OK);
        expect(firstReply.body.overlapSummary, 'the first Finalize saw no neighbour yet').toBeNull();
        const pairs = secondReply.body.overlapSummary?.pairs ?? [];
        expect(pairs, 'the second Finalize reports exactly the overlap with the first quadrat').toHaveLength(1);
        expect(pairs[0].message).toContain('"S1CA"');
        expect(pairs[0].message).toContain('"S1CB"');
        expect(changelogRows).toHaveLength(1);
        expect(changelogRows[0].ChangedBy).toBe(SECOND_USER_EMAIL);
      });
    },
    SCENARIO_TIMEOUT_MS
  );
});
