import { NextRequest, NextResponse } from 'next/server';
import { HTTPResponses } from '@/config/macros';
import { auth } from '@/auth';
import ailogger from '@/ailogger';
import ConnectionManager from '@/lib/db/connectionmanager';
import { getSessionUserIds } from '@/lib/auth-helpers';
import { authenticatedSessionIdentity } from '@/lib/changelog/identity';
import { fromBody, withRouteAuthz } from '@/lib/route-authz';
import { INTERNAL_SERVER_ERROR_MESSAGE, toError } from '@/lib/errorhelpers';
import { UploadMode } from '@/config/uploadmodes';
import { getSession, requireUploadSessionOwnership, UploadSessionOwnershipError, UploadSessionState } from '@/config/uploadsessiontracker';
import { assertCallerBatchIDAllowed, ReservedBatchIDError } from '@/lib/uploads/batch-family';
import {
  CensusReplacementBudgetSpentError,
  CensusReplacementIncompleteError,
  NothingStoredForReplacementError,
  replaceCensusForCleanReupload,
  StagedRowsMismatchError,
  type IncomingBatch
} from '@/lib/uploads/stage-measurements';

export const runtime = 'nodejs';

export const CENSUS_REPLACEMENT_REQUEST_BUDGET_MS = 120_000;
const UPLOAD_SESSION_HEADER = 'x-upload-session-id';

interface CensusReplacementResponse {
  completed: boolean;
  deletedRows: number;
}

function jsonResponse(body: object, status: HTTPResponses): NextResponse {
  return new NextResponse(JSON.stringify(body), { status });
}

function parseDeclaredFiles(body: unknown): IncomingBatch[] | null {
  const files = (body as { files?: unknown } | null)?.files;
  if (!Array.isArray(files) || files.length === 0) return null;
  const declared: IncomingBatch[] = [];
  for (const file of files) {
    const { fileName, batchID, expectedRows } = (file ?? {}) as Record<string, unknown>;
    if (typeof fileName !== 'string' || fileName.length === 0 || typeof batchID !== 'string' || batchID.length === 0) return null;
    if (typeof expectedRows !== 'number' || !Number.isSafeInteger(expectedRows) || expectedRows < 0) return null;
    try {
      assertCallerBatchIDAllowed(batchID);
    } catch (error: unknown) {
      if (error instanceof ReservedBatchIDError) return null;
      throw error;
    }
    declared.push({ fileName, batchID, expectedRows });
  }
  const distinctFileNames = new Set(declared.map(file => file.fileName));
  const distinctBatchIDs = new Set(declared.map(file => file.batchID));
  return distinctFileNames.size === declared.length && distinctBatchIDs.size === declared.length ? declared : null;
}

async function handler(request: NextRequest): Promise<NextResponse> {
  const sessionId = request.headers.get(UPLOAD_SESSION_HEADER);
  const body = await request.json().catch(() => null);
  const schema = (body as { schema?: string } | null)?.schema;
  const declaredFiles = parseDeclaredFiles(body);
  if (!sessionId || !schema || !declaredFiles) {
    return jsonResponse(
      { error: `The ${UPLOAD_SESSION_HEADER} header and a schema and a non-empty list of distinct files are required` },
      HTTPResponses.BAD_REQUEST
    );
  }

  const uploadSession = await getSession(schema, sessionId);
  if (!uploadSession) return jsonResponse({ error: `Upload session ${sessionId} was not found` }, HTTPResponses.NOT_FOUND);
  const authenticatedSession = (await auth())!;
  const allowedUserIds = new Set(getSessionUserIds(authenticatedSession));
  if (!allowedUserIds.has(uploadSession.userId)) {
    return jsonResponse({ error: 'Upload session does not belong to the authenticated user' }, HTTPResponses.FORBIDDEN);
  }

  try {
    await requireUploadSessionOwnership({
      schema,
      sessionId,
      plotId: uploadSession.plotId,
      censusId: uploadSession.censusId,
      allowedStates: [UploadSessionState.UPLOADED],
      contextLabel: 'census replacement'
    });
    if (uploadSession.mode !== UploadMode.CLEAN_REUPLOAD) {
      return jsonResponse({ error: `Upload session ${sessionId} is not a Clean Re-Upload; no census is replaced` }, HTTPResponses.CONFLICT);
    }
    if (declaredFiles.length !== uploadSession.totalChunks) {
      return jsonResponse(
        { error: `Upload session ${sessionId} has ${uploadSession.totalChunks} file(s), not ${declaredFiles.length}. The existing census data was kept.` },
        HTTPResponses.CONFLICT
      );
    }

    const replacement = await replaceCensusForCleanReupload(ConnectionManager.getInstance(), {
      schema,
      plotID: uploadSession.plotId,
      censusID: uploadSession.censusId,
      uploadSessionID: sessionId,
      incomingBatches: declaredFiles,
      changedBy: authenticatedSessionIdentity(authenticatedSession.user),
      deadlineAt: Date.now() + CENSUS_REPLACEMENT_REQUEST_BUDGET_MS
    });
    const response: CensusReplacementResponse = { completed: true, deletedRows: replacement.deletedRows };
    return jsonResponse(response, HTTPResponses.OK);
  } catch (error: unknown) {
    if (error instanceof CensusReplacementBudgetSpentError) {
      const response: CensusReplacementResponse = { completed: false, deletedRows: 0 };
      return jsonResponse(response, HTTPResponses.OK);
    }
    if (error instanceof NothingStoredForReplacementError) return jsonResponse({ error: error.message }, HTTPResponses.UNPROCESSABLE_ENTITY);
    if (error instanceof UploadSessionOwnershipError) return jsonResponse({ error: error.message }, error.status);
    if (error instanceof CensusReplacementIncompleteError || error instanceof StagedRowsMismatchError) {
      return jsonResponse({ error: error.message }, HTTPResponses.CONFLICT);
    }
    ailogger.error(`Census replacement failed for upload session ${sessionId}`, toError(error));
    return jsonResponse({ error: INTERNAL_SERVER_ERROR_MESSAGE }, HTTPResponses.INTERNAL_SERVER_ERROR);
  }
}

export const POST = withRouteAuthz('uploadsession/censusreplacement', handler, { schema: fromBody('schema') });
