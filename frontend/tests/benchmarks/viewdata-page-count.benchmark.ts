import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import type { ExtendedGridFilterModel, VisibleFilter } from '@/config/datagridhelpers';
import { buildMeasurementsSummaryPageQueries } from '@/lib/viewdata/measurementssummaryquery';
import { loadSchema } from '../setup/local-db-setup';
import {
  acquireBenchSchemaOwnership,
  assertLocalHostsOrRefuse,
  assertNoOtherActiveSession,
  createBenchmarkDatabase,
  createBenchmarkSchemaSession,
  freezeTableStatistics,
  killDropAndClose,
  median,
  openRawConnection,
  readSecondaryIndexes,
  roundedMs,
  waitForSettledInnoDb
} from './lib/benchmarkharness';

// Issue #590 step 1 (local half): how a View Data rows request splits between its page statement and its count
// statement on a census the size of the largest Mpala one, and whether page 0 reads and sorts the whole scope.
const SCHEMA = 'forestgeo_bench_viewdata';
const SCHEMA_OWNER_LOCK_NAME = 'forestgeo_bench_viewdata_schema_owner';
const LOG_PREFIX = '[#590 bench]';
const SUMMARY_LINE_PREFIX = 'VIEWDATA_PAGE_COUNT_BENCH_SUMMARY';
const ROWS_ENV = 'VIEWDATA_BENCH_ROWS';
/** The largest Mpala census held 412,427 rows; rounded up to the seed's row multiple. */
const DEFAULT_ROWS = 412_500;
const MIN_ROWS = 10_000;
const ROW_MULTIPLE = 100;
const WARM_UP_CALLS = 1;
const MEASURED_CALLS = 5;
const PLOT_ID = 1;
const CENSUS_ID = 1;
const PLOT_CENSUS_NUMBER = 1;
const PAGE_SIZE = 50;
const FIRST_PAGE = 0;
/** Seed shape: one row in 100 has no date, one in 25 carries an unresolved error, one in 10 is not validated. */
const NULL_DATE_EVERY = 100;
const ERROR_LOG_EVERY = 25;
const INVALID_EVERY = 10;
const DISTINCT_DATES = 30;
const ALL_BUCKETS: VisibleFilter[] = ['valid', 'errors', 'pending'];
const ERRORS_ONLY: VisibleFilter[] = ['errors'];
const DEFAULT_SORT = undefined;
const TREE_TAG_SORT = [{ field: 'treeTag', sort: 'asc' }];
const SEARCH_COLUMNS = ['TreeTag', 'StemTag', 'SpeciesCode', 'QuadratName'];
const SEEDED_TABLES = ['census', 'measurement_errors', 'coremeasurements', 'measurementssummary', 'measurement_error_log'];
const HANDLER_READ_STATUS_PATTERN = 'Handler_read%';
/** A sort over the summary alias orders the scope itself; the row projection's own per-row sorts name other aliases. */
const SCOPE_SORT_PLAN_MARKER = /Sort[^\n]*\bvft\./;
const TEST_TIMEOUT_MS = 45 * 60 * 1000;
const HOOK_TIMEOUT_MS = 5 * 60 * 1000;

class BenchmarkConfigError extends Error {}

function configuredRows(): number {
  const raw = process.env[ROWS_ENV] ?? String(DEFAULT_ROWS);
  const rows = Number(raw);
  if (!Number.isSafeInteger(rows) || rows < MIN_ROWS || rows % ROW_MULTIPLE !== 0)
    throw new BenchmarkConfigError(`${ROWS_ENV} must be a multiple of ${ROW_MULTIPLE} and at least ${MIN_ROWS}; received '${raw}'`);
  return rows;
}

interface BenchCase {
  name: string;
  visible: VisibleFilter[];
  sortModel: unknown;
  page: (totalRows: number) => number;
}

const lastPageOf = (totalRows: number) => Math.ceil(totalRows / PAGE_SIZE) - 1;

const CASES: BenchCase[] = [
  { name: 'default sort, page 0', visible: ALL_BUCKETS, sortModel: DEFAULT_SORT, page: () => FIRST_PAGE },
  { name: 'default sort, last page', visible: ALL_BUCKETS, sortModel: DEFAULT_SORT, page: lastPageOf },
  { name: 'Show = with errors, page 0', visible: ERRORS_ONLY, sortModel: DEFAULT_SORT, page: () => FIRST_PAGE },
  { name: 'sorted by tree tag, page 0', visible: ALL_BUCKETS, sortModel: TREE_TAG_SORT, page: () => FIRST_PAGE }
];

interface StatementReading {
  p50Ms: number;
  minMs: number;
  maxMs: number;
  rowsReturned: number;
  rowsRead: number;
  sortsScope: boolean;
}

const session = createBenchmarkSchemaSession({ schema: SCHEMA, lockName: SCHEMA_OWNER_LOCK_NAME, logPrefix: LOG_PREFIX });
let work: Connection;

async function seed(conn: Connection, rows: number): Promise<void> {
  await loadSchema(conn);
  await conn.query('SET FOREIGN_KEY_CHECKS = 0');
  await conn.query('SET SESSION sql_log_bin = 0');
  try {
    await conn.query('CREATE TABLE bench_numbers (n INT NOT NULL PRIMARY KEY)');
    await conn.query('SET SESSION cte_max_recursion_depth = ?', [rows + 1]);
    await conn.query('INSERT INTO bench_numbers (n) WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?) SELECT n FROM seq', [
      rows
    ]);
    await conn.query('INSERT INTO census (CensusID, PlotID, PlotCensusNumber) VALUES (?, ?, ?)', [CENSUS_ID, PLOT_ID, PLOT_CENSUS_NUMBER]);
    await conn.query(
      `INSERT INTO coremeasurements (CoreMeasurementID, CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, IsActive)
       SELECT n, ?, n, MOD(n, ?) <> 0, IF(MOD(n, ?) = 0, NULL, DATE_ADD('2024-06-01', INTERVAL MOD(n, ?) DAY)), 10 + MOD(n, 900) / 10, 1 FROM bench_numbers`,
      [CENSUS_ID, INVALID_EVERY, NULL_DATE_EVERY, DISTINCT_DATES]
    );
    await conn.query(
      `INSERT INTO measurementssummary (CoreMeasurementID, StemGUID, PlotID, CensusID, SpeciesCode, TreeTag, StemTag, QuadratName, MeasurementDate, MeasuredDBH, IsValidated)
       SELECT n, n, ?, ?, CONCAT('SP', MOD(n, 300)), CONCAT('T', n), '1', CONCAT('Q', MOD(n, 1250)),
              IF(MOD(n, ?) = 0, NULL, DATE_ADD('2024-06-01', INTERVAL MOD(n, ?) DAY)), 10 + MOD(n, 900) / 10, MOD(n, ?) <> 0 FROM bench_numbers`,
      [PLOT_ID, CENSUS_ID, NULL_DATE_EVERY, DISTINCT_DATES, INVALID_EVERY]
    );
    await conn.query(
      `INSERT INTO measurement_error_log (MeasurementID, ErrorID, IsResolved)
       SELECT b.n, (SELECT MIN(ErrorID) FROM measurement_errors WHERE ErrorSource = 'validation'), 0 FROM bench_numbers b WHERE MOD(b.n, ?) = 0`,
      [ERROR_LOG_EVERY]
    );
    await conn.query('DROP TABLE bench_numbers');
  } finally {
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
  }
  await freezeTableStatistics(conn);
  await readSecondaryIndexes(conn, SEEDED_TABLES);
  await waitForSettledInnoDb(conn, LOG_PREFIX);
}

async function rowsReadBy(conn: Connection, sql: string): Promise<number> {
  await conn.query('FLUSH STATUS');
  await conn.query(sql);
  const [status] = await conn.query<RowDataPacket[]>('SHOW SESSION STATUS LIKE ?', [HANDLER_READ_STATUS_PATTERN]);
  return status.reduce((sum, row) => sum + Number(row.Value), 0);
}

async function explainAnalyze(conn: Connection, sql: string): Promise<string> {
  const [plan] = await conn.query<RowDataPacket[]>(`EXPLAIN ANALYZE ${sql.trim().replace(/;$/, '')}`);
  return String(plan[0].EXPLAIN);
}

async function timeOnce(conn: Connection, sql: string): Promise<{ ms: number; rows: RowDataPacket[] }> {
  const started = performance.now();
  const [rows] = await conn.query<RowDataPacket[]>(sql);
  return { ms: performance.now() - started, rows };
}

function summarise(timings: number[], rowsReturned: number, rowsRead: number, plan: string): StatementReading {
  return {
    p50Ms: roundedMs(median(timings)),
    minMs: roundedMs(Math.min(...timings)),
    maxMs: roundedMs(Math.max(...timings)),
    rowsReturned,
    rowsRead,
    sortsScope: SCOPE_SORT_PLAN_MARKER.test(plan)
  };
}

function filterModelShowing(visible: VisibleFilter[]): ExtendedGridFilterModel {
  return { items: [], quickFilterValues: [], visible, tss: [] };
}

describe('View Data page vs count benchmark (opt-in, local MySQL, issue #590)', () => {
  beforeAll(async () => {
    assertLocalHostsOrRefuse();
    await acquireBenchSchemaOwnership(session);
    await createBenchmarkDatabase(session);
    work = await openRawConnection(session);
  }, HOOK_TIMEOUT_MS);

  afterAll(async () => {
    await killDropAndClose(session);
  }, HOOK_TIMEOUT_MS);

  it(
    'times the page statement and the count statement separately for each View Data case',
    async () => {
      const rows = configuredRows();
      await seed(work, rows);
      await assertNoOtherActiveSession(session, session.setupConnection as Connection);
      const [[server]] = await work.query<RowDataPacket[]>('SELECT VERSION() AS version, @@innodb_buffer_pool_size AS bufferPoolBytes');
      const [[seeded]] = await work.query<RowDataPacket[]>('SELECT COUNT(*) AS summaryRows FROM measurementssummary WHERE PlotID = ? AND CensusID = ?', [
        PLOT_ID,
        CENSUS_ID
      ]);
      console.log(`${LOG_PREFIX} server ${JSON.stringify(server)} seeded measurementssummary rows ${seeded.summaryRows}`);
      expect(Number(seeded.summaryRows), 'the table the statements read holds the target row count').toBe(rows);

      const results: Array<{ case: string; page: number; totalRows: number; pageStatement: StatementReading; countStatement: StatementReading }> = [];
      for (const benchCase of CASES) {
        const filterModel = filterModelShowing(benchCase.visible);
        const queriesFor = (page: number) =>
          buildMeasurementsSummaryPageQueries({
            schema: SCHEMA,
            columns: SEARCH_COLUMNS,
            filterModel,
            sortModel: benchCase.sortModel,
            plotID: PLOT_ID,
            plotCensusNumber: PLOT_CENSUS_NUMBER,
            page,
            pageSize: PAGE_SIZE
          });
        const [[countRow]] = await work.query<RowDataPacket[]>(queriesFor(FIRST_PAGE).countQuery);
        const totalRows = Number(countRow.totalRows);
        const page = benchCase.page(totalRows);
        const { paginatedQuery, countQuery } = queriesFor(page);
        const expectedPageRows = Math.min(PAGE_SIZE, totalRows - page * PAGE_SIZE);

        const pageTimings: number[] = [];
        const countTimings: number[] = [];
        for (let call = 0; call < WARM_UP_CALLS + MEASURED_CALLS; call += 1) {
          const pageRun = await timeOnce(work, paginatedQuery);
          const countRun = await timeOnce(work, countQuery);
          expect(pageRun.rows.length, `${benchCase.name}: the page statement returned its rows inside the timed call`).toBe(expectedPageRows);
          expect(Number(countRun.rows[0].totalRows), `${benchCase.name}: the count is stable between calls`).toBe(totalRows);
          if (call >= WARM_UP_CALLS) {
            pageTimings.push(pageRun.ms);
            countTimings.push(countRun.ms);
          }
        }

        const pagePlan = await explainAnalyze(work, paginatedQuery);
        const countPlan = await explainAnalyze(work, countQuery);
        console.log(`${LOG_PREFIX} ${benchCase.name}: page statement plan\n${pagePlan}`);
        console.log(`${LOG_PREFIX} ${benchCase.name}: count statement plan\n${countPlan}`);
        const result = {
          case: benchCase.name,
          page,
          totalRows,
          pageStatement: summarise(pageTimings, expectedPageRows, await rowsReadBy(work, paginatedQuery), pagePlan),
          countStatement: summarise(countTimings, 1, await rowsReadBy(work, countQuery), countPlan)
        };
        console.log(`${LOG_PREFIX} ${JSON.stringify(result)}`);
        results.push(result);
      }

      console.log(`${SUMMARY_LINE_PREFIX} ${JSON.stringify({ rows, pageSize: PAGE_SIZE, measuredCalls: MEASURED_CALLS, server, results })}`);
      expect(results).toHaveLength(CASES.length);
    },
    TEST_TIMEOUT_MS
  );
});
