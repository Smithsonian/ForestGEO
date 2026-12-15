// POST /api/edits/apply — hash-checked apply entry point for single-row edits.
//
// Requires a `planHash` in the body (no public bypass). applyEdit owns the
// measurement scope lock and transaction; errors are translated to HTTP
// responses below.
import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { auth } from '@/auth';
import ConnectionManager from '@/lib/db/connectionmanager';
import { isValidSchema } from '@/lib/db/sqlsecurity';
import { HTTPResponses } from '@/config/macros';
import { DisallowedFieldError, EditPlanUnapplicableError, RoleForbiddenFieldError, TargetNotFoundError } from '@/config/editplan/analyzer';
import { MeasurementResolutionError } from '@/config/editplan/writers/resolvers-mutating';
import { SpeciesNotFoundError } from '@/config/editplan/rules/context';
import { applyEdit, HashDriftError, ScopeLockHeldError, SessionExpiredError } from '@/config/editplan/apply';
import { assertCanEditMeasurementScope, ScopeAccessError, ScopeBusyError } from '@/config/editplan/scopeguard';
import { InvalidClearError, InvalidFieldValueError } from '@/config/editplan/fieldpolicy';
import { assertSessionMayEdit, createFreshAuthorizationCheck, PendingUserEditForbiddenError } from '@/config/editplan/authorization';
import { requireSession } from '@/lib/auth-helpers';
import { formatEditServerTiming, isLocalEditTimingRequest } from '@/lib/telemetry/edit-server-timing';
import {
  SPECIES_CORRECTION_CONFLICT_CODE,
  SPECIES_CORRECTION_CONFLICT_MESSAGE,
  SpeciesCorrectionWriteConflictError
} from '@/config/editplan/tree-species-correction-writer';

export const runtime = 'nodejs';

const ApplyBody = z.object({
  schema: z.string(),
  plotID: z.number().int().positive(),
  censusID: z.number().int().positive(),
  dataType: z.enum(['measurementssummary', 'failedmeasurements']),
  targetID: z.number().int().positive(),
  newRow: z.record(z.string(), z.unknown()),
  planHash: z.string().length(64)
});

function readTimingClock(enabled: boolean): number | undefined {
  if (!enabled) return undefined;
  try {
    const now = performance.now();
    return Number.isFinite(now) ? now : undefined;
  } catch {
    return undefined;
  }
}

function elapsed(start: number | undefined, end: number | undefined): number | undefined {
  return start === undefined || end === undefined ? undefined : end - start;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const localTiming = process.env.FORESTGEO_LOCAL_TIMING === '1' && isLocalEditTimingRequest(request);
  const tEntry = readTimingClock(localTiming);
  const session = await auth();
  const tAuth = readTimingClock(localTiming);
  const authError = requireSession(session);
  if (authError) return authError;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json({ error: 'invalid JSON body' }, { status: HTTPResponses.BAD_REQUEST });
  }

  const parsed = ApplyBody.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json({ error: 'bad body', details: parsed.error.flatten() }, { status: HTTPResponses.BAD_REQUEST });
  }

  const body = parsed.data;
  if (!isValidSchema(body.schema)) {
    return NextResponse.json({ error: 'invalid schema' }, { status: HTTPResponses.BAD_REQUEST });
  }
  try {
    assertSessionMayEdit(session!);
  } catch (err) {
    if (err instanceof PendingUserEditForbiddenError) {
      return NextResponse.json({ error: 'pending users cannot edit measurements' }, { status: HTTPResponses.FORBIDDEN });
    }
    throw err;
  }

  const createdBy = session!.user?.email ?? session!.user?.name ?? 'unknown';

  const cm = ConnectionManager.getInstance();
  try {
    const tScopeStart = readTimingClock(localTiming);
    await assertCanEditMeasurementScope(cm, session!, {
      schema: body.schema,
      plotID: body.plotID,
      censusID: body.censusID
    });

    const tScopeEnd = readTimingClock(localTiming);
    const assertAuthorizationFresh = createFreshAuthorizationCheck(session!, {
      schema: body.schema,
      plotID: body.plotID,
      censusID: body.censusID
    });
    const tApplyStart = readTimingClock(localTiming);
    const result = await applyEdit(cm, {
      dataType: body.dataType,
      schema: body.schema,
      plotID: body.plotID,
      censusID: body.censusID,
      targetID: body.targetID,
      newRow: body.newRow,
      expectedPlanHash: body.planHash,
      createdBy,
      role: session!.user.userStatus,
      assertAuthorizationFresh
    });
    const tApplyEnd = readTimingClock(localTiming);
    const response = NextResponse.json(result, { status: HTTPResponses.OK });
    if (localTiming) {
      try {
        const timing = formatEditServerTiming({ auth: elapsed(tEntry, tAuth), scope: elapsed(tScopeStart, tScopeEnd), apply: elapsed(tApplyStart, tApplyEnd) });
        if (timing) response.headers.set('Server-Timing', timing);
      } catch {
        // Optional timing must leave the committed response intact.
      }
    }
    return response;
  } catch (err) {
    if (err instanceof SessionExpiredError) {
      return NextResponse.json({ error: 'session expired' }, { status: HTTPResponses.UNAUTHORIZED });
    }
    if (err instanceof ScopeAccessError) {
      return NextResponse.json({ error: 'scope forbidden' }, { status: HTTPResponses.FORBIDDEN });
    }
    if (err instanceof ScopeBusyError) {
      return NextResponse.json({ error: err.message }, { status: HTTPResponses.LOCKED });
    }
    if (err instanceof HashDriftError) {
      return NextResponse.json({ error: 'plan hash mismatch', freshPlan: err.freshPlan }, { status: HTTPResponses.CONFLICT });
    }
    if (err instanceof SpeciesCorrectionWriteConflictError) {
      return NextResponse.json(
        { error: SPECIES_CORRECTION_CONFLICT_MESSAGE, code: SPECIES_CORRECTION_CONFLICT_CODE },
        { status: HTTPResponses.UNPROCESSABLE_ENTITY }
      );
    }
    if (err instanceof ScopeLockHeldError) {
      return NextResponse.json({ error: 'scope locked' }, { status: HTTPResponses.LOCKED });
    }
    if (err instanceof RoleForbiddenFieldError) {
      return NextResponse.json({ error: 'role forbidden field', fields: err.fields, role: err.role }, { status: HTTPResponses.FORBIDDEN });
    }
    if (err instanceof EditPlanUnapplicableError) {
      return NextResponse.json({ error: 'plan not applicable', blockingErrors: err.blockingErrors }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (err instanceof MeasurementResolutionError) {
      return NextResponse.json({ error: err.message, subject: err.subject, reason: err.reason }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (err instanceof DisallowedFieldError) {
      return NextResponse.json({ error: 'disallowed fields', fields: err.fields }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (err instanceof InvalidClearError) {
      return NextResponse.json({ error: 'invalid clear', field: err.field }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (err instanceof InvalidFieldValueError) {
      return NextResponse.json({ error: 'invalid field value', field: err.field }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (err instanceof SpeciesNotFoundError) {
      return NextResponse.json({ error: 'species not found', code: err.code }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (err instanceof TargetNotFoundError) {
      return NextResponse.json({ error: 'target not found' }, { status: HTTPResponses.NOT_FOUND });
    }
    throw err;
  } finally {
    await cm.closeConnection();
  }
}
