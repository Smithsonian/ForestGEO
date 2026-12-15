import crypto from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ailogger from '@/ailogger';
import { SourceFormat } from '@/config/macros/formdetails';
import { UploadMode } from '@/config/uploadmodes';
import { UploadSessionOwnershipError, UploadSessionState } from '@/config/uploadsessiontracker';
import type ConnectionManager from '@/lib/db/connectionmanager';
import { resolveMeasurementChunk } from '@/lib/column-mapping/measurement-rows';
import { CENSUS_REPLACEMENT_DELETE_CHUNK_SIZE } from '@/lib/ingestion/temporary-measurements';
import {
  deriveArcgisCommitBatchID,
  getIngestionBatchSize,
  MAX_ORIGINAL_BATCH_ID_LENGTH,
  MAX_SUB_BATCH_ORDINAL,
  OriginalBatchIDTooLongError,
  ReservedBatchIDError,
  SubBatchOrdinalOverflowError
} from '@/lib/uploads/batch-family';
import {
  CENSUS_REPLACEMENT_COMPLETED_EVENT,
  CENSUS_REPLACEMENT_REAPER_HEADROOM_FACTOR,
  CENSUS_REPLACEMENT_STARTED_EVENT,
  CENSUS_REPLACEMENT_TRANSACTION_TIMEOUT_MS,
  countStagedRows,
  EmptyMeasurementUploadError,
  InvalidFirstRowOrdinalError,
  MeasurementChunkResolutionError,
  parseFirstRowOrdinal,
  prepareMeasurementChunkForStaging,
  replaceCensusForCleanReupload,
  runCensusReplacementUnits,
  stageMeasurementChunk,
  StagedRowsMismatchError,
  type CensusReplacementGuard,
  type CensusReplacementOwner,
  type CensusReplacementParams,
  type CensusReplacementTarget,
  type StageChunkInput
} from './stage-measurements';
import { CensusReplacementMarkerColumnMissingError, resetUploadSessionReplacementMarkerCacheForTests } from './upload-session-replacement-marker';
import { CENSUS_REPLACEMENT_STATEMENT, SESSION_LOCK_CLAUSE } from '@/tests/setup/census-replacement-statement-patterns';

vi.mock('@/ailogger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock('@/lib/column-mapping/measurement-rows', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/column-mapping/measurement-rows')>();
  return { ...actual, resolveMeasurementChunk: vi.fn(actual.resolveMeasurementChunk) };
});

beforeEach(() => {
  vi.clearAllMocks();
  resetUploadSessionReplacementMarkerCacheForTests();
});

const INVALID_FIRST_ROW_ORDINAL_CODE = 'INVALID_FIRST_ROW_ORDINAL';

describe('parseFirstRowOrdinal', () => {
  it.each([
    ['undefined', undefined, null],
    ['null', null, null],
    ['zero', 0, 0],
    ['a positive integer', 7, 7]
  ])('accepts %s', (_label, value, expected) => {
    const parsed = parseFirstRowOrdinal(value);
    console.log(`[parseFirstRowOrdinal] ${String(value)} -> ${String(parsed)}`);
    expect(parsed).toBe(expected);
  });

  it.each([
    ['a negative integer', -1],
    ['a fraction', 1.5],
    ['a numeric string', '3'],
    ['NaN', Number.NaN],
    ['2**53, past the safe-integer range', 2 ** 53],
    ['1e300', 1e300]
  ])('rejects %s with InvalidFirstRowOrdinalError', (_label, value) => {
    let thrown: unknown;
    try {
      parseFirstRowOrdinal(value);
    } catch (error) {
      thrown = error;
    }
    console.log(`[parseFirstRowOrdinal] ${typeof value} ${String(value)} threw:`, thrown instanceof Error ? thrown.message : thrown);
    expect(thrown).toBeInstanceOf(InvalidFirstRowOrdinalError);
    expect((thrown as InvalidFirstRowOrdinalError).code).toBe(INVALID_FIRST_ROW_ORDINAL_CODE);
    expect((thrown as Error).message).toContain(typeof value === 'string' ? JSON.stringify(value) : String(value));
  });

  describe('the sub-batch ordinal bound', () => {
    const FIRST_ORDINAL_PAST_LAST_NAMEABLE_SUB_BATCH = getIngestionBatchSize() * MAX_SUB_BATCH_ORDINAL;
    const LAST_ORDINAL_IN_LAST_NAMEABLE_SUB_BATCH = FIRST_ORDINAL_PAST_LAST_NAMEABLE_SUB_BATCH - 1;

    it('accepts the last ordinal whose sub-batch can still be named', () => {
      const parsed = parseFirstRowOrdinal(LAST_ORDINAL_IN_LAST_NAMEABLE_SUB_BATCH);
      console.log(`[parseFirstRowOrdinal] last in-range ordinal ${LAST_ORDINAL_IN_LAST_NAMEABLE_SUB_BATCH} -> ${String(parsed)}`);
      expect(parsed).toBe(LAST_ORDINAL_IN_LAST_NAMEABLE_SUB_BATCH);
    });

    it.each([
      ['the first ordinal past the last nameable sub-batch', FIRST_ORDINAL_PAST_LAST_NAMEABLE_SUB_BATCH],
      ['the largest safe integer', Number.MAX_SAFE_INTEGER]
    ])('rejects %s with InvalidFirstRowOrdinalError, not a later RangeError (catches: a retried 500 for a request that can never succeed)', (_label, value) => {
      let thrown: unknown;
      try {
        parseFirstRowOrdinal(value);
      } catch (error) {
        thrown = error;
      }
      console.log(`[parseFirstRowOrdinal] out-of-range ordinal ${value} threw:`, thrown instanceof Error ? `${thrown.name}: ${thrown.message}` : thrown);
      expect(thrown).toBeInstanceOf(InvalidFirstRowOrdinalError);
      expect((thrown as InvalidFirstRowOrdinalError).code).toBe(INVALID_FIRST_ROW_ORDINAL_CODE);
    });
  });
});

const SCHEMA = 'forestgeo_testing';
const PLOT_ID = 22;
const CENSUS_ID = 32;
const SESSION_ID = 'replacement-unit-session';
const BATCH_ID = 'incoming-batch-0001';
const FILE_NAME = 'replacement.csv';
const W = CENSUS_REPLACEMENT_DELETE_CHUNK_SIZE;
const ID_STRIDE = 1_000_000;
const SHORT_WINDOW_ROWS = 5;
const METRICS_TAIL_ROWS = 7;
const MARKER_COLUMN = 'census_replacement_completed_at';
const CSV_HEADERS = ['treetag', 'stemtag', 'speciescode', 'quadrat', 'lx', 'ly', 'dbh', 'hom', 'date', 'codes'];
const VALID_ROW = {
  treetag: 'T1',
  stemtag: '1',
  speciescode: 'ACERRU',
  quadrat: 'Q01',
  lx: '1',
  ly: '1',
  dbh: '10',
  hom: '1.3',
  date: '2026-06-01',
  codes: 'A'
};
const INVALID_NON_BLANK_ROW = { ...VALID_ROW, dbh: 'not-a-number' };
const BLANK_ROW = Object.fromEntries(CSV_HEADERS.map(header => [header, '']));
const FINISHED_UPLOAD_STATE = UploadSessionState.UPLOADED;
const DECLARED_ROWS = 3;

const STATEMENT = {
  MARKER_COLUMN_STATE: 'markerColumnState',
  MARKER_PROBE: 'markerProbe',
  FAMILY_PROBE: 'familyProbe',
  STAGED_ROW_COUNT: 'stagedRowCount',
  SESSION_LOCK: 'sessionLock',
  MEASUREMENT_ID_SELECT: 'measurementIdSelect',
  ERROR_LINK_DELETE: 'errorLinkDelete',
  MEASUREMENT_DELETE: 'measurementDelete',
  SUMMARY_READ: 'summaryRead',
  SUMMARY_WRITE: 'summaryWrite',
  LEGACY_DELETE: 'legacyDelete',
  METRICS_DELETE: 'metricsDelete',
  MARKER_UPDATE: 'markerUpdate'
} as const;
type StatementKind = (typeof STATEMENT)[keyof typeof STATEMENT];

const STATEMENT_PATTERNS: ReadonlyArray<[StatementKind, RegExp]> = [
  [STATEMENT.MARKER_COLUMN_STATE, CENSUS_REPLACEMENT_STATEMENT.MARKER_COLUMN_STATE],
  [STATEMENT.SESSION_LOCK, CENSUS_REPLACEMENT_STATEMENT.SESSION_LOCK],
  [STATEMENT.MARKER_PROBE, CENSUS_REPLACEMENT_STATEMENT.MARKER_PROBE],
  [STATEMENT.MARKER_UPDATE, CENSUS_REPLACEMENT_STATEMENT.MARKER_UPDATE],
  [STATEMENT.FAMILY_PROBE, CENSUS_REPLACEMENT_STATEMENT.FAMILY_PROBE],
  [STATEMENT.STAGED_ROW_COUNT, CENSUS_REPLACEMENT_STATEMENT.STAGED_ROW_COUNT],
  [STATEMENT.MEASUREMENT_ID_SELECT, CENSUS_REPLACEMENT_STATEMENT.MEASUREMENT_ID_SELECT],
  [STATEMENT.ERROR_LINK_DELETE, CENSUS_REPLACEMENT_STATEMENT.ERROR_LINK_DELETE],
  [STATEMENT.MEASUREMENT_DELETE, CENSUS_REPLACEMENT_STATEMENT.MEASUREMENT_DELETE],
  [STATEMENT.SUMMARY_READ, CENSUS_REPLACEMENT_STATEMENT.REPLACEMENT_SUMMARY_READ],
  [STATEMENT.SUMMARY_WRITE, CENSUS_REPLACEMENT_STATEMENT.REPLACEMENT_SUMMARY_WRITE],
  [STATEMENT.LEGACY_DELETE, CENSUS_REPLACEMENT_STATEMENT.LEGACY_DELETE],
  [STATEMENT.METRICS_DELETE, CENSUS_REPLACEMENT_STATEMENT.METRICS_DELETE]
];

function classify(sql: string): StatementKind {
  const match = STATEMENT_PATTERNS.find(([, pattern]) => pattern.test(sql));
  if (!match) throw new Error(`Unscripted statement reached the fake: ${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
  return match[0];
}

interface MeasurementPage {
  cursor: 'zero' | 'previous_last_id';
  rows: number;
}
interface SessionRow {
  state: string;
  plot_id: number;
  census_id: number;
  census_replacement_completed_at: string | null;
}
type SessionLockAnswer = SessionRow | 'no_row' | 'table_missing' | 'marker_column_missing';
interface ReplacementScript {
  measurementPages: MeasurementPage[];
  legacy: 'missing' | number[];
  metrics: number[];
  /** Answer for the n-th session-lock statement (0-based); default: active, matching scope, marker unset. */
  sessionLock?: (lockIndex: number) => SessionLockAnswer;
  failOn?: { kind: typeof STATEMENT.MEASUREMENT_DELETE | typeof STATEMENT.METRICS_DELETE; occurrence: number };
  preliminaryMarkerSet?: boolean;
  /** What the staged-row count finds; default: the declared file's rows under its own batch. */
  stagedRows?: Array<{ FileID: string; BatchID: string; stagedRows: number }>;
}
interface RecordedStatement {
  kind: StatementKind;
  sql: string;
  params: unknown[];
}
interface RecordedTransaction {
  id: string;
  timeoutMs: number | undefined;
  statements: RecordedStatement[];
  outcome: 'open' | 'committed' | 'rolled_back';
}

class InjectedStatementFailure extends Error {}

function missingTableError(table: string): Error {
  return Object.assign(new Error(`Table '${SCHEMA}.${table}' doesn't exist`), { code: 'ER_NO_SUCH_TABLE' });
}

const ACTIVE_SESSION: SessionRow = { state: FINISHED_UPLOAD_STATE, plot_id: PLOT_ID, census_id: CENSUS_ID, census_replacement_completed_at: null };
const MARKER_SET_SESSION: SessionRow = { ...ACTIVE_SESSION, census_replacement_completed_at: '2026-10-27 00:00:00' };

function makeReplacementConnectionManager(script: ReplacementScript) {
  const transactions: RecordedTransaction[] = [];
  const outsideTransactions: RecordedStatement[] = [];
  let current: RecordedTransaction | null = null;
  let pageIndex = 0;
  let previousLastID = 0;
  let lastIDs: number[] = [];
  let lockIndex = 0;
  let legacyIndex = 0;
  let metricsIndex = 0;
  let storedSummary: string | null = null;
  const occurrences = new Map<StatementKind, number>();

  const executeQuery = async (sql: string, params: unknown[] = [], transactionID?: string) => {
    const kind = classify(String(sql));
    const target = current && transactionID === current.id ? current.statements : outsideTransactions;
    target.push({ kind, sql: String(sql), params });
    const occurrence = (occurrences.get(kind) ?? 0) + 1;
    occurrences.set(kind, occurrence);
    if (script.failOn && script.failOn.kind === kind && script.failOn.occurrence === occurrence) {
      throw new InjectedStatementFailure(`injected failure at ${kind} #${occurrence}`);
    }
    switch (kind) {
      case STATEMENT.MARKER_COLUMN_STATE:
        return [{ tableCount: 1, columnCount: 1 }];
      case STATEMENT.MARKER_PROBE:
        return [{ census_replacement_completed_at: script.preliminaryMarkerSet ? '2026-10-27 00:00:00' : null }];
      case STATEMENT.FAMILY_PROBE:
        throw new Error('A census replacement must not look at staged rows outside the verification count');
      case STATEMENT.STAGED_ROW_COUNT:
        return script.stagedRows ?? [{ FileID: FILE_NAME, BatchID: BATCH_ID, stagedRows: DECLARED_ROWS }];
      case STATEMENT.SESSION_LOCK: {
        const answer = (script.sessionLock ?? (() => ACTIVE_SESSION))(lockIndex++);
        if (answer === 'table_missing') throw missingTableError('upload_sessions');
        if (answer === 'marker_column_missing') return [{ state: FINISHED_UPLOAD_STATE, plot_id: PLOT_ID, census_id: CENSUS_ID }];
        return answer === 'no_row' ? [] : [answer];
      }
      case STATEMENT.MEASUREMENT_ID_SELECT: {
        const page = script.measurementPages[pageIndex];
        if (!page)
          throw new Error(`Measurement page ${pageIndex + 1} requested; the script has ${script.measurementPages.length}. Unit A did not end where expected.`);
        const expectedCursor = page.cursor === 'zero' ? 0 : previousLastID;
        const requestedCursor = params[params.length - 1];
        if (requestedCursor !== expectedCursor)
          throw new Error(`Page ${pageIndex + 1} requested at cursor ${String(requestedCursor)}; the script expects ${expectedCursor}.`);
        lastIDs = Array.from({ length: page.rows }, (_, index) => (pageIndex + 1) * ID_STRIDE + index);
        if (lastIDs.length > 0) previousLastID = lastIDs[lastIDs.length - 1];
        pageIndex += 1;
        return lastIDs.map(id => ({ CoreMeasurementID: id }));
      }
      case STATEMENT.ERROR_LINK_DELETE:
      case STATEMENT.MEASUREMENT_DELETE:
        return { affectedRows: lastIDs.length };
      case STATEMENT.SUMMARY_READ:
        return storedSummary === null ? [] : [{ ChangeID: 1, OldRowState: storedSummary }];
      case STATEMENT.SUMMARY_WRITE:
        storedSummary = String(/^\s*INSERT/.test(String(sql)) ? params[1] : params[0]);
        return { affectedRows: 1 };
      case STATEMENT.LEGACY_DELETE: {
        if (script.legacy === 'missing') throw missingTableError('failedmeasurements');
        const affectedRows = script.legacy[legacyIndex++];
        if (affectedRows === undefined) throw new Error('Legacy pass requested past the script: unit B did not end where expected.');
        return { affectedRows };
      }
      case STATEMENT.METRICS_DELETE: {
        const affectedRows = script.metrics[metricsIndex++];
        if (affectedRows === undefined) throw new Error('Metrics window requested past the script: unit C did not end where expected.');
        return { affectedRows };
      }
      case STATEMENT.MARKER_UPDATE:
        return { affectedRows: 1 };
    }
  };

  const withTransaction = async <T>(
    fn: (tx: { id: string; query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<T>,
    opts?: { timeoutMs?: number }
  ) => {
    const transaction: RecordedTransaction = { id: `tx-${transactions.length + 1}`, timeoutMs: opts?.timeoutMs, statements: [], outcome: 'open' };
    transactions.push(transaction);
    current = transaction;
    try {
      const result = await fn({ id: transaction.id, query: (sql, params) => executeQuery(sql, params, transaction.id) });
      transaction.outcome = 'committed';
      return result;
    } catch (error) {
      transaction.outcome = 'rolled_back';
      throw error;
    } finally {
      current = null;
    }
  };

  const readSummary = () => (storedSummary === null ? null : (JSON.parse(storedSummary) as Record<string, unknown>));
  return { connectionManager: { executeQuery, withTransaction } as unknown as ConnectionManager, transactions, outsideTransactions, readSummary };
}

type TransactionKind = 'measurement_window' | 'legacy_pass' | 'metrics_window' | 'completion' | 'session_check_only';
function transactionKind(transaction: RecordedTransaction): TransactionKind {
  const kinds = new Set(transaction.statements.map(statement => statement.kind));
  if (kinds.has(STATEMENT.MEASUREMENT_ID_SELECT)) return 'measurement_window';
  if (kinds.has(STATEMENT.LEGACY_DELETE)) return 'legacy_pass';
  if (kinds.has(STATEMENT.METRICS_DELETE)) return 'metrics_window';
  if (kinds.has(STATEMENT.MARKER_UPDATE)) return 'completion';
  return 'session_check_only';
}

function describeTransactions(transactions: RecordedTransaction[]): string[] {
  return transactions.map(
    transaction =>
      `${transaction.id} ${transaction.outcome} ${transactionKind(transaction)}: ${transaction.statements.map(statement => statement.kind).join(',')}`
  );
}

function replacementParams(overrides: Partial<CensusReplacementParams> = {}): CensusReplacementParams {
  return {
    schema: SCHEMA,
    plotID: PLOT_ID,
    censusID: CENSUS_ID,
    uploadSessionID: SESSION_ID,
    incomingBatches: [{ fileName: FILE_NAME, batchID: BATCH_ID, expectedRows: DECLARED_ROWS }],
    changedBy: 'unit-test@forestgeo.test',
    ...overrides
  };
}

function chunkParams(overrides: Partial<StageChunkInput> = {}): StageChunkInput {
  return {
    schema: SCHEMA,
    fileName: FILE_NAME,
    batchID: BATCH_ID,
    plotID: PLOT_ID,
    censusID: CENSUS_ID,
    uploadMode: UploadMode.CLEAN_REUPLOAD,
    sourceFormat: SourceFormat.csv,
    rawRows: [VALID_ROW],
    csvHeaders: CSV_HEADERS,
    delimiter: ',',
    uploadSessionID: SESSION_ID,
    firstRowOrdinal: 0,
    changedBy: 'unit-test@forestgeo.test',
    ...overrides
  };
}

const SINGLE_SHORT_WINDOW_SCRIPT: ReplacementScript = {
  measurementPages: [{ cursor: 'zero', rows: SHORT_WINDOW_ROWS }],
  legacy: [0],
  metrics: [0]
};

const REPLACEMENT_UNIT_OF_STATEMENT: Partial<Record<StatementKind, 'A' | 'B' | 'C' | 'D'>> = {
  [STATEMENT.MEASUREMENT_ID_SELECT]: 'A',
  [STATEMENT.ERROR_LINK_DELETE]: 'A',
  [STATEMENT.MEASUREMENT_DELETE]: 'A',
  [STATEMENT.SUMMARY_READ]: 'A',
  [STATEMENT.SUMMARY_WRITE]: 'A',
  [STATEMENT.LEGACY_DELETE]: 'B',
  [STATEMENT.METRICS_DELETE]: 'C',
  [STATEMENT.MARKER_UPDATE]: 'D'
};

const MEASUREMENT = 'measurement_window';
const LEGACY = 'legacy_pass';
const METRICS = 'metrics_window';
const COMPLETION = 'completion';

/**
 * Runs the replacement against the fake. The engine's first transaction only verifies the declaration under the session
 * lock; it is returned apart so `transactions` holds the replacement units A-D alone. A script's `sessionLock` answers
 * apply to the units, in order.
 */
async function runReplacement(script: ReplacementScript, overrides: Partial<CensusReplacementParams> = {}) {
  const unitSessionLock = script.sessionLock;
  const harness = makeReplacementConnectionManager({
    ...script,
    sessionLock: lockIndex => (lockIndex === 0 ? ACTIVE_SESSION : (unitSessionLock?.(lockIndex - 1) ?? ACTIVE_SESSION))
  });
  let result: Awaited<ReturnType<typeof replaceCensusForCleanReupload>> | undefined;
  let error: unknown;
  try {
    result = await replaceCensusForCleanReupload(harness.connectionManager, replacementParams(overrides));
  } catch (thrown) {
    error = thrown;
  }
  console.log(
    `[replaceCensusForCleanReupload] result=${JSON.stringify(result)} error=${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`
  );
  console.log(describeTransactions(harness.transactions));
  const verification = script.preliminaryMarkerSet ? undefined : harness.transactions[0];
  const transactions = script.preliminaryMarkerSet ? [] : harness.transactions.slice(1);
  return { ...harness, transactions, verification, result, error };
}

function allStatements(transactions: RecordedTransaction[]): RecordedStatement[] {
  return transactions.flatMap(transaction => transaction.statements);
}

const loggedEvents = (event: string) => vi.mocked(ailogger.info).mock.calls.filter(([message]) => message === event);

describe('replaceCensusForCleanReupload', () => {
  it('U3: commits each unit in its own transaction, marker last (catches: one transaction for everything; marker in an earlier transaction; no confirming window; metrics inside a measurement window; session lock taken with a plain read)', async () => {
    const { result, error, transactions, readSummary } = await runReplacement({
      measurementPages: [
        { cursor: 'zero', rows: W },
        { cursor: 'previous_last_id', rows: W },
        { cursor: 'previous_last_id', rows: W - 1 },
        { cursor: 'zero', rows: 0 }
      ],
      legacy: 'missing',
      metrics: [3]
    });

    expect(error).toBeUndefined();
    expect(result).toEqual({ outcome: 'replaced', deletedRows: 3 * W - 1, windowCount: 4 });
    console.log('[U3] census-replacement summary row', JSON.stringify(readSummary()));
    expect(readSummary()?.deletedRowCounts, 'one summary row holds every window').toEqual({ coremeasurements: 3 * W - 1 });
    for (const transaction of transactions.filter(candidate => candidate.statements.some(statement => statement.kind === STATEMENT.MEASUREMENT_DELETE))) {
      const kinds = transaction.statements.map(statement => statement.kind);
      expect(kinds.slice(-2), `${transaction.id} adds its count to the summary after its delete, in the same transaction`).toEqual([
        STATEMENT.SUMMARY_READ,
        STATEMENT.SUMMARY_WRITE
      ]);
    }
    expect(transactions.map(transactionKind)).toEqual([MEASUREMENT, MEASUREMENT, MEASUREMENT, MEASUREMENT, LEGACY, METRICS, COMPLETION]);
    expect(transactions.map(transaction => transaction.outcome)).toEqual(Array(7).fill('committed'));
    for (const transaction of transactions) {
      expect(transaction.statements[0]?.kind, `${transaction.id} must start with the session lock`).toBe(STATEMENT.SESSION_LOCK);
      expect(transaction.statements[0]?.sql, `${transaction.id} must lock the session row with FOR UPDATE, not read it`).toMatch(SESSION_LOCK_CLAUSE);
      const unitKinds = new Set(transaction.statements.map(statement => REPLACEMENT_UNIT_OF_STATEMENT[statement.kind]).filter(Boolean));
      expect(unitKinds.size, `${transaction.id} mixes units: ${[...unitKinds].join(',')}`).toBeLessThanOrEqual(1);
      expect(transaction.timeoutMs).toBe(CENSUS_REPLACEMENT_TRANSACTION_TIMEOUT_MS);
    }
    const markerUpdateTransactions = transactions.filter(transaction => transaction.statements.some(statement => statement.kind === STATEMENT.MARKER_UPDATE));
    expect(markerUpdateTransactions.map(transaction => transaction.id)).toEqual(['tx-8']);

    const logKeys = { schema: SCHEMA, plotID: PLOT_ID, censusID: CENSUS_ID, uploadSessionID: SESSION_ID, batchID: BATCH_ID };
    const started = loggedEvents(CENSUS_REPLACEMENT_STARTED_EVENT);
    const completed = loggedEvents(CENSUS_REPLACEMENT_COMPLETED_EVENT);
    console.log('[U3] started log', JSON.stringify(started), 'completed log', JSON.stringify(completed));
    expect(started).toHaveLength(1);
    expect(started[0][1]).toEqual(logKeys);
    expect(completed).toHaveLength(1);
    expect(completed[0][1]).toEqual({
      ...logKeys,
      outcome: 'replaced',
      deletedRows: 3 * W - 1,
      windowCount: 4,
      slowestWindowMs: expect.any(Number),
      elapsedMs: expect.any(Number)
    });
    const completedContext = completed[0][1] as { slowestWindowMs: number; elapsedMs: number };
    expect(completedContext.slowestWindowMs).toBeGreaterThanOrEqual(0);
    expect(completedContext.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  describe('U4: unit A ends on the confirming pass', () => {
    it('a) full, full, empty at the cursor, then an empty confirming pass: 4 measurement windows + legacy + metrics + completion (catches: ending unit A on an empty cursor window)', async () => {
      const { result, transactions } = await runReplacement({
        measurementPages: [
          { cursor: 'zero', rows: W },
          { cursor: 'previous_last_id', rows: W },
          { cursor: 'previous_last_id', rows: 0 },
          { cursor: 'zero', rows: 0 }
        ],
        legacy: 'missing',
        metrics: [0]
      });
      expect(transactions).toHaveLength(7);
      expect(result).toEqual({ outcome: 'replaced', deletedRows: 2 * W, windowCount: 4 });
    });

    it('b) an empty census ends on its first window, which already covered the whole scope (catches: an extra confirming pass at cursor 0)', async () => {
      const { result, transactions } = await runReplacement({ measurementPages: [{ cursor: 'zero', rows: 0 }], legacy: 'missing', metrics: [0] });
      expect(transactions.map(transactionKind)).toEqual([MEASUREMENT, LEGACY, METRICS, COMPLETION]);
      expect(result).toEqual({ outcome: 'replaced', deletedRows: 0, windowCount: 1 });
    });

    it('c) a short first window ends unit A with no confirming pass (catches: a loop that never ends or skips completion)', async () => {
      const { result, transactions } = await runReplacement({
        measurementPages: [{ cursor: 'zero', rows: SHORT_WINDOW_ROWS }],
        legacy: 'missing',
        metrics: [0]
      });
      expect(transactions.map(transactionKind)).toEqual([MEASUREMENT, LEGACY, METRICS, COMPLETION]);
      expect(result).toEqual({ outcome: 'replaced', deletedRows: SHORT_WINDOW_ROWS, windowCount: 1 });
    });
  });

  it('U5: a failing window propagates and nothing after it runs (catches: marker set on a partial replacement; errors swallowed)', async () => {
    const { error, transactions } = await runReplacement({
      measurementPages: [
        { cursor: 'zero', rows: W },
        { cursor: 'previous_last_id', rows: W }
      ],
      legacy: [0],
      metrics: [0],
      failOn: { kind: STATEMENT.MEASUREMENT_DELETE, occurrence: 2 }
    });

    expect(error).toBeInstanceOf(InjectedStatementFailure);
    expect(transactions.map(transaction => transaction.outcome)).toEqual(['committed', 'rolled_back']);
    expect(transactions.map(transactionKind)).toEqual([MEASUREMENT, MEASUREMENT]);
    expect(allStatements(transactions).some(statement => statement.kind === STATEMENT.MARKER_UPDATE)).toBe(false);
    expect(loggedEvents(CENSUS_REPLACEMENT_STARTED_EVENT)).toHaveLength(1);
    expect(loggedEvents(CENSUS_REPLACEMENT_COMPLETED_EVENT)).toHaveLength(0);
  });

  describe('U6: every unit re-checks the session under its lock', () => {
    const UNITS = [
      { unit: 'A (measurements)', lockIndex: 0 },
      { unit: 'B (legacy failures)', lockIndex: 1 },
      { unit: 'C (metrics)', lockIndex: 2 },
      { unit: 'D (marker)', lockIndex: 3 }
    ] as const;
    const REFUSALS: ReadonlyArray<[string, SessionLockAnswer]> = [
      ['an abandoned session', { ...ACTIVE_SESSION, state: UploadSessionState.ABANDONED }],
      ['a session of another census', { ...ACTIVE_SESSION, census_id: CENSUS_ID + 1 }],
      ['a session of another plot', { ...ACTIVE_SESSION, plot_id: PLOT_ID + 1 }],
      ['no session row', 'no_row'],
      ['no upload_sessions table', 'table_missing']
    ];

    function lockAnswerAt(lockIndex: number, answer: SessionLockAnswer): ReplacementScript['sessionLock'] {
      return index => (index === lockIndex ? answer : ACTIVE_SESSION);
    }

    function expectNoWorkInTransactionAndNoLaterTransaction(transactions: RecordedTransaction[], lockIndex: number) {
      expect(transactions, `no transaction after the refusing one (lock #${lockIndex})`).toHaveLength(lockIndex + 1);
      expect(transactions[lockIndex].statements.map(statement => statement.kind)).toEqual([STATEMENT.SESSION_LOCK]);
    }

    it.each(UNITS.flatMap(({ unit, lockIndex }) => REFUSALS.map(([refusal, answer]) => [unit, refusal, lockIndex, answer] as const)))(
      'unit %s refuses %s with UploadSessionOwnershipError and deletes nothing (catches: removing a section 4 check from a unit)',
      async (_unit, _refusal, lockIndex, answer) => {
        const { error, transactions } = await runReplacement({ ...SINGLE_SHORT_WINDOW_SCRIPT, sessionLock: lockAnswerAt(lockIndex, answer) });
        expect(error).toBeInstanceOf(UploadSessionOwnershipError);
        expectNoWorkInTransactionAndNoLaterTransaction(transactions, lockIndex);
        expect(transactions[lockIndex].outcome).toBe('rolled_back');
      }
    );

    it.each(UNITS.map(({ unit, lockIndex }) => [unit, lockIndex] as const))(
      'unit %s yields to a peer that already set the marker: completed_by_peer, nothing deleted (catches: running a window after the peer finished)',
      async (_unit, lockIndex) => {
        const { result, error, transactions } = await runReplacement({
          ...SINGLE_SHORT_WINDOW_SCRIPT,
          sessionLock: lockAnswerAt(lockIndex, MARKER_SET_SESSION)
        });
        expect(error).toBeUndefined();
        expect(result?.outcome).toBe('completed_by_peer');
        expectNoWorkInTransactionAndNoLaterTransaction(transactions, lockIndex);
        expect(transactions[lockIndex].outcome).toBe('committed');
        expect(loggedEvents(CENSUS_REPLACEMENT_COMPLETED_EVENT)).toHaveLength(1);
      }
    );

    it.each(UNITS.map(({ unit, lockIndex }) => [unit, lockIndex] as const))(
      'unit %s refuses a lock row without the marker column (catches: an absent column read as "set", review P3-2)',
      async (_unit, lockIndex) => {
        const { error, transactions } = await runReplacement({ ...SINGLE_SHORT_WINDOW_SCRIPT, sessionLock: lockAnswerAt(lockIndex, 'marker_column_missing') });
        expect(error).toBeInstanceOf(CensusReplacementMarkerColumnMissingError);
        expect((error as Error).message).toContain(MARKER_COLUMN);
        expectNoWorkInTransactionAndNoLaterTransaction(transactions, lockIndex);
      }
    );
  });

  describe('U7: staging validates input before its first statement (catches: a chunk with bad input reaching the database, the #504 regression)', () => {
    const MISALIGNED = 'a column-count mismatch';
    it.each([
      ['no rows', { rawRows: [] }, EmptyMeasurementUploadError],
      ['only blank rows', { rawRows: [BLANK_ROW] }, EmptyMeasurementUploadError],
      [MISALIGNED, {}, MeasurementChunkResolutionError],
      [
        'a batch id too long to take a sub-batch suffix',
        { batchID: 'b'.repeat(MAX_ORIGINAL_BATCH_ID_LENGTH + 1), firstRowOrdinal: 0 },
        OriginalBatchIDTooLongError
      ],
      [
        'a first row ordinal past the last nameable sub-batch',
        { firstRowOrdinal: getIngestionBatchSize() * MAX_SUB_BATCH_ORDINAL },
        InvalidFirstRowOrdinalError
      ],
      [
        'a first row ordinal at the largest safe integer ahead of a leading invalid row, whose first valid row would not be a safe integer',
        { firstRowOrdinal: Number.MAX_SAFE_INTEGER, rawRows: [INVALID_NON_BLANK_ROW, VALID_ROW] },
        InvalidFirstRowOrdinalError
      ],
      [
        'a first row ordinal in the last nameable sub-batch whose second row spills into the next',
        { firstRowOrdinal: getIngestionBatchSize() * MAX_SUB_BATCH_ORDINAL - 1, rawRows: [VALID_ROW, VALID_ROW] },
        SubBatchOrdinalOverflowError
      ]
    ])('%s throws before any statement is issued', async (label, overrides, expectedError) => {
      if (label === MISALIGNED) {
        const { resolveMeasurementChunk: realResolve } =
          await vi.importActual<typeof import('@/lib/column-mapping/measurement-rows')>('@/lib/column-mapping/measurement-rows');
        vi.mocked(resolveMeasurementChunk).mockImplementationOnce((...args) => ({ ...realResolve(...args), columnCountMismatch: true }));
      }
      const executeQuery = vi.fn();
      const staging = stageMeasurementChunk({ executeQuery } as unknown as ConnectionManager, { ...chunkParams(overrides), transactionID: 'invalid-input-tx' });
      await expect(staging).rejects.toBeInstanceOf(expectedError);
      expect(executeQuery).not.toHaveBeenCalled();
    });
  });

  describe('U8: a session that already replaced its census answers without a transaction (catches: replacing on every request)', () => {
    it('answers already_completed and issues no replacement transaction', async () => {
      const { result, error, transactions, verification } = await runReplacement({ ...SINGLE_SHORT_WINDOW_SCRIPT, preliminaryMarkerSet: true });
      expect(error).toBeUndefined();
      expect(result).toEqual({ outcome: 'already_completed', deletedRows: 0, windowCount: 0 });
      expect(transactions).toHaveLength(0);
      expect(verification).toBeUndefined();
    });
  });

  describe('U12: the declaration is verified under the session lock before anything is deleted (catches: a replacement that trusts the caller)', () => {
    const SECOND_FILE = { fileName: 'second.csv', batchID: 'second-batch-0001' };
    const SUB_BATCH = (batchID: string, ordinal: number) => `${batchID}__sub${String(ordinal).padStart(3, '0')}`;

    it('locks the session row FOR UPDATE and counts in the same transaction, then replaces', async () => {
      const { result, error, verification, transactions } = await runReplacement(SINGLE_SHORT_WINDOW_SCRIPT);
      expect(error).toBeUndefined();
      expect(verification?.statements.map(statement => statement.kind)).toEqual([STATEMENT.SESSION_LOCK, STATEMENT.STAGED_ROW_COUNT]);
      expect(verification?.statements[0].sql).toMatch(SESSION_LOCK_CLAUSE);
      expect(verification?.statements[1].params).toEqual([SESSION_ID, PLOT_ID, CENSUS_ID]);
      expect(verification?.timeoutMs).toBe(CENSUS_REPLACEMENT_TRANSACTION_TIMEOUT_MS);
      expect(transactions.length).toBeGreaterThan(0);
      expect(result?.outcome).toBe('replaced');
    });

    it('sums the sub-batches of a family and spares every declared family in every window', async () => {
      const { result, error, transactions } = await runReplacement(
        {
          ...SINGLE_SHORT_WINDOW_SCRIPT,
          stagedRows: [
            { FileID: FILE_NAME, BatchID: SUB_BATCH(BATCH_ID, 1), stagedRows: 2 },
            { FileID: FILE_NAME, BatchID: SUB_BATCH(BATCH_ID, 2), stagedRows: 1 },
            { FileID: SECOND_FILE.fileName, BatchID: SECOND_FILE.batchID, stagedRows: 4 }
          ]
        },
        {
          incomingBatches: [
            { fileName: FILE_NAME, batchID: BATCH_ID, expectedRows: DECLARED_ROWS },
            { ...SECOND_FILE, expectedRows: 4 },
            { fileName: 'rejected-only.csv', batchID: 'rejected-only-batch', expectedRows: 0 }
          ]
        }
      );
      expect(error).toBeUndefined();
      expect(result?.outcome).toBe('replaced');
      const idSelect = allStatements(transactions).find(statement => statement.kind === STATEMENT.MEASUREMENT_ID_SELECT);
      const legacyDelete = allStatements(transactions).find(statement => statement.kind === STATEMENT.LEGACY_DELETE);
      const metricsDelete = allStatements(transactions).find(statement => statement.kind === STATEMENT.METRICS_DELETE);
      const sparedFamilies = ['rejected-only-batch', SECOND_FILE.batchID, BATCH_ID].sort();
      for (const statement of [idSelect, legacyDelete, metricsDelete]) {
        expect(statement?.params.filter(param => sparedFamilies.includes(String(param))).sort(), `${statement?.kind} spares every declared family`).toEqual(
          sparedFamilies
        );
      }
    });

    it.each([
      [
        'an undeclared file is staged',
        [
          { FileID: FILE_NAME, BatchID: BATCH_ID, stagedRows: DECLARED_ROWS },
          { FileID: SECOND_FILE.fileName, BatchID: SECOND_FILE.batchID, stagedRows: 2 }
        ],
        {}
      ],
      [
        'a file declared with no rows has rows staged',
        [{ FileID: FILE_NAME, BatchID: BATCH_ID, stagedRows: 1 }],
        { incomingBatches: [{ fileName: FILE_NAME, batchID: BATCH_ID, expectedRows: 0 }] }
      ]
    ])('refuses when %s: StagedRowsMismatchError, nothing deleted', async (_label, stagedRows, overrides) => {
      const { error, transactions, verification } = await runReplacement({ ...SINGLE_SHORT_WINDOW_SCRIPT, stagedRows }, overrides);
      expect(error).toBeInstanceOf(StagedRowsMismatchError);
      expect((error as Error).message).toContain('existing census data was kept');
      expect(verification?.outcome).toBe('rolled_back');
      expect(transactions).toHaveLength(0);
    });
  });

  describe('U10: the confirming pass follows the cursor rules', () => {
    it('a) full, short at a cursor, then a confirming window with rows: 3 windows (catches: ending on a short cursor window without the full-scope pass)', async () => {
      const { result, transactions } = await runReplacement({
        measurementPages: [
          { cursor: 'zero', rows: W },
          { cursor: 'previous_last_id', rows: W - 1 },
          { cursor: 'zero', rows: 3 }
        ],
        legacy: 'missing',
        metrics: [0]
      });
      expect(transactions.map(transactionKind)).toEqual([MEASUREMENT, MEASUREMENT, MEASUREMENT, LEGACY, METRICS, COMPLETION]);
      expect(result).toEqual({ outcome: 'replaced', deletedRows: W + W - 1 + 3, windowCount: 3 });
    });

    it('b) a full confirming window moves the cursor on and needs its own confirmation: 5 windows (catches: ending on a full confirming window; resetting the cursor on every window)', async () => {
      const { result, transactions } = await runReplacement({
        measurementPages: [
          { cursor: 'zero', rows: W },
          { cursor: 'previous_last_id', rows: W - 1 },
          { cursor: 'zero', rows: W },
          { cursor: 'previous_last_id', rows: 0 },
          { cursor: 'zero', rows: 0 }
        ],
        legacy: 'missing',
        metrics: [0]
      });
      expect(transactions.map(transactionKind)).toEqual([MEASUREMENT, MEASUREMENT, MEASUREMENT, MEASUREMENT, MEASUREMENT, LEGACY, METRICS, COMPLETION]);
      expect(result).toEqual({ outcome: 'replaced', deletedRows: W + W - 1 + W, windowCount: 5 });
    });
  });

  describe('U11: metrics are deleted one window per transaction', () => {
    it('three windows are three transactions, each with the session lock, before the completion (catches: all metrics in one transaction; the marker before the last metrics window; a metrics window without the session lock)', async () => {
      const { transactions } = await runReplacement({
        measurementPages: [{ cursor: 'zero', rows: SHORT_WINDOW_ROWS }],
        legacy: 'missing',
        metrics: [W, W, METRICS_TAIL_ROWS]
      });
      expect(transactions.map(transactionKind)).toEqual([MEASUREMENT, LEGACY, METRICS, METRICS, METRICS, COMPLETION]);
      for (const metricsTransaction of transactions.filter(transaction => transactionKind(transaction) === METRICS)) {
        expect(metricsTransaction.statements.map(statement => statement.kind)).toEqual([STATEMENT.SESSION_LOCK, STATEMENT.METRICS_DELETE]);
      }
    });

    it('a failing second window stops the sequence: no third window, no completion', async () => {
      const { error, transactions } = await runReplacement({
        measurementPages: [{ cursor: 'zero', rows: SHORT_WINDOW_ROWS }],
        legacy: 'missing',
        metrics: [W, W, METRICS_TAIL_ROWS],
        failOn: { kind: STATEMENT.METRICS_DELETE, occurrence: 2 }
      });
      expect(error).toBeInstanceOf(InjectedStatementFailure);
      const metricsTransactions = transactions.filter(transaction => transactionKind(transaction) === METRICS);
      expect(metricsTransactions.map(transaction => transaction.outcome)).toEqual(['committed', 'rolled_back']);
      expect(transactions.map(transactionKind)).not.toContain(COMPLETION);
    });
  });
});

describe('U9: a Clean Re-Upload chunk takes the session lock before it stages anything', () => {
  const STAGING_TRANSACTION_ID = 'staging-tx';
  const SOURCE_FORMAT_COLUMN_CHECK = /information_schema\.COLUMNS[\s\S]*SourceFormat/;
  const STAGING_INSERT = /INSERT IGNORE INTO\s+\S+\.temporarymeasurements/;
  const ANY_DELETE = /^\s*DELETE\b/i;

  class ReachedStagingWork extends Error {}

  function makeStagingConnectionManager(sessionState: UploadSessionState) {
    const issuedSQL: string[] = [];
    const executeQuery = async (sql: string) => {
      const statement = String(sql);
      issuedSQL.push(statement);
      if (SOURCE_FORMAT_COLUMN_CHECK.test(statement)) return [{ count: 1 }];
      if (CENSUS_REPLACEMENT_STATEMENT.MARKER_COLUMN_STATE.test(statement)) return [{ tableCount: 1, columnCount: 1 }];
      if (CENSUS_REPLACEMENT_STATEMENT.SESSION_LOCK.test(statement)) {
        return [{ state: sessionState, plot_id: PLOT_ID, census_id: CENSUS_ID, census_replacement_completed_at: null }];
      }
      throw new ReachedStagingWork(statement.replace(/\s+/g, ' ').slice(0, 160));
    };
    const connectionManager = { executeQuery, acquireApplicationLock: async () => true } as unknown as ConnectionManager;
    return { connectionManager, issuedSQL };
  }

  async function stageAndCapture(sessionState: UploadSessionState, overrides: Partial<StageChunkInput> = {}) {
    const { connectionManager, issuedSQL } = makeStagingConnectionManager(sessionState);
    let thrown: unknown;
    try {
      await stageMeasurementChunk(connectionManager, { ...chunkParams(overrides), transactionID: STAGING_TRANSACTION_ID });
    } catch (error) {
      thrown = error;
    }
    console.log(`[U9] state=${sessionState} threw=${thrown instanceof Error ? `${thrown.name}: ${thrown.message}` : String(thrown)}`);
    console.log(
      '[U9] statements issued',
      issuedSQL.map(sql => sql.replace(/\s+/g, ' ').slice(0, 100))
    );
    return { thrown, issuedSQL };
  }

  it.each([UploadSessionState.UPLOADED, UploadSessionState.PROCESSING, UploadSessionState.ABANDONED])(
    'a chunk of a %s session is refused with UploadSessionOwnershipError before any INSERT or DELETE (catches: a late or retired session staging rows)',
    async state => {
      const { thrown, issuedSQL } = await stageAndCapture(state);
      expect(thrown).toBeInstanceOf(UploadSessionOwnershipError);
      expect(issuedSQL.filter(sql => STAGING_INSERT.test(sql))).toEqual([]);
      expect(issuedSQL.filter(sql => ANY_DELETE.test(sql))).toEqual([]);
    }
  );

  it.each([UploadSessionState.INITIALIZED, UploadSessionState.UPLOADING])(
    'a chunk of a %s session locks the session row FOR UPDATE after the marker column check and before its first staged-row statement',
    async state => {
      const { thrown, issuedSQL } = await stageAndCapture(state);
      expect(thrown).toBeInstanceOf(ReachedStagingWork);
      const kinds = issuedSQL.map(sql =>
        CENSUS_REPLACEMENT_STATEMENT.MARKER_COLUMN_STATE.test(sql)
          ? 'columnCheck'
          : CENSUS_REPLACEMENT_STATEMENT.SESSION_LOCK.test(sql)
            ? 'sessionLock'
            : 'other'
      );
      expect(kinds.indexOf('columnCheck')).toBeGreaterThanOrEqual(0);
      expect(kinds.indexOf('sessionLock')).toBeGreaterThan(kinds.indexOf('columnCheck'));
      expect(issuedSQL[kinds.indexOf('sessionLock')]).toMatch(SESSION_LOCK_CLAUSE);
      expect(kinds.indexOf('other'), 'the first statement after the lock is the staging work').toBe(kinds.indexOf('sessionLock') + 1);
    }
  );

  it('a REVISIONS chunk takes no session lock', async () => {
    const { issuedSQL } = await stageAndCapture(UploadSessionState.UPLOADED, { uploadMode: UploadMode.REVISIONS });
    expect(issuedSQL.some(sql => CENSUS_REPLACEMENT_STATEMENT.SESSION_LOCK.test(sql))).toBe(false);
  });

  it('a chunk without an upload session takes no session lock', async () => {
    const { issuedSQL } = await stageAndCapture(UploadSessionState.UPLOADED, { uploadSessionID: null });
    expect(issuedSQL.some(sql => CENSUS_REPLACEMENT_STATEMENT.SESSION_LOCK.test(sql))).toBe(false);
  });
});

describe('runCensusReplacementUnits with a caller-supplied owner (#561)', () => {
  const TARGET: CensusReplacementTarget = {
    schema: SCHEMA,
    plotID: PLOT_ID,
    censusID: CENSUS_ID,
    incomingBatchIDs: [BATCH_ID],
    summary: { recordID: 'owner-test:replacement', fileName: FILE_NAME, batchID: BATCH_ID, changedBy: 'owner-test' }
  };
  const OWNER_LOCK = 'owner-lock';
  const OWNER_COMPLETION = 'owner-completion';

  interface OwnerCall {
    step: typeof OWNER_LOCK | typeof OWNER_COMPLETION;
    transactionID: string;
    statementsAlreadyInTransaction: number;
  }

  function recordingOwner(harness: ReturnType<typeof makeReplacementConnectionManager>, lockAnswers: Array<'proceed' | 'marker_already_set'>) {
    const ownerCalls: OwnerCall[] = [];
    const record = (step: OwnerCall['step'], transactionID: string) => {
      const transaction = harness.transactions.find(candidate => candidate.id === transactionID);
      ownerCalls.push({ step, transactionID, statementsAlreadyInTransaction: transaction?.statements.length ?? -1 });
    };
    let lockIndex = 0;
    const owner: CensusReplacementOwner = {
      lockForUnit: vi.fn(async (transactionID: string) => {
        record(OWNER_LOCK, transactionID);
        return lockAnswers[Math.min(lockIndex++, lockAnswers.length - 1)];
      }),
      recordCompletion: vi.fn(async (transactionID: string) => {
        record(OWNER_COMPLETION, transactionID);
      })
    };
    return { owner, ownerCalls };
  }

  it('locks through the owner first in every unit and records completion through the owner in its own last transaction (catches: owner bypassed)', async () => {
    const harness = makeReplacementConnectionManager(SINGLE_SHORT_WINDOW_SCRIPT);
    const { owner, ownerCalls } = recordingOwner(harness, ['proceed']);

    const result = await runCensusReplacementUnits(harness.connectionManager, TARGET, owner);

    console.log(`[owner] result=${JSON.stringify(result)} ownerCalls=${JSON.stringify(ownerCalls)}`);
    console.log(describeTransactions(harness.transactions));
    expect(result.outcome).toBe('replaced');
    expect(result.deletedRows).toBe(SHORT_WINDOW_ROWS);
    expect(result.windowCount).toBe(1);
    expect(typeof result.slowestWindowMs).toBe('number');

    const locks = ownerCalls.filter(call => call.step === OWNER_LOCK);
    expect(
      locks.map(call => call.transactionID),
      'one owner lock per replacement transaction, in order'
    ).toEqual(harness.transactions.map(transaction => transaction.id));
    for (const lock of locks) expect(lock.statementsAlreadyInTransaction, `${lock.transactionID} locks before any statement`).toBe(0);

    const completion = ownerCalls.filter(call => call.step === OWNER_COMPLETION);
    expect(completion.map(call => call.transactionID)).toEqual([harness.transactions.at(-1)!.id]);
    expect(harness.transactions.at(-1)!.statements, 'the completion transaction runs only the owner write').toEqual([]);
    expect(allStatements(harness.transactions).some(statement => statement.kind === STATEMENT.SESSION_LOCK)).toBe(false);
    expect(allStatements(harness.transactions).some(statement => statement.kind === STATEMENT.MARKER_UPDATE)).toBe(false);
  });

  it.each([
    ['the first measurement window', ['marker_already_set'] as const, 1],
    ['the legacy pass', ['proceed', 'marker_already_set'] as const, 2],
    ['the completion unit', ['proceed', 'proceed', 'proceed', 'marker_already_set'] as const, 4]
  ])('returns completed_by_peer with no write when the owner reports the marker set at %s', async (_label, lockAnswers, expectedTransactions) => {
    const harness = makeReplacementConnectionManager(SINGLE_SHORT_WINDOW_SCRIPT);
    const { owner } = recordingOwner(harness, [...lockAnswers]);

    const result = await runCensusReplacementUnits(harness.connectionManager, TARGET, owner);

    console.log(`[owner] marker-set result=${JSON.stringify(result)}`);
    console.log(describeTransactions(harness.transactions));
    expect(result.outcome).toBe('completed_by_peer');
    expect(harness.transactions).toHaveLength(expectedTransactions);
    expect(harness.transactions.at(-1)!.statements, 'the transaction that saw the marker ran no window statement').toEqual([]);
    expect(owner.recordCompletion).not.toHaveBeenCalled();
  });
});

describe('runCensusReplacementUnits with a census-replacement guard (#641)', () => {
  const TARGET: CensusReplacementTarget = {
    schema: SCHEMA,
    plotID: PLOT_ID,
    censusID: CENSUS_ID,
    incomingBatchIDs: [BATCH_ID],
    summary: { recordID: 'guard-test:replacement', fileName: FILE_NAME, batchID: BATCH_ID, changedBy: 'guard-test' }
  };
  const PROCEED_OWNER: CensusReplacementOwner = { lockForUnit: async () => 'proceed', recordCompletion: async () => undefined };
  const NO_ROWS_SCRIPT: ReplacementScript = { measurementPages: [{ cursor: 'zero', rows: 0 }], legacy: [0], metrics: [0] };
  const METRICS_ONLY_SCRIPT: ReplacementScript = { measurementPages: [{ cursor: 'zero', rows: 0 }], legacy: [0], metrics: [SHORT_WINDOW_ROWS] };
  const GUARD_STEP = { CHECK: 'check', MARK: 'mark' } as const;

  function recordingGuard(harness: ReturnType<typeof makeReplacementConnectionManager>) {
    const calls: Array<{ step: (typeof GUARD_STEP)[keyof typeof GUARD_STEP]; transactionNumber: number }> = [];
    const guard: CensusReplacementGuard = {
      checkBeforeUnit: async () => {
        calls.push({ step: GUARD_STEP.CHECK, transactionNumber: harness.transactions.length });
      },
      markStarted: async () => {
        calls.push({ step: GUARD_STEP.MARK, transactionNumber: harness.transactions.length });
      }
    };
    return { guard, calls };
  }

  it('checks before the first deleting window, marks in the transaction that deleted, and leaves every later unit alone', async () => {
    const harness = makeReplacementConnectionManager(SINGLE_SHORT_WINDOW_SCRIPT);
    const { guard, calls } = recordingGuard(harness);

    const result = await runCensusReplacementUnits(harness.connectionManager, TARGET, PROCEED_OWNER, guard);

    console.log(`[guard] result=${JSON.stringify(result)} calls=${JSON.stringify(calls)} transactions=${harness.transactions.length}`);
    expect(result.deletedRows).toBe(SHORT_WINDOW_ROWS);
    expect(calls, 'one check and one mark, both inside the first window transaction').toEqual([
      { step: GUARD_STEP.CHECK, transactionNumber: 1 },
      { step: GUARD_STEP.MARK, transactionNumber: 1 }
    ]);
  });

  it('does not mark a unit that deleted nothing, and marks in the first later unit that changed rows', async () => {
    const harness = makeReplacementConnectionManager(METRICS_ONLY_SCRIPT);
    const { guard, calls } = recordingGuard(harness);

    await runCensusReplacementUnits(harness.connectionManager, TARGET, PROCEED_OWNER, guard);

    console.log(`[guard] calls=${JSON.stringify(calls)}`);
    expect(calls).toEqual([
      { step: GUARD_STEP.CHECK, transactionNumber: 1 },
      { step: GUARD_STEP.CHECK, transactionNumber: 2 },
      { step: GUARD_STEP.CHECK, transactionNumber: 3 },
      { step: GUARD_STEP.MARK, transactionNumber: 3 }
    ]);
  });

  it('marks in the completion unit when no unit deleted a row', async () => {
    const harness = makeReplacementConnectionManager(NO_ROWS_SCRIPT);
    const { guard, calls } = recordingGuard(harness);

    const result = await runCensusReplacementUnits(harness.connectionManager, TARGET, PROCEED_OWNER, guard);

    console.log(`[guard] result=${JSON.stringify(result)} calls=${JSON.stringify(calls)}`);
    expect(result.deletedRows).toBe(0);
    expect(calls).toEqual([
      { step: GUARD_STEP.CHECK, transactionNumber: 1 },
      { step: GUARD_STEP.CHECK, transactionNumber: 2 },
      { step: GUARD_STEP.CHECK, transactionNumber: 3 },
      { step: GUARD_STEP.CHECK, transactionNumber: 4 },
      { step: GUARD_STEP.MARK, transactionNumber: 4 }
    ]);
  });

  it('rolls the transaction back and runs no later unit when the mark cannot be written', async () => {
    const harness = makeReplacementConnectionManager(SINGLE_SHORT_WINDOW_SCRIPT);
    const markFailure = new Error('the event could not be recorded');
    const guard: CensusReplacementGuard = {
      checkBeforeUnit: async () => undefined,
      markStarted: async () => {
        throw markFailure;
      }
    };

    await expect(runCensusReplacementUnits(harness.connectionManager, TARGET, PROCEED_OWNER, guard)).rejects.toBe(markFailure);

    console.log(describeTransactions(harness.transactions));
    expect(harness.transactions.map(transaction => transaction.outcome)).toEqual(['rolled_back']);
  });

  it('runs with no guard exactly as before', async () => {
    const harness = makeReplacementConnectionManager(SINGLE_SHORT_WINDOW_SCRIPT);

    const result = await runCensusReplacementUnits(harness.connectionManager, TARGET, PROCEED_OWNER);

    expect(result.outcome).toBe('replaced');
    expect(harness.transactions.every(transaction => transaction.outcome === 'committed')).toBe(true);
  });
});

describe('countStagedRows (#561)', () => {
  it('runs inside the caller transaction when given one (catches: F counting outside its own transaction)', async () => {
    const executeQuery = vi.fn(async () => [{ count: 7 }]);
    const count = await countStagedRows({ executeQuery } as unknown as ConnectionManager, SCHEMA, FILE_NAME, BATCH_ID, PLOT_ID, CENSUS_ID, 'finalize-tx');
    console.log(`[countStagedRows] count=${count} call=${JSON.stringify(executeQuery.mock.calls[0])}`);
    expect(count).toBe(7);
    expect((executeQuery.mock.calls[0] as unknown[])[2]).toBe('finalize-tx');
  });

  it('stays outside any transaction when none is given', async () => {
    const executeQuery = vi.fn(async () => [{ count: 3 }]);
    const count = await countStagedRows({ executeQuery } as unknown as ConnectionManager, SCHEMA, FILE_NAME, BATCH_ID, PLOT_ID, CENSUS_ID);
    console.log(`[countStagedRows] count=${count} call=${JSON.stringify(executeQuery.mock.calls[0])}`);
    expect(count).toBe(3);
    expect((executeQuery.mock.calls[0] as unknown[])[2]).toBeUndefined();
  });
});

describe('CENSUS_REPLACEMENT_TRANSACTION_TIMEOUT_MS', () => {
  it('stays a quarter of the real reaper threshold (catches: one value changed without the other)', async () => {
    const { default: RealConnectionManager } = await vi.importActual<typeof import('@/lib/db/connectionmanager')>('@/lib/db/connectionmanager');
    console.log(
      `[timeout drift] callback deadline=${CENSUS_REPLACEMENT_TRANSACTION_TIMEOUT_MS}ms, headroom factor=${CENSUS_REPLACEMENT_REAPER_HEADROOM_FACTOR}, ` +
        `reaper threshold=${RealConnectionManager.DEFAULT_STALE_TRANSACTION_THRESHOLD_MS}ms`
    );
    expect(CENSUS_REPLACEMENT_TRANSACTION_TIMEOUT_MS * CENSUS_REPLACEMENT_REAPER_HEADROOM_FACTOR).toBe(
      RealConnectionManager.DEFAULT_STALE_TRANSACTION_THRESHOLD_MS
    );
  });
});

describe('CSV staging refuses the ArcGIS commit batch shape and its collation aliases (#561 N1, H2, AU17)', () => {
  const derivedArcgisBatchID = deriveArcgisCommitBatchID(crypto.randomUUID());
  const derivedBatchTail = derivedArcgisBatchID.slice('arc'.length);

  it.each([
    ['the derived id', derivedArcgisBatchID],
    ['uppercase', derivedArcgisBatchID.toUpperCase()],
    ['mixed case', `Arc${derivedBatchTail}`],
    ['accented', `\u00e0rc${derivedBatchTail}`],
    ['full width', `\uff41\uff52\uff43${derivedBatchTail}`]
  ])('throws ReservedBatchIDError for %s before resolving or touching the database', async (_label, arcgisShapedBatchID) => {
    const params = chunkParams({ batchID: arcgisShapedBatchID });

    expect(() => prepareMeasurementChunkForStaging(params)).toThrow(ReservedBatchIDError);
    expect(resolveMeasurementChunk).not.toHaveBeenCalled();

    const executeQuery = vi.fn();
    await expect(
      stageMeasurementChunk({ executeQuery } as unknown as ConnectionManager, { ...params, transactionID: 'reserved-batch-tx' })
    ).rejects.toBeInstanceOf(ReservedBatchIDError);
    console.log(`[AU17] ${arcgisShapedBatchID} refused; statements=${executeQuery.mock.calls.length}`);
    expect(executeQuery).not.toHaveBeenCalled();
  });
});
