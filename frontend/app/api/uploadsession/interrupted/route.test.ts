import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HTTPResponses } from '@/config/macros';
import ailogger from '@/ailogger';
import { INTERRUPTED_UPLOAD_STATUS } from '@/lib/uploads/interrupted-upload-result';
import { GET } from './route';

vi.mock('@/ailogger', () => ({
  default: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn()
  }
}));

const EMPTY_CONTEXT = { params: Promise.resolve({}) };
function callGet(request: any) {
  return GET(request, EMPTY_CONTEXT);
}

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  findInterruptedUpload: vi.fn(),
  executeQuery: vi.fn(),
  closeConnection: vi.fn(async () => undefined)
}));

vi.mock('@/auth', () => ({
  auth: mocks.auth
}));

vi.mock('@/lib/db/connectionmanager', () => ({
  default: {
    getInstance: () => ({
      executeQuery: mocks.executeQuery,
      closeConnection: mocks.closeConnection
    })
  }
}));

vi.mock('@/lib/uploads/interrupted-upload', () => ({
  findInterruptedUpload: mocks.findInterruptedUpload
}));

const AUTHORIZED_SCHEMA = 'forestgeo_testing';
const OTHER_SCHEMA = 'forestgeo_other';
const PLOT_ID = 22;
const CENSUS_ID = 32;
const SESSION_ID = 'upload_mj3k2_abc';

const session = {
  user: {
    email: 'mason@example.com',
    name: 'Mason',
    userStatus: 'field crew',
    sites: [{ schemaName: AUTHORIZED_SCHEMA }]
  }
};

function makeRequest(query: string) {
  const url = new URL(`http://localhost/api/uploadsession/interrupted${query}`);
  const req = new Request(url.toString()) as any;
  req.nextUrl = url;
  return req;
}

function scopeQuery(schema = AUTHORIZED_SCHEMA, plotID: string | number = PLOT_ID, censusID: string | number = CENSUS_ID) {
  return `?schema=${schema}&plotID=${plotID}&censusID=${censusID}`;
}

describe('GET /api/uploadsession/interrupted', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue(session);
    mocks.findInterruptedUpload.mockResolvedValue({ status: INTERRUPTED_UPLOAD_STATUS.none });
    mocks.closeConnection.mockResolvedValue(undefined);
  });

  it('returns 401 when the request is unauthenticated, without reading anything', async () => {
    mocks.auth.mockResolvedValue(null);
    const response = await callGet(makeRequest(scopeQuery()));
    expect(response.status).toBe(HTTPResponses.UNAUTHORIZED);
    expect(mocks.findInterruptedUpload).not.toHaveBeenCalled();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it('returns 403 for a schema outside the signed-in user sites and runs no SQL', async () => {
    const response = await callGet(makeRequest(scopeQuery(OTHER_SCHEMA)));
    console.log('[out of scope]', response.status, await response.clone().text());
    expect(response.status).toBe(HTTPResponses.FORBIDDEN);
    expect(mocks.findInterruptedUpload).not.toHaveBeenCalled();
    expect(mocks.executeQuery).not.toHaveBeenCalled();
  });

  it('returns 400 when the schema is missing or not a schema name', async () => {
    const missing = await callGet(makeRequest(`?plotID=${PLOT_ID}&censusID=${CENSUS_ID}`));
    const malformed = await callGet(makeRequest(scopeQuery('not a schema')));
    expect([missing.status, malformed.status]).toEqual([HTTPResponses.BAD_REQUEST, HTTPResponses.BAD_REQUEST]);
    expect(mocks.findInterruptedUpload).not.toHaveBeenCalled();
  });

  it.each([['0'], ['-1'], ['1.5'], ['abc'], ['']])('returns 400 for a plotID that is not a positive integer (%s)', async rawPlotID => {
    const response = await callGet(makeRequest(scopeQuery(AUTHORIZED_SCHEMA, rawPlotID)));
    expect(response.status).toBe(HTTPResponses.BAD_REQUEST);
    expect(mocks.findInterruptedUpload).not.toHaveBeenCalled();
  });

  it.each([['0'], ['-1'], ['1.5'], ['abc'], ['']])('returns 400 for a censusID that is not a positive integer (%s)', async rawCensusID => {
    const response = await callGet(makeRequest(scopeQuery(AUTHORIZED_SCHEMA, PLOT_ID, rawCensusID)));
    expect(response.status).toBe(HTTPResponses.BAD_REQUEST);
    expect(mocks.findInterruptedUpload).not.toHaveBeenCalled();
  });

  it('returns 400 when plotID or censusID is absent', async () => {
    const noPlot = await callGet(makeRequest(`?schema=${AUTHORIZED_SCHEMA}&censusID=${CENSUS_ID}`));
    const noCensus = await callGet(makeRequest(`?schema=${AUTHORIZED_SCHEMA}&plotID=${PLOT_ID}`));
    expect([noPlot.status, noCensus.status]).toEqual([HTTPResponses.BAD_REQUEST, HTTPResponses.BAD_REQUEST]);
  });

  it('asks for the requested schema, plot and census and returns the answer uncached', async () => {
    mocks.findInterruptedUpload.mockResolvedValue({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: SESSION_ID, censusMayBeIncomplete: true });
    const response = await callGet(makeRequest(scopeQuery()));
    const body = await response.json();
    console.log('[interrupted answer]', response.status, JSON.stringify(body), response.headers.get('Cache-Control'));

    expect(response.status).toBe(HTTPResponses.OK);
    expect(body).toEqual({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: SESSION_ID, censusMayBeIncomplete: true });
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.findInterruptedUpload).toHaveBeenCalledWith(expect.anything(), AUTHORIZED_SCHEMA, PLOT_ID, CENSUS_ID);
    expect(mocks.closeConnection).toHaveBeenCalled();
  });

  it.each([{ status: INTERRUPTED_UPLOAD_STATUS.none }, { status: INTERRUPTED_UPLOAD_STATUS.inProgress }])('relays the answer %j unchanged', async answer => {
    mocks.findInterruptedUpload.mockResolvedValue(answer);
    const response = await callGet(makeRequest(scopeQuery()));
    expect(response.status).toBe(HTTPResponses.OK);
    await expect(response.json()).resolves.toEqual(answer);
  });

  it('answers 500 with a generic body that leaks no SQL, schema or error text, and logs the real error', async () => {
    mocks.findInterruptedUpload.mockRejectedValue(new Error(`Table '${AUTHORIZED_SCHEMA}.upload_sessions' crashed; SELECT session_id FROM upload_sessions`));
    const response = await callGet(makeRequest(scopeQuery()));
    const text = await response.text();
    console.log('[500 body]', response.status, text);

    expect(response.status).toBe(HTTPResponses.INTERNAL_SERVER_ERROR);
    expect(text).not.toMatch(/upload_sessions|SELECT|crashed|forestgeo_/);
    expect(JSON.parse(text)).toEqual({ error: expect.any(String) });
    expect(vi.mocked(ailogger.error)).toHaveBeenCalled();
    expect(mocks.closeConnection).toHaveBeenCalled();
  });
});
