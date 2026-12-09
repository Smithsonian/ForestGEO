import { NextRequest, NextResponse } from 'next/server';
import { HTTPResponses } from '@/config/macros';
import ConnectionManager from '@/lib/db/connectionmanager';
import ailogger from '@/ailogger';
import { validateSchemaOrThrow } from '@/lib/db/sqlsecurity';
import { requireUploadSessionOwnership, UploadSessionOwnershipError, UploadSessionState } from '@/config/uploadsessiontracker';
import { buildCensusNotReplacedConflictBody, isUnreplacedCleanReuploadSession } from '@/lib/uploads/upload-session-replacement-marker';
import { ingestBatch, IngestBatchAbortedError, OversizedSubBatchError, type IngestBatchResult } from '@/lib/uploads/ingest-batch';
import { BatchFamilyScopeError, discoverBatchFamily, familyRootOf, isArcgisCommitBatchShape } from '@/lib/uploads/batch-family';
import { SETUP_FAILURE_CODES, setupFailureSummary } from '@/lib/uploads/setup-failure';
import { fromQuery, withRouteAuthz, type RouteContext } from '@/lib/route-authz';
import { auth } from '@/auth';
import { authenticatedSessionIdentity } from '@/lib/changelog/identity';
import { getErrorCode } from '@/lib/errorhelpers';
import { TransactionCommitOutcomeUnknownError } from '@/lib/db/transactionerrors';

// Force Node.js runtime for database and Azure SDK compatibility
// mysql2 and @azure/storage-* are not compatible with Edge Runtime
export const runtime = 'nodejs';

// ADVISORY ONLY on Azure. Next.js merely records maxDuration in the build
// manifest; Vercel is what enforces it, and we self-host. The real ceiling is
// Azure App Service's ~240s load-balancer idle timeout, which is fixed at the
// hardware layer and cannot be raised by any app setting. A non-streaming
// response that takes longer is severed with a 504 no matter what this says —
// exactly the 2026-07-27 Harvard incident, where a 106k-row ingest died at 240s
// while this file claimed a 15-minute budget. Anything that can outrun 240s
// belongs on the background-jobs path (app/api/uploadjobs), not this request.
export const maxDuration = 900;

// Non-standard nginx status code for "client closed request"; preserved from
// the pre-extraction handler so callers see the same abort signal.
const HTTP_CLIENT_CLOSED_REQUEST = 499;

function isRequestAborted(request: NextRequest): boolean {
  try {
    request.headers.get('x-check');
    return false;
  } catch {
    return true;
  }
}

function noDataFoundResponse(): NextResponse {
  return new NextResponse(JSON.stringify({ attemptsNeeded: 0, batchFailedButHandled: false, message: 'No data found' }), { status: HTTPResponses.OK });
}

// Phase-3: user→schema membership via guard; requireUploadSessionOwnership retains plot/census token ownership.
async function handler(request: NextRequest, context: RouteContext) {
  const schema = request.nextUrl.searchParams.get('schema');
  const { fileID, batchID } = (await context.params) as { fileID: string; batchID: string };
  if (!schema || !fileID || !batchID) {
    return new NextResponse(JSON.stringify({ error: 'Missing parameters' }), { status: HTTPResponses.INVALID_REQUEST });
  }

  const sessionId = request.headers.get('x-upload-session-id');
  if (!sessionId) {
    return new NextResponse(JSON.stringify({ error: 'Upload session is required for batch processing' }), { status: HTTPResponses.CONFLICT });
  }
  ailogger.info(`Processing batch ${fileID}-${batchID} for session ${sessionId}`);

  // Validate the schema name up front so an invalid schema surfaces as
  // INVALID_REQUEST instead of a setup failure deeper in the pipeline.
  try {
    validateSchemaOrThrow(schema);
  } catch (error: any) {
    ailogger.error(`Invalid schema in setupbulkprocedure: ${schema}`);
    return new NextResponse(JSON.stringify({ error: error.message }), { status: HTTPResponses.INVALID_REQUEST });
  }

  const connectionManager = ConnectionManager.getInstance();
  let authorizedScope: { plotID: number; censusID: number } | undefined;

  // Upload-session ownership is a route-only concern: derive the plot/census
  // scope from the staged rows, then verify this session owns that scope.
  //
  // The scope must come from the whole batch FAMILY, not just the unsuffixed
  // BatchID. Staging normally writes every row under `<batchID>__subNNN` (and a
  // fallback split or an interrupted attempt can leave them there too), so an
  // exact-match lookup finds nothing — which is how
  // the 2026-07-27 Harvard retry returned 200 "No data found" in 31ms while
  // 106,227 rows were still staged. Only a genuinely empty family may return
  // early; otherwise authorize the discovered scope and let ingestBatch resume.
  try {
    if (!isArcgisCommitBatchShape(familyRootOf(batchID)) && (await isUnreplacedCleanReuploadSession(connectionManager, schema, sessionId))) {
      ailogger.warn(`Refused ${fileID}-${batchID} for session ${sessionId}: its Clean Re-Upload has not replaced the census`);
      return new NextResponse(JSON.stringify(buildCensusNotReplacedConflictBody(sessionId, fileID, batchID)), { status: HTTPResponses.CONFLICT });
    }
    const family = await discoverBatchFamily((sql, sqlParams) => connectionManager.executeQuery(sql, sqlParams), schema, fileID, batchID);

    if (!family) {
      ailogger.warn(`No temporary rows found for ${fileID}-${batchID} (original ID or sub-batch family)`);
      return noDataFoundResponse();
    }

    ailogger.debug(`Batch family ${fileID}-${batchID} has ${family.orphanedSubBatchIDs.length} sub-batch member(s) holding ${family.totalRows} row(s)`);

    await requireUploadSessionOwnership({
      schema,
      sessionId,
      plotId: family.plotID,
      censusId: family.censusID,
      allowedStates: [UploadSessionState.UPLOADED, UploadSessionState.PROCESSING],
      contextLabel: `batch processing for ${fileID}-${batchID}`
    });
    authorizedScope = { plotID: family.plotID, censusID: family.censusID };
  } catch (setupError: any) {
    if (setupError instanceof UploadSessionOwnershipError) {
      return new NextResponse(JSON.stringify({ error: setupError.message, fileID, batchID }), { status: setupError.status });
    }
    if (setupError instanceof BatchFamilyScopeError) {
      ailogger.error(`Ambiguous batch family for ${fileID}-${batchID}: ${setupError.message}`);
      return new NextResponse(JSON.stringify({ error: setupError.message, fileID, batchID }), { status: HTTPResponses.CONFLICT });
    }
    ailogger.error(`Setup phase failed for ${fileID}-${batchID}: ${setupError.message}`, setupError);
    return new NextResponse(JSON.stringify({ error: setupFailureSummary(getErrorCode(setupError)), fileID, batchID }), {
      status: HTTPResponses.SERVICE_UNAVAILABLE
    });
  }

  // withRouteAuthz already authenticated this request and does not forward the
  // session to the handler, so it is re-resolved here for the audit identity
  // (same pattern as changelogChangedBy in config/macros/coreapifunctions.ts).
  // MUST be the authenticated session, never a client-supplied field.
  const changedBy = authenticatedSessionIdentity((await auth())?.user);

  let result: IngestBatchResult;
  try {
    result = await ingestBatch(connectionManager, {
      schema,
      fileID,
      batchID,
      expectedScope: authorizedScope!,
      isAborted: () => isRequestAborted(request),
      changedBy
    });
  } catch (error: any) {
    if (error instanceof IngestBatchAbortedError) {
      return new NextResponse(JSON.stringify({ error: 'Client disconnected', aborted: true }), { status: HTTP_CLIENT_CLOSED_REQUEST });
    }
    // Phase-1 (setup) errors and an unknown COMMIT outcome (#563) escape ingestBatch; other sub-batch
    // failures are handled internally by moving rows to unresolved coremeasurements.
    if (error instanceof OversizedSubBatchError) {
      ailogger.warn(`Oversized sub-batch for ${fileID}-${batchID}: ${error.message}`);
      return new NextResponse(
        JSON.stringify({ error: setupFailureSummary(SETUP_FAILURE_CODES.oversizedSubBatch), code: SETUP_FAILURE_CODES.oversizedSubBatch }),
        {
          status: HTTPResponses.UNPROCESSABLE_ENTITY
        }
      );
    }
    ailogger.error(`Ingestion failed for ${fileID}-${batchID}: ${error.message}`, error);
    return new NextResponse(JSON.stringify({ error: ingestionFailureMessage(error), fileID, batchID }), {
      status: HTTPResponses.SERVICE_UNAVAILABLE
    });
  }

  if (result.noDataFound) {
    return noDataFoundResponse();
  }

  const totalAttempts = result.subBatchResults.reduce((sum, r) => sum + r.attemptsNeeded, 0);
  const anyFailed = result.subBatchResults.some(r => r.batchFailedButHandled);
  const failedSubBatchCount = result.subBatchResults.filter(r => r.batchFailedButHandled).length;

  return new NextResponse(
    JSON.stringify({
      attemptsNeeded: totalAttempts,
      batchFailedButHandled: anyFailed,
      subBatchCount: result.processedSubBatches,
      totalDurationMs: result.totalDurationMs,
      message: anyFailed
        ? `${failedSubBatchCount} of ${result.processedSubBatches} sub-batches had failures (handled)`
        : `All ${result.processedSubBatches} sub-batch(es) processed successfully`
    }),
    { status: HTTPResponses.OK }
  );
}

/** These two errors carry app-written text; any other failure may carry SQL text. */
function ingestionFailureMessage(error: unknown): string {
  if (error instanceof BatchFamilyScopeError || error instanceof TransactionCommitOutcomeUnknownError) return error.message;
  return setupFailureSummary(getErrorCode(error));
}

export const GET = withRouteAuthz('setupbulkprocedure/[fileID]/[batchID]', handler, { schema: fromQuery('schema') });
