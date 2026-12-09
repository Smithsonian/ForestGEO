import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HTTPResponses } from '@/config/macros';
// ========== Import the module under test AFTER mocks ==========
import { GET } from './route';
import { findUnknownSchemaResponse, unknownSchemaResponse } from '@/lib/schema-existence';
import { validateContextualValues } from '@/lib/contextvalidation';
import ConnectionManager from '@/lib/db/connectionmanager'; // ========== Helpers ==========

// ========== Hoisted spies (used by mocks below) ==========
// Hoisted so it is available inside the vi.mock factories, which run before the
// module imports. Mirrors HTTPResponses.INTERNAL_SERVER_ERROR (500).
const { mapDataSpy, getMapperSpy, INTERNAL_SERVER_ERROR_STATUS } = vi.hoisted(() => {
  const mapDataSpy = vi.fn((rows: any[]) => rows.map(r => ({ ...r, mapped: true })));
  const getMapperSpy = vi.fn(() => ({ mapData: mapDataSpy }));
  return { mapDataSpy, getMapperSpy, INTERNAL_SERVER_ERROR_STATUS: 500 };
});

// ========== Mocks (must come BEFORE importing the route) ==========

// Wrap ConnectionManager so getInstance() is guaranteed while preserving your setup singleton
vi.mock('@/lib/db/connectionmanager', async () => {
  const actual = await vi.importActual<any>('@/lib/db/connectionmanager').catch(() => ({}) as any);

  const candidate =
    (typeof actual?.getInstance === 'function' && actual.getInstance()) ||
    (actual?.default && typeof actual.default.getInstance === 'function' && actual.default.getInstance()) ||
    actual?.default ||
    actual;

  const instance = (candidate && typeof candidate.executeQuery === 'function' && typeof candidate.closeConnection === 'function' && candidate) || {
    executeQuery: vi.fn(async () => []),
    closeConnection: vi.fn(async () => {})
  };

  const getInstance = vi.fn(() => instance);

  return {
    ...actual,
    default: { ...(actual?.default ?? {}), getInstance },
    getInstance
  };
});

// These tests exercise the query-param FALLBACK branch of the route (schema via
// ?schema=, plotID/pcn via the options path segments). In the unit environment
// validateContextualValues fails (its getCookie server action is unavailable),
// which is exactly what drives the route into that fallback branch — so we mock
// it to deterministically return failure. The fallback now enforces per-site
// authz (auth() + assertSchemaAccess), so we run as a global admin to reach the
// SQL logic under test; the 403 path is covered by the changelog authz
// integration test. The `response` mirrors the real 500 the route surfaces when
// no schema can be resolved at all (the "schema missing" case below).
vi.mock('@/lib/contextvalidation', () => ({
  validateContextualValues: vi.fn(async () => ({
    success: false,
    response: new Response(JSON.stringify({ error: 'Failed to validate context' }), {
      status: INTERNAL_SERVER_ERROR_STATUS,
      headers: { 'content-type': 'application/json' }
    })
  }))
}));

vi.mock('@/auth', () => ({
  auth: vi.fn(async () => ({
    user: { email: 'changelog-test@forestgeo.test', userStatus: 'global', sites: [] }
  }))
}));

// MapperFactory mock (uses hoisted spies)
vi.mock('@/config/datamapper', () => ({
  default: { getMapper: getMapperSpy }
}));

// Logger (optional here; mocked to avoid real logging)
vi.mock('@/ailogger', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() }
}));

// ========== Helpers ==========
function makeProps(changelogType?: string, options?: string[]) {
  return { params: Promise.resolve({ changelogType: changelogType as any, options }) } as any;
}
function makeRequest(url: string) {
  const req: any = new Request(url);
  // The handler reads request.nextUrl.searchParams.get('schema')
  req.nextUrl = new URL(url);
  return req as any;
}

// ========== Tests ==========
describe('GET /api/changelog/overview/[changelogType]/[[...options]]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 500 if schema missing', async () => {
    const req = makeRequest('http://localhost/api'); // no ?schema=
    const res = await GET(req, makeProps('unifiedchangelog', ['1', '2']));
    expect(res.status).toBe(HTTPResponses.INTERNAL_SERVER_ERROR);
    const body = await res.json();
    expect(body.error).toMatch(/Failed to validate context|Failed to fetch changelog/i);
  });

  it('returns 404 UNKNOWN_SCHEMA from the fallback branch, after the access check, without touching the database', async () => {
    vi.mocked(findUnknownSchemaResponse).mockResolvedValueOnce(unknownSchemaResponse());
    const cm = (ConnectionManager as any).getInstance();
    const exec = vi.spyOn(cm, 'executeQuery');

    const res = await GET(makeRequest('http://localhost/api?schema=forestgeo_nope'), makeProps('unifiedchangelog', ['42', '7']));
    const body = await res.json();
    console.log(`[changelog unknown schema] status=${res.status} body=${JSON.stringify(body)} queries=${exec.mock.calls.length}`);

    expect(res.status).toBe(HTTPResponses.NOT_FOUND);
    expect(body.code).toBe('UNKNOWN_SCHEMA');
    expect(findUnknownSchemaResponse).toHaveBeenCalledWith('forestgeo_nope', 'changelog/overview');
    expect(exec).not.toHaveBeenCalled();
  });

  it('keeps the 404 when the context validation itself failed with 404 and the route fell through to its fallback', async () => {
    vi.mocked(validateContextualValues).mockResolvedValueOnce({ success: false, response: unknownSchemaResponse() });
    vi.mocked(findUnknownSchemaResponse).mockResolvedValueOnce(unknownSchemaResponse());

    const res = await GET(makeRequest('http://localhost/api?schema=forestgeo_nope'), makeProps('unifiedchangelog', ['42', '7']));

    expect(res.status).toBe(HTTPResponses.NOT_FOUND);
    expect((await res.json()).code).toBe('UNKNOWN_SCHEMA');
  });

  it('returns 404 UNKNOWN_SCHEMA when the context validation succeeded for a schema that is gone by the time of the query', async () => {
    vi.mocked(validateContextualValues).mockResolvedValueOnce({ success: true, values: { schema: 'forestgeo_nope', plotID: 42 } });
    vi.mocked(findUnknownSchemaResponse).mockResolvedValueOnce(unknownSchemaResponse());

    const res = await GET(makeRequest('http://localhost/api?schema=forestgeo_nope'), makeProps('unifiedchangelog', ['42', '7']));

    expect(res.status).toBe(HTTPResponses.NOT_FOUND);
  });

  it('returns 400 if changelogType missing', async () => {
    const req = makeRequest('http://localhost/api?schema=forestgeo_testschema');
    const res = await GET(req, makeProps(undefined as any, ['1', '2']));
    expect(res.status).toBe(HTTPResponses.BAD_REQUEST);
    const body = await res.json();
    expect(body.error).toMatch(/changelogType.*required/i);
  });

  it('returns 400 if options missing', async () => {
    const req = makeRequest('http://localhost/api?schema=forestgeo_testschema');
    const res = await GET(req, makeProps('unifiedchangelog', undefined as any));
    expect(res.status).toBe(HTTPResponses.BAD_REQUEST);
    const body = await res.json();
    expect(body.error).toMatch(/Missing plot.*census/i);
  });

  it('returns 400 if options length !== 2', async () => {
    const req = makeRequest('http://localhost/api?schema=forestgeo_testschema');
    const res = await GET(req, makeProps('unifiedchangelog', ['1']));
    expect(res.status).toBe(HTTPResponses.BAD_REQUEST);
    const body = await res.json();
    expect(body.error).toMatch(/Missing plot.*census/i);
  });

  it('unifiedchangelog: 200 with mapped results; builds expected SQL; closes connection', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const exec = vi.spyOn(cm, 'executeQuery').mockResolvedValueOnce([
      { ChangeID: 1, PlotID: 42, CensusID: 7 },
      { ChangeID: 2, PlotID: null, CensusID: null }
    ]);
    const close = vi.spyOn(cm, 'closeConnection').mockResolvedValueOnce(undefined);

    const req = makeRequest('http://localhost/api?schema=forestgeo_testschema');
    const res = await GET(req, makeProps('unifiedchangelog', ['42', '7']));

    expect(res.status).toBe(HTTPResponses.OK);

    const body = await res.json();
    expect(body).toEqual([
      { ChangeID: 1, PlotID: 42, CensusID: 7, mapped: true },
      { ChangeID: 2, PlotID: null, CensusID: null, mapped: true }
    ]);

    // SQL + params sanity
    expect(exec).toHaveBeenCalledTimes(1);
    const [sql, params] = exec.mock.calls[0];
    // safeFormatQuery backtick-quotes the schema identifier for injection safety.
    expect(String(sql)).toMatch(/SELECT \* FROM `forestgeo_testschema`\.unifiedchangelog/i);
    expect(String(sql)).toMatch(/WHERE \(PlotID = \? OR PlotID IS NULL\)/i);
    expect(String(sql)).toMatch(/ORDER BY ChangeTimestamp DESC\s+LIMIT 5;?/i);
    expect(params).toEqual([42, 42, 7]); // plotID, plotID, pcn

    // mapper used
    expect(getMapperSpy).toHaveBeenCalledWith('unifiedchangelog');
    expect(mapDataSpy).toHaveBeenCalled();

    expect(close).toHaveBeenCalledTimes(1);
  });

  it('unifiedchangelog: 200 with empty body when no rows; mapper not called; closes connection', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const _exec = vi.spyOn(cm, 'executeQuery').mockResolvedValueOnce([]);
    const close = vi.spyOn(cm, 'closeConnection').mockResolvedValueOnce(undefined);

    const req = makeRequest('http://localhost/api?schema=forestgeo_testschema');
    const res = await GET(req, makeProps('unifiedchangelog', ['10', '3']));

    expect(res.status).toBe(HTTPResponses.OK);
    // When NextResponse is created with `null` body, text() is empty
    const text = await res.text();
    expect(text).toBe('');

    expect(getMapperSpy).not.toHaveBeenCalled();
    expect(mapDataSpy).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('validationchangelog: 200 with mapped results; uses correct table; closes connection', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const exec = vi.spyOn(cm, 'executeQuery').mockResolvedValueOnce([{ RunID: 1 }, { RunID: 2 }]);
    const close = vi.spyOn(cm, 'closeConnection').mockResolvedValueOnce(undefined);

    const req = makeRequest('http://localhost/api?schema=forestgeo_testschema');
    const res = await GET(req, makeProps('validationchangelog', ['42', '7']));

    expect(res.status).toBe(HTTPResponses.OK);
    const body = await res.json();
    expect(body).toEqual([
      { RunID: 1, mapped: true },
      { RunID: 2, mapped: true }
    ]);

    const [sql, params] = exec.mock.calls[0];
    // safeFormatQuery backtick-quotes the schema identifier for injection safety.
    expect(String(sql)).toMatch(/FROM `forestgeo_testschema`\.validationchangelog/i);
    expect(String(sql)).toMatch(/ORDER BY RunDateTime DESC LIMIT 5;?/i);
    // The route still passes params array even if not used in the SQL
    expect(params).toEqual([42, 42, 7]);

    expect(getMapperSpy).toHaveBeenCalledWith('validationchangelog');
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('returns 500 on SQL errors and still closes connection', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const exec = vi.spyOn(cm, 'executeQuery').mockRejectedValueOnce(new Error('boom'));
    const close = vi.spyOn(cm, 'closeConnection').mockResolvedValueOnce(undefined);

    const req = makeRequest('http://localhost/api?schema=forestgeo_testschema');
    const res = await GET(req, makeProps('unifiedchangelog', ['1', '2']));

    expect(res.status).toBe(HTTPResponses.INTERNAL_SERVER_ERROR);
    const body = await res.json();
    expect(body.error).toMatch(/Failed to fetch changelog/i);

    expect(exec).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
