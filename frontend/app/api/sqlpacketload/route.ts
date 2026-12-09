import ConnectionManager from '@/lib/db/connectionmanager';
import { HTTPResponses, InsertUpdateProcessingProps } from '@/config/macros';
import { FileRow, FileRowSet, normalizeSourceFormat, SourceFormat } from '@/config/macros/formdetails';
import { NextRequest, NextResponse } from 'next/server';
import { Plot } from '@/lib/db/definitions/zones';
import { OrgCensus } from '@/lib/db/definitions/timekeeping';
import { insertOrUpdate } from '@/components/processors/processorhelperfunctions';
import { generateShortBatchID } from '@/config/utils';
import { getCookie } from '@/app/actions/cookiemanager';
import ailogger from '@/ailogger';
import { auth } from '@/auth';
import { format } from 'mysql2/promise';
import { isValidSchema, safeFormatQuery } from '@/lib/db/sqlsecurity';
import crypto from 'crypto';
import { requireUploadSessionOwnership, UploadSessionOwnershipError, UploadSessionState as TrackedUploadSessionState } from '@/config/uploadsessiontracker';
import { normalizeUploadMode, UploadMode } from '@/config/uploadmodes';
import { QUADRAT_OVERLAP_ACKNOWLEDGMENT_STATEMENT, type QuadratOverlapSummary } from '@/lib/provisioning/quadrat-collection-validation';
import { QuadratGeometryValidationError, QuadratOverlapAcknowledgmentRequiredError, writeQuadratUpload } from '@/lib/ingestion/quadrat-write-boundary';
import { QUADRAT_OVERLAP_ACKNOWLEDGMENT_REQUIRED_CODE } from '@/lib/ingestion/quadrat-overlap-contract';
import { requireSession } from '@/lib/auth-helpers';
import { authenticatedSessionIdentity } from '@/lib/changelog/identity';
import { assertSchemaAccess } from '@/lib/authz';
import { isColumnMappingShape } from '@/lib/column-mapping/mapping';
import { withPlainRejectedRowDates } from '@/lib/column-mapping/measurement-rows';
import {
  EmptyMeasurementUploadError,
  InvalidFirstRowOrdinalError,
  MeasurementChunkResolutionError,
  parseFirstRowOrdinal,
  stageMeasurementChunk,
  type StageChunkInput
} from '@/lib/uploads/stage-measurements';
import {
  BatchIDContainsSubBatchSeparatorError,
  buildSubBatchPattern,
  LIKE_ESCAPE_CLAUSE,
  MAX_ORIGINAL_BATCH_ID_LENGTH,
  OriginalBatchIDTooLongError,
  ReservedBatchIDError,
  SUB_BATCH_SEPARATOR,
  SubBatchOrdinalOverflowError
} from '@/lib/uploads/batch-family';
import {
  type FixedDataProcessingResult,
  ReferenceUploadValidationError,
  upsertAttributeRows,
  upsertPersonnelRows,
  upsertSpeciesRows
} from '@/lib/uploads/reference-data-writers';
import { measurementFileIDValidationError } from '@/lib/uploads/file-names';
import { ReferenceReplacementInProgressError } from '@/lib/uploads/upload-session-replacement-marker';
import { referenceUploadRowLimitError } from '@/lib/uploads/reference-upload-limits';
import { TransactionCommitOutcomeUnknownError } from '@/lib/db/transactionerrors';
import { INTERNAL_SERVER_ERROR_MESSAGE, toError } from '@/lib/errorhelpers';
import { dataTooLongMessage } from '@/lib/db/datatoolong';
import { UPLOAD_REFUSED_CODE, UploadRefusedError } from '@/lib/uploads/upload-refused-error';

const REFERENCE_REPLACEMENT_IN_PROGRESS_CODE = 'REFERENCE_REPLACEMENT_IN_PROGRESS';
const UPLOAD_SCOPE_REQUIRED_CODE = 'UPLOAD_SCOPE_REQUIRED';
const UPLOAD_SESSION_CONFLICT_MESSAGE = 'Upload session conflict';
const SESSION_MODE_MISMATCH_MESSAGE = 'Upload session was created for a different upload mode; restart the upload';
const STALE_SESSION_REASON = 'stale_session';
const COMMIT_OUTCOME_UNKNOWN_MESSAGE =
  'The database did not confirm whether the last part of this file was saved. Check the uploaded data before sending this file again.';

/**
 * Generate idempotency key for a batch of data
 * This allows us to detect and skip duplicate submissions
 * IMPORTANT: Uses content hash to differentiate chunks from the same file
 */
function generateIdempotencyKey(fileName: string, plotId: number, censusId: number, rowCount: number, contentHash: string): string {
  return `${fileName}_${plotId}_${censusId}_${rowCount}_${contentHash}`;
}

/**
 * Generate a hash of the chunk content for idempotency checking
 * CRITICAL: Hashes ALL rows in the chunk to uniquely identify this specific chunk
 * This prevents false duplicate detection when different chunks have the same row count
 *
 * Uses full SHA-256 hash (64 chars) instead of truncated MD5 for:
 * - Stronger collision resistance
 * - Better uniqueness guarantees for large datasets
 */
function hashChunkContent(fileRowSet: FileRowSet): string {
  const rows = Object.values(fileRowSet);
  if (rows.length === 0) return 'empty';
  // Sort rows by a consistent key to ensure same data produces same hash regardless of order
  const sortedRows = rows.map(row => JSON.stringify(row)).sort();
  const data = sortedRows.join('|');
  // Use full SHA-256 hash for better collision resistance
  return crypto.createHash('sha256').update(data).digest('hex');
}

function toPositiveInteger(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

const MEASUREMENT_CHUNK_SEQUENCE_INVALID_CODE = 'MEASUREMENT_CHUNK_SEQUENCE_INVALID';

/** Optional positive chunk position; reject ambiguous string spellings and unsafe integers. */
function parseChunkSequence(value: unknown): { ok: true; value: number | undefined } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: undefined };
  if (typeof value !== 'number' && typeof value !== 'string') return { ok: false };
  if (typeof value === 'string' && !/^[1-9]\d*$/.test(value)) return { ok: false };
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return { ok: false };
  return { ok: true, value: parsed };
}

function buildMeasurementScopeErrorResponse(status: HTTPResponses, message: string, details: Record<string, unknown>): NextResponse {
  return new NextResponse(
    JSON.stringify({
      responseMessage: 'Measurement upload context mismatch',
      error: message,
      details
    }),
    { status }
  );
}

async function insertQuadratOverlapAcknowledgmentEvent(
  connectionManager: ConnectionManager,
  schema: string,
  fileName: string,
  uploadMode: UploadMode,
  uploadSessionId: string | null,
  plotID: number | undefined,
  censusID: number | undefined,
  sessionUser: unknown,
  summaries: QuadratOverlapSummary[],
  transactionID: string
): Promise<void> {
  const changedBy = authenticatedSessionIdentity(sessionUser);
  const layoutSignatures = summaries.map(summary => summary.layoutSignature).sort();
  const recordID = crypto
    .createHash('sha256')
    .update([schema, plotID ?? '', censusID ?? '', fileName, uploadSessionId ?? '', ...layoutSignatures].join('#'))
    .digest('hex')
    .slice(0, 40);
  const eventState = JSON.stringify({
    statement: QUADRAT_OVERLAP_ACKNOWLEDGMENT_STATEMENT,
    acknowledgedBy: changedBy,
    fileName,
    uploadMode,
    uploadSessionId,
    summaries
  });
  // Keep acknowledgment provenance immutable and avoid the file_upload JSON merge entirely.
  // The deterministic RecordID makes a retry of the same upload event idempotent.
  const insertSQL = safeFormatQuery(
    schema,
    `INSERT INTO ??.unifiedchangelog
       (TableName, RecordID, Operation, NewRowState, ChangeTimestamp, ChangedBy, PlotID, CensusID)
     SELECT ?, ?, 'INSERT', ?, NOW(), ?, ?, ?
     WHERE NOT EXISTS (
       SELECT 1
       FROM ??.unifiedchangelog
       WHERE TableName = 'quadrat_overlap_acknowledgment'
         AND RecordID = ?
         AND Operation = 'INSERT'
     )`
  );
  await connectionManager.executeQuery(
    insertSQL,
    ['quadrat_overlap_acknowledgment', recordID, eventState, changedBy, plotID, censusID, recordID],
    transactionID
  );
}

function isSupportedUploadMode(value: unknown): value is UploadMode {
  return value === UploadMode.CLEAN_REUPLOAD || value === UploadMode.REVISIONS;
}

async function rollbackPreservingOriginalError(connectionManager: ConnectionManager, transactionID: string, context: Record<string, unknown>): Promise<void> {
  try {
    await connectionManager.rollbackTransaction(transactionID);
  } catch (rollbackError: unknown) {
    const error = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError));
    ailogger.error(`Failed to roll back transaction ${transactionID}; preserving the original upload error`, error, context);
  }
}

function isRetryableUploadError(error: unknown): boolean {
  if (error instanceof TransactionCommitOutcomeUnknownError) return false;
  if (!(error instanceof Error)) return false;

  const candidate = error as Error & { code?: string };
  return (
    candidate.message.includes('Lock wait timeout') ||
    candidate.message.includes('Deadlock') ||
    candidate.message.includes('Connection lost') ||
    candidate.message.includes('server has gone away') ||
    candidate.code === 'PROTOCOL_CONNECTION_LOST' ||
    candidate.code === 'ECONNRESET'
  );
}

function getUploadRetryDelayMs(attemptNumber: number): number {
  return Math.min(1000 * Math.pow(2, attemptNumber - 1), 10000);
}

async function validateMeasurementUploadScope(
  connectionManager: ConnectionManager,
  schema: string,
  fileName: string,
  batchID: string,
  plot: Plot | undefined,
  census: OrgCensus | undefined
): Promise<{ plotID: number; censusID: number } | NextResponse> {
  const bodyPlotID = toPositiveInteger(plot?.plotID);
  const bodyCensusID = toPositiveInteger(census?.dateRanges?.[0]?.censusID);
  const cookiePlotID = toPositiveInteger(await getCookie('plotID'));
  const cookieCensusID = toPositiveInteger(await getCookie('censusID'));

  if (bodyPlotID !== null && cookiePlotID !== null && bodyPlotID !== cookiePlotID) {
    ailogger.warn(`Measurement upload for ${fileName} has plotID mismatch between request body and cookie; preferring request body`, {
      fileName,
      batchID,
      bodyPlotID,
      cookiePlotID
    });
  }

  if (bodyCensusID !== null && cookieCensusID !== null && bodyCensusID !== cookieCensusID) {
    ailogger.warn(`Measurement upload for ${fileName} has censusID mismatch between request body and cookie; preferring request body`, {
      fileName,
      batchID,
      bodyCensusID,
      cookieCensusID
    });
  }

  const resolvedPlotID = bodyPlotID ?? cookiePlotID;
  const resolvedCensusID = bodyCensusID ?? cookieCensusID;

  if (resolvedPlotID === null || resolvedCensusID === null) {
    return buildMeasurementScopeErrorResponse(HTTPResponses.INVALID_REQUEST, 'Missing plotID or censusID for measurement upload', {
      fileName,
      batchID,
      bodyPlotID,
      bodyCensusID,
      cookiePlotID,
      cookieCensusID
    });
  }

  const censusScopeSQL = format(`SELECT PlotID FROM ??.census WHERE CensusID = ? LIMIT 1`, [schema]);
  const censusScopeResult = await connectionManager.executeQuery(censusScopeSQL, [resolvedCensusID]);
  const censusPlotID = toPositiveInteger(censusScopeResult?.[0]?.PlotID);

  if (censusPlotID === null) {
    ailogger.warn(`Rejected measurement upload for ${fileName}: census ${resolvedCensusID} not found in schema ${schema}`, {
      fileName,
      batchID,
      resolvedPlotID,
      resolvedCensusID
    });
    return buildMeasurementScopeErrorResponse(HTTPResponses.INVALID_REQUEST, `Census ${resolvedCensusID} was not found in schema ${schema}`, {
      fileName,
      batchID,
      resolvedPlotID,
      resolvedCensusID
    });
  }

  if (censusPlotID !== resolvedPlotID) {
    ailogger.warn(`Rejected measurement upload for ${fileName}: census ${resolvedCensusID} belongs to plot ${censusPlotID}, not ${resolvedPlotID}`, {
      fileName,
      batchID,
      resolvedPlotID,
      resolvedCensusID,
      censusPlotID
    });
    return buildMeasurementScopeErrorResponse(HTTPResponses.CONFLICT, 'censusID does not belong to the provided plotID', {
      fileName,
      batchID,
      resolvedPlotID,
      resolvedCensusID,
      censusPlotID
    });
  }

  // One sampled row, not an aggregate: each chunk compares the family's scope
  // to its own, so by induction every staged row matches the first chunk's.
  // Setup's discoverBatchFamily still rejects a mixed family.
  const familyScopeSQL = format(
    `SELECT PlotID AS plotID, CensusID AS censusID
     FROM ??.temporarymeasurements
     WHERE FileID = ? AND (BatchID = ? OR BatchID LIKE ? ${LIKE_ESCAPE_CLAUSE})
     LIMIT 1`,
    [schema]
  );
  const familyScopeRows = await connectionManager.executeQuery(familyScopeSQL, [fileName, batchID, buildSubBatchPattern(batchID)]);
  const stagedScope = familyScopeRows?.[0];
  const stagedPlotID = toPositiveInteger(stagedScope?.plotID);
  const stagedCensusID = toPositiveInteger(stagedScope?.censusID);

  if (stagedScope && (stagedPlotID !== resolvedPlotID || stagedCensusID !== resolvedCensusID)) {
    ailogger.warn(`Rejected measurement upload for ${fileName}: existing batch scope does not match incoming plot/census`, {
      fileName,
      batchID,
      resolvedPlotID,
      resolvedCensusID,
      stagedPlotID,
      stagedCensusID
    });
    return buildMeasurementScopeErrorResponse(HTTPResponses.CONFLICT, 'Existing batch scope does not match incoming plot/census', {
      fileName,
      batchID,
      resolvedPlotID,
      resolvedCensusID,
      batchPlotID: stagedPlotID,
      batchCensusID: stagedCensusID
    });
  }

  return { plotID: resolvedPlotID, censusID: resolvedCensusID };
}

// Force Node.js runtime for database and Azure SDK compatibility
// mysql2 and @azure/storage-* are not compatible with Edge Runtime
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  // Authentication check
  const session = await auth();
  const authError = requireSession(session);
  if (authError) {
    ailogger.warn('Unauthorized upload attempt - no session');
    return authError;
  }

  let body;

  try {
    body = await request.json();
  } catch (error: any) {
    ailogger.error('Error parsing JSON body:', error);
    return new NextResponse(
      JSON.stringify({
        responseMessage: 'Invalid or empty JSON body in the request',
        error: error.message
      }),
      { status: HTTPResponses.INVALID_REQUEST }
    );
  }

  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return NextResponse.json({ error: 'Request body must be a JSON object', code: 'INVALID_REQUEST_BODY' }, { status: HTTPResponses.INVALID_REQUEST });
  }

  const schema: string = body.schema;

  // SQL Injection Prevention: Validate schema against whitelist
  if (!isValidSchema(schema)) {
    ailogger.error(`Invalid schema provided: ${schema}. Allowed schemas: forestgeo, forestgeo_testing, forestgeo_testing_alternate, catalog`);
    return new NextResponse(
      JSON.stringify({
        responseMessage: 'Invalid schema',
        error: 'The provided schema is not allowed'
      }),
      { status: HTTPResponses.INVALID_REQUEST }
    );
  }

  // Phase-3: user→schema membership enforced INLINE rather than via `withRouteAuthz` +
  // `fromBody('schema')`. This route accepts a potentially large upload body; `fromBody`
  // clones and fully re-parses the whole body to read one field, doubling parse cost on
  // the hot upload path. The handler already parsed the body and authenticated the session
  // above, so we reuse the resolved `schema` and `session` directly. The measurements branch
  // below retains `requireUploadSessionOwnership` for plot/census token ownership — this adds
  // the missing user→schema check on top. The meta-test (app/api/route-policy.test.ts)
  // recognises the `assertSchemaAccess` + `if (denied) return denied` pair as a valid signal.
  const denied = assertSchemaAccess(session!, schema);
  if (denied) return denied;

  // Server-resolved identity for EVERY audit path this route writes (#507): measurement
  // staging, the fixed-data generic upsert, and the file_upload changelog entry. MUST come
  // from the authenticated session, never from `body.user` — that field is client-supplied
  // and would let a caller forge ChangedBy on someone else's upload.
  const changedBy = authenticatedSessionIdentity(session!.user);

  const formType: string = body.formType;
  const sourceFormat = normalizeSourceFormat(body.sourceFormat ?? SourceFormat.csv);
  if (sourceFormat !== SourceFormat.csv) {
    return new NextResponse(
      JSON.stringify({
        responseMessage: 'Invalid source format',
        error: `sourceFormat must be ${SourceFormat.csv}`
      }),
      { status: HTTPResponses.INVALID_REQUEST }
    );
  }
  if (body.uploadMode !== undefined && !isSupportedUploadMode(body.uploadMode)) {
    return NextResponse.json(
      {
        error: `uploadMode must be ${UploadMode.CLEAN_REUPLOAD} or ${UploadMode.REVISIONS}`,
        code: 'INVALID_UPLOAD_MODE'
      },
      { status: HTTPResponses.INVALID_REQUEST }
    );
  }
  const uploadMode = normalizeUploadMode(body.uploadMode);
  const plot: Plot = body.plot;
  const census: OrgCensus = body.census;
  const fileRowSet: FileRowSet = body.fileRowSet ?? {};
  const fileName: string = body.fileName;
  // Optional RAW-rows path (#6, server half): when present, the server re-resolves/keys/validates
  // CSV headers via the shared pipeline instead of trusting client-computed keys in fileRowSet.
  const rawRows: Record<string, string>[] | undefined = Array.isArray(body.rawRows) ? body.rawRows : undefined;
  const csvHeaders: string[] = Array.isArray(body.csvHeaders) ? body.csvHeaders : [];
  const clientMapping: unknown = body.mapping;
  const csvDelimiter: string = typeof body.delimiter === 'string' && body.delimiter.length > 0 ? body.delimiter : ',';
  let transactionID: string | undefined;
  const failingRows: Set<FileRow> = new Set<FileRow>();
  const connectionManager = ConnectionManager.getInstance();
  const maxRetries = 3;
  let retryCount = 0;
  const sessionId = request.headers.get('x-upload-session-id');
  if (formType === 'measurements') {
    if (typeof fileName !== 'string' || fileName.length === 0) {
      return NextResponse.json(
        { error: 'Measurement file name is required.', code: 'MEASUREMENT_FILE_NAME_REQUIRED' },
        { status: HTTPResponses.INVALID_REQUEST }
      );
    }

    const fileIDError = measurementFileIDValidationError(fileName);
    if (fileIDError) {
      return NextResponse.json({ error: fileIDError, code: 'MEASUREMENT_FILE_NAME_TOO_LONG' }, { status: HTTPResponses.INVALID_REQUEST });
    }

    let firstRowOrdinal: number | null;
    try {
      firstRowOrdinal = parseFirstRowOrdinal(body.firstRowOrdinal);
    } catch (error: unknown) {
      if (error instanceof InvalidFirstRowOrdinalError) {
        return NextResponse.json({ error: error.message, code: error.code }, { status: HTTPResponses.INVALID_REQUEST });
      }
      throw error;
    }

    const batchID = body.batchID || generateShortBatchID();
    if (batchID.includes(SUB_BATCH_SEPARATOR)) {
      const batchIDError = new BatchIDContainsSubBatchSeparatorError(batchID);
      return NextResponse.json({ error: batchIDError.message, code: batchIDError.code }, { status: HTTPResponses.INVALID_REQUEST });
    }
    if (firstRowOrdinal !== null && batchID.length > MAX_ORIGINAL_BATCH_ID_LENGTH) {
      const batchIDError = new OriginalBatchIDTooLongError(batchID);
      return NextResponse.json({ error: batchIDError.message, code: batchIDError.code }, { status: HTTPResponses.INVALID_REQUEST });
    }
    let scopeValidation: Awaited<ReturnType<typeof validateMeasurementUploadScope>>;
    try {
      scopeValidation = await validateMeasurementUploadScope(connectionManager, schema, fileName, batchID, plot, census);
    } catch (error: any) {
      ailogger.error(`Failed to validate measurement upload scope for ${fileName}-${batchID}`, error);
      return new NextResponse(
        JSON.stringify({
          responseMessage: 'Failed to validate measurement upload scope',
          error: INTERNAL_SERVER_ERROR_MESSAGE,
          fileName,
          batchID
        }),
        { status: HTTPResponses.SERVICE_UNAVAILABLE }
      );
    }
    if (scopeValidation instanceof NextResponse) {
      return scopeValidation;
    }
    const { plotID: resolvedPlotID, censusID: resolvedCensusID } = scopeValidation;

    try {
      const session = await requireUploadSessionOwnership({
        schema,
        sessionId,
        plotId: resolvedPlotID,
        censusId: resolvedCensusID,
        allowedStates: [TrackedUploadSessionState.INITIALIZED, TrackedUploadSessionState.UPLOADING],
        contextLabel: `measurement chunk upload for ${fileName}-${batchID}`
      });
      if ((session.mode === UploadMode.CLEAN_REUPLOAD) !== (uploadMode === UploadMode.CLEAN_REUPLOAD)) {
        ailogger.warn(
          `Rejected measurement upload for ${fileName}-${batchID}: session mode ${session.mode ?? 'unset'} does not match request mode ${uploadMode}`
        );
        return new NextResponse(
          JSON.stringify({
            responseMessage: UPLOAD_SESSION_CONFLICT_MESSAGE,
            error: `${SESSION_MODE_MISMATCH_MESSAGE} (session mode: ${session.mode ?? 'unset'}, upload mode: ${uploadMode})`,
            details: { reason: STALE_SESSION_REASON },
            fileName,
            batchID
          }),
          { status: HTTPResponses.CONFLICT }
        );
      }
    } catch (error: unknown) {
      if (error instanceof UploadSessionOwnershipError) {
        ailogger.warn(`Rejected measurement upload for ${fileName}-${batchID}: ${error.message}`);
        return new NextResponse(
          JSON.stringify({
            responseMessage: 'Upload session conflict',
            error: error.message,
            fileName,
            batchID
          }),
          { status: error.status }
        );
      }
      throw error;
    }

    // SERVER-RESOLUTION STAGE (#6): when the client sends RAW rows, the server is authoritative
    // over CSV header resolution (stageMeasurementChunk re-keys/validates via the shared
    // lib/column-mapping pipeline). Gated on rawRows + non-revisions so the legacy fileRowSet path
    // is byte identical. Revisions uploads keep their existing measurementID-matching path untouched.
    const useServerResolution = rawRows !== undefined && uploadMode !== UploadMode.REVISIONS;
    if (useServerResolution) {
      // Reject a malformed/tampered mapping at the wire boundary (parity with the arcgis preflight route).
      if (clientMapping !== undefined && clientMapping !== null && !isColumnMappingShape(clientMapping)) {
        return new NextResponse(JSON.stringify({ responseMessage: 'Invalid mapping payload', fileName, batchID }), { status: HTTPResponses.INVALID_REQUEST });
      }
    }

    // Captured before any DB write inside stageMeasurementChunk so error responses can still
    // report the resolution's parse rejects after a rollback.
    let resolutionInvalidRows: FileRow[] = [];
    // Surfaced from the staging result so silently-dropped columns / unparseable inputs are
    // visible to the client instead of vanishing.
    let mappingDiagnostics: { invalidDateValues: string[]; extraColumnRows: number; ignoredColumnCount: number } | null = null;

    // Capture the position once so retries reuse it and identical chunks at
    // different positions stay distinct. Older clients retain the content hash.
    const chunkSequenceResult = parseChunkSequence(body.chunkSequence);
    if (!chunkSequenceResult.ok) {
      return NextResponse.json(
        { error: 'chunkSequence must be a positive integer.', code: MEASUREMENT_CHUNK_SEQUENCE_INVALID_CODE },
        { status: HTTPResponses.INVALID_REQUEST }
      );
    }
    const chunkSequence = chunkSequenceResult.value;
    const chunkIdentity =
      chunkSequence !== undefined
        ? `${batchID}:chunk${chunkSequence}`
        : rawRows !== undefined
          ? crypto.createHash('sha256').update(JSON.stringify(rawRows)).digest('hex')
          : hashChunkContent(fileRowSet);

    const chunkParams: StageChunkInput = {
      schema,
      fileName,
      batchID,
      plotID: resolvedPlotID,
      censusID: resolvedCensusID,
      uploadMode,
      sourceFormat,
      rawRows: rawRows ?? [],
      csvHeaders,
      delimiter: csvDelimiter,
      storedMapping: isColumnMappingShape(clientMapping) ? clientMapping : undefined,
      uploadSessionID: sessionId,
      firstRowOrdinal,
      preKeyedRows: useServerResolution ? undefined : Object.values(fileRowSet ?? {}),
      changedBy,
      chunkIdentity,
      skipChunkAlreadyStored: chunkSequence !== undefined && Boolean(body.batchID) && sessionId !== null,
      onInvalidRows: invalidRows => {
        resolutionInvalidRows = invalidRows;
      }
    };

    // Retry logic for database operations
    while (retryCount <= maxRetries) {
      try {
        transactionID = await connectionManager.beginTransaction();

        const stageResult = await stageMeasurementChunk(connectionManager, { ...chunkParams, transactionID });
        mappingDiagnostics = stageResult.diagnostics;

        await connectionManager.commitTransaction(transactionID);
        transactionID = undefined;

        // On the rawRows path fileRowSet is `{}`, which would make the hash constant across distinct
        // chunks and break idempotency. Hash the rows actually being inserted instead.
        const effectiveRowSet: FileRowSet = rawRows
          ? Object.fromEntries(stageResult.stagedRows.map((row, index) => [`row-${index}`, row] as const))
          : fileRowSet;
        const contentHash = hashChunkContent(effectiveRowSet);
        const idempotencyKey = generateIdempotencyKey(fileName, resolvedPlotID, resolvedCensusID, stageResult.stagedRows.length, contentHash);

        return new NextResponse(
          JSON.stringify({
            responseMessage:
              stageResult.droppedCount > 0
                ? `Bulk insert completed with ${stageResult.droppedCount} row(s) dropped - check unresolved ingestion errors`
                : `Bulk insert to SQL completed`,
            failingRows: withPlainRejectedRowDates(stageResult.invalidRows),
            insertedCount: stageResult.insertedCount,
            expectedCount: stageResult.expectedCount,
            droppedCount: stageResult.droppedCount,
            dataIntegrityWarning: stageResult.droppedCount > 0,
            transactionCompleted: true,
            batchID: batchID,
            uploadMode,
            idempotencyKey,
            ...(mappingDiagnostics ? { mappingDiagnostics } : {})
          }),
          { status: HTTPResponses.OK }
        );
      } catch (e: any) {
        if (transactionID) {
          const failedTransactionID = transactionID;
          transactionID = undefined;
          await rollbackPreservingOriginalError(connectionManager, failedTransactionID, {
            schema,
            formType,
            fileName,
            uploadMode,
            branch: 'measurements'
          });
        }

        if (e instanceof TransactionCommitOutcomeUnknownError) {
          ailogger.error(`COMMIT outcome unknown while staging ${fileName}-${batchID}; not retrying a non-idempotent chunk`, e);
          return NextResponse.json({ code: e.code, responseMessage: COMMIT_OUTCOME_UNKNOWN_MESSAGE, fileName, batchID }, { status: HTTPResponses.CONFLICT });
        }

        if (e instanceof UploadSessionOwnershipError) {
          ailogger.warn(`Rejected measurement upload for ${fileName}-${batchID}: ${e.message}`);
          return new NextResponse(JSON.stringify({ responseMessage: UPLOAD_SESSION_CONFLICT_MESSAGE, error: e.message, fileName, batchID }), {
            status: e.status
          });
        }
        if (e instanceof MeasurementChunkResolutionError) {
          return new NextResponse(JSON.stringify({ responseMessage: 'Header plan misalignment for the uploaded file', fileName, batchID }), {
            status: HTTPResponses.UNPROCESSABLE_ENTITY
          });
        }
        if (e instanceof OriginalBatchIDTooLongError || e instanceof SubBatchOrdinalOverflowError || e instanceof ReservedBatchIDError) {
          return NextResponse.json({ error: e.message, code: e.code }, { status: HTTPResponses.INVALID_REQUEST });
        }

        if (e instanceof EmptyMeasurementUploadError) {
          // Server-side backstop for the client's per-chunk short-circuit: a blank
          // chunk is a client input problem (422), not a retryable 500 (issue #504).
          ailogger.warn(`Rejected empty measurement upload for ${fileName}-${batchID}: ${e.message}`);
          return NextResponse.json(
            {
              error: e.message,
              code: 'EMPTY_MEASUREMENT_UPLOAD',
              fileName,
              batchID
            },
            { status: HTTPResponses.UNPROCESSABLE_ENTITY }
          );
        }

        retryCount++;
        if (isRetryableUploadError(e) && retryCount <= maxRetries) {
          const delay = getUploadRetryDelayMs(retryCount);
          ailogger.warn(`Retryable error for ${fileName} (attempt ${retryCount}/${maxRetries + 1}), retrying in ${delay}ms: ${e.message}`);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }

        ailogger.error(`Error processing file ${fileName} after ${retryCount} attempts:`, toError(e));
        return new NextResponse(
          JSON.stringify({
            responseMessage: `Error processing file ${fileName}`,
            error: INTERNAL_SERVER_ERROR_MESSAGE,
            failingRows: withPlainRejectedRowDates(resolutionInvalidRows),
            retryCount
          }),
          { status: HTTPResponses.INTERNAL_SERVER_ERROR }
        );
      }
    }
  } else {
    const uploadRows = Object.values(fileRowSet);
    const rowLimitError = referenceUploadRowLimitError(uploadRows.length);
    if (rowLimitError) {
      return NextResponse.json({ error: rowLimitError, code: 'REFERENCE_UPLOAD_TOO_MANY_ROWS' }, { status: HTTPResponses.INVALID_REQUEST });
    }

    // The session id decides whether this request runs a destructive clean re-upload reset,
    // so it must belong to this plot and census and still be live, exactly as for measurements.
    const fixedDataPlotID = toPositiveInteger(plot?.plotID);
    const fixedDataCensusID = toPositiveInteger(census?.dateRanges?.[0]?.censusID);
    if (!fixedDataPlotID || !fixedDataCensusID) {
      return NextResponse.json(
        { error: `A plot and census are required for ${formType} uploads.`, code: UPLOAD_SCOPE_REQUIRED_CODE },
        { status: HTTPResponses.INVALID_REQUEST }
      );
    }
    try {
      await requireUploadSessionOwnership({
        schema,
        sessionId,
        plotId: fixedDataPlotID,
        censusId: fixedDataCensusID,
        allowedStates: [TrackedUploadSessionState.INITIALIZED, TrackedUploadSessionState.UPLOADING],
        contextLabel: `${formType} upload for ${fileName}`
      });
    } catch (error: unknown) {
      if (error instanceof UploadSessionOwnershipError) {
        ailogger.warn(`Rejected ${formType} upload for ${fileName}: ${error.message}`);
        return NextResponse.json({ responseMessage: 'Upload session conflict', error: error.message, fileName }, { status: error.status });
      }
      throw error;
    }

    while (retryCount <= maxRetries) {
      let rowId = '';
      let fixedDataProcessingResult: FixedDataProcessingResult = { insertedCount: 0, updatedCount: 0, skippedCount: 0 };

      try {
        transactionID = await connectionManager.beginTransaction();

        if (formType === 'quadrats') {
          const overlapAcknowledgment: unknown = body.quadratOverlapAcknowledgment;
          fixedDataProcessingResult = await writeQuadratUpload(
            connectionManager,
            schema,
            plot?.plotID,
            uploadRows,
            uploadMode,
            overlapAcknowledgment,
            body.coordinateReferenceCorner,
            sessionId,
            transactionID
          );
        } else if (formType === 'attributes') {
          fixedDataProcessingResult = await upsertAttributeRows(connectionManager, schema, uploadRows, uploadMode, sessionId, transactionID, changedBy);
        } else if (formType === 'species') {
          fixedDataProcessingResult = await upsertSpeciesRows(connectionManager, schema, uploadRows, uploadMode, sessionId, transactionID, changedBy);
        } else if (formType === 'personnel') {
          fixedDataProcessingResult = await upsertPersonnelRows(
            connectionManager,
            schema,
            census?.dateRanges?.[0]?.censusID,
            uploadRows,
            uploadMode,
            sessionId,
            transactionID,
            changedBy
          );
        } else {
          for (rowId in fileRowSet) {
            const row = fileRowSet[rowId];
            const props: InsertUpdateProcessingProps = {
              schema,
              connectionManager: connectionManager,
              formType,
              rowData: row,
              plot,
              census,
              transactionID,
              fullName: changedBy
            };
            // insertOrUpdate writes the row AND records its changelog audit in the same
            // transaction. A failure here -- from either half -- must not be swallowed
            // into failingRows and continued past: that would let the commit below write
            // an unaudited mutation (or an audit row with no mutation behind it). Let it
            // propagate to the outer catch, which rolls back the whole packet and retries
            // exactly like any other transaction-fatal error in this request.
            await insertOrUpdate(props);
            fixedDataProcessingResult.updatedCount += 1;
          }
        }

        // One changelog entry per committed request. Reference-table files are sent whole, so
        // a request is a file upload; a retry or a later upload under the same file name is its
        // own write, and folding it into an earlier entry would double-count that entry.
        try {
          const censusID = census?.dateRanges?.[0]?.censusID;
          const uploadMetadata = JSON.stringify({
            fileName,
            formType,
            uploadMode,
            rowCount: Object.keys(fileRowSet).length,
            insertedCount: fixedDataProcessingResult.insertedCount,
            updatedCount: fixedDataProcessingResult.updatedCount,
            skippedCount: fixedDataProcessingResult.skippedCount
          });
          const insertChangelogSQL = format(
            `INSERT INTO ??.unifiedchangelog
            (TableName, RecordID, Operation, NewRowState, ChangeTimestamp, ChangedBy, PlotID, CensusID)
            VALUES (?, ?, ?, ?, NOW(), ?, ?, ?)`,
            [schema]
          );
          await connectionManager.executeQuery(
            insertChangelogSQL,
            ['file_upload', fileName, 'INSERT', uploadMetadata, changedBy, plot?.plotID, censusID],
            transactionID
          );

          if (fixedDataProcessingResult.acknowledgedOverlapSummaries?.length) {
            await insertQuadratOverlapAcknowledgmentEvent(
              connectionManager,
              schema,
              fileName,
              uploadMode,
              sessionId,
              plot?.plotID,
              censusID,
              session?.user,
              fixedDataProcessingResult.acknowledgedOverlapSummaries,
              transactionID
            );
          }
        } catch (logError: any) {
          ailogger.error('Failed to log file upload to changelog', logError);
          // The changelog shares the data transaction (#507): every committed write needs a
          // history row, so a failure writing EITHER the file_upload entry or the quadrat
          // overlap acknowledgment must roll the whole packet back rather than let the
          // commit below write data with no audit trail. Rethrowing unconditionally -- not
          // only for retryable infrastructure errors -- sends it to the outer catch, which
          // still classifies it via isRetryableUploadError for the retry loop above.
          throw logError;
        }

        await connectionManager.commitTransaction(transactionID ?? '');
        transactionID = undefined;

        return new NextResponse(
          JSON.stringify({
            responseMessage: uploadMode === UploadMode.REVISIONS ? `Revisions upload completed` : `Clean re-upload completed`,
            failingRows: Array.from(failingRows),
            insertedCount: fixedDataProcessingResult.insertedCount,
            updatedCount: fixedDataProcessingResult.updatedCount,
            skippedCount: fixedDataProcessingResult.skippedCount,
            uploadMode,
            transactionCompleted: true
          }),
          { status: HTTPResponses.OK }
        );
      } catch (error: any) {
        if (transactionID) {
          const failedTransactionID = transactionID;
          transactionID = undefined;
          await rollbackPreservingOriginalError(connectionManager, failedTransactionID, {
            schema,
            formType,
            fileName,
            uploadMode,
            branch: 'fixed-data'
          });
        }

        if (error instanceof TransactionCommitOutcomeUnknownError) {
          ailogger.error(`COMMIT outcome unknown for ${formType} upload ${fileName}; not retrying a non-idempotent write`, error);
          return NextResponse.json({ code: error.code, responseMessage: COMMIT_OUTCOME_UNKNOWN_MESSAGE, fileName }, { status: HTTPResponses.CONFLICT });
        }

        // Unacknowledged overlaps are a confirm-and-retry condition, not a data error: the
        // client re-submits the same file with the acknowledgment flag once the uploader
        // confirms the overlaps reflect field measurements. Distinct code so the UI can react.
        if (error instanceof QuadratOverlapAcknowledgmentRequiredError) {
          ailogger.warn(`Quadrat upload for ${fileName} requires overlap acknowledgment: ${error.message}`, {
            schema,
            plotID: plot?.plotID ?? null,
            uploadMode,
            code: QUADRAT_OVERLAP_ACKNOWLEDGMENT_REQUIRED_CODE
          });
          return NextResponse.json(
            {
              error: error.message,
              code: QUADRAT_OVERLAP_ACKNOWLEDGMENT_REQUIRED_CODE,
              overlapSummaries: [error.overlapSummary]
            },
            { status: HTTPResponses.INVALID_REQUEST }
          );
        }

        // A geometry validation failure is a client error, never a retryable infrastructure
        // failure -- check for it BEFORE retryCount/isRetryableUploadError so it can never be
        // retried and never falls through to the generic 503 responses below.
        if (error instanceof QuadratGeometryValidationError) {
          ailogger.warn(`Rejected quadrat upload for ${fileName}: ${error.message}`, {
            schema,
            plotID: plot?.plotID ?? null,
            uploadMode,
            rowCount: uploadRows.length,
            code: 'INVALID_QUADRAT_GEOMETRY'
          });
          return NextResponse.json({ error: error.message, code: 'INVALID_QUADRAT_GEOMETRY' }, { status: HTTPResponses.INVALID_REQUEST });
        }

        if (error instanceof ReferenceUploadValidationError) {
          return NextResponse.json({ error: error.message, code: 'INVALID_REFERENCE_DATA' }, { status: HTTPResponses.INVALID_REQUEST });
        }

        const tooLongMessage = dataTooLongMessage(error);
        if (tooLongMessage) {
          return NextResponse.json({ error: tooLongMessage, code: 'INVALID_REFERENCE_DATA' }, { status: HTTPResponses.INVALID_REQUEST });
        }

        if (error instanceof ReferenceReplacementInProgressError) {
          ailogger.warn(`Refused overlapping ${formType} upload request for ${fileName}: ${error.message}`, { schema, uploadMode, sessionId });
          return NextResponse.json({ error: error.message, code: REFERENCE_REPLACEMENT_IN_PROGRESS_CODE }, { status: HTTPResponses.CONFLICT });
        }

        if (error instanceof UploadRefusedError) {
          ailogger.warn(`Refused ${formType} upload for ${fileName}: ${error.message}`, { schema, uploadMode, sessionId });
          return NextResponse.json({ error: error.message, code: UPLOAD_REFUSED_CODE }, { status: HTTPResponses.CONFLICT });
        }

        retryCount++;
        if (isRetryableUploadError(error) && retryCount <= maxRetries) {
          const delay = getUploadRetryDelayMs(retryCount);
          ailogger.warn(`Retryable fixed-data error for ${fileName} (attempt ${retryCount}/${maxRetries + 1}), retrying in ${delay}ms: ${error.message}`);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }

        ailogger.error('CATASTROPHIC ERROR: sqlpacketload: transaction rolled back.');
        ailogger.error(`Row ${rowId} failed processing:`, error);
        if (error instanceof Error) {
          ailogger.error(`Error processing row for file ${fileName}:`, error);
          return new NextResponse(
            JSON.stringify({
              responseMessage: `Error processing row in file ${fileName}`,
              error: INTERNAL_SERVER_ERROR_MESSAGE,
              failingRows: Array.from(failingRows),
              retryCount
            }),
            { status: HTTPResponses.SERVICE_UNAVAILABLE }
          );
        }

        ailogger.error('Unknown error processing row:', error);
        return new NextResponse(
          JSON.stringify({
            responseMessage: `Unknown processing error at row, in file ${fileName}`,
            failingRows: Array.from(failingRows),
            retryCount
          }),
          { status: HTTPResponses.SERVICE_UNAVAILABLE }
        );
      }
    }
  }
}
