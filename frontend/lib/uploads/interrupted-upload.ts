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
import { FILE_UPLOAD_CHANGELOG_TABLE } from '@/config/changelogdecode';
import { FormType, SourceFormat } from '@/config/macros/formdetails';
import { BACKGROUND_JOB_FILE_ID_PREFIX } from '@/lib/background-jobs/worker';
import { CENSUS_REPLACEMENT_STARTED_JOB_EVENT, type BackgroundJobStatus } from '@/lib/background-jobs/types';
import { parseJobID } from '@/lib/background-jobs/route-helpers';
import { buildCensusReplacementSummaryRecordID, CENSUS_REPLACEMENT_TABLE_NAME, CENSUS_REPLACEMENT_UPLOAD_SCOPE } from '@/lib/changelog/deletion-summary';
import { INTERRUPTED_UPLOAD_STATUS, type InterruptedUploadResult } from '@/lib/uploads/interrupted-upload-result';

const UPLOAD_SESSIONS_TABLE = 'upload_sessions';
const ARCGIS_IMPORT_SESSIONS_TABLE = 'arcgis_import_sessions';
const LIKE_ANY_SUFFIX = '%';
const BACKGROUND_JOB_FILE_ID_PATTERN = new RegExp(`^${BACKGROUND_JOB_FILE_ID_PREFIX}(\\d+)$`);
const ARCGIS_SUMMARY_PREFIX = `${CENSUS_REPLACEMENT_UPLOAD_SCOPE.arcgisImport}:`;

interface CandidateSession {
  sessionID: string;
  fileID: string;
  jobID: number | null;
  mode: string | null;
  state: UploadSessionState;
  createdAt: number;
  isBackgroundJob: boolean;
  heartbeatIsFresh: boolean;
  replacementMarkerSet: boolean;
}

interface ArcgisImportOfSession {
  importSessionID: string;
  uploadSessionID: string | null;
  plotID: number;
  censusID: number;
  replacementMarkerSet: boolean;
}

interface BackgroundJobEvidence {
  status: BackgroundJobStatus;
  importSessionID: string | null;
  replacementSessions: Set<string | null>;
}

interface ReplacementSummary {
  recordID: string;
  changedAt: number;
}

interface LinkedArcgisEvidence {
  markerSet: boolean;
  summaryRecorded: boolean;
}

const INTERRUPTED_SESSION_STATES: readonly UploadSessionState[] = [UploadSessionState.ABANDONED, UploadSessionState.CLEANED_UP];

function isActive(state: UploadSessionState): boolean {
  return (ACTIVE_UPLOAD_SESSION_STATES as readonly UploadSessionState[]).includes(state);
}

function isFreshActiveSession(session: CandidateSession): boolean {
  return isActive(session.state) && session.heartbeatIsFresh;
}

async function readCandidateSessions(connectionManager: ConnectionManager, schema: string, plotID: number, censusID: number): Promise<CandidateSession[]> {
  const heartbeatTimeoutSeconds = Math.floor(SESSION_TIMEOUTS.HEARTBEAT_TIMEOUT / 1000);
  const rows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT session_id, file_id, mode, state, UNIX_TIMESTAMP(created_at) AS created_at_seconds, idempotency_key IS NULL AS is_background_job,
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
  return (rows as Array<Record<string, unknown>>).map(row => {
    const fileID = String(row.file_id);
    const isBackgroundJob = Boolean(row.is_background_job);
    const match = isBackgroundJob ? BACKGROUND_JOB_FILE_ID_PATTERN.exec(fileID) : null;
    return {
      sessionID: String(row.session_id),
      fileID,
      jobID: match ? parseJobID(match[1]) : null,
      mode: row.mode === null || row.mode === undefined ? null : String(row.mode),
      state: row.state as UploadSessionState,
      createdAt: Number(row.created_at_seconds),
      isBackgroundJob,
      heartbeatIsFresh: Boolean(row.heartbeat_is_fresh),
      replacementMarkerSet: Boolean(row.replacement_marker_set)
    };
  });
}

async function readBackgroundJobs(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  censusID: number,
  candidates: CandidateSession[]
): Promise<Map<number, BackgroundJobEvidence>> {
  const jobIDs = [...new Set(candidates.flatMap(session => (session.jobID === null ? [] : [session.jobID])))];
  const jobs = new Map<number, BackgroundJobEvidence>();
  if (jobIDs.length === 0) return jobs;

  const rows = await connectionManager.executeQuery(
    `SELECT j.JobID, j.Status, e.EventID,
            JSON_UNQUOTE(JSON_EXTRACT(j.Payload, '$.arcgisImportSession.importSessionId')) AS importSessionID,
            JSON_UNQUOTE(JSON_EXTRACT(e.Details, '$.uploadSessionID')) AS replacementSessionID
     FROM catalog.background_jobs j
     LEFT JOIN catalog.background_job_events e ON e.JobID = j.JobID AND e.EventType = ?
     WHERE j.SchemaName = ? AND j.PlotID = ? AND j.CensusID = ? AND j.JobID IN (${buildInPlaceholders(jobIDs.length)})
     ORDER BY e.EventID DESC`,
    [CENSUS_REPLACEMENT_STARTED_JOB_EVENT, schema, plotID, censusID, ...jobIDs]
  );
  for (const row of rows as Array<Record<string, unknown>>) {
    const jobID = Number(row.JobID);
    let job = jobs.get(jobID);
    if (!job) {
      job = { status: row.Status as BackgroundJobStatus, importSessionID: row.importSessionID as string | null, replacementSessions: new Set() };
      jobs.set(jobID, job);
    }
    if (row.EventID !== null) job.replacementSessions.add(row.replacementSessionID as string | null);
  }
  return jobs;
}

async function readArcgisImportsCommittedBy(
  connectionManager: ConnectionManager,
  schema: string,
  uploadSessionIDs: string[],
  importSessionIDs: string[]
): Promise<ArcgisImportOfSession[]> {
  if (uploadSessionIDs.length === 0) return [];
  try {
    const rows = await connectionManager.executeQuery(
      safeFormatQuery(
        schema,
        `SELECT import_session_id, committed_upload_session_id, plot_id, census_id,
                census_replacement_completed_at IS NOT NULL AS replacement_marker_set
         FROM ??.${ARCGIS_IMPORT_SESSIONS_TABLE}
         WHERE committed_upload_session_id IN (${buildInPlaceholders(uploadSessionIDs.length)})
         ${importSessionIDs.length > 0 ? `OR import_session_id IN (${buildInPlaceholders(importSessionIDs.length)})` : ''}`
      ),
      [...uploadSessionIDs, ...importSessionIDs]
    );
    return (rows as Array<Record<string, unknown>>).map(row => ({
      importSessionID: String(row.import_session_id),
      uploadSessionID: row.committed_upload_session_id as string | null,
      plotID: Number(row.plot_id),
      censusID: Number(row.census_id),
      replacementMarkerSet: Boolean(row.replacement_marker_set)
    }));
  } catch (error: unknown) {
    if (isMissingTableError(error, ARCGIS_IMPORT_SESSIONS_TABLE)) return [];
    throw error;
  }
}

async function readReplacementSummaries(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  censusID: number,
  since: number | undefined
): Promise<ReplacementSummary[]> {
  if (since === undefined) return [];
  const rows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT RecordID, UNIX_TIMESTAMP(ChangeTimestamp) AS changedAt FROM ??.unifiedchangelog
       WHERE TableName = ? AND PlotID = ? AND CensusID = ? AND ChangeTimestamp >= FROM_UNIXTIME(?)
       ORDER BY ChangeTimestamp DESC`
    ),
    [CENSUS_REPLACEMENT_TABLE_NAME, plotID, censusID, since]
  );
  return (rows as Array<Record<string, unknown>>).map(row => ({ recordID: String(row.RecordID), changedAt: Number(row.changedAt) }));
}

async function readCompletedArcgisReplacements(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  censusID: number,
  attempts: CandidateSession[]
): Promise<Set<string>> {
  if (attempts.length === 0) return new Set();
  const rows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT JSON_UNQUOTE(JSON_EXTRACT(NewRowState, '$.uploadSessionID')) AS uploadSessionID
       FROM ??.unifiedchangelog
       WHERE TableName = ? AND PlotID = ? AND CensusID = ? AND ChangeTimestamp >= FROM_UNIXTIME(?)
         AND JSON_UNQUOTE(JSON_EXTRACT(NewRowState, '$.formType')) = ?
         AND JSON_UNQUOTE(JSON_EXTRACT(NewRowState, '$.sourceFormat')) = ?
         AND JSON_UNQUOTE(JSON_EXTRACT(NewRowState, '$.uploadMode')) = ?
         AND JSON_UNQUOTE(JSON_EXTRACT(NewRowState, '$.uploadSessionID')) IN (${buildInPlaceholders(attempts.length)})`
    ),
    [
      FILE_UPLOAD_CHANGELOG_TABLE,
      plotID,
      censusID,
      attempts[attempts.length - 1].createdAt,
      FormType.measurements,
      SourceFormat.arcgis_xlsx,
      UploadMode.CLEAN_REUPLOAD,
      ...attempts.map(session => session.sessionID)
    ]
  );
  return new Set((rows as Array<{ uploadSessionID: string }>).map(row => row.uploadSessionID));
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

function isInterruptedBrowserSession(session: CandidateSession): boolean {
  return !session.isBackgroundJob && (INTERRUPTED_SESSION_STATES.includes(session.state) || (isActive(session.state) && !session.heartbeatIsFresh));
}

function stoppedAfterReplacing(job: BackgroundJobEvidence | undefined, sessionID: string): boolean {
  return (job?.status === 'cancelled' || job?.status === 'failed') && job.replacementSessions.has(sessionID);
}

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

  const newest = candidates[0];
  if (newest && isFreshActiveSession(newest)) return { status: INTERRUPTED_UPLOAD_STATUS.inProgress };

  const jobs = await readBackgroundJobs(connectionManager, schema, plotID, censusID, candidates);
  const jobFor = (session: CandidateSession) => (session.jobID === null ? undefined : jobs.get(session.jobID));
  const oldestUnsettled = candidates.findLastIndex(
    session => isFreshActiveSession(session) || isInterruptedBrowserSession(session) || stoppedAfterReplacing(jobFor(session), session.sessionID)
  );
  const browsersWithoutMarkers = candidates.filter(session => isInterruptedBrowserSession(session) && !session.replacementMarkerSet);
  const legacyCompletionIDs = new Set<string>();
  const completedJobsWithImports = new Set<BackgroundJobEvidence>();
  const arcgisCompletionAttempts: CandidateSession[] = [];
  for (const session of candidates.slice(0, Math.max(0, oldestUnsettled))) {
    const job = jobFor(session);
    if (
      session.state === UploadSessionState.COMPLETED &&
      (!session.isBackgroundJob || session.jobID !== null) &&
      (!job || (job.status === 'completed' && job.replacementSessions.size === 0))
    ) {
      legacyCompletionIDs.add(session.sessionID);
      if (job?.importSessionID) completedJobsWithImports.add(job);
    }
    // A completed eventless job may have committed its ArcGIS load in an earlier attempt that failed afterward.
    if (!session.replacementMarkerSet && (legacyCompletionIDs.has(session.sessionID) || (job && completedJobsWithImports.has(job)))) {
      arcgisCompletionAttempts.push(session);
    }
  }
  const summaries = await readReplacementSummaries(connectionManager, schema, plotID, censusID, browsersWithoutMarkers.at(-1)?.createdAt);
  const newestSummary = summaries[0];
  const arcgisSummaries = summaries.filter(summary => summary.recordID.startsWith(ARCGIS_SUMMARY_PREFIX));
  const claimedImports = new Set([...jobs.values()].map(job => job.importSessionID).filter(id => id !== null));
  const imports = await readArcgisImportsCommittedBy(
    connectionManager,
    schema,
    [...browsersWithoutMarkers, ...arcgisCompletionAttempts].map(session => session.sessionID),
    [...new Set([...claimedImports, ...arcgisSummaries.map(summary => summary.recordID.slice(ARCGIS_SUMMARY_PREFIX.length))])]
  );
  const knownImports = new Set(imports.map(arcgisImport => arcgisImport.importSessionID));
  const summaryIDs = new Set(summaries.map(summary => summary.recordID));
  const linkedImports = new Map<string, LinkedArcgisEvidence>();
  const markedArcgisUploads = new Map<string, string>();
  for (const arcgisImport of imports) {
    const { uploadSessionID, importSessionID } = arcgisImport;
    if (uploadSessionID === null || arcgisImport.plotID !== plotID || arcgisImport.censusID !== censusID) continue;
    if (arcgisImport.replacementMarkerSet) markedArcgisUploads.set(importSessionID, uploadSessionID);
    const previous = linkedImports.get(uploadSessionID);
    const recordID = buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.arcgisImport, importSessionID);
    linkedImports.set(uploadSessionID, {
      markerSet: arcgisImport.replacementMarkerSet || previous?.markerSet === true,
      summaryRecorded: summaryIDs.has(recordID) || previous?.summaryRecorded === true
    });
  }
  const expiredImportSummaries = arcgisSummaries.filter(({ recordID }) => {
    const importSessionID = recordID.slice(ARCGIS_SUMMARY_PREFIX.length);
    return !claimedImports.has(importSessionID) && !knownImports.has(importSessionID);
  });
  const completedArcgisReplacements = await readCompletedArcgisReplacements(
    connectionManager,
    schema,
    plotID,
    censusID,
    arcgisCompletionAttempts.filter(session => {
      const ownedImport = jobFor(session)?.importSessionID;
      return !linkedImports.has(session.sessionID) && !(ownedImport && knownImports.has(ownedImport));
    })
  );

  const jobsFinishedWithoutReplacing = new Set<string>();
  let ordinaryCompletionAt: number | undefined;
  let latestInterruptionID: string | undefined;
  let censusMayBeIncomplete = false;
  for (const session of candidates) {
    const { sessionID } = session;
    const job = jobFor(session);
    const linkedImport = linkedImports.get(sessionID);
    const loadBeforeNoLoadRetry = session.isBackgroundJob && session.replacementMarkerSet && jobsFinishedWithoutReplacing.has(session.fileID);
    if (job?.status === 'completed') {
      if (job.replacementSessions.size > 0) {
        // Order recovery at the attempt that replaced the census, even if that attempt is outside retention.
        if (job.replacementSessions.values().next().value === sessionID) break;
      } else if (loadBeforeNoLoadRetry || (job.importSessionID && markedArcgisUploads.get(job.importSessionID) === sessionID)) {
        break;
      }
    }
    if (ordinaryCompletionAt === undefined && isFreshActiveSession(session)) {
      return { status: INTERRUPTED_UPLOAD_STATUS.inProgress };
    }
    if (stoppedAfterReplacing(job, sessionID)) {
      latestInterruptionID ??= sessionID;
      censusMayBeIncomplete = true;
      break;
    }
    if (completedArcgisReplacements.has(sessionID) || (legacyCompletionIDs.has(sessionID) && (session.replacementMarkerSet || linkedImport?.markerSet))) {
      break;
    }
    if (finishedJobWithoutReplacing(session)) {
      jobsFinishedWithoutReplacing.add(session.fileID);
      continue;
    }
    if (session.state === UploadSessionState.COMPLETED || loadBeforeNoLoadRetry) {
      ordinaryCompletionAt = session.createdAt;
      continue;
    }
    if (!isInterruptedBrowserSession(session)) continue;

    const completedAt = ordinaryCompletionAt;
    if (completedAt === undefined) {
      latestInterruptionID ??= sessionID;
      censusMayBeIncomplete ||=
        session.replacementMarkerSet || linkedImport?.markerSet === true || (newestSummary !== undefined && newestSummary.changedAt >= session.createdAt);
      continue;
    }
    // Behind a completion only evidence attributable to this interruption can keep the warning alive.
    const exactSummary = buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.uploadSession, sessionID);
    if (
      session.replacementMarkerSet ||
      linkedImport?.markerSet ||
      summaryIDs.has(exactSummary) ||
      linkedImport?.summaryRecorded ||
      expiredImportSummaries.some(({ changedAt }) => changedAt >= session.createdAt && changedAt < completedAt)
    ) {
      latestInterruptionID ??= sessionID;
      censusMayBeIncomplete = true;
      break;
    }
  }

  return latestInterruptionID === undefined
    ? { status: INTERRUPTED_UPLOAD_STATUS.none }
    : { status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: latestInterruptionID, censusMayBeIncomplete };
}
