import { NextRequest, NextResponse } from 'next/server';
import ConnectionManager from '@/lib/db/connectionmanager';
import { HTTPResponses } from '@/config/macros';
import ailogger from '@/ailogger';
import { fromBody, fromQuery, withRouteAuthz } from '@/lib/route-authz';
import { createValidationRunRecord, heartbeatValidationRunRecord, readLatestValidationRun, updateValidationRunRecord } from '@/lib/validations/run-records';
import { parseCreateRunBody, parseRunPatchBody } from '@/lib/validations/run-request';
import { VALIDATION_RUN_NOT_ACTIVE_CODE } from '@/config/validation-runner-utils';
import { INTERNAL_SERVER_ERROR_MESSAGE, toError } from '@/lib/errorhelpers';

export const runtime = 'nodejs';

const INVALID_RUN_REQUEST_MESSAGE = 'Invalid validation run request';
const RUN_NOT_ACTIVE_MESSAGE = 'Validation run is not active';
const SCOPE_LOCKED_REASON = 'A measurement operation is already in progress for this plot/census';

function invalidRequest() {
  return NextResponse.json({ error: INVALID_RUN_REQUEST_MESSAGE }, { status: HTTPResponses.INVALID_REQUEST });
}

async function readJsonBody(request: NextRequest): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    return { ok: true, body: await request.json() };
  } catch (error: unknown) {
    if (error instanceof SyntaxError) return { ok: false };
    throw error;
  }
}

/**
 * POST /api/validations/run — Create a new validation run.
 *
 * Thin wrapper over createValidationRunRecord (lib/validations/run-records.ts),
 * which owns the scope lock, dead-run takeover, insert, and prune logic. The body
 * shape is checked by parseCreateRunBody (lib/validations/run-request.ts).
 *
 * Per-site authorization is enforced by `withRouteAuthz` (see the wrapped
 * export below); it resolves the schema from the JSON body and rejects
 * out-of-scope requests with 403 before this handler runs.
 */
async function postHandler(request: NextRequest) {
  const json = await readJsonBody(request);
  const parsed = json.ok ? parseCreateRunBody(json.body) : json;
  if (!parsed.ok) return invalidRequest();
  const { schema, plotID, censusID, totalSteps, declaresHeartbeat } = parsed.data;

  const connectionManager = ConnectionManager.getInstance();
  try {
    const result = await createValidationRunRecord(connectionManager, schema, plotID, censusID, totalSteps, declaresHeartbeat);

    if (result.scopeLocked) return NextResponse.json({ conflict: true, reason: SCOPE_LOCKED_REASON }, { status: HTTPResponses.OK });
    if (result.conflict) {
      const { existingRunID, existingRunCompletedSteps, existingRunTotalSteps } = result;
      return NextResponse.json({ conflict: true, existingRunID, existingRunCompletedSteps, existingRunTotalSteps }, { status: HTTPResponses.OK });
    }
    return NextResponse.json({ runID: result.runID, conflict: false }, { status: HTTPResponses.OK });
  } catch (error: unknown) {
    ailogger.error('Error creating validation run:', toError(error));
    return NextResponse.json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, { status: HTTPResponses.INTERNAL_SERVER_ERROR });
  } finally {
    await connectionManager.closeConnection();
  }
}

/**
 * GET /api/validations/run?schema=&plotID=&censusID= — Get the latest run for
 * this plot+census, with whether it is running and alive (IsAlive).
 */
async function getHandler(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const schema = searchParams.get('schema');
  const plotID = searchParams.get('plotID');
  const censusID = searchParams.get('censusID');
  if (!schema || !plotID || !censusID) {
    return NextResponse.json({ error: 'Missing required parameters: schema, plotID, censusID' }, { status: HTTPResponses.INVALID_REQUEST });
  }

  const connectionManager = ConnectionManager.getInstance();
  try {
    const run = await readLatestValidationRun(connectionManager, schema, Number(plotID), Number(censusID));
    return NextResponse.json({ run }, { status: HTTPResponses.OK });
  } catch (error: unknown) {
    ailogger.error('Error fetching validation run:', toError(error));
    return NextResponse.json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, { status: HTTPResponses.INTERNAL_SERVER_ERROR });
  } finally {
    await connectionManager.closeConnection();
  }
}

/**
 * PATCH /api/validations/run — Renew a run's heartbeat, or update its progress or status.
 *
 * Thin wrapper over heartbeatValidationRunRecord and updateValidationRunRecord
 * (lib/validations/run-records.ts). A write that matched no live running row
 * answers 409 VALIDATION_RUN_NOT_ACTIVE.
 */
async function patchHandler(request: NextRequest) {
  const json = await readJsonBody(request);
  const parsed = json.ok ? parseRunPatchBody(json.body) : json;
  if (!parsed.ok) return invalidRequest();
  const patch = parsed.data;

  const connectionManager = ConnectionManager.getInstance();
  try {
    const accepted =
      patch.kind === 'heartbeat'
        ? await heartbeatValidationRunRecord(connectionManager, patch.schema, patch.runID)
        : await updateValidationRunRecord(connectionManager, patch.schema, patch.runID, patch.update);

    if (!accepted) {
      return NextResponse.json({ error: RUN_NOT_ACTIVE_MESSAGE, code: VALIDATION_RUN_NOT_ACTIVE_CODE }, { status: HTTPResponses.CONFLICT });
    }
    return NextResponse.json({ success: true }, { status: HTTPResponses.OK });
  } catch (error: unknown) {
    ailogger.error('Error updating validation run:', toError(error));
    return NextResponse.json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, { status: HTTPResponses.INTERNAL_SERVER_ERROR });
  } finally {
    await connectionManager.closeConnection();
  }
}

// Per-method schema resolvers: POST/PATCH read the schema from the JSON body,
// GET reads it from the query string. Each method enforces per-site authz
// before its handler runs.
export const POST = withRouteAuthz('validations/run', postHandler, { schema: fromBody('schema') });
export const GET = withRouteAuthz('validations/run', getHandler, { schema: fromQuery('schema') });
export const PATCH = withRouteAuthz('validations/run', patchHandler, { schema: fromBody('schema') });
