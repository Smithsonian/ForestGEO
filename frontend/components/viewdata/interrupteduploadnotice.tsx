'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
const DISMISSED_WARNING_MARKER = 'warning';
type DismissalMarker = typeof DISMISSED_MARKER | typeof DISMISSED_WARNING_MARKER;

export interface InterruptedUploadNoticeProps {
  schema: string | undefined;
  plotID: number | undefined;
  censusID: number | undefined;
  isUploadDialogOpen: boolean;
}

interface ScopedAnswer {
  scope: string;
  result: InterruptedUploadResult;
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

function dismissesNotice(marker: string | null | undefined, censusMayBeIncomplete: boolean): boolean {
  return marker === DISMISSED_MARKER || (!censusMayBeIncomplete && marker === DISMISSED_WARNING_MARKER);
}

function isDismissedInThisBrowser(sessionID: string, censusMayBeIncomplete: boolean): boolean {
  try {
    return dismissesNotice(window.localStorage.getItem(`${DISMISSED_SESSION_STORAGE_KEY_PREFIX}${sessionID}`), censusMayBeIncomplete);
  } catch {
    return false;
  }
}

function rememberDismissalInThisBrowser(sessionID: string, marker: DismissalMarker): DismissalMarker {
  try {
    const key = `${DISMISSED_SESSION_STORAGE_KEY_PREFIX}${sessionID}`;
    if (marker === DISMISSED_WARNING_MARKER && window.localStorage.getItem(key) === DISMISSED_MARKER) return DISMISSED_MARKER;
    window.localStorage.setItem(key, marker);
  } catch {
    // localStorage can be unavailable (private mode, blocked storage); the notice then stays dismissed for this page only.
  }
  return marker;
}

export default function InterruptedUploadNotice({ schema, plotID, censusID, isUploadDialogOpen }: InterruptedUploadNoticeProps) {
  const scope = schema && plotID && censusID ? `${schema}:${plotID}:${censusID}` : '';
  const [answer, setAnswer] = useState<ScopedAnswer | null>(null);
  const [dismissals, setDismissals] = useState<ReadonlyMap<string, DismissalMarker>>(new Map());
  const [finishCount, setFinishCount] = useState(0);
  const lookup = useRef({ scope, terminal: false });
  const noticeScope = useMemo(() => ({ siteSchema: schema, plotID, censusID }), [schema, plotID, censusID]);
  const askAgain = useCallback(async () => setFinishCount(count => count + 1), []);
  useReloadOnFinishedUploadJob(noticeScope, scope !== '', askAgain);

  const currentResult = answer?.scope === scope ? answer.result : null;
  const shownSessionID =
    currentResult?.status === INTERRUPTED_UPLOAD_STATUS.interrupted &&
    !dismissesNotice(dismissals.get(currentResult.sessionID), currentResult.censusMayBeIncomplete) &&
    !isDismissedInThisBrowser(currentResult.sessionID, currentResult.censusMayBeIncomplete)
      ? currentResult.sessionID
      : null;

  useEffect(() => {
    if (lookup.current.scope !== scope) {
      lookup.current = { scope, terminal: false };
      setAnswer(null);
    }
    const lookupState = lookup.current;
    if (!scope || !schema || isUploadDialogOpen || lookupState.terminal) return;

    const query = new URLSearchParams({ schema, plotID: String(plotID), censusID: String(censusID) });
    let pendingRequest: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function cancelLookup() {
      clearTimeout(timer);
      pendingRequest?.abort();
    }

    async function readAnswer() {
      const controller = new AbortController();
      pendingRequest = controller;
      let response: Response | undefined;
      try {
        response = await fetch(`${INTERRUPTED_UPLOAD_ENDPOINT}?${query}`, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!response.ok) throw new Error(`Interrupted-upload request returned ${response.status}`);
        const result = parseInterruptedUploadAnswer(await response.json());
        if (controller.signal.aborted) return;
        setAnswer({ scope, result });
      } catch (error: unknown) {
        if (controller.signal.aborted) return;
        ailogger.error(`Failed to read the interrupted-upload state for ${scope}:`, error instanceof Error ? error : new Error(String(error)));
        const retryable = error instanceof TypeError || (response && RETRYABLE_LOOKUP_FAILURE_STATUSES.includes(response.status));
        if (!retryable) {
          lookupState.terminal = true;
          document.removeEventListener('visibilitychange', refreshWhenVisible);
          setAnswer(null);
          return;
        }
      }
      pendingRequest = undefined;
      timer = setTimeout(() => void readAnswer(), POLL_INTERVAL_MS);
    }

    function refreshWhenVisible() {
      cancelLookup();
      if (document.visibilityState === 'visible') void readAnswer();
    }

    document.addEventListener('visibilitychange', refreshWhenVisible);
    refreshWhenVisible();
    return () => {
      document.removeEventListener('visibilitychange', refreshWhenVisible);
      cancelLookup();
    };
  }, [scope, schema, plotID, censusID, isUploadDialogOpen, finishCount]);

  const dismiss = useCallback((sessionID: string, censusMayBeIncomplete: boolean) => {
    const marker = rememberDismissalInThisBrowser(sessionID, censusMayBeIncomplete ? DISMISSED_MARKER : DISMISSED_WARNING_MARKER);
    setDismissals(previous => new Map(previous).set(sessionID, marker));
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
          onClick={() => dismiss(shownSessionID, currentResult.censusMayBeIncomplete)}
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
