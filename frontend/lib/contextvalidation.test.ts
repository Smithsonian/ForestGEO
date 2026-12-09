import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from 'next-auth';
import type { SitesRDS } from '@/lib/db/definitions/zones';

const { authMock, getCookieMock } = vi.hoisted(() => ({
  authMock: vi.fn(),
  getCookieMock: vi.fn()
}));

vi.mock('@/auth', () => ({
  auth: authMock
}));

vi.mock('@/app/actions/cookiemanager', () => ({
  getCookie: getCookieMock
}));

vi.mock('@/ailogger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }
}));

import { validateContextualValues } from '@/lib/contextvalidation';
// Globally mocked in tests/mocks/db-mocks.ts; these cases drive it per test.
import { findSchemaQuarantine } from '@/lib/schema-quarantine';
import { findUnknownSchemaResponse, unknownSchemaResponse } from '@/lib/schema-existence';

const AUTHORIZED_SCHEMA = 'forestgeo_testing';
const STATUS_UNAUTHENTICATED = 401;
const STATUS_FORBIDDEN = 403;
const STATUS_SERVICE_UNAVAILABLE = 503;
const CATALOG_FAILURE_MESSAGE = "Table 'catalog.schema_quarantine' doesn't exist";
const STATUS_OK = 200;
const STATUS_NOT_FOUND = 404;
const MISSING_SCHEMA = 'forestgeo_nope';

function makeRequest(schema?: string) {
  const url = new URL('http://localhost/api/example');
  if (schema) url.searchParams.set('schema', schema);
  const req: any = new Request(url.toString(), { method: 'GET' });
  req.nextUrl = url; // matches how validateContextualValues reads request.nextUrl
  return req as any;
}

function sessionWithSites(schemaNames: string[], userStatus?: string): Session {
  const sites = schemaNames.map(name => ({ schemaName: name }) as SitesRDS);
  return { user: { sites, allsites: [], userStatus } } as unknown as Session;
}

function sessionWithPermissionsUnavailable(): Session {
  // Mirrors what auth() returns when the upstream identity callback succeeds
  // but the per-user permissions lookup fails — no sites resolved, flag set.
  return { user: { sites: [], allsites: [], permissionsUnavailable: true } } as unknown as Session;
}

describe('validateContextualValues — per-site schema authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Default: no cookies present so only the query-param schema matters.
    getCookieMock.mockResolvedValue(undefined);
  });

  it('allows a request when the resolved schema is in session.user.sites', async () => {
    authMock.mockResolvedValue(sessionWithSites([AUTHORIZED_SCHEMA], 'field crew'));

    const result = await validateContextualValues(makeRequest(AUTHORIZED_SCHEMA), { requireSchema: true });

    expect(result.success).toBe(true);
    expect(result.values?.schema).toBe(AUTHORIZED_SCHEMA);
    expect(result.response).toBeUndefined();
  });

  it('rejects a pattern-valid schema the user is not a member of with 403 SCHEMA_ACCESS_DENIED', async () => {
    // forestgeo_panama is a valid schema name, but the session only has forestgeo_testing.
    authMock.mockResolvedValue(sessionWithSites([AUTHORIZED_SCHEMA], 'field crew'));

    const result = await validateContextualValues(makeRequest('forestgeo_panama'), { requireSchema: true });

    expect(result.success).toBe(false);
    expect(result.response).toBeDefined();
    expect(result.response!.status).toBe(STATUS_FORBIDDEN);
    const body = await result.response!.json();
    expect(body.code).toBe('SCHEMA_ACCESS_DENIED');
  });

  it('returns 401 UNAUTHENTICATED when there is no session', async () => {
    authMock.mockResolvedValue(null);

    const result = await validateContextualValues(makeRequest(AUTHORIZED_SCHEMA), { requireSchema: true });

    expect(result.success).toBe(false);
    expect(result.response).toBeDefined();
    expect(result.response!.status).toBe(STATUS_UNAUTHENTICATED);
    const body = await result.response!.json();
    expect(body.code).toBe('UNAUTHENTICATED');
  });

  it('returns 503 PERMISSIONS_UNAVAILABLE (NOT 403) when the session is present but permissions lookup failed', async () => {
    // The user is authenticated, but the permissions/sites callback failed
    // upstream. Without this branch, the empty sites array would fall through
    // to the membership check and respond 403 SCHEMA_ACCESS_DENIED — masking
    // an infra outage as a user denial.
    authMock.mockResolvedValue(sessionWithPermissionsUnavailable());

    const result = await validateContextualValues(makeRequest(AUTHORIZED_SCHEMA), { requireSchema: true });

    expect(result.success).toBe(false);
    expect(result.response).toBeDefined();
    expect(result.response!.status).toBe(STATUS_SERVICE_UNAVAILABLE);
    const body = await result.response!.json();
    expect(body.code).toBe('PERMISSIONS_UNAVAILABLE');
  });

  it('allows an admin session regardless of site membership', async () => {
    // Admin has no sites at all yet still resolves a schema outside any membership.
    authMock.mockResolvedValue(sessionWithSites([], 'global'));

    const result = await validateContextualValues(makeRequest('forestgeo_panama'), { requireSchema: true });

    expect(result.success).toBe(true);
    expect(result.values?.schema).toBe('forestgeo_panama');
  });

  it('skips the access check entirely when requireSchemaAccess is false', async () => {
    // Unauthorized schema + no session would normally fail, but the escape hatch bypasses auth.
    authMock.mockResolvedValue(null);

    const result = await validateContextualValues(makeRequest('forestgeo_panama'), { requireSchemaAccess: false });

    expect(result.success).toBe(true);
    expect(result.values?.schema).toBe('forestgeo_panama');
    expect(authMock).not.toHaveBeenCalled();
  });

  it('skips the access check when no schema is resolved (nothing to authorize)', async () => {
    // No schema param, no cookie; requireSchema not set so absence is allowed.
    authMock.mockResolvedValue(null);

    const result = await validateContextualValues(makeRequest(), {});

    expect(result.success).toBe(true);
    expect(result.values?.schema).toBeUndefined();
    expect(authMock).not.toHaveBeenCalled();
  });
  it('refuses a quarantined schema with 503 SCHEMA_QUARANTINED after the access check', async () => {
    authMock.mockResolvedValueOnce(sessionWithSites([AUTHORIZED_SCHEMA]));
    vi.mocked(findSchemaQuarantine).mockResolvedValueOnce({
      schemaName: AUTHORIZED_SCHEMA,
      quarantinedAt: new Date('2026-09-02T18:04:11Z'),
      reason: 'DRIFT',
      runRef: null
    });

    const result = await validateContextualValues(makeRequest(AUTHORIZED_SCHEMA), { requireSchema: true });
    const body = await result.response!.json();
    console.log(`[ctx quarantined] status=${result.response!.status} body=${JSON.stringify(body)}`);

    expect(result.success).toBe(false);
    expect(result.response?.status).toBe(STATUS_SERVICE_UNAVAILABLE);
    expect(body.code).toBe('SCHEMA_QUARANTINED');
  });

  it('refuses an authorized caller on a schema that does not exist with 404 UNKNOWN_SCHEMA, before the quarantine lookup', async () => {
    authMock.mockResolvedValueOnce(sessionWithSites([], 'global'));
    vi.mocked(findUnknownSchemaResponse).mockResolvedValueOnce(unknownSchemaResponse());

    const result = await validateContextualValues(makeRequest(MISSING_SCHEMA), { requireSchema: true });
    const body = await result.response!.json();
    console.log(`[ctx unknown schema] status=${result.response!.status} body=${JSON.stringify(body)}`);

    expect(result.success).toBe(false);
    expect(result.response?.status).toBe(STATUS_NOT_FOUND);
    expect(body.code).toBe('UNKNOWN_SCHEMA');
    expect(findUnknownSchemaResponse).toHaveBeenCalledWith(MISSING_SCHEMA, 'contextvalidation');
    expect(findSchemaQuarantine).not.toHaveBeenCalled();
  });

  it('answers 403 without any existence lookup for a caller who may not see the schema', async () => {
    authMock.mockResolvedValueOnce(sessionWithSites([AUTHORIZED_SCHEMA], 'field crew'));

    const result = await validateContextualValues(makeRequest(MISSING_SCHEMA), { requireSchema: true });

    expect(result.response?.status).toBe(STATUS_FORBIDDEN);
    expect(findUnknownSchemaResponse).not.toHaveBeenCalled();
  });

  it('never looks the schema up when requireSchemaAccess is false', async () => {
    await validateContextualValues(makeRequest(MISSING_SCHEMA), { requireSchema: true, requireSchemaAccess: false });

    expect(findUnknownSchemaResponse).not.toHaveBeenCalled();
  });

  it('never consults quarantine when requireSchemaAccess is false', async () => {
    const result = await validateContextualValues(makeRequest(AUTHORIZED_SCHEMA), { requireSchema: true, requireSchemaAccess: false });

    expect(result.success).toBe(true);
    expect(findSchemaQuarantine).not.toHaveBeenCalled();
  });

  it('fails closed with 503 SCHEMA_GATE_UNAVAILABLE when the lookup throws', async () => {
    authMock.mockResolvedValueOnce(sessionWithSites([AUTHORIZED_SCHEMA]));
    vi.mocked(findSchemaQuarantine).mockRejectedValueOnce(new Error(CATALOG_FAILURE_MESSAGE));

    const result = await validateContextualValues(makeRequest(AUTHORIZED_SCHEMA), { requireSchema: true });

    expect(result.response?.status).toBe(STATUS_SERVICE_UNAVAILABLE);
    const text = await result.response!.text();
    console.log('[schema gate unavailable body]', text);
    expect(JSON.parse(text).code).toBe('SCHEMA_GATE_UNAVAILABLE');
    expect(text, 'the catalog error stays in the log').not.toContain(CATALOG_FAILURE_MESSAGE);
  });
});

describe('validateContextualValues — default requireSchemaAccess is true', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getCookieMock.mockResolvedValue(undefined);
  });

  it('enforces membership without an explicit requireSchemaAccess flag', async () => {
    authMock.mockResolvedValue(sessionWithSites([AUTHORIZED_SCHEMA], 'field crew'));

    const denied = await validateContextualValues(makeRequest('forestgeo_panama'), {});
    expect(denied.success).toBe(false);
    expect(denied.response!.status).toBe(STATUS_FORBIDDEN);

    const allowed = await validateContextualValues(makeRequest(AUTHORIZED_SCHEMA), {});
    expect(allowed.success).toBe(true);
    expect(allowed.response).toBeUndefined();
  });
});
