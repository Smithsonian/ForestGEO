import type ConnectionManager from '@/lib/db/connectionmanager';
import { buildInPlaceholders, safeFormatQuery } from '@/lib/db/sqlsecurity';
import { isMissingTableError } from '@/lib/errorhelpers';
import {
  ACTIVE_UPLOAD_SESSION_STATES,
  MEASUREMENT_UPLOAD_IDEMPOTENCY_KEY_PREFIX,
  SESSION_TIMEOUTS,
  UPLOAD_SESSION_RETENTION_DAYS,
  UploadSessionState
} from '@/config/uploadsessiontracker';
import { BACKGROUND_JOB_FILE_ID_PREFIX } from '@/lib/background-jobs/worker';
import { buildCensusReplacementSummaryRecordID, CENSUS_REPLACEMENT_TABLE_NAME, CENSUS_REPLACEMENT_UPLOAD_SCOPE } from '@/lib/changelog/deletion-summary';
import { INTERRUPTED_UPLOAD_STATUS, type InterruptedUploadResult } from '@/lib/uploads/interrupted-upload-result';

const UPLOAD_SESSIONS_TABLE = 'upload_sessions';
const ARCGIS_IMPORT_SESSIONS_TABLE = 'arcgis_import_sessions';
const LIKE_ANY_SUFFIX = '%';

interface CandidateSession {
  sessionID: string;
  state: UploadSessionState;
  isBackgroundJob: boolean;
  heartbeatIsFresh: boolean;
  replacementMarkerSet: boolean;
}

interface ArcgisImportOfSession {
  importSessionID: string;
  replacementMarkerSet: boolean;
}

const INTERRUPTED_SESSION_STATES: readonly UploadSessionState[] = [UploadSessionState.ABANDONED, UploadSessionState.CLEANED_UP];

function isActive(state: UploadSessionState): boolean {
  return (ACTIVE_UPLOAD_SESSION_STATES as readonly UploadSessionState[]).includes(state);
}

async function readCandidateSessions(connectionManager: ConnectionManager, schema: string, plotID: number, censusID: number): Promise<CandidateSession[]> {
  const heartbeatTimeoutSeconds = Math.floor(SESSION_TIMEOUTS.HEARTBEAT_TIMEOUT / 1000);
  const rows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT session_id, state, idempotency_key IS NULL AS is_background_job,
              last_heartbeat >= DATE_SUB(NOW(), INTERVAL ? SECOND) AS heartbeat_is_fresh,
              census_replacement_completed_at IS NOT NULL AS replacement_marker_set
       FROM ??.${UPLOAD_SESSIONS_TABLE}
       WHERE plot_id = ? AND census_id = ?
         AND created_at >= DATE_SUB(NOW(), INTERVAL ? DAY)
         AND (idempotency_key LIKE ?
              OR (idempotency_key IS NULL AND file_id LIKE ?)
              OR (state = ? AND census_replacement_completed_at IS NOT NULL))
       ORDER BY created_at DESC, session_id DESC`
    ),
    [
      heartbeatTimeoutSeconds,
      plotID,
      censusID,
      UPLOAD_SESSION_RETENTION_DAYS,
      `${MEASUREMENT_UPLOAD_IDEMPOTENCY_KEY_PREFIX}${LIKE_ANY_SUFFIX}`,
      `${BACKGROUND_JOB_FILE_ID_PREFIX}${LIKE_ANY_SUFFIX}`,
      UploadSessionState.COMPLETED
    ]
  );
  return (rows as Array<Record<string, unknown>>).map(row => ({
    sessionID: String(row.session_id),
    state: row.state as UploadSessionState,
    isBackgroundJob: Boolean(row.is_background_job),
    heartbeatIsFresh: Boolean(row.heartbeat_is_fresh),
    replacementMarkerSet: Boolean(row.replacement_marker_set)
  }));
}

async function readArcgisImportsCommittedBy(
  connectionManager: ConnectionManager,
  schema: string,
  uploadSessionIDs: string[]
): Promise<ArcgisImportOfSession[]> {
  try {
    const rows = await connectionManager.executeQuery(
      safeFormatQuery(
        schema,
        `SELECT import_session_id, census_replacement_completed_at IS NOT NULL AS replacement_marker_set
         FROM ??.${ARCGIS_IMPORT_SESSIONS_TABLE}
         WHERE committed_upload_session_id IN (${buildInPlaceholders(uploadSessionIDs.length)})`
      ),
      uploadSessionIDs
    );
    return (rows as Array<Record<string, unknown>>).map(row => ({
      importSessionID: String(row.import_session_id),
      replacementMarkerSet: Boolean(row.replacement_marker_set)
    }));
  } catch (error: unknown) {
    if (isMissingTableError(error, ARCGIS_IMPORT_SESSIONS_TABLE)) return [];
    throw error;
  }
}

async function replacementSummaryExists(connectionManager: ConnectionManager, schema: string, censusID: number, recordIDs: string[]): Promise<boolean> {
  const rows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT 1 FROM ??.unifiedchangelog
       WHERE TableName = '${CENSUS_REPLACEMENT_TABLE_NAME}' AND CensusID = ? AND RecordID IN (${buildInPlaceholders(recordIDs.length)})
       LIMIT 1`
    ),
    [censusID, ...recordIDs]
  );
  return Array.isArray(rows) && rows.length > 0;
}

/** The marker is only set at the end of a replacement's deletes, so a summary row (written by its first delete) is also evidence that deleting started. */
async function anyReplacementStarted(
  connectionManager: ConnectionManager,
  schema: string,
  censusID: number,
  interruptedSessions: CandidateSession[]
): Promise<boolean> {
  if (interruptedSessions.some(session => session.replacementMarkerSet)) return true;
  if (interruptedSessions.length === 0) return false;

  const uploadSessionIDs = interruptedSessions.map(session => session.sessionID);
  const arcgisImports = await readArcgisImportsCommittedBy(connectionManager, schema, uploadSessionIDs);
  if (arcgisImports.some(arcgisImport => arcgisImport.replacementMarkerSet)) return true;

  const summaryRecordIDs = [
    ...uploadSessionIDs.map(sessionID => buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.uploadSession, sessionID)),
    ...arcgisImports.map(arcgisImport => buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.arcgisImport, arcgisImport.importSessionID))
  ];
  return replacementSummaryExists(connectionManager, schema, censusID, summaryRecordIDs);
}

/**
 * Whether the latest browser measurement upload on this plot/census did not finish. Sessions are read newest first and the walk
 * stops at the first completed one, because everything older was settled by it. Read only.
 */
export async function findInterruptedUpload(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  censusID: number
): Promise<InterruptedUploadResult> {
  let candidates: CandidateSession[];
  try {
    candidates = await readCandidateSessions(connectionManager, schema, plotID, censusID);
  } catch (error: unknown) {
    if (isMissingTableError(error, UPLOAD_SESSIONS_TABLE)) return { status: INTERRUPTED_UPLOAD_STATUS.none };
    throw error;
  }

  const interruptedSessions: CandidateSession[] = [];
  for (const session of candidates) {
    if (session.state === UploadSessionState.COMPLETED) break;
    if (isActive(session.state) && session.heartbeatIsFresh) return { status: INTERRUPTED_UPLOAD_STATUS.inProgress };
    if (session.isBackgroundJob) continue;
    if (INTERRUPTED_SESSION_STATES.includes(session.state) || isActive(session.state)) interruptedSessions.push(session);
  }

  if (interruptedSessions.length === 0) return { status: INTERRUPTED_UPLOAD_STATUS.none };

  return {
    status: INTERRUPTED_UPLOAD_STATUS.interrupted,
    sessionID: interruptedSessions[0].sessionID,
    censusMayBeIncomplete: await anyReplacementStarted(connectionManager, schema, censusID, interruptedSessions)
  };
}
