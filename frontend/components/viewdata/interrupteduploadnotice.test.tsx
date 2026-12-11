import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import InterruptedUploadNotice, { INTERRUPTED_UPLOAD_NOTICE_TEXT, type InterruptedUploadNoticeProps } from './interrupteduploadnotice';
import { INTERRUPTED_UPLOAD_ENDPOINT, INTERRUPTED_UPLOAD_STATUS, type InterruptedUploadResult } from '@/lib/uploads/interrupted-upload-result';
import ailogger from '@/ailogger';

vi.mock('@/ailogger', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}));

const SCHEMA = 'forestgeo_testing';
const PLOT_ID = 4;
const CENSUS_ID = 7;
const OTHER_CENSUS_ID = 8;
const POLL_INTERVAL_MS = 15_000;
const SESSION_ID = 'upload_mj3k2_first';
const NEXT_SESSION_ID = 'upload_mj3k9_second';
const HTTP_OK = 200;
const HTTP_FORBIDDEN = 403;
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
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    window.localStorage.clear();
  });

  afterEach(() => {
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

    it('still hides the notice for the page when localStorage is unavailable', async () => {
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new DOMException('denied', 'SecurityError');
      });
      answerEveryRequestWith(interrupted(SESSION_ID, false));
      await renderNotice();
      expect(screen.queryByRole('status')).not.toBeNull();

      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('stops polling once the notice is dismissed', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, false));
      await renderNotice();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole('button', { name: /dismiss/i }));
      await advance(POLL_INTERVAL_MS * 3);
      expect(fetchMock).toHaveBeenCalledTimes(1);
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

    it('does not poll when the answer is none', async () => {
      answerEveryRequestWith(NONE);
      await renderNotice();
      await advance(POLL_INTERVAL_MS * 4);
      expect(fetchMock).toHaveBeenCalledTimes(1);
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
  });

  describe('failed requests', () => {
    it('logs a refusal that will not pass, shows nothing, and stops asking', async () => {
      fetchMock.mockImplementation(async () => jsonResponse({ error: 'forbidden' }, HTTP_FORBIDDEN));
      await renderNotice();
      expect(screen.queryByRole('status')).toBeNull();
      expect(vi.mocked(ailogger.error)).toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await advance(POLL_INTERVAL_MS * 2);

      expect(fetchMock, 'a 403 will not pass by asking again, so the polling stops').toHaveBeenCalledTimes(1);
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

    it('keeps the notice on screen when a later poll loses the connection', async () => {
      answerEveryRequestWith(interrupted(SESSION_ID, true));
      await renderNotice();
      fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
      await advance(POLL_INTERVAL_MS);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.getByRole('status').textContent).toContain(INTERRUPTED_UPLOAD_NOTICE_TEXT.censusMayBeIncomplete);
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

    it('logs an answer of an unknown shape and shows nothing', async () => {
      fetchMock.mockImplementation(async () => jsonResponse({ status: 'surprise' }));
      await renderNotice();
      expect(screen.queryByRole('status')).toBeNull();
      expect(vi.mocked(ailogger.error)).toHaveBeenCalled();
    });
  });
});
