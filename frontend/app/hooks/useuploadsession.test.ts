import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConcurrentUploadError, useUploadSession } from './useuploadsession';
import { HTTPResponses } from '@/config/macros';
import { CONCURRENT_UPLOAD_MESSAGE } from '@/lib/errorhelpers';

vi.mock('@/ailogger', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn()
  }
}));

describe('useUploadSession', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('clears the active session ref before unmount cleanup fires', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: vi.fn().mockResolvedValue({
        session: {
          sessionId: 'session-1',
          state: 'initialized',
          uploadedChunks: 0,
          processedBatches: 0,
          totalBatches: 0
        }
      })
    });
    fetchMock.mockResolvedValueOnce({ ok: true });

    const { result, unmount } = renderHook(() =>
      useUploadSession({
        schema: 'forestgeo_testing',
        plotId: 1,
        censusId: 2
      })
    );

    await act(async () => {
      await result.current.createSession('census2.csv', 1, 'attempt-hash', 'clean_reupload', 'measurements');
    });

    const createBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(createBody, 'the server marks measurement sessions by formType').toMatchObject({ mode: 'clean_reupload', formType: 'measurements' });

    const getCurrentSessionId = result.current.getCurrentSessionId;
    expect(getCurrentSessionId()).toBe('session-1');

    unmount();

    expect(getCurrentSessionId()).toBe(null);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      '/api/uploadsession?schema=forestgeo_testing&sessionId=session-1&cleanup=true',
      expect.objectContaining({
        method: 'DELETE',
        keepalive: true
      })
    );
  });

  it('clears the active session ref immediately when heartbeat returns 404', async () => {
    const onSessionExpired = vi.fn();

    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: vi.fn().mockResolvedValue({
        session: {
          sessionId: 'session-404',
          state: 'initialized',
          uploadedChunks: 0,
          processedBatches: 0,
          totalBatches: 0
        }
      })
    });
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 404
    });

    const { result } = renderHook(() =>
      useUploadSession({
        schema: 'forestgeo_testing',
        plotId: 1,
        censusId: 2,
        onSessionExpired
      })
    );

    await act(async () => {
      await result.current.createSession('census2.csv', 1, 'attempt-hash');
    });

    expect(result.current.getCurrentSessionId()).toBe('session-404');

    await act(async () => {
      const heartbeatSucceeded = await result.current.sendManualHeartbeat();
      expect(heartbeatSucceeded).toBe(false);
    });

    expect(result.current.getCurrentSessionId()).toBe(null);
    expect(result.current.session.sessionId).toBe(null);
    expect(result.current.session.isActive).toBe(false);
    expect(result.current.session.error).toBe('Session expired');
    expect(onSessionExpired).toHaveBeenCalledTimes(1);
  });

  it('rejects with a concurrent-upload message when the server refuses the session with 409 (#615)', async () => {
    const serverConflictMessage = 'Another upload is in progress for Plot 1, Census 2. Session: existing-session';
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: HTTPResponses.CONFLICT,
      json: vi.fn().mockResolvedValue({ error: serverConflictMessage })
    });

    const { result } = renderHook(() =>
      useUploadSession({
        schema: 'forestgeo_testing',
        plotId: 1,
        censusId: 2
      })
    );

    let rejection: unknown;
    await act(async () => {
      rejection = await result.current.createSession('census2.csv', 1, 'attempt-hash').catch((error: unknown) => error);
    });

    expect(rejection, `createSession resolved instead of rejecting: ${String(rejection)}`).toBeInstanceOf(ConcurrentUploadError);
    expect((rejection as Error).message).toBe(CONCURRENT_UPLOAD_MESSAGE);
    expect((rejection as ConcurrentUploadError).serverMessage).toBe(serverConflictMessage);
    expect(result.current.getCurrentSessionId()).toBe(null);
    expect(result.current.session.error).toBe(CONCURRENT_UPLOAD_MESSAGE);
  });

  it('still resolves null for a non-conflict failure so the wizard keeps its file-specific message', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: HTTPResponses.INTERNAL_SERVER_ERROR,
      json: vi.fn().mockResolvedValue({ error: 'Failed to create session' })
    });

    const { result } = renderHook(() =>
      useUploadSession({
        schema: 'forestgeo_testing',
        plotId: 1,
        censusId: 2
      })
    );

    let createdSessionId: string | null | undefined;
    await act(async () => {
      createdSessionId = await result.current.createSession('census2.csv', 1, 'attempt-hash');
    });

    expect(createdSessionId).toBe(null);
    expect(result.current.session.error).toBe('Failed to create session');
  });

  describe('updateState when the connection drops', () => {
    const SESSION_ID = 'session-with-lost-connection';
    const FAILED_TO_FETCH_MESSAGE = 'Failed to fetch';
    const SESSION_STATE_REQUESTS_AFTER_ATTEMPTS_RUN_OUT = 4;
    const LONG_AFTER_ANY_BACKOFF_MS = 30_000;
    const PART_OF_THE_BACKOFF_MS = 400;
    const LOST_CONNECTION_SENTENCE =
      'The connection to the server was lost while updating the upload session; check the connection and start the upload again.';

    const okResponse = () => ({ ok: true, status: HTTPResponses.OK, json: vi.fn().mockResolvedValue({}) });
    const sessionCreatedResponse = () => ({
      ok: true,
      json: vi.fn().mockResolvedValue({
        session: { sessionId: SESSION_ID, state: 'initialized', uploadedChunks: 0, processedBatches: 0, totalBatches: 0 }
      })
    });

    const stateUpdateRequests = () =>
      fetchMock.mock.calls.filter(([, init]) => init?.method === 'PATCH' && JSON.parse(String(init.body)).action === 'updateState');

    async function renderWithSession() {
      fetchMock.mockResolvedValueOnce(sessionCreatedResponse());
      const rendered = renderHook(() => useUploadSession({ schema: 'forestgeo_testing', plotId: 1, censusId: 2 }));
      await act(async () => {
        await rendered.result.current.createSession('census2.csv', 1, 'attempt-hash');
      });
      expect(rendered.result.current.getCurrentSessionId()).toBe(SESSION_ID);
      return rendered;
    }

    it.each([
      ['a request that never arrives', () => Promise.reject(new TypeError(FAILED_TO_FETCH_MESSAGE))],
      ['a 502 answer', () => Promise.resolve({ ok: false, status: 502, json: vi.fn().mockResolvedValue({ error: 'Bad gateway' }) })]
    ])('repeats the same update after %s, and the state is set', async (_label, firstAnswer) => {
      const { result } = await renderWithSession();
      fetchMock.mockImplementationOnce(firstAnswer).mockResolvedValue(okResponse());

      let finished = false;
      await act(async () => {
        const update = result.current.updateState('processing').then(() => (finished = true));
        await vi.advanceTimersByTimeAsync(LONG_AFTER_ANY_BACKOFF_MS);
        await update;
      });

      const requests = stateUpdateRequests();
      expect(finished).toBe(true);
      expect(requests, 'sent, lost once, sent again').toHaveLength(2);
      expect(requests[1][1].body).toBe(requests[0][1].body);
      expect(result.current.session.state).toBe('processing');
      expect(result.current.session.error).toBeNull();
    });

    it('repeats the update that completes the session, and ends the session once it is acknowledged', async () => {
      const { result } = await renderWithSession();
      fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError(FAILED_TO_FETCH_MESSAGE))).mockResolvedValue(okResponse());

      await act(async () => {
        const completion = result.current.completeSession();
        await vi.advanceTimersByTimeAsync(LONG_AFTER_ANY_BACKOFF_MS);
        await completion;
      });

      expect(stateUpdateRequests().map(([, init]) => JSON.parse(String(init.body)).state)).toEqual(['completed', 'completed']);
      expect(result.current.session.state).toBe('completed');
      expect(result.current.getCurrentSessionId()).toBeNull();
    });

    it('gives up after the same attempts as a 502 with the sentence about the lost connection', async () => {
      const { result } = await renderWithSession();
      fetchMock.mockImplementation(() => Promise.reject(new TypeError(FAILED_TO_FETCH_MESSAGE)));

      let rejection: unknown;
      await act(async () => {
        const update = result.current.updateState('processing').catch((error: unknown) => (rejection = error));
        await vi.advanceTimersByTimeAsync(LONG_AFTER_ANY_BACKOFF_MS);
        await update;
      });

      expect(stateUpdateRequests()).toHaveLength(SESSION_STATE_REQUESTS_AFTER_ATTEMPTS_RUN_OUT);
      expect((rejection as Error | undefined)?.message).toBe(LOST_CONNECTION_SENTENCE);
    });

    it('does not repeat a refusal (4xx)', async () => {
      const { result } = await renderWithSession();
      fetchMock.mockResolvedValue({ ok: false, status: HTTPResponses.CONFLICT, json: vi.fn().mockResolvedValue({ error: 'Session is not active' }) });

      let rejection: unknown;
      await act(async () => {
        const update = result.current.updateState('processing').catch((error: unknown) => (rejection = error));
        await vi.advanceTimersByTimeAsync(LONG_AFTER_ANY_BACKOFF_MS);
        await update;
      });

      expect(stateUpdateRequests()).toHaveLength(1);
      expect((rejection as Error).message).toBe('Session is not active');
    });

    it('does not repeat once the hook was unmounted while it waited', async () => {
      const { result, unmount } = await renderWithSession();
      fetchMock.mockImplementation(() => Promise.reject(new TypeError(FAILED_TO_FETCH_MESSAGE)));

      let update: Promise<unknown> = Promise.resolve();
      await act(async () => {
        update = result.current.updateState('processing').catch(() => undefined);
        await vi.advanceTimersByTimeAsync(PART_OF_THE_BACKOFF_MS);
      });
      unmount();
      await vi.advanceTimersByTimeAsync(LONG_AFTER_ANY_BACKOFF_MS);
      await update;

      expect(stateUpdateRequests()).toHaveLength(1);
    });
  });
});
