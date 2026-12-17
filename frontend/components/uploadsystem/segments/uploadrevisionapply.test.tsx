import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import UploadRevisionApply from './uploadrevisionapply';
import { ReviewStates } from '@/config/macros/uploadsystemmacros';
import { RevisionApplyMatchedRow } from '@/config/revisionuploadtypes';
import type { FileRow } from '@/config/macros/formdetails';
import { BulkEditPlan } from '@/config/editplan/types';

import { mutate } from 'swr';
import { useSelectOptions } from '@/lib/query/useSelectOptions';

vi.unmock('@/config/datamapper');

const startValidation = vi.fn();

vi.mock('@/app/contexts/compat-hooks', () => ({
  usePlotContext: () => ({ plotID: 1 }),
  useOrgCensusContext: () => ({ plotID: 1, dateRanges: [{ censusID: 2 }] })
}));

vi.mock('@/app/hooks/usebackgroundvalidation', () => ({
  useBackgroundValidation: () => ({ startValidation })
}));

describe('UploadRevisionApply', () => {
  const fetchMock = vi.fn();
  const setReviewState = vi.fn();
  const setIsDataUnsaved = vi.fn();
  const onPlanConflict = vi.fn();
  const setUploadOutcome = vi.fn();
  const setValidationRequested = vi.fn();

  const DEFAULT_UPLOAD_ATTEMPT_ID = '11111111-1111-4111-8111-111111111111';
  const DEFAULT_INVALID_ROWS_INTEGRITY_HASH = 'a'.repeat(64);

  function renderComponent(overrides?: Partial<ComponentProps<typeof UploadRevisionApply>>) {
    return render(
      <UploadRevisionApply
        matchedRows={[]}
        newRows={[]}
        invalidRows={[]}
        confirmNewRows={false}
        schema="forestgeo_testing"
        bulkPlanHash="plan-hash-test"
        uploadAttemptID={DEFAULT_UPLOAD_ATTEMPT_ID}
        invalidRowsIntegrityHash={DEFAULT_INVALID_ROWS_INTEGRITY_HASH}
        setReviewState={setReviewState}
        setIsDataUnsaved={setIsDataUnsaved}
        onPlanConflict={onPlanConflict}
        setUploadOutcome={setUploadOutcome}
        setValidationRequested={setValidationRequested}
        {...overrides}
      />
    );
  }

  beforeEach(() => {
    fetchMock.mockReset();
    setReviewState.mockReset();
    setIsDataUnsaved.mockReset();
    onPlanConflict.mockReset();
    setUploadOutcome.mockReset();
    setValidationRequested.mockReset();
    startValidation.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each<{
    name: string;
    insertedCount: number;
    updatedCount: number;
    csvRow: FileRow;
    fields?: string[];
    expected: string[];
    detached: boolean;
    status: number;
  }>([
    { name: 'inserted row', insertedCount: 1, updatedCount: 0, csvRow: {}, expected: ['new', 'new'], detached: true, status: 200 },
    { name: 'tree retag', insertedCount: 0, updatedCount: 1, csvRow: { tag: 'new' }, fields: ['tag'], expected: ['new', 'old'], detached: false, status: 200 },
    {
      name: 'stem retag',
      insertedCount: 0,
      updatedCount: 1,
      csvRow: { stemtag: 'new' },
      fields: ['stemtag'],
      expected: ['old', 'new'],
      detached: false,
      status: 200
    },
    {
      name: 'mixed retags across matched rows',
      insertedCount: 0,
      updatedCount: 2,
      csvRow: { tag: 'new', stemtag: 'new' },
      fields: ['tag', 'StemTag'],
      expected: ['new', 'new'],
      detached: false,
      status: 200
    },
    { name: 'unchanged tag', insertedCount: 0, updatedCount: 0, csvRow: { tag: 'old' }, expected: ['old', 'old'], detached: false, status: 200 },
    {
      name: 'code association and measurement fields',
      insertedCount: 0,
      updatedCount: 1,
      csvRow: { codes: 'CODE', dbh: '9', hom: '1', date: '2020-01-01', comments: 'edited' },
      fields: ['codes', 'dbh', 'hom', 'date', 'comments'],
      expected: ['old', 'old'],
      detached: false,
      status: 200
    },
    {
      name: 'plan conflict',
      insertedCount: 0,
      updatedCount: 0,
      csvRow: { tag: 'new' },
      fields: ['tag'],
      expected: ['old', 'old'],
      detached: true,
      status: 409
    }
  ])('2a choices: $name', async ({ insertedCount, updatedCount, csvRow, fields = [], expected, detached, status }) => {
    const schema = 'forestgeo_testing';
    const plotID = 1;
    let tags = ['old', 'old'];
    let reply!: (response: Response) => void;
    const apply = new Promise<Response>(resolve => {
      reply = resolve;
    });
    const read = vi.fn((url: URL) => {
      const censusID = Number(url.searchParams.get('censusID'));
      const [treeTag, stemTag] = censusID === 2 ? tags : ['other', 'other'];
      return Response.json([{ treeTag, stemTag, censusID, code: 'CODE', speciesCode: 'SP', quadratName: 'Q', plotID, isActive: true }]);
    });
    fetchMock.mockImplementation(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), 'http://localhost');
      return url.pathname === '/api/revisionupload/apply' ? apply : read(url);
    });
    const useChoices = (censusID: number) =>
      useSelectOptions(
        { schemaName: schema },
        { plotID },
        { plotID, plotCensusNumber: censusID, censusIDs: [censusID], dateRanges: [{ censusID }], description: '', isActive: true },
        'all'
      );
    const other = renderHook(() => useChoices(3));
    let target = renderHook(() => useChoices(2));
    const matchedRows = Array.from({ length: insertedCount ? 0 : Math.max(updatedCount, 1) }, (_, index) => ({
      coreMeasurementID: 101 + index,
      csvRow: { tag: 'old', stemtag: 'old', ...csvRow, ...(updatedCount > 1 && (index === 0 ? { stemtag: 'old' } : { tag: 'old' })) }
    }));
    const fixture = {
      matchedRows,
      matchedRowChanges: matchedRows.map((_, index) =>
        Object.fromEntries((updatedCount > 1 ? fields.slice(index, index + 1) : fields).map(field => [field, { from: 'old', to: 'new' }]))
      ),
      newRows: insertedCount ? [{ csvIndex: 0, csvRow: { tag: 'new', stemtag: 'new', spcode: 'SP', quadrat: 'Q' } }] : [],
      confirmNewRows: insertedCount > 0
    };
    const writer = renderComponent(fixture);
    try {
      await waitFor(() =>
        expect([target.result.current.trees.options, target.result.current.stems.options, other.result.current.trees.options]).toEqual([
          ['old'],
          ['old'],
          ['other']
        ])
      );
      expect(read).toHaveBeenCalledTimes(7);
      expect(fetchMock).toHaveBeenCalledWith('/api/revisionupload/apply', expect.objectContaining({ method: 'POST' }));
      const applyBody = JSON.parse(fetchMock.mock.calls.find(([input]) => input === '/api/revisionupload/apply')?.[1].body);
      expect(applyBody.matchedRows).toEqual(matchedRows);
      expect(applyBody).not.toHaveProperty('matchedRowChanges');
      if (detached) {
        target.unmount();
        writer.unmount();
      }
      if (status === 200) tags = expected;
      const body =
        status === 409
          ? {
              freshPlan: {
                dataType: 'measurementssummary',
                rowCount: 1,
                rowPlans: [],
                aggregateEffects: [],
                maxSeverity: 'warn',
                planHash: 'fresh-hash',
                generatedAt: '2026-04-21T00:00:00Z',
                duplicateDeletions: []
              } satisfies BulkEditPlan,
              freshInvalidRows: [],
              freshInvalidRowsIntegrityHash: DEFAULT_INVALID_ROWS_INTEGRITY_HASH
            }
          : { updatedCount, insertedCount, skippedCount: 0, deletedDuplicateCount: 0, failedRowCount: 0, applyErrors: [], validationPending: false };
      await act(async () => reply(Response.json(body, { status })));
      if (status === 409) expect(onPlanConflict).toHaveBeenCalledTimes(1);
      else expect(setUploadOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ insertedCount, updatedCount }));
      expect(read, 'revision response must not eagerly reload choices').toHaveBeenCalledTimes(7);
      if (detached) target = renderHook(() => useChoices(2));
      await act(async () => {
        target.result.current.trees.focus();
        target.result.current.stems.focus();
      });
      expect(other.result.current.trees.options).toEqual(['other']);
      expect(target.result.current.attributes.options).toEqual(['CODE']);
      expect([target.result.current.trees.options, target.result.current.stems.options], 'tag options after apply and demand').toEqual(
        expected.map(value => [value])
      );
      expect(read).toHaveBeenCalledTimes(7 + expected.filter(value => value === 'new').length);
      expect(fetchMock.mock.calls.filter(([input]) => input === '/api/revisionupload/apply')).toHaveLength(1);
    } finally {
      reply(Response.json({}, { status: 500 }));
      writer.unmount();
      target.unmount();
      other.unmount();
      await mutate(() => true, undefined, { revalidate: true });
    }
  });

  it('sends duplicate deletion hints with the apply request', async () => {
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>(() => {
          // Keep the request in flight so no success timeout is scheduled.
        })
    );

    const matchedRows: RevisionApplyMatchedRow[] = [
      {
        coreMeasurementID: 101,
        csvRow: { dbh: '12.3' },
        duplicateMeasurementIDsToDelete: [55, 56]
      }
    ];

    const { unmount } = renderComponent({ matchedRows });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const requestInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const requestBody = JSON.parse(String(requestInit.body));
    expect(requestBody.duplicateMeasurementIDsToDelete).toEqual([
      { coreMeasurementID: 55, survivorCoreMeasurementID: 101 },
      { coreMeasurementID: 56, survivorCoreMeasurementID: 101 }
    ]);
    expect(requestBody.bulkPlanHash).toBe('plan-hash-test');

    unmount();
  });

  // #505: the apply request must echo back the exact uploadAttemptID/
  // invalidRowsIntegrityHash the match endpoint minted — the apply route
  // 400s on a missing/malformed uploadAttemptID and 409s on a hash mismatch
  // (see apply/route.ts and apply/route.test.ts), so a client that silently
  // dropped either field would turn every apply into an error.
  it('echoes uploadAttemptID and invalidRowsIntegrityHash from props unchanged in the apply request', async () => {
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>(() => {
          // Keep the request in flight so no success timeout is scheduled.
        })
    );

    const { unmount } = renderComponent({
      uploadAttemptID: '22222222-2222-4222-9222-222222222222',
      invalidRowsIntegrityHash: 'b'.repeat(64)
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const requestInit = fetchMock.mock.calls[0]?.[1] as RequestInit;
    const requestBody = JSON.parse(String(requestInit.body));
    expect(requestBody.uploadAttemptID).toBe('22222222-2222-4222-9222-222222222222');
    expect(requestBody.invalidRowsIntegrityHash).toBe('b'.repeat(64));

    unmount();
  });

  it('does not resubmit apply while the same attempt is already in flight', async () => {
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>(() => {
          // Leave the request in flight to keep the component in applying state.
        })
    );

    const initialMatchedRows: RevisionApplyMatchedRow[] = [{ coreMeasurementID: 101, csvRow: { dbh: '12.3' } }];
    const { rerender, unmount } = renderComponent({ matchedRows: initialMatchedRows, newRows: [] });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    rerender(
      <UploadRevisionApply
        matchedRows={[{ coreMeasurementID: 101, csvRow: { dbh: '12.3' } }]}
        newRows={[]}
        invalidRows={[]}
        confirmNewRows={false}
        schema="forestgeo_testing"
        bulkPlanHash="plan-hash-test"
        uploadAttemptID={DEFAULT_UPLOAD_ATTEMPT_ID}
        invalidRowsIntegrityHash={DEFAULT_INVALID_ROWS_INTEGRITY_HASH}
        setReviewState={setReviewState}
        setIsDataUnsaved={setIsDataUnsaved}
        onPlanConflict={onPlanConflict}
        setUploadOutcome={setUploadOutcome}
        setValidationRequested={setValidationRequested}
      />
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    unmount();
  });

  it('shows recovery actions on apply error and allows retrying', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      json: async () => ({ error: 'Apply conflict' })
    });

    renderComponent();

    await screen.findByText('Failed to Apply Revisions');
    expect(screen.getByText('Apply conflict')).toBeInTheDocument();

    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: 'Back to Review' }));
    expect(setReviewState).toHaveBeenCalledWith(ReviewStates.REVISION_MATCH);

    await user.click(screen.getByRole('button', { name: 'Retry Apply' }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it('returns to review with the fresh plan AND the authoritative freshInvalidRows/freshInvalidRowsIntegrityHash on a 409 drift response', async () => {
    const freshPlan: BulkEditPlan = {
      dataType: 'measurementssummary',
      rowCount: 1,
      rowPlans: [],
      aggregateEffects: [],
      maxSeverity: 'warn',
      planHash: 'fresh-hash',
      generatedAt: '2026-04-21T00:00:00Z',
      duplicateDeletions: []
    };
    const freshInvalidRows = [{ csvRow: { tag: 'T1' }, csvIndex: 3, reason: 'Quadrat 999 was not found in this plot/census' }];
    const freshInvalidRowsIntegrityHash = 'c'.repeat(64);
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'plan hash mismatch', freshPlan, freshInvalidRows, freshInvalidRowsIntegrityHash })
    });

    renderComponent();

    await waitFor(() => {
      expect(onPlanConflict).toHaveBeenCalledWith(freshPlan, freshInvalidRows, freshInvalidRowsIntegrityHash);
      expect(setReviewState).toHaveBeenCalledWith(ReviewStates.REVISION_MATCH);
    });
    expect(screen.queryByText('Failed to Apply Revisions')).not.toBeInTheDocument();
  });

  // #505: a 409 body that is missing the authoritative freshInvalidRows/
  // freshInvalidRowsIntegrityHash pair must NOT be treated as a recoverable
  // plan conflict — silently falling back to freshPlan alone would leave the
  // UI holding a stale invalidRows set/hash that the next apply would 409 on
  // forever (see #505 review round 2, finding 2).
  it('falls back to the generic error path when a 409 response omits freshInvalidRows/freshInvalidRowsIntegrityHash', async () => {
    const freshPlan: BulkEditPlan = {
      dataType: 'measurementssummary',
      rowCount: 1,
      rowPlans: [],
      aggregateEffects: [],
      maxSeverity: 'warn',
      planHash: 'fresh-hash',
      generatedAt: '2026-04-21T00:00:00Z',
      duplicateDeletions: []
    };
    fetchMock.mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ error: 'plan hash mismatch', freshPlan })
    });

    renderComponent();

    await screen.findByText('Failed to Apply Revisions');
    expect(onPlanConflict).not.toHaveBeenCalled();
    expect(setReviewState).not.toHaveBeenCalledWith(ReviewStates.REVISION_MATCH);
  });

  it('asks for validation, setting the request before starting it, when the apply leaves validation pending (#611)', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        updatedCount: 1,
        skippedCount: 0,
        insertedCount: 0,
        deletedDuplicateCount: 0,
        failedRowCount: 0,
        applyErrors: [],
        validationPending: true
      })
    });

    renderComponent({ matchedRows: [{ coreMeasurementID: 101, csvRow: { dbh: '12.3' } }] });

    await waitFor(() => expect(startValidation).toHaveBeenCalledTimes(1));
    console.log(
      `[#611] setValidationRequested=${JSON.stringify(setValidationRequested.mock.calls)} startValidation=${JSON.stringify(startValidation.mock.calls)}`
    );
    expect(startValidation).toHaveBeenCalledWith({ schema: 'forestgeo_testing', plotID: 1, censusID: 2 });
    expect(setValidationRequested).toHaveBeenCalledTimes(1);
    expect(setValidationRequested).toHaveBeenCalledWith(true);
    expect(setValidationRequested.mock.invocationCallOrder[0]).toBeLessThan(startValidation.mock.invocationCallOrder[0]);
  });

  it('reports duplicate cleanup separately from field updates on success', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        updatedCount: 0,
        skippedCount: 1,
        insertedCount: 0,
        deletedDuplicateCount: 2,
        applyErrors: [],
        validationPending: true
      })
    });

    renderComponent({
      matchedRows: [
        {
          coreMeasurementID: 101,
          csvRow: {},
          duplicateMeasurementIDsToDelete: [55, 56]
        }
      ]
    });

    await screen.findByText('Revisions Applied');
    expect(screen.getByText('2 duplicate(s) deleted')).toBeInTheDocument();
    expect(screen.getByText('1 matched row(s) required no field updates')).toBeInTheDocument();
    expect(screen.getByText('Duplicate cleanup can still use a matched survivor row even when its field values were unchanged.')).toBeInTheDocument();
    expect(screen.queryByText('1 row(s) skipped (no changes)')).not.toBeInTheDocument();
  });

  // #505: rows the server rejected (exact duplicates, review-rejected rows) are now
  // persisted as StemGUID=NULL failed measurements rather than vanishing silently.
  // The success summary must surface that count so the uploader can find them.
  it('surfaces failedRowCount from the apply response as a rejected-row summary line', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        updatedCount: 1,
        skippedCount: 0,
        insertedCount: 0,
        deletedDuplicateCount: 0,
        failedRowCount: 3,
        applyErrors: [],
        validationPending: true
      })
    });

    renderComponent({
      matchedRows: [{ coreMeasurementID: 101, csvRow: { dbh: '12.3' } }],
      invalidRows: [
        { csvRow: { tag: 'T1', stemtag: 'S1' }, csvIndex: 5, reason: 'Duplicate of row 1 (same stem key)' },
        { csvRow: { tag: 'T2', stemtag: 'S1' }, csvIndex: 6, reason: 'Duplicate of row 1 (same stem key)' },
        { csvRow: {}, csvIndex: 7, reason: 'Missing required field: tag' }
      ]
    });

    await screen.findByText('Revisions Applied');
    expect(screen.getByTestId('revision-apply-failed-count')).toHaveTextContent('3 rejected row(s) recorded as failed measurements');
  });

  it('omits the rejected-row summary line when failedRowCount is zero', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({
        updatedCount: 1,
        skippedCount: 0,
        insertedCount: 0,
        deletedDuplicateCount: 0,
        failedRowCount: 0,
        applyErrors: [],
        validationPending: true
      })
    });

    renderComponent({ matchedRows: [{ coreMeasurementID: 101, csvRow: { dbh: '12.3' } }] });

    await screen.findByText('Revisions Applied');
    expect(screen.queryByTestId('revision-apply-failed-count')).not.toBeInTheDocument();
  });

  describe('reporting that the apply request is running', () => {
    const onApplyRunningChange = vi.fn();
    const lastReport = () => onApplyRunningChange.mock.calls[onApplyRunningChange.mock.calls.length - 1]?.[0];

    beforeEach(() => onApplyRunningChange.mockReset());

    it('reports running while the request is in flight, and stops reporting it when the request fails', async () => {
      let failRequest: () => void = () => undefined;
      fetchMock.mockImplementation(
        () =>
          new Promise<Response>(resolve => {
            failRequest = () => resolve(new Response(JSON.stringify({ error: 'Apply failed upstream' }), { status: 500 }));
          })
      );

      renderComponent({ onApplyRunningChange });

      await waitFor(() => expect(lastReport()).toBe(true));
      failRequest();
      await screen.findByText('Failed to Apply Revisions');
      expect(lastReport(), 'its own error screen is not an apply in progress').toBe(false);
    });

    it('reports running again when Retry Apply sends the request again', async () => {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Apply failed upstream' }), { status: 500 }));
      fetchMock.mockImplementationOnce(() => new Promise<Response>(() => undefined));
      renderComponent({ onApplyRunningChange });
      await screen.findByText('Failed to Apply Revisions');
      expect(lastReport()).toBe(false);

      await userEvent.click(screen.getByRole('button', { name: 'Retry Apply' }));

      await waitFor(() => expect(lastReport()).toBe(true));
    });

    it('reports not running when the screen is left while the request is in flight', async () => {
      fetchMock.mockImplementation(() => new Promise<Response>(() => undefined));
      const { unmount } = renderComponent({ onApplyRunningChange });
      await waitFor(() => expect(lastReport()).toBe(true));

      unmount();

      expect(lastReport()).toBe(false);
    });
  });
});

describe('upload outcome (#525 item 4)', () => {
  const fetchMock = vi.fn();
  const setReviewState = vi.fn();
  const setIsDataUnsaved = vi.fn();
  const onPlanConflict = vi.fn();
  const setUploadOutcome = vi.fn();
  const setValidationRequested = vi.fn();
  const UPLOAD_ATTEMPT_ID = '11111111-1111-4111-8111-111111111111';
  const INVALID_ROWS_INTEGRITY_HASH = 'a'.repeat(64);
  const HTTP_CONFLICT = 409;

  const APPLY_RESPONSE_WITH_EVERY_CATEGORY = {
    updatedCount: 2,
    skippedCount: 1,
    insertedCount: 3,
    deletedDuplicateCount: 1,
    failedRowCount: 4,
    applyErrors: [{ coreMeasurementID: 909, error: 'Row locked by another edit' }],
    validationPending: false
  };
  const DUPLICATE_ONLY_MATCHED_ROW: RevisionApplyMatchedRow = { coreMeasurementID: 101, csvRow: {}, duplicateMeasurementIDsToDelete: [55] };

  function renderComponent(overrides?: Partial<ComponentProps<typeof UploadRevisionApply>>) {
    return render(
      <UploadRevisionApply
        matchedRows={[]}
        newRows={[]}
        invalidRows={[]}
        confirmNewRows={false}
        schema="forestgeo_testing"
        bulkPlanHash="plan-hash-test"
        uploadAttemptID={UPLOAD_ATTEMPT_ID}
        invalidRowsIntegrityHash={INVALID_ROWS_INTEGRITY_HASH}
        setReviewState={setReviewState}
        setIsDataUnsaved={setIsDataUnsaved}
        onPlanConflict={onPlanConflict}
        setUploadOutcome={setUploadOutcome}
        setValidationRequested={setValidationRequested}
        {...overrides}
      />
    );
  }

  beforeEach(() => {
    for (const mock of [fetchMock, setReviewState, setIsDataUnsaved, onPlanConflict, setUploadOutcome, setValidationRequested, startValidation])
      mock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('clears the outcome when the attempt starts, then records all six counts once on success', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => APPLY_RESPONSE_WITH_EVERY_CATEGORY });
    renderComponent({ matchedRows: [DUPLICATE_ONLY_MATCHED_ROW] });

    await screen.findByText('Revisions Applied');
    console.log(`[#525 item 4] revisions setUploadOutcome calls: ${JSON.stringify(setUploadOutcome.mock.calls)}`);
    expect(setUploadOutcome.mock.calls).toEqual([
      [undefined],
      [
        {
          kind: 'revisions',
          updatedCount: 2,
          deletedDuplicateCount: 1,
          insertedCount: 3,
          failedRowCount: 4,
          skippedCount: 1,
          applyErrorCount: 1,
          hasDuplicateCleanupOnlyRows: true
        }
      ]
    ]);
    expect(screen.getByText('2 measurement(s) updated')).toBeInTheDocument();
    expect(screen.getByText('1 duplicate(s) deleted')).toBeInTheDocument();
    expect(screen.getByText('3 new measurement(s) inserted')).toBeInTheDocument();
    expect(screen.getByTestId('revision-apply-failed-count')).toHaveTextContent('4 rejected row(s) recorded as failed measurements');
    expect(screen.getByText('1 matched row(s) required no field updates')).toBeInTheDocument();
    expect(screen.getByText('1 row(s) had errors and were skipped')).toBeInTheDocument();
  });

  it('asks for no validation when the apply leaves none pending (#611)', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => APPLY_RESPONSE_WITH_EVERY_CATEGORY });
    renderComponent({ matchedRows: [DUPLICATE_ONLY_MATCHED_ROW] });

    await screen.findByText('Revisions Applied');

    console.log(
      `[#611] setValidationRequested=${JSON.stringify(setValidationRequested.mock.calls)} startValidation=${JSON.stringify(startValidation.mock.calls)}`
    );
    expect(setValidationRequested).not.toHaveBeenCalled();
    expect(startValidation).not.toHaveBeenCalled();
  });

  it('records 0 rejected rows when an older server omits failedRowCount', async () => {
    const responseWithoutFailedRowCount: Partial<typeof APPLY_RESPONSE_WITH_EVERY_CATEGORY> = { ...APPLY_RESPONSE_WITH_EVERY_CATEGORY };
    delete responseWithoutFailedRowCount.failedRowCount;
    fetchMock.mockResolvedValue({ ok: true, json: async () => responseWithoutFailedRowCount });
    renderComponent();

    await screen.findByText('Revisions Applied');
    expect(setUploadOutcome).toHaveBeenLastCalledWith(expect.objectContaining({ kind: 'revisions', failedRowCount: 0 }));
  });

  it('never records an outcome when the apply fails, and clears again on Retry Apply', async () => {
    fetchMock.mockResolvedValue({ ok: false, json: async () => ({ error: 'Apply conflict' }) });
    renderComponent();
    await screen.findByText('Failed to Apply Revisions');
    expect(setUploadOutcome.mock.calls).toEqual([[undefined]]);

    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry Apply' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await screen.findByText('Failed to Apply Revisions');
    console.log(`[#525 item 4] calls after a failed retry: ${JSON.stringify(setUploadOutcome.mock.calls)}`);
    expect(setUploadOutcome.mock.calls).toEqual([[undefined], [undefined]]);
  });

  it('never records an outcome on a 409 plan conflict', async () => {
    const freshPlan: BulkEditPlan = {
      dataType: 'measurementssummary',
      rowCount: 1,
      rowPlans: [],
      aggregateEffects: [],
      maxSeverity: 'warn',
      planHash: 'fresh-hash',
      generatedAt: '2026-04-21T00:00:00Z',
      duplicateDeletions: []
    };
    fetchMock.mockResolvedValue({
      ok: false,
      status: HTTP_CONFLICT,
      json: async () => ({ error: 'plan hash mismatch', freshPlan, freshInvalidRows: [], freshInvalidRowsIntegrityHash: 'c'.repeat(64) })
    });
    renderComponent();

    await waitFor(() => expect(onPlanConflict).toHaveBeenCalledTimes(1));
    expect(setUploadOutcome.mock.calls).toEqual([[undefined]]);
  });
});
