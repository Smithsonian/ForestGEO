import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { POST } from './route';

const mocks = vi.hoisted(() => {
  class MockDisallowedFieldError extends Error {
    fields: string[];
    constructor(fields: string[]) {
      super(`Disallowed fields: ${fields.join(',')}`);
      this.name = 'DisallowedFieldError';
      this.fields = fields;
    }
  }

  class MockTargetNotFoundError extends Error {
    targetID: number;
    constructor(targetID: number) {
      super(`target not found: ${targetID}`);
      this.name = 'TargetNotFoundError';
      this.targetID = targetID;
    }
  }

  class MockSpeciesNotFoundError extends Error {
    code: string;
    constructor(code: string) {
      super(`Species not found: ${code}`);
      this.name = 'SpeciesNotFoundError';
      this.code = code;
    }
  }

  class MockScopeAccessError extends Error {
    constructor(message = 'scope forbidden') {
      super(message);
      this.name = 'ScopeAccessError';
    }
  }

  class MockScopeBusyError extends Error {
    constructor(message = 'edit scope is currently busy') {
      super(message);
      this.name = 'ScopeBusyError';
    }
  }

  class MockInvalidClearError extends Error {
    field: string;
    constructor(field: string) {
      super(`Field "${field}" cannot be cleared`);
      this.name = 'InvalidClearError';
      this.field = field;
    }
  }

  class MockInvalidFieldValueError extends Error {
    field: string;
    value: unknown;
    constructor(field: string, value: unknown = 'bad') {
      super(`Field "${field}" has an invalid value`);
      this.name = 'InvalidFieldValueError';
      this.field = field;
      this.value = value;
    }
  }

  return {
    auth: vi.fn(),
    isValidSchema: vi.fn(() => true),
    safeFormatQuery: vi.fn((_schema: string, query: string) => query),
    analyzeEdit: vi.fn(),
    assertCanEditMeasurementScope: vi.fn(),
    assertNoActiveMeasurementScopeConflict: vi.fn(),
    closeConnection: vi.fn(async () => undefined),
    MockDisallowedFieldError,
    MockTargetNotFoundError,
    MockSpeciesNotFoundError,
    MockScopeAccessError,
    MockScopeBusyError,
    MockInvalidClearError,
    MockInvalidFieldValueError
  };
});

vi.mock('@/auth', () => ({
  auth: mocks.auth
}));

vi.mock('@/lib/db/sqlsecurity', () => ({
  isValidSchema: mocks.isValidSchema,
  safeFormatQuery: mocks.safeFormatQuery
}));

vi.mock('@/lib/db/connectionmanager', () => ({
  default: {
    getInstance: () => ({
      closeConnection: mocks.closeConnection
    })
  }
}));

vi.mock('@/config/editplan/analyzer', () => ({
  analyzeEdit: mocks.analyzeEdit,
  DisallowedFieldError: mocks.MockDisallowedFieldError,
  TargetNotFoundError: mocks.MockTargetNotFoundError
}));

vi.mock('@/config/editplan/rules/context', () => ({
  SpeciesNotFoundError: mocks.MockSpeciesNotFoundError
}));

vi.mock('@/config/editplan/scopeguard', () => ({
  assertCanEditMeasurementScope: mocks.assertCanEditMeasurementScope,
  assertNoActiveMeasurementScopeConflict: mocks.assertNoActiveMeasurementScopeConflict,
  ScopeAccessError: mocks.MockScopeAccessError,
  ScopeBusyError: mocks.MockScopeBusyError
}));

vi.mock('@/config/editplan/fieldpolicy', () => ({
  InvalidClearError: mocks.MockInvalidClearError,
  InvalidFieldValueError: mocks.MockInvalidFieldValueError
}));

function buildRequest(body: unknown) {
  return new Request('http://localhost/api/edits/preview', {
    method: 'POST',
    body: JSON.stringify(body)
  }) as any;
}

const VALID_BODY = {
  schema: 'forestgeo_testing',
  plotID: 1,
  censusID: 2,
  dataType: 'measurementssummary' as const,
  targetID: 42,
  newRow: { MeasuredDBH: 12.5 }
};

describe('POST /api/edits/preview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ user: { email: 'mason@example.com', userStatus: 'field crew', sites: [{ schemaName: 'forestgeo_testing' }] } });
    mocks.isValidSchema.mockReturnValue(true);
    mocks.assertCanEditMeasurementScope.mockResolvedValue(undefined);
    mocks.assertNoActiveMeasurementScopeConflict.mockResolvedValue(undefined);
    mocks.closeConnection.mockResolvedValue(undefined);
  });

  it('returns 401 when the request is unauthenticated', async () => {
    mocks.auth.mockResolvedValue(null);
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'unauthorized' });
    expect(mocks.analyzeEdit).not.toHaveBeenCalled();
  });

  it('returns 400 when the body fails zod validation', async () => {
    const response = await POST(buildRequest({ ...VALID_BODY, plotID: -1 }));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('bad body');
    expect(body.details).toBeDefined();
    expect(mocks.analyzeEdit).not.toHaveBeenCalled();
  });

  it('returns 400 when the schema name fails isValidSchema', async () => {
    mocks.isValidSchema.mockReturnValue(false);
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid schema' });
    expect(mocks.analyzeEdit).not.toHaveBeenCalled();
  });

  it('returns 403 before scope checks for pending users', async () => {
    mocks.auth.mockResolvedValue({ user: { email: 'mason@example.com', userStatus: 'pending', sites: [] } });
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'pending users cannot edit measurements' });
    expect(mocks.assertCanEditMeasurementScope).not.toHaveBeenCalled();
    expect(mocks.analyzeEdit).not.toHaveBeenCalled();
  });

  it('returns 403 when the scope access guard rejects the requested scope', async () => {
    mocks.assertCanEditMeasurementScope.mockRejectedValue(new mocks.MockScopeAccessError());
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'scope forbidden' });
    expect(mocks.analyzeEdit).not.toHaveBeenCalled();
  });

  it('returns 423 when the conflict probe detects active work in the scope', async () => {
    mocks.assertNoActiveMeasurementScopeConflict.mockRejectedValue(new mocks.MockScopeBusyError('validation run 9 is active for this plot/census'));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(423);
    await expect(response.json()).resolves.toEqual({ error: 'validation run 9 is active for this plot/census' });
    expect(mocks.analyzeEdit).not.toHaveBeenCalled();
  });

  it('returns 422 when the analyzer throws DisallowedFieldError', async () => {
    mocks.analyzeEdit.mockRejectedValue(new mocks.MockDisallowedFieldError(['SpeciesName']));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: 'disallowed fields', fields: ['SpeciesName'] });
  });

  it('returns 422 when the analyzer throws InvalidClearError', async () => {
    mocks.analyzeEdit.mockRejectedValue(new mocks.MockInvalidClearError('SpeciesCode'));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: 'invalid clear', field: 'SpeciesCode' });
  });

  it('returns 422 when the analyzer throws InvalidFieldValueError', async () => {
    mocks.analyzeEdit.mockRejectedValue(new mocks.MockInvalidFieldValueError('MeasurementDate'));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: 'invalid field value', field: 'MeasurementDate' });
  });

  it('returns 422 when the analyzer throws SpeciesNotFoundError', async () => {
    mocks.analyzeEdit.mockRejectedValue(new mocks.MockSpeciesNotFoundError('UNKNOWN'));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: 'species not found', code: 'UNKNOWN' });
  });

  it('returns 404 when the analyzer throws TargetNotFoundError', async () => {
    mocks.analyzeEdit.mockRejectedValue(new mocks.MockTargetNotFoundError(42));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'target not found' });
  });

  it('returns 200 with the EditPlan on happy path', async () => {
    const plan = {
      dataType: 'measurementssummary',
      targetID: 42,
      fieldChanges: [{ field: 'MeasuredDBH', from: 12.0, to: 12.5 }],
      effects: [],
      maxSeverity: 'info',
      planHash: 'a'.repeat(64),
      generatedAt: '2026-04-20T00:00:00.000Z'
    };
    mocks.analyzeEdit.mockResolvedValue(plan);

    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(plan);
    expect(mocks.assertCanEditMeasurementScope).toHaveBeenCalledWith(
      expect.any(Object),
      { user: { email: 'mason@example.com', userStatus: 'field crew', sites: [{ schemaName: 'forestgeo_testing' }] } },
      {
        schema: 'forestgeo_testing',
        plotID: 1,
        censusID: 2
      }
    );
    expect(mocks.assertNoActiveMeasurementScopeConflict).toHaveBeenCalledWith(expect.any(Object), {
      schema: 'forestgeo_testing',
      plotID: 1,
      censusID: 2
    });
    expect(mocks.analyzeEdit).toHaveBeenCalledWith(expect.any(Object), 'forestgeo_testing', 'measurementssummary', 1, 2, 42, { MeasuredDBH: 12.5 }, undefined, {
      role: 'field crew'
    });
    expect(mocks.closeConnection).toHaveBeenCalled();
  });
});

describe('POST /api/edits/preview local Server-Timing', () => {
  const local = 'http://localhost:3000';
  const optIn = { host: 'localhost:3000', 'X-ForestGeo-Local-Timing': '1' };

  function request(origin: string, headers: HeadersInit) {
    return new NextRequest(origin + '/api/edits/preview', {
      method: 'POST',
      headers,
      body: JSON.stringify(VALID_BODY)
    });
  }

  afterEach(() => vi.unstubAllEnvs());

  it.each<{ name: string; flag: string | undefined; origin: string; headers: HeadersInit; enabled?: boolean }>([
    { name: 'fully opted in', flag: '1', origin: local, headers: optIn, enabled: true },
    { name: 'runtime flag unset', flag: undefined, origin: local, headers: optIn },
    { name: 'runtime flag malformed', flag: 'true', origin: local, headers: optIn },
    { name: 'missing Host', flag: '1', origin: local, headers: { 'X-ForestGeo-Local-Timing': '1' } },
    { name: 'mismatched authority', flag: '1', origin: local, headers: { ...optIn, host: 'localhost:3001' } },
    { name: 'case variant Host', flag: '1', origin: local, headers: { ...optIn, host: 'LOCALHOST:3000' } },
    { name: 'external Host', flag: '1', origin: local, headers: { ...optIn, host: 'example.invalid' } },
    { name: 'external URL', flag: '1', origin: 'http://example.invalid', headers: optIn },
    { name: 'HTTPS URL', flag: '1', origin: 'https://localhost:3000', headers: optIn },
    { name: 'missing opt-in', flag: '1', origin: local, headers: { host: 'localhost:3000' } },
    { name: 'duplicate opt-in', flag: '1', origin: local, headers: { ...optIn, 'X-ForestGeo-Local-Timing': '1, 1' } },
    { name: 'forwarded from a proxy', flag: '1', origin: local, headers: { ...optIn, forwarded: 'host=example.invalid' } },
    { name: 'conflicting forwarded host', flag: '1', origin: local, headers: { ...optIn, 'x-forwarded-host': 'example.invalid' } }
  ])('keeps the successful response and cleanup with $name', async ({ flag, origin, headers, enabled }) => {
    vi.stubEnv('FORESTGEO_LOCAL_TIMING', flag);
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    mocks.auth.mockImplementation(async () => {
      now += 2;
      return { user: { email: 'local@example.invalid', userStatus: 'field crew', sites: [] } };
    });
    mocks.isValidSchema.mockReturnValue(true);
    mocks.assertCanEditMeasurementScope.mockImplementation(async () => {
      now += 3;
    });
    mocks.assertNoActiveMeasurementScopeConflict.mockImplementation(async () => {
      now += 4;
    });
    const body = { synthetic: 'preview' };
    mocks.analyzeEdit.mockImplementation(async () => {
      now += 11;
      return body;
    });

    const response = await POST(request(origin, headers));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(body);
    expect(mocks.assertCanEditMeasurementScope).toHaveBeenCalledTimes(1);
    expect(mocks.analyzeEdit).toHaveBeenCalledTimes(1);
    expect(mocks.closeConnection).toHaveBeenCalledTimes(1);
    expect(response.headers.get('Server-Timing')).toBe(enabled ? 'auth;dur=2, scope;dur=7, analyze;dur=11' : null);
  });

  it.each([undefined, '1'])('keeps authorization and downstream failure behavior with runtime flag %s', async flag => {
    vi.stubEnv('FORESTGEO_LOCAL_TIMING', flag);
    mocks.isValidSchema.mockReturnValue(true);
    mocks.auth.mockResolvedValueOnce(null);
    const unauthorized = await POST(request(local, optIn));
    expect(unauthorized.status).toBe(401);
    await expect(unauthorized.json()).resolves.toEqual({ error: 'unauthorized' });
    expect(unauthorized.headers.has('Server-Timing')).toBe(false);
    expect(mocks.assertCanEditMeasurementScope).not.toHaveBeenCalled();
    expect(mocks.closeConnection).not.toHaveBeenCalled();

    mocks.auth.mockResolvedValue({ user: { userStatus: 'field crew', sites: [] } });
    mocks.assertCanEditMeasurementScope.mockResolvedValue(undefined);
    mocks.assertNoActiveMeasurementScopeConflict.mockResolvedValue(undefined);
    mocks.analyzeEdit.mockRejectedValue(new mocks.MockTargetNotFoundError(42));
    const missing = await POST(request(local, optIn));
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({ error: 'target not found' });
    expect(missing.headers.has('Server-Timing')).toBe(false);
    expect(mocks.closeConnection).toHaveBeenCalledTimes(1);
  });
});
