import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { JOB_POLL_INTERVAL_MS, selectVisibleJobs, summarizeJobs, type UploadJobSummary } from './uploadjobstatusbadge';
import UploadJobStatusBadge from './uploadjobstatusbadge';
import { registerSubmittedUploadJob, resetUploadJobCompletionTrackerForTests } from '@/components/uploadsystemhelpers/uploadjobcompletiontracker';
import { mutate } from 'swr';
import { useSelectOptions } from '@/lib/query/useSelectOptions';
import ailogger from '@/ailogger';
import { UPLOAD_JOB_BUSY_CODE, UPLOAD_JOB_BUSY_MESSAGE, UPLOAD_JOB_CANCEL_REFUSED_CODE, UPLOAD_JOB_CANCEL_REFUSED_MESSAGE } from '@/lib/background-jobs/types';

const { mockInvalidateAfter, mockTriggerRefresh } = vi.hoisted(() => ({ mockInvalidateAfter: vi.fn(), mockTriggerRefresh: vi.fn() }));
vi.mock('@/lib/query/invalidateAfter', () => ({ invalidateAfter: mockInvalidateAfter }));
vi.mock('@/app/contexts/datavalidityprovider', () => ({ useDataValidityContext: () => ({ triggerRefresh: mockTriggerRefresh }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

vi.unmock('@/config/datamapper');

const NOW = Date.parse('2026-07-28T12:00:00.000Z');

function job(status: string, updatedAt: string, jobID = 1): UploadJobSummary {
  return {
    jobID,
    status,
    phase: status,
    percentComplete: 0,
    totalFiles: 1,
    processedRows: 0,
    failedRows: 0,
    lastError: null,
    updatedAt
  };
}

describe('selectVisibleJobs', () => {
  it('keeps active jobs regardless of age and recent terminal outcomes', () => {
    const visible = selectVisibleJobs(
      [
        job('running', '2020-01-01T00:00:00.000Z'),
        job('failed', '2026-07-28T11:00:00.000Z'),
        job('completed', '2026-07-28T10:00:00.000Z'),
        job('cancelled', '2026-07-26T10:00:00.000Z'),
        job('unknown', '2026-07-28T11:00:00.000Z')
      ],
      NOW
    );

    expect(visible.map(entry => entry.status)).toEqual(['running', 'failed', 'completed']);
  });
});

describe('summarizeJobs', () => {
  // The API orders by UpdatedAt DESC and terminal jobs stay visible for a day,
  // so a job that finished five minutes ago sorts ahead of one still sitting in
  // 'queued' with its creation timestamp. Reading jobs[0] made the badge
  // announce a completed job while live work was invisible behind it.
  it('leads with live work even when a finished job sorted ahead of it', () => {
    const jobs = [job('completed', '2026-07-28T11:55:00.000Z', 41), job('queued', '2026-07-28T11:30:00.000Z', 42)];

    expect(summarizeJobs(jobs).primaryJob.jobID).toBe(42);
  });

  it('speaks for the most recently updated job when several are in flight', () => {
    const jobs = [job('running', '2026-07-28T11:59:00.000Z', 43), job('queued', '2026-07-28T11:30:00.000Z', 44)];

    expect(summarizeJobs(jobs).primaryJob.jobID).toBe(43);
  });

  it('does not report failure while another job is still in flight', () => {
    const jobs = [job('failed', '2026-07-28T11:55:00.000Z', 41), job('running', '2026-07-28T11:30:00.000Z', 42)];

    const summary = summarizeJobs(jobs);
    expect(summary.hasFailure).toBe(false);
    expect(summary.primaryJob.jobID).toBe(42);
  });

  it('reports failure once nothing is in flight', () => {
    const jobs = [job('completed', '2026-07-28T11:55:00.000Z', 41), job('failed', '2026-07-28T11:30:00.000Z', 42)];

    const summary = summarizeJobs(jobs);
    expect(summary.hasFailure).toBe(true);
    expect(summary.primaryJob.jobID).toBe(41);
  });
});

describe('UploadJobStatusBadge rendered status', () => {
  it('shows a safe failure summary on the visible card and actionable details by keyboard', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              jobs: [
                {
                  ...job('failed', new Date().toISOString(), 26),
                  percentComplete: 45,
                  totalFiles: 1,
                  processedRows: 412421,
                  failedRows: 6,
                  retryCount: 3,
                  maxRetries: 3,
                  sourceFormat: 'csv',
                  failureContext: {
                    code: 'SETUP_CALLBACK_TIMEOUT',
                    summary: 'The file uploaded, but preparing its measurements took too long.',
                    step: 'splitting'
                  },
                  lastError: 'setup failed'
                }
              ]
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
      )
    );
    render(createElement(UploadJobStatusBadge, { schema: 'forest', plotID: 1, censusID: 1 }));
    expect(await screen.findByText('The file uploaded, but preparing its measurements took too long.')).toBeTruthy();
    expect(screen.getByText(/Rows staged 412421/)).toBeTruthy();
    expect(screen.getByRole('status')).toBeTruthy();
    const card = screen.getByRole('button', { name: 'Open upload job progress details' });
    fireEvent.keyDown(card, { key: 'Enter' });
    await waitFor(() => expect(screen.getByText('Last step: Splitting')).toBeTruthy());
    expect(screen.getByText(/retry 3\/3/)).toBeTruthy();
  });
});

describe('UploadJobStatusBadge refreshes data when an upload job finishes (#525 item 6)', () => {
  const SCHEMA = 'forest';
  const PLOT_A = 1;
  const PLOT_B = 2;
  const CENSUS_ID = 7;
  const REGISTERED_COMPLETED_JOB_ID = 11;
  const RUNNING_THEN_COMPLETED_JOB_ID = 12;
  const FINISHED_WHILE_UNMOUNTED_JOB_ID = 13;
  const FINISHED_IN_OTHER_SCOPE_JOB_ID = 14;
  const RUNNING_THEN_TERMINAL_CASES = [
    ['failed', 15],
    ['cancelled', 18]
  ] as const;
  const PRE_EXISTING_TERMINAL_JOB_ID = 16;
  const REJECTED_INVALIDATION_JOB_ID = 17;
  const fetchMock = vi.fn();
  let jobsByPlot: Map<number, UploadJobSummary[]>;

  beforeEach(() => {
    // One module graph for the whole file; the tracker is emptied instead of re-imported.
    resetUploadJobCompletionTrackerForTests();
    jobsByPlot = new Map();
    fetchMock.mockReset();
    mockInvalidateAfter.mockReset();
    mockTriggerRefresh.mockReset();
    mockInvalidateAfter.mockResolvedValue(undefined);
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const plotID = Number(new URL(String(input), 'http://localhost').searchParams.get('plotID'));
      return { ok: true, json: async () => ({ jobs: jobsByPlot.get(plotID) ?? [] }) };
    });
    vi.stubGlobal('fetch', fetchMock);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function nowIso(): string {
    return new Date().toISOString();
  }

  function badgeFor(plotID: number) {
    return createElement(UploadJobStatusBadge, { schema: SCHEMA, plotID, censusID: CENSUS_ID });
  }

  function scopeFor(plotID: number) {
    return { siteSchema: SCHEMA, plotID, censusID: CENSUS_ID };
  }

  async function settlePoll() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  async function advanceToNextPoll() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOB_POLL_INTERVAL_MS);
    });
  }

  function logRefreshState(label: string) {
    console.log(
      `[#525 item 6] ${label}: polls=${fetchMock.mock.calls.length} invalidateAfter=${JSON.stringify(mockInvalidateAfter.mock.calls)} triggerRefresh=${mockTriggerRefresh.mock.calls.length}`
    );
  }

  // Judged before any refresh assertion, so "0 invalidateAfter calls" always means "after N real polls".
  function expectPolls(expectedPollCount: number, label: string) {
    logRefreshState(label);
    expect(fetchMock, `${label}: the badge must have polled ${expectedPollCount} time(s)`).toHaveBeenCalledTimes(expectedPollCount);
  }

  it('refreshes once for a registered job first seen completed, and not again on the next poll', async () => {
    registerSubmittedUploadJob(REGISTERED_COMPLETED_JOB_ID);
    jobsByPlot.set(PLOT_A, [job('completed', nowIso(), REGISTERED_COMPLETED_JOB_ID)]);
    render(badgeFor(PLOT_A));
    await settlePoll();
    expectPolls(1, 'first poll');
    expect(mockInvalidateAfter.mock.calls).toEqual([['upload-job', scopeFor(PLOT_A)]]);
    expect(mockTriggerRefresh).toHaveBeenCalledTimes(1);

    await advanceToNextPoll();
    expectPolls(2, 'second poll');
    expect(mockInvalidateAfter).toHaveBeenCalledTimes(1);
    expect(mockTriggerRefresh).toHaveBeenCalledTimes(1);
  });

  it('refreshes once when a job goes from running to completed across polls', async () => {
    jobsByPlot.set(PLOT_A, [job('running', nowIso(), RUNNING_THEN_COMPLETED_JOB_ID)]);
    render(badgeFor(PLOT_A));
    await settlePoll();
    expectPolls(1, 'running poll');
    expect(mockInvalidateAfter).not.toHaveBeenCalled();

    jobsByPlot.set(PLOT_A, [job('completed', nowIso(), RUNNING_THEN_COMPLETED_JOB_ID)]);
    await advanceToNextPoll();
    expectPolls(2, 'running -> completed');
    expect(mockInvalidateAfter.mock.calls).toEqual([['upload-job', scopeFor(PLOT_A)]]);
    expect(mockTriggerRefresh).toHaveBeenCalledTimes(1);
  });

  it('refreshes once on the first poll after a remount when the job finished while unmounted', async () => {
    jobsByPlot.set(PLOT_A, [job('running', nowIso(), FINISHED_WHILE_UNMOUNTED_JOB_ID)]);
    const firstMount = render(badgeFor(PLOT_A));
    await settlePoll();
    expectPolls(1, 'before unmount');
    firstMount.unmount();

    jobsByPlot.set(PLOT_A, [job('completed', nowIso(), FINISHED_WHILE_UNMOUNTED_JOB_ID)]);
    render(badgeFor(PLOT_A));
    await settlePoll();
    expectPolls(2, 'after remount');
    expect(mockInvalidateAfter.mock.calls).toEqual([['upload-job', scopeFor(PLOT_A)]]);
  });

  it('refreshes once, with scope A, for a job seen in A that finishes while B is selected', async () => {
    jobsByPlot.set(PLOT_A, [job('running', nowIso(), FINISHED_IN_OTHER_SCOPE_JOB_ID)]);
    const view = render(badgeFor(PLOT_A));
    await settlePoll();
    view.rerender(badgeFor(PLOT_B));
    await settlePoll();
    expectPolls(2, 'in scope B');
    expect(mockInvalidateAfter).not.toHaveBeenCalled();

    jobsByPlot.set(PLOT_A, [job('completed', nowIso(), FINISHED_IN_OTHER_SCOPE_JOB_ID)]);
    view.rerender(badgeFor(PLOT_A));
    await settlePoll();
    expectPolls(3, 'back in scope A');
    expect(mockInvalidateAfter.mock.calls).toEqual([['upload-job', scopeFor(PLOT_A)]]);
  });

  it.each(RUNNING_THEN_TERMINAL_CASES)('refreshes once when a running job ends %s (job %i)', async (terminalStatus, jobID) => {
    jobsByPlot.set(PLOT_A, [job('running', nowIso(), jobID)]);
    render(badgeFor(PLOT_A));
    await settlePoll();
    jobsByPlot.set(PLOT_A, [job(terminalStatus, nowIso(), jobID)]);
    await advanceToNextPoll();
    await advanceToNextPoll();
    expectPolls(3, `running -> ${terminalStatus}`);
    expect(mockInvalidateAfter).toHaveBeenCalledTimes(1);
    expect(mockInvalidateAfter.mock.calls[0]).toEqual(['upload-job', scopeFor(PLOT_A)]);
    expect(mockTriggerRefresh).toHaveBeenCalledTimes(1);
  });

  it('never refreshes for a terminal job that was neither registered nor seen active', async () => {
    jobsByPlot.set(PLOT_A, [job('completed', nowIso(), PRE_EXISTING_TERMINAL_JOB_ID)]);
    render(badgeFor(PLOT_A));
    await settlePoll();
    await advanceToNextPoll();
    expectPolls(2, 'pre-existing terminal job');
    expect(mockInvalidateAfter).not.toHaveBeenCalled();
    expect(mockTriggerRefresh).not.toHaveBeenCalled();
  });

  it.each([
    ['completed', false],
    ['failed', false],
    ['cancelled', true],
    ['history', true]
  ])('2a choices: %s job, detached=%s', async (status, detached) => {
    const readChoices = vi.fn((url: URL) => {
      const value = url.searchParams.get('plotID') === String(PLOT_A) ? tags : 'other';
      return Response.json([
        {
          treeTag: value,
          stemTag: value,
          censusID: CENSUS_ID,
          code: 'CODE',
          speciesCode: 'SP',
          quadratName: 'Q',
          plotID: Number(url.searchParams.get('plotID')),
          isActive: true
        }
      ]);
    });
    let tags = 'old';
    const jobFetch = fetchMock.getMockImplementation();
    fetchMock.mockImplementation((input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      return url.pathname.startsWith('/api/fetchall/') ? Promise.resolve(readChoices(url)) : jobFetch?.(input);
    });
    const useChoices = (plotID: number) =>
      useSelectOptions(
        { schemaName: SCHEMA },
        { plotID },
        { plotID, plotCensusNumber: 1, dateRanges: [{ censusID: CENSUS_ID }], censusIDs: [CENSUS_ID], description: '', isActive: true },
        'all'
      );
    const history = status === 'history';
    jobsByPlot.set(PLOT_A, [job(history ? 'completed' : 'running', nowIso())]);
    const badge = render(badgeFor(PLOT_A));
    const other = renderHook(() => useChoices(PLOT_B));
    let target = renderHook(() => useChoices(PLOT_A));
    try {
      await settlePoll();
      expect([target.result.current.trees.options, target.result.current.stems.options, other.result.current.trees.options]).toEqual([
        ['old'],
        ['old'],
        ['other']
      ]);
      expect(readChoices).toHaveBeenCalledTimes(8);
      expect(mockInvalidateAfter).toHaveBeenCalledTimes(0);

      if (detached) target.unmount();
      tags = 'new';
      jobsByPlot.set(PLOT_A, [job(history ? 'completed' : status, nowIso())]);
      await advanceToNextPoll();
      expect(mockInvalidateAfter.mock.calls).toEqual(history ? [] : [['upload-job', scopeFor(PLOT_A)]]);
      expect(readChoices, 'a terminal poll must not eagerly load tags').toHaveBeenCalledTimes(8);

      if (detached) target = renderHook(() => useChoices(PLOT_A));
      await act(async () => {
        target.result.current.trees.focus();
        target.result.current.stems.focus();
      });
      await advanceToNextPoll();
      expect(mockInvalidateAfter).toHaveBeenCalledTimes(history ? 0 : 1);
      expect(other.result.current.trees.options).toEqual(['other']);
      expect(target.result.current.attributes.options).toEqual(['CODE']);
      expect([target.result.current.trees.options, target.result.current.stems.options], 'choices after a terminal poll and demand').toEqual(
        history ? [['old'], ['old']] : [['new'], ['new']]
      );
      expect(readChoices).toHaveBeenCalledTimes(history ? 8 : 10);
    } finally {
      badge.unmount();
      target.unmount();
      other.unmount();
      await mutate(() => true, undefined, { revalidate: true });
    }
  });

  it('logs a rejected invalidation and keeps polling', async () => {
    const invalidationFailure = new Error('mutate rejected');
    mockInvalidateAfter.mockRejectedValueOnce(invalidationFailure);
    registerSubmittedUploadJob(REJECTED_INVALIDATION_JOB_ID);
    jobsByPlot.set(PLOT_A, [job('completed', nowIso(), REJECTED_INVALIDATION_JOB_ID)]);
    render(badgeFor(PLOT_A));
    await settlePoll();
    expectPolls(1, 'poll that triggers the rejected invalidation');

    await advanceToNextPoll();
    expectPolls(2, 'after a rejected invalidation');
    expect(mockTriggerRefresh).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ailogger.error)).toHaveBeenCalledWith(expect.stringContaining(String(REJECTED_INVALIDATION_JOB_ID)), invalidationFailure);
  });
});

describe('UploadJobStatusBadge cancel (#641)', () => {
  const SCHEMA = 'forest';
  const PLOT_ID = 1;
  const CENSUS_ID = 7;
  const JOB_ID = 51;
  const OPEN_DETAILS = 'Open upload job progress details';
  const STOP_DIALOG_TITLE = 'Stop this upload?';
  const KEEP_UPLOADING_LABEL = 'Keep uploading';
  const STOP_UPLOAD_LABEL = 'Stop upload';
  const CLEAN_REUPLOAD = 'clean_reupload';
  const REVISIONS = 'revisions';
  // The wording is pinned here, not imported, so a missing or reworded dialog text fails as wrong text rather than a missing export.
  const REPLACED_DATA_NOT_RESTORED_TEXT = 'The upload has not finished. Stopping it will not bring back any data that has already been replaced.';
  const CHANGES_MAY_BE_PARTLY_SAVED_TEXT = 'The upload has not finished. Changes already saved will be kept, and the rest may not be saved.';

  interface FakeAnswer {
    status: number;
    body: unknown;
  }
  interface FetchCall {
    method: string;
    url: string;
    body: string | null;
  }

  let jobsNow: UploadJobSummary[];
  let cancelAnswer: FakeAnswer;
  let calls: FetchCall[];
  let holdCancelAnswer: Promise<void> | null;
  let holdPollAnswer: Promise<void> | null;

  const posts = () => calls.filter(call => call.method === 'POST');
  const gets = () => calls.filter(call => call.method === 'GET');

  function runningJob(overrides: Partial<UploadJobSummary> = {}): UploadJobSummary {
    return { ...job('running', new Date().toISOString(), JOB_ID), uploadMode: CLEAN_REUPLOAD, censusReplacementStarted: false, ...overrides };
  }

  beforeEach(() => {
    resetUploadJobCompletionTrackerForTests();
    calls = [];
    holdCancelAnswer = null;
    holdPollAnswer = null;
    cancelAnswer = { status: 200, body: { success: true, pending: true } };
    jobsNow = [runningJob()];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const method = init?.method ?? 'GET';
        calls.push({ method, url: String(input), body: typeof init?.body === 'string' ? init.body : null });
        if (method === 'POST') {
          await holdCancelAnswer;
          const answer = cancelAnswer;
          return { ok: answer.status >= 200 && answer.status < 300, status: answer.status, json: async () => answer.body };
        }
        await holdPollAnswer;
        return { ok: true, status: 200, json: async () => ({ jobs: jobsNow }) };
      })
    );
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function settle() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }

  async function advanceToNextPoll() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(JOB_POLL_INTERVAL_MS);
    });
  }

  function holdTheCancelAnswer(): () => void {
    let release!: () => void;
    holdCancelAnswer = new Promise<void>(resolve => {
      release = resolve;
    });
    return release;
  }

  function holdThePollAnswer(): () => void {
    let release!: () => void;
    holdPollAnswer = new Promise<void>(resolve => {
      release = resolve;
    });
    return release;
  }

  const badgeForCensus = (censusID: number, schema: string = SCHEMA) => createElement(UploadJobStatusBadge, { schema, plotID: PLOT_ID, censusID });

  async function openJobDetails() {
    const view = render(badgeForCensus(CENSUS_ID));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: OPEN_DETAILS }));
    await settle();
    return view;
  }

  async function press(name: string) {
    fireEvent.click(screen.getByRole('button', { name }));
    await settle();
  }

  const stopDialog = () => screen.queryByRole('alertdialog', { name: STOP_DIALOG_TITLE });
  const openedStopDialog = () => {
    const dialog = stopDialog();
    expect(dialog, 'Cancel asks before anything is sent').not.toBeNull();
    return dialog!;
  };

  it('shows Cancel disabled, with the reason, once the replacement started, and sends nothing when it is clicked', async () => {
    jobsNow = [runningJob({ censusReplacementStarted: true })];
    await openJobDetails();

    const cancel = screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(true);
    const reasonID = cancel.getAttribute('aria-describedby');
    expect(reasonID, 'the reason is linked to the button').toBeTruthy();
    expect(document.getElementById(reasonID!)?.textContent).toBe(UPLOAD_JOB_CANCEL_REFUSED_MESSAGE);

    fireEvent.click(cancel);
    await settle();

    expect(stopDialog()).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it('keeps Cancel enabled and gives no reason while the replacement has not started', async () => {
    await openJobDetails();

    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(UPLOAD_JOB_CANCEL_REFUSED_MESSAGE)).toBeNull();
  });

  it('asks first, sends nothing for Keep uploading, and sends one cancel for Stop upload', async () => {
    await openJobDetails();

    await press('Cancel');
    expect(within(openedStopDialog()).getByText(REPLACED_DATA_NOT_RESTORED_TEXT)).toBeTruthy();
    expect(posts(), 'nothing is sent while the dialog is open').toHaveLength(0);

    await press(KEEP_UPLOADING_LABEL);
    expect(stopDialog()).toBeNull();
    expect(posts()).toHaveLength(0);

    await press('Cancel');
    await press(STOP_UPLOAD_LABEL);

    expect(posts()).toHaveLength(1);
    expect(posts()[0].url).toContain(`/api/uploadjobs/${JOB_ID}?schema=${SCHEMA}`);
    expect(JSON.parse(posts()[0].body!)).toEqual({ action: 'cancel' });
    expect(screen.getAllByText(/Cancelling…/).length, 'the pending cancel is shown').toBeGreaterThan(0);
  });

  it.each([
    ['a Clean Re-Upload', CLEAN_REUPLOAD, REPLACED_DATA_NOT_RESTORED_TEXT],
    ['a job with no recorded mode, which the worker treats as a Clean Re-Upload', null, REPLACED_DATA_NOT_RESTORED_TEXT],
    ['a Revisions Upload', REVISIONS, CHANGES_MAY_BE_PARTLY_SAVED_TEXT]
  ])('says what stopping leaves behind for %s', async (_label, uploadMode, text) => {
    jobsNow = [runningJob({ uploadMode })];
    await openJobDetails();

    await press('Cancel');

    const dialog = openedStopDialog();
    expect(within(dialog).getByText(text)).toBeTruthy();
    expect(dialog.textContent, 'promises nothing about data still in place').not.toMatch(/stay as it is|will stay|has not been changed/i);
  });

  it('closes the dialog, sending nothing, when a poll shows the replacement started', async () => {
    await openJobDetails();
    await press('Cancel');
    expect(stopDialog()).not.toBeNull();

    jobsNow = [runningJob({ censusReplacementStarted: true })];
    await advanceToNextPoll();

    expect(stopDialog()).toBeNull();
    expect(posts()).toHaveLength(0);
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('refetches, and shows the reason, when the server refuses because the replacement started', async () => {
    cancelAnswer = { status: 409, body: { error: UPLOAD_JOB_CANCEL_REFUSED_MESSAGE, code: UPLOAD_JOB_CANCEL_REFUSED_CODE } };
    await openJobDetails();
    const getsBefore = gets().length;
    jobsNow = [runningJob({ censusReplacementStarted: true })];

    await press('Cancel');
    await press(STOP_UPLOAD_LABEL);

    expect(posts()).toHaveLength(1);
    expect(gets().length, 'the list is refetched at once').toBe(getsBefore + 1);
    expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(UPLOAD_JOB_CANCEL_REFUSED_MESSAGE), 'the reason is on screen').toBeTruthy();
    expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE)).toBeNull();
  });

  describe('when the site, plot or census changes (#641)', () => {
    const OTHER_CENSUS_ID = 8;
    const OTHER_SCHEMA = 'other_site';

    beforeEach(() => {
      mockInvalidateAfter.mockReset();
      mockInvalidateAfter.mockResolvedValue(undefined);
    });

    it('drops the open confirmation, the old job and the way to send its cancel while the new list is loading', async () => {
      const view = await openJobDetails();
      await press('Cancel');
      expect(stopDialog()).not.toBeNull();

      holdThePollAnswer();
      view.rerender(badgeForCensus(OTHER_CENSUS_ID));
      await settle();

      expect(stopDialog(), 'the confirmation belonged to the census that is no longer selected').toBeNull();
      expect(screen.queryByRole('button', { name: STOP_UPLOAD_LABEL })).toBeNull();
      expect(screen.queryByRole('button', { name: OPEN_DETAILS }), 'the old census job is not shown under the new census').toBeNull();
      expect(screen.queryByText(`Job ${JOB_ID}`)).toBeNull();
      expect(posts(), 'nothing was sent').toHaveLength(0);
    });

    it.each([
      ['census', () => badgeForCensus(OTHER_CENSUS_ID)],
      ['site', () => badgeForCensus(CENSUS_ID, OTHER_SCHEMA)],
      ['plot', () => createElement(UploadJobStatusBadge, { schema: SCHEMA, plotID: PLOT_ID + 1, censusID: CENSUS_ID })]
    ])('closes the job details when the %s changes, so they do not open again for the new scope', async (_label, nextScope) => {
      const view = await openJobDetails();
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeNull();

      view.rerender(nextScope());
      await settle();

      expect(screen.queryByRole('button', { name: 'Cancel' }), 'the details panel was open for the old scope').toBeNull();
      expect(screen.getByRole('button', { name: OPEN_DETAILS }), 'the new scope shows its own job').toBeTruthy();
    });

    it('ignores a busy answer to a cancel sent under the old census', async () => {
      cancelAnswer = { status: 423, body: { error: UPLOAD_JOB_BUSY_MESSAGE, code: UPLOAD_JOB_BUSY_CODE } };
      const view = await openJobDetails();
      const release = holdTheCancelAnswer();
      await press('Cancel');
      await press(STOP_UPLOAD_LABEL);
      expect(posts()).toHaveLength(1);

      view.rerender(badgeForCensus(OTHER_CENSUS_ID));
      await settle();
      const getsBefore = gets().length;
      fireEvent.click(screen.getByRole('button', { name: OPEN_DETAILS, hidden: true }));
      await settle();
      release();
      await settle();

      expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE), 'the answer was for the earlier census').toBeNull();
      expect(gets().length, 'the late answer asks for no refetch of the new scope').toBe(getsBefore);
      expect(posts(), 'nothing was resent').toHaveLength(1);
    });

    it('still refreshes the grids once for a job that finished after a scope change', async () => {
      const view = await openJobDetails();
      view.rerender(badgeForCensus(OTHER_CENSUS_ID));
      await settle();
      jobsNow = [{ ...runningJob(), status: 'completed', phase: 'completed' }];
      await advanceToNextPoll();

      expect(mockInvalidateAfter).toHaveBeenCalledTimes(1);
      expect(mockInvalidateAfter.mock.calls[0]).toEqual(['upload-job', { siteSchema: SCHEMA, plotID: PLOT_ID, censusID: OTHER_CENSUS_ID }]);
    });
  });

  describe('when the server answers busy', () => {
    beforeEach(() => {
      cancelAnswer = { status: 423, body: { error: UPLOAD_JOB_BUSY_MESSAGE, code: UPLOAD_JOB_BUSY_CODE } };
    });

    it('says the request was not applied, keeps Cancel enabled, refetches with a GET, and never resends the POST', async () => {
      await openJobDetails();
      const getsBefore = gets().length;

      await press('Cancel');
      await press(STOP_UPLOAD_LABEL);

      expect(screen.getByText(UPLOAD_JOB_BUSY_MESSAGE)).toBeTruthy();
      expect(screen.getByText(UPLOAD_JOB_BUSY_MESSAGE).getAttribute('role')).toBe('status');
      expect((screen.getByRole('button', { name: 'Cancel' }) as HTMLButtonElement).disabled).toBe(false);
      expect(gets().length).toBe(getsBefore + 1);
      await advanceToNextPoll();
      await advanceToNextPoll();
      expect(posts(), 'only the one POST the user asked for').toHaveLength(1);
    });

    it('keeps the message through a poll that changes only progress, and clears it when the job gets the flag', async () => {
      await openJobDetails();
      await press('Cancel');
      await press(STOP_UPLOAD_LABEL);
      expect(screen.getByText(UPLOAD_JOB_BUSY_MESSAGE)).toBeTruthy();

      jobsNow = [runningJob({ percentComplete: 55, processedRows: 900 })];
      await advanceToNextPoll();
      expect(screen.getByText(UPLOAD_JOB_BUSY_MESSAGE), 'a progress-only poll keeps it').toBeTruthy();

      jobsNow = [runningJob({ percentComplete: 56, censusReplacementStarted: true })];
      await advanceToNextPoll();
      expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE)).toBeNull();
      expect(screen.getByText(UPLOAD_JOB_CANCEL_REFUSED_MESSAGE)).toBeTruthy();
    });

    it('clears the message when the user next clicks Cancel, before anything is sent, and when they then keep uploading', async () => {
      await openJobDetails();
      await press('Cancel');
      await press(STOP_UPLOAD_LABEL);
      expect(screen.getByText(UPLOAD_JOB_BUSY_MESSAGE)).toBeTruthy();

      await press('Cancel');
      expect(posts(), 'the click itself sent nothing').toHaveLength(1);
      expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE), 'the next click clears the old answer').toBeNull();

      await press(KEEP_UPLOADING_LABEL);
      expect(stopDialog()).toBeNull();
      expect(posts(), 'Keep uploading sends nothing').toHaveLength(1);
      expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE), 'the old answer does not come back').toBeNull();
    });

    it('clears the message when the next cancel is applied', async () => {
      await openJobDetails();
      await press('Cancel');
      await press(STOP_UPLOAD_LABEL);
      expect(screen.getByText(UPLOAD_JOB_BUSY_MESSAGE)).toBeTruthy();

      cancelAnswer = { status: 200, body: { success: true, pending: true } };
      await press('Cancel');
      await press(STOP_UPLOAD_LABEL);

      expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE)).toBeNull();
      expect(posts()).toHaveLength(2);
    });

    it('does not bring the message back when the job leaves its status and returns to it (running, waiting_retry, running)', async () => {
      await openJobDetails();
      await press('Cancel');
      await press(STOP_UPLOAD_LABEL);
      expect(screen.getByText(UPLOAD_JOB_BUSY_MESSAGE)).toBeTruthy();

      jobsNow = [{ ...runningJob(), status: 'waiting_retry', phase: 'waiting_retry' }];
      await advanceToNextPoll();
      expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE), 'the answer was for the running job').toBeNull();

      jobsNow = [runningJob()];
      await advanceToNextPoll();
      expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE), 'a stale answer must not return with the old status').toBeNull();
      expect(posts(), 'nothing was resent').toHaveLength(1);
    });

    it('drops a busy answer that arrives after a poll saw the job leave its status, even if the job is back in it by then', async () => {
      await openJobDetails();
      const release = holdTheCancelAnswer();
      await press('Cancel');
      await press(STOP_UPLOAD_LABEL);
      expect(posts()).toHaveLength(1);

      jobsNow = [{ ...runningJob(), status: 'waiting_retry', phase: 'waiting_retry' }];
      await advanceToNextPoll();
      jobsNow = [runningJob()];
      release();
      await settle();

      expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE), 'the answer was for the earlier running attempt').toBeNull();
      await advanceToNextPoll();
      expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE), 'a late answer must not return with the old status').toBeNull();
      expect(posts(), 'nothing was resent').toHaveLength(1);
    });

    it('drops a busy answer that arrives after the job went running, waiting_retry, running, even when both polls came first', async () => {
      await openJobDetails();
      const release = holdTheCancelAnswer();
      await press('Cancel');
      await press(STOP_UPLOAD_LABEL);
      expect(posts()).toHaveLength(1);

      jobsNow = [{ ...runningJob(), status: 'waiting_retry', phase: 'waiting_retry' }];
      await advanceToNextPoll();
      jobsNow = [runningJob()];
      await advanceToNextPoll();
      release();
      await settle();

      expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE), 'the answer was for the earlier running attempt').toBeNull();
      expect(posts(), 'nothing was resent').toHaveLength(1);
    });

    it('drops a busy answer that arrives after a poll no longer showed the job, even if the next poll shows it again', async () => {
      await openJobDetails();
      const release = holdTheCancelAnswer();
      await press('Cancel');
      await press(STOP_UPLOAD_LABEL);
      expect(posts()).toHaveLength(1);

      jobsNow = [];
      await advanceToNextPoll();
      jobsNow = [runningJob()];
      await advanceToNextPoll();
      release();
      await settle();

      expect(screen.queryByText(UPLOAD_JOB_BUSY_MESSAGE), 'the answer was for the job before it left the list').toBeNull();
      expect(posts(), 'nothing was resent').toHaveLength(1);
    });

    it('shows a busy answer that arrives after a poll that changed only progress', async () => {
      await openJobDetails();
      const release = holdTheCancelAnswer();
      await press('Cancel');
      await press(STOP_UPLOAD_LABEL);

      jobsNow = [runningJob({ percentComplete: 55, processedRows: 900 })];
      await advanceToNextPoll();
      release();
      await settle();

      expect(screen.getByText(UPLOAD_JOB_BUSY_MESSAGE), 'a progress-only poll does not make the answer stale').toBeTruthy();
    });
  });
});
