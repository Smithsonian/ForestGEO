import { beforeEach, describe, expect, it, vi } from 'vitest';
import { POST } from './route';
import ConnectionManager from '@/lib/db/connectionmanager';
import { HTTPResponses } from '@/config/macros';
import { UTF8_BYTE_ORDER_MARK } from '@/config/csvexport';
import ailogger from '@/ailogger';
import { ERROR_EXPLORER_STATEMENT_LABELS, readStatementLabel, SQL_FALSE, SQL_TRUE } from '@/app/api/errors/explorer/errorsetsql';

const ROUTE_CONTEXT = { params: Promise.resolve({}) };
const EXPORT_CSV_HEADER =
  'CoreMeasurementID,TreeTag,StemTag,SpeciesCode,QuadratName,MeasurementDate,MeasuredDBH,MeasuredHOM,ErrorSource,ErrorCode,ErrorMessage,PriorCensusID,PriorDBH,PriorHOM,HOMChanged';
/** U+FEFF encoded as UTF-8, written out so a wrong mark in the route cannot also pass here. */
const UTF8_BYTE_ORDER_MARK_BYTES = [0xef, 0xbb, 0xbf];

// Route is wrapped by withRouteAuthz, so auth() runs before the handler.
// A 'global' admin passes the per-site access gate.
vi.mock('@/auth', () => ({
  auth: vi.fn(async () => ({ user: { userStatus: 'global', sites: [] } }))
}));

vi.mock('@/ailogger', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), event: vi.fn(), metric: vi.fn() }
}));

vi.mock('@/lib/db/connectionmanager', async () => {
  const actual = await vi.importActual<any>('@/lib/db/connectionmanager').catch(() => ({}));
  const instance = {
    beginTransaction: vi.fn(async () => 'tx-1'),
    executeQuery: vi.fn(async () => []),
    commitTransaction: vi.fn(async () => {}),
    rollbackTransaction: vi.fn(async () => {}),
    closeConnection: vi.fn(async () => {})
  };
  const getInstance = vi.fn(() => instance);
  return {
    ...actual,
    default: { ...(actual?.default ?? {}), getInstance },
    getInstance
  };
});

function buildRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/errors/explorer/export', {
    method: 'POST',
    body: JSON.stringify(body)
  }) as any;
}

function baseFilters() {
  return {
    source: 'all',
    exactMessages: [],
    affectedFields: [],
    contradictionOnly: false,
    contradictionTypes: [],
    quickSearch: ''
  };
}

function baseRawRow(overrides: Record<string, unknown>) {
  return {
    CoreMeasurementID: 101,
    PlotID: 5,
    CensusID: 7,
    QuadratID: 1,
    TreeID: 11,
    StemGUID: 21,
    CoreStemGUID: 21,
    SpeciesID: 31,
    TreeTag: 'TREE-1',
    StemTag: 'A',
    SpeciesName: 'Species 1',
    SubspeciesName: null,
    SpeciesCode: 'SP1',
    QuadratName: 'Q1',
    StemLocalX: 10,
    StemLocalY: 20,
    MeasurementDate: '2026-01-01',
    MeasuredDBH: 5.1,
    MeasuredHOM: 1.3,
    IsValidated: false,
    MeasurementDescription: 'row 101',
    Attributes: null,
    RawCodes: null,
    UserDefinedFields: null,
    UploadFileID: 'file-1',
    UploadBatchID: 'batch-1',
    ValidationCriteria: '',
    ProcedureName: '',
    ...overrides
  };
}

/** Answers each statement by its label, as the real database would: the scope raw rows carry the two contradiction flags, nothing else is expected. */
function answerScopeRawRows(cm: { executeQuery: ReturnType<typeof vi.fn> }, rawRows: Record<string, unknown>[]) {
  cm.executeQuery.mockImplementation(async (sql: string) => {
    const label = readStatementLabel(sql);
    if (label === ERROR_EXPLORER_STATEMENT_LABELS.scopeRawRows) {
      return rawRows.map(rawRow => ({ HasDuplicate: SQL_FALSE, HasSameBatch: SQL_FALSE, ...rawRow }));
    }
    throw new Error(`Unexpected statement in test: ${label}`);
  });
  return cm.executeQuery;
}

async function readCsvLines(response: Response): Promise<string[]> {
  const text = await response.text();
  return text.split('\r\n').filter(line => line.length > 0);
}

describe('POST /api/errors/explorer/export', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const cm = (ConnectionManager as any).getInstance();
    cm.executeQuery = vi.fn(async () => []);
    cm.closeConnection = vi.fn(async () => undefined);
  });

  it('exports one CSV row per error occurrence, not per measurement', async () => {
    const cm = (ConnectionManager as any).getInstance();
    answerScopeRawRows(cm, [
      // Measurement 101 carries three unresolved errors: two DBH-change
      // validations (each with its own prior-census snapshot) plus one
      // ingestion error with no comparison context.
      baseRawRow({
        ErrorSource: 'validation',
        ErrorCode: '1',
        DisplayMessage: 'DBH change exceeds threshold',
        PriorCensusID: 6,
        PriorDBH: '10.50',
        PriorHOM: '1.30'
      }),
      baseRawRow({
        ErrorSource: 'validation',
        ErrorCode: '2',
        DisplayMessage: 'DBH change flagged for review',
        PriorCensusID: 6,
        PriorDBH: '11.20',
        PriorHOM: '1.30'
      }),
      baseRawRow({
        ErrorSource: 'ingestion',
        ErrorCode: 'NEGATIVE_DBH',
        DisplayMessage: 'Measured DBH is negative',
        PriorCensusID: null,
        PriorDBH: null,
        PriorHOM: null
      })
    ]);

    const response = await POST(
      buildRequest({
        schema: 'forestgeo_testing',
        plotID: 5,
        censusID: 7,
        filters: baseFilters()
      }),
      ROUTE_CONTEXT
    );

    expect(response.status).toBe(HTTPResponses.OK);
    const lines = await readCsvLines(response);
    expect(lines[0]).toBe(EXPORT_CSV_HEADER);
    // header + 3 occurrence rows, all for the same CoreMeasurementID.
    expect(lines).toHaveLength(4);
    lines.slice(1).forEach(line => expect(line.startsWith('101,')).toBe(true));
  });

  it('preserves distinct prior-census contexts for the same CoreMeasurementID', async () => {
    const cm = (ConnectionManager as any).getInstance();
    answerScopeRawRows(cm, [
      baseRawRow({
        ErrorSource: 'validation',
        ErrorCode: '1',
        DisplayMessage: 'DBH change exceeds threshold',
        PriorCensusID: 6,
        PriorDBH: '10.50',
        PriorHOM: '1.30'
      }),
      baseRawRow({
        ErrorSource: 'validation',
        ErrorCode: '2',
        DisplayMessage: 'DBH change flagged for review',
        PriorCensusID: 6,
        PriorDBH: '11.20',
        PriorHOM: '1.30'
      })
    ]);

    const response = await POST(
      buildRequest({
        schema: 'forestgeo_testing',
        plotID: 5,
        censusID: 7,
        filters: baseFilters()
      }),
      ROUTE_CONTEXT
    );

    const lines = await readCsvLines(response);
    const dataLines = lines.slice(1);
    expect(dataLines).toHaveLength(2);
    expect(dataLines.every(line => line.startsWith('101,'))).toBe(true);
    const priorDbhValues = dataLines.map(line => line.split(',').at(12));
    expect(priorDbhValues).toEqual(expect.arrayContaining(['10.5', '11.2']));
    expect(new Set(priorDbhValues).size).toBe(2);
  });

  it('exports every filtered occurrence across many measurements, with no pagination slice', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const measurementCount = 150;
    const rawRows = Array.from({ length: measurementCount }, (_, index) =>
      baseRawRow({
        CoreMeasurementID: 1000 + index,
        TreeTag: `TREE-${index}`,
        ErrorSource: 'ingestion',
        ErrorCode: 'NEGATIVE_DBH',
        DisplayMessage: 'Measured DBH is negative',
        PriorCensusID: null,
        PriorDBH: null,
        PriorHOM: null
      })
    );
    answerScopeRawRows(cm, rawRows);

    const response = await POST(
      buildRequest({
        schema: 'forestgeo_testing',
        plotID: 5,
        censusID: 7,
        filters: baseFilters()
      }),
      ROUTE_CONTEXT
    );

    expect(response.status).toBe(HTTPResponses.OK);
    const lines = await readCsvLines(response);
    expect(lines).toHaveLength(measurementCount + 1);
  });

  it('exports only the rows the SQL flagged when contradictions are requested, from one scope statement and no member-group statements', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const flaggedMeasurementID = 202;
    const unflaggedMeasurementID = 201;
    const executeQuery = answerScopeRawRows(cm, [
      baseRawRow({
        CoreMeasurementID: unflaggedMeasurementID,
        ErrorSource: 'ingestion',
        ErrorCode: 'NEGATIVE_DBH',
        DisplayMessage: 'Measured DBH is negative'
      }),
      baseRawRow({
        CoreMeasurementID: flaggedMeasurementID,
        HasDuplicate: SQL_TRUE,
        ErrorSource: 'ingestion',
        ErrorCode: 'NEGATIVE_DBH',
        DisplayMessage: 'Measured DBH is negative'
      })
    ]);

    const response = await POST(
      buildRequest({ schema: 'forestgeo_testing', plotID: 5, censusID: 7, filters: { ...baseFilters(), contradictionOnly: true } }),
      ROUTE_CONTEXT
    );

    expect(response.status).toBe(HTTPResponses.OK);
    const dataLines = (await readCsvLines(response)).slice(1);
    console.log(`[export] contradiction-only data lines: ${JSON.stringify(dataLines)}`);
    expect(dataLines).toHaveLength(1);
    expect(dataLines[0].startsWith(`${flaggedMeasurementID},`)).toBe(true);
    expect(executeQuery.mock.calls.map(([sql]) => readStatementLabel(sql as string))).toEqual([ERROR_EXPLORER_STATEMENT_LABELS.scopeRawRows]);
  });

  it('scopes the download filename to the schema, plot, and census', async () => {
    const cm = (ConnectionManager as any).getInstance();
    answerScopeRawRows(cm, []);

    const response = await POST(
      buildRequest({
        schema: 'forestgeo_testing',
        plotID: 5,
        censusID: 7,
        filters: baseFilters()
      }),
      ROUTE_CONTEXT
    );

    expect(response.status).toBe(HTTPResponses.OK);
    expect(response.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    const disposition = response.headers.get('Content-Disposition') ?? '';
    expect(disposition).toContain('attachment; filename="errors-forestgeo_testing-plot5-census7-');
    expect(disposition).toContain('.csv"');
  });

  it('starts the file with exactly one UTF-8 byte-order mark, so Excel opened by double-click reads it as UTF-8', async () => {
    const cm = (ConnectionManager as any).getInstance();
    answerScopeRawRows(cm, [baseRawRow({ ErrorSource: 'ingestion', ErrorCode: 'NEGATIVE_DBH', DisplayMessage: 'Measured DBH is negative' })]);

    const response = await POST(buildRequest({ schema: 'forestgeo_testing', plotID: 5, censusID: 7, filters: baseFilters() }), ROUTE_CONTEXT);

    expect(response.status).toBe(HTTPResponses.OK);
    // Response.text() drops a leading byte-order mark, so only the raw bytes show whether one was sent.
    const bytes = new Uint8Array(await response.arrayBuffer());
    const bodyKeepingMark = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    const leadingBytes = [...bytes.subarray(0, UTF8_BYTE_ORDER_MARK_BYTES.length)];
    expect(leadingBytes, `first bytes: ${leadingBytes.map(byte => byte.toString(16)).join(' ')}`).toEqual(UTF8_BYTE_ORDER_MARK_BYTES);
    expect(
      bodyKeepingMark.startsWith(`${UTF8_BYTE_ORDER_MARK}${EXPORT_CSV_HEADER}`),
      `the header follows one mark directly; body starts ${JSON.stringify(bodyKeepingMark.slice(0, 40))}`
    ).toBe(true);
  });

  it('exports one error type and names the file after its source and code, reduced to filename-safe characters', async () => {
    const REQUESTED_CODE = 'BAD"CODE/1';
    const FILENAME_SAFE_CODE = 'BAD_CODE_1';
    const cm = (ConnectionManager as any).getInstance();
    vi.spyOn(cm, 'executeQuery')
      .mockResolvedValueOnce([
        baseRawRow({ ErrorSource: 'ingestion', ErrorCode: REQUESTED_CODE, DisplayMessage: 'Requested type' }),
        baseRawRow({ ErrorSource: 'validation', ErrorCode: '2', DisplayMessage: 'Another type on the same measurement' }),
        baseRawRow({ CoreMeasurementID: 102, ErrorSource: 'validation', ErrorCode: '2', DisplayMessage: 'Another type on the same measurement' })
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);

    const response = await POST(
      buildRequest({
        schema: 'forestgeo_testing',
        plotID: 5,
        censusID: 7,
        filters: baseFilters(),
        errorType: { source: 'ingestion', code: REQUESTED_CODE, message: 'Requested type' }
      }),
      ROUTE_CONTEXT
    );

    expect(response.status).toBe(HTTPResponses.OK);
    const disposition = response.headers.get('Content-Disposition') ?? '';
    const lines = await readCsvLines(response);
    console.log('[view-errors export one type]', JSON.stringify({ disposition, lines }));
    expect(disposition).toContain(`attachment; filename="errors-forestgeo_testing-plot5-census7-ingestion-${FILENAME_SAFE_CODE}-`);
    expect(disposition).toMatch(/\.csv"$/);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain('Requested type');
    expect(lines[1]).not.toContain('Another type');
  });

  it('rejects an invalid schema before ever querying the database', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const querySpy = vi.spyOn(cm, 'executeQuery');

    const response = await POST(
      buildRequest({
        schema: 'not a real schema',
        plotID: 5,
        censusID: 7,
        filters: baseFilters()
      }),
      ROUTE_CONTEXT
    );

    expect(response.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(querySpy).not.toHaveBeenCalled();
  });

  it('rejects a request missing plotID or censusID', async () => {
    const missingPlot = await POST(buildRequest({ schema: 'forestgeo_testing', censusID: 7, filters: baseFilters() }), ROUTE_CONTEXT);
    expect(missingPlot.status).toBe(HTTPResponses.INVALID_REQUEST);

    const missingCensus = await POST(buildRequest({ schema: 'forestgeo_testing', plotID: 5, filters: baseFilters() }), ROUTE_CONTEXT);
    expect(missingCensus.status).toBe(HTTPResponses.INVALID_REQUEST);
  });

  it('rejects malformed and oversized census lists before querying', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const malformed = await POST(buildRequest({ schema: 'forestgeo_testing', plotID: 5, censusID: 7, censusIDs: '7', filters: baseFilters() }), ROUTE_CONTEXT);
    expect(malformed.status).toBe(HTTPResponses.INVALID_REQUEST);

    const oversized = await POST(
      buildRequest({ schema: 'forestgeo_testing', plotID: 5, censusID: 7, censusIDs: Array.from({ length: 26 }, (_, i) => i + 1), filters: baseFilters() }),
      ROUTE_CONTEXT
    );
    expect(oversized.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(cm.executeQuery).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON as a client error', async () => {
    const response = await POST(
      new Request('http://localhost/api/errors/explorer/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{not-json'
      }) as any,
      ROUTE_CONTEXT
    );
    expect(response.status).toBe(HTTPResponses.INVALID_REQUEST);
  });

  it('escapes spreadsheet formulas in user-controlled CSV fields', async () => {
    const cm = (ConnectionManager as any).getInstance();
    answerScopeRawRows(cm, [baseRawRow({ ErrorSource: 'ingestion', ErrorCode: 'SQL_EXCEPTION', DisplayMessage: '=HYPERLINK("https://example.invalid")' })]);

    const response = await POST(buildRequest({ schema: 'forestgeo_testing', plotID: 5, censusID: 7, filters: baseFilters() }), ROUTE_CONTEXT);
    expect(response.status).toBe(HTTPResponses.OK);
    expect(await response.text()).toContain(`'=HYPERLINK`);
  });

  it('returns a stable error and preserves it when connection cleanup also fails', async () => {
    const cm = (ConnectionManager as any).getInstance();
    cm.executeQuery.mockRejectedValueOnce(new Error('mysql host secret:3306'));
    cm.closeConnection.mockRejectedValueOnce(new Error('pool shutdown failed'));

    const response = await POST(buildRequest({ schema: 'forestgeo_testing', plotID: 5, censusID: 7, filters: baseFilters() }), ROUTE_CONTEXT);
    expect(response.status).toBe(HTTPResponses.INTERNAL_SERVER_ERROR);
    await expect(response.json()).resolves.toEqual({ error: 'Unable to export errors', code: 'ERROR_EXPORT_FAILED' });
    expect(vi.mocked(ailogger.error)).toHaveBeenCalledTimes(2);
  });

  it('emits export telemetry with census, row, duration, and byte counts', async () => {
    const response = await POST(
      buildRequest({ schema: 'forestgeo_testing', plotID: 5, censusID: 7, censusIDs: [6, 7], filters: baseFilters() }),
      ROUTE_CONTEXT
    );
    expect(response.status).toBe(HTTPResponses.OK);
    const sentByteCount = (await response.arrayBuffer()).byteLength;
    expect(vi.mocked(ailogger.event)).toHaveBeenCalledWith(
      'ErrorExplorerCsvExported',
      expect.objectContaining({ censusCount: 2, rowCount: 0, durationMs: expect.any(Number), outputBytes: sentByteCount })
    );
  });
});
