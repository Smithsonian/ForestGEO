import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import InterruptedUploadNotice, { INTERRUPTED_UPLOAD_NOTICE_TEXT, type InterruptedUploadNoticeProps } from './interrupteduploadnotice';
import { INTERRUPTED_UPLOAD_ENDPOINT, INTERRUPTED_UPLOAD_STATUS, type InterruptedUploadResult } from '@/lib/uploads/interrupted-upload-result';
import ailogger from '@/ailogger';
import UploadJobStatusBadge, { JOB_POLL_INTERVAL_MS } from '@/components/client/uploadjobstatusbadge';
import { announceFinishedUploadJobs, resetUploadJobCompletionTrackerForTests } from '@/components/uploadsystemhelpers/uploadjobcompletiontracker';
import { HTTPResponses } from '@/config/macros';

vi.mock('@/ailogger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

vi.mock('@/lib/query/invalidateAfter', () => ({ invalidateAfter: vi.fn().mockResolvedValue(undefined) }));
const { mockTriggerRefresh } = vi.hoisted(() => ({ mockTriggerRefresh: vi.fn() }));
vi.mock('@/app/contexts/datavalidityprovider', () => ({ useDataValidityContext: () => ({ triggerRefresh: mockTriggerRefresh }) }));

const SCHEMA = 'forestgeo_testing';
const PLOT_ID = 4;
const CENSUS_ID = 7;
const OTHER_CENSUS_ID = 8;
const POLL_INTERVAL_MS = 15_000;
const SESSION_ID = 'upload_mj3k2_first';
const NEXT_SESSION_ID = 'upload_mj3k9_second';
const HTTP_OK = 200;
const HTTP_SERVER_ERROR = 500;

const NONE: InterruptedUploadResult = { status: INTERRUPTED_UPLOAD_STATUS.none };
const IN_PROGRESS: InterruptedUploadResult = { status: INTERRUPTED_UPLOAD_STATUS.inProgress };
const interrupted = (sessionID: string, censusMayBeIncomplete: boolean): InterruptedUploadResult => ({
  status: INTERRUPTED_UPLOAD_STATUS.interrupted,
  sessionID,
  censusMayBeIncomplete
});

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = HTTP_OK): Response {
  return { ok: status >= HTTP_OK && status < 300, status, json: async () => body } as Response;
}

function answerEveryRequestWith(...results: InterruptedUploadResult[]) {
  const queue = [...results];
  fetchMock.mockImplementation(async () => jsonResponse(queue.length > 1 ? queue.shift() : queue[0]));
}

function requestedUrls(): string[] {
  return fetchMock.mock.calls.map(([url]) => String(url));
}

const defaultProps: InterruptedUploadNoticeProps = { schema: SCHEMA, plotID: PLOT_ID, censusID: CENSUS_ID, isUploadDialogOpen: false };
const thisScope = { siteSchema: SCHEMA, plotID: PLOT_ID, censusID: CENSUS_ID };
const jobWithStatus = (status: string) => ({
  jobID: 31,
  status,
  phase: status,
  percentComplete: 0,
  totalFiles: 1,
  processedRows: 0,
  failedRows: 0,
  lastError: null,
  updatedAt: new Date().toISOString()
});

async function renderNotice(props: Partial<InterruptedUploadNoticeProps> = {}) {
  const view = render(<InterruptedUploadNotice {...defaultProps} {...props} />);
  await settle();
  return view;
}

async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

describe('InterruptedUploadNotice', () => {
  let visibility: DocumentVisibilityState;

  async function setVisibility(state: DocumentVisibilityState) {
    visibility = state;
    fireEvent(document, new Event('visibilitychange'));
    await settle();
  }

  async function announce(scope: typeof thisScope) {
    await act(async () => {
      announceFinishedUploadJobs(scope);
    });
    await settle();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    vi.spyOn(document, 'hidden', 'get').mockImplementation(() => visibility === 'hidden');
    vi.stubGlobal('fetch', fetchMock);
    window.localStorage.clear();
    resetUploadJobCompletionTrackerForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('asks the interrupted-upload endpoint about the selected schema, plot and census', async () => {
    answerEveryRequestWith(NONE);
    await renderNotice();
    console.log('[requests]', requestedUrls());
    expect(requestedUrls()).toEqual([`${INTERRUPTED_UPLOAD_ENDPOINT}?schema=${SCHEMA}&plotID=${PLOT_ID}&censusID=${CENSUS_ID}`]);
  });

  it('shows the untouched-census text in a warning status when an upload did not finish', async () => {
    answerEveryRequestWith(interrupted(SESSION_ID, false));
    await renderNotice();

    const notice = screen.getByRole('status');
    console.log('[notice]', notice.textContent, notice.className);
    expect(notice.textContent).toContain('The last upload did not finish. Your existing data was not changed.');
    expect(notice.textContent).toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusUntouched);
    expect(notice.className).toMatch(/colorWarning/);
    expect(notice.className).not.toMatch(/colorDanger/);
  });

  it('shows the incomplete-census text in a danger status when the replacement had started', async () => {
    answerEveryRequestWith(interrupted(SESSION_ID, true));
    await renderNotice();

    const notice = screen.getByRole('status');
    console.log('[notice]', notice.textContent, notice.className);
    expect(notice.textContent).toContain('The last upload did not finish. This census may be incomplete. Upload the file again.');
    expect(notice.className).toMatch(/colorDanger/);
  });

  it.each([
    ['none', NONE],
    ['in progress', IN_PROGRESS]
  ])('shows nothing when the answer is %s', async (_label, answer) => {
    answerEveryRequestWith(answer);
    await renderNotice();
    expect(screen.queryByRole('status')).toBeNull();
    expect(document.body.textContent).not.toContain('did not finish');
  });

  it('asks nothing until the site, plot and census are all known', async () => {
    answerEveryRequestWith(NONE);
    await renderNotice({ censusID: undefined });
    await advance(POLL_INTERVAL_MS * 2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('scope changes', () => {
    it('never shows an answer that arrives late for a census that is no longer selected', async () => {
      let answerFirstCensus: (response: Response) => void = () => undefined;
      fetchMock.mockImplementation((url: string) =>
        url.includes(`censusID=${CENSUS_ID}`)
          ? new Promise<Response>(resolve => {
              answerFirstCensus = resolve;
            })
          : Promise.resolve(jsonResponse(NONE))
      );
      const view = await renderNotice();

      view.rerender(<InterruptedUploadNotice {...defaultProps} censusID={OTHER_CENSUS_ID} />);
      await settle();
      await act(async () => {
        answerFirstCensus(jsonResponse(interrupted(SESSION_ID, true)));
      });
      await settle();

      console.log('[after late answer]', document.body.textContent);
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('hides the previous census answer as soon as the census changes, before the new answer arrives', async () => {
      fetchMock.mockImplementationOnce(async () => jsonResponse(interrupted(SESSION_ID, false)));
      const view = await renderNotice();
      expect(screen.queryByRole('status')).not.toBeNull();

      fetchMock.mockImplementationOnce(() => new Promise<Response>(() => undefined));
      view.rerender(<InterruptedUploadNotice {...defaultProps} censusID={OTHER_CENSUS_ID} />);
      await settle();

      expect(screen.queryByRole('status')).toBeNull();
    });
  });

  describe('dismissal', () => {
    it('hides the notice for that session and remembers it in this browser', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, false));
      const view = await renderNotice();

      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
      expect(screen.queryByRole('status')).toBeNull();

      view.unmount();
      await renderNotice();
      console.log('[after remount]', document.body.textContent, JSON.stringify(window.localStorage));
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('shows the notice again for a later interrupted session', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, false));
      const view = await renderNotice();
      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
      view.unmount();

      answerEveryRequestWith(interrupted(NEXT_SESSION_ID, false));
      await renderNotice();
      expect(screen.queryByRole('status')).not.toBeNull();
    });

    it.each([true, false])('shows danger after dismissing an untouched warning, with browser storage available: %s', async storageAvailable => {
      if (!storageAvailable) {
        const denyStorage = () => {
          throw new DOMException('denied', 'SecurityError');
        };
        vi.spyOn(Storage.prototype, 'getItem').mockImplementation(denyStorage);
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(denyStorage);
      }
      answerEveryRequestWith(interrupted(SESSION_ID, false), interrupted(SESSION_ID, false), interrupted(SESSION_ID, true));
      const view = await renderNotice();
      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
      await announce(thisScope);
      expect(screen.queryByRole('status'), 'the repeated untouched answer stays dismissed').toBeNull();

      await announce(thisScope);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(screen.queryByText(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete), 'the same ID has escalated to danger').not.toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
      await announce(thisScope);
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(screen.queryByRole('status')).toBeNull();
      if (storageAvailable) {
        view.unmount();
        await renderNotice();
        expect(fetchMock).toHaveBeenCalledTimes(5);
        expect(screen.queryByRole('status')).toBeNull();
      }
    });

    it.each([false, true])('honors a legacy dismissal with an incomplete census: %s', async incomplete => {
      window.localStorage.setItem(`forestgeo:dismissed-interrupted-upload:${SESSION_ID}`, '1');
      answerEveryRequestWith(interrupted(SESSION_ID, incomplete));
      await renderNotice();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('keeps another tab’s danger dismissal when dismissing a stale untouched notice', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, false), interrupted(SESSION_ID, true));
      await renderNotice();
      const key = `forestgeo:dismissed-interrupted-upload:${SESSION_ID}`;
      window.localStorage.setItem(key, '1');
      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));

      expect.soft(window.localStorage.getItem(key), 'the stale dismissal preserves the stored danger marker').toBe('1');
      await advance(POLL_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('status'), 'the same session’s danger remains dismissed after polling').toBeNull();
    });

    it('polls after dismissal, keeps the same session hidden and shows a new interruption', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, true), interrupted(SESSION_ID, true), interrupted(NEXT_SESSION_ID, false));
      await renderNotice();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
      await advance(POLL_INTERVAL_MS - 1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await advance(1);
      expect(fetchMock, 'dismissing the notice leaves the next lookup scheduled').toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('status')).toBeNull();
      await advance(POLL_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(screen.getByRole('status').textContent).toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusUntouched);
    });
  });

  describe('polling', () => {
    it('turns an in-progress answer into the interrupted notice once the upload dies', async () => {
      answerEveryRequestWith(IN_PROGRESS, interrupted(SESSION_ID, true));
      await renderNotice();
      expect(screen.queryByRole('status')).toBeNull();

      await advance(POLL_INTERVAL_MS - 1);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await advance(1);

      console.log('[requests]', fetchMock.mock.calls.length, document.body.textContent);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('status').textContent).toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete);
    });

    it('keeps asking every 15 seconds while the interrupted notice is shown', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, false));
      await renderNotice();
      for (let poll = 0; poll < 3; poll++) await advance(POLL_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    it('clears the notice when a later answer says the upload was completed', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, false), NONE);
      await renderNotice();
      expect(screen.queryByRole('status')).not.toBeNull();

      await advance(POLL_INTERVAL_MS);
      expect(screen.queryByRole('status')).toBeNull();
    });

    it.each([false, true])('discovers danger 15 seconds after a clean answer, with a first-seen failed job in the badge: %s', async listed => {
      let badgeRequests = 0;
      let noticeRequests = 0;
      fetchMock.mockImplementation(async (url: string) => {
        if (url.startsWith('/api/uploadjobs?')) {
          badgeRequests++;
          return jsonResponse({ jobs: listed && badgeRequests > 1 ? [jobWithStatus('failed')] : [] });
        }
        noticeRequests++;
        return jsonResponse(noticeRequests === 1 ? NONE : interrupted(SESSION_ID, true));
      });
      render(
        <>
          <UploadJobStatusBadge schema={SCHEMA} plotID={PLOT_ID} censusID={CENSUS_ID} />
          <InterruptedUploadNotice {...defaultProps} />
        </>
      );
      await settle();
      expect([noticeRequests, badgeRequests]).toEqual([1, 1]);
      await advance(POLL_INTERVAL_MS - 1);
      expect([noticeRequests, badgeRequests]).toEqual([1, 2]);
      expect(screen.queryByText(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete)).toBeNull();
      await advance(1);
      expect(badgeRequests).toBe(2);
      expect.soft(noticeRequests, 'the visible notice refreshes at 15 seconds without a job-finished event').toBe(2);
      expect(screen.queryByText(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete), 'the second lookup shows danger').not.toBeNull();
    });

    it('pauses while hidden, refreshes immediately on return and restarts the interval', async () => {
      answerEveryRequestWith(NONE, interrupted(SESSION_ID, true), NONE);
      await renderNotice();
      await advance(POLL_INTERVAL_MS - 1);
      await setVisibility('hidden');
      await advance(POLL_INTERVAL_MS * 4);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await setVisibility('visible');
      expect(fetchMock, 'returning to the page triggers a lookup immediately').toHaveBeenCalledTimes(2);
      expect(screen.getByText(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete)).toBeTruthy();
      await advance(POLL_INTERVAL_MS - 1);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await advance(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('waits for visibility when mounted hidden, even after a matching job finishes', async () => {
      visibility = 'hidden';
      answerEveryRequestWith(NONE);
      await renderNotice();
      expect.soft(fetchMock, 'mounting hidden sends no request').not.toHaveBeenCalled();

      await announce(thisScope);
      await advance(POLL_INTERVAL_MS * 3);
      expect.soft(fetchMock, 'a matching finish and elapsed intervals send no request while hidden').not.toHaveBeenCalled();

      await setVisibility('visible');
      expect(fetchMock, 'becoming visible triggers one lookup').toHaveBeenCalledTimes(1);
    });

    it('stops asking when the component unmounts', async () => {
      answerEveryRequestWith(IN_PROGRESS);
      const view = await renderNotice();
      view.unmount();
      await advance(POLL_INTERVAL_MS * 3);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('stops asking for the previous census when the census changes', async () => {
      answerEveryRequestWith(IN_PROGRESS);
      const view = await renderNotice();
      view.rerender(<InterruptedUploadNotice {...defaultProps} censusID={OTHER_CENSUS_ID} />);
      await settle();
      fetchMock.mockClear();

      await advance(POLL_INTERVAL_MS);
      console.log('[requests after census change]', requestedUrls());
      expect(requestedUrls().every(url => url.includes(`censusID=${OTHER_CENSUS_ID}`))).toBe(true);
    });
  });

  describe('a background upload that finishes while the notice is mounted', () => {
    it('asks once more after a finished-job announcement for this census, and shows the notice the answer reports', async () => {
      answerEveryRequestWith(NONE, interrupted(SESSION_ID, true));
      await renderNotice();
      expect(screen.queryByRole('status')).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await announce(thisScope);

      expect(fetchMock, 'a job of this census finished, so the lookup is asked once more').toHaveBeenCalledTimes(2);
      expect(screen.getByRole('status').textContent, 'the second answer reports the upload that failed for good').toContain(
        INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete
      );
    });

    it.each([
      ['site', { ...thisScope, siteSchema: 'forestgeo_other' }],
      ['plot', { ...thisScope, plotID: PLOT_ID + 1 }],
      ['census', { ...thisScope, censusID: OTHER_CENSUS_ID }]
    ])('sends no request for a finished job of another %s', async (_label, otherScope) => {
      answerEveryRequestWith(NONE);
      await renderNotice();
      fetchMock.mockClear();

      await announce(otherScope);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('sends nothing while an upload dialog is open, and asks once when it closes', async () => {
      answerEveryRequestWith(NONE, interrupted(SESSION_ID, false));
      const view = await renderNotice();
      view.rerender(<InterruptedUploadNotice {...defaultProps} isUploadDialogOpen />);
      await settle();
      fetchMock.mockClear();

      await announce(thisScope);
      expect(fetchMock, 'the dialog is open').not.toHaveBeenCalled();

      view.rerender(<InterruptedUploadNotice {...defaultProps} isUploadDialogOpen={false} />);
      await settle();
      expect(fetchMock, 'one request when the dialog closes, not one per announcement').toHaveBeenCalledTimes(1);
      expect(screen.getByRole('status').textContent).toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusUntouched);
    });

    it('shows the notice when the badge sees the running upload fail for good', async () => {
      let jobStatus = 'running';
      const lookupAnswers = [NONE, interrupted(SESSION_ID, true)];
      fetchMock.mockImplementation(async (url: string) =>
        String(url).startsWith(INTERRUPTED_UPLOAD_ENDPOINT)
          ? jsonResponse(lookupAnswers.length > 1 ? lookupAnswers.shift() : lookupAnswers[0])
          : jsonResponse({ jobs: [jobWithStatus(jobStatus)] })
      );
      render(
        <>
          <UploadJobStatusBadge schema={SCHEMA} plotID={PLOT_ID} censusID={CENSUS_ID} />
          <InterruptedUploadNotice {...defaultProps} />
        </>
      );
      await settle();
      expect(screen.queryByText(/did not finish/), 'the lookup answered none while the job was still running').toBeNull();
      const lookupRequests = () => requestedUrls().filter(url => url.startsWith(INTERRUPTED_UPLOAD_ENDPOINT)).length;
      expect(lookupRequests()).toBe(1);

      jobStatus = 'failed';
      await advance(JOB_POLL_INTERVAL_MS);

      expect(lookupRequests(), 'the badge announced the failed job, so the notice asked again').toBe(2);
      expect(screen.getByText(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete)).toBeTruthy();
    });

    it('asks nothing after the notice is unmounted', async () => {
      answerEveryRequestWith(NONE);
      const view = await renderNotice();
      view.unmount();
      fetchMock.mockClear();

      await announce(thisScope);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('keeps a dismissed notice hidden when the same session is reported again, and shows a later one', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, false));
      await renderNotice();
      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));

      await announce(thisScope);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('status'), 'the same session was dismissed').toBeNull();

      answerEveryRequestWith(interrupted(NEXT_SESSION_ID, false));
      await announce(thisScope);
      expect(screen.getByRole('status').textContent, 'a new session id is shown').toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusUntouched);
    });
  });

  describe('upload dialogs', () => {
    it('does not ask while an upload dialog is open, and asks again when it closes', async () => {
      answerEveryRequestWith(NONE);
      const view = await renderNotice({ isUploadDialogOpen: true });
      await advance(POLL_INTERVAL_MS * 2);
      expect(fetchMock).not.toHaveBeenCalled();

      view.rerender(<InterruptedUploadNotice {...defaultProps} isUploadDialogOpen={false} />);
      await settle();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('stops polling while an upload dialog opens over a pending poll', async () => {
      answerEveryRequestWith(IN_PROGRESS);
      const view = await renderNotice();
      view.rerender(<InterruptedUploadNotice {...defaultProps} isUploadDialogOpen />);
      await settle();
      fetchMock.mockClear();

      await advance(POLL_INTERVAL_MS * 2);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('does not overlap a slow lookup and ignores its late answer after a dialog pause', async () => {
      let answerPending!: (response: Response) => void;
      answerEveryRequestWith(NONE);
      fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => (answerPending = resolve)));
      const view = await renderNotice();
      await advance(POLL_INTERVAL_MS);
      expect(fetchMock, 'the first request is still pending').toHaveBeenCalledTimes(1);

      view.rerender(<InterruptedUploadNotice {...defaultProps} isUploadDialogOpen />);
      await advance(POLL_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      view.rerender(<InterruptedUploadNotice {...defaultProps} />);
      await settle();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await act(async () => {
        answerPending(jsonResponse(interrupted(SESSION_ID, true)));
      });
      expect(screen.queryByRole('status'), 'the request from before the pause cannot overwrite the fresh answer').toBeNull();
    });
  });

  describe('failed requests', () => {
    it.each([
      { failure: '400', response: () => jsonResponse({}, HTTPResponses.BAD_REQUEST) },
      { failure: '401', response: () => jsonResponse({}, HTTPResponses.UNAUTHORIZED) },
      { failure: '403', response: () => jsonResponse({}, HTTPResponses.FORBIDDEN) },
      { failure: 'unknown status', response: () => jsonResponse({ status: 'surprise' }) },
      { failure: 'invalid fields', response: () => jsonResponse({ status: INTERRUPTED_UPLOAD_STATUS.interrupted, sessionID: SESSION_ID }) },
      { failure: 'invalid JSON', response: () => new Response('{') }
    ])('clears and stops after $failure until the scope changes', async ({ response }) => {
      answerEveryRequestWith(interrupted(SESSION_ID, true));
      const view = await renderNotice();
      expect(screen.getByText(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete)).toBeTruthy();
      fetchMock.mockImplementation(async () => response());
      await advance(POLL_INTERVAL_MS);
      expect(screen.queryByRole('status')).toBeNull();
      expect(vi.mocked(ailogger.error)).toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await advance(POLL_INTERVAL_MS * 2);
      expect(fetchMock, 'the interval stops').toHaveBeenCalledTimes(2);
      await setVisibility('hidden');
      await setVisibility('visible');
      expect.soft(fetchMock, 'returning to the page does not retry a terminal failure').toHaveBeenCalledTimes(2);
      await announce(thisScope);
      expect.soft(fetchMock, 'a matching finish does not retry a terminal failure').toHaveBeenCalledTimes(2);
      view.rerender(<InterruptedUploadNotice {...defaultProps} isUploadDialogOpen />);
      view.rerender(<InterruptedUploadNotice {...defaultProps} />);
      await settle();
      expect.soft(fetchMock, 'closing the dialog does not retry a terminal failure').toHaveBeenCalledTimes(2);

      fetchMock.mockClear();
      answerEveryRequestWith(interrupted(NEXT_SESSION_ID, true));
      view.rerender(<InterruptedUploadNotice {...defaultProps} censusID={OTHER_CENSUS_ID} />);
      await settle();
      expect(requestedUrls()).toEqual([`${INTERRUPTED_UPLOAD_ENDPOINT}?schema=${SCHEMA}&plotID=${PLOT_ID}&censusID=${OTHER_CENSUS_ID}`]);
      expect(screen.getByText(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete)).toBeTruthy();

      view.rerender(<InterruptedUploadNotice {...defaultProps} />);
      await settle();
      expect(requestedUrls().slice(1), 'returning to the refused scope triggers a fresh lookup').toEqual([
        `${INTERRUPTED_UPLOAD_ENDPOINT}?schema=${SCHEMA}&plotID=${PLOT_ID}&censusID=${CENSUS_ID}`
      ]);
    });

    it('asks again after a lost connection, because the drop that ended the upload may still be there', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, false));
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await renderNotice();
      expect(screen.queryByRole('status')).toBeNull();
      expect(vi.mocked(ailogger.error)).toHaveBeenCalled();

      await advance(POLL_INTERVAL_MS);
      expect(screen.getByRole('status').textContent).toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusUntouched);
    });

    it.each(['fetch', 'response body'])('keeps the notice and retries when the connection drops during %s', async failure => {
      answerEveryRequestWith(interrupted(SESSION_ID, true));
      await renderNotice();
      const networkError = new TypeError('Connection lost');
      if (failure === 'fetch') {
        fetchMock.mockRejectedValueOnce(networkError);
      } else {
        const body = new ReadableStream({ start: controller => controller.error(networkError) });
        fetchMock.mockResolvedValueOnce(new Response(body));
      }
      await advance(POLL_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect.soft(screen.queryByText(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete), 'the network error keeps the visible warning').toBeTruthy();
      await advance(POLL_INTERVAL_MS);
      expect(fetchMock, 'the network error does not stop polling').toHaveBeenCalledTimes(3);
    });

    it('keeps the notice and keeps asking when a later poll gets a 502', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, true));
      await renderNotice();
      fetchMock.mockImplementationOnce(async () => jsonResponse({ error: 'bad gateway' }, 502));
      await advance(POLL_INTERVAL_MS);
      expect(screen.getByRole('status').textContent).toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete);
      await advance(POLL_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it('keeps asking after a 500, and shows the notice when a later answer reports the interruption (#641)', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, true));
      fetchMock.mockImplementationOnce(async () => jsonResponse({ error: 'Unable to determine whether the last upload finished.' }, HTTP_SERVER_ERROR));
      await renderNotice();
      expect(screen.queryByRole('status')).toBeNull();

      await advance(POLL_INTERVAL_MS);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('status').textContent).toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete);
    });

    it('keeps a shown notice when a later poll answers 500, and asks again until the answer changes (#641)', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, true), interrupted(SESSION_ID, true), NONE);
      await renderNotice();
      fetchMock.mockImplementationOnce(async () => jsonResponse({ error: 'boom' }, HTTP_SERVER_ERROR));

      await advance(POLL_INTERVAL_MS);

      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('status').textContent).toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete);

      await advance(POLL_INTERVAL_MS);

      expect(fetchMock, 'the 500 did not end the polling').toHaveBeenCalledTimes(3);
      expect(screen.getByRole('status').textContent).toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete);

      await advance(POLL_INTERVAL_MS);

      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(screen.queryByRole('status'), 'a later answer of none removes the notice').toBeNull();
    });

    it('keeps asking after a 500 over a dismissed notice, keeps it hidden, and shows a later session (#641)', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, true));
      const view = await renderNotice();
      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
      expect(screen.queryByRole('status')).toBeNull();

      view.rerender(<InterruptedUploadNotice {...defaultProps} isUploadDialogOpen />);
      await settle();
      fetchMock.mockClear();
      fetchMock.mockImplementation(async () => jsonResponse({ error: 'boom' }, HTTP_SERVER_ERROR));
      view.rerender(<InterruptedUploadNotice {...defaultProps} isUploadDialogOpen={false} />);
      await settle();
      expect(fetchMock, 'closing the upload dialog asks again, and that ask answers 500').toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('status'), 'the dismissed notice stays hidden').toBeNull();

      await advance(POLL_INTERVAL_MS);

      expect(fetchMock, 'a 500 can pass, so the lookup is asked again').toHaveBeenCalledTimes(2);
      expect(screen.queryByRole('status'), 'the dismissed notice does not come back').toBeNull();

      answerEveryRequestWith(interrupted(NEXT_SESSION_ID, false));
      await advance(POLL_INTERVAL_MS);

      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(screen.getByRole('status').textContent, 'a later session with a new id is shown').toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusUntouched);
    });
  });
});
