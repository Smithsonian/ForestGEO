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
import { UploadMode } from '@/config/uploadmodes';
import { BACKGROUND_JOB_FILE_ID_PREFIX } from '@/lib/background-jobs/worker';
import { CENSUS_REPLACEMENT_STARTED_JOB_EVENT } from '@/lib/background-jobs/types';
import { parseJobID } from '@/lib/background-jobs/route-helpers';
import { CENSUS_REPLACEMENT_TABLE_NAME } from '@/lib/changelog/deletion-summary';
import { INTERRUPTED_UPLOAD_STATUS, type InterruptedUploadResult } from '@/lib/uploads/interrupted-upload-result';

const UPLOAD_SESSIONS_TABLE = 'upload_sessions';
const ARCGIS_IMPORT_SESSIONS_TABLE = 'arcgis_import_sessions';
const LIKE_ANY_SUFFIX = '%';

interface CandidateSession {
  sessionID: string;
  fileID: string;
  mode: string | null;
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
      `SELECT session_id, file_id, mode, state, idempotency_key IS NULL AS is_background_job,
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
    fileID: String(row.file_id),
    mode: row.mode === null || row.mode === undefined ? null : String(row.mode),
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

/**
 * Matched by time, not by upload: an ArcGIS import's summary row is keyed by its import session, whose own row can be deleted
 * after a day. Nothing completed since that session began, so any replacement since then was left unfinished.
 */
async function replacementRecordedSince(connectionManager: ConnectionManager, schema: string, censusID: number, sessionID: string): Promise<boolean> {
  const rows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT 1 FROM ??.unifiedchangelog
       WHERE TableName = '${CENSUS_REPLACEMENT_TABLE_NAME}' AND CensusID = ?
         AND ChangeTimestamp >= (SELECT created_at FROM ??.${UPLOAD_SESSIONS_TABLE} WHERE session_id = ?)
       LIMIT 1`
    ),
    [censusID, sessionID]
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

  const oldestInterruptedSession = interruptedSessions[interruptedSessions.length - 1];
  return replacementRecordedSince(connectionManager, schema, censusID, oldestInterruptedSession.sessionID);
}

/**
 * A background Clean Re-Upload attempt that finished its job without replacing the census: the job's data was loaded by an
 * earlier attempt and this one only consolidated and validated. It settles nothing that was interrupted after that load.
 */
function finishedJobWithoutReplacing(session: CandidateSession): boolean {
  return (
    session.state === UploadSessionState.COMPLETED && session.isBackgroundJob && session.mode === UploadMode.CLEAN_REUPLOAD && !session.replacementMarkerSet
  );
}

const BACKGROUND_JOB_FILE_ID_PATTERN = new RegExp(`^${BACKGROUND_JOB_FILE_ID_PREFIX}(\\d+)$`);
const STOPPED_BACKGROUND_JOB_STATUSES: readonly string[] = ['cancelled', 'failed'];

/** #641 slice B: the job stopped for good, and the worker recorded that THIS session's attempt started the replacement. */
async function backgroundJobStoppedAfterReplacementInSession(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  censusID: number,
  session: CandidateSession
): Promise<boolean> {
  const match = BACKGROUND_JOB_FILE_ID_PATTERN.exec(session.fileID);
  const jobID = match ? parseJobID(match[1]) : null;
  if (jobID === null) return false;
  const rows = await connectionManager.executeQuery(
    `SELECT j.Status,
            EXISTS (SELECT 1 FROM catalog.background_job_events e
                    WHERE e.JobID = j.JobID AND e.EventType = ? AND JSON_UNQUOTE(JSON_EXTRACT(e.Details, '$.uploadSessionID')) = ?) AS ReplacementRanInSession
     FROM catalog.background_jobs j
     WHERE j.JobID = ? AND j.SchemaName = ? AND j.PlotID = ? AND j.CensusID = ?`,
    [CENSUS_REPLACEMENT_STARTED_JOB_EVENT, session.sessionID, jobID, schema, plotID, censusID]
  );
  const [job] = rows as Array<Record<string, unknown>>;
  return job !== undefined && STOPPED_BACKGROUND_JOB_STATUSES.includes(String(job.Status)) && Number(job.ReplacementRanInSession) === 1;
}

/**
 * Whether the latest browser measurement upload on this plot/census did not finish. Sessions are read newest first and the walk
 * stops at the first completed one, because everything older was settled by it. A background job that finished without
 * replacing settles from the newest session of the same job that carries the replacement marker. Read only.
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
  const jobsFinishedWithoutReplacing = new Set<string>();
  for (const session of candidates) {
    if (finishedJobWithoutReplacing(session)) {
      jobsFinishedWithoutReplacing.add(session.fileID);
      continue;
    }
    if (session.state === UploadSessionState.COMPLETED) break;
    if (isActive(session.state) && session.heartbeatIsFresh) return { status: INTERRUPTED_UPLOAD_STATUS.inProgress };
    if (session.isBackgroundJob && session.replacementMarkerSet && jobsFinishedWithoutReplacing.has(session.fileID)) break;
    if (session.isBackgroundJob) {
      if (await backgroundJobStoppedAfterReplacementInSession(connectionManager, schema, plotID, censusID, session)) {
        return {
          status: INTERRUPTED_UPLOAD_STATUS.interrupted,
          sessionID: interruptedSessions[0]?.sessionID ?? session.sessionID,
          censusMayBeIncomplete: true
        };
      }
      continue;
    }
    if (INTERRUPTED_SESSION_STATES.includes(session.state) || isActive(session.state)) interruptedSessions.push(session);
  }

  if (interruptedSessions.length === 0) return { status: INTERRUPTED_UPLOAD_STATUS.none };

  return {
    status: INTERRUPTED_UPLOAD_STATUS.interrupted,
    sessionID: interruptedSessions[0].sessionID,
    censusMayBeIncomplete: await anyReplacementStarted(connectionManager, schema, censusID, interruptedSessions)
  };
}
