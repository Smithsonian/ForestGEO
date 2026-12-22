import React from 'react';
import { act, cleanup, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useEditPreviewFlow } from '@/app/hooks/useEditPreviewFlow';
import PreviewDialog from '@/components/editplan/previewdialog';
import type { InteractionRecord } from '@/lib/telemetry/interaction';
import { useSpeciesTiming } from './useSpeciesTiming';

const ROW_ID = 12;
const INACTIVITY = 180_000;
const CHANGE = { SpeciesCode: 'B' };
const PLAN = {
  dataType: 'measurementssummary',
  targetID: ROW_ID,
  fieldChanges: [{ field: 'SpeciesCode', from: 'A', to: 'B' }],
  effects: [],
  maxSeverity: 'warn',
  planHash: 'a'.repeat(64),
  speciesCorrection: { measurements: [{}, {}] }
};
const APPLIED = { updatedIDs: { coremeasurements: 12 }, applyErrors: [], editOperationID: 1, validationPending: false };
const PREVIEW = '/api/edits/preview';
const APPLY = '/api/edits/apply';

const records: InteractionRecord[] = [];
const fetchMock = vi.fn();

function response(endpoint: string, status: number, text: string, url = window.location.origin + endpoint, redirected = false) {
  const response = new Response(text, { status });
  Object.defineProperties(response, { url: { value: url }, redirected: { value: redirected } });
  return response;
}

function deferred() {
  let resolve!: (value: Response) => void;
  const promise = new Promise<Response>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

function harness() {
  const hook = renderHook(
    ({ scope }) => {
      const timing = useSpeciesTiming({
        scope,
        speciesChoice: { status: undefined, stale: false },
        strategy: 'paginated',
        total: 1,
        filtered: false,
        allowed: true
      });
      const flow = useEditPreviewFlow({ schema: 'testing', plotID: 1, censusID: Number(scope), dataType: 'measurementssummary' });
      return { timing, flow };
    },
    { initialProps: { scope: '1' } }
  );
  const input = document.createElement('input');
  document.body.append(input);
  function start() {
    const { timing, flow } = hook.result.current;
    timing.input(ROW_ID, 'A', 'B', true, input);
    timing.save(ROW_ID, false, true);
    const save = timing.bindSave(ROW_ID, true)!;
    save.waitForConfirmation();
    let work: Promise<unknown> | undefined;
    return {
      save,
      confirm() {
        save.confirm();
        save.decision({ kind: 'save', diff: CHANGE, roundedNoOpFields: [] });
        work = flow.beginEdit(ROW_ID, CHANGE, { timing: save.edit }).then(
          value => {
            save.reserveReads();
            return value;
          },
          () => save.fail()
        );
      },
      get work() {
        return work;
      }
    };
  }
  return { ...hook, start, input };
}

beforeEach(() => {
  records.length = 0;
  fetchMock.mockReset();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  vi.stubEnv('NEXT_PUBLIC_FORESTGEO_LOCAL_TIMING', '1');
  vi.stubGlobal('__forestGeoLocalTiming', { full: true, emit: (record: InteractionRecord) => records.push(record) });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  document.querySelectorAll('body > input').forEach(node => node.remove());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('suspends inactivity during both human pauses and a renewed review, without frames or duplicate records', async () => {
  fetchMock
    .mockResolvedValueOnce(response(PREVIEW, 200, JSON.stringify(PLAN)))
    .mockResolvedValueOnce(response(APPLY, 409, JSON.stringify({ freshPlan: { ...PLAN, planHash: 'b'.repeat(64) } })))
    .mockResolvedValueOnce(response(APPLY, 200, JSON.stringify(APPLIED)));
  const sut = harness();
  const edit = sut.start();
  await act(() => vi.advanceTimersByTimeAsync(INACTIVITY + 1));
  expect(records).toHaveLength(0);
  expect(fetchMock).not.toHaveBeenCalled();
  await act(async () => edit.confirm());
  expect(sut.result.current.flow.dialogState.open).toBe(true);
  sut.result.current.flow.dialogState.timing?.handle()?.pauseInactivity();
  await act(() => vi.advanceTimersByTimeAsync(INACTIVITY + 1));
  expect(records).toHaveLength(0);
  await act(() => sut.result.current.flow.confirmDialog());
  expect(sut.result.current.flow.dialogState.wasRefreshed).toBe(true);
  sut.result.current.flow.dialogState.timing?.handle()?.pauseInactivity();
  await act(() => vi.advanceTimersByTimeAsync(INACTIVITY + 1));
  expect(records).toHaveLength(0);
  await act(() => sut.result.current.flow.confirmDialog());
  await edit.work;
  edit.save.validation('completed');
  edit.save.grid('completed');
  edit.save.grid('failed');
  edit.save.fail();
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    outcome: 'success',
    write: 'confirmed',
    requests: [
      { operation: 'preview', status: 200 },
      { operation: 'apply', status: 409 },
      { operation: 'apply', status: 200 }
    ]
  });
  expect(records[0].elapsedMs).toBeGreaterThan(INACTIVITY * 3);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['automatic success', 'explicit conflict', 'automatic conflict'])('pairs Apply marks with the same request after %s', async path => {
  const automatic = path !== 'explicit conflict';
  const conflict = path !== 'automatic success';
  const first = deferred();
  const second = deferred();
  fetchMock
    .mockResolvedValueOnce(response(PREVIEW, 200, JSON.stringify({ ...PLAN, maxSeverity: automatic ? 'info' : 'warn' })))
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const sut = harness();
  const origin = performance.now();
  const edit = sut.start();
  await vi.advanceTimersByTimeAsync(30);
  await act(async () => edit.confirm());
  const firstGestureAt = performance.now();
  if (!automatic) {
    act(() => {
      void sut.result.current.flow.confirmDialog();
    });
  }
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([PREVIEW, APPLY]);
  await vi.advanceTimersByTimeAsync(40);
  const firstResponseAt = performance.now();
  await act(async () => {
    first.resolve(
      conflict ? response(APPLY, 409, JSON.stringify({ freshPlan: { ...PLAN, planHash: 'b'.repeat(64) } })) : response(APPLY, 200, JSON.stringify(APPLIED))
    );
  });
  let secondGestureAt = 0;
  let secondResponseAt = 0;
  if (conflict) {
    expect(sut.result.current.flow.dialogState.wasRefreshed).toBe(true);
    expect(records).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(50);
    secondGestureAt = performance.now();
    act(() => {
      void sut.result.current.flow.confirmDialog();
    });
    await vi.advanceTimersByTimeAsync(60);
    secondResponseAt = performance.now();
    await act(async () => second.resolve(response(APPLY, 200, JSON.stringify(APPLIED))));
  }
  await edit.work;
  edit.save.validation('completed');
  edit.save.grid('completed');
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    outcome: 'success',
    write: 'confirmed',
    requests: [{ operation: 'preview', status: 200 }, ...(conflict ? [{ operation: 'apply', status: 409 }] : []), { operation: 'apply', status: 200 }]
  });
  expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(conflict ? [PREVIEW, APPLY, APPLY] : [PREVIEW, APPLY]);
  if (!conflict) expect(records[0].marks).not.toHaveProperty('apply');
  else expect(records[0].marks.apply).toBe((automatic ? secondGestureAt : firstGestureAt) - origin);
  expect(records[0].marks.applyResponse, 'the response mark must belong to the Apply gesture when one exists').toBe(
    (automatic && conflict ? secondResponseAt : firstResponseAt) - origin
  );
});

it('continues a real review after a frame cancellation fault without stale visibility marks', async () => {
  fetchMock.mockResolvedValueOnce(response(PREVIEW, 200, JSON.stringify(PLAN))).mockResolvedValueOnce(response(APPLY, 200, JSON.stringify(APPLIED)));
  const sut = harness();
  const edit = sut.start();
  await vi.advanceTimersByTimeAsync(32);
  await act(async () => edit.confirm());
  const { plan, timing } = sut.result.current.flow.dialogState;
  expect(timing?.handle()).toBeDefined();
  const props = { plan: plan!, busy: false, onCancel: sut.result.current.flow.cancelDialog, onConfirm: sut.result.current.flow.confirmDialog };
  const dialog = render(<PreviewDialog {...props} />);
  const apply = screen.getByTestId('edit-preview-apply');
  expect(apply).toBeEnabled();
  const visibleRects = Object.assign([new DOMRect(0, 0, 10, 10)], { item: () => null });
  const dialogRects = vi.spyOn(screen.getByRole('dialog'), 'getClientRects').mockReturnValue(visibleRects);
  const applyRects = vi.spyOn(apply, 'getClientRects').mockReturnValue(visibleRects);
  dialog.rerender(<PreviewDialog {...props} timing={timing} />);
  const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame').mockImplementationOnce(() => {
    throw new Error('injected review frame cancellation fault');
  });
  try {
    expect(() => dialog.rerender(<PreviewDialog {...props} />)).not.toThrow();
    expect(cancelFrame).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(32);
    expect(screen.getByTestId('edit-preview-apply')).toBeEnabled();
    await act(() => sut.result.current.flow.confirmDialog());
    await edit.work;
    edit.save.validation('completed');
    edit.save.grid('completed');
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ outcome: 'success', write: 'confirmed' });
    expect(records[0].marks).not.toHaveProperty('reviewVisible');
    expect(records[0].marks).not.toHaveProperty('applyUsable');
  } finally {
    cancelFrame.mockRestore();
    applyRects.mockRestore();
    dialogRects.mockRestore();
  }
});

it('expires an in-flight Apply once and releases timers, ignoring its late success and read completion', async () => {
  const apply = deferred();
  fetchMock.mockResolvedValueOnce(response(PREVIEW, 200, JSON.stringify(PLAN))).mockReturnValueOnce(apply.promise);
  const sut = harness();
  const edit = sut.start();
  await act(async () => edit.confirm());
  let applying: Promise<void> | undefined;
  act(() => {
    applying = sut.result.current.flow.confirmDialog();
  });
  await act(() => vi.advanceTimersByTimeAsync(INACTIVITY + 1));
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    outcome: 'timeout',
    write: 'unknown',
    requests: [{ operation: 'preview', status: 200 }, { operation: 'apply' }]
  });
  expect(records[0].requests[1]).not.toHaveProperty('status');
  await act(async () => {
    apply.resolve(response(APPLY, 200, JSON.stringify(APPLIED)));
    await applying;
  });
  await edit.work;
  edit.save.validation('completed');
  edit.save.grid('completed');
  expect(records).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('times out after acknowledged Apply with confirmed write while a read is held', async () => {
  fetchMock.mockResolvedValueOnce(response(PREVIEW, 200, JSON.stringify(PLAN))).mockResolvedValueOnce(response(APPLY, 200, JSON.stringify(APPLIED)));
  const sut = harness();
  const edit = sut.start();
  await act(async () => edit.confirm());
  await act(() => sut.result.current.flow.confirmDialog());
  await edit.work;
  edit.save.validation('completed');
  await act(() => vi.advanceTimersByTimeAsync(INACTIVITY + 1));
  edit.save.grid('failed');
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ outcome: 'timeout', write: 'confirmed' });
  expect(vi.getTimerCount()).toBe(0);
});

it('recovers a late explicit Apply after the preview attempt expires', async () => {
  const preview = deferred();
  fetchMock.mockReturnValueOnce(preview.promise).mockResolvedValueOnce(response(APPLY, 200, JSON.stringify(APPLIED)));
  const sut = harness();
  const edit = sut.start();
  await act(async () => edit.confirm());
  await act(() => vi.advanceTimersByTimeAsync(INACTIVITY + 1));
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ outcome: 'timeout', write: 'none' });
  await act(async () => preview.resolve(response(PREVIEW, 200, JSON.stringify(PLAN))));
  expect(sut.result.current.flow.dialogState.open).toBe(true);
  await act(() => sut.result.current.flow.confirmDialog());
  await edit.work;
  edit.save.validation('completed');
  edit.save.grid('completed');
  expect(records).toHaveLength(2);
  expect(records[1]).toMatchObject({ outcome: 'success', write: 'confirmed', requests: [{ operation: 'apply', status: 200 }] });
  expect(records[1].id).not.toBe(records[0].id);
  expect(vi.getTimerCount()).toBe(0);
});

it('unmounts during an indeterminate write and never updates the terminal record with its late response', async () => {
  const apply = deferred();
  fetchMock.mockResolvedValueOnce(response(PREVIEW, 200, JSON.stringify(PLAN))).mockReturnValueOnce(apply.promise);
  const sut = harness();
  const edit = sut.start();
  await act(async () => edit.confirm());
  let applying: Promise<void> | undefined;
  act(() => {
    applying = sut.result.current.flow.confirmDialog();
  });
  sut.unmount();
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ outcome: 'cancelled', write: 'unknown' });
  await act(async () => {
    apply.resolve(response(APPLY, 200, JSON.stringify(APPLIED)));
    await applying;
  });
  await edit.work;
  expect(records[0].requests[1]).not.toHaveProperty('status');
  expect(records).toHaveLength(1);
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  { status: 400, write: 'none' },
  { status: 401, write: 'none' },
  { status: 403, write: 'none' },
  { status: 404, write: 'none' },
  { status: 409, write: 'none' },
  { status: 422, write: 'none' },
  { status: 423, write: 'none' },
  { status: 500, write: 'unknown' },
  { status: 200, write: 'confirmed' },
  { status: 200, write: 'unknown', redirected: true },
  { status: 200, write: 'unknown', differentEndpoint: true },
  { status: 201, write: 'unknown' },
  { status: undefined, write: 'unknown' }
])('classifies the exact Apply response with status $status and write $write', async ({ status, write, redirected, differentEndpoint }) => {
  fetchMock.mockResolvedValueOnce(response(PREVIEW, 200, JSON.stringify({ ...PLAN, maxSeverity: 'info' })));
  if (status === undefined) fetchMock.mockRejectedValueOnce(new TypeError('transport failure'));
  else {
    fetchMock.mockResolvedValueOnce(response(APPLY, status, 'invalid JSON', differentEndpoint ? window.location.origin + PREVIEW : undefined, redirected));
  }
  const edit = harness().start();
  await act(async () => {
    edit.confirm();
    await edit.work;
  });
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ outcome: 'failed', write, requests: [{ operation: 'preview', status: 200 }, { operation: 'apply' }] });
  expect(records[0].requests[1].status).toBe(status);
  expect(vi.getTimerCount()).toBe(0);
});

it('supersedes the preceding typing attempt, releases its frame, and does not reopen it on repeat callbacks', () => {
  const { result, input } = harness();
  result.current.timing.input(ROW_ID, 'A', 'B', false, input);
  result.current.timing.input(ROW_ID, 'A', 'B', true, input);
  result.current.timing.input(ROW_ID + 1, 'C', 'D', false, input);
  result.current.timing.abandon(ROW_ID);
  result.current.timing.abandon(ROW_ID + 1);
  result.current.timing.abandon(ROW_ID + 1);
  expect(records.map(record => record.outcome)).toEqual(['superseded', 'cancelled']);
  expect(vi.getTimerCount()).toBe(0);
});

it('starts keyboard retry at Save from the canonical species diff and leaves a retry changing only another field unobserved', async () => {
  const { result, input } = harness();
  const { timing } = result.current;
  timing.input(ROW_ID, 'A', 'B', true, input);
  timing.save(ROW_ID, true, true);
  expect(records.map(record => record.outcome)).toEqual(['blocked']);
  timing.save(ROW_ID, false, false);
  const other = timing.bindSave(ROW_ID, false)!;
  other.confirm();
  other.decision({ kind: 'save', diff: { MeasuredDBH: 10 }, roundedNoOpFields: [] });
  expect(other.handle).toBeUndefined();
  other.fail();
  await act(() => vi.advanceTimersByTimeAsync(10));
  timing.save(ROW_ID, false, true);
  await act(() => vi.advanceTimersByTimeAsync(20));
  const recovered = timing.bindSave(ROW_ID, true)!;
  recovered.confirm();
  recovered.decision({ kind: 'save', diff: CHANGE, roundedNoOpFields: [] });
  recovered.fail();
  expect(records.map(record => record.outcome)).toEqual(['blocked', 'failed']);
  expect(records[1].marks).toMatchObject({ save: 0, confirm: 20 });
});

it('detects a changed species intent missing from the actual save decision', () => {
  const { result, input } = harness();
  const { timing } = result.current;
  timing.input(ROW_ID, 'A', 'B', false, input);
  timing.save(ROW_ID, false, true);
  const save = timing.bindSave(ROW_ID, false)!;
  save.confirm();
  save.decision({ kind: 'unchanged', roundedNoOpFields: [] });
  save.reserveReads();
  save.validation('completed');
  save.grid('completed');
  expect(records).toMatchObject([{ outcome: 'lost-input', write: 'none', observations: { lostInput: true, speciesInDiff: false } }]);
});
