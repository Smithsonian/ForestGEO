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

  class MockHashDriftError extends Error {
    freshPlan: unknown;
    constructor(freshPlan: unknown) {
      super('plan hash drift');
      this.name = 'HashDriftError';
      this.freshPlan = freshPlan;
    }
  }

  class MockScopeLockHeldError extends Error {
    constructor() {
      super('scope locked');
      this.name = 'ScopeLockHeldError';
    }
  }

  class MockSessionExpiredError extends Error {
    constructor() {
      super('session expired');
      this.name = 'SessionExpiredError';
    }
  }

  class MockRoleForbiddenFieldError extends Error {
    fields: string[];
    role: string;
    constructor(fields: string[], role = 'field crew') {
      super(`role ${role} cannot edit fields: ${fields.join(',')}`);
      this.name = 'RoleForbiddenFieldError';
      this.fields = fields;
      this.role = role;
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

  class MockEditPlanUnapplicableError extends Error {
    blockingErrors: unknown[];
    constructor(blockingErrors: unknown[]) {
      super(`Edit plan has ${blockingErrors.length} blocking error(s)`);
      this.name = 'EditPlanUnapplicableError';
      this.blockingErrors = blockingErrors;
    }
  }

  class MockMeasurementResolutionError extends Error {
    subject: string;
    reason: string;
    constructor(subject: string, reason: string, message: string) {
      super(message);
      this.name = 'MeasurementResolutionError';
      this.subject = subject;
      this.reason = reason;
    }
  }

  class MockSpeciesCorrectionWriteConflictError extends Error {
    reason: unknown;
    constructor(reason: unknown = { kind: 'drift', message: 'internal drift detail: locked re-read mismatch, errno 1062' }) {
      super(`writeTreeSpeciesCorrection: internal detail that must never reach the client (${JSON.stringify(reason)})`);
      this.name = 'SpeciesCorrectionWriteConflictError';
      this.reason = reason;
    }
  }

  return {
    auth: vi.fn(),
    isValidSchema: vi.fn(() => true),
    safeFormatQuery: vi.fn((_schema: string, query: string) => query),
    applyEdit: vi.fn(),
    assertCanEditMeasurementScope: vi.fn(),
    closeConnection: vi.fn(async () => undefined),
    MockDisallowedFieldError,
    MockTargetNotFoundError,
    MockSpeciesNotFoundError,
    MockHashDriftError,
    MockScopeLockHeldError,
    MockSessionExpiredError,
    MockRoleForbiddenFieldError,
    MockScopeAccessError,
    MockScopeBusyError,
    MockInvalidClearError,
    MockInvalidFieldValueError,
    MockEditPlanUnapplicableError,
    MockMeasurementResolutionError,
    MockSpeciesCorrectionWriteConflictError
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
  DisallowedFieldError: mocks.MockDisallowedFieldError,
  EditPlanUnapplicableError: mocks.MockEditPlanUnapplicableError,
  RoleForbiddenFieldError: mocks.MockRoleForbiddenFieldError,
  TargetNotFoundError: mocks.MockTargetNotFoundError
}));

vi.mock('@/config/editplan/writers/resolvers-mutating', () => ({
  MeasurementResolutionError: mocks.MockMeasurementResolutionError
}));

vi.mock('@/config/editplan/rules/context', () => ({
  SpeciesNotFoundError: mocks.MockSpeciesNotFoundError
}));

vi.mock('@/config/editplan/apply', () => ({
  applyEdit: mocks.applyEdit,
  HashDriftError: mocks.MockHashDriftError,
  ScopeLockHeldError: mocks.MockScopeLockHeldError,
  SessionExpiredError: mocks.MockSessionExpiredError
}));

vi.mock('@/config/editplan/scopeguard', () => ({
  assertCanEditMeasurementScope: mocks.assertCanEditMeasurementScope,
  ScopeAccessError: mocks.MockScopeAccessError,
  ScopeBusyError: mocks.MockScopeBusyError
}));

vi.mock('@/config/editplan/fieldpolicy', () => ({
  InvalidClearError: mocks.MockInvalidClearError,
  InvalidFieldValueError: mocks.MockInvalidFieldValueError
}));

vi.mock('@/config/editplan/tree-species-correction-writer', async importOriginal => ({
  ...(await importOriginal<typeof import('@/config/editplan/tree-species-correction-writer')>()),
  SpeciesCorrectionWriteConflictError: mocks.MockSpeciesCorrectionWriteConflictError
}));

function buildRequest(body: unknown) {
  return new Request('http://localhost/api/edits/apply', {
    method: 'POST',
    body: JSON.stringify(body)
  }) as any;
}

const VALID_PLAN_HASH = 'a'.repeat(64);
const VALID_BODY = {
  schema: 'forestgeo_testing',
  plotID: 1,
  censusID: 2,
  dataType: 'measurementssummary' as const,
  targetID: 42,
  newRow: { MeasuredDBH: 12.5 },
  planHash: VALID_PLAN_HASH
};

describe('POST /api/edits/apply', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.auth.mockResolvedValue({ user: { email: 'mason@example.com', userStatus: 'field crew', sites: [{ schemaName: 'forestgeo_testing' }] } });
    mocks.isValidSchema.mockReturnValue(true);
    mocks.assertCanEditMeasurementScope.mockResolvedValue(undefined);
    mocks.closeConnection.mockResolvedValue(undefined);
  });

  it('returns 401 when unauthenticated', async () => {
    mocks.auth.mockResolvedValue(null);
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'unauthorized' });
    expect(mocks.applyEdit).not.toHaveBeenCalled();
  });

  it('returns 400 when the body is missing planHash', async () => {
    const { planHash: _planHash, ...rest } = VALID_BODY;
    const response = await POST(buildRequest(rest));
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body.error).toBe('bad body');
    expect(mocks.applyEdit).not.toHaveBeenCalled();
  });

  it('returns 400 when planHash is not exactly 64 chars (public bypass rejected)', async () => {
    const response = await POST(buildRequest({ ...VALID_BODY, planHash: 'short' }));
    expect(response.status).toBe(400);
    expect(mocks.applyEdit).not.toHaveBeenCalled();
  });

  it('returns 400 when schema format fails isValidSchema', async () => {
    mocks.isValidSchema.mockReturnValue(false);
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({ error: 'invalid schema' });
  });

  it('returns 403 when the scope access guard rejects the requested scope', async () => {
    mocks.assertCanEditMeasurementScope.mockRejectedValue(new mocks.MockScopeAccessError());
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'scope forbidden' });
    expect(mocks.applyEdit).not.toHaveBeenCalled();
  });

  it('returns 423 when the scope guard surfaces a ScopeBusyError', async () => {
    mocks.assertCanEditMeasurementScope.mockRejectedValue(new mocks.MockScopeBusyError('upload session abc is active for this plot/census'));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(423);
    await expect(response.json()).resolves.toEqual({ error: 'upload session abc is active for this plot/census' });
    expect(mocks.applyEdit).not.toHaveBeenCalled();
  });

  it('returns 409 when applyEdit throws HashDriftError with the fresh plan', async () => {
    const freshPlan = { planHash: 'b'.repeat(64), fieldChanges: [] };
    mocks.applyEdit.mockRejectedValue(new mocks.MockHashDriftError(freshPlan));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({ error: 'plan hash mismatch', freshPlan });
  });

  it("returns 422 with the safe constant message and discriminator when applyEdit throws SpeciesCorrectionWriteConflictError, never leaking the writer's internal message text", async () => {
    const internalReason = {
      kind: 'unique-constraint',
      message: 'Tree 42 (TreeTag "T-1") could not be corrected to species 7 in census 3: errno 1062 ER_DUP_ENTRY on (TreeTag, SpeciesID, CensusID)'
    };
    mocks.applyEdit.mockRejectedValue(new mocks.MockSpeciesCorrectionWriteConflictError(internalReason));

    const response = await POST(buildRequest(VALID_BODY));
    const bodyText = await response.clone().text();
    const body = JSON.parse(bodyText);

    expect(response.status).toBe(422);
    expect(body).toEqual({
      error: "This tree's species state changed since this edit was previewed. Refresh and preview the edit again before applying.",
      code: 'species-correction-conflict'
    });
    // Internal writer detail (SQL errno, table/column names, plan internals)
    // must never appear in the serialized response body.
    expect(bodyText).not.toContain('errno');
    expect(bodyText).not.toContain('ER_DUP_ENTRY');
    expect(bodyText).not.toContain('TreeTag');
    expect(bodyText).not.toContain('unique-constraint');
    expect(bodyText).not.toContain('writeTreeSpeciesCorrection');
  });

  it('returns 423 when applyEdit throws ScopeLockHeldError', async () => {
    mocks.applyEdit.mockRejectedValue(new mocks.MockScopeLockHeldError());
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(423);
    await expect(response.json()).resolves.toEqual({ error: 'scope locked' });
  });

  it('returns 401 when applyEdit detects stale authorization before commit', async () => {
    mocks.applyEdit.mockRejectedValue(new mocks.MockSessionExpiredError());
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({ error: 'session expired' });
  });

  it('returns 403 when applyEdit rejects a role-forbidden field', async () => {
    mocks.applyEdit.mockRejectedValue(new mocks.MockRoleForbiddenFieldError(['SpeciesCode'], 'field crew'));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'role forbidden field', fields: ['SpeciesCode'], role: 'field crew' });
  });

  it('returns 403 before scope checks for pending users', async () => {
    mocks.auth.mockResolvedValue({ user: { email: 'mason@example.com', userStatus: 'pending', sites: [] } });
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: 'pending users cannot edit measurements' });
    expect(mocks.assertCanEditMeasurementScope).not.toHaveBeenCalled();
    expect(mocks.applyEdit).not.toHaveBeenCalled();
  });

  it('returns 422 when applyEdit throws DisallowedFieldError', async () => {
    mocks.applyEdit.mockRejectedValue(new mocks.MockDisallowedFieldError(['SpeciesName']));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: 'disallowed fields', fields: ['SpeciesName'] });
  });

  it('returns 422 when applyEdit throws InvalidClearError', async () => {
    mocks.applyEdit.mockRejectedValue(new mocks.MockInvalidClearError('TreeTag'));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: 'invalid clear', field: 'TreeTag' });
  });

  it('returns 422 when applyEdit throws InvalidFieldValueError', async () => {
    mocks.applyEdit.mockRejectedValue(new mocks.MockInvalidFieldValueError('MeasuredDBH'));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: 'invalid field value', field: 'MeasuredDBH' });
  });

  it('returns 422 when applyEdit throws SpeciesNotFoundError', async () => {
    mocks.applyEdit.mockRejectedValue(new mocks.MockSpeciesNotFoundError('UNKNOWN'));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: 'species not found', code: 'UNKNOWN' });
  });

  it('returns 404 when applyEdit throws TargetNotFoundError', async () => {
    mocks.applyEdit.mockRejectedValue(new mocks.MockTargetNotFoundError(42));
    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({ error: 'target not found' });
  });

  it('returns 422 with blockingErrors payload when applyEdit throws EditPlanUnapplicableError', async () => {
    const blockingErrors = [{ kind: 'validation', subject: 'MeasuredDBH', reason: 'value below species minimum', blocking: true }];
    mocks.applyEdit.mockRejectedValue(new mocks.MockEditPlanUnapplicableError(blockingErrors));

    const response = await POST(buildRequest(VALID_BODY));

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({ error: 'plan not applicable', blockingErrors });
  });

  it('returns 422 with subject and reason when applyEdit propagates MeasurementResolutionError from a mutating resolver', async () => {
    mocks.applyEdit.mockRejectedValue(new mocks.MockMeasurementResolutionError('species', 'missing', 'Species not found for tree resolution'));

    const response = await POST(buildRequest(VALID_BODY));

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({
      error: 'Species not found for tree resolution',
      subject: 'species',
      reason: 'missing'
    });
  });

  it('returns 200 with ApplyResult on happy path and forwards the session email as createdBy', async () => {
    const applyResult = {
      updatedIDs: { coremeasurements: 42 },
      applyErrors: [],
      editOperationID: 7,
      validationPending: true
    };
    mocks.applyEdit.mockResolvedValue(applyResult);

    const response = await POST(buildRequest(VALID_BODY));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(applyResult);
    expect(mocks.assertCanEditMeasurementScope).toHaveBeenCalledWith(
      expect.any(Object),
      { user: { email: 'mason@example.com', userStatus: 'field crew', sites: [{ schemaName: 'forestgeo_testing' }] } },
      {
        schema: 'forestgeo_testing',
        plotID: 1,
        censusID: 2
      }
    );
    expect(mocks.applyEdit).toHaveBeenCalledTimes(1);
    expect(mocks.applyEdit).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        schema: 'forestgeo_testing',
        plotID: 1,
        censusID: 2,
        dataType: 'measurementssummary',
        targetID: 42,
        newRow: { MeasuredDBH: 12.5 },
        expectedPlanHash: VALID_PLAN_HASH,
        createdBy: 'mason@example.com',
        role: 'field crew',
        assertAuthorizationFresh: expect.any(Function)
      })
    );
    expect(mocks.closeConnection).toHaveBeenCalled();
  });
});

describe('POST /api/edits/apply local Server-Timing', () => {
  const local = 'http://localhost:3000';
  const optIn = { host: 'localhost:3000', 'X-ForestGeo-Local-Timing': '1' };

  function request(origin: string, headers: HeadersInit) {
    return new NextRequest(origin + '/api/edits/apply', {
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
      now += 7;
    });
    const body = { synthetic: 'apply' };
    mocks.applyEdit.mockImplementation(async () => {
      now += 11;
      return body;
    });

    const response = await POST(request(origin, headers));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual(body);
    expect(mocks.assertCanEditMeasurementScope).toHaveBeenCalledTimes(1);
    expect(mocks.applyEdit).toHaveBeenCalledTimes(1);
    expect(mocks.closeConnection).toHaveBeenCalledTimes(1);
    expect(response.headers.get('Server-Timing')).toBe(enabled ? 'auth;dur=2, scope;dur=7, apply;dur=11' : null);
  });

  it.each([false, true])('keeps the opted-in Apply response and cleanup with a post-commit clock fault=%s', async fault => {
    vi.stubEnv('FORESTGEO_LOCAL_TIMING', '1');
    mocks.auth.mockResolvedValue({ user: { email: 'local@example.invalid', userStatus: 'field crew', sites: [] } });
    mocks.isValidSchema.mockReturnValue(true);
    mocks.assertCanEditMeasurementScope.mockResolvedValue(undefined);
    const body = { updatedIDs: { trees: 2 }, applyErrors: [], editOperationID: 1, validationPending: false };
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1);
    mocks.applyEdit.mockImplementationOnce(async () => {
      // The real applyEdit resolves after commit. Inject a fault only in the following observation.
      if (fault) {
        clock.mockImplementationOnce(() => {
          throw new Error('injected post-commit clock fault');
        });
      }
      return body;
    });

    const completion = POST(request(local, optIn));
    await Promise.allSettled([completion]);
    clock.mockRestore();

    expect(mocks.applyEdit).toHaveBeenCalledTimes(1);
    expect(mocks.closeConnection).toHaveBeenCalledTimes(1);
    await expect(completion, 'local observation must preserve the response after Apply commits').resolves.toMatchObject({ status: 200 });
    await expect((await completion).json()).resolves.toEqual(body);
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
    mocks.applyEdit.mockRejectedValue(new mocks.MockTargetNotFoundError(42));
    const missing = await POST(request(local, optIn));
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({ error: 'target not found' });
    expect(missing.headers.has('Server-Timing')).toBe(false);
    expect(mocks.closeConnection).toHaveBeenCalledTimes(1);
  });
});
