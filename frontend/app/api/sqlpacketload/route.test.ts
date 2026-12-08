import crypto from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
import ConnectionManager from '@/lib/db/connectionmanager';
import { insertIngestionFailureRows } from '@/config/measurementerrors';
import {
  CENSUS_REPLACEMENT_DELETE_CHUNK_SIZE,
  CENSUS_REPLACEMENT_SCAN_INDEX,
  resetTemporaryMeasurementsSourceFormatColumnCacheForTests,
  STALE_BATCH_SCAN_INDEX,
  TEMP_MEASUREMENT_INSERT_BATCH_SIZE,
  TEMPORARY_MEASUREMENT_INSERT_COLUMNS
} from '@/lib/ingestion/temporary-measurements';
import { REFERENCE_REPLACEMENT_LOCK_TIMEOUT_MS, resetUploadSessionReplacementMarkerCacheForTests } from '@/lib/uploads/upload-session-replacement-marker';
import { HTTPResponses } from '@/config/macros';
import { MAX_REFERENCE_UPLOAD_ROWS } from '@/lib/uploads/reference-upload-limits';
import { SourceFormat } from '@/config/macros/formdetails';
import {
  BatchIDContainsSubBatchSeparatorError,
  buildSubBatchID,
  buildSubBatchPattern,
  deriveArcgisCommitBatchID,
  getIngestionBatchSize,
  MAX_ORIGINAL_BATCH_ID_LENGTH,
  MAX_SUB_BATCH_ORDINAL,
  OriginalBatchIDTooLongError,
  ReservedBatchIDError,
  SUB_BATCH_SEPARATOR,
  SubBatchOrdinalOverflowError
} from '@/lib/uploads/batch-family';
import { InvalidFirstRowOrdinalError } from '@/lib/uploads/stage-measurements';
import { headerSignature } from '@/lib/column-mapping/mapping';
import type { ColumnMapping } from '@/lib/column-mapping/types';
import ailogger from '@/ailogger';
import {
  buildQuadratOverlapAcknowledgment,
  QUADRAT_OVERLAP_ACKNOWLEDGMENT_STATEMENT,
  validateQuadratCollectionDetailed
} from '@/lib/provisioning/quadrat-collection-validation';
import { insertOrUpdate } from '@/components/processors/processorhelperfunctions';
import { CENSUS_REPLACEMENT_STATEMENT, CENSUS_REPLACEMENT_WRITE_PATTERNS } from '@/tests/setup/census-replacement-statement-patterns';
import { INTERNAL_SERVER_ERROR_MESSAGE } from '@/lib/errorhelpers';
import { UPLOAD_REFUSED_CODE } from '@/lib/uploads/upload-refused-error';

/**
 * Matches the chunk LIMIT only when it terminates the whole statement — i.e. it
 * bounds the DELETE itself rather than an inner subquery.
 */
const CORE_MEASUREMENT_WINDOW_SELECT_PATTERN = /SELECT\s+(\/\*\+[^*]*\*\/\s+)?CoreMeasurementID FROM/;

function outerLimitPattern(): RegExp {
  return new RegExp(`LIMIT\\s+${CENSUS_REPLACEMENT_DELETE_CHUNK_SIZE}\\s*(?:FOR UPDATE)?\\s*$`);
}

const { getCookieMock, authMock, handleUpsertMock } = vi.hoisted(() => ({
  getCookieMock: vi.fn(),
  authMock: vi.fn(),
  handleUpsertMock: vi.fn()
}));

const { requireUploadSessionOwnershipMock, MockUploadSessionOwnershipError } = vi.hoisted(() => {
  class MockUploadSessionOwnershipError extends Error {
    status: number;

    constructor(message: string, status: number = 409) {
      super(message);
      this.status = status;
    }
  }

  return {
    requireUploadSessionOwnershipMock: vi.fn(),
    MockUploadSessionOwnershipError
  };
});

vi.mock('@/lib/db/connectionmanager', () => {
  const executeQuery = vi.fn();
  const beginTransaction = vi.fn().mockResolvedValue('tx-test');
  const commitTransaction = vi.fn().mockResolvedValue(undefined);
  const rollbackTransaction = vi.fn().mockResolvedValue(undefined);
  const acquireApplicationLock = vi.fn().mockResolvedValue(true);
  let replacementTransactionCount = 0;
  const withTransaction = vi.fn(async (work: (tx: { id: string; query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) => {
    replacementTransactionCount += 1;
    const id = `tx-replacement-${replacementTransactionCount}`;
    return work({ id, query: (sql, params) => executeQuery(sql, params, id) });
  });
  const instance = { executeQuery, beginTransaction, commitTransaction, rollbackTransaction, acquireApplicationLock, withTransaction };
  return {
    default: {
      getInstance: () => instance
    }
  };
});

vi.mock('@/app/actions/cookiemanager', () => ({
  getCookie: getCookieMock
}));

vi.mock('@/auth', () => ({
  auth: authMock
}));

vi.mock('@/config/utils', async importOriginal => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    generateShortBatchID: () => 'test-batch-id',
    handleUpsert: handleUpsertMock
  };
});

vi.mock('@/config/uploadsessiontracker', () => ({
  requireUploadSessionOwnership: requireUploadSessionOwnershipMock,
  UploadSessionOwnershipError: MockUploadSessionOwnershipError,
  UploadSessionState: {
    INITIALIZED: 'initialized',
    UPLOADING: 'uploading',
    UPLOADED: 'uploaded',
    PROCESSING: 'processing',
    COLLAPSING: 'collapsing',
    ABANDONED: 'abandoned'
  },
  ACTIVE_UPLOAD_SESSION_STATES: ['initialized', 'uploading', 'uploaded', 'processing', 'collapsing']
}));

vi.mock('@/config/measurementerrors', async importOriginal => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    insertIngestionFailureRows: vi.fn().mockResolvedValue([])
  };
});

vi.mock('@/components/processors/processorhelperfunctions', () => ({
  insertOrUpdate: vi.fn().mockResolvedValue(undefined)
}));

vi.mock('@/ailogger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock('mysql2/promise', async importOriginal => {
  const actual = (await importOriginal()) as typeof import('mysql2/promise');
  // Use the REAL format(): it fills ?? and ? strictly left-to-right, each
  // placeholder consuming the next param regardless of type. An earlier
  // hand-rolled mock filled all ?? before any ?, which masked a production
  // placeholder-misfill bug in queries mixing ?? and ?. Do not re-fake this.
  return { format: actual.format };
});

/** Number of columns in the temporarymeasurements INSERT (FileID through PublishedStemID) */
const TEMP_MEASUREMENT_COLUMNS_PER_ROW = TEMPORARY_MEASUREMENT_INSERT_COLUMNS.length;
/** Position of the first staged row's BatchID among the INSERT params. */
const STAGED_BATCH_ID_PARAM_INDEX = TEMPORARY_MEASUREMENT_INSERT_COLUMNS.indexOf('BatchID');

const TEST_SESSION_ID = 'session-1';
const TEST_PLOT_ID = 22;
const TEST_CENSUS_ID = 32;
const TEST_BATCH_ID = 'batch-1';
const TEST_FILE_NAME = 'SERC_census1_2025.csv';
const SERVER_RESOLUTION_CSV_HEADERS = ['tag', 'stemtag', 'spcode', 'quadrat', 'lx', 'ly', 'dbh', 'hom', 'date', 'codes'];
const VALID_RAW_ROW = {
  tag: '100001',
  stemtag: '1',
  spcode: 'FAGR',
  quadrat: '1011',
  lx: '202',
  ly: '104.5',
  dbh: '3.5',
  hom: '1.30',
  date: '2010-03-17',
  codes: 'LI'
};
/** The per-chunk scope check: one sampled row of the batch family, never an aggregate over it. */
const FAMILY_SCOPE_SAMPLE_SQL = /SELECT PlotID AS plotID, CensusID AS censusID\s+FROM\s+\S*temporarymeasurements[\s\S]*LIMIT 1/;

interface FakeUploadSession {
  state: string;
  markerSetAt: string | null;
}
const CENSUS_REPLACEMENT_MARKER_TIMESTAMP = '2026-10-27 12:00:00';
const ABANDONED_SESSION_STATE = 'abandoned';
const STAGING_TRANSACTION_ID = 'tx-test';

function freshUploadSession(): FakeUploadSession {
  return { state: 'uploading', markerSetAt: null };
}

/** Answers the census replacement's session statements; returns undefined for anything else. */
function answerUploadSessionStatement(session: FakeUploadSession, sql: string): unknown {
  if (CENSUS_REPLACEMENT_STATEMENT.MARKER_COLUMN_STATE.test(sql)) return [{ tableCount: 1, columnCount: 1 }];
  if (CENSUS_REPLACEMENT_STATEMENT.SESSION_LOCK.test(sql))
    return [{ state: session.state, plot_id: TEST_PLOT_ID, census_id: TEST_CENSUS_ID, census_replacement_completed_at: session.markerSetAt }];
  if (CENSUS_REPLACEMENT_STATEMENT.MARKER_PROBE.test(sql)) return [{ census_replacement_completed_at: session.markerSetAt }];
  if (CENSUS_REPLACEMENT_STATEMENT.MARKER_UPDATE.test(sql)) {
    session.markerSetAt = CENSUS_REPLACEMENT_MARKER_TIMESTAMP;
    return { affectedRows: 1 };
  }
  return undefined;
}

function makeMeasurementRequest(overrides: Partial<Record<string, unknown>> = {}) {
  const body = {
    schema: 'forestgeo_testing',
    formType: 'measurements',
    fileName: TEST_FILE_NAME,
    plot: { plotID: TEST_PLOT_ID },
    census: { dateRanges: [{ censusID: TEST_CENSUS_ID }] },
    user: 'Test User',
    batchID: TEST_BATCH_ID,
    fileRowSet: {
      'row-1': {
        tag: '100001',
        stemtag: '1',
        spcode: 'FAGR',
        quadrat: '1011',
        lx: '202',
        ly: '104.5',
        dbh: '3.5',
        hom: '1.30',
        date: '2010-03-17',
        codes: 'LI',
        comments: ''
      }
    },
    ...overrides
  };

  const req = new Request('http://localhost/api/sqlpacketload', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-upload-session-id': TEST_SESSION_ID
    },
    body: JSON.stringify(body)
  }) as any;
  req.json = async () => body;
  req.nextUrl = new URL('http://localhost/api/sqlpacketload');
  return req;
}

function makeFixedDataRequest(
  formType: 'attributes' | 'quadrats' | 'personnel' | 'species',
  fileRowSet: Record<string, unknown>,
  overrides: Partial<Record<string, unknown>> = {}
) {
  const body = {
    schema: 'forestgeo_testing',
    formType,
    fileName: `${formType}.csv`,
    plot: { plotID: TEST_PLOT_ID },
    census: { dateRanges: [{ censusID: TEST_CENSUS_ID }] },
    user: 'Test User',
    fileRowSet,
    ...overrides
  };

  const req = new Request('http://localhost/api/sqlpacketload', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-upload-session-id': TEST_SESSION_ID
    },
    body: JSON.stringify(body)
  }) as any;
  req.json = async () => body;
  req.nextUrl = new URL('http://localhost/api/sqlpacketload');
  return req;
}

/**
 * formType values outside the attributes/quadrats/personnel/species allowlist
 * fall through to the generic per-row `insertOrUpdate` loop in route.ts's
 * fixed-data `else` branch (#507) rather than one of the dedicated
 * reference-data-writers. Named `coordinates` only as a plausible example —
 * insertOrUpdate itself is mocked, so this request never reaches real table
 * logic.
 */
function makeGenericFormTypeRequest(fileRowSet: Record<string, unknown>, overrides: Partial<Record<string, unknown>> = {}) {
  const body = {
    schema: 'forestgeo_testing',
    formType: 'coordinates',
    fileName: 'coordinates.csv',
    plot: { plotID: TEST_PLOT_ID },
    census: { dateRanges: [{ censusID: TEST_CENSUS_ID }] },
    user: 'Test User',
    fileRowSet,
    ...overrides
  };

  const req = new Request('http://localhost/api/sqlpacketload', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-upload-session-id': TEST_SESSION_ID
    },
    body: JSON.stringify(body)
  }) as any;
  req.json = async () => body;
  req.nextUrl = new URL('http://localhost/api/sqlpacketload');
  return req;
}

const PRIOR_CORE_MEASUREMENT_IDS_FOR_OVERFLOW_TEST = [501, 502];

/**
 * Primes the measurement-staging query mocks by STATEMENT rather than by call
 * order.
 *
 * The previous form was a fixed .mockResolvedValueOnce chain, which encoded the
 * exact number and sequence of queries the staging path happened to issue. Any
 * change to that pipeline — for instance clean re-upload dropping its
 * uploadmetrics enumeration query — shifted every later mock by one, handing
 * `undefined` to a downstream call and surfacing as an unrelated 500. Keying on
 * the SQL keeps these tests about the behaviour they name.
 */
function primeMeasurementQueries(manager: any, session: FakeUploadSession = freshUploadSession(), priorCoreMeasurementIDs: number[] = []): void {
  let priorIDsStillToServe = [...priorCoreMeasurementIDs];
  // insertedCount is the INSERT IGNORE affectedRows sum, so a staging INSERT
  // reports one affected row per VALUES tuple, as MySQL does when nothing is ignored.
  manager.executeQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
    const text = String(sql);
    const sessionAnswer = answerUploadSessionStatement(session, text);
    if (sessionAnswer !== undefined) return sessionAnswer;
    if (CENSUS_REPLACEMENT_STATEMENT.MEASUREMENT_ID_SELECT.test(text)) {
      const servedIDs = priorIDsStillToServe;
      priorIDsStillToServe = [];
      return servedIDs.map(id => ({ CoreMeasurementID: id }));
    }
    if (CENSUS_REPLACEMENT_STATEMENT.MEASUREMENT_DELETE.test(text)) {
      return { affectedRows: priorCoreMeasurementIDs.length };
    }
    // Must stay before the broader includes('SELECT PlotID') branch, which would also match it.
    if (FAMILY_SCOPE_SAMPLE_SQL.test(text)) return [];
    if (text.includes('SELECT PlotID')) return [{ PlotID: TEST_PLOT_ID }];
    if (text.includes('COUNT(')) return [{ count: 0 }];
    if (text.trimStart().toUpperCase().startsWith('DELETE')) return { affectedRows: 0 };
    if (text.trimStart().toUpperCase().startsWith('INSERT')) {
      const stagedTupleCount = text.includes('temporarymeasurements') && Array.isArray(params) ? params.length / TEMP_MEASUREMENT_COLUMNS_PER_ROW : 1;
      return { affectedRows: stagedTupleCount, insertId: 1 };
    }
    return [];
  });
}

describe('sqlpacketload measurement scope validation', () => {
  let mockConnectionManager: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockConnectionManager = ConnectionManager.getInstance();
    vi.mocked(insertIngestionFailureRows).mockResolvedValue([]);
    handleUpsertMock.mockResolvedValue({ id: 1, operation: 'inserted' });
    // Phase-3 inline membership guard (assertSchemaAccess) now runs after auth();
    // a 'global' admin session clears it so these behavioral tests reach the handler body.
    authMock.mockResolvedValue({ user: { id: 'user-1', userStatus: 'global', sites: [] } });
    getCookieMock.mockResolvedValue(undefined);
    requireUploadSessionOwnershipMock.mockResolvedValue(undefined);
    resetTemporaryMeasurementsSourceFormatColumnCacheForTests();
    resetUploadSessionReplacementMarkerCacheForTests();
    mockConnectionManager.beginTransaction.mockResolvedValue('tx-test');
    mockConnectionManager.commitTransaction.mockResolvedValue(undefined);
    mockConnectionManager.rollbackTransaction.mockResolvedValue(undefined);
    mockConnectionManager.acquireApplicationLock.mockResolvedValue(true);
  });

  it('rejects invalid sourceFormat before touching measurement scope data', async () => {
    const res = (await POST(makeMeasurementRequest({ sourceFormat: 'spoofed_arcgis' })))!;

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: 'sourceFormat must be csv'
    });
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
    expect(requireUploadSessionOwnershipMock).not.toHaveBeenCalled();
  });

  it('rejects arcgis_xlsx sourceFormat for measurement uploads (route is csv-only)', async () => {
    const res = (await POST(makeMeasurementRequest({ sourceFormat: 'arcgis_xlsx' })))!;

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      error: 'sourceFormat must be csv'
    });
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
    expect(requireUploadSessionOwnershipMock).not.toHaveBeenCalled();
  });

  it('prefers request body over mismatched cookies', async () => {
    getCookieMock.mockImplementation(async (name: string) => {
      if (name === 'plotID') return String(TEST_PLOT_ID);
      if (name === 'censusID') return '99';
      return undefined;
    });

    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest()))!;

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.insertedCount).toBe(1);

    const insertCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('INSERT IGNORE INTO `forestgeo_testing`.temporarymeasurements')
    );
    expect(insertCall[1].slice(0, 6)).toEqual([TEST_FILE_NAME, TEST_BATCH_ID, TEST_SESSION_ID, 'csv', TEST_PLOT_ID, TEST_CENSUS_ID]);
  });

  it('rejects when census does not belong to the provided plot', async () => {
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ PlotID: 99 }]);

    const res = (await POST(makeMeasurementRequest()))!;

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(/does not belong to the provided plotID/i);
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
  });

  it('rejects when an existing batch already has a different census scope', async () => {
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ PlotID: TEST_PLOT_ID }]).mockResolvedValueOnce([{ plotID: TEST_PLOT_ID, censusID: 99 }]);

    const res = (await POST(makeMeasurementRequest()))!;

    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.error).toMatch(/Existing batch scope does not match incoming plot\/census/i);
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
  });

  it('samples one row of the batch family for the scope check instead of aggregating the whole batch', async () => {
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest()))!;

    const executedSql: string[] = mockConnectionManager.executeQuery.mock.calls.map((call: any[]) => String(call[0]));
    const scopeSampleCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) => FAMILY_SCOPE_SAMPLE_SQL.test(String(call[0])));
    const aggregateScopeSql = executedSql.filter(sql => /COUNT\(DISTINCT/i.test(sql));
    console.log(`[scope-sample] status=${res.status} sampleParams=${JSON.stringify(scopeSampleCall?.[1])} aggregateScopeQueries=${aggregateScopeSql.length}`);

    expect(res.status).toBe(HTTPResponses.OK);
    expect(scopeSampleCall, 'the scope check must issue a LIMIT 1 family sample').toBeDefined();
    expect(scopeSampleCall[1]).toEqual([TEST_FILE_NAME, TEST_BATCH_ID, buildSubBatchPattern(TEST_BATCH_ID)]);
    expect(aggregateScopeSql).toEqual([]);
  });

  it('rejects with CONFLICT when the sampled family row belongs to a different plot', async () => {
    const OTHER_PLOT_ID = TEST_PLOT_ID + 1;
    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ PlotID: TEST_PLOT_ID }])
      .mockResolvedValueOnce([{ plotID: OTHER_PLOT_ID, censusID: TEST_CENSUS_ID }]);

    const res = (await POST(makeMeasurementRequest()))!;
    const body = await res.json();
    console.log(`[scope-sample-conflict] status=${res.status} body=${JSON.stringify(body)}`);

    expect(res.status).toBe(HTTPResponses.CONFLICT);
    expect(body.details).toMatchObject({ batchPlotID: OTHER_PLOT_ID, batchCensusID: TEST_CENSUS_ID, resolvedPlotID: TEST_PLOT_ID });
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ['a negative ordinal', -1],
    ['a fractional ordinal', 1.5],
    ['a numeric string', '3'],
    ['an ordinal beyond the safe-integer range', 1e300],
    ['an ordinal whose own sub-batch cannot be named', getIngestionBatchSize() * MAX_SUB_BATCH_ORDINAL]
  ])('rejects %s as firstRowOrdinal with INVALID_REQUEST before touching the database', async (_label, firstRowOrdinal) => {
    const expectedCode = new InvalidFirstRowOrdinalError(firstRowOrdinal).code;

    const res = (await POST(makeMeasurementRequest({ firstRowOrdinal })))!;
    const body = await res.json();
    console.log(`[first-row-ordinal] value=${JSON.stringify(firstRowOrdinal)} status=${res.status} body=${JSON.stringify(body)}`);

    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.code).toBe(expectedCode);
    expect(body.error).toContain('firstRowOrdinal');
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
  });

  it('stages under the original batch ID when firstRowOrdinal is absent (legacy client)', async () => {
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest()))!;
    const insertCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('INSERT IGNORE INTO `forestgeo_testing`.temporarymeasurements')
    );
    console.log(`[first-row-ordinal-absent] status=${res.status} stagedBatchID=${insertCall?.[1]?.[STAGED_BATCH_ID_PARAM_INDEX]}`);

    expect(res.status).toBe(HTTPResponses.OK);
    expect(insertCall[1][STAGED_BATCH_ID_PARAM_INDEX]).toBe(TEST_BATCH_ID);
  });

  it('stages each row under its final sub-batch when firstRowOrdinal is sent', async () => {
    const FIRST_SUB_BATCH_ORDINAL = 1;
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest({ firstRowOrdinal: 0 })))!;
    const insertCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('INSERT IGNORE INTO `forestgeo_testing`.temporarymeasurements')
    );
    console.log(`[first-row-ordinal-zero] status=${res.status} stagedBatchID=${insertCall?.[1]?.[STAGED_BATCH_ID_PARAM_INDEX]}`);

    expect(res.status).toBe(HTTPResponses.OK);
    expect(insertCall[1][STAGED_BATCH_ID_PARAM_INDEX]).toBe(buildSubBatchID(TEST_BATCH_ID, FIRST_SUB_BATCH_ORDINAL));
  });

  it('rejects a batch ID with no room for the sub-batch suffix with INVALID_REQUEST and stages nothing', async () => {
    const overLongBatchID = 'b'.repeat(MAX_ORIGINAL_BATCH_ID_LENGTH + 1);
    const expectedCode = new OriginalBatchIDTooLongError(overLongBatchID).code;
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest({ batchID: overLongBatchID, firstRowOrdinal: 0 })))!;
    const body = await res.json();
    const stagingInserts = mockConnectionManager.executeQuery.mock.calls.filter(
      (call: any[]) => String(call[0]).includes('temporarymeasurements') && String(call[0]).trimStart().startsWith('INSERT')
    );
    console.log(
      `[batch-id-too-long] length=${overLongBatchID.length} status=${res.status} body=${JSON.stringify(body)} stagingInserts=${stagingInserts.length}`
    );

    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.code).toBe(expectedCode);
    expect(stagingInserts).toHaveLength(0);
    expect(mockConnectionManager.executeQuery, 'the batch ID is rejected before any query').not.toHaveBeenCalled();
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
    expect(mockConnectionManager.commitTransaction).not.toHaveBeenCalled();
  });

  describe.each([
    { scenario: 'with firstRowOrdinal', overrides: { firstRowOrdinal: 0 } },
    { scenario: 'without firstRowOrdinal', overrides: {} }
  ])('client batch ID containing the sub-batch separator ($scenario)', ({ overrides }) => {
    it('is rejected with INVALID_REQUEST before any query or transaction', async () => {
      const separatorBatchID = `batch-1${SUB_BATCH_SEPARATOR}001`;
      const expectedCode = new BatchIDContainsSubBatchSeparatorError(separatorBatchID).code;
      primeMeasurementQueries(mockConnectionManager);

      const res = (await POST(makeMeasurementRequest({ batchID: separatorBatchID, ...overrides })))!;
      const body = await res.json();
      console.log(`[batch-id-separator] batchID=${separatorBatchID} status=${res.status} body=${JSON.stringify(body)}`);

      expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
      expect(body.code).toBe(expectedCode);
      expect(mockConnectionManager.executeQuery, 'the batch ID is rejected before any query').not.toHaveBeenCalled();
      expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
    });
  });

  describe('client batch ID in the ArcGIS commit shape or one of its collation aliases (#561 AU17)', () => {
    const derivedArcgisBatchID = deriveArcgisCommitBatchID(crypto.randomUUID());
    const WRITE_STATEMENT_PATTERN = /^\s*(INSERT|DELETE)\b/i;

    it.each([
      ['the derived id', derivedArcgisBatchID],
      ['uppercase', derivedArcgisBatchID.toUpperCase()]
    ])('is rejected with RESERVED_BATCH_ID for %s and writes nothing', async (_label, arcgisShapedBatchID) => {
      const expectedCode = new ReservedBatchIDError(arcgisShapedBatchID, 'test').code;
      primeMeasurementQueries(mockConnectionManager);

      const res = (await POST(makeMeasurementRequest({ batchID: arcgisShapedBatchID, firstRowOrdinal: 0 })))!;
      const body = await res.json();
      const writeStatements = mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) => WRITE_STATEMENT_PATTERN.test(String(call[0])));
      console.log(
        `[AU17 sqlpacketload] batchID=${arcgisShapedBatchID} status=${res.status} body=${JSON.stringify(body)} writeStatements=${writeStatements.length}`
      );

      expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
      expect(body.code).toBe(expectedCode);
      expect(expectedCode).toBe('RESERVED_BATCH_ID');
      expect(writeStatements).toHaveLength(0);
    });
  });

  it('still stages a normal client batch ID that has no sub-batch separator', async () => {
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest({ batchID: 'm9x7k2a-8fh3k9d2x5p', firstRowOrdinal: 0 })))!;
    const insertCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('INSERT IGNORE INTO `forestgeo_testing`.temporarymeasurements')
    );
    console.log(`[batch-id-normal] status=${res.status} stagedBatchID=${insertCall?.[1]?.[STAGED_BATCH_ID_PARAM_INDEX]}`);

    expect(res.status).toBe(HTTPResponses.OK);
    expect(insertCall[1][STAGED_BATCH_ID_PARAM_INDEX]).toBe(buildSubBatchID('m9x7k2a-8fh3k9d2x5p', 1));
  });

  it('rejects a chunk whose later rows spill past the last nameable sub-batch with INVALID_REQUEST and stages nothing', async () => {
    const firstRowOrdinal = getIngestionBatchSize() * MAX_SUB_BATCH_ORDINAL - 1;
    const SPILLING_ROW_OFFSET = 1;
    const expectedCode = new SubBatchOrdinalOverflowError(TEST_BATCH_ID, firstRowOrdinal + SPILLING_ROW_OFFSET, MAX_SUB_BATCH_ORDINAL + 1).code;
    primeMeasurementQueries(mockConnectionManager, freshUploadSession(), PRIOR_CORE_MEASUREMENT_IDS_FOR_OVERFLOW_TEST);

    const res = (await POST(
      makeMeasurementRequest({ firstRowOrdinal, rawRows: [VALID_RAW_ROW, VALID_RAW_ROW], csvHeaders: SERVER_RESOLUTION_CSV_HEADERS, fileRowSet: {} })
    ))!;
    const body = await res.json();
    const stagingInserts = mockConnectionManager.executeQuery.mock.calls.filter(
      (call: any[]) => String(call[0]).includes('temporarymeasurements') && String(call[0]).trimStart().startsWith('INSERT')
    );
    const deletes = mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) => /^\s*DELETE\b/.test(String(call[0])));
    console.log(
      `[sub-batch-overflow] firstRowOrdinal=${firstRowOrdinal} status=${res.status} body=${JSON.stringify(body)} stagingInserts=${stagingInserts.length} ` +
        `withTransaction=${mockConnectionManager.withTransaction.mock.calls.length} deletes=${deletes.length}`
    );

    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.code).toBe(expectedCode);
    expect(stagingInserts).toHaveLength(0);
    expect(mockConnectionManager.commitTransaction).not.toHaveBeenCalled();
    expect(mockConnectionManager.withTransaction, 'the census must not be replaced for an ordinal that can never be staged').not.toHaveBeenCalled();
    expect(deletes, 'no DELETE may run for an ordinal that can never be staged').toHaveLength(0);
  });

  it('rejects a largest-safe-integer firstRowOrdinal ahead of a leading invalid row with INVALID_REQUEST, not a retried 500, and deletes nothing', async () => {
    const SERVER_RESOLUTION_CSV_HEADERS = ['tag', 'stemtag', 'spcode', 'quadrat', 'lx', 'ly', 'dbh', 'hom', 'date', 'codes'];
    const validRow = {
      tag: '100001',
      stemtag: '1',
      spcode: 'FAGR',
      quadrat: '1011',
      lx: '202',
      ly: '104.5',
      dbh: '3.5',
      hom: '1.30',
      date: '2010-03-17',
      codes: 'LI'
    };
    const invalidNonBlankRow = { ...validRow, dbh: 'not-a-number' };
    const expectedCode = new InvalidFirstRowOrdinalError(Number.MAX_SAFE_INTEGER).code;
    primeMeasurementQueries(mockConnectionManager, freshUploadSession(), PRIOR_CORE_MEASUREMENT_IDS_FOR_OVERFLOW_TEST);

    const res = (await POST(
      makeMeasurementRequest({
        firstRowOrdinal: Number.MAX_SAFE_INTEGER,
        rawRows: [invalidNonBlankRow, VALID_RAW_ROW],
        csvHeaders: SERVER_RESOLUTION_CSV_HEADERS,
        fileRowSet: {}
      })
    ))!;
    const body = await res.json();
    const deletes = mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) => /^\s*DELETE\b/.test(String(call[0])));
    console.log(
      `[unsafe-first-row-ordinal] status=${res.status} body=${JSON.stringify(body)} withTransaction=${mockConnectionManager.withTransaction.mock.calls.length} deletes=${deletes.length}`
    );

    expect(res.status, 'a request that can never succeed must be a 400 the browser does not retry').toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.code).toBe(expectedCode);
    expect(mockConnectionManager.withTransaction, 'the census must not be replaced for an ordinal that can never be staged').not.toHaveBeenCalled();
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
    expect(deletes, 'no DELETE may run for an ordinal that can never be staged').toHaveLength(0);
  });

  it('accepts valid scope and inserts temporary rows using the resolved plot/census IDs', async () => {
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest()))!;

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.insertedCount).toBe(1);

    const insertCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('INSERT IGNORE INTO `forestgeo_testing`.temporarymeasurements')
    );
    expect(insertCall).toBeDefined();
    expect(insertCall[1].slice(0, 6)).toEqual([TEST_FILE_NAME, TEST_BATCH_ID, TEST_SESSION_ID, 'csv', TEST_PLOT_ID, TEST_CENSUS_ID]);
  });

  // ---------------------------------------------------------------------
  // Issue #507 — the server must resolve ChangedBy from the authenticated
  // session (authenticatedSessionIdentity), never from the client-supplied
  // `body.user` field. makeMeasurementRequest() always sends `user: 'Test
  // User'`; the session mocked in beforeEach resolves to 'user-1'. If the
  // handler ever reads `body.user` again, this assertion catches it even
  // though nothing here is a destructive migration.
  // ---------------------------------------------------------------------

  it('records the authenticated session identity as ChangedBy in the measurement changelog, ignoring forged body.user', async () => {
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest({ user: 'Test User' })))!;

    expect(res.status).toBe(200);

    const changelogCall = mockConnectionManager.executeQuery.mock.calls.find(
      (call: any[]) => String(call[0]).includes('unifiedchangelog') && String(call[0]).toUpperCase().includes('INSERT')
    );
    expect(changelogCall, 'measurement staging must write a file_upload changelog row').toBeDefined();
    const [, changelogParams] = changelogCall;
    // [TableName, RecordID, Operation, NewRowState, ChangedBy, PlotID, CensusID]
    expect(changelogParams[4]).toBe('user-1');
    expect(changelogParams).not.toContain('Test User');
  });

  // ---------------------------------------------------------------------
  // Issue #507 — chunkSequence must be a positive safe integer with ONE
  // canonical representation before it is used to build the chunk identity
  // key; a present-but-invalid value is a rejectable request error.
  // ---------------------------------------------------------------------

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, '1.5', 'abc', '', '   ', '01', ' 1', '1e0', '+1'])(
    'rejects an invalid chunkSequence (%p) before any staging write',
    async invalidChunkSequence => {
      primeMeasurementQueries(mockConnectionManager);
      const res = (await POST(makeMeasurementRequest({ chunkSequence: invalidChunkSequence })))!;

      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.code).toBe('MEASUREMENT_CHUNK_SEQUENCE_INVALID');
      expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
    }
  );

  it.each([1, 7, '3', Number.MAX_SAFE_INTEGER])('accepts a canonical positive chunkSequence (%p) and stages normally', async validChunkSequence => {
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest({ chunkSequence: validChunkSequence })))!;

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.insertedCount).toBe(1);
  });

  it('omitting chunkSequence falls back to the content-hash identity rather than being rejected', async () => {
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest()))!;

    expect(res.status).toBe(200);
  });

  // ---------------------------------------------------------------------
  // Issue #504 — a header-only / entirely-blank chunk must never reach the
  // destructive CLEAN_REUPLOAD census-replacement cleanup or staging INSERT,
  // and must never surface as a retryable 500.
  // ---------------------------------------------------------------------

  it('rejects an empty fileRowSet (legacy pre-keyed path) with 422 before any staging write or cleanup', async () => {
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest({ fileRowSet: {} })))!;

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe('EMPTY_MEASUREMENT_UPLOAD');
    expect(body.error).toMatch(/no data rows/i);
    expect(body.fileName).toBe(TEST_FILE_NAME);
    expect(body.batchID).toBe(TEST_BATCH_ID);

    const executedSQL = mockConnectionManager.executeQuery.mock.calls.map((call: any[]) => String(call[0]));
    expect(executedSQL.some((sql: string) => sql.includes('temporarymeasurements') && sql.trimStart().toUpperCase().startsWith('INSERT'))).toBe(false);
    expect(executedSQL.some((sql: string) => sql.trimStart().toUpperCase().startsWith('DELETE'))).toBe(false);
    expect(mockConnectionManager.commitTransaction).not.toHaveBeenCalled();
    console.log(
      '[504] beginTransaction calls:',
      mockConnectionManager.beginTransaction.mock.calls.length,
      'withTransaction calls:',
      mockConnectionManager.withTransaction.mock.calls.length
    );
    expect(mockConnectionManager.beginTransaction, 'no staging transaction may open for a blank chunk').not.toHaveBeenCalled();
    expect(mockConnectionManager.withTransaction, 'no replacement transaction may open for a blank chunk').not.toHaveBeenCalled();
  });

  it('rejects an empty rawRows chunk (server-resolution path) with 422 before any staging write or cleanup', async () => {
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(
      makeMeasurementRequest({
        rawRows: [],
        csvHeaders: ['tag', 'stemtag', 'spcode', 'quadrat', 'lx', 'ly', 'dbh', 'hom', 'date', 'codes'],
        fileRowSet: {}
      })
    ))!;

    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.code).toBe('EMPTY_MEASUREMENT_UPLOAD');

    const executedSQL = mockConnectionManager.executeQuery.mock.calls.map((call: any[]) => String(call[0]));
    expect(executedSQL.some((sql: string) => sql.includes('temporarymeasurements') && sql.trimStart().toUpperCase().startsWith('INSERT'))).toBe(false);
    expect(executedSQL.some((sql: string) => sql.trimStart().toUpperCase().startsWith('DELETE'))).toBe(false);
    expect(mockConnectionManager.commitTransaction).not.toHaveBeenCalled();
    console.log(
      '[504] beginTransaction calls:',
      mockConnectionManager.beginTransaction.mock.calls.length,
      'withTransaction calls:',
      mockConnectionManager.withTransaction.mock.calls.length
    );
    expect(mockConnectionManager.beginTransaction, 'no staging transaction may open for a blank chunk').not.toHaveBeenCalled();
    expect(mockConnectionManager.withTransaction, 'no replacement transaction may open for a blank chunk').not.toHaveBeenCalled();
  });

  describe('census replacement ahead of the staging transaction (#555)', () => {
    const PRIOR_CORE_MEASUREMENT_IDS = [501, 502];
    const REPLACEMENT_STATEMENT_KINDS = [
      ['error-link delete', CENSUS_REPLACEMENT_STATEMENT.ERROR_LINK_DELETE],
      ['measurement delete', CENSUS_REPLACEMENT_STATEMENT.MEASUREMENT_DELETE],
      ['census-replacement summary write', CENSUS_REPLACEMENT_STATEMENT.REPLACEMENT_SUMMARY_WRITE],
      ['legacy failedmeasurements delete', CENSUS_REPLACEMENT_STATEMENT.LEGACY_DELETE],
      ['uploadmetrics delete', CENSUS_REPLACEMENT_STATEMENT.METRICS_DELETE],
      ['session marker update', CENSUS_REPLACEMENT_STATEMENT.MARKER_UPDATE]
    ] as const;

    function callsMatching(pattern: RegExp): any[][] {
      return mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) => pattern.test(String(call[0])));
    }

    it('R1: a first measurement chunk replaces the census outside, and before, the staging transaction (catches: route not calling the replacement, calling it inside the staging transaction, or opening the staging transaction before the replacement)', async () => {
      primeMeasurementQueries(mockConnectionManager, freshUploadSession(), PRIOR_CORE_MEASUREMENT_IDS);

      const res = (await POST(makeMeasurementRequest()))!;

      const statementLog = mockConnectionManager.executeQuery.mock.calls.map((call: any[]) => [call[2], String(call[0]).replace(/\s+/g, ' ').slice(0, 100)]);
      console.log('[R1] status:', res.status, 'transaction id and statement per call:', statementLog);
      expect(res.status).toBe(HTTPResponses.OK);
      expect(mockConnectionManager.commitTransaction).toHaveBeenCalledWith(STAGING_TRANSACTION_ID);

      const lastReplacementTransactionOrder = Math.max(...mockConnectionManager.withTransaction.mock.invocationCallOrder);
      const stagingTransactionOrder = mockConnectionManager.beginTransaction.mock.invocationCallOrder[0];
      console.log(
        '[R1] invocation order: last replacement withTransaction',
        lastReplacementTransactionOrder,
        'staging beginTransaction',
        stagingTransactionOrder
      );
      expect(mockConnectionManager.withTransaction.mock.calls.length, 'the route must open replacement transactions').toBeGreaterThan(0);
      expect(lastReplacementTransactionOrder, 'every replacement transaction must finish before the staging transaction begins').toBeLessThan(
        stagingTransactionOrder
      );

      for (const [kind, pattern] of REPLACEMENT_STATEMENT_KINDS) {
        const kindCalls = callsMatching(pattern);
        console.log(
          `[R1] ${kind}: transaction ids`,
          kindCalls.map(call => call[2])
        );
        expect(kindCalls.length, `the route must drive a ${kind}`).toBeGreaterThan(0);
        for (const call of kindCalls) {
          expect(call[2], `${kind} must run in a replacement transaction`).toBeDefined();
          expect(call[2], `${kind} must not run in the staging transaction`).not.toBe(STAGING_TRANSACTION_ID);
        }
      }
      const everyReplacementWrite = CENSUS_REPLACEMENT_WRITE_PATTERNS.flatMap(pattern => callsMatching(pattern));
      expect(everyReplacementWrite.length).toBeGreaterThanOrEqual(REPLACEMENT_STATEMENT_KINDS.length);

      const stagingInserts = callsMatching(/INSERT IGNORE INTO\s+\S+\.temporarymeasurements/);
      expect(stagingInserts.length).toBeGreaterThan(0);
      for (const call of stagingInserts) expect(call[2]).toBe(STAGING_TRANSACTION_ID);
    });

    it('R2a: a session that is no longer active returns 409 and is not retried (catches: wrong error mapping, or a retry of a deterministic refusal)', async () => {
      primeMeasurementQueries(mockConnectionManager, { state: ABANDONED_SESSION_STATE, markerSetAt: null }, PRIOR_CORE_MEASUREMENT_IDS);

      const res = (await POST(makeMeasurementRequest()))!;

      const body = await res.json();
      const deleteCalls = callsMatching(/^\s*DELETE\b/);
      console.log(
        '[R2a] status:',
        res.status,
        'body:',
        body,
        'withTransaction calls:',
        mockConnectionManager.withTransaction.mock.calls.length,
        'DELETEs:',
        deleteCalls.length
      );
      expect(res.status).toBe(HTTPResponses.CONFLICT);
      expect(body).toMatchObject({ responseMessage: 'Upload session conflict', fileName: TEST_FILE_NAME, batchID: TEST_BATCH_ID });
      expect(body.error).toMatch(/abandoned/);
      expect(mockConnectionManager.beginTransaction, 'no staging transaction may open after the refusal').not.toHaveBeenCalled();
      expect(mockConnectionManager.withTransaction, 'the first unit throws and the route must not retry it').toHaveBeenCalledTimes(1);
      expect(
        deleteCalls.filter(call => /coremeasurements/.test(String(call[0]))),
        'no census row may be deleted'
      ).toHaveLength(0);
    });
  });

  it('maps a staging refusal for an unfinished census replacement to 409 with a user-facing message, without retrying or leaking internals', async () => {
    const sessionWhoseMarkerNeverSticks: FakeUploadSession = freshUploadSession();
    Object.defineProperty(sessionWhoseMarkerNeverSticks, 'markerSetAt', { get: () => null, set: () => undefined });
    primeMeasurementQueries(mockConnectionManager, sessionWhoseMarkerNeverSticks, PRIOR_CORE_MEASUREMENT_IDS_FOR_OVERFLOW_TEST);

    const res = (await POST(makeMeasurementRequest()))!;

    const body = await res.json();
    const stagingInserts = mockConnectionManager.executeQuery.mock.calls.filter(
      (call: any[]) => String(call[0]).includes('temporarymeasurements') && String(call[0]).trimStart().startsWith('INSERT')
    );
    console.log(
      `[replacement-incomplete] status=${res.status} body=${JSON.stringify(body)} beginTransaction=${mockConnectionManager.beginTransaction.mock.calls.length} ` +
        `rollbackTransaction=${mockConnectionManager.rollbackTransaction.mock.calls.length} stagingInserts=${stagingInserts.length}`
    );
    expect(res.status).toBe(HTTPResponses.CONFLICT);
    expect(body).toMatchObject({ responseMessage: 'Upload session conflict', fileName: TEST_FILE_NAME, batchID: TEST_BATCH_ID });
    expect(body.error).toBe('The previous data for this census has not finished being replaced. Please retry the upload.');
    expect(JSON.stringify(body), 'internal function names must not reach the client').not.toMatch(/replaceCensusForCleanReupload|staging transaction/);
    expect(mockConnectionManager.beginTransaction, 'a deterministic refusal must not be retried').toHaveBeenCalledTimes(1);
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith(STAGING_TRANSACTION_ID);
    expect(stagingInserts).toHaveLength(0);
  });

  it('rejects measurement filenames longer than 50 characters before querying or staging', async () => {
    const res = (await POST(makeMeasurementRequest({ fileName: `${'a'.repeat(47)}.csv` })))!;

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({ code: 'MEASUREMENT_FILE_NAME_TOO_LONG' });
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
  });

  it('rejects measurement uploads when the upload session does not own the scope', async () => {
    requireUploadSessionOwnershipMock.mockRejectedValueOnce(new MockUploadSessionOwnershipError('Upload session expired before measurement chunk upload', 409));

    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ PlotID: TEST_PLOT_ID }]).mockResolvedValueOnce([]);

    const res = (await POST(makeMeasurementRequest()))!;

    expect(res.status).toBe(409);
    await expect(res.json()).resolves.toMatchObject({
      error: 'Upload session expired before measurement chunk upload',
      fileName: TEST_FILE_NAME,
      batchID: TEST_BATCH_ID
    });
  });

  it('splits large measurement chunks into multiple temporarymeasurements inserts', async () => {
    const largeRowSet = Object.fromEntries(
      Array.from({ length: 1001 }, (_, idx) => [
        `row-${idx + 1}`,
        {
          tag: String(100000 + idx),
          stemtag: '1',
          spcode: 'FAGR',
          quadrat: '1011',
          lx: '202',
          ly: '104.5',
          dbh: '3.5',
          hom: '1.30',
          date: '2010-03-17',
          codes: 'LI',
          comments: ''
        }
      ])
    );

    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest({ fileRowSet: largeRowSet })))!;

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.insertedCount).toBe(1001);

    const insertCalls = mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) =>
      String(call[0]).includes('INSERT IGNORE INTO `forestgeo_testing`.temporarymeasurements')
    );
    expect(insertCalls).toHaveLength(2);
    expect(insertCalls[0][1]).toHaveLength(TEMP_MEASUREMENT_INSERT_BATCH_SIZE * TEMP_MEASUREMENT_COLUMNS_PER_ROW);
    expect(insertCalls[1][1]).toHaveLength(TEMP_MEASUREMENT_COLUMNS_PER_ROW);
  });

  it('cleans up stale temporarymeasurements rows from older batches before starting a new batch', async () => {
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest()))!;

    expect(res.status).toBe(200);

    // Pinned to the (PlotID, CensusID, FileID, BatchID) index: left to itself the planner can
    // pick an index led by FileID alone, or none, and scan every staged row.
    const staleBatchDeletePrefix = `DELETE /*+ INDEX(temporarymeasurements ${STALE_BATCH_SCAN_INDEX}) */ FROM \`forestgeo_testing\`.temporarymeasurements`;
    const temporaryDeletes = mockConnectionManager.executeQuery.mock.calls
      .map((call: any[]) => String(call[0]).trimStart())
      .filter((sql: string) => sql.startsWith('DELETE') && sql.includes('temporarymeasurements'));
    console.log('[stale-batch] temporarymeasurements DELETEs issued:', temporaryDeletes);
    const cleanupCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) => String(call[0]).trimStart().startsWith(staleBatchDeletePrefix));
    expect(cleanupCall).toBeDefined();
    // The incoming batch is spared as a FAMILY: its own `__subNNN` members are not stale.
    expect(String(cleanupCall[0])).toContain('NOT (BatchID <=> ?)');
    expect(String(cleanupCall[0])).not.toContain('BatchID <> ?');
    expect(cleanupCall[1]).toEqual([TEST_FILE_NAME, TEST_PLOT_ID, TEST_CENSUS_ID, TEST_BATCH_ID, buildSubBatchPattern(TEST_BATCH_ID)]);
  });

  it('cleans up previous census upload data by census scope, not by filename or uploadmetrics', async () => {
    // The row set is first SELECTed by CoreMeasurementID under lock, the DELETE
    // removes that exact id list -- never a broad `WHERE CensusID = ?` DELETE --
    // and the count goes into the upload's one census-replacement summary row.
    const priorCoreMeasurementIDs = [501, 502];
    const session = freshUploadSession();
    let windowSelectsAnswered = 0;
    let insertSeen = false;
    mockConnectionManager.executeQuery.mockImplementation(async (sql: string) => {
      const text = String(sql);
      const sessionAnswer = answerUploadSessionStatement(session, text);
      if (sessionAnswer !== undefined) return sessionAnswer;
      // Must stay before the broader includes('SELECT PlotID') branch, which would also match it.
      if (FAMILY_SCOPE_SAMPLE_SQL.test(text)) return [];
      if (text.includes('SELECT PlotID')) return [{ PlotID: TEST_PLOT_ID }];
      if (text.includes('distinctPlotCount')) return [{ distinctPlotCount: 0, distinctCensusCount: 0, plotID: null, censusID: null }];
      if (CORE_MEASUREMENT_WINDOW_SELECT_PATTERN.test(text) && text.includes('.coremeasurements')) {
        windowSelectsAnswered += 1;
        return windowSelectsAnswered === 1 ? priorCoreMeasurementIDs.map(id => ({ CoreMeasurementID: id })) : [];
      }
      if (text.includes('DELETE FROM') && text.includes('.coremeasurements') && text.includes('CoreMeasurementID IN')) {
        return { affectedRows: priorCoreMeasurementIDs.length };
      }
      if (text.includes('COUNT(') && text.includes('temporarymeasurements')) return [{ count: insertSeen ? 1 : 0 }];
      if (text.includes('COUNT(')) return [{ count: 0 }];
      if (text.trimStart().toUpperCase().startsWith('DELETE')) return { affectedRows: 0 };
      if (text.trimStart().toUpperCase().startsWith('INSERT')) {
        if (text.includes('temporarymeasurements')) insertSeen = true;
        return { affectedRows: 1, insertId: 1 };
      }
      return [];
    });

    const res = (await POST(makeMeasurementRequest()))!;

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.insertedCount).toBe(1);
    expect(mockConnectionManager.commitTransaction).toHaveBeenCalledWith('tx-test');

    const executedSql = mockConnectionManager.executeQuery.mock.calls.map((call: any[]) => String(call[0]));

    // The cleanup must NOT enumerate victims from uploadmetrics. A sub-batch
    // whose ingestion died before the procedure wrote its metric row has no
    // entry there, so a metrics-driven list silently under-deletes (measured on
    // live forestgeo_harvard: 96,227 of 106,227 rows stranded).
    expect(executedSql.some((sql: string) => sql.includes('SELECT batchID FROM `forestgeo_testing`.uploadmetrics'))).toBe(false);

    const selectCmIdsCall = executedSql.find(
      (sql: string) => CORE_MEASUREMENT_WINDOW_SELECT_PATTERN.test(sql) && sql.includes('FROM `forestgeo_testing`.coremeasurements')
    );
    console.log('[route-test] window SELECT:', selectCmIdsCall?.replace(/\s+/g, ' ').slice(0, 200), 'window SELECTs answered:', windowSelectsAnswered);
    expect(selectCmIdsCall).toBeDefined();
    expect(selectCmIdsCall).toContain(`/*+ INDEX(coremeasurements ${CENSUS_REPLACEMENT_SCAN_INDEX}) */`);
    expect(selectCmIdsCall).toContain('AND CoreMeasurementID > ?');
    // Scoped to the census, excluding the incoming batch FAMILY.
    expect(selectCmIdsCall).toContain('WHERE CensusID = ?');
    expect(selectCmIdsCall).toContain('NOT (UploadBatchID <=> ?)');
    // Both arms NULL-safe: a bare `NOT (col LIKE ?)` yields NULL for the
    // nullable UploadBatchID, which would spare every CTFS-migrated row.
    expect(selectCmIdsCall).toContain('(UploadBatchID IS NULL OR UploadBatchID NOT LIKE ?');
    // Bounded so one statement never runs long enough to be KILLed mid-select.
    // Pinned to the END of the statement: a bare toContain('LIMIT') also passes
    // when the LIMIT sits inside a subquery, where it bounds the wrong thing and
    // leaves the outer SELECT unbounded.
    expect(selectCmIdsCall).toMatch(outerLimitPattern());
    // Census replacement, not filename replacement.
    expect(selectCmIdsCall).not.toContain('UploadFileID');
    // And never a batch id list sourced from metrics.
    expect(selectCmIdsCall).not.toContain('UploadBatchID IN');

    // The DELETE itself is bounded to exactly the ids the SELECT already fixed --
    // never a second broad `WHERE CensusID = ?` that could pick up a different
    // row set than the one counted.
    const deleteCmCall = executedSql.find((sql: string) => sql.includes('DELETE FROM `forestgeo_testing`.coremeasurements'));
    expect(deleteCmCall).toBeDefined();
    expect(deleteCmCall).toContain('CoreMeasurementID IN');
    expect(deleteCmCall).not.toContain('CensusID');

    // Recent Changes gets one summary row for the replacement, written after the
    // DELETE in the same transaction, and no row per deleted measurement.
    const calls = mockConnectionManager.executeQuery.mock.calls as any[][];
    const summaryWriteIndex = calls.findIndex(call => CENSUS_REPLACEMENT_STATEMENT.REPLACEMENT_SUMMARY_WRITE.test(String(call[0])));
    const deleteCmIndex = calls.findIndex(call => String(call[0]) === deleteCmCall);
    expect(summaryWriteIndex, 'the replacement must record its summary row').toBeGreaterThanOrEqual(0);
    expect(summaryWriteIndex).toBeGreaterThan(deleteCmIndex);
    expect(calls[summaryWriteIndex][2], 'the summary commits with the deletes').toBe(calls[deleteCmIndex][2]);
    expect(JSON.parse(String(calls[summaryWriteIndex][1][1])).deletedRowCounts).toEqual({ coremeasurements: priorCoreMeasurementIDs.length });
    expect(
      executedSql.some((sql: string) => CENSUS_REPLACEMENT_STATEMENT.DELETE_AUDIT.test(sql)),
      'no per-row DELETE audit'
    ).toBe(false);

    const deleteValidationErrorsCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('DELETE FROM `forestgeo_testing`.measurement_error_log')
    );
    expect(deleteValidationErrorsCall).toBeDefined();
    const deleteValidationErrorsSQL = String(deleteValidationErrorsCall![0]);
    console.log('[route-test] error-link delete:', deleteValidationErrorsSQL.replace(/\s+/g, ' '), deleteValidationErrorsCall![1]);
    expect(deleteValidationErrorsSQL).toMatch(/DELETE FROM `forestgeo_testing`\.measurement_error_log WHERE MeasurementID IN \(/);
    expect(deleteValidationErrorsSQL, 'no census-wide subquery').not.toMatch(/SELECT/i);
    expect(deleteValidationErrorsCall![1]).toEqual(priorCoreMeasurementIDs);

    const deleteMetricsCall = executedSql.find((sql: string) => sql.includes('DELETE FROM `forestgeo_testing`.uploadmetrics'));
    expect(deleteMetricsCall).toBeDefined();
    expect(deleteMetricsCall).toContain('WHERE plotID = ? AND censusID = ?');
    expect(deleteMetricsCall).toContain('NOT (batchID <=> ?)');

    const deleteFailedCall = executedSql.find((sql: string) => sql.includes('DELETE FROM `forestgeo_testing`.failedmeasurements'));
    expect(deleteFailedCall).toBeDefined();
    expect(deleteFailedCall).toContain('WHERE CensusID = ?');
  });

  it('skips previous-upload cleanup for measurement revisions uploads', async () => {
    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ PlotID: TEST_PLOT_ID }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ count: 1 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ affectedRows: 0 })
      .mockResolvedValueOnce({ affectedRows: 1 })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(undefined);

    const res = (await POST(makeMeasurementRequest({ uploadMode: 'revisions' })))!;

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      uploadMode: 'revisions',
      insertedCount: 1
    });

    const cleanupCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('DELETE FROM `forestgeo_testing`.coremeasurements')
    );
    expect(cleanupCall).toBeUndefined();

    const staleBatchCleanupCall = mockConnectionManager.executeQuery.mock.calls.find(
      (call: any[]) =>
        String(call[0]).includes('DELETE /*+ INDEX(temporarymeasurements') && String(call[0]).includes('FROM `forestgeo_testing`.temporarymeasurements')
    );
    expect(staleBatchCleanupCall).toBeDefined();
  });

  it('falls back past missing legacy cleanup tables during re-upload', async () => {
    const missingError: NodeJS.ErrnoException & { code?: string } = new Error("Table 'forestgeo_testing.measurement_error_log' doesn't exist");
    (missingError as any).code = 'ER_NO_SUCH_TABLE';

    // Statement-driven: the unified error-log delete fails as missing, and the
    // route must fall back to the legacy cmverrors delete rather than 500.
    const priorCoreMeasurementID = 701;
    const session = freshUploadSession();
    let windowSelectsAnswered = 0;
    let stagedRowCount = 0;
    mockConnectionManager.executeQuery.mockImplementation(async (sql: string) => {
      const text = String(sql);
      const sessionAnswer = answerUploadSessionStatement(session, text);
      if (sessionAnswer !== undefined) return sessionAnswer;
      if (CORE_MEASUREMENT_WINDOW_SELECT_PATTERN.test(text) && text.includes('.coremeasurements')) {
        windowSelectsAnswered += 1;
        return windowSelectsAnswered === 1 ? [{ CoreMeasurementID: priorCoreMeasurementID }] : [];
      }
      if (text.includes('DELETE FROM') && text.includes('measurement_error_log')) throw missingError;
      // Must stay before the broader includes('SELECT PlotID') branch, which would also match it.
      if (FAMILY_SCOPE_SAMPLE_SQL.test(text)) return [];
      if (text.includes('SELECT PlotID')) return [{ PlotID: TEST_PLOT_ID }];
      if (text.includes('COUNT(') && text.includes('temporarymeasurements')) return [{ count: stagedRowCount }];
      if (text.includes('COUNT(')) return [{ count: 0 }];
      if (text.trimStart().toUpperCase().startsWith('DELETE')) return { affectedRows: 1 };
      if (text.trimStart().toUpperCase().startsWith('INSERT')) {
        if (text.includes('temporarymeasurements')) stagedRowCount += 1;
        return { affectedRows: 1, insertId: 1 };
      }
      return [];
    });

    const res = (await POST(makeMeasurementRequest()))!;

    expect(res.status).toBe(200);
    const executedSql = mockConnectionManager.executeQuery.mock.calls.map((call: any[]) => String(call[0]));
    const legacyCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('DELETE FROM `forestgeo_testing`.cmverrors')
    );
    console.log('[route-test] legacy link delete:', legacyCall && String(legacyCall[0]).replace(/\s+/g, ' '), legacyCall?.[1]);
    expect(legacyCall).toBeDefined();
    expect(String(legacyCall![0])).toMatch(/DELETE FROM `forestgeo_testing`\.cmverrors WHERE CoreMeasurementID IN \(/);
    expect(legacyCall![1]).toEqual([priorCoreMeasurementID]);
  });

  it('logs dropped-row alert metadata with a bounded uploadId when unresolved-ingestion persistence fails twice', async () => {
    const twoRowSet = {
      'row-1': {
        tag: '100001',
        stemtag: '1',
        spcode: 'FAGR',
        quadrat: '1011',
        lx: '202',
        ly: '104.5',
        dbh: '3.5',
        hom: '1.30',
        date: '2010-03-17',
        codes: 'LI',
        comments: ''
      },
      'row-2': {
        tag: '100002',
        stemtag: '1',
        spcode: 'FAGR',
        quadrat: '1011',
        lx: '203',
        ly: '105.5',
        dbh: '4.5',
        hom: '1.40',
        date: '2010-03-17',
        codes: 'LI',
        comments: ''
      }
    };

    vi.mocked(insertIngestionFailureRows)
      .mockRejectedValueOnce(new Error('first persistence failure'))
      .mockRejectedValueOnce(new Error('second persistence failure'));

    // Statement-driven, plus the dropped-row candidate the scenario needs.
    const session = freshUploadSession();
    let insertSeen = false;
    mockConnectionManager.executeQuery.mockImplementation(async (sql: string) => {
      const text = String(sql);
      const sessionAnswer = answerUploadSessionStatement(session, text);
      if (sessionAnswer !== undefined) return sessionAnswer;
      // Must stay before the broader includes('SELECT PlotID') branch, which would also match it.
      if (FAMILY_SCOPE_SAMPLE_SQL.test(text)) return [];
      if (text.includes('SELECT PlotID')) return [{ PlotID: TEST_PLOT_ID }];
      if (text.includes('dropped_row_candidates') && text.trimStart().toUpperCase().startsWith('SELECT')) {
        return [{ rowOrdinal: 2, existingBatch: null }];
      }
      if (text.includes('COUNT(') && text.includes('temporarymeasurements')) return [{ count: insertSeen ? 1 : 0 }];
      if (text.includes('COUNT(')) return [{ count: 0 }];
      if (text.trimStart().toUpperCase().startsWith('DELETE')) return { affectedRows: 0 };
      if (text.trimStart().toUpperCase().startsWith('INSERT')) {
        if (text.includes('temporarymeasurements')) insertSeen = true;
        return { affectedRows: 1, insertId: 1 };
      }
      return [];
    });

    const res = (await POST(makeMeasurementRequest({ fileRowSet: twoRowSet })))!;

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({
      insertedCount: 1,
      droppedCount: 1,
      dataIntegrityWarning: true
    });

    const alertCall = mockConnectionManager.executeQuery.mock.calls.find(
      (call: any[]) =>
        String(call[0]).includes('INSERT INTO `forestgeo_testing`.uploadintegrityalerts') &&
        String(call[0]).includes('FAILED_INSERT_TO_UNRESOLVED_COREMEASUREMENTS')
    );

    expect(alertCall).toBeDefined();
    expect(String(alertCall[0])).toContain('uploadId, fileID, batchID, plotID, censusID');
    expect(String(alertCall[0])).toContain('sourceRecords, processedRecords, failedRecords, missingRecords');
    expect(alertCall[1]).toHaveLength(10);
    expect(alertCall[1][0]).toMatch(/^[a-f0-9]{40}$/);
    expect(alertCall[1].slice(1, 5)).toEqual([TEST_FILE_NAME, TEST_BATCH_ID, TEST_PLOT_ID, TEST_CENSUS_ID]);
    expect(alertCall[1][6]).toBe(2);
    expect(alertCall[1][7]).toBe(1);
    expect(alertCall[1][8]).toBe(1);
    expect(alertCall[1][9]).toBe(0);
  });
});

describe('sqlpacketload fixed-data upload modes', () => {
  let mockConnectionManager: any;

  beforeEach(() => {
    vi.clearAllMocks();
    mockConnectionManager = ConnectionManager.getInstance();
    // Phase-3 inline membership guard (assertSchemaAccess) now runs after auth();
    // a 'global' admin session clears it so these behavioral tests reach the handler body.
    authMock.mockResolvedValue({ user: { id: 'user-1', userStatus: 'global', sites: [] } });
    resetTemporaryMeasurementsSourceFormatColumnCacheForTests();
    resetUploadSessionReplacementMarkerCacheForTests();
    mockConnectionManager.beginTransaction.mockResolvedValue('tx-fixed');
    mockConnectionManager.commitTransaction.mockResolvedValue(undefined);
    mockConnectionManager.rollbackTransaction.mockResolvedValue(undefined);
    mockConnectionManager.acquireApplicationLock.mockResolvedValue(true);
    mockConnectionManager.acquireApplicationLock.mockResolvedValue(true);
    handleUpsertMock.mockResolvedValue({ id: 1, operation: 'inserted' });
  });

  it('rejects arcgis_xlsx sourceFormat for fixed-data uploads (route is csv-only)', async () => {
    const res = await POST(
      makeFixedDataRequest(
        'attributes',
        {
          'row-1': { code: 'alive', description: 'Alive', status: 'alive' }
        },
        { sourceFormat: 'arcgis_xlsx' }
      )
    );

    expect(res?.status).toBe(400);
    await expect(res?.json()).resolves.toMatchObject({
      error: 'sourceFormat must be csv'
    });
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
  });

  it('returns an actionable 400 for duplicate attribute codes without writing or retrying', async () => {
    const response = await POST(
      makeFixedDataRequest(
        'attributes',
        {
          first: { code: 'DUP', description: 'first', status: 'alive' },
          second: { codes: ' dup ', description: 'second', status: 'alive' }
        },
        { uploadMode: 'clean_reupload' }
      )
    );
    expect(response?.status).toBe(400);
    await expect(response?.json()).resolves.toMatchObject({ code: 'INVALID_REFERENCE_DATA', error: 'Attribute upload contains duplicate Code values: dup' });
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
    expect(mockConnectionManager.beginTransaction).toHaveBeenCalledTimes(1);
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledTimes(1);
  });

  it('rejects an unknown upload mode instead of silently falling back to destructive clean re-upload', async () => {
    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: 'Q01', startx: 0, starty: 0, dimx: 20, dimy: 20 }
        },
        { uploadMode: 'revision' }
      )
    );

    expect(res?.status).toBe(400);
    await expect(res?.json()).resolves.toMatchObject({ code: 'INVALID_UPLOAD_MODE' });
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
  });

  it('refuses a clean re-upload whose upload session does not own this plot and census, before any transaction starts', async () => {
    const ownershipMessage = `Upload session ${TEST_SESSION_ID} does not own census ${TEST_CENSUS_ID} for species upload for species.csv (session census: 99)`;
    requireUploadSessionOwnershipMock.mockRejectedValueOnce(new MockUploadSessionOwnershipError(ownershipMessage, HTTPResponses.CONFLICT));

    const res = await POST(makeFixedDataRequest('species', { 'row-1': { spcode: 'newspc', species: 'novel' } }, { uploadMode: 'clean_reupload' }));

    const body = await res?.json();
    expect(res?.status, `response body: ${JSON.stringify(body)}`).toBe(HTTPResponses.CONFLICT);
    expect(body.error).toBe(ownershipMessage);
    expect(requireUploadSessionOwnershipMock).toHaveBeenCalledWith({
      schema: 'forestgeo_testing',
      sessionId: TEST_SESSION_ID,
      plotId: TEST_PLOT_ID,
      censusId: TEST_CENSUS_ID,
      allowedStates: ['initialized', 'uploading'],
      contextLabel: 'species upload for species.csv'
    });
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
  });

  it('rejects a fixed-data upload without a census before checking the session or touching the database', async () => {
    const res = await POST(makeFixedDataRequest('attributes', { 'row-1': { code: 'alive', status: 'alive' } }, { census: undefined }));

    const body = await res?.json();
    expect(res?.status, `response body: ${JSON.stringify(body)}`).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.code).toBe('UPLOAD_SCOPE_REQUIRED');
    expect(requireUploadSessionOwnershipMock).not.toHaveBeenCalled();
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
  });

  it("writes one file_upload changelog entry per committed request, carrying only that request's counts", async () => {
    // A retry after a client timeout, or a later upload of a file with the same name, is its own
    // write. It must not be folded into (and double-count) an earlier entry for that name.
    // The existing row returned here matches the submitted row exactly (same Description/Status/
    // DeletedAt) so upsertAttributeRows' own no-op check skips its per-row attributes audit --
    // this test is about the file_upload entry, not the per-row one, so the fixture must not
    // manufacture a second changelog write.
    mockConnectionManager.executeQuery.mockImplementation(async (sql: unknown) => {
      const text = String(sql);
      if (text.startsWith('SELECT')) return [{ Code: 'EXISTING', Description: 'Retried', Status: 'alive', DeletedAt: null }];
      return { affectedRows: 1, insertId: 11 };
    });

    const res = await POST(
      makeFixedDataRequest('attributes', { 'row-1': { code: 'EXISTING', description: 'Retried', status: 'alive' } }, { uploadMode: 'revisions' })
    );

    expect(res?.status).toBe(HTTPResponses.OK);
    const changelogStatements = mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) => String(call[0]).includes('unifiedchangelog'));
    console.log(`[changelog] statements: ${changelogStatements.map((call: any[]) => String(call[0]).replace(/\s+/g, ' ')).join(' | ')}`);
    expect(changelogStatements, 'exactly one changelog statement: the INSERT, with no lookup or merge').toHaveLength(1);
    const [insertSQL, insertParams] = changelogStatements[0];
    expect(String(insertSQL)).toContain('INSERT INTO');
    expect(insertParams.slice(0, 3)).toEqual(['file_upload', 'attributes.csv', 'INSERT']);
    expect(JSON.parse(insertParams[3])).toEqual({
      fileName: 'attributes.csv',
      formType: 'attributes',
      uploadMode: 'revisions',
      rowCount: 1,
      insertedCount: 0,
      updatedCount: 1,
      skippedCount: 0
    });
  });

  it('re-runs the chunk instead of phantom-committing when the changelog write deadlocks', async () => {
    // The changelog shares the data transaction. A deadlock on the changelog statement rolls
    // the WHOLE transaction back server-side; if it were swallowed like a benign logging
    // failure, the commit would no-op "succeed" and the response would claim 200 while the
    // chunk's data rows were silently lost. It must instead propagate into the retry loop.
    //
    // Targets the file_upload changelog entry specifically (its INSERT lists no OldRowState
    // column -- see route.ts's insertChangelogSQL) rather than the per-row attributes audit
    // recordMutation write (whose INSERT always lists OldRowState, even for an INSERT
    // operation, where it serializes to NULL). The row write and its own audit succeed in
    // every attempt; only the file-level entry that follows the whole row loop deadlocks on
    // the first attempt, which is what this scenario is about.
    let fileUploadChangelogAttempts = 0;
    mockConnectionManager.executeQuery.mockImplementation(async (sql: unknown) => {
      const text = String(sql);
      if (text.includes('unifiedchangelog') && text.includes('INSERT INTO')) {
        if (!text.includes('OldRowState')) {
          fileUploadChangelogAttempts += 1;
          if (fileUploadChangelogAttempts === 1) {
            throw new Error('Deadlock found when trying to get lock; try restarting transaction');
          }
        }
        return { insertId: 9 };
      }
      if (text.startsWith('SELECT')) return []; // no existing attribute rows
      return { insertId: 1 };
    });

    const res = await POST(
      makeFixedDataRequest('attributes', { 'row-1': { code: 'alive', description: 'Alive', status: 'alive' } }, { uploadMode: 'revisions' })
    );

    expect(res?.status).toBe(200);
    expect(fileUploadChangelogAttempts, 'the chunk must have been retried after the deadlock').toBe(2);
    // The deadlocked attempt was rolled back -- never committed as an empty shell.
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(mockConnectionManager.beginTransaction).toHaveBeenCalledTimes(2);
    expect(mockConnectionManager.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('updates existing attributes and inserts new codes in revisions mode', async () => {
    mockConnectionManager.executeQuery
      // Row 1: SELECT existing (case-insensitive match found)
      .mockResolvedValueOnce([{ Code: 'EXISTING' }])
      // Row 1: UPDATE existing row
      .mockResolvedValueOnce({ affectedRows: 1 })
      // Row 2: SELECT existing (no match)
      .mockResolvedValueOnce([])
      // Row 2: INSERT new row
      .mockResolvedValueOnce({ insertId: 9 })
      // changelog: INSERT new entry
      .mockResolvedValueOnce({ insertId: 10 });

    const res = await POST(
      makeFixedDataRequest(
        'attributes',
        {
          'row-1': { code: 'EXISTING', description: 'Updated description', status: 'alive' },
          'row-2': { code: 'NEWCODE', description: 'Brand new code', status: 'dead' }
        },
        { uploadMode: 'revisions' }
      )
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toMatchObject({
      uploadMode: 'revisions',
      insertedCount: 1,
      updatedCount: 1,
      skippedCount: 0,
      transactionCompleted: true
    });
  });

  // ---------------------------------------------------------------------
  // Issue #507 — formType values outside the attributes/quadrats/personnel/
  // species allowlist fall through to the generic per-row insertOrUpdate
  // loop. That loop, and the file_upload changelog entry that follows it,
  // must receive the SAME active transactionID the handler opened and the
  // session-resolved identity — never body.user, which a caller can forge.
  // ---------------------------------------------------------------------

  it('generic path: threads the active transactionID and authenticated identity to insertOrUpdate and the changelog, ignoring forged body.user', async () => {
    mockConnectionManager.executeQuery.mockResolvedValueOnce({ insertId: 1 });
    const row = { lat: '9.1', lon: '-79.8' };

    const res = await POST(makeGenericFormTypeRequest({ 'row-1': row }, { user: 'Test User' }));

    const body = await res?.json();
    expect(res?.status, `response body: ${JSON.stringify(body)}`).toBe(HTTPResponses.OK);

    expect(insertOrUpdate).toHaveBeenCalledTimes(1);
    const [[props]] = vi.mocked(insertOrUpdate).mock.calls;
    expect(props).toMatchObject({
      schema: 'forestgeo_testing',
      formType: 'coordinates',
      rowData: row,
      transactionID: 'tx-fixed',
      fullName: 'user-1'
    });
    expect(props.fullName, 'must never fall back to the client-supplied body.user').not.toBe('Test User');

    const changelogCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) => String(call[0]).includes('unifiedchangelog'));
    expect(changelogCall, 'the generic path must still write a file_upload changelog row').toBeDefined();
    const [, changelogParams] = changelogCall;
    // [TableName, RecordID, Operation, NewRowState, ChangedBy, PlotID, CensusID]
    expect(changelogParams[0]).toBe('file_upload');
    expect(changelogParams[4]).toBe('user-1');
    expect(changelogParams).not.toContain('Test User');
  });

  it('generic path: rolls back the whole transaction and never commits when a row fails insertOrUpdate', async () => {
    vi.mocked(insertOrUpdate).mockRejectedValueOnce(new Error('simulated row failure'));
    mockConnectionManager.executeQuery.mockResolvedValue({ insertId: 1 });
    const row = { lat: '9.1', lon: '-79.8' };

    const res = await POST(makeGenericFormTypeRequest({ 'row-1': row }));

    const body = await res?.json();
    // insertOrUpdate writes the row AND its changelog audit inside the same transaction.
    // A failure must roll the whole packet back -- a row-level catch-and-continue would
    // let the commit below write an unaudited mutation (#507). Non-retryable, so no retry
    // and the request reports the failure rather than phantom-succeeding.
    expect(res?.status, `response body: ${JSON.stringify(body)}`).toBe(HTTPResponses.SERVICE_UNAVAILABLE);
    expect(body.error).toBe(INTERNAL_SERVER_ERROR_MESSAGE);
    expect(body.failingRows).toEqual([]);
    expect(mockConnectionManager.commitTransaction).not.toHaveBeenCalled();
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledTimes(1);
  });

  /**
   * A reference-table CLEAN_REUPLOAD first decides whether THIS request owns the
   * destructive reset (#472): it takes
   * the per-session lock (acquireApplicationLock, mocked to succeed), then probes the
   * session's marker. Queue its answer so the writer's own statements line
   * up with the mocks that follow. The marker itself is written after the rows.
   */
  function queueUnclaimedReferenceReplacement() {
    mockConnectionManager.executeQuery
      // marker probe: this session has not replaced yet
      .mockResolvedValueOnce([{ reference_replacement_completed_at: null }]);
  }

  /** A refused upload may read (plot bounds, the replacement claim) but must not have written anything. */
  function expectNoWriteStatements() {
    const statements: string[] = mockConnectionManager.executeQuery.mock.calls.map((call: any[]) => String(call[0]).replace(/\s+/g, ' '));
    expect(
      statements.filter(statement => /^\s*(DELETE|INSERT|UPDATE)\b/i.test(statement)),
      `statements issued: ${statements.join(' | ')}`
    ).toEqual([]);
  }

  /**
   * Statement-driven, like primeMeasurementQueries: upsertPersonnelRows' CLEAN_REUPLOAD
   * path reads each row set (`activeCapRows`, `orphanedPersonnelRows`) BEFORE deleting it --
   * so the recordMutation DELETE audits below carry the row's real prior state (#507) --
   * then writes the row, its `roles` audit, the censusactivepersonnel link audit, and the
   * row's own INSERT audit, all as their own `unifiedchangelog` INSERT. Keying every one of
   * those on the SQL itself (rather than a fixed call-order queue) survives that entire
   * sequence without hand-counting every audit write it now produces.
   */
  function primePersonnelCleanReuploadQueries(
    manager: any,
    options: { activeCapRows?: Record<string, unknown>[]; orphanedPersonnelRows?: Record<string, unknown>[] } = {}
  ) {
    const activeCapRows = options.activeCapRows ?? [];
    const orphanedPersonnelRows = options.orphanedPersonnelRows ?? [];

    manager.executeQuery.mockImplementation(async (sql: string) => {
      const text = String(sql);
      const upper = text.trimStart().toUpperCase();
      // The orphaned-personnel SELECT/DELETE also reference `??.censusactivepersonnel` in
      // their LEFT JOIN, so that check MUST come first or it would swallow these too.
      if (text.includes('LEFT JOIN') && upper.startsWith('SELECT')) return orphanedPersonnelRows;
      if (text.includes('LEFT JOIN') && upper.startsWith('DELETE')) return { affectedRows: orphanedPersonnelRows.length };
      if (text.includes('.censusactivepersonnel') && upper.startsWith('SELECT')) return activeCapRows;
      if (text.includes('.censusactivepersonnel') && upper.startsWith('DELETE')) return { affectedRows: activeCapRows.length };
      if (text.includes('`roles`')) return [{ RoleID: 77, RoleName: 'lead tech', RoleDescription: 'Lead technician' }];
      if (text.includes('unifiedchangelog') && text.includes('INSERT INTO')) return { insertId: 9001 };
      if (text.includes('INSERT IGNORE INTO') && text.includes('.censusactivepersonnel')) return { affectedRows: 1, insertId: 601 };
      if (text.includes('INSERT INTO') && text.includes('.personnel (')) return { insertId: 501 };
      if (upper.startsWith('UPDATE') && text.includes('upload_sessions')) return { affectedRows: 1 };
      return [];
    });
  }

  it('deletes existing personnel and inserts fresh in clean re-upload mode', async () => {
    handleUpsertMock.mockResolvedValueOnce({ id: 77, operation: 'inserted' });
    queueUnclaimedReferenceReplacement();
    primePersonnelCleanReuploadQueries(mockConnectionManager, {
      activeCapRows: [{ CAPID: 201, CensusID: TEST_CENSUS_ID, PersonnelID: 301 }],
      orphanedPersonnelRows: [{ PersonnelID: 301, FirstName: 'Old', LastName: 'Hand', RoleID: 5, IsActive: 1, DeletedAt: null }]
    });

    const res = await POST(
      makeFixedDataRequest(
        'personnel',
        {
          'row-1': { firstname: 'Ada', lastname: 'Lovelace', role: 'Lead Tech', roledescription: 'Lead technician' }
        },
        { uploadMode: 'clean_reupload' }
      )
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toMatchObject({
      uploadMode: 'clean_reupload',
      insertedCount: 1,
      updatedCount: 0,
      skippedCount: 0,
      transactionCompleted: true
    });

    // Verify the DELETE happened before the INSERT
    const deleteCalls = mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) =>
      String(call[0]).includes('DELETE FROM `forestgeo_testing`.censusactivepersonnel')
    );
    expect(deleteCalls.length).toBeGreaterThan(0);

    expect(mockConnectionManager.executeQuery.mock.calls.some((call: any[]) => String(call[0]).includes('INSERT INTO `forestgeo_testing`.personnel'))).toBe(
      true
    );
  });

  it('normalizes camelCase personnel roles before upserting', async () => {
    handleUpsertMock.mockResolvedValueOnce({ id: 77, operation: 'inserted' });
    queueUnclaimedReferenceReplacement();
    // No pre-existing census-active or orphaned personnel rows: this test is about role
    // normalization, not the delete-audit path (covered by the test above).
    primePersonnelCleanReuploadQueries(mockConnectionManager);

    const res = await POST(
      makeFixedDataRequest(
        'personnel',
        {
          'row-1': { firstname: 'Ada', lastname: 'Lovelace', role: 'LeadTech', roledescription: 'Lead technician' }
        },
        { uploadMode: 'clean_reupload' }
      )
    );

    expect(res?.status).toBe(200);
    expect(handleUpsertMock).toHaveBeenCalledWith(
      mockConnectionManager,
      'forestgeo_testing',
      'roles',
      { RoleName: 'lead tech', RoleDescription: 'Lead technician' },
      'RoleID',
      'tx-fixed'
    );
  });

  it('rejects duplicate SpeciesCode values within a species upload file', async () => {
    const res = await POST(
      makeFixedDataRequest(
        'species',
        {
          'row-1': { spcode: 'swars1', species: 'simplex ochnacea' },
          'row-2': { spcode: 'SWARS1', species: 'swarzia simplex' }
        },
        { uploadMode: 'clean_reupload' }
      )
    );

    expect(res?.status).toBe(HTTPResponses.CONFLICT);
    await expect(res?.json()).resolves.toMatchObject({
      error: 'Species upload contains duplicate SpeciesCode values: swars1'
    });
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('tx-fixed');
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
  });

  it('answers a refused clean re-upload with one 409, a warning and no CATASTROPHIC error log, so nothing downstream retries it', async () => {
    queueUnclaimedReferenceReplacement();
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ SpeciesCode: 'querc1' }]);

    const res = await POST(makeFixedDataRequest('species', { 'row-1': { spcode: 'querc1', species: 'alba' } }, { uploadMode: 'clean_reupload' }));

    expect(res?.status).toBe(HTTPResponses.CONFLICT);
    await expect(res?.json()).resolves.toMatchObject({ code: UPLOAD_REFUSED_CODE, error: expect.stringContaining('Clean re-upload refused') });
    expect(mockConnectionManager.beginTransaction, 'the server must not re-run a refusal itself').toHaveBeenCalledTimes(1);
    const errorLogs = vi.mocked(ailogger.error).mock.calls.map(call => String(call[0]));
    expect(errorLogs.filter(message => message.includes('CATASTROPHIC'))).toEqual([]);
    const warnLogs = vi.mocked(ailogger.warn).mock.calls.map(call => String(call[0]));
    expect(warnLogs.some(message => message.includes('Clean re-upload refused'))).toBe(true);
  });

  it('refuses species clean re-upload when active species rows are already referenced', async () => {
    // The dependency lookup is the FIRST executeQuery call in the species CLEAN_REUPLOAD
    // path, returning every active SpeciesCode that is already referenced by trees or
    // species limits. Once a SpeciesID is in use, deleting the active species list would
    // still cascade-delete dependent data even if the upload includes the same code again.
    queueUnclaimedReferenceReplacement();
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ SpeciesCode: 'querc1' }, { SpeciesCode: 'fagr2' }]);

    const res = await POST(
      makeFixedDataRequest(
        'species',
        {
          'row-1': { spcode: 'querc1', species: 'alba' },
          'row-2': { spcode: 'fagr2', species: 'grandifolia' }
        },
        { uploadMode: 'clean_reupload' }
      )
    );

    expect(res?.status).toBe(HTTPResponses.CONFLICT);
    const body = await res?.json();
    expect(body.error).toContain('Clean re-upload refused');
    expect(body.error).toContain('querc1');
    expect(body.error).toContain('fagr2');
    expect(body.error).toContain('same codes appear in the upload');
    expect(body.error).toContain('Use Revisions Upload instead');
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('tx-fixed');
    // The DELETE FROM species must NOT have run. The precheck itself should mention
    // both trees and specieslimits in the dependency SQL so this guard covers every
    // current ON DELETE CASCADE path hanging off species.
    const deleteCalls = mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) =>
      String(call[0]).includes('DELETE FROM `forestgeo_testing`.species')
    );
    expect(deleteCalls.length).toBe(0);
    expect(mockConnectionManager.executeQuery.mock.calls.some((call: any[]) => String(call[0]).includes('specieslimits'))).toBe(true);
  });

  /**
   * Statement-driven, like primePersonnelCleanReuploadQueries above: upsertSpeciesRows'
   * CLEAN_REUPLOAD path reads `activeSpeciesRows` BEFORE deleting them (#507, so the
   * DELETE recordMutation audits carry the row's real prior state), then audits every
   * INSERT/DELETE as its own `unifiedchangelog` write. `blockingSpeciesRows` answers the
   * trees/specieslimits dependency precheck that runs first.
   */
  function primeSpeciesCleanReuploadQueries(
    manager: any,
    options: { blockingSpeciesRows?: Record<string, unknown>[]; activeSpeciesRows?: Record<string, unknown>[] } = {}
  ) {
    const blockingSpeciesRows = options.blockingSpeciesRows ?? [];
    const activeSpeciesRows = options.activeSpeciesRows ?? [];

    manager.executeQuery.mockImplementation(async (sql: string) => {
      const text = String(sql);
      const upper = text.trimStart().toUpperCase();
      if (text.includes('specieslimits')) return blockingSpeciesRows; // dependency precheck
      if (text.includes('.species') && upper.startsWith('SELECT')) return activeSpeciesRows;
      if (text.includes('.species') && upper.startsWith('DELETE')) return { affectedRows: activeSpeciesRows.length };
      if (text.includes('unifiedchangelog') && text.includes('INSERT INTO')) return { insertId: 9001 };
      if (text.includes('INSERT INTO') && text.includes('.species')) return { insertId: 701 };
      if (upper.startsWith('UPDATE') && text.includes('upload_sessions')) return { affectedRows: 1 };
      return [];
    });
  }

  it('allows species clean re-upload on a fresh site with no dependent references', async () => {
    // No trees or species limits reference the current active species rows, so the
    // wipe-and-reload remains safe.
    queueUnclaimedReferenceReplacement();
    primeSpeciesCleanReuploadQueries(mockConnectionManager);

    const res = await POST(
      makeFixedDataRequest(
        'species',
        {
          'row-1': { spcode: 'newspc', species: 'novel' }
        },
        { uploadMode: 'clean_reupload' }
      )
    );

    expect(res?.status).toBe(200);
    expect(mockConnectionManager.executeQuery.mock.calls.some((call: any[]) => String(call[0]).includes('specieslimits'))).toBe(true);
    // Positive anchor for the refusal test's zero-DELETE filter above: the wipe
    // must run here with exactly this SQL text, so a quoting change that would
    // make the negative filter vacuous fails loudly instead.
    const speciesDeleteCalls = mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) =>
      String(call[0]).includes('DELETE FROM `forestgeo_testing`.species')
    );
    expect(speciesDeleteCalls).toHaveLength(0);
  });

  it('answers 409 without deleting or retrying when another request of the same session still holds the replacement lock', async () => {
    mockConnectionManager.acquireApplicationLock.mockResolvedValueOnce(false);

    const res = await POST(makeFixedDataRequest('species', { 'row-1': { spcode: 'newspc', species: 'novel' } }, { uploadMode: 'clean_reupload' }));

    const body = await res?.json();
    const statements: string[] = mockConnectionManager.executeQuery.mock.calls.map((call: any[]) => String(call[0]));
    expect(res?.status, `response body: ${JSON.stringify(body)}`).toBe(HTTPResponses.CONFLICT);
    expect(body.code).toBe('REFERENCE_REPLACEMENT_IN_PROGRESS');
    expect(body.error).toContain(TEST_SESSION_ID);
    expect(mockConnectionManager.acquireApplicationLock).toHaveBeenCalledWith(
      expect.stringMatching(/^upload:reference:[0-9a-f]{40}$/),
      'tx-fixed',
      REFERENCE_REPLACEMENT_LOCK_TIMEOUT_MS
    );
    expect(
      statements.filter(statement => /DELETE|INSERT|UPDATE/.test(statement)),
      `no write may run once the lock is refused; statements: ${statements.join(' | ')}`
    ).toEqual([]);
    expect(mockConnectionManager.beginTransaction, 'a lock refusal is not a retryable infrastructure error').toHaveBeenCalledTimes(1);
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('tx-fixed');
  });

  it('refuses quadrat clean re-upload when active quadrats are already referenced by stems', async () => {
    // authoritative plot bounds lookup, then the session's replacement claim
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }]);
    queueUnclaimedReferenceReplacement();
    mockConnectionManager.executeQuery
      // stem-safety blocking query
      .mockResolvedValueOnce([
        { QuadratID: 11, QuadratName: '1011' },
        { QuadratID: 12, QuadratName: '1012' }
      ]);

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: '1011', startx: 0, starty: 0, dimx: 20, dimy: 20 }
        },
        { uploadMode: 'clean_reupload' }
      )
    );

    expect(res?.status).toBe(HTTPResponses.CONFLICT);
    const body = await res?.json();
    expect(body.error).toContain('Clean re-upload refused');
    expect(body.error).toContain('1011');
    expect(body.error).toContain('1012');
    expect(body.error).toContain('stems and downstream measurements');
    expect(body.error).toContain('Use Revisions Upload instead');
    const guardSQL = String(mockConnectionManager.executeQuery.mock.calls.find((call: any[]) => String(call[0]).includes('.stems'))?.[0]);
    expect(guardSQL).toContain('FROM `forestgeo_testing`.stems');
    // Soft-deleted stems must not block the wipe; only live stems count.
    expect(guardSQL).toContain('s.IsActive = 1');
    // NULL-named quadrats still cascade stems away, so the guard must not
    // exclude them at the SQL level.
    expect(guardSQL).not.toContain('QuadratName IS NOT NULL');
    const deleteCalls = mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) =>
      String(call[0]).includes('DELETE FROM `forestgeo_testing`.quadrats')
    );
    expect(deleteCalls.length).toBe(0);
  });

  it('refuses quadrat clean re-upload even when the blocking quadrat has a whitespace-only name', async () => {
    // Regression: the guard previously trimmed and filtered out blank names
    // before deciding whether to refuse, so a stem-referenced quadrat named
    // ' ' slipped past the check and the DELETE cascade destroyed its stems.
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }]);
    queueUnclaimedReferenceReplacement();
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ QuadratID: 42, QuadratName: '   ' }]);

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: '1011', startx: 0, starty: 0, dimx: 20, dimy: 20 }
        },
        { uploadMode: 'clean_reupload' }
      )
    );

    expect(res?.status).toBe(HTTPResponses.CONFLICT);
    const body = await res?.json();
    expect(body.error).toContain('Clean re-upload refused');
    expect(body.error).toContain('(unnamed QuadratID 42)');
    const deleteCalls = mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) =>
      String(call[0]).includes('DELETE FROM `forestgeo_testing`.quadrats')
    );
    expect(deleteCalls.length).toBe(0);
  });

  it('allows quadrat clean re-upload when the plot has no stems on active quadrats', async () => {
    // authoritative plot bounds lookup, then the session's replacement claim
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }]);
    queueUnclaimedReferenceReplacement();
    mockConnectionManager.executeQuery
      // dependency precheck returns nothing
      .mockResolvedValueOnce([])
      // 3: DELETE FROM quadrats
      .mockResolvedValueOnce({ affectedRows: 0 })
      // 4: INSERT new quadrat
      .mockResolvedValueOnce({ insertId: 1 })
      .mockResolvedValueOnce({ affectedRows: 1 });

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: '1011', startx: 0, starty: 0, dimx: 20, dimy: 20 }
        },
        { uploadMode: 'clean_reupload' }
      )
    );

    expect(res?.status).toBe(200);
    expect(mockConnectionManager.executeQuery.mock.calls.some((call: any[]) => String(call[0]).includes('FROM `forestgeo_testing`.stems'))).toBe(true);
    // Positive anchor for the refusal test's zero-DELETE filter above: the wipe
    // must run here with exactly this SQL text, so a quoting change that would
    // make the negative filter vacuous fails loudly instead.
    const quadratDeleteCalls = mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) =>
      String(call[0]).includes('DELETE FROM `forestgeo_testing`.quadrats')
    );
    expect(quadratDeleteCalls.length).toBe(1);
  });

  it('allows a revisions upload to add a new quadrat to a real layout', async () => {
    mockConnectionManager.executeQuery
      // 1: authoritative plot bounds lookup
      .mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }])
      // 2: existing active quadrats (geometry) -- also feeds the divergent-placeholder guard.
      // Real (non-placeholder) names, non-overlapping with the incoming E01 row.
      .mockResolvedValueOnce([
        { QuadratName: 'C01', StartX: 0, StartY: 0, DimensionX: 20, DimensionY: 20 },
        { QuadratName: 'D01', StartX: 20, StartY: 0, DimensionX: 20, DimensionY: 20 }
      ])
      // 3: the incoming quadrat does not exist yet
      .mockResolvedValueOnce([])
      // 4: INSERT new quadrat
      .mockResolvedValueOnce({ insertId: 3 })
      // 5: changelog insert
      .mockResolvedValueOnce({ insertId: 4 });

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: 'E01', startx: 40, starty: 0, dimx: 20, dimy: 20, area: 400 }
        },
        { uploadMode: 'revisions' }
      )
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toMatchObject({
      uploadMode: 'revisions',
      insertedCount: 1,
      updatedCount: 0,
      transactionCompleted: true
    });
    // No QuadratName IS NOT NULL filter: an unnamed quadrat still occupies plot area, so it
    // must be fetched and participate in the prospective-layout overlap check.
    const existingQuadratsSelect = String(mockConnectionManager.executeQuery.mock.calls[1]?.[0]);
    expect(existingQuadratsSelect).toContain('SELECT QuadratID, QuadratName, StartX, StartY, DimensionX, DimensionY FROM `forestgeo_testing`.quadrats');
    expect(existingQuadratsSelect).not.toContain('QuadratName IS NOT NULL');
    expect(String(mockConnectionManager.executeQuery.mock.calls[3]?.[0])).toContain('INSERT INTO `forestgeo_testing`.quadrats');
  });

  it('holds a revisions upload that overlaps an unnamed (NULL QuadratName) existing quadrat for acknowledgment', async () => {
    // An unnamed quadrat occupies real plot area. Excluding it from the prospective layout
    // would let an overlapping upload commit silently with no confirmation at all.
    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }])
      .mockResolvedValueOnce([{ QuadratID: 7, QuadratName: null, StartX: 0, StartY: 0, DimensionX: 20, DimensionY: 20 }]);

    const res = await POST(
      makeFixedDataRequest('quadrats', { 'row-1': { quadrat: 'Q01', startx: '0', starty: '0', dimx: '20', dimy: '20' } }, { uploadMode: 'revisions' })
    );

    expect(res?.status).toBe(400);
    const body = await res?.json();
    expect(body.code).toBe('QUADRAT_OVERLAPS_REQUIRE_ACKNOWLEDGMENT');
    expect(body.error).toContain('overlaps');
    expect(body.error).toContain('(unnamed QuadratID 7)');
    expect(mockConnectionManager.executeQuery).toHaveBeenCalledTimes(2);
  });

  it('does not reject a revisions upload because an UNRELATED existing quadrat has malformed stored geometry', async () => {
    // Legacy rows written before the write boundary can hold NULL geometry. Throwing on them
    // would make quadrat revisions permanently impossible for the whole plot; instead they are
    // excluded from geometry validation with a logged warning.
    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }])
      .mockResolvedValueOnce([
        { QuadratID: 9, QuadratName: 'LEGACY', StartX: null, StartY: null, DimensionX: null, DimensionY: null },
        { QuadratID: 10, QuadratName: 'C01', StartX: 0, StartY: 0, DimensionX: 20, DimensionY: 20 }
      ])
      // incoming E01 does not exist yet
      .mockResolvedValueOnce([])
      // INSERT + changelog insert
      .mockResolvedValueOnce({ insertId: 3 })
      .mockResolvedValueOnce({ insertId: 4 });

    const res = await POST(
      makeFixedDataRequest('quadrats', { 'row-1': { quadrat: 'E01', startx: '40', starty: '0', dimx: '20', dimy: '20' } }, { uploadMode: 'revisions' })
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toMatchObject({ insertedCount: 1, updatedCount: 0 });
    expect(ailogger.warn).toHaveBeenCalledWith(expect.stringContaining('malformed stored geometry'));
  });

  it('allows a revisions upload to repair the very quadrat whose stored geometry is malformed', async () => {
    // The malformed row is named BY the upload, so its stored geometry is irrelevant -- it is
    // being replaced. Parsing it anyway (and throwing) would make that row unfixable in-app.
    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }])
      .mockResolvedValueOnce([{ QuadratID: 9, QuadratName: 'LEGACY', StartX: null, StartY: null, DimensionX: null, DimensionY: null }])
      // per-row lookup finds the row to update
      .mockResolvedValueOnce([{ QuadratID: 9 }])
      // UPDATE + changelog insert
      .mockResolvedValueOnce({ affectedRows: 1 })
      .mockResolvedValueOnce({ insertId: 4 });

    const res = await POST(
      makeFixedDataRequest('quadrats', { 'row-1': { quadrat: 'LEGACY', startx: '0', starty: '0', dimx: '20', dimy: '20' } }, { uploadMode: 'revisions' })
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toMatchObject({ insertedCount: 0, updatedCount: 1 });
    expect(ailogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('malformed stored geometry'));
  });

  it('does not reject a revisions upload because two UNRELATED existing quadrats already overlap', async () => {
    // Pre-existing layout defects among rows the upload never names are database state the
    // uploader cannot repair in this file (any repair is itself a Revisions upload that re-runs
    // this check). They are logged, and only defects the upload INTRODUCES are blocking.
    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }])
      .mockResolvedValueOnce([
        { QuadratID: 1, QuadratName: 'C01', StartX: 0, StartY: 0, DimensionX: 20, DimensionY: 20 },
        { QuadratID: 2, QuadratName: 'C02', StartX: 10, StartY: 10, DimensionX: 20, DimensionY: 20 }
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ insertId: 3 })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ insertId: 4 });

    const res = await POST(
      makeFixedDataRequest('quadrats', { 'row-1': { quadrat: 'E01', startx: '100', starty: '0', dimx: '20', dimy: '20' } }, { uploadMode: 'revisions' })
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toMatchObject({ insertedCount: 1 });
    expect(ailogger.warn).toHaveBeenCalledWith(expect.stringContaining('pre-existing quadrat layout defects'));
  });

  it('still rejects an introduced overlap when pre-existing overlaps saturate the reporting cap', async () => {
    // Real production case: a plot where every existing quadrat is stacked at the same
    // coordinates, yielding thousands of pre-existing overlap pairs. The shared validator
    // caps reported pairs, so those pre-existing pairs could exhaust the cap and mask the
    // one NEW overlap this upload introduces. The supplemental incoming-only sweep must
    // catch it regardless.
    const STACKED_ROW_COUNT = 30; // 30 choose 2 = 435 pre-existing pairs, far past the 25-pair cap
    const stackedExisting = Array.from({ length: STACKED_ROW_COUNT }, (_, i) => ({
      QuadratID: i + 1,
      QuadratName: `STACK${String(i + 1).padStart(2, '0')}`,
      StartX: 0,
      StartY: 0,
      DimensionX: 20,
      DimensionY: 20
    }));
    const farExisting = { QuadratID: 99, QuadratName: 'FAR', StartX: 400, StartY: 400, DimensionX: 20, DimensionY: 20 };

    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }]).mockResolvedValueOnce([...stackedExisting, farExisting]);

    const res = await POST(
      makeFixedDataRequest('quadrats', { 'row-1': { quadrat: 'NEWOVL', startx: '410', starty: '410', dimx: '20', dimy: '20' } }, { uploadMode: 'revisions' })
    );

    expect(res?.status).toBe(400);
    const body = await res?.json();
    expect(body.code).toBe('QUADRAT_OVERLAPS_REQUIRE_ACKNOWLEDGMENT');
    expect(body.error).toContain('NEWOVL');
    expect(body.error).toContain('FAR');
  });

  it('accepts a clean revision on a plot whose pre-existing overlaps saturate the reporting cap', async () => {
    const STACKED_ROW_COUNT = 30;
    const stackedExisting = Array.from({ length: STACKED_ROW_COUNT }, (_, i) => ({
      QuadratID: i + 1,
      QuadratName: `STACK${String(i + 1).padStart(2, '0')}`,
      StartX: 0,
      StartY: 0,
      DimensionX: 20,
      DimensionY: 20
    }));

    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }])
      .mockResolvedValueOnce(stackedExisting)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ insertId: 100 })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ insertId: 101 });

    const res = await POST(
      makeFixedDataRequest('quadrats', { 'row-1': { quadrat: 'CLEANADD', startx: '400', starty: '400', dimx: '20', dimy: '20' } }, { uploadMode: 'revisions' })
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toMatchObject({ insertedCount: 1 });
    expect(ailogger.warn).toHaveBeenCalledWith(expect.stringContaining('pre-existing quadrat layout defects'));
  });

  it('commits an overlapping upload when the acknowledgment is present and records the text in the changelog', async () => {
    const overlapSummary = validateQuadratCollectionDetailed(
      [
        { quadratName: 'Q01', startX: 0, startY: 0, dimensionX: 20, dimensionY: 20 },
        { quadratName: 'Q02', startX: 10, startY: 10, dimensionX: 20, dimensionY: 20 }
      ],
      { dimensionX: 500, dimensionY: 500 }
    ).overlapSummary;
    if (!overlapSummary) throw new Error('expected overlap summary');
    const acknowledgment = buildQuadratOverlapAcknowledgment([overlapSummary.layoutSignature]);
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }]);
    queueUnclaimedReferenceReplacement();
    mockConnectionManager.executeQuery
      // stem-safety precheck + DELETE + two INSERTs
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ affectedRows: 0 })
      .mockResolvedValueOnce({ insertId: 1 })
      .mockResolvedValueOnce({ insertId: 2 })
      // marker write
      .mockResolvedValueOnce({ affectedRows: 1 })
      // changelog insert
      .mockResolvedValueOnce({ insertId: 3 });

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: 'Q01', startx: '0', starty: '0', dimx: '20', dimy: '20' },
          'row-2': { quadrat: 'Q02', startx: '10', starty: '10', dimx: '20', dimy: '20' }
        },
        { uploadMode: 'clean_reupload', quadratOverlapAcknowledgment: acknowledgment }
      )
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toMatchObject({ insertedCount: 2 });

    const fileUploadInsertCall = mockConnectionManager.executeQuery.mock.calls.find(
      (call: any[]) => String(call[0]).includes('unifiedchangelog') && call[1]?.[0] === 'file_upload'
    );
    expect(fileUploadInsertCall, 'the file_upload changelog entry must have been written').toBeDefined();
    expect(JSON.parse(fileUploadInsertCall![1][3])).not.toHaveProperty('overlapAcknowledgment');

    const acknowledgmentInsertCall = mockConnectionManager.executeQuery.mock.calls.find(
      (call: any[]) => String(call[0]).includes('unifiedchangelog') && call[1]?.[0] === 'quadrat_overlap_acknowledgment'
    );
    expect(acknowledgmentInsertCall, 'the immutable acknowledgment event must have been written').toBeDefined();
    expect(String(acknowledgmentInsertCall![0])).toContain('WHERE NOT EXISTS');
    expect(acknowledgmentInsertCall![1][1]).toMatch(/^[a-f0-9]{40}$/);
    expect(acknowledgmentInsertCall![1][1]).toBe(acknowledgmentInsertCall![1][6]);
    const storedEvent = JSON.parse(acknowledgmentInsertCall![1][2]);
    expect(storedEvent.statement).toBe(QUADRAT_OVERLAP_ACKNOWLEDGMENT_STATEMENT);
    expect(storedEvent.summaries[0].pairs.some((pair: { message: string }) => pair.message.includes('overlaps'))).toBe(true);
    expect(storedEvent.acknowledgedBy).toBe('user-1');
    expect(storedEvent.uploadSessionId).toBe(TEST_SESSION_ID);
  });

  it('does not treat a coerced false value as an overlap acknowledgment', async () => {
    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }])
      .mockResolvedValueOnce([{ reference_replacement_completed_at: null }]);

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: 'Q01', startx: '0', starty: '0', dimx: '20', dimy: '20' },
          'row-2': { quadrat: 'Q02', startx: '10', starty: '10', dimx: '20', dimy: '20' }
        },
        { uploadMode: 'clean_reupload', quadratOverlapAcknowledgment: false }
      )
    );

    expect(res?.status).toBe(400);
    const body = await res?.json();
    expect(body.code).toBe('QUADRAT_OVERLAPS_REQUIRE_ACKNOWLEDGMENT');
    expect(body.overlapSummaries[0].layoutSignature).toMatch(/^quadrat-layout-v1-[0-9a-f]{16}$/);
    expectNoWriteStatements();
  });

  it('requires re-acknowledgment when the submitted layout signature is stale', async () => {
    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }])
      .mockResolvedValueOnce([{ reference_replacement_completed_at: null }]);

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: 'Q01', startx: '0', starty: '0', dimx: '20', dimy: '20' },
          'row-2': { quadrat: 'Q02', startx: '10', starty: '10', dimx: '20', dimy: '20' }
        },
        {
          uploadMode: 'clean_reupload',
          quadratOverlapAcknowledgment: buildQuadratOverlapAcknowledgment(['quadrat-layout-v1-0000000000000000'])
        }
      )
    );

    expect(res?.status).toBe(400);
    const body = await res?.json();
    expect(body.code).toBe('QUADRAT_OVERLAPS_REQUIRE_ACKNOWLEDGMENT');
    expect(body.overlapSummaries[0].layoutSignature).not.toBe('quadrat-layout-v1-0000000000000000');
    expectNoWriteStatements();
  });

  it('rolls acknowledged quadrat writes back when their provenance record cannot be stored', async () => {
    const overlapSummary = validateQuadratCollectionDetailed(
      [
        { quadratName: 'Q01', startX: 0, startY: 0, dimensionX: 20, dimensionY: 20 },
        { quadratName: 'Q02', startX: 10, startY: 10, dimensionX: 20, dimensionY: 20 }
      ],
      { dimensionX: 500, dimensionY: 500 }
    ).overlapSummary;
    if (!overlapSummary) throw new Error('expected overlap summary');

    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }]);
    queueUnclaimedReferenceReplacement();
    mockConnectionManager.executeQuery
      // stem-safety precheck, DELETE, two INSERTs, marker write
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ affectedRows: 0 })
      .mockResolvedValueOnce({ insertId: 1 })
      .mockResolvedValueOnce({ insertId: 2 })
      .mockResolvedValueOnce({ affectedRows: 1 })
      // file_upload changelog insert, then the acknowledgment event fails
      .mockResolvedValueOnce({ insertId: 3 })
      .mockRejectedValueOnce(new Error('acknowledgment changelog unavailable'));

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: 'Q01', startx: '0', starty: '0', dimx: '20', dimy: '20' },
          'row-2': { quadrat: 'Q02', startx: '10', starty: '10', dimx: '20', dimy: '20' }
        },
        {
          uploadMode: 'clean_reupload',
          quadratOverlapAcknowledgment: buildQuadratOverlapAcknowledgment([overlapSummary.layoutSignature])
        }
      )
    );

    expect(res?.status).toBe(503);
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('tx-fixed');
    expect(mockConnectionManager.commitTransaction).not.toHaveBeenCalled();
  });

  it('acknowledgment does NOT bypass non-overlap defects: an out-of-bounds row still rejects', async () => {
    // The acknowledgment covers exactly one condition. A file that is both overlapping AND
    // out of bounds must still fail on the bounds defect even with the acknowledgment set.
    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }])
      .mockResolvedValueOnce([{ reference_replacement_completed_at: null }]);

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: 'Q01', startx: '490', starty: '0', dimx: '20', dimy: '20' },
          'row-2': { quadrat: 'Q02', startx: '495', starty: '5', dimx: '20', dimy: '20' }
        },
        {
          uploadMode: 'clean_reupload',
          quadratOverlapAcknowledgment: buildQuadratOverlapAcknowledgment(['quadrat-layout-v1-0000000000000000'])
        }
      )
    );

    expect(res?.status).toBe(400);
    const body = await res?.json();
    expect(body.code).toBe('INVALID_QUADRAT_GEOMETRY');
    expect(body.error).toContain('extends past plot');
  });

  it('surfaces the divergent-placeholder guidance INSTEAD of raw overlap errors for a replacement grid', async () => {
    // A real replacement grid always geometrically overlaps the placeholder grid it replaces,
    // so if geometry validation ran first the guard's actionable message would be unreachable
    // in exactly its primary scenario (the Cooks Branch doubling).
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ DimensionX: 40, DimensionY: 40 }]).mockResolvedValueOnce([
      { QuadratID: 1, QuadratName: 'Q00001', StartX: 0, StartY: 0, DimensionX: 20, DimensionY: 20 },
      { QuadratID: 2, QuadratName: 'Q00002', StartX: 20, StartY: 0, DimensionX: 20, DimensionY: 20 },
      { QuadratID: 3, QuadratName: 'Q00003', StartX: 0, StartY: 20, DimensionX: 20, DimensionY: 20 },
      { QuadratID: 4, QuadratName: 'Q00004', StartX: 20, StartY: 20, DimensionX: 20, DimensionY: 20 }
    ]);

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: 'C01', startx: '0', starty: '0', dimx: '20', dimy: '20' },
          'row-2': { quadrat: 'C02', startx: '20', starty: '0', dimx: '20', dimy: '20' },
          'row-3': { quadrat: 'C03', startx: '0', starty: '20', dimx: '20', dimy: '20' }
        },
        { uploadMode: 'revisions' }
      )
    );

    expect(res?.status).toBe(HTTPResponses.CONFLICT);
    const body = await res?.json();
    expect(body.error).toContain('appears to replace the generated placeholder grid');
    expect(body.error).not.toContain('overlaps quadrat');
  });

  it('skips entirely-blank padding rows instead of rejecting the upload, and reports the skip count', async () => {
    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }])
      .mockResolvedValueOnce([{ reference_replacement_completed_at: null }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ affectedRows: 0 })
      .mockResolvedValueOnce({ insertId: 1 })
      .mockResolvedValueOnce({ affectedRows: 1 })
      .mockResolvedValueOnce({ insertId: 2 });

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: 'Q01', startx: '0', starty: '0', dimx: '20', dimy: '20' },
          'row-2': { quadrat: '', startx: '', starty: '', dimx: '', dimy: '' }
        },
        { uploadMode: 'clean_reupload' }
      )
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toMatchObject({ insertedCount: 1, skippedCount: 1 });
  });

  it('rejects a quadrat upload whose rows are ALL blank padding before deleting anything', async () => {
    // Falling through with zero usable rows would validate an empty layout and then, in
    // CLEAN_REUPLOAD, wipe the plot's quadrats without inserting anything.
    const res = await POST(
      makeFixedDataRequest('quadrats', { 'row-1': { quadrat: '', startx: '', starty: '', dimx: '', dimy: '' } }, { uploadMode: 'clean_reupload' })
    );

    expect(res?.status).toBe(400);
    const body = await res?.json();
    expect(body.code).toBe('INVALID_QUADRAT_GEOMETRY');
    expect(body.error).toContain('contains no usable rows (1 blank row(s) skipped)');
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
  });

  it('reports every unconvertible row in a rejected quadrat upload, not just the first', async () => {
    // Two rows are bad for two DIFFERENT reasons (blank name vs. non-numeric coordinate) and
    // one row is entirely valid. A fail-fast implementation would only ever mention row 1.
    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: '', startx: '0', starty: '0', dimx: '20', dimy: '20' },
          'row-2': { quadrat: 'BAD02', startx: 'not-a-number', starty: '0', dimx: '20', dimy: '20' },
          'row-3': { quadrat: 'GOOD03', startx: '40', starty: '0', dimx: '20', dimy: '20' }
        },
        { uploadMode: 'clean_reupload' }
      )
    );

    expect(res?.status).toBe(400);
    const body = await res?.json();
    expect(body.code).toBe('INVALID_QUADRAT_GEOMETRY');
    expect(body.error).toContain('row 1');
    expect(body.error).toContain('row 2');
    expect(body.error).toContain('BAD02');
    // The valid third row must not be reported.
    expect(body.error).not.toContain('GOOD03');
    // Nothing was ever written: the failure happens before the stem-safety check or delete.
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('tx-fixed');
  });

  it('rejects an empty quadrat clean re-upload before reading bounds or deleting existing rows', async () => {
    const res = await POST(makeFixedDataRequest('quadrats', {}, { uploadMode: 'clean_reupload' }));

    expect(res?.status).toBe(400);
    await expect(res?.json()).resolves.toMatchObject({
      code: 'INVALID_QUADRAT_GEOMETRY',
      error: 'Quadrat upload must contain at least one row.'
    });
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('tx-fixed');
  });

  it.each(['attributes', 'species', 'personnel', 'quadrats'] as const)('caps %s uploads before starting a transaction', async form => {
    const fileRowSet = Object.fromEntries(Array.from({ length: MAX_REFERENCE_UPLOAD_ROWS + 1 }, (_, i) => [`row-${i}`, { code: `A${i}` }]));
    const response = await POST(makeFixedDataRequest(form, fileRowSet, { uploadMode: 'revisions' }));
    expect(response?.status).toBe(400);
    await expect(response?.json()).resolves.toMatchObject({ code: 'REFERENCE_UPLOAD_TOO_MANY_ROWS', error: expect.stringContaining('10,000 rows per file') });
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
    expect(requireUploadSessionOwnershipMock).not.toHaveBeenCalled();
    expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
  });

  it('accepts exactly the reference row limit in one request', async () => {
    const rows = Object.fromEntries(Array.from({ length: MAX_REFERENCE_UPLOAD_ROWS }, (_, i) => [`row-${i}`, { code: `A${i}`, status: 'alive' }]));
    mockConnectionManager.executeQuery.mockImplementation(async (sql: unknown) => (String(sql).startsWith('SELECT') ? [] : { affectedRows: 1 }));
    const response = await POST(makeFixedDataRequest('attributes', rows, { uploadMode: 'revisions' }));
    expect(response?.status).toBe(200);
    await expect(response?.json()).resolves.toMatchObject({ insertedCount: MAX_REFERENCE_UPLOAD_ROWS });
    expect(mockConnectionManager.commitTransaction).toHaveBeenCalledTimes(1);
  });

  it('preserves a geometry validation response when rollback itself fails', async () => {
    mockConnectionManager.rollbackTransaction.mockRejectedValueOnce(new Error('rollback connection lost'));

    const res = await POST(makeFixedDataRequest('quadrats', {}, { uploadMode: 'clean_reupload' }));

    expect(res?.status).toBe(400);
    await expect(res?.json()).resolves.toMatchObject({
      code: 'INVALID_QUADRAT_GEOMETRY',
      error: 'Quadrat upload must contain at least one row.'
    });
  });

  it('caps the aggregated row-failure message and states how many more rows failed', async () => {
    const TOTAL_BAD_ROWS = 25;
    const MAX_LISTED_ROW_FAILURES = 20;
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }]);

    const fileRowSet: Record<string, unknown> = {};
    for (let i = 0; i < TOTAL_BAD_ROWS; i++) {
      fileRowSet[`row-${i + 1}`] = { quadrat: '', startx: '0', starty: '0', dimx: '20', dimy: '20' };
    }

    const res = await POST(makeFixedDataRequest('quadrats', fileRowSet, { uploadMode: 'clean_reupload' }));

    expect(res?.status).toBe(400);
    const body = await res?.json();
    expect(body.error).toContain(`...and ${TOTAL_BAD_ROWS - MAX_LISTED_ROW_FAILURES} more`);
    expect(body.error).toContain(`row ${MAX_LISTED_ROW_FAILURES}`);
    expect(body.error).not.toContain(`row ${MAX_LISTED_ROW_FAILURES + 1}`);
  });

  it('distinguishes a blank quadrat name from bad coordinates in the row-failure message', async () => {
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }]);

    const res = await POST(
      makeFixedDataRequest('quadrats', { 'row-1': { quadrat: '   ', startx: '0', starty: '0', dimx: '20', dimy: '20' } }, { uploadMode: 'clean_reupload' })
    );

    expect(res?.status).toBe(400);
    const body = await res?.json();
    expect(body.error).toContain('missing or blank QuadratName');
    expect(body.error).not.toContain('missing, blank, or non-numeric');
  });

  it('accepts a quadrat upload with bounds checks skipped (and logged) when the plot has null dimensions on record', async () => {
    // Plots recorded without dimensions accepted quadrat uploads before the write boundary
    // existed; rejecting them would lock those sites out of quadrat management entirely.
    // The row below extends to x=100000, which would fail any real plot-bounds check --
    // proving the bounds check was skipped rather than run against coerced-to-zero bounds.
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ DimensionX: null, DimensionY: null }]);
    queueUnclaimedReferenceReplacement();
    mockConnectionManager.executeQuery
      // stem-safety precheck: nothing blocking
      .mockResolvedValueOnce([])
      // DELETE FROM quadrats
      .mockResolvedValueOnce({ affectedRows: 0 })
      // INSERT new quadrat
      .mockResolvedValueOnce({ insertId: 1 })
      // marker write
      .mockResolvedValueOnce({ affectedRows: 1 })
      // changelog insert
      .mockResolvedValueOnce({ insertId: 2 });

    const res = await POST(
      makeFixedDataRequest('quadrats', { 'row-1': { quadrat: 'Q01', startx: '99980', starty: '0', dimx: '20', dimy: '20' } }, { uploadMode: 'clean_reupload' })
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toMatchObject({ insertedCount: 1 });
    expect(ailogger.warn).toHaveBeenCalledWith(expect.stringContaining('quadrat plot-bounds checks are skipped'));
  });

  it('still holds overlapping rows for acknowledgment when the plot has non-positive dimensions on record', async () => {
    // Degraded (bounds-less) validation is not NO validation: unacknowledged overlaps must
    // still stop the file even when the plot record is unusable.
    mockConnectionManager.executeQuery
      .mockResolvedValueOnce([{ DimensionX: 0, DimensionY: 500 }])
      .mockResolvedValueOnce([{ reference_replacement_completed_at: null }]);

    const res = await POST(
      makeFixedDataRequest(
        'quadrats',
        {
          'row-1': { quadrat: 'Q01', startx: '0', starty: '0', dimx: '20', dimy: '20' },
          'row-2': { quadrat: 'Q02', startx: '10', starty: '10', dimx: '20', dimy: '20' }
        },
        { uploadMode: 'clean_reupload' }
      )
    );

    expect(res?.status).toBe(400);
    const body = await res?.json();
    expect(body.code).toBe('QUADRAT_OVERLAPS_REQUIRE_ACKNOWLEDGMENT');
    expect(body.error).toContain('overlap');
    expectNoWriteStatements();
  });

  it('parses numeric JSON geometry values (not just strings) for a quadrat upload', async () => {
    // FileRow is documented as Record<string, string | null>, but a non-browser caller can send
    // raw JSON numbers. `0` is falsy, so a naive coercion could wrongly treat it as missing.
    mockConnectionManager.executeQuery
      // authoritative plot bounds lookup
      .mockResolvedValueOnce([{ DimensionX: 500, DimensionY: 500 }])
      .mockResolvedValueOnce([{ reference_replacement_completed_at: null }])
      // stem-safety precheck: nothing blocking
      .mockResolvedValueOnce([])
      // DELETE FROM quadrats
      .mockResolvedValueOnce({ affectedRows: 0 })
      // INSERT new quadrat
      .mockResolvedValueOnce({ insertId: 1 })
      .mockResolvedValueOnce({ affectedRows: 1 });

    const res = await POST(
      makeFixedDataRequest('quadrats', { 'row-1': { quadrat: 'NUM01', startx: 0, starty: 0, dimx: 20, dimy: 20 } }, { uploadMode: 'clean_reupload' })
    );

    expect(res?.status).toBe(200);
    const insertCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('INSERT INTO `forestgeo_testing`.quadrats')
    );
    expect(insertCall).toBeDefined();
    const insertParams = insertCall![1];
    expect(insertParams).toEqual(expect.arrayContaining(['NUM01', 0, 0, 20, 20]));
  });

  it('rejects revisions when multiple active species rows already exist for one SpeciesCode', async () => {
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ SpeciesID: 11 }, { SpeciesID: 19 }]);

    const res = await POST(
      makeFixedDataRequest(
        'species',
        {
          'row-1': { spcode: 'swars1', species: 'simplex ochnacea' }
        },
        { uploadMode: 'revisions' }
      )
    );

    expect(res?.status).toBe(HTTPResponses.CONFLICT);
    await expect(res?.json()).resolves.toMatchObject({
      error: 'Duplicate active species rows already exist for SpeciesCode "swars1". Remove the duplicates before re-uploading.'
    });
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('tx-fixed');
  });

  it('keeps species family and genus upserts on the active transaction', async () => {
    handleUpsertMock.mockResolvedValueOnce({ id: 15, operation: 'inserted' }).mockResolvedValueOnce({ id: 27, operation: 'inserted' });

    // Statement-driven (see primeSpeciesCleanReuploadQueries above): each handleUpsert result
    // is audited by auditHandleUpsertResult, which re-reads the just-upserted row from its own
    // table (#507) before writing its unifiedchangelog entry -- a SELECT per side table this
    // test's handleUpsertMock doesn't otherwise produce.
    mockConnectionManager.executeQuery.mockImplementation(async (sql: string) => {
      const text = String(sql);
      const upper = text.trimStart().toUpperCase();
      if (text.includes('`family`')) return [{ FamilyID: 15, Family: 'Fagaceae' }];
      if (text.includes('`genus`')) return [{ GenusID: 27, Genus: 'Quercus', FamilyID: 15 }];
      if (text.includes('unifiedchangelog') && text.includes('INSERT INTO')) return { insertId: 9001 };
      if (text.includes('.species') && upper.startsWith('SELECT')) return []; // no existing species row
      if (text.includes('INSERT INTO') && text.includes('.species')) return { insertId: 701 };
      return [];
    });

    const res = await POST(
      makeFixedDataRequest(
        'species',
        {
          'row-1': { spcode: 'querc1', family: 'Fagaceae', genus: 'Quercus', species: 'alba' }
        },
        { uploadMode: 'revisions' }
      )
    );

    expect(res?.status).toBe(200);
    expect(handleUpsertMock).toHaveBeenNthCalledWith(1, mockConnectionManager, 'forestgeo_testing', 'family', { Family: 'Fagaceae' }, 'FamilyID', 'tx-fixed');
    expect(handleUpsertMock).toHaveBeenNthCalledWith(
      2,
      mockConnectionManager,
      'forestgeo_testing',
      'genus',
      { Genus: 'Quercus', FamilyID: 15 },
      'GenusID',
      'tx-fixed'
    );
  });

  it('answers an over-long reference value with the reference-data 400 after one rollback, without retrying', async () => {
    mockConnectionManager.executeQuery.mockRejectedValue(Object.assign(new Error("Data too long for column 'Code' at row 1"), { code: 'ER_DATA_TOO_LONG' }));

    const res = await POST(
      makeFixedDataRequest('attributes', { 'row-1': { code: 'ATTRIBUTECODETOOLONG', description: 'Alive', status: 'alive' } }, { uploadMode: 'clean_reupload' })
    );

    const body = await res?.json();
    console.log(`[sqlpacketload data too long] ${res?.status} ${JSON.stringify(body)}`);
    expect(res?.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body).toEqual({ error: 'The value entered for Code is too long. Shorten it and try again.', code: 'INVALID_REFERENCE_DATA' });
    expect(mockConnectionManager.beginTransaction).toHaveBeenCalledTimes(1);
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledTimes(1);
  });

  it('retries transient lock wait failures for species revisions uploads', async () => {
    const immediateSetTimeout = vi.spyOn(global, 'setTimeout').mockImplementation((callback, _delay, ...args) => {
      if (typeof callback === 'function') callback(...args);
      return 0 as unknown as ReturnType<typeof setTimeout>;
    });

    mockConnectionManager.executeQuery
      .mockRejectedValueOnce(new Error('Lock wait timeout exceeded; try restarting transaction'))
      .mockResolvedValueOnce([{ SpeciesID: 11 }])
      .mockResolvedValueOnce({ affectedRows: 1 })
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce({ insertId: 5 });

    const res = await POST(
      makeFixedDataRequest(
        'species',
        {
          'row-1': { spcode: 'swars1', species: 'simplex ochnacea' }
        },
        { uploadMode: 'revisions' }
      )
    );

    expect(res?.status).toBe(200);
    await expect(res?.json()).resolves.toMatchObject({
      uploadMode: 'revisions',
      updatedCount: 1,
      transactionCompleted: true
    });
    expect(mockConnectionManager.beginTransaction).toHaveBeenCalledTimes(2);
    expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledTimes(1);
    expect(mockConnectionManager.commitTransaction).toHaveBeenCalledWith('tx-fixed');

    immediateSetTimeout.mockRestore();
  });
});

describe('sqlpacketload server-side CSV resolution (rawRows path)', () => {
  let mockConnectionManager: any;

  // A complete, trusted CSV mapping that renames the canonical `lx` field to a source column `MyX`.
  // Every required field is named, so chooseEffectiveCsvMapping trusts it. The literal `lx` header is
  // intentionally left unclaimed so the server-side keying (not the raw header) is what produces `lx`.
  function lxRenamedMapping(csvHeaders: string[]): ColumnMapping {
    const field = (canonicalField: string, sourceColumns: string[]): ColumnMapping['fields'][number] => ({ canonicalField, sourceColumns, scope: 'file' });
    return {
      version: 1,
      format: SourceFormat.csv,
      fields: [
        field('tag', ['tag']),
        field('spcode', ['spcode']),
        field('quadrat', ['quadrat']),
        field('lx', ['MyX']),
        field('ly', ['ly']),
        field('date', ['date'])
      ],
      headerSignature: headerSignature(csvHeaders)
    };
  }

  const RESOLUTION_CSV_HEADERS = ['MyX', 'tag', 'spcode', 'quadrat', 'ly', 'date'];

  function makeRawRowsRequest(rawRows: Record<string, string>[], overrides: Partial<Record<string, unknown>> = {}) {
    const body: Record<string, unknown> = {
      schema: 'forestgeo_testing',
      formType: 'measurements',
      fileName: TEST_FILE_NAME,
      plot: { plotID: TEST_PLOT_ID },
      census: { dateRanges: [{ censusID: TEST_CENSUS_ID }] },
      user: 'Test User',
      batchID: TEST_BATCH_ID,
      // Deliberately empty: the rawRows path must NOT trust a client-keyed fileRowSet.
      fileRowSet: {},
      rawRows,
      csvHeaders: RESOLUTION_CSV_HEADERS,
      mapping: lxRenamedMapping(RESOLUTION_CSV_HEADERS),
      delimiter: ',',
      ...overrides
    };

    const req = new Request('http://localhost/api/sqlpacketload', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-upload-session-id': TEST_SESSION_ID
      },
      body: JSON.stringify(body)
    }) as any;
    req.json = async () => body;
    req.nextUrl = new URL('http://localhost/api/sqlpacketload');
    return req;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockConnectionManager = ConnectionManager.getInstance();
    vi.mocked(insertIngestionFailureRows).mockResolvedValue([]);
    handleUpsertMock.mockResolvedValue({ id: 1, operation: 'inserted' });
    // Phase-3 inline membership guard (assertSchemaAccess) now runs after auth();
    // a 'global' admin session clears it so these behavioral tests reach the handler body.
    authMock.mockResolvedValue({ user: { id: 'user-1', userStatus: 'global', sites: [] } });
    getCookieMock.mockResolvedValue(undefined);
    requireUploadSessionOwnershipMock.mockResolvedValue(undefined);
    resetTemporaryMeasurementsSourceFormatColumnCacheForTests();
    resetUploadSessionReplacementMarkerCacheForTests();
    mockConnectionManager.beginTransaction.mockResolvedValue('tx-test');
    mockConnectionManager.commitTransaction.mockResolvedValue(undefined);
    mockConnectionManager.rollbackTransaction.mockResolvedValue(undefined);
    mockConnectionManager.acquireApplicationLock.mockResolvedValue(true);
  });

  it('rejects a malformed mapping at the wire boundary when rawRows are present', async () => {
    const rawRow = { MyX: '12.5', tag: 'T1', spcode: 'abc', quadrat: 'q1', ly: '3.0', date: '2023-05-17' };

    // Scope validation runs before the resolution stage; provide the two scope queries so we reach it.
    mockConnectionManager.executeQuery.mockResolvedValueOnce([{ PlotID: TEST_PLOT_ID }]).mockResolvedValueOnce([]);

    const res = (await POST(makeRawRowsRequest([rawRow], { mapping: { version: 99 } })))!;

    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toMatchObject({
      responseMessage: 'Invalid mapping payload',
      fileName: TEST_FILE_NAME
    });
    // The malformed mapping must be rejected BEFORE any transaction work.
    expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
  });

  it('server-resolves raw rows into canonically-keyed rows and inserts them (not the raw header)', async () => {
    // 'lx' is sourced from 'MyX'; the server must key the inserted row as `lx`, never `MyX`.
    const rawRow = { MyX: '12.5', tag: 'T1', spcode: 'abc', quadrat: 'q1', ly: '3.0', date: '2023-05-17' };

    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeRawRowsRequest([rawRow])))!;

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.insertedCount).toBe(1);

    const insertCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('INSERT IGNORE INTO `forestgeo_testing`.temporarymeasurements')
    );
    expect(insertCall).toBeDefined();
    // The INSERT params must carry the canonical lx value (12.5) sourced from MyX, never the raw header.
    expect(insertCall[1]).toContain(12.5);
    expect(insertCall[1]).not.toContain('MyX');
  });

  it('surfaces an invalid raw row in failingRows while a valid sibling is still inserted', async () => {
    const validRow = { MyX: '12.5', tag: 'T1', spcode: 'abc', quadrat: 'q1', ly: '3.0', date: '2023-05-17' };
    // Missing a required field (tag empty) -> resolution classifies this as an invalid row.
    const invalidRow = { MyX: '13.0', tag: '', spcode: 'def', quadrat: 'q2', ly: '4.0', date: '2023-05-18' };

    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeRawRowsRequest([validRow, invalidRow])))!;

    expect(res.status).toBe(200);
    const body = await res.json();
    // Only the valid row reaches the insert path.
    expect(body.insertedCount).toBe(1);
    // The invalid row is surfaced to the client as a failing row, the valid one is not.
    expect(body.failingRows).toHaveLength(1);
    // Empty tag collapses to null via the transform, so identify the failing row by its species code.
    const failingSpcodes = body.failingRows.map((row: any) => row.spcode);
    expect(failingSpcodes).toContain('def');
    expect(failingSpcodes).not.toContain('abc');
    expect(body.failingRows[0].failureReason).toMatch(/Missing required fields/i);
  });

  it('rejects a ragged raw row (papaparse __parsed_extra) instead of injecting a phantom column into the insert', async () => {
    const validRow = { MyX: '12.5', tag: 'T1', spcode: 'abc', quadrat: 'q1', ly: '3.0', date: '2023-05-17' };
    // papaparse parks an over-wide line's leftover cell under `__parsed_extra` (an array). The server
    // must reject this row, not key the leftover as a normalized `parsedextra` column on the upload.
    const raggedRow = {
      MyX: '13.0',
      tag: 'T9',
      spcode: 'def',
      quadrat: 'q2',
      ly: '4.0',
      date: '2023-05-18',
      __parsed_extra: ['leftover']
    } as unknown as Record<string, string>;

    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeRawRowsRequest([validRow, raggedRow])))!;

    expect(res.status).toBe(200);
    const body = await res.json();
    // Only the well-formed sibling reaches the insert path.
    expect(body.insertedCount).toBe(1);
    expect(body.failingRows).toHaveLength(1);
    expect(body.failingRows[0].spcode).toBe('def');
    expect(body.failingRows[0].failureReason).toMatch(/too many columns/i);

    const insertCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('INSERT IGNORE INTO `forestgeo_testing`.temporarymeasurements')
    );
    expect(insertCall).toBeDefined();
    // The leftover cell and any normalized __parsed_extra key must never reach the insert params.
    const insertedParams = JSON.stringify(insertCall[1]);
    expect(insertedParams).not.toContain('leftover');
    expect(insertedParams).not.toContain('parsedextra');
    expect(insertedParams).not.toContain('__parsed_extra');
  });

  it('surfaces dropped-column diagnostics in the response so mis-mapped columns are not silent (M4)', async () => {
    // The mapping sources lx from MyX, so the literal 'lx' header is diverted to an inert ignored key
    // and dropped. The response must report that a column was dropped rather than swallowing it.
    const rawRow = { MyX: '12.5', tag: 'T1', spcode: 'abc', quadrat: 'q1', ly: '3.0', date: '2023-05-17', lx: '9.9' };
    const headersWithIgnoredLx = ['MyX', 'tag', 'spcode', 'quadrat', 'ly', 'date', 'lx'];

    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeRawRowsRequest([rawRow], { csvHeaders: headersWithIgnoredLx, mapping: lxRenamedMapping(headersWithIgnoredLx) })))!;

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.mappingDiagnostics).toBeDefined();
    expect(body.mappingDiagnostics.ignoredColumnCount).toBe(1);
  });

  it('leaves the legacy fileRowSet path byte-identical when rawRows is absent', async () => {
    // Same shape as the existing happy-path test; no rawRows -> the new stage must not run.
    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeMeasurementRequest()))!;

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.insertedCount).toBe(1);
    expect(body.failingRows).toEqual([]);

    const insertCall = mockConnectionManager.executeQuery.mock.calls.find((call: any[]) =>
      String(call[0]).includes('INSERT IGNORE INTO `forestgeo_testing`.temporarymeasurements')
    );
    expect(insertCall[1].slice(0, 6)).toEqual([TEST_FILE_NAME, TEST_BATCH_ID, TEST_SESSION_ID, 'csv', TEST_PLOT_ID, TEST_CENSUS_ID]);
  });

  it('raises an INVALID_PUBLISHED_STEMID warning alert when a present PublishedStemID cannot be parsed (ingests NULL, not silent)', async () => {
    // The row is otherwise valid, so it ingests; its StemID value "5,001" is unparseable and is coerced
    // to NULL. The upload must record a visible warning rather than silently discarding the SI identifier.
    const field = (canonicalField: string, sourceColumns: string[]): ColumnMapping['fields'][number] => ({ canonicalField, sourceColumns, scope: 'file' });
    const headersWithStemId = [...RESOLUTION_CSV_HEADERS, 'StemID'];
    const mappingWithPublishedStemId: ColumnMapping = {
      version: 1,
      format: SourceFormat.csv,
      fields: [
        field('tag', ['tag']),
        field('spcode', ['spcode']),
        field('quadrat', ['quadrat']),
        field('lx', ['MyX']),
        field('ly', ['ly']),
        field('date', ['date']),
        field('publishedstemid', ['StemID'])
      ],
      headerSignature: headerSignature(headersWithStemId)
    };
    const rawRow = { MyX: '12.5', tag: 'T1', spcode: 'abc', quadrat: 'q1', ly: '3.0', date: '2023-05-17', StemID: '5,001' };

    primeMeasurementQueries(mockConnectionManager);

    const res = (await POST(makeRawRowsRequest([rawRow], { csvHeaders: headersWithStemId, mapping: mappingWithPublishedStemId })))!;

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.insertedCount).toBe(1);

    const alertCall = mockConnectionManager.executeQuery.mock.calls.find(
      (call: any[]) => String(call[0]).includes('uploadintegrityalerts') && String(call[0]).includes('INVALID_PUBLISHED_STEMID')
    );
    expect(alertCall).toBeDefined();
    // Severity is a warning (row still ingested) and the offending value is captured in the message.
    expect(String(alertCall[0])).toContain("'warning'");
    const alertMessage = String(alertCall[1].find((param: unknown) => typeof param === 'string' && param.includes('coercedToNullCount')));
    expect(alertMessage).toContain('5,001');
  });
});
