'use client';

import React, { useEffect, useRef, useState } from 'react';
import { Box, Button, Chip, LinearProgress, Modal, ModalClose, Sheet, Stack, Typography } from '@mui/joy';
import CloudUploadOutlined from '@mui/icons-material/CloudUploadOutlined';
import ErrorOutline from '@mui/icons-material/ErrorOutline';
import ailogger from '@/ailogger';
import { useDataValidityContext } from '@/app/contexts/datavalidityprovider';
import {
  ACTIVE_JOB_STATUSES,
  TERMINAL_JOB_STATUSES,
  announceFinishedUploadJobs,
  takeNewlyFinishedUploadJobIDs
} from '@/components/uploadsystemhelpers/uploadjobcompletiontracker';
import { invalidateAfter } from '@/lib/query';
import { invalidateChoices } from '@/lib/query/selectOptions';
import StopUploadConfirmDialog from '@/components/uploadsystemhelpers/stopuploadconfirmdialog';
import { SourceFormat } from '@/config/macros/formdetails';
import { UploadCloseConsequence } from '@/config/macros/uploadsystemmacros';
import { normalizeUploadMode, UploadMode } from '@/config/uploadmodes';
import { UPLOAD_JOB_BUSY_CODE, UPLOAD_JOB_BUSY_MESSAGE, UPLOAD_JOB_CANCEL_REFUSED_MESSAGE, type UploadJobFailureContext } from '@/lib/background-jobs/types';

export const JOB_POLL_INTERVAL_MS = 10_000;
const TERMINAL_JOB_VISIBILITY_MS = 24 * 60 * 60 * 1000;

const CANCELLABLE_JOB_STATUSES = new Set(['queued', 'running', 'waiting_retry']);

export interface UploadJobSummary {
  jobID: number;
  status: string;
  phase: string;
  percentComplete: number;
  totalFiles: number;
  processedRows: number;
  failedRows: number;
  lastError: string | null;
  failureContext?: UploadJobFailureContext | null;
  retryCount?: number;
  maxRetries?: number;
  sourceFormat?: string | null;
  uploadMode?: string | null;
  /** True once the worker recorded the start of the census replacement. Display only: the server decides every cancel. */
  censusReplacementStarted?: boolean;
  updatedAt: string;
}

export function selectVisibleJobs(jobs: UploadJobSummary[], nowMs: number = Date.now()): UploadJobSummary[] {
  return jobs.filter(job => {
    if (ACTIVE_JOB_STATUSES.has(job.status)) return true;
    if (!TERMINAL_JOB_STATUSES.has(job.status)) return false;
    const updatedAtMs = new Date(job.updatedAt).getTime();
    return Number.isFinite(updatedAtMs) && nowMs - updatedAtMs <= TERMINAL_JOB_VISIBILITY_MS;
  });
}

/**
 * Chooses the job the badge headline speaks for, and whether the badge reads as
 * failed.
 *
 * The list arrives ordered by UpdatedAt and terminal jobs stay visible for a
 * day, so `jobs[0]` is regularly a finished job standing in front of work that
 * is still running. Live work is what the badge exists to surface, so an active
 * job always outranks a terminal one, and a past failure only colours the badge
 * once nothing is in flight — otherwise one failed job paints a healthy running
 * upload red for the rest of the day.
 */
export function summarizeJobs(jobs: UploadJobSummary[]): { primaryJob: UploadJobSummary; hasFailure: boolean } {
  const activeJobs = jobs.filter(job => ACTIVE_JOB_STATUSES.has(job.status));
  return {
    primaryJob: activeJobs[0] ?? jobs[0],
    hasFailure: activeJobs.length === 0 && jobs.some(job => job.status === 'failed')
  };
}

/** Cancel is shown disabled, with the reason, once the old census is being replaced. */
function isCancelRefused(job: UploadJobSummary): boolean {
  return CANCELLABLE_JOB_STATUSES.has(job.status) && job.censusReplacementStarted === true;
}

/** What a busy answer was given for. It stops applying when the job changes status or gets the flag, not on a progress poll. */
function cancelSignature(job: UploadJobSummary): string {
  return `${job.status}:${job.censusReplacementStarted === true}`;
}

/** Per job, a number that is new each time a poll shows a different signature or no longer shows the job, and never repeats. */
interface CancelGenerations {
  last: number;
  byJob: Map<number, { signature: string; generation: number }>;
}

/** Records what a poll showed and returns the jobs that moved to a new generation, which includes the jobs it no longer shows. */
function recordCancelGenerations(generations: CancelGenerations, polledJobs: UploadJobSummary[]): number[] {
  const moved: number[] = [];
  const polledJobIDs = new Set<number>();
  for (const job of polledJobs) {
    polledJobIDs.add(job.jobID);
    const signature = cancelSignature(job);
    if (generations.byJob.get(job.jobID)?.signature === signature) continue;
    generations.last += 1;
    generations.byJob.set(job.jobID, { signature, generation: generations.last });
    moved.push(job.jobID);
  }
  for (const jobID of [...generations.byJob.keys()]) {
    if (polledJobIDs.has(jobID)) continue;
    generations.byJob.delete(jobID);
    moved.push(jobID);
  }
  return moved;
}

function withoutJobs(jobIDs: Set<number>, removed: number[]): Set<number> {
  if (!removed.some(jobID => jobIDs.has(jobID))) return jobIDs;
  const next = new Set(jobIDs);
  for (const jobID of removed) next.delete(jobID);
  return next;
}

function consequenceOfStopping(job: UploadJobSummary): UploadCloseConsequence {
  return normalizeUploadMode(job.uploadMode) === UploadMode.CLEAN_REUPLOAD
    ? UploadCloseConsequence.REPLACED_DATA_NOT_RESTORED
    : UploadCloseConsequence.CHANGES_MAY_BE_PARTLY_SAVED;
}

async function errorCodeOf(response: Response): Promise<string | null> {
  try {
    const body = (await response.json()) as { code?: unknown };
    return typeof body.code === 'string' ? body.code : null;
  } catch {
    return null;
  }
}

function formatPhase(phase: string): string {
  return phase
    .split('_')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

/** Status-derived label that overrides the phase text when set. */
function describeJobStatus(status: string): string | null {
  if (status === 'cancel_requested') return 'Cancelling…';
  if (status === 'waiting_retry') return 'Retrying soon';
  return null;
}

interface UploadJobStatusBadgeProps {
  schema?: string;
  plotID?: number;
  censusID?: number;
}

/** Everything the badge holds (jobs, open details, confirmation, cancels in flight) belongs to one site, plot and census, so a new scope starts from nothing. */
export default function UploadJobStatusBadge(props: UploadJobStatusBadgeProps) {
  return <UploadJobStatusBadgeForScope key={`${props.schema}:${props.plotID}:${props.censusID}`} {...props} />;
}

function UploadJobStatusBadgeForScope({ schema, plotID, censusID }: UploadJobStatusBadgeProps) {
  const { triggerRefresh } = useDataValidityContext();
  const [jobs, setJobs] = useState<UploadJobSummary[]>([]);
  const [detailOpen, setDetailOpen] = useState(false);
  const [cancellingJobIDs, setCancellingJobIDs] = useState<Set<number>>(new Set());
  // Bumped to force an immediate refetch outside the poll cadence (e.g. after
  // a cancel request was rejected, so stale local state resyncs right away).
  const [refetchNonce, setRefetchNonce] = useState(0);
  const [confirmJobID, setConfirmJobID] = useState<number | null>(null);
  // Jobs whose last cancel was answered busy: it was not applied. Cleared when the job moves to a new generation and on the next Cancel click.
  const [busyJobs, setBusyJobs] = useState<Set<number>>(new Set());
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Written when a poll result is applied, not in an effect, so two polls applied before one render both count.
  const cancelGenerationsRef = useRef<CancelGenerations>({ last: 0, byJob: new Map() });
  const announcedStateRef = useRef('');
  const [announcement, setAnnouncement] = useState('');

  useEffect(() => {
    const state = jobs.map(job => `${job.jobID}:${job.status}`).join('|');
    if (state && state !== announcedStateRef.current) {
      announcedStateRef.current = state;
      setAnnouncement(jobs.map(job => `Upload job ${job.jobID}: ${describeJobStatus(job.status) ?? formatPhase(job.phase)}`).join('. '));
    }
  }, [jobs]);

  // The dialog follows the polled job: once it can no longer be cancelled, or the replacement started, it closes.
  const confirmJob = jobs.find(job => job.jobID === confirmJobID && CANCELLABLE_JOB_STATUSES.has(job.status) && !isCancelRefused(job)) ?? null;
  useEffect(() => {
    if (confirmJobID !== null && confirmJob === null) setConfirmJobID(null);
  }, [confirmJobID, confirmJob]);

  function askToStop(jobID: number) {
    setBusyJobs(prev => withoutJobs(prev, [jobID]));
    setConfirmJobID(jobID);
  }

  async function handleCancelJob(jobID: number) {
    const generationWhenSent = cancelGenerationsRef.current.byJob.get(jobID)?.generation;
    if (!schema) {
      ailogger.warn(`[UploadJobStatusBadge] Cannot cancel job ${jobID}: no schema in scope`);
      return;
    }
    setCancellingJobIDs(prev => new Set(prev).add(jobID));
    try {
      const params = new URLSearchParams({ schema });
      const response = await fetch(`/api/uploadjobs/${jobID}?${params.toString()}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'cancel' })
      });
      if (!response.ok) {
        ailogger.warn(`[UploadJobStatusBadge] Cancel request for job ${jobID} returned HTTP ${response.status}`);
        // Busy: this cancel was not applied, and the replacement may have committed since. Never resent here; the user presses Cancel again.
        // A poll that moved the job to a new generation while the answer was on its way makes the answer stale, even if the job is back in the status it was sent under.
        if (response.status === 423 && (await errorCodeOf(response)) === UPLOAD_JOB_BUSY_CODE) {
          if (cancelGenerationsRef.current.byJob.get(jobID)?.generation === generationWhenSent) {
            setBusyJobs(prev => new Set(prev).add(jobID));
          }
        }
        // The job may have changed state since the last poll (e.g. finished or
        // already cancelled); refetch immediately so the UI resyncs instead of
        // showing a stale cancellable job until the next poll tick.
        setRefetchNonce(nonce => nonce + 1);
        return;
      }
      const payload = (await response.json()) as { success?: boolean; pending?: boolean };
      // pending=true means a running job flipped to cancel_requested and the
      // worker will finalize it; otherwise the job is already cancelled and
      // drops out of the active list immediately.
      setJobs(prev =>
        payload.pending ? prev.map(job => (job.jobID === jobID ? { ...job, status: 'cancel_requested' } : job)) : prev.filter(job => job.jobID !== jobID)
      );
    } catch (error) {
      ailogger.warn('[UploadJobStatusBadge] Failed to cancel upload job:', error instanceof Error ? error : new Error(String(error)));
    } finally {
      setCancellingJobIDs(prev => {
        const next = new Set(prev);
        next.delete(jobID);
        return next;
      });
    }
  }

  useEffect(() => {
    function showJobs(visibleJobs: UploadJobSummary[]) {
      const movedJobIDs = recordCancelGenerations(cancelGenerationsRef.current, visibleJobs);
      setBusyJobs(prev => withoutJobs(prev, movedJobIDs));
      setJobs(visibleJobs);
    }

    if (!schema || !plotID || !censusID) {
      showJobs([]);
      return;
    }

    let cancelled = false;
    let requestInFlight = false;
    const schemaName = schema;

    function refreshAfterFinishedUploadJobs(polledJobs: UploadJobSummary[]) {
      const finishedJobIDs = takeNewlyFinishedUploadJobIDs(polledJobs);
      if (finishedJobIDs.length === 0) return;
      const scope = { siteSchema: schemaName, plotID, censusID };
      void invalidateChoices(scope, ['trees', 'stems']).catch(error => ailogger.error('Finished upload choices eviction failed:', error));
      triggerRefresh();
      announceFinishedUploadJobs(scope);
      // Not awaited: a slow refetch must never delay or skip the next poll.
      invalidateAfter('upload-job', scope).catch((error: unknown) => {
        ailogger.error(
          `[UploadJobStatusBadge] Grid refresh after upload job(s) ${finishedJobIDs.join(', ')} finished was rejected`,
          error instanceof Error ? error : new Error(String(error))
        );
      });
    }

    async function fetchJobs() {
      if (requestInFlight) return;
      requestInFlight = true;
      try {
        const params = new URLSearchParams({
          schema: schemaName,
          plotID: String(plotID),
          censusID: String(censusID),
          activeOnly: 'false',
          limit: '25'
        });
        const response = await fetch(`/api/uploadjobs?${params.toString()}`);
        if (!response.ok) return;
        const payload = (await response.json()) as { jobs?: UploadJobSummary[] };
        // A response for a scope we already left is dropped before the tracker sees
        // it; its jobs stay pending and are handled when that scope is polled again.
        if (cancelled) return;
        const polledJobs = payload.jobs ?? [];
        showJobs(selectVisibleJobs(polledJobs));
        refreshAfterFinishedUploadJobs(polledJobs);
      } catch (error) {
        ailogger.warn('[UploadJobStatusBadge] Failed to poll upload jobs:', error instanceof Error ? error : new Error(String(error)));
      } finally {
        requestInFlight = false;
      }
    }

    fetchJobs();
    pollTimerRef.current = setInterval(fetchJobs, JOB_POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      if (pollTimerRef.current) {
        clearInterval(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, [schema, plotID, censusID, refetchNonce, triggerRefresh]);

  if (jobs.length === 0) return null;

  const { primaryJob, hasFailure } = summarizeJobs(jobs);
  const hasWaitingRetry = jobs.some(job => job.status === 'waiting_retry');
  const color = hasFailure ? 'danger' : hasWaitingRetry ? 'warning' : 'primary';
  const progressValue = Math.max(1, Math.round(primaryJob.percentComplete || 0));

  return (
    <>
      <Sheet
        variant="soft"
        color={color}
        role="button"
        tabIndex={0}
        onClick={() => setDetailOpen(true)}
        onKeyDown={event => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            setDetailOpen(true);
          }
        }}
        aria-label="Open upload job progress details"
        sx={{
          width: '100%',
          borderRadius: 'sm',
          px: 1.25,
          py: 0.75,
          cursor: 'pointer',
          boxShadow: 'sm'
        }}
      >
        <Stack spacing={0.75}>
          <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
            {hasFailure ? <ErrorOutline fontSize="small" /> : <CloudUploadOutlined fontSize="small" />}
            <Typography level="body-sm" sx={{ fontWeight: 600, flex: 1 }}>
              Upload job {primaryJob.jobID}: {describeJobStatus(primaryJob.status) ?? formatPhase(primaryJob.phase)}
            </Typography>
            <Chip variant="soft" color={color} size="sm">
              {jobs.length} recent
            </Chip>
            <Typography level="body-xs">{progressValue}%</Typography>
          </Stack>
          {primaryJob.failureContext?.summary && (primaryJob.status === 'failed' || primaryJob.status === 'waiting_retry') && (
            <Typography level="body-xs" color={primaryJob.status === 'failed' ? 'danger' : 'warning'}>
              {primaryJob.failureContext.summary}
            </Typography>
          )}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <LinearProgress determinate value={progressValue} color={color} sx={{ flex: 1 }} />
            <Typography level="body-xs" color="neutral">
              {primaryJob.sourceFormat === SourceFormat.csv ? 'Rows staged' : 'Rows handled'} {primaryJob.processedRows} / {primaryJob.failedRows} failed
            </Typography>
          </Box>
        </Stack>
      </Sheet>
      <Typography
        role="status"
        aria-live="polite"
        aria-atomic="true"
        sx={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)' }}
      >
        {announcement}
      </Typography>

      <Modal open={detailOpen} onClose={() => setDetailOpen(false)}>
        <Sheet
          variant="outlined"
          sx={{
            position: 'absolute',
            top: '50%',
            left: '50%',
            transform: 'translate(-50%, -50%)',
            minWidth: 320,
            maxWidth: 460,
            borderRadius: 'md',
            p: 3,
            boxShadow: 'lg'
          }}
        >
          <ModalClose />
          <Stack spacing={1.5}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
              <CloudUploadOutlined fontSize="small" />
              <Typography level="title-sm">Upload Jobs</Typography>
            </Stack>

            {jobs.map(job => (
              <Stack key={job.jobID} spacing={0.75}>
                <Stack direction="row" spacing={1} sx={{ alignItems: 'center', justifyContent: 'space-between' }}>
                  <Chip
                    variant="soft"
                    color={job.status === 'waiting_retry' || job.status === 'cancel_requested' ? 'warning' : job.status === 'failed' ? 'danger' : 'primary'}
                    size="sm"
                  >
                    Job {job.jobID}
                  </Chip>
                  <Typography level="body-xs" color="neutral">
                    {Math.round(job.percentComplete || 0)}%
                  </Typography>
                </Stack>
                <Typography level="body-xs" color="neutral">
                  {describeJobStatus(job.status) ?? formatPhase(job.phase)} - {job.totalFiles} file{job.totalFiles === 1 ? '' : 's'} -{' '}
                  {job.sourceFormat === SourceFormat.csv ? 'Rows staged' : 'Rows handled'} {job.processedRows} - {job.failedRows} failed - retry{' '}
                  {job.retryCount ?? 0}/{job.maxRetries ?? '?'}
                </Typography>
                {job.failureContext?.step && <Typography level="body-xs">Last step: {formatPhase(job.failureContext.step)}</Typography>}
                {job.status === 'waiting_retry' && (
                  <Typography level="body-xs" color="warning">
                    The system is retrying this job.
                  </Typography>
                )}
                {job.status === 'failed' && (job.retryCount ?? 0) >= (job.maxRetries ?? Number.MAX_SAFE_INTEGER) && (
                  <Typography level="body-xs" color="danger">
                    Automatic retries exhausted.
                  </Typography>
                )}
                {(job.failureContext?.detail || job.lastError) && (
                  <Typography level="body-xs" color="danger">
                    {job.failureContext?.detail ?? job.lastError}
                  </Typography>
                )}
                {CANCELLABLE_JOB_STATUSES.has(job.status) && (
                  <>
                    <Button
                      size="sm"
                      variant="soft"
                      color="danger"
                      loading={cancellingJobIDs.has(job.jobID)}
                      disabled={isCancelRefused(job)}
                      aria-describedby={isCancelRefused(job) ? `upload-job-${job.jobID}-cancel-refused` : undefined}
                      onClick={() => askToStop(job.jobID)}
                      sx={{ alignSelf: 'flex-start' }}
                    >
                      Cancel
                    </Button>
                    {isCancelRefused(job) && (
                      <Typography id={`upload-job-${job.jobID}-cancel-refused`} level="body-xs">
                        {UPLOAD_JOB_CANCEL_REFUSED_MESSAGE}
                      </Typography>
                    )}
                    {busyJobs.has(job.jobID) && (
                      <Typography level="body-xs" color="warning" role="status">
                        {UPLOAD_JOB_BUSY_MESSAGE}
                      </Typography>
                    )}
                  </>
                )}
              </Stack>
            ))}
          </Stack>
        </Sheet>
      </Modal>
      <StopUploadConfirmDialog
        consequence={confirmJob ? consequenceOfStopping(confirmJob) : null}
        onKeepUploading={() => setConfirmJobID(null)}
        onStopUpload={() => {
          const stopping = confirmJob;
          setConfirmJobID(null);
          if (stopping) void handleCancelJob(stopping.jobID);
        }}
      />
    </>
  );
}
