'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, IconButton } from '@mui/joy';
import CloseRoundedIcon from '@mui/icons-material/CloseRounded';
import ailogger from '@/ailogger';
import { useReloadOnFinishedUploadJob } from '@/components/datagrids/hooks/usereloadonfinisheduploadjob';
import { INTERRUPTED_UPLOAD_ENDPOINT, INTERRUPTED_UPLOAD_STATUS, type InterruptedUploadResult } from '@/lib/uploads/interrupted-upload-result';

export const INTERRUPTED_UPLOAD_NOTICE_TEXT = {
  censusUntouched: 'The last upload did not finish. Your existing data was not changed.',
  censusMayBeIncomplete: 'The last upload did not finish. This census may be incomplete. Upload the file again.'
} as const;

const POLL_INTERVAL_MS = 15_000;
/** 500 is the lookup route's "could not decide" answer (a catalog read failed): keep a shown notice and keep asking. */
const RETRYABLE_LOOKUP_FAILURE_STATUSES: readonly number[] = [500, 502, 503, 504];
const DISMISSED_SESSION_STORAGE_KEY_PREFIX = 'forestgeo:dismissed-interrupted-upload:';
const DISMISSED_MARKER = '1';

export interface InterruptedUploadNoticeProps {
  schema: string | undefined;
  plotID: number | undefined;
  censusID: number | undefined;
  isUploadDialogOpen: boolean;
}

interface ScopedAnswer {
  scope: string;
  result: InterruptedUploadResult;
  /** The last lookup failed in a way that may pass, so it must be asked again whatever `result` shows. A parsed answer clears it. */
  lookupMustBeAskedAgain?: boolean;
}

class UnrecognizedInterruptedUploadAnswerError extends Error {
  constructor(body: unknown) {
    super(`Interrupted-upload answer was not recognised: ${JSON.stringify(body)}`);
    this.name = 'UnrecognizedInterruptedUploadAnswerError';
  }
}

function parseInterruptedUploadAnswer(body: unknown): InterruptedUploadResult {
  const answer = body as Partial<Record<string, unknown>> | null;
  if (answer?.status === INTERRUPTED_UPLOAD_STATUS.none || answer?.status === INTERRUPTED_UPLOAD_STATUS.inProgress) {
    return { status: answer.status };
  }
  if (answer?.status === INTERRUPTED_UPLOAD_STATUS.interrupted && typeof answer.sessionID === 'string' && typeof answer.censusMayBeIncomplete === 'boolean') {
    return { status: answer.status, sessionID: answer.sessionID, censusMayBeIncomplete: answer.censusMayBeIncomplete };
  }
  throw new UnrecognizedInterruptedUploadAnswerError(body);
}

/** The lookup could not be answered (connection lost, gateway error or a failed catalog read) and may be answered next time: keep a notice already shown, and keep asking either way. */
function answerWhileLookupFails(previous: ScopedAnswer | null, scope: string): ScopedAnswer {
  if (previous?.scope === scope && previous.result.status === INTERRUPTED_UPLOAD_STATUS.interrupted) return { ...previous, lookupMustBeAskedAgain: true };
  return { scope, result: { status: INTERRUPTED_UPLOAD_STATUS.inProgress }, lookupMustBeAskedAgain: true };
}

function isDismissedInThisBrowser(sessionID: string): boolean {
  try {
    return window.localStorage.getItem(`${DISMISSED_SESSION_STORAGE_KEY_PREFIX}${sessionID}`) === DISMISSED_MARKER;
  } catch {
    return false;
  }
}

function rememberDismissalInThisBrowser(sessionID: string): void {
  try {
    window.localStorage.setItem(`${DISMISSED_SESSION_STORAGE_KEY_PREFIX}${sessionID}`, DISMISSED_MARKER);
  } catch {
    // localStorage can be unavailable (private mode, blocked storage); the notice then stays dismissed for this page only.
  }
}

export default function InterruptedUploadNotice({ schema, plotID, censusID, isUploadDialogOpen }: InterruptedUploadNoticeProps) {
  const scope = schema && plotID && censusID ? `${schema}:${plotID}:${censusID}` : '';
  const [answer, setAnswer] = useState<ScopedAnswer | null>(null);
  const [dismissedSessionIDs, setDismissedSessionIDs] = useState<ReadonlySet<string>>(new Set());
  const [pollCount, setPollCount] = useState(0);
  const noticeScope = useMemo(() => ({ siteSchema: schema, plotID, censusID }), [schema, plotID, censusID]);
  const askAgain = useCallback(async () => setPollCount(count => count + 1), []);
  useReloadOnFinishedUploadJob(noticeScope, scope !== '', askAgain);

  const currentResult = answer?.scope === scope ? answer.result : null;
  const shownSessionID =
    currentResult?.status === INTERRUPTED_UPLOAD_STATUS.interrupted &&
    !dismissedSessionIDs.has(currentResult.sessionID) &&
    !isDismissedInThisBrowser(currentResult.sessionID)
      ? currentResult.sessionID
      : null;
  const shouldPoll =
    currentResult?.status === INTERRUPTED_UPLOAD_STATUS.inProgress ||
    shownSessionID !== null ||
    (answer?.scope === scope && answer.lookupMustBeAskedAgain === true);

  useEffect(() => {
    if (!scope || isUploadDialogOpen) return;

    const controller = new AbortController();
    const requestScope = scope;
    const query = new URLSearchParams({ schema: schema as string, plotID: String(plotID), censusID: String(censusID) });

    async function readAnswer() {
      let retryableLookupFailure = false;
      try {
        const response = await fetch(`${INTERRUPTED_UPLOAD_ENDPOINT}?${query}`, { signal: controller.signal });
        retryableLookupFailure = RETRYABLE_LOOKUP_FAILURE_STATUSES.includes(response.status);
        if (!response.ok) throw new Error(`Interrupted-upload request returned ${response.status}`);
        const result = parseInterruptedUploadAnswer(await response.json());
        if (!controller.signal.aborted) setAnswer({ scope: requestScope, result });
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        ailogger.error(`Failed to read the interrupted-upload state for ${requestScope}:`, error instanceof Error ? error : new Error(String(error)));
        const lookupMayAnswerNextTime = retryableLookupFailure || error instanceof TypeError;
        setAnswer(previous =>
          lookupMayAnswerNextTime ? answerWhileLookupFails(previous, requestScope) : { scope: requestScope, result: { status: INTERRUPTED_UPLOAD_STATUS.none } }
        );
      }
    }
    void readAnswer();

    return () => controller.abort();
  }, [scope, schema, plotID, censusID, isUploadDialogOpen, pollCount]);

  useEffect(() => {
    if (!shouldPoll || isUploadDialogOpen) return;
    const timer = setTimeout(() => setPollCount(count => count + 1), POLL_INTERVAL_MS);
    return () => clearTimeout(timer);
  }, [shouldPoll, isUploadDialogOpen, answer]);

  const dismiss = useCallback((sessionID: string) => {
    rememberDismissalInThisBrowser(sessionID);
    setDismissedSessionIDs(previous => new Set(previous).add(sessionID));
  }, []);

  if (currentResult?.status !== INTERRUPTED_UPLOAD_STATUS.interrupted || shownSessionID === null) return null;

  return (
    <Alert
      role="status"
      color={currentResult.censusMayBeIncomplete ? 'danger' : 'warning'}
      variant="soft"
      endDecorator={
        <IconButton
          size="sm"
          variant="plain"
          color={currentResult.censusMayBeIncomplete ? 'danger' : 'warning'}
          aria-label="Dismiss this notice"
          onClick={() => dismiss(shownSessionID)}
        >
          <CloseRoundedIcon />
        </IconButton>
      }
      sx={{ alignItems: 'flex-start' }}
    >
      {currentResult.censusMayBeIncomplete ? INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete : INTERRUPTED_UPLOAD_NOTICE_TEXT.censusUntouched}
    </Alert>
  );
}
