import { auth } from '@/auth';
import { authenticatedSessionIdentity } from '@/lib/changelog/identity';
import { NextRequest, NextResponse } from 'next/server';
import { HTTPResponses } from '@/config/macros';
import ConnectionManager from '@/lib/db/connectionmanager';
import { validateSchemaOrThrow } from '@/lib/db/sqlsecurity';
import ailogger from '@/ailogger';
import { toError, INTERNAL_SERVER_ERROR_MESSAGE } from '@/lib/errorhelpers';
import { moveTemporaryBatchToFailedMeasurements } from '@/lib/batchfailuretransfer';
import { requireUploadSessionOwnership, UploadSessionOwnershipError, UploadSessionState } from '@/config/uploadsessiontracker';
import { buildCensusNotReplacedConflictBody, isUnreplacedCleanReuploadSession } from '@/lib/uploads/upload-session-replacement-marker';
import { fromQuery, withRouteAuthz, type RouteContext } from '@/lib/route-authz';
import { BatchFamilyScopeError, discoverBatchFamily, familyRootOf, isArcgisCommitBatchShape } from '@/lib/uploads/batch-family';
import { inferSystemFailureKind } from '@/config/measurementerrors';
import { ChangelogWriteError } from '@/lib/changelog/record-mutation';

// Force Node.js runtime for database and Azure SDK compatibility
// mysql2 and @azure/storage-* are not compatible with Edge Runtime
export const runtime = 'nodejs';

// Advisory only — see setupbulkprocedure for the full explanation. Next.js
// records maxDuration in the build manifest but only Vercel enforces it; on
// Azure App Service this non-streaming route is cut off with a 504 at the
// load balancer's fixed ~240s idle timeout regardless of the value here.
export const maxDuration = 900;

// FAILURE PROCESS -- IF A BATCH EXCEEDS ALLOWED ATTEMPTS, MOVE IT TO FAILED & MOVE ON
// Phase-3: user→schema membership via guard; requireUploadSessionOwnership retains plot/census token ownership.
async function handler(request: NextRequest, context: RouteContext) {
  const schema = request.nextUrl.searchParams.get('schema');
  const failureReason = (request.nextUrl.searchParams.get('reason') || 'Batch moved after max attempts').slice(0, 255);
  const { fileID, batchID } = (await context.params) as { fileID: string; batchID: string };
  if (!schema || !fileID || !batchID) {
    return new NextResponse(JSON.stringify({ error: 'Missing parameters' }), { status: HTTPResponses.INVALID_REQUEST });
  }
  const sessionId = request.headers.get('x-upload-session-id');
  if (!sessionId) {
    return new NextResponse(JSON.stringify({ error: 'Upload session is required for batch failure handling' }), { status: HTTPResponses.CONFLICT });
  }

  try {
    validateSchemaOrThrow(schema);
  } catch (error: any) {
    return new NextResponse(JSON.stringify({ error: error.message }), { status: HTTPResponses.INVALID_REQUEST });
  }

  const connectionManager = ConnectionManager.getInstance();
  let operationError: unknown;
  try {
    if (!isArcgisCommitBatchShape(familyRootOf(batchID)) && (await isUnreplacedCleanReuploadSession(connectionManager, schema, sessionId))) {
      ailogger.warn(`Refused ${fileID}-${batchID} for session ${sessionId}: its Clean Re-Upload has not replaced the census`);
      return new NextResponse(JSON.stringify(buildCensusNotReplacedConflictBody(sessionId, fileID, batchID)), { status: HTTPResponses.CONFLICT });
    }
    const family = await discoverBatchFamily((sql, params) => connectionManager.executeQuery(sql, params), schema, fileID, batchID);
    if (family) {
      await requireUploadSessionOwnership({
        schema,
        sessionId,
        plotId: family.plotID,
        censusId: family.censusID,
        allowedStates: [UploadSessionState.PROCESSING, UploadSessionState.COLLAPSING],
        contextLabel: `batch failure handling for ${fileID}-${batchID}`
      });
    }

    if (!family) return NextResponse.json({ temp: true }, { status: HTTPResponses.OK });
    const auditContext = {
      changedBy: authenticatedSessionIdentity((await auth())?.user),
      plotID: family.plotID,
      censusID: family.censusID
    };

    // The client reports whatever killed its setupbulkprocedure request as free
    // text. A transport failure (front-end 504, aborted fetch) means these rows
    // were never judged, so they must not be recorded as ingestion SQL errors.
    const failureKind = inferSystemFailureKind(failureReason);

    // Each member commits on its own, like setup's per-sub-batch transactions, so a
    // request cut off by the load balancer keeps the members already moved and a
    // retry rediscovers only what is still staged.
    let movedRows = 0;
    for (const member of family.members) {
      movedRows += await moveTemporaryBatchToFailedMeasurements(
        connectionManager,
        schema,
        fileID,
        member.batchID,
        failureReason,
        failureKind,
        undefined,
        auditContext
      );
    }
    ailogger.warn(
      `Moved ${movedRows} temporary rows from ${family.members.length} family members to unresolved coremeasurements for ${fileID}-${batchID}. Reason: ${failureReason}`
    );
  } catch (error: any) {
    operationError = error;
    if (error instanceof UploadSessionOwnershipError) {
      return new NextResponse(JSON.stringify({ error: error.message }), { status: error.status });
    }
    if (error instanceof BatchFamilyScopeError) {
      return new NextResponse(JSON.stringify({ error: error.message }), { status: HTTPResponses.CONFLICT });
    }
    ailogger.error(`failure transfer for ${fileID}-${batchID}:`, error);
    return new NextResponse(
      JSON.stringify({
        error: 'Failure transfer to unresolved coremeasurements detected.',
        details: error instanceof ChangelogWriteError ? 'Unable to record failure history. Please retry.' : INTERNAL_SERVER_ERROR_MESSAGE
      }),
      { status: HTTPResponses.INTERNAL_SERVER_ERROR }
    );
  } finally {
    try {
      await connectionManager.closeConnection();
    } catch (closeError) {
      if (operationError === undefined) throw closeError;
      ailogger.error(`Failed to close failure-transfer connection for ${fileID}-${batchID}:`, toError(closeError));
    }
  }
  return new NextResponse(JSON.stringify({ temp: true }), { status: HTTPResponses.OK });
}

export const GET = withRouteAuthz('setupbulkfailure/[fileID]/[batchID]', handler, { schema: fromQuery('schema') });
