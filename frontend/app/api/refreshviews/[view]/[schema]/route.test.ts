import { beforeEach, describe, expect, it, vi } from 'vitest';
import { HTTPResponses } from '@/config/macros';
import { NextRequest } from 'next/server';
// --------- Import the handler AFTER mocks ---------
import { POST } from './route';
import ConnectionManager from '@/lib/db/connectionmanager'; // --------- Helpers ---------
import { INVALID_VIEW_REFRESH_IDS_RESPONSE, MAX_VIEW_REFRESH_MEASUREMENT_IDS } from '@/lib/measurementviewrefreshrequest';

// --------- Mocks (must be BEFORE importing the route) ---------

// Route is now wrapped by withRouteAuthz, so auth() runs before the handler.
// A 'global' admin passes the per-site access gate.
vi.mock('@/auth', () => ({
  auth: vi.fn(async () => ({ user: { userStatus: 'global', sites: [] } }))
}));

// Singleton-safe ConnectionManager wrapper that respects your setup mocks.
// Guarantees getInstance() returns an object with the needed methods.
vi.mock('@/lib/db/connectionmanager', async () => {
  const actual = await vi.importActual<any>('@/lib/db/connectionmanager').catch(() => ({}));

  const candidate =
    (typeof actual?.getInstance === 'function' && actual.getInstance()) ||
    (actual?.default && typeof actual.default.getInstance === 'function' && actual.default.getInstance()) ||
    actual?.default ||
    actual;

  const instance = (candidate &&
    typeof candidate.beginTransaction === 'function' &&
    typeof candidate.executeQuery === 'function' &&
    typeof candidate.commitTransaction === 'function' &&
    typeof candidate.rollbackTransaction === 'function' &&
    typeof candidate.closeConnection === 'function' &&
    candidate) || {
    beginTransaction: vi.fn(async () => 'tx-test'),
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

// Quiet logger
vi.mock('@/ailogger', () => ({
  default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() }
}));

// Mock schema validation to accept test schemas
vi.mock('@/lib/db/sqlsecurity', () => ({
  isValidSchema: vi.fn((schema: string) => {
    return ['myschema', 'testschema'].includes(schema);
  }),
  safeFormatQuery: vi.fn((schema: string, query: string) => {
    // Replace all ?? with schema name
    return query.replace(/\?\?/g, `\`${schema}\``);
  })
}));

// --------- Helpers ---------
function makeProps(view?: string, schema?: string) {
  return { params: Promise.resolve({ view: view as any, schema: schema as any }) } as any;
}

describe('POST /api/refreshviews/[view]/[schema]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns 400 if schema or view is missing/undefined', async () => {
    const res1 = await POST(new NextRequest('http://localhost'), makeProps(undefined as any, 'myschema'));
    expect(res1.status).toBe(HTTPResponses.INVALID_REQUEST);
    const res2 = await POST(new NextRequest('http://localhost'), makeProps('viewfulltable', undefined as any));
    expect(res2.status).toBe(HTTPResponses.INVALID_REQUEST);
    const res3 = await POST(new NextRequest('http://localhost'), makeProps('undefined' as any, 'myschema'));
    expect(res3.status).toBe(HTTPResponses.INVALID_REQUEST);
    const res4 = await POST(new NextRequest('http://localhost'), makeProps('viewfulltable', 'undefined' as any));
    expect(res4.status).toBe(HTTPResponses.INVALID_REQUEST);
  });

  it('viewfulltable: calls RefreshViewFullTable(), commits, and closes', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const begin = vi.spyOn(cm, 'beginTransaction').mockResolvedValueOnce('tx-1');
    const exec = vi.spyOn(cm, 'executeQuery').mockResolvedValueOnce(undefined);
    const commit = vi.spyOn(cm, 'commitTransaction').mockResolvedValueOnce(undefined);
    const rollback = vi.spyOn(cm, 'rollbackTransaction').mockResolvedValueOnce(undefined);
    const close = vi.spyOn(cm, 'closeConnection').mockResolvedValueOnce(undefined);

    const res = await POST(new NextRequest('http://localhost', { method: 'POST' }), makeProps('viewfulltable', 'myschema'));

    expect(res.status).toBe(HTTPResponses.OK);
    expect(begin).toHaveBeenCalledTimes(1);
    // safeFormatQuery wraps schema in backticks
    expect(exec).toHaveBeenCalledWith('CALL `myschema`.RefreshViewFullTable()', undefined, 'tx-1');
    expect(commit).toHaveBeenCalledWith('tx-1');
    expect(rollback).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('measurementssummary: calls RefreshMeasurementsSummary(), commits, and closes', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const begin = vi.spyOn(cm, 'beginTransaction').mockResolvedValueOnce('tx-2');
    const exec = vi.spyOn(cm, 'executeQuery').mockResolvedValueOnce(undefined);
    const commit = vi.spyOn(cm, 'commitTransaction').mockResolvedValueOnce(undefined);
    const rollback = vi.spyOn(cm, 'rollbackTransaction').mockResolvedValueOnce(undefined);
    const close = vi.spyOn(cm, 'closeConnection').mockResolvedValueOnce(undefined);

    const res = await POST(new NextRequest('http://localhost', { method: 'POST' }), makeProps('measurementssummary', 'myschema'));

    expect(res.status).toBe(HTTPResponses.OK);
    expect(begin).toHaveBeenCalledTimes(1);
    // safeFormatQuery wraps schema in backticks
    expect(exec).toHaveBeenCalledWith('CALL `myschema`.RefreshMeasurementsSummary()', undefined, 'tx-2');
    expect(commit).toHaveBeenCalledWith('tx-2');
    expect(rollback).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('measurementssummary with plot/census context refreshes only the active scope', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const begin = vi.spyOn(cm, 'beginTransaction').mockResolvedValueOnce('tx-3');
    const exec = vi.spyOn(cm, 'executeQuery').mockResolvedValue(undefined);
    const commit = vi.spyOn(cm, 'commitTransaction').mockResolvedValueOnce(undefined);
    const rollback = vi.spyOn(cm, 'rollbackTransaction').mockResolvedValueOnce(undefined);
    const close = vi.spyOn(cm, 'closeConnection').mockResolvedValueOnce(undefined);

    const request = new NextRequest('http://localhost', {
      method: 'POST',
      body: JSON.stringify({ plotID: 17, censusID: 42 })
    });

    const res = await POST(request, makeProps('measurementssummary', 'myschema'));

    expect(res.status).toBe(HTTPResponses.OK);
    expect(begin).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenNthCalledWith(1, 'DELETE FROM `myschema`.measurementssummary WHERE PlotID = ? AND CensusID = ?', [17, 42], 'tx-3');
    expect(exec).toHaveBeenNthCalledWith(2, expect.stringContaining('INSERT IGNORE INTO `myschema`.measurementssummary'), [17, 42], 'tx-3');
    expect(String(exec.mock.calls[1]?.[0])).toContain('LEFT JOIN `myschema`.stems st');
    expect(String(exec.mock.calls[1]?.[0])).toContain('COALESCE(st.StemTag, cm.RawStemTag)');
    expect(String(exec.mock.calls[1]?.[0])).toContain('COALESCE(q.QuadratName, cm.RawQuadrat)');
    expect(String(exec.mock.calls[1]?.[0])).toContain('measurement_error_log');
    expect(String(exec.mock.calls[1]?.[0])).not.toContain("me.ErrorSource = 'validation'");
    expect(exec).not.toHaveBeenCalledWith('CALL `myschema`.RefreshMeasurementsSummary()');
    expect(commit).toHaveBeenCalledWith('tx-3');
    expect(rollback).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('returns 400 when scoped refresh IDs are malformed', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const begin = vi.spyOn(cm, 'beginTransaction');

    const request = new NextRequest('http://localhost', {
      method: 'POST',
      body: JSON.stringify({ plotID: '17abc', censusID: 42, runPostValidation: true })
    });

    const res = await POST(request, makeProps('measurementssummary', 'myschema'));

    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(begin).not.toHaveBeenCalled();
  });

  it.each([
    ['measurementssummary', 'tx-ids-ms', 3],
    ['viewfulltable', 'tx-ids-vft', 2]
  ] as const)('%s with coreMeasurementIDs rebuilds only those rows, in one transaction (R4)', async (view, transactionID, idListCopies) => {
    const cm = (ConnectionManager as any).getInstance();
    const begin = vi.spyOn(cm, 'beginTransaction').mockResolvedValueOnce(transactionID);
    const exec = vi.spyOn(cm, 'executeQuery').mockResolvedValue(undefined);
    const commit = vi.spyOn(cm, 'commitTransaction').mockResolvedValueOnce(undefined);
    const rollback = vi.spyOn(cm, 'rollbackTransaction').mockResolvedValueOnce(undefined);
    const close = vi.spyOn(cm, 'closeConnection').mockResolvedValueOnce(undefined);

    const request = new NextRequest('http://localhost', { method: 'POST', body: JSON.stringify({ coreMeasurementIDs: [31, 7] }) });
    const res = await POST(request, makeProps(view, 'myschema'));
    const body = await res.json();

    const statements = exec.mock.calls.map(([sql, params, tx]) => ({ sql: String(sql).slice(0, 90), params, tx }));
    console.log('[view-errors refreshviews ids dispatch]', view, res.status, JSON.stringify({ body, statements }));
    expect(res.status).toBe(HTTPResponses.OK);
    expect(body).toEqual({ success: true, postValidation: null });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenNthCalledWith(1, `DELETE FROM \`myschema\`.${view} WHERE CoreMeasurementID IN (?, ?)`, [7, 31], transactionID);
    const insertParams = Array.from({ length: idListCopies }, () => [7, 31]).flat();
    expect(exec).toHaveBeenNthCalledWith(2, expect.stringContaining(`INSERT IGNORE INTO \`myschema\`.${view}`), insertParams, transactionID);
    expect(String(exec.mock.calls[1]?.[0])).toContain('cm.CoreMeasurementID IN (?, ?)');
    expect(String(exec.mock.calls[1]?.[0]), 'no plot-census filter').not.toContain('c.PlotID = ?');
    expect(
      exec.mock.calls.some(([sql]) => String(sql).startsWith('CALL')),
      'no whole-schema procedure'
    ).toBe(false);
    expect(commit).toHaveBeenCalledWith(transactionID);
    expect(rollback).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['an empty list', { coreMeasurementIDs: [] }],
    ['a digit string', { coreMeasurementIDs: ['7'] }],
    ['one more than the bound', { coreMeasurementIDs: Array.from({ length: MAX_VIEW_REFRESH_MEASUREMENT_IDS + 1 }, (_, index) => index + 1) }],
    ['plot and census alongside', { coreMeasurementIDs: [7], plotID: 17, censusID: 42 }],
    ['runPostValidation alongside', { coreMeasurementIDs: [7], plotID: 17, censusID: 42, runPostValidation: true }]
  ])('returns 400 with no transaction and no SQL for coreMeasurementIDs as %s', async (label, requestBody) => {
    const cm = (ConnectionManager as any).getInstance();
    const begin = vi.spyOn(cm, 'beginTransaction');
    const exec = vi.spyOn(cm, 'executeQuery');

    const res = await POST(
      new NextRequest('http://localhost', { method: 'POST', body: JSON.stringify(requestBody) }),
      makeProps('measurementssummary', 'myschema')
    );
    const body = await res.json();

    console.log('[view-errors refreshviews ids 400]', label, res.status, JSON.stringify(body));
    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body).toEqual(INVALID_VIEW_REFRESH_IDS_RESPONSE);
    expect(begin).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('keeps the plot-census parse for a body without coreMeasurementIDs, digit strings included', async () => {
    const cm = (ConnectionManager as any).getInstance();
    vi.spyOn(cm, 'beginTransaction').mockResolvedValueOnce('tx-legacy');
    const exec = vi.spyOn(cm, 'executeQuery').mockResolvedValue(undefined);
    vi.spyOn(cm, 'commitTransaction').mockResolvedValueOnce(undefined);
    vi.spyOn(cm, 'closeConnection').mockResolvedValueOnce(undefined);

    const res = await POST(
      new NextRequest('http://localhost', { method: 'POST', body: JSON.stringify({ plotID: '17', censusID: '42' }) }),
      makeProps('viewfulltable', 'myschema')
    );

    console.log(
      '[view-errors refreshviews legacy body]',
      res.status,
      JSON.stringify(exec.mock.calls.map(([sql, params]) => [String(sql).slice(0, 70), params]))
    );
    expect(res.status).toBe(HTTPResponses.OK);
    expect(exec).toHaveBeenNthCalledWith(1, 'DELETE FROM `myschema`.viewfulltable WHERE PlotID = ? AND CensusID = ?', [17, 42], 'tx-legacy');
  });

  it('measurementssummary with runPostValidation executes and scopes post-validation last-run status', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const begin = vi.spyOn(cm, 'beginTransaction').mockResolvedValueOnce('tx-pv');
    const exec = vi.spyOn(cm, 'executeQuery');
    const commit = vi.spyOn(cm, 'commitTransaction').mockResolvedValueOnce(undefined);
    const rollback = vi.spyOn(cm, 'rollbackTransaction').mockResolvedValueOnce(undefined);
    const close = vi.spyOn(cm, 'closeConnection').mockResolvedValueOnce(undefined);

    exec
      // scoped measurementssummary refresh
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      // fetch enabled postvalidation query definitions
      .mockResolvedValueOnce([
        { QueryID: 9, QueryDefinition: 'SELECT * FROM ${schema}.issues WHERE PlotID = ${currentPlotID} AND CensusID = ${currentCensusID}' }
      ])
      // run postvalidation query
      .mockResolvedValueOnce([{ IssueID: 1 }])
      // update last-run status with context
      .mockResolvedValueOnce(undefined);

    const request = new NextRequest('http://localhost', {
      method: 'POST',
      body: JSON.stringify({ plotID: 17, censusID: 42, runPostValidation: true })
    });

    const res = await POST(request, makeProps('measurementssummary', 'myschema'));

    expect(res.status).toBe(HTTPResponses.OK);
    const body = await res.json();
    expect(body.postValidation).toEqual({ executed: 1, success: 1, failed: 0 });
    expect(begin).toHaveBeenCalledTimes(1);
    expect(commit).toHaveBeenCalledWith('tx-pv');
    expect(rollback).not.toHaveBeenCalled();

    const formattedValidationSql = String(exec.mock.calls[3]?.[0]);
    expect(formattedValidationSql).toContain('PlotID = 17');
    expect(formattedValidationSql).toContain('CensusID = 42');

    const [updateSql, updateParams] = exec.mock.calls[4];
    expect(String(updateSql)).toMatch(/LastRunPlotID = \?/i);
    expect(String(updateSql)).toMatch(/LastRunCensusID = \?/i);
    expect(updateParams).toEqual([expect.any(String), JSON.stringify([{ IssueID: 1 }]), 'success', 17, 42, 9]);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('unknown view: returns 400 for invalid view name', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const begin = vi.spyOn(cm, 'beginTransaction');
    const exec = vi.spyOn(cm, 'executeQuery');

    // Route now validates view against whitelist and rejects unknown views
    const res = await POST(new NextRequest('http://localhost', { method: 'POST' }), makeProps('someotherview', 'myschema'));

    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(begin).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();
  });

  it('on error: rolls back with the transaction id and closes', async () => {
    const cm = (ConnectionManager as any).getInstance();
    const begin = vi.spyOn(cm, 'beginTransaction').mockResolvedValueOnce('tx-err');
    const exec = vi.spyOn(cm, 'executeQuery').mockRejectedValueOnce(new Error('kaboom'));
    const commit = vi.spyOn(cm, 'commitTransaction').mockResolvedValueOnce(undefined);
    const rollback = vi.spyOn(cm, 'rollbackTransaction').mockResolvedValueOnce(undefined);
    const close = vi.spyOn(cm, 'closeConnection').mockResolvedValueOnce(undefined);

    await expect(POST(new NextRequest('http://localhost', { method: 'POST' }), makeProps('viewfulltable', 'myschema'))).rejects.toThrow(/Call failed/i);

    expect(begin).toHaveBeenCalledTimes(1);
    expect(exec).toHaveBeenCalledTimes(1);
    expect(rollback).toHaveBeenCalledWith('tx-err');
    expect(commit).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
  });
});
