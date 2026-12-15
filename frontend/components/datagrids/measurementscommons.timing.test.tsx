import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MeasurementsSummaryViewGridColumns } from '@/components/client/datagridcolumns';
import { VIEW_DATA_TEXT } from '@/config/viewdata';
import type { InteractionRecord } from '@/lib/telemetry/interaction';
import { SWRConfig, mutate } from 'swr';
import type { GridRowModesModel, GridRowsProp } from '@mui/x-data-grid';
import type { AlertProps } from '@mui/material';
import { LOCAL_TIMING_HEADER } from '@/lib/telemetry/edit-server-timing';
import { queryKey, useForestQuery } from '@/lib/query';
import { INFINITE_DEFAULT_CHUNK } from './hooks/useinfinitegridrows';
import MeasurementsCommons from './measurementscommons';

const scope = vi.hoisted(() => ({
  site: { schemaName: 'testschema', siteName: 'Test Site' },
  plot: { plotID: 1, plotName: 'Test Plot' },
  census: { plotCensusNumber: 1, dateRanges: [{ censusID: 1 }] },
  loading: { setLoading: () => undefined },
  session: { data: { user: { userStatus: 'db admin' } }, status: 'authenticated' },
  router: { push: () => undefined, replace: () => undefined }
}));

vi.mock('@/app/contexts/compat-hooks', () => ({
  useSiteContext: () => scope.site,
  usePlotContext: () => scope.plot,
  useOrgCensusContext: () => scope.census,
  useOrgCensusListContext: () => [{ plotCensusNumber: 1, censusIDs: [1] }]
}));
vi.mock('@/app/contexts/loadingprovider', () => ({ useLoading: () => scope.loading }));
vi.mock('next-auth/react', () => ({ useSession: () => scope.session }));
vi.mock('next/navigation', () => ({ useRouter: () => scope.router }));

vi.mock('@/config/datamapper', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/core', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/views', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/zones', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/personnel', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/taxonomies', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/timekeeping', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/validations', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/admin', async importOriginal => importOriginal());

const ROW = {
  id: 1,
  coreMeasurementID: 501,
  censusID: 1,
  treeTag: '010203',
  stemTag: '1',
  speciesCode: 'ACRU',
  speciesName: 'Acer rubrum',
  quadratName: '0102',
  measuredDBH: 12.5,
  measurementDate: '2024-06-15',
  attributes: 'A',
  measurementStatus: 'passed',
  stemStatuses: 'alive'
};

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const records: InteractionRecord[] = [];
const requests: Array<{ url: string; init?: RequestInit }> = [];
const PLAN = {
  dataType: 'measurementssummary',
  targetID: 501,
  fieldChanges: [{ field: 'SpeciesCode', from: 'ACRU', to: 'QURU' }],
  effects: [],
  maxSeverity: 'warn',
  planHash: 'a'.repeat(64),
  speciesCorrection: { measurements: [{}, {}, {}, {}] }
};
const APPLIED = { updatedIDs: { trees: 2 }, applyErrors: [], editOperationID: 1, validationPending: false };
const PREVIEW = '/api/edits/preview';
const APPLY = '/api/edits/apply';
const VALIDATION = '/api/validations/validationerrordisplay';
const FILTER = '/api/fixeddatafilter/';
const SPECIES = '/api/fetchall/species/';
const HUMAN_PAUSE_MS = 181_000;
const TWO_FRAMES_MS = 32;
let testScope = 0;
let writes = 0;
let stored = ROW;

function editResponse(url: string, body: unknown, status = 200) {
  const response = json(body, status);
  Object.defineProperty(response, 'url', { value: window.location.origin + url });
  return response;
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => {
    resolve = done;
  });
  return { promise, resolve };
}

const posted = (url: string) => requests.filter(request => request.url === url);
const gridReads = () => requests.filter(request => request.url.startsWith(FILTER));
const infiniteRead = (url: string) => url.includes(`/${INFINITE_DEFAULT_CHUNK}/`);
const options = [{ SpeciesCode: 'ACRU' }, { SpeciesCode: 'QURU' }];

let respond: (url: string) => Response | Promise<Response>;

function Grid({ infinite = false, children }: { infinite?: boolean; children?: React.ReactNode }) {
  const [rows, setRows] = useState<GridRowsProp>([ROW]);
  const [rowCount, setRowCount] = useState(1);
  const [rowModesModel, setRowModesModel] = useState<GridRowModesModel>({});
  const [snackbar, setSnackbar] = useState<Pick<AlertProps, 'children' | 'severity'> | null>(null);
  const [refresh, setRefresh] = useState(false);
  const [paginationModel, setPaginationModel] = useState({ page: 0, pageSize: 25 });
  const [isNewRowAdded, setIsNewRowAdded] = useState(false);
  const [shouldAddRowAfterFetch, setShouldAddRowAfterFetch] = useState(false);
  return (
    <SWRConfig value={{ revalidateOnFocus: false, dedupingInterval: 0, shouldRetryOnError: false }}>
      <div style={{ width: 2400, height: 600 }}>
        <MeasurementsCommons
          gridType="measurementssummary"
          gridColumns={MeasurementsSummaryViewGridColumns}
          rows={rows}
          setRows={setRows}
          rowCount={rowCount}
          setRowCount={setRowCount}
          rowModesModel={rowModesModel}
          setRowModesModel={setRowModesModel}
          snackbar={snackbar}
          setSnackbar={setSnackbar}
          refresh={refresh}
          setRefresh={setRefresh}
          paginationModel={paginationModel}
          setPaginationModel={setPaginationModel}
          isNewRowAdded={isNewRowAdded}
          setIsNewRowAdded={setIsNewRowAdded}
          shouldAddRowAfterFetch={shouldAddRowAfterFetch}
          setShouldAddRowAfterFetch={setShouldAddRowAfterFetch}
          addNewRowToGrid={() => undefined}
          enablePageJump={infinite}
          enableInfiniteScroll={infinite}
        />
      </div>
      {children}
    </SWRConfig>
  );
}

async function openSpeciesEditor(user: ReturnType<typeof userEvent.setup>) {
  const cell = await waitFor(() => {
    const cell = document.querySelector<HTMLElement>('.MuiDataGrid-row [data-field="speciesCode"]');
    expect(cell).not.toBeNull();
    return cell!;
  });
  await user.dblClick(cell);
  return within(cell).findByRole<HTMLInputElement>('combobox');
}

beforeEach(() => {
  records.length = 0;
  stored = ROW;
  writes = 0;
  scope.site = { ...scope.site, schemaName: `testscope_${++testScope}` };
  scope.census = { plotCensusNumber: 1, dateRanges: [{ censusID: 1 }] };
  requests.length = 0;
  vi.stubEnv('NEXT_PUBLIC_FORESTGEO_LOCAL_TIMING', '1');
  vi.stubGlobal('__forestGeoLocalTiming', { full: true, emit: (record: InteractionRecord) => records.push(record) });
  respond = url => {
    if (url.startsWith(FILTER)) return json({ output: [stored], totalCount: 1 });
    if (url.startsWith(VALIDATION)) return json({ failed: [] });
    if (url.startsWith(SPECIES)) return json(options);
    if (url === PREVIEW) return editResponse(PREVIEW, PLAN);
    if (url === APPLY) {
      writes++;
      stored = { ...stored, speciesCode: 'QURU' };
      return editResponse(APPLY, APPLIED);
    }
    return json([]);
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), init });
      return respond(String(input));
    })
  );
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('records one lost species attempt after a failed lookup without sending preview', async () => {
  const user = userEvent.setup();
  const normal = respond;
  respond = url => (url.startsWith(SPECIES) ? json([], 503) : normal(url));
  render(<Grid />);
  const input = await openSpeciesEditor(user);
  await user.clear(input);
  await user.type(input, 'QURU');
  expect(input).toHaveValue('QURU');
  await user.tab();
  await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
  await user.click(await screen.findByRole('button', { name: 'Save Changes' }));
  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  expect(posted(PREVIEW)).toHaveLength(0);
  await waitFor(() => expect(records, 'one rendered species attempt should reach the local sink').toHaveLength(1));
  expect(records[0]).toMatchObject({
    outcome: 'lost-input',
    write: 'none',
    observations: { lookupAtIntent: 'failed', lookupAtSave: 'failed', speciesInDiff: false, lostInput: true }
  });
});

type User = ReturnType<typeof userEvent.setup>;

function useTestClock() {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  // Testing Library uses this API to drive its own waits under fake timers.
  vi.stubGlobal('jest', { advanceTimersByTime: vi.advanceTimersByTime });
  return userEvent.setup({ advanceTimers: ms => vi.advanceTimersByTimeAsync(ms) });
}

async function advanceTime(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function openSaveConfirmation(user: User) {
  await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
  return screen.findByRole('button', { name: 'Save Changes' });
}

async function saveChanges(user: User) {
  await user.click(await openSaveConfirmation(user));
}

async function selectSpecies(user: User, input: HTMLInputElement, code = 'QURU') {
  await user.click(input);
  await user.click(await screen.findByRole('option', { name: code }));
}

async function beginReview(user: User) {
  const input = await openSpeciesEditor(user);
  await selectSpecies(user, input);
  await saveChanges(user);
  return screen.findByTestId('edit-preview-apply');
}

async function expectRecords(count: number) {
  await waitFor(() => expect(records).toHaveLength(count));
  return records[count - 1];
}

it.each(['tags held', 'empty'] as const)('records %s without preview and preserves the typed node through the input gesture', async scenario => {
  const user = userEvent.setup();
  const normal = respond;
  const tags = deferredResponse();
  respond = url => {
    if (scenario === 'empty' && url.startsWith(SPECIES)) return json([]);
    if (scenario === 'tags held' && url.startsWith('/api/fetchall/trees/')) return tags.promise;
    return normal(url);
  };
  render(<Grid />);
  const input = await openSpeciesEditor(user);
  await user.clear(input);
  await user.type(input, 'QURU');
  expect(document.activeElement).toBe(input);
  expect(input).toHaveValue('QURU');
  await user.tab();
  await saveChanges(user);
  expect(await expectRecords(1)).toMatchObject({
    outcome: 'lost-input',
    write: 'none',
    observations: { lookupAtIntent: scenario === 'empty' ? 'empty' : 'loading', lostInput: true }
  });
  expect(posted(PREVIEW)).toHaveLength(0);
  await act(async () => tags.resolve(json([])));
  expect(records).toHaveLength(1);
});

it.each(['full', 'off', 'throws', 'rejects'] as const)('keeps the actual editor and Apply behavior in %s mode', async mode => {
  const user = userEvent.setup();
  const sink = vi.fn(window.__forestGeoLocalTiming?.emit);
  if (mode === 'off') vi.stubEnv('NEXT_PUBLIC_FORESTGEO_LOCAL_TIMING', '0');
  if (mode === 'throws')
    sink.mockImplementation(() => {
      throw new Error('delivery');
    });
  if (mode === 'rejects') sink.mockRejectedValue(new Error('delivery'));
  vi.stubGlobal('__forestGeoLocalTiming', { full: true, emit: sink });
  render(<Grid />);
  const input = await openSpeciesEditor(user);
  await user.clear(input);
  await user.type(input, 'QU');
  expect(document.activeElement).toBe(input);
  expect(input).toHaveValue('QU');
  await selectSpecies(user, input);
  await saveChanges(user);
  await user.click(await screen.findByTestId('edit-preview-apply'));
  await waitFor(() => expect(gridReads().length).toBeGreaterThanOrEqual(2));
  if (mode !== 'off') await waitFor(() => expect(sink).toHaveBeenCalledTimes(1));
  expect(writes).toBe(1);
  expect(stored.speciesCode).toBe('QURU');
  expect(posted(PREVIEW)).toHaveLength(1);
  expect(posted(APPLY)).toHaveLength(1);
  for (const { init } of [...posted(PREVIEW), ...posted(APPLY)]) {
    expect(new Headers(init?.headers).get(LOCAL_TIMING_HEADER)).toBe(mode === 'off' ? null : '1');
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('timing');
  }
  for (const { url, init } of requests) {
    if (url !== PREVIEW && url !== APPLY) expect(new Headers(init?.headers).has(LOCAL_TIMING_HEADER)).toBe(false);
  }
  if (mode !== 'full') expect(records).toHaveLength(0);
  else {
    expect(await expectRecords(1)).toMatchObject({
      outcome: 'success',
      write: 'confirmed',
      observations: { previewAffectedCount: 4, appliedAffectedCount: 4, returnedRowCount: 1, selected: true, speciesInDiff: true },
      requests: [
        { operation: 'preview', status: 200 },
        { operation: 'apply', status: 200 },
        { operation: 'validation', status: 200 },
        { operation: 'grid', status: 200 }
      ]
    });
  }
});

it('records manual reversal separately from an Esc abandonment without preview', async () => {
  const user = userEvent.setup();
  render(<Grid />);
  let input = await openSpeciesEditor(user);
  await selectSpecies(user, input);
  await user.click(input);
  await selectSpecies(user, input, 'ACRU');
  await saveChanges(user);
  expect(await expectRecords(1)).toMatchObject({
    outcome: 'unchanged',
    write: 'none',
    observations: { restoredOriginal: true, speciesInDiff: false }
  });

  input = await openSpeciesEditor(user);
  await user.type(input, 'X');
  await user.keyboard('{Escape}');
  // The first Escape may dismiss the selectable options popup.
  if (input.isConnected) await user.keyboard('{Escape}');
  expect(await expectRecords(2)).toMatchObject({ outcome: 'cancelled', write: 'none' });
  expect(posted(PREVIEW)).toHaveLength(0);
});

it('retains mixed-field loss alongside a real write and a failed save validation read', async () => {
  const user = userEvent.setup();
  const normal = respond;
  respond = url => {
    if (url.startsWith(SPECIES) || (writes && url.startsWith(VALIDATION))) return json({}, 503);
    if (url === PREVIEW) return editResponse(PREVIEW, { ...PLAN, speciesCorrection: undefined, maxSeverity: 'info' });
    if (url === APPLY) {
      writes++;
      stored = { ...stored, treeTag: '010203X' };
      return editResponse(APPLY, APPLIED);
    }
    return normal(url);
  };
  render(<Grid />);
  const input = await openSpeciesEditor(user);
  await user.clear(input);
  await user.type(input, 'QURU');
  const tag = document.querySelector<HTMLInputElement>('.MuiDataGrid-row [data-field="treeTag"] input')!;
  await user.type(tag, 'X');
  await saveChanges(user);
  const record = await expectRecords(1);
  expect(record).toMatchObject({
    outcome: 'committed-read-failed',
    write: 'confirmed',
    observations: { lostInput: true, speciesInDiff: false }
  });
  expect(record.requests).toEqual(expect.arrayContaining([expect.objectContaining({ operation: 'validation', status: 503 })]));
  expect(JSON.parse(String(posted(PREVIEW)[0].init?.body)).newRow).toEqual({ TreeTag: '010203X' });
  expect(writes).toBe(1);
});

it.each([true, false])('attributes only the visible infinite read when it succeeds=%s', async visibleSuccess => {
  const user = userEvent.setup();
  const normal = respond;
  respond = url => {
    if (writes && url.startsWith(FILTER) && infiniteRead(url) !== visibleSuccess) return json({}, 503);
    return normal(url);
  };
  render(<Grid infinite />);
  await screen.findByTestId('custom-grid-pagination');
  await waitFor(() => expect(gridReads()).toHaveLength(1));
  await act(async () => {
    await new Promise(resolve => requestAnimationFrame(resolve));
  });
  fireEvent.keyDown(screen.getByRole('combobox', { name: /rows per page/i }), { key: 'ArrowDown' });
  await user.click(await screen.findByRole('option', { name: 'Infinite scroll' }));
  await waitFor(() => expect(gridReads().some(read => infiniteRead(read.url))).toBe(true));
  const apply = await beginReview(user);
  const readsBefore = gridReads().length;
  await user.click(apply);
  await waitFor(() => expect(gridReads().length).toBe(readsBefore + 2));
  const record = await expectRecords(1);
  expect(record).toMatchObject({ outcome: visibleSuccess ? 'success' : 'committed-read-failed', write: 'confirmed', refreshStrategy: 'infinite' });
  expect(record.requests.filter(request => request.operation === 'grid')).toEqual([expect.objectContaining({ status: visibleSuccess ? 200 : 503 })]);
});

it.each([true, false])('attributes only the save validation when it succeeds=%s', async saveSuccess => {
  const user = userEvent.setup();
  const normal = respond;
  const effect = deferredResponse();
  const save = deferredResponse();
  respond = url => (url.startsWith(VALIDATION) ? (writes ? save.promise : effect.promise) : normal(url));
  render(<Grid />);
  await user.click(await beginReview(user));
  await waitFor(() => expect(requests.filter(request => request.url.startsWith(VALIDATION)).length).toBeGreaterThanOrEqual(2));
  expect(records).toHaveLength(0);
  await act(async () => {
    effect.resolve(json({ failed: [] }, saveSuccess ? 503 : 200));
    save.resolve(json({ failed: [] }, saveSuccess ? 200 : 503));
  });
  const record = await expectRecords(1);
  expect(record).toMatchObject({ outcome: saveSuccess ? 'success' : 'committed-read-failed', write: 'confirmed' });
  expect(record.requests.filter(request => request.operation === 'validation')).toEqual([expect.objectContaining({ status: saveSuccess ? 200 : 503 })]);
});

it.each([false, true])('waits for the owned paginated read and detects a later revalidation=%s', async replaced => {
  const user = userEvent.setup();
  const normal = respond;
  const held = deferredResponse();
  let heldReadStarted = false;
  respond = url => {
    if (writes && url.startsWith(FILTER) && !heldReadStarted) {
      heldReadStarted = true;
      return held.promise;
    }
    return normal(url);
  };
  render(<Grid />);
  await user.click(await beginReview(user));
  await waitFor(() => expect(heldReadStarted).toBe(true));
  expect(records, 'a resolved edit promise does not acknowledge an unsettled SWR read').toHaveLength(0);
  if (replaced) {
    await act(() => mutate(key => Array.isArray(key) && key[0] === 'grid:measurementssummary', undefined, { revalidate: true }));
    expect(await expectRecords(1)).toMatchObject({ outcome: 'superseded', write: 'confirmed' });
  }
  await act(async () => held.resolve(json({}, 503)));
  expect(await expectRecords(1)).toMatchObject({ outcome: replaced ? 'superseded' : 'committed-read-failed', write: 'confirmed' });
  expect(posted(APPLY)).toHaveLength(1);
});

it('retries a retained species change after actual confirmation and review cancellation without more input', async () => {
  const user = userEvent.setup();
  render(<Grid />);
  await selectSpecies(user, await openSpeciesEditor(user));
  await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
  await user.click(await screen.findByRole('button', { name: 'Cancel' }));
  expect(await expectRecords(1)).toMatchObject({ outcome: 'cancelled', write: 'none' });
  expect(posted(PREVIEW)).toHaveLength(0);
  await waitFor(() => expect(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow })).toBeInTheDocument());
  await saveChanges(user);
  await user.click(await screen.findByTestId('edit-preview-cancel'));
  expect(await expectRecords(2)).toMatchObject({ outcome: 'cancelled', write: 'none' });
  await waitFor(() => expect(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow })).toBeInTheDocument());
  await saveChanges(user);
  await user.click(await screen.findByTestId('edit-preview-apply'));
  expect(await expectRecords(3)).toMatchObject({ outcome: 'success', write: 'confirmed' });
  expect(posted(PREVIEW)).toHaveLength(2);
  expect(posted(APPLY)).toHaveLength(1);
});

it.each(['Save Changes confirmation', 'open review', 'renewed 409 review'] as const)(
  'keeps one species attempt live beyond 180 seconds at %s',
  async waitingAt => {
    const user = useTestClock();
    const freshPlan = { ...PLAN, planHash: 'b'.repeat(64) };
    const conflicts = waitingAt === 'renewed 409 review';
    const normal = respond;
    if (conflicts) {
      respond = url => (url === APPLY && posted(APPLY).length === 1 ? editResponse(APPLY, { freshPlan }, 409) : normal(url));
    }
    render(<Grid />);
    await selectSpecies(user, await openSpeciesEditor(user));

    async function waitForUser(button: HTMLElement, previews: number, applies: number) {
      expect(button).toBeVisible();
      expect(button).toBeEnabled();
      await advanceTime(HUMAN_PAUSE_MS);
      expect(
        records.map(record => record.outcome),
        `${waitingAt} should still be awaiting the user after 181 seconds`
      ).toEqual([]);
      expect(posted(PREVIEW)).toHaveLength(previews);
      expect(posted(APPLY)).toHaveLength(applies);
      expect(writes).toBe(0);
      expect(button).toBeEnabled();
    }

    const confirm = await openSaveConfirmation(user);
    if (waitingAt === 'Save Changes confirmation') await waitForUser(confirm, 0, 0);
    await user.click(confirm);
    let apply = await screen.findByTestId('edit-preview-apply');
    if (waitingAt === 'open review') await waitForUser(apply, 1, 0);
    if (conflicts) {
      await user.click(apply);
      expect(await screen.findByTestId('edit-preview-refreshed-banner')).toBeVisible();
      apply = screen.getByTestId('edit-preview-apply');
      await waitForUser(apply, 1, 1);
    }

    await user.click(apply);
    await advanceTime(TWO_FRAMES_MS);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      outcome: 'success',
      write: 'confirmed',
      requests: [
        { operation: 'preview', status: 200 },
        ...(conflicts ? [{ operation: 'apply', status: 409 }] : []),
        { operation: 'apply', status: 200 },
        { operation: 'validation', status: 200 },
        { operation: 'grid', status: 200 }
      ]
    });
    expect(records[0].elapsedMs).toBeGreaterThanOrEqual(HUMAN_PAUSE_MS);
    expect(posted(PREVIEW)).toHaveLength(1);
    expect(posted(APPLY).map(({ init }) => JSON.parse(String(init?.body)).planHash)).toEqual(conflicts ? [PLAN.planHash, freshPlan.planHash] : [PLAN.planHash]);
    expect(writes).toBe(1);
    await advanceTime(HUMAN_PAUSE_MS);
    expect(records).toHaveLength(1);
  }
);

function switchCensus(censusID: number) {
  scope.census = { plotCensusNumber: censusID, dateRanges: [{ censusID }] };
}

it.each(['typing', 'confirmation', 'preview', 'review'] as const)('cancels with no write on a scope exit during %s', async stage => {
  const user = userEvent.setup();
  const preview = deferredResponse();
  const normal = respond;
  respond = url => (url === PREVIEW && stage === 'preview' ? preview.promise : normal(url));
  const { rerender } = render(<Grid />);
  const input = await openSpeciesEditor(user);
  if (stage === 'typing') await user.type(input, 'X');
  else {
    await selectSpecies(user, input);
    await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
    const confirm = await screen.findByRole('button', { name: 'Save Changes' });
    if (stage !== 'confirmation') {
      await user.click(confirm);
      await waitFor(() => expect(posted(PREVIEW)).toHaveLength(1));
      if (stage === 'review') await screen.findByTestId('edit-preview-apply');
    }
  }
  switchCensus(2);
  rerender(<Grid />);
  expect(await expectRecords(1)).toMatchObject({ outcome: 'cancelled', write: 'none' });
  if (stage === 'preview') {
    expect(posted(PREVIEW)[0].init?.signal?.aborted).toBe(true);
    await act(async () => preview.resolve(editResponse(PREVIEW, PLAN)));
  }
  expect(records).toHaveLength(1);
  expect(posted(APPLY)).toHaveLength(0);
});

it('retains a detached Apply acknowledgement without assigning any new-scope reads', async () => {
  const user = userEvent.setup();
  const apply = deferredResponse();
  const normal = respond;
  respond = url => (url === APPLY ? apply.promise : normal(url));
  const { rerender } = render(<Grid />);
  await user.click(await beginReview(user));
  await waitFor(() => expect(posted(APPLY)).toHaveLength(1));
  switchCensus(2);
  rerender(<Grid />);
  expect(records).toHaveLength(0);
  await act(async () => apply.resolve(editResponse(APPLY, APPLIED)));
  expect(await expectRecords(1)).toMatchObject({
    outcome: 'superseded',
    write: 'confirmed',
    requests: [
      { operation: 'preview', status: 200 },
      { operation: 'apply', status: 200 }
    ]
  });
  expect(screen.queryByTestId('edit-preview-apply')).not.toBeInTheDocument();
});

it('retains scoped provenance when B publishes after A → B → A', async () => {
  const user = userEvent.setup();
  const lateB = deferredResponse();
  const normal = respond;
  respond = url => (url.startsWith(SPECIES) && url.includes('/1/2?') ? lateB.promise : normal(url));
  const { rerender } = render(<Grid />);
  await waitFor(() => expect(requests.filter(request => request.url.startsWith(SPECIES))).toHaveLength(1));
  switchCensus(2);
  rerender(<Grid />);
  await waitFor(() => expect(requests.filter(request => request.url.startsWith(SPECIES))).toHaveLength(2));
  switchCensus(1);
  rerender(<Grid />);
  await waitFor(() => expect(requests.filter(request => request.url.startsWith(SPECIES))).toHaveLength(3));
  const input = await openSpeciesEditor(user);
  await user.type(input, 'X');
  await act(async () => lateB.resolve(json(options)));
  await saveChanges(user);
  expect(await expectRecords(1)).toMatchObject({
    outcome: 'lost-input',
    write: 'none',
    observations: { lookupProvenanceAtIntent: 'current', lookupProvenanceAtSave: 'stale', lookupAtSave: 'ready' }
  });
  expect(posted(PREVIEW)).toHaveLength(0);
});

it('reports same-key SWR discard without counting a cached response as the owned read', async () => {
  const user = userEvent.setup();
  const normal = respond;
  const held = deferredResponse();
  let heldReadStarted = false;
  respond = url => {
    if (writes && url.startsWith(FILTER) && !heldReadStarted) {
      heldReadStarted = true;
      return held.promise;
    }
    return normal(url);
  };
  render(<Grid />);
  await user.click(await beginReview(user));
  await waitFor(() => expect(heldReadStarted).toBe(true));
  await act(async () => {
    await mutate(key => Array.isArray(key) && key[0] === 'grid:measurementssummary', { output: [ROW], totalCount: 1 }, { revalidate: false });
    held.resolve(json({ output: [stored], totalCount: 1 }));
  });
  expect(await expectRecords(1)).toMatchObject({
    outcome: 'superseded',
    write: 'confirmed',
    requests: expect.arrayContaining([expect.objectContaining({ operation: 'grid', status: 200 })])
  });
});

function giveTimingNodesLayout() {
  // jsdom has no layout. Give the actual DOM nodes a rect without replacing the grid or dialog.
  vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (this: HTMLElement) {
    const visible = this instanceof HTMLInputElement || this instanceof HTMLButtonElement || this.role === 'dialog';
    return Object.assign(visible ? [new DOMRect(0, 0, 10, 10)] : [], { item: () => null });
  });
}

it('first marks Apply usable on an enabled frame after destructive typed confirmation', async () => {
  const user = useTestClock();
  giveTimingNodesLayout();
  let emittedAt = 0;
  vi.stubGlobal('__forestGeoLocalTiming', {
    full: true,
    emit(record: InteractionRecord) {
      emittedAt = performance.now();
      records.push(record);
    }
  });
  const normal = respond;
  respond = url => (url === PREVIEW ? editResponse(PREVIEW, { ...PLAN, maxSeverity: 'destructive' }) : normal(url));
  render(<Grid />);
  const input = await openSpeciesEditor(user);
  await user.clear(input);
  await user.type(input, 'QU');
  await advanceTime(TWO_FRAMES_MS);
  await selectSpecies(user, input);
  await saveChanges(user);
  const apply = await screen.findByTestId('edit-preview-apply');
  const typed = screen.getByRole('textbox', { name: 'Type APPLY to confirm' });
  await user.type(typed, 'APPL');
  expect(apply).toBeVisible();
  await advanceTime(TWO_FRAMES_MS);
  expect(apply).toBeDisabled();
  expect(records).toHaveLength(0);
  const disabledThrough = performance.now();
  await user.type(typed, 'Y');
  expect(typed).toHaveValue('APPLY');
  expect(apply).toBeEnabled();
  const enabledAt = performance.now();
  await advanceTime(TWO_FRAMES_MS);
  const enabledFrameBy = performance.now();
  expect(records).toHaveLength(0);

  await user.click(apply);
  await advanceTime(TWO_FRAMES_MS);
  expect(records).toHaveLength(1);
  const { marks, elapsedMs } = records[0];
  expect(records[0]).toMatchObject({ outcome: 'success', write: 'confirmed' });
  const startedAt = emittedAt - elapsedMs!;
  expect(marks.acknowledged).toBeLessThanOrEqual(marks.save!);
  expect(marks.reviewVisible).toBeGreaterThanOrEqual(marks.confirm!);
  expect(startedAt + marks.reviewVisible!).toBeLessThanOrEqual(disabledThrough);
  expect(startedAt + marks.applyUsable!, 'the first usable Apply must come from the enabled frame').toBeGreaterThan(enabledAt);
  expect(startedAt + marks.applyUsable!).toBeLessThanOrEqual(enabledFrameBy);
  expect(marks.applyResponse).toBeGreaterThanOrEqual(marks.apply!);
  expect(marks.settled).toBeGreaterThanOrEqual(marks.applyResponse!);
});

it('records a visible blocked review without marking Apply usable or sending Apply', async () => {
  const user = useTestClock();
  giveTimingNodesLayout();
  const normal = respond;
  respond = url => (url === PREVIEW ? editResponse(PREVIEW, { ...PLAN, canApply: false }) : normal(url));
  render(<Grid />);
  const apply = await beginReview(user);
  expect(screen.getByTestId('edit-preview-blocked')).toBeVisible();
  expect(apply).toBeDisabled();
  await advanceTime(TWO_FRAMES_MS);
  fireEvent.click(apply);
  expect(records).toHaveLength(0);
  expect(posted(APPLY)).toHaveLength(0);
  await user.click(screen.getByTestId('edit-preview-cancel'));
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({
    outcome: 'cancelled',
    write: 'none',
    marks: { reviewVisible: expect.any(Number) },
    requests: [{ operation: 'preview', status: 200 }]
  });
  expect(records[0].marks).not.toHaveProperty('applyUsable');
  expect(posted(APPLY)).toHaveLength(0);
  expect(writes).toBe(0);
});

it('reports a real negative DBH Save block on a row with a retained species change', async () => {
  const user = userEvent.setup();
  render(<Grid />);
  await selectSpecies(user, await openSpeciesEditor(user));
  const dbh = document.querySelector<HTMLInputElement>('.MuiDataGrid-row [data-field="measuredDBH"] input')!;
  await user.clear(dbh);
  await user.type(dbh, '-1');
  await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
  expect(await screen.findByText(/fix the highlighted invalid value/)).toBeVisible();
  expect(await expectRecords(1)).toMatchObject({ outcome: 'blocked', write: 'none' });
  expect(posted(PREVIEW)).toHaveLength(0);
  expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
  expect(dbh).toBeInTheDocument();
});

it('settles the observed SWR read independently of a held sibling fan-out request', async () => {
  const user = userEvent.setup();
  const siblingUrl = '/api/test-sibling-grid';
  const sibling = deferredResponse();
  const normal = respond;
  function SiblingQuery() {
    useForestQuery(queryKey('grid:failedmeasurements', { siteSchema: scope.site.schemaName, plotID: 1, censusID: 1 }), siblingUrl);
    return null;
  }
  respond = url => (url === siblingUrl && writes ? sibling.promise : normal(url));
  render(
    <Grid>
      <SiblingQuery />
    </Grid>
  );
  await waitFor(() => expect(posted(siblingUrl)).toHaveLength(1));
  await user.click(await beginReview(user));
  await waitFor(() => expect(posted(siblingUrl)).toHaveLength(2));
  const record = await expectRecords(1);
  expect(record.outcome).toBe('success');
  expect(record.requests.filter(request => request.operation === 'grid')).toEqual([expect.objectContaining({ status: 200 })]);
  await act(async () => sibling.resolve(json([], 503)));
  expect(records).toHaveLength(1);
});

it.each(['click', 'Enter'] as const)('records explicit restoration via %s when the original species option is still selected', async gesture => {
  const user = userEvent.setup();
  render(<Grid />);
  const input = await openSpeciesEditor(user);
  expect(input).toHaveValue('ACRU');
  await user.clear(input);
  await user.type(input, 'QU');
  expect(input).toHaveValue('QU');
  expect(await screen.findByRole('option', { name: 'QURU' })).toBeVisible();
  await user.clear(input);
  await user.type(input, 'AC');
  expect(input).toHaveValue('AC');
  const original = await screen.findByRole('option', { name: 'ACRU' });
  if (gesture === 'Enter') {
    expect(input).toHaveFocus();
    expect(original).toBeVisible();
    expect(original).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', original.id);
    await user.keyboard('{Enter}');
  } else {
    await user.click(original);
  }
  expect(input).toHaveValue('ACRU');

  await saveChanges(user);
  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  expect(posted(PREVIEW)).toHaveLength(0);
  expect(posted(APPLY)).toHaveLength(0);
  const record = await expectRecords(1);
  expect(record.outcome, 'choosing the original species explicitly is an unchanged save').toBe('unchanged');
  expect(record).toMatchObject({
    write: 'none',
    observations: { selected: true, restoredOriginal: true, speciesInDiff: false }
  });
  expect(record.observations.lostInput).not.toBe(true);
});

it.each(['Clear button', 'Backspace then Clear button'] as const)('observes one clear-and-cancel attempt via %s', async gesture => {
  const user = useTestClock();
  render(<Grid />);
  const input = await openSpeciesEditor(user);
  expect(input).toHaveValue('ACRU');
  await user.click(input);
  if (gesture === 'Backspace then Clear button') {
    input.setSelectionRange(input.value.length, input.value.length);
    await user.keyboard('{Backspace}');
    expect(input).toHaveValue('ACR');
  }
  const speciesEditor = within(input.closest<HTMLElement>('[data-field="speciesCode"]')!);
  await user.click(speciesEditor.getByRole('button', { name: 'Clear' }));
  expect(input).toHaveValue('');
  expect(records).toHaveLength(0);

  await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.cancelRow }));
  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  await advanceTime(HUMAN_PAUSE_MS);
  expect(posted(PREVIEW)).toHaveLength(0);
  expect(posted(APPLY)).toHaveLength(0);
  expect(records.map(({ outcome, write, requests }) => ({ outcome, write, requests }))).toEqual([{ outcome: 'cancelled', write: 'none', requests: [] }]);
});

it('records a fresh Save and Cancel after the selected species attempt expires', async () => {
  const user = useTestClock();
  render(<Grid />);
  const input = await openSpeciesEditor(user);
  await selectSpecies(user, input);
  expect(input).toHaveValue('QURU');
  expect(records).toHaveLength(0);
  await advanceTime(HUMAN_PAUSE_MS);
  expect(records.map(record => record.outcome)).toEqual(['timeout']);
  expect(records[0]).toMatchObject({ write: 'none', observations: { selected: true }, requests: [] });
  const expired = structuredClone(records[0]);
  expect(input).toHaveValue('QURU');

  expect(await openSaveConfirmation(user)).toBeVisible();
  expect(records).toEqual([expired]);
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow })).toBeVisible();
  await advanceTime(TWO_FRAMES_MS);
  expect(posted(PREVIEW)).toHaveLength(0);
  expect(posted(APPLY)).toHaveLength(0);
  expect(
    records.map(record => record.outcome),
    'Save and Cancel on the retained replacement starts a second attempt'
  ).toEqual(['timeout', 'cancelled']);
  expect(records[0]).toEqual(expired);
  expect(records[1].id).not.toBe(expired.id);
  expect(records[1]).toMatchObject({ write: 'none', marks: { save: 0 }, requests: [] });
  expect(records[1].marks).not.toHaveProperty('confirm');
});

it('records a fresh blocked Save after the selected species attempt expires', async () => {
  const user = useTestClock();
  let emittedAt = 0;
  vi.stubGlobal('__forestGeoLocalTiming', {
    full: true,
    emit(record: InteractionRecord) {
      emittedAt = performance.now();
      records.push(record);
    }
  });
  render(<Grid />);
  const input = await openSpeciesEditor(user);
  await selectSpecies(user, input);
  expect(input).toHaveValue('QURU');
  expect(records).toHaveLength(0);
  await advanceTime(HUMAN_PAUSE_MS);
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ outcome: 'timeout', write: 'none', observations: { selected: true }, requests: [] });
  const expired = structuredClone(records[0]);
  expect(input).toHaveValue('QURU');

  const dbh = document.querySelector<HTMLInputElement>('.MuiDataGrid-row [data-field="measuredDBH"] input')!;
  await user.clear(dbh);
  await user.type(dbh, '-1');
  await advanceTime(TWO_FRAMES_MS);
  expect(dbh).toHaveValue('-1');
  expect(input).toHaveValue('QURU');
  expect(records).toEqual([expired]);
  const saveAt = performance.now();
  await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
  expect(await screen.findByText(/fix the highlighted invalid value/)).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
  expect(posted(PREVIEW)).toHaveLength(0);
  expect(posted(APPLY)).toHaveLength(0);
  expect(writes).toBe(0);
  expect(records[0]).toEqual(expired);
  expect(
    records.map(record => record.outcome),
    'a blocked Save on the retained replacement starts a second attempt'
  ).toEqual(['timeout', 'blocked']);
  const blocked = records[1];
  expect(blocked.id).not.toBe(expired.id);
  expect(blocked).toMatchObject({ write: 'none', marks: { save: 0 }, requests: [] });
  expect(blocked.marks).not.toHaveProperty('confirm');
  expect(emittedAt - blocked.elapsedMs! + blocked.marks.save!, 'the Save mark must match this gesture on the clock').toBe(saveAt);
});

it.each([200, 503])('attributes the successful owned read when an older same-key request settles last with %i', async olderStatus => {
  const user = useTestClock();
  const older = deferredResponse();
  const owned = deferredResponse();
  const normal = respond;
  render(<Grid />);
  const apply = await beginReview(user);
  const readsBefore = gridReads().length;
  respond = url => (url.startsWith(FILTER) ? (writes ? owned.promise : older.promise) : normal(url));

  await act(async () => {
    void mutate(key => Array.isArray(key) && key[0] === 'grid:measurementssummary', undefined, { revalidate: true });
  });
  expect(gridReads()).toHaveLength(readsBefore + 1);
  await user.click(apply);
  await advanceTime(1);
  expect(posted(APPLY)).toHaveLength(1);
  expect(writes).toBe(1);
  const overlappingReads = gridReads().slice(readsBefore);
  expect(overlappingReads).toHaveLength(2);
  expect(overlappingReads[1].url).toBe(overlappingReads[0].url);
  expect(overlappingReads[1].init?.body).toBe(overlappingReads[0].init?.body);

  // Settle the two HTTP responses in order, with no frame in between for the cache ownership check.
  await act(async () => owned.resolve(json({ output: [stored], totalCount: 1 })));
  expect(records).toHaveLength(0);
  await act(async () => older.resolve(olderStatus === 200 ? json({ output: [ROW], totalCount: 1 }) : json({}, olderStatus)));
  await advanceTime(TWO_FRAMES_MS);
  const record = await expectRecords(1);
  expect(record).toMatchObject({
    write: 'confirmed',
    requests: [
      { operation: 'preview', status: 200 },
      { operation: 'apply', status: 200 },
      { operation: 'validation', status: 200 },
      { operation: 'grid', status: 200 }
    ]
  });
  expect(gridReads()).toHaveLength(readsBefore + 2);
  expect(record.outcome, 'an older error can supersede the owned 200 but cannot turn it into a failed read').toBe(
    olderStatus === 200 ? 'success' : 'superseded'
  );
});

it('starts keyboard cancellation, blocked and failed retries at their own Save gestures', async () => {
  const user = useTestClock();
  const emittedAt: number[] = [];
  vi.stubGlobal('__forestGeoLocalTiming', {
    full: true,
    emit(record: InteractionRecord) {
      emittedAt.push(performance.now());
      records.push(record);
    }
  });
  const preview = deferredResponse();
  const normal = respond;
  respond = url => (url === PREVIEW ? preview.promise : normal(url));
  render(<Grid />);
  await selectSpecies(user, await openSpeciesEditor(user));
  const confirmSave = () => screen.queryByRole('button', { name: 'Save Changes' });
  const dbhEditor = () => document.querySelector<HTMLInputElement>('.MuiDataGrid-row [data-field="measuredDBH"] input')!;

  function expectSaveAt(index: number, at: number) {
    expect(records).toHaveLength(index + 1);
    const { elapsedMs, marks } = records[index];
    expect(emittedAt[index] - elapsedMs! + marks.save!, 'the Save mark must match this gesture on the clock').toBe(at);
    if (index > 0) expect(marks.save, 'a retry starts at Save with no intervening species input').toBe(0);
  }

  for (let index = 0; index < 2; index++) {
    await advanceTime(TWO_FRAMES_MS);
    expect(dbhEditor()).toBeVisible();
    dbhEditor().focus();
    let saveAt = performance.now();
    for (let presses = 0; presses < 10 && !confirmSave(); presses++) {
      saveAt = performance.now();
      await user.keyboard('{Enter}');
    }
    expect(confirmSave()).toBeVisible();
    expect(records).toHaveLength(index);
    await advanceTime(TWO_FRAMES_MS);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expectSaveAt(index, saveAt);
    expect(records[index]).toMatchObject({ outcome: 'cancelled', write: 'none', requests: [] });
    expect(records[index].marks).not.toHaveProperty('confirm');
  }

  const dbh = dbhEditor();
  await user.clear(dbh);
  await user.type(dbh, '-1');
  await advanceTime(TWO_FRAMES_MS);
  const blockedAt = performance.now();
  await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
  expect(await screen.findByText(/fix the highlighted invalid value/)).toBeVisible();
  expect(confirmSave()).not.toBeInTheDocument();
  expect(posted(PREVIEW)).toHaveLength(0);
  expectSaveAt(2, blockedAt);
  expect(records[2]).toMatchObject({ outcome: 'blocked', write: 'none', requests: [] });
  expect(records[2].marks).not.toHaveProperty('confirm');

  await user.clear(dbh);
  await user.type(dbh, String(ROW.measuredDBH));
  await advanceTime(TWO_FRAMES_MS);
  const retryAt = performance.now();
  const confirm = await openSaveConfirmation(user);
  await advanceTime(TWO_FRAMES_MS);
  const confirmedAt = performance.now();
  await user.click(confirm);
  expect(posted(PREVIEW)).toHaveLength(1);
  expect(records).toHaveLength(3);
  await advanceTime(TWO_FRAMES_MS);
  await act(async () => preview.resolve(editResponse(PREVIEW, { error: 'preview unavailable' }, 503)));
  expectSaveAt(3, retryAt);
  expect(records[3]).toMatchObject({
    outcome: 'failed',
    write: 'none',
    marks: { confirm: confirmedAt - retryAt },
    requests: [{ operation: 'preview', status: 503 }]
  });

  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow });
  await advanceTime(TWO_FRAMES_MS);
  const retryAfterFailureAt = performance.now();
  expect(await openSaveConfirmation(user)).toBeVisible();
  await advanceTime(TWO_FRAMES_MS);
  await user.click(screen.getByRole('button', { name: 'Cancel' }));
  expectSaveAt(4, retryAfterFailureAt);
  expect(records[4]).toMatchObject({ outcome: 'cancelled', write: 'none', requests: [] });
  expect(records[4].marks).not.toHaveProperty('confirm');
  await advanceTime(HUMAN_PAUSE_MS);
  expect(records.map(record => record.outcome)).toEqual(['cancelled', 'cancelled', 'blocked', 'failed', 'cancelled']);
  expect(new Set(records.map(record => record.id)).size).toBe(5);
  expect(posted(PREVIEW)).toHaveLength(1);
  expect(posted(APPLY)).toHaveLength(0);
  expect(writes).toBe(0);
});
