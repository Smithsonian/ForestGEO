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
const ARCGIS_TAKEOVER_PATTERN =
  /^ArcGIS import ([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}) was taken over by upload session (upload_[a-z0-9]+_[a-z0-9]+)(?![\s\S])/;

interface CandidateSession {
  sessionID: string;
  fileID: string;
  jobID: number | null;
  mode: string | null;
  state: UploadSessionState;
  userID: string;
  createdAt: number;
  isBackgroundJob: boolean;
  heartbeatIsFresh: boolean;
  replacementMarkerSet: boolean;
  takeover: { importSessionID: string; successorID: string } | null;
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
  userID: string;
  createdAt: number;
  importSessionID: string | null;
  replacementSessions: Set<string | null>;
}

interface ReplacementSummary {
  recordID: string;
  changedAt: number;
  changedBy: string | null;
}

interface LinkedArcgisEvidence {
  markerSet: boolean;
  summaryAt: number;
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
      `SELECT session_id, file_id, mode, state, user_id, UNIX_TIMESTAMP(created_at) AS created_at_seconds, idempotency_key IS NULL AS is_background_job,
              last_heartbeat >= DATE_SUB(NOW(), INTERVAL ? SECOND) AS heartbeat_is_fresh,
              census_replacement_completed_at IS NOT NULL AS replacement_marker_set,
              CASE WHEN state = ? AND idempotency_key IS NOT NULL AND REGEXP_LIKE(error_message, ?, 'c') THEN error_message END AS takeover_message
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
      UploadSessionState.FAILED,
      ARCGIS_TAKEOVER_PATTERN.source,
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
    const takeover = typeof row.takeover_message === 'string' ? ARCGIS_TAKEOVER_PATTERN.exec(row.takeover_message) : null;
    return {
      sessionID: String(row.session_id),
      fileID,
      jobID: match ? parseJobID(match[1]) : null,
      mode: row.mode === null || row.mode === undefined ? null : String(row.mode),
      state: row.state as UploadSessionState,
      userID: String(row.user_id),
      createdAt: Number(row.created_at_seconds),
      isBackgroundJob,
      heartbeatIsFresh: Boolean(row.heartbeat_is_fresh),
      replacementMarkerSet: Boolean(row.replacement_marker_set),
      takeover: takeover ? { importSessionID: takeover[1], successorID: takeover[2] } : null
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
    `SELECT j.JobID, j.Status, j.CreatedBy, UNIX_TIMESTAMP(j.CreatedAt) AS createdAt, e.EventID,
            CASE WHEN j.SourceFormat = ? THEN JSON_UNQUOTE(JSON_EXTRACT(j.Payload, '$.arcgisImportSession.importSessionId')) END AS importSessionID,
            JSON_UNQUOTE(JSON_EXTRACT(e.Details, '$.uploadSessionID')) AS replacementSessionID
     FROM catalog.background_jobs j
     LEFT JOIN catalog.background_job_events e ON e.JobID = j.JobID AND e.EventType = ?
     WHERE j.SchemaName = ? AND j.PlotID = ? AND j.CensusID = ? AND j.JobID IN (${buildInPlaceholders(jobIDs.length)})
     ORDER BY e.EventID DESC`,
    [SourceFormat.arcgis_xlsx, CENSUS_REPLACEMENT_STARTED_JOB_EVENT, schema, plotID, censusID, ...jobIDs]
  );
  for (const row of rows as Array<Record<string, unknown>>) {
    const jobID = Number(row.JobID);
    let job = jobs.get(jobID);
    if (!job) {
      job = {
        status: row.Status as BackgroundJobStatus,
        userID: String(row.CreatedBy),
        createdAt: Number(row.createdAt),
        importSessionID: row.importSessionID as string | null,
        replacementSessions: new Set()
      };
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
  since: number | undefined,
  recordIDs: string[] = []
): Promise<ReplacementSummary[]> {
  if (since === undefined && recordIDs.length === 0) return [];
  const cutoff = since === undefined ? 'DATE_SUB(NOW(), INTERVAL ? DAY)' : 'FROM_UNIXTIME(?)';
  const rows = await connectionManager.executeQuery(
    safeFormatQuery(
      schema,
      `SELECT RecordID, UNIX_TIMESTAMP(ChangeTimestamp) AS changedAt, ChangedBy FROM ??.unifiedchangelog
       WHERE TableName = ? AND PlotID = ? AND CensusID = ? AND ChangeTimestamp >= ${cutoff}
       ${recordIDs.length > 0 ? `AND RecordID IN (${buildInPlaceholders(recordIDs.length)})` : ''}
       ORDER BY ChangeTimestamp DESC`
    ),
    [CENSUS_REPLACEMENT_TABLE_NAME, plotID, censusID, since ?? UPLOAD_SESSION_RETENTION_DAYS, ...recordIDs]
  );
  return (rows as Array<Record<string, unknown>>).map(row => ({
    recordID: String(row.RecordID),
    changedAt: Number(row.changedAt),
    changedBy: row.ChangedBy as string | null
  }));
}

async function readArcgisReplacementUploads(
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
      attempts.reduce((oldest, session) => Math.min(oldest, session.createdAt), Infinity),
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
  // A markerless browser takeover can carry deletes older than the oldest unsettled session.
  const recoveryCandidates = browsersWithoutMarkers.length > 0 ? candidates : candidates.slice(0, Math.max(0, oldestUnsettled));
  for (const session of recoveryCandidates) {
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
  const jobAttemptsByImport = new Map<string, Map<string, number>>();
  for (const session of candidates) {
    const job = jobFor(session);
    if (!job?.importSessionID || job.userID !== session.userID || job.createdAt > session.createdAt) continue;
    // Legacy waiting jobs may have written a summary without recording a replacement event.
    if (job.replacementSessions.size > 0 ? !job.replacementSessions.has(session.sessionID) : job.status === 'failed' || job.status === 'cancelled') {
      continue;
    }
    const attempts = jobAttemptsByImport.get(job.importSessionID) ?? new Map<string, number>();
    attempts.set(session.userID, Math.min(attempts.get(session.userID) ?? Infinity, session.createdAt));
    jobAttemptsByImport.set(job.importSessionID, attempts);
  }
  const couldBeJobSummary = (importSessionID: string, { changedBy, changedAt }: ReplacementSummary) =>
    changedBy !== null && (jobAttemptsByImport.get(importSessionID)?.get(changedBy) ?? Infinity) <= changedAt;
  const browsersByID = new Map(browsersWithoutMarkers.map(session => [session.sessionID, session]));
  const takeovers = candidates.flatMap(predecessor => {
    if (!predecessor.takeover) return [];
    const { importSessionID, successorID } = predecessor.takeover;
    const successor = browsersByID.get(successorID);
    if (!successor || successor.userID !== predecessor.userID) return [];
    if (predecessor.createdAt > successor.createdAt || (predecessor.createdAt === successor.createdAt && predecessor.sessionID >= successorID)) return [];
    return [{ predecessor, successor, importSessionID }];
  });
  const relevantImportIDs = new Set([...jobs.values()].map(job => job.importSessionID).filter(id => id !== null));
  for (const { importSessionID } of takeovers) relevantImportIDs.add(importSessionID);
  for (const { recordID } of arcgisSummaries) relevantImportIDs.add(recordID.slice(ARCGIS_SUMMARY_PREFIX.length));
  const imports = await readArcgisImportsCommittedBy(
    connectionManager,
    schema,
    [...browsersWithoutMarkers, ...arcgisCompletionAttempts].map(session => session.sessionID),
    [...relevantImportIDs]
  );
  const knownImports = new Set(imports.map(arcgisImport => arcgisImport.importSessionID));
  const summaryByID = new Map(summaries.map(summary => [summary.recordID, summary] as const).reverse());
  const scopedLinkedImports = imports.filter(arcgisImport => arcgisImport.plotID === plotID && arcgisImport.censusID === censusID);
  // Takeover transfers the link and clears the marker, but leaves the summary at the time of the deletes.
  const missingLinkedSummaryIDs = new Set(
    scopedLinkedImports
      .filter(({ uploadSessionID, replacementMarkerSet }) => uploadSessionID !== null && browsersByID.has(uploadSessionID) && !replacementMarkerSet)
      .map(({ importSessionID }) => buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.arcgisImport, importSessionID))
      .filter(recordID => !summaryByID.has(recordID))
  );
  const expiredTakeovers = takeovers
    .filter(({ importSessionID }) => !knownImports.has(importSessionID))
    .map(takeover => ({
      ...takeover,
      recordID: buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.arcgisImport, takeover.importSessionID)
    }));
  const olderRecordIDs = new Set([...missingLinkedSummaryIDs, ...expiredTakeovers.map(({ recordID }) => recordID).filter(id => !summaryByID.has(id))]);
  const olderSummaries = await readReplacementSummaries(connectionManager, schema, plotID, censusID, undefined, [...olderRecordIDs]);
  for (const summary of olderSummaries.reverse()) summaryByID.set(summary.recordID, summary);
  const linkedImports = new Map<string, LinkedArcgisEvidence>();
  const markedArcgisUploads = new Map<string, string>();
  for (const arcgisImport of scopedLinkedImports) {
    const { uploadSessionID, importSessionID } = arcgisImport;
    if (uploadSessionID === null) continue;
    if (arcgisImport.replacementMarkerSet) markedArcgisUploads.set(importSessionID, uploadSessionID);
    const previous = linkedImports.get(uploadSessionID);
    const recordID = buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.arcgisImport, importSessionID);
    const summaryAt = Math.max(summaryByID.get(recordID)?.changedAt ?? -Infinity, previous?.summaryAt ?? -Infinity);
    linkedImports.set(uploadSessionID, {
      markerSet: arcgisImport.replacementMarkerSet || previous?.markerSet === true,
      summaryAt
    });
  }
  const interruptedArcgisAttempts = browsersWithoutMarkers.filter(session => !linkedImports.has(session.sessionID));
  const expiredImportSummaries = arcgisSummaries.filter(summary => {
    const importSessionID = summary.recordID.slice(ARCGIS_SUMMARY_PREFIX.length);
    return !knownImports.has(importSessionID) && !couldBeJobSummary(importSessionID, summary);
  });
  let oldestRecoveryEvidenceAt = olderSummaries.reduce(
    (oldest, { recordID, changedAt }) => (missingLinkedSummaryIDs.has(recordID) ? Math.min(oldest, changedAt) : oldest),
    candidates[oldestUnsettled]?.createdAt ?? Infinity
  );
  // A client-writable takeover message only points to the predecessor's scoped deletion summary.
  for (const { predecessor, successor, importSessionID, recordID } of expiredTakeovers) {
    const summary = summaryByID.get(recordID);
    if (!summary || summary.changedBy !== predecessor.userID || summary.changedAt < predecessor.createdAt || summary.changedAt > successor.createdAt) continue;
    if (couldBeJobSummary(importSessionID, summary)) continue;
    const previous = linkedImports.get(successor.sessionID);
    linkedImports.set(successor.sessionID, {
      markerSet: previous?.markerSet ?? false,
      summaryAt: Math.max(previous?.summaryAt ?? -Infinity, summary.changedAt)
    });
    oldestRecoveryEvidenceAt = Math.min(oldestRecoveryEvidenceAt, summary.changedAt);
  }
  const arcgisReplacementUploads = await readArcgisReplacementUploads(connectionManager, schema, plotID, censusID, [
    ...arcgisCompletionAttempts.filter(session => {
      const ownedImport = jobFor(session)?.importSessionID;
      return session.createdAt >= oldestRecoveryEvidenceAt && !linkedImports.has(session.sessionID) && !(ownedImport && knownImports.has(ownedImport));
    }),
    ...interruptedArcgisAttempts
  ]);

  const jobsFinishedWithoutReplacing = new Set<string>();
  const loadBeforeNoLoadRetryIDs = new Set<string>();
  let jobProvedRecovery = false;
  const recoveryIndex = candidates.findIndex(session => {
    const { sessionID } = session;
    const job = jobFor(session);
    const loadBeforeNoLoadRetry = session.isBackgroundJob && session.replacementMarkerSet && jobsFinishedWithoutReplacing.has(session.fileID);
    if (loadBeforeNoLoadRetry) loadBeforeNoLoadRetryIDs.add(sessionID);
    if (finishedJobWithoutReplacing(session)) jobsFinishedWithoutReplacing.add(session.fileID);
    if (job?.status === 'completed') {
      // Order recovery at the attempt that replaced the census, even if that attempt is outside retention.
      jobProvedRecovery =
        job.replacementSessions.size > 0
          ? job.replacementSessions.values().next().value === sessionID
          : loadBeforeNoLoadRetry || (!!job.importSessionID && markedArcgisUploads.get(job.importSessionID) === sessionID);
      if (jobProvedRecovery) return true;
    }
    return (
      (arcgisReplacementUploads.has(sessionID) && !isInterruptedBrowserSession(session)) ||
      (legacyCompletionIDs.has(sessionID) && (session.replacementMarkerSet || linkedImports.get(sessionID)?.markerSet))
    );
  });
  const recoveryAt = candidates[recoveryIndex]?.createdAt ?? -Infinity;
  let ordinaryCompletionAt: number | undefined;
  let latestInterruptionID: string | undefined;
  let censusMayBeIncomplete = false;
  for (const [index, session] of candidates.entries()) {
    const { sessionID } = session;
    if (index === recoveryIndex && jobProvedRecovery) break;
    if (ordinaryCompletionAt === undefined && isFreshActiveSession(session)) {
      return { status: INTERRUPTED_UPLOAD_STATUS.inProgress };
    }
    if (stoppedAfterReplacing(jobFor(session), sessionID)) {
      latestInterruptionID ??= sessionID;
      censusMayBeIncomplete = true;
      break;
    }
    if (index === recoveryIndex) break;
    if (finishedJobWithoutReplacing(session)) continue;
    if (session.state === UploadSessionState.COMPLETED || loadBeforeNoLoadRetryIDs.has(sessionID)) {
      ordinaryCompletionAt = session.createdAt;
      continue;
    }
    if (!isInterruptedBrowserSession(session)) continue;

    const linkedImport = linkedImports.get(sessionID);
    const hasArcgisReplacement = linkedImport?.markerSet || arcgisReplacementUploads.has(sessionID);
    const linkedSummaryAt = linkedImport?.summaryAt ?? -Infinity;
    const hasLinkedSummary = linkedSummaryAt >= session.createdAt || linkedSummaryAt > recoveryAt;
    const completedAt = ordinaryCompletionAt;
    if (completedAt === undefined) {
      latestInterruptionID ??= sessionID;
      censusMayBeIncomplete ||=
        session.replacementMarkerSet ||
        hasArcgisReplacement ||
        hasLinkedSummary ||
        (newestSummary !== undefined && newestSummary.changedAt >= session.createdAt);
      continue;
    }
    // Behind a completion only evidence attributable to this interruption can keep the warning alive.
    const exactSummary = buildCensusReplacementSummaryRecordID(CENSUS_REPLACEMENT_UPLOAD_SCOPE.uploadSession, sessionID);
    if (
      session.replacementMarkerSet ||
      hasArcgisReplacement ||
      summaryByID.has(exactSummary) ||
      hasLinkedSummary ||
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
