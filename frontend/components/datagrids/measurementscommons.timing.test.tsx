import React, { useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MeasurementsSummaryViewGridColumns } from '@/components/client/datagridcolumns';
import { VIEW_DATA_COLUMN_WIDTHS, VIEW_DATA_TEXT } from '@/config/viewdata';
import type { InteractionRecord } from '@/lib/telemetry/interaction';
import { SWRConfig, mutate } from 'swr';
import type { GridRowModesModel, GridRowsProp } from '@mui/x-data-grid';
import type { AlertProps } from '@mui/material';
import { LOCAL_TIMING_HEADER } from '@/lib/telemetry/edit-server-timing';
import { queryKey, useForestQuery } from '@/lib/query';
import { INFINITE_DEFAULT_CHUNK } from './hooks/useinfinitegridrows';
import MeasurementsCommons from './measurementscommons';
import { NEW_ROW_ADDED_MESSAGE, ROW_DELETED_MESSAGE } from './rowmutationmessages';

const scope = vi.hoisted(() => ({
  site: { schemaName: 'testschema', siteName: 'Test Site' },
  plot: { plotID: 1, plotName: 'Test Plot' },
  census: { plotID: 1, plotCensusNumber: 1, censusIDs: [1], dateRanges: [{ censusID: 1 }] },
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
const TAG_EDIT = { field: 'TreeTag', from: ROW.treeTag, to: '0179' };
const TAG_PLAN = { ...PLAN, fieldChanges: [...PLAN.fieldChanges, TAG_EDIT] };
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

const settleHeldResponses: Array<() => void> = [];

function deferredResponse(teardownResponse?: Response) {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => {
    resolve = done;
  });
  if (teardownResponse) settleHeldResponses.push(() => resolve(teardownResponse));
  return { promise, resolve };
}

const posted = (url: string) => requests.filter(request => request.url === url);
const previewBodies = () => posted(PREVIEW).map(({ init }) => JSON.parse(String(init?.body)));
const gridReads = () => requests.filter(request => request.url.startsWith(FILTER));
const infiniteRead = (url: string) => url.includes(`/${INFINITE_DEFAULT_CHUNK}/`);
const options = [{ SpeciesCode: 'ACRU' }, { SpeciesCode: 'QURU' }];

function tagResponse(url: string, rows = [stored]) {
  if (url.startsWith('/api/fetchall/trees/')) return json(rows.map(row => ({ TreeTag: row.treeTag, CensusID: row.censusID })));
  if (url.startsWith('/api/fetchall/stems/')) return json(rows.map(row => ({ StemTag: row.stemTag, CensusID: row.censusID })));
}

const tagReads = (censusID = ROW.censusID) =>
  ['trees', 'stems'].map(list => requests.filter(({ url }) => url.startsWith(`/api/fetchall/${list}/`) && url.endsWith(`&censusID=${censusID}`)).length);

let respond: (url: string) => Response | Promise<Response>;

function overrideResponses(override: (url: string) => Response | Promise<Response> | undefined) {
  const fallback = respond;
  respond = url => override(url) ?? fallback(url);
}

function Grid({ infinite = false, dedupingInterval = 0, children }: { infinite?: boolean; dedupingInterval?: number; children?: React.ReactNode }) {
  const [rows, setRows] = useState<GridRowsProp>([ROW]);
  const [rowCount, setRowCount] = useState(1);
  const [rowModesModel, setRowModesModel] = useState<GridRowModesModel>({});
  const [snackbar, setSnackbar] = useState<Pick<AlertProps, 'children' | 'severity'> | null>(null);
  const [refresh, setRefresh] = useState(false);
  const [paginationModel, setPaginationModel] = useState({ page: 0, pageSize: 25 });
  const [isNewRowAdded, setIsNewRowAdded] = useState(false);
  const [shouldAddRowAfterFetch, setShouldAddRowAfterFetch] = useState(false);
  return (
    <SWRConfig value={{ revalidateOnFocus: false, dedupingInterval, shouldRetryOnError: false }}>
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

function renderGrid(props?: React.ComponentProps<typeof Grid>) {
  return { user: userEvent.setup(), ...render(<Grid {...props} />) };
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
  switchCensus(1);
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

afterEach(async () => {
  await act(async () => settleHeldResponses.splice(0).forEach(settle => settle()));
  cleanup();
  vi.useRealTimers();
  await mutate(() => true, undefined, { revalidate: true });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('blocks a failed species choice and keeps it through a failed retry and recovery', async () => {
  const user = userEvent.setup();
  let available = false;
  overrideResponses(url => (url.startsWith(SPECIES) && !available ? json([], 503) : undefined));
  render(<Grid />);
  const input = await openSpeciesEditor(user);
  await user.clear(input);
  await user.type(input, 'QURU');
  expect(input).toHaveValue('QURU');
  await user.tab();
  const save = () => user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
  const retry = () => user.click(screen.getByRole('button', { name: 'Retry species choices' }));
  await save();
  expect(input).toHaveValue('QURU');
  expect(await expectRecords(1)).toMatchObject({
    outcome: 'blocked',
    write: 'none',
    observations: { lookupAtIntent: 'failed', lookupAtSave: 'failed' }
  });
  expect(records[0].observations.lostInput).not.toBe(true);
  await retry();
  await screen.findByText('Could not load species choices.');
  await save();
  expect(await expectRecords(2)).toMatchObject({ outcome: 'blocked', marks: { save: 0 }, write: 'none' });
  expect(posted(PREVIEW)).toHaveLength(0);

  available = true;
  await retry();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry species choices' })).not.toBeInTheDocument());
  expect(input).toHaveValue('QURU');
  expect(posted(PREVIEW)).toHaveLength(0);
  await saveChanges(user);
  await user.click(await screen.findByTestId('edit-preview-apply'));
  expect(await expectRecords(3)).toMatchObject({ outcome: 'success', write: 'confirmed', observations: { lookupAtSave: 'ready' } });
  expect(writes).toBe(1);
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

it.each(['partial', 'keyboard partial', 'ambiguous', 'later addition', 'reused page position'])('retains a blocked draft (%s)', async scenario => {
  const keyboard = scenario === 'keyboard partial';
  const partial = keyboard || scenario === 'partial';
  const draft = partial ? 'QUR' : 'quru';
  let species = scenario === 'ambiguous' ? [...options, { SpeciesCode: 'QuRu' }] : [options[0]];
  if (keyboard) stored = { ...ROW, attributes: '', measurementDate: '' };
  const reusedPosition = scenario === 'reused page position';
  const next = { ...ROW, coreMeasurementID: 502, treeTag: 'second-page' };
  overrideResponses(url => {
    if (url.startsWith(SPECIES)) return json(species);
    if (reusedPosition && url.startsWith(FILTER)) return json({ output: [url.split('/')[5] === '1' ? next : ROW], totalCount: 26 });
  });
  const { user } = renderGrid();
  const input = await openSpeciesEditor(user);
  await waitFor(() => expect(requests.filter(({ url }) => url.startsWith(SPECIES))).toHaveLength(1));
  await replaceEditText(user, input, draft);
  const tag = within(cell('treeTag')).getByRole('combobox');
  await user.type(tag, 'X');
  if (keyboard) {
    await user.tab({ shift: true });
    expect(document.activeElement?.closest('[data-field]')).toBe(cell('actions'));
    await user.tab({ shift: true });
    expect(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow })).toBeVisible();
    expect(input).toHaveValue(draft);
    expect(tag).toHaveValue(`${ROW.treeTag}X`);
    await enterDbh(user, '13');
    await user.tab();
  } else await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
  expect(screen.queryByRole('button', { name: 'Save Changes' }), 'an unresolved code must block the whole row').not.toBeInTheDocument();
  expect(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow })).toBeVisible();
  expect(input).toHaveValue(draft);
  expect(tag).toHaveValue(`${ROW.treeTag}X`);
  expect(posted(PREVIEW)).toHaveLength(0);
  expect(await screen.findByText('Choose a species from the list.')).toBeVisible();
  if (partial) return;

  species = options;
  if (reusedPosition) {
    await user.click(screen.getByRole('button', { name: 'Go to next page' }));
    await screen.findByText(/second-page/);
    await act(() => mutate(key => Array.isArray(key) && key[0] === 'select:species'));
    await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
    expect(await screen.findByText('Return to the original measurement to save, or cancel this edit.')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Save Changes' })).not.toBeInTheDocument();
    expect(previewBodies(), 'no preview after paging').toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Go to previous page' }));
    await waitFor(() => expect(screen.queryByText(/second-page/)).not.toBeInTheDocument());
    expect(within(cell('speciesCode')).getByRole('combobox')).toHaveValue('quru');
    expect(within(cell('treeTag')).getByRole('combobox')).toHaveValue('010203X');
  } else {
    await user.click(screen.getByRole('button', { name: 'Retry species choices' }));
    await waitFor(() => expect(screen.queryByText('Choose a species from the list.')).not.toBeInTheDocument());
    expect(input).toHaveValue(draft);
    expect(posted(PREVIEW)).toHaveLength(0);
  }
  await saveChanges(user);
  expect(await screen.findByTestId('edit-preview-apply')).toBeVisible();
  expect(previewBodies()).toEqual([expect.objectContaining({ targetID: 501, newRow: { SpeciesCode: 'QURU', TreeTag: '010203X' } })]);
});

it('2a regression: offers only active quadrats for the selected plot, including a shared name', async () => {
  const quadrats = [
    { quadratName: 'Shared', plotID: 1, isActive: 1 },
    { quadratName: 'Shared', plotID: 2, isActive: 1 },
    { quadratName: 'Other plot', plotID: 2, isActive: 1 },
    { quadratName: 'Inactive', plotID: 1 }
  ];
  overrideResponses(url => (url.startsWith('/api/fetchall/quadrats/') ? json(quadrats) : undefined));
  const { user } = renderGrid();
  await openSpeciesEditor(user);
  const input = within(cell('quadratName')).getByRole('combobox');
  await user.click(input);
  await user.clear(input);
  expect(await screen.findByRole('option', { name: 'Shared' })).toBeVisible();
  expect(screen.getAllByRole('option').map(option => option.textContent)).toEqual(['Shared']);
});

async function expectRecords(count: number) {
  await waitFor(() => expect(records).toHaveLength(count));
  return records[count - 1];
}

const cell = (field: string, id = ROW.id) => document.querySelector<HTMLElement>(`.MuiDataGrid-row[data-id="${id}"] [data-field="${field}"]`)!;

it('retains the keyboard Save path and DBH draft after Tab from the last editor', async () => {
  stored = { ...ROW, attributes: '', measurementDate: '' };
  const plan = { ...PLAN, fieldChanges: [{ field: 'MeasuredDBH', from: ROW.measuredDBH, to: 13 }], speciesCorrection: undefined };
  overrideResponses(url => (url === PREVIEW ? editResponse(url, plan) : undefined));
  const { user } = renderGrid();
  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  await user.dblClick(cell('measuredDBH'));
  await enterDbh(user, '13');
  await user.tab();
  const confirm = await screen.findByRole('button', { name: 'Save Changes' });
  await user.tab();
  expect(confirm).toHaveFocus();
  await user.keyboard('{Enter}');
  await waitFor(() => expect(posted(PREVIEW).map(({ init }) => JSON.parse(String(init?.body)).newRow)).toEqual([{ MeasuredDBH: 13 }]));
  expect(await screen.findByTestId('edit-preview-field-MeasuredDBH')).toHaveTextContent('13');
});

it('keeps the first printable Tree Tag keystroke through Tab and preview', async () => {
  const { user } = renderGrid();
  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  await user.click(cell('treeTag'));
  await user.keyboard('7');
  expect(await within(cell('treeTag')).findByRole('combobox')).toHaveValue('7');
  await user.tab();
  await saveChanges(user);
  await waitFor(() => expect(posted(PREVIEW).map(({ init }) => JSON.parse(String(init?.body)).newRow)).toEqual([{ TreeTag: '7' }]));
});

it('keeps a dragged width through Codes publication and allows only removal after a failed refresh', async () => {
  const codes = deferredResponse(json([]));
  const attributes = '/api/fetchall/attributes/';
  overrideResponses(url => (url.startsWith(attributes) ? codes.promise : undefined));
  const { user } = renderGrid();
  await openSpeciesEditor(user);
  await user.click(within(cell('attributes')).getByRole('combobox'));
  const treeHeader = () => document.querySelector<HTMLElement>('[role="columnheader"][data-field="treeTag"]')!;
  const width = parseInt(treeHeader().style.width, 10);
  const resized = Math.max(width, VIEW_DATA_COLUMN_WIDTHS.treeTag) + 40;
  vi.spyOn(treeHeader(), 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, width, 40));
  fireEvent.mouseDown(treeHeader().querySelector('.MuiDataGrid-columnSeparator--sideRight')!, { clientX: width, buttons: 1 });
  fireEvent.mouseMove(document, { clientX: resized, buttons: 1 });
  fireEvent.mouseUp(document, { clientX: resized });
  expect(treeHeader()).toHaveStyle({ width: `${resized}px` });
  expect(requests.filter(({ url }) => url.startsWith(attributes))).toHaveLength(1);
  await act(async () => codes.resolve(json([{ Code: 'A' }, { Code: 'B' }])));
  expect(await screen.findByRole('option', { name: 'B' })).toBeVisible();
  expect(treeHeader()).toHaveStyle({ width: `${resized}px` });
  overrideResponses(url => (url.startsWith(attributes) ? json([], 503) : undefined));
  await act(async () => mutate(key => Array.isArray(key) && key[0] === 'select:attributes'));
  expect(await screen.findByText('Could not load code choices.')).toBeVisible();
  expect(requests.filter(({ url }) => url.startsWith(attributes))).toHaveLength(2);
  await user.keyboard('{ArrowDown}');
  expect(screen.queryByRole('option', { name: 'B' })).not.toBeInTheDocument();
  expect(within(cell('attributes')).getByText('A')).toBeVisible();
  await user.keyboard('{Backspace}');
  expect(within(cell('attributes')).queryByText('A')).not.toBeInTheDocument();
});

async function expectTagOptions(user: User, row: typeof ROW, absent?: typeof ROW) {
  for (const tag of ['treeTag', 'stemTag'] as const) {
    await user.click(within(cell(tag)).getByRole('combobox'));
    expect(await screen.findByRole('option', { name: row[tag] })).toBeVisible();
    if (absent && absent[tag] !== row[tag]) expect.soft(screen.queryByRole('option', { name: absent[tag] })).not.toBeInTheDocument();
  }
}

async function replaceEditText(user: User, input: HTMLElement, text: string) {
  await user.clear(input);
  await user.type(input, text);
}

async function enterDbh(user: User, value: string, id = ROW.id) {
  await replaceEditText(user, within(cell('measuredDBH', id)).getByRole('textbox', { name: 'edit measurements input' }), value);
}

async function enableInfiniteScroll(user: User) {
  await screen.findByTestId('custom-grid-pagination');
  await waitFor(() => expect(gridReads()).toHaveLength(1));
  if (vi.isFakeTimers()) await advanceTime(TWO_FRAMES_MS);
  else
    await act(async () => {
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
  fireEvent.keyDown(screen.getByRole('combobox', { name: /rows per page/i }), { key: 'ArrowDown' });
  await user.click(await screen.findByRole('option', { name: 'Infinite scroll' }));
  await waitFor(() => expect(gridReads().some(read => infiniteRead(read.url))).toBe(true));
}

it.each(['ready', 'both tags held', 'tree held', 'empty', 'species last'])('2a regression: preserves exact species intent with %s choices', async scenario => {
  const user = userEvent.setup();
  const tags = deferredResponse(json([]));
  overrideResponses(url => {
    if (url.startsWith(SPECIES)) return json(scenario === 'empty' ? [] : [{ speciesCode: 'ACRU' }, { speciesCode: 'QURU' }]);
    const response = tagResponse(url);
    const held = scenario === 'both tags held' || (scenario === 'tree held' && url.includes('/trees/'));
    return response && held ? tags.promise.then(() => response) : response;
  });
  render(<Grid />);
  if (scenario === 'species last') {
    await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
    await user.click(screen.getByRole('button', { name: VIEW_DATA_TEXT.hideEmptyColumns }));
    await user.click(screen.getByRole('button', { name: VIEW_DATA_TEXT.columnsButton }));
    for (const field of ['quadratName', 'stemLocalX', 'stemLocalY', 'measuredDBH', 'measuredHOM', 'measurementDate', 'attributes']) {
      const checkbox = document.querySelector<HTMLInputElement>(`input[name="${field}"]`)!;
      if (checkbox.checked) await user.click(checkbox);
    }
    await user.keyboard('{Escape}');
  }
  const input = await openSpeciesEditor(user);
  if (scenario === 'species last') {
    const inputs = cell('speciesCode').parentElement!.querySelectorAll('input');
    const fields = Array.from(inputs, editor => editor.closest<HTMLElement>('[data-field]')?.dataset.field);
    expect(fields).toEqual(['treeTag', 'stemTag', 'speciesCode']);
  }
  expect(tagReads()).toEqual([1, 1]);
  expect(requests.filter(({ url }) => url.startsWith(SPECIES))).toHaveLength(1);
  await user.clear(input);
  await user.type(input, 'QURU');
  expect(document.activeElement).toBe(input);
  expect(input).toHaveValue('QURU');
  await user.tab();

  const empty = scenario === 'empty';
  if (empty) {
    await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
    expect(posted(PREVIEW)).toHaveLength(0);
  } else {
    if (scenario === 'species last') await user.click(await screen.findByRole('button', { name: 'Save Changes' }));
    else await saveChanges(user);
    expect(await screen.findByRole('dialog', { name: /Review changes.*Measurement #501/ })).toBeVisible();
    expect(screen.getByTestId('edit-preview-field-SpeciesCode')).toHaveTextContent('QURU');
    expect(previewBodies()).toEqual([expect.objectContaining({ targetID: ROW.coreMeasurementID, newRow: { SpeciesCode: 'QURU' } })]);
    expect(posted(APPLY)).toHaveLength(0);
    if (scenario !== 'tree held') return;
    await user.click(screen.getByTestId('edit-preview-apply'));
  }
  expect(await expectRecords(1)).toMatchObject({
    outcome: empty ? 'blocked' : 'success',
    write: empty ? 'none' : 'confirmed',
    observations: { lookupAtIntent: empty ? 'empty' : 'ready', lookupProvenanceAtSave: 'current' }
  });
  await act(async () => tags.resolve(json([])));
  expect(records).toHaveLength(1);
});

it('rechecks a stale bound choice at confirmation and restores the whole row', async () => {
  const update = deferredResponse(json(options));
  const { user } = renderGrid();
  await selectSpecies(user, await openSpeciesEditor(user));
  await user.type(within(cell('treeTag')).getByRole('combobox'), 'X');
  const confirm = await openSaveConfirmation(user);
  overrideResponses(url => (url.startsWith(SPECIES) ? update.promise : undefined));
  await act(async () => {
    void mutate(key => Array.isArray(key) && key[0] === 'select:species');
  });
  expect(requests.filter(({ url }) => url.startsWith(SPECIES))).toHaveLength(2);
  await user.click(confirm);
  expect(await screen.findByText('Keep your edit and try again when species choices are available.')).toBeVisible();
  expect(posted(PREVIEW)).toHaveLength(0);
  expect(within(cell('speciesCode')).getByRole('combobox')).toHaveValue('QURU');
  expect(within(cell('treeTag')).getByRole('combobox')).toHaveValue(`${ROW.treeTag}X`);
  expect(await expectRecords(1)).toMatchObject({ outcome: 'blocked', write: 'none' });
  await act(async () => update.resolve(json(options)));
  expect(posted(PREVIEW)).toHaveLength(0);
  await saveChanges(user);
  await screen.findByTestId('edit-preview-apply');
  expect(JSON.parse(String(posted(PREVIEW)[0].init?.body)).newRow).toEqual({ SpeciesCode: 'QURU', TreeTag: `${ROW.treeTag}X` });
});

it('routes an explicit species clear through the invalid-clear policy without a sibling write', async () => {
  const { user } = renderGrid();
  await user.clear(await openSpeciesEditor(user));
  await user.type(within(cell('treeTag')).getByRole('combobox'), 'X');
  await saveChanges(user);
  expect(await screen.findByText('Field "SpeciesCode" cannot be cleared')).toBeVisible();
  expect(within(cell('speciesCode')).getByRole('combobox')).toHaveValue('');
  expect(within(cell('treeTag')).getByRole('combobox')).toHaveValue(`${ROW.treeTag}X`);
  expect(posted(PREVIEW)).toHaveLength(0);
  expect(await expectRecords(1)).toMatchObject({ outcome: 'blocked', write: 'none' });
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
  await user.type(input, 'quru');
  expect(document.activeElement).toBe(input);
  expect(input).toHaveValue('quru');
  await user.tab();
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
      observations: { previewAffectedCount: 4, appliedAffectedCount: 4, returnedRowCount: 1, selected: false, speciesInDiff: true },
      requests: [
        { operation: 'preview', status: 200 },
        { operation: 'apply', status: 200 },
        { operation: 'validation', status: 200 },
        { operation: 'grid', status: 200 }
      ]
    });
  }
});

it.each([
  ['treeTag', 'TreeTag', '0179', 'trees', null],
  ['stemTag', 'StemTag', '179', 'stems', null],
  ['speciesCode', 'SpeciesCode', 'QURU', null, null],
  ['measuredDBH', 'MeasuredDBH', '15', null, null],
  ['attributes', 'Attributes', 'A;B', null, null],
  ['treeTag', 'TreeTag', ROW.treeTag + ' ', null, 'normalized'],
  ['treeTag', 'TreeTag', TAG_EDIT.to, null, 'renewed 409']
] as const)('refreshes only affected tag choices on demand after applying and undoing %s %s → %s', async (field, canonical, value, affected, dbhOnly) => {
  const renewed = dbhOnly === 'renewed 409';
  const change = { field: canonical, from: ROW[field], to: field === 'measuredDBH' ? Number(value) : value };
  const dbh = { field: 'MeasuredDBH', from: ROW.measuredDBH, to: 13 };
  const plan = { ...PLAN, fieldChanges: dbhOnly ? [dbh] : [change], speciesCorrection: field === 'speciesCode' ? PLAN.speciesCorrection : undefined };
  const freshPlan = { ...plan, maxSeverity: 'info', planHash: 'b'.repeat(64) };
  overrideResponses(url => {
    if (field === 'measuredDBH' && url.startsWith(SPECIES)) return json([], 503);
    if (url.startsWith('/api/fetchall/attributes/')) return json([{ Code: 'A', Description: 'Example code', Status: 'active' }, { Code: 'B' }]);
    if (url === PREVIEW) return editResponse(url, renewed ? { ...plan, fieldChanges: [change, dbh] } : dbhOnly ? freshPlan : plan);
    if (url === APPLY) {
      if (renewed && posted(APPLY).length === 1) {
        stored = { ...stored, treeTag: TAG_EDIT.to };
        return editResponse(url, { freshPlan }, 409);
      }
      writes++;
      stored = dbhOnly ? { ...stored, measuredDBH: dbh.to } : { ...stored, [field]: change.to };
      return editResponse(APPLY, APPLIED);
    }
    if (url === '/api/edits/revert') {
      stored = { ...ROW, treeTag: renewed ? TAG_EDIT.to : ROW.treeTag };
      return editResponse(url, APPLIED);
    }
    return tagResponse(url, renewed ? [stored, ROW] : [stored]);
  });
  const { user } = renderGrid({ dedupingInterval: 1500 });
  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  expect(tagReads()).toEqual([1, 1]);
  const codeChip = within(cell('attributes')).getByText('A');
  await user.hover(codeChip);
  expect(await screen.findByRole('tooltip')).toHaveTextContent(/Description: Example code.*Status: active/);
  await user.unhover(codeChip);

  await user.dblClick(cell(field));
  if (field === 'measuredDBH') expect(await screen.findByText('Could not load species choices.')).toBeVisible();
  const input = cell(field).querySelector('input')!;
  if (field === 'attributes') {
    await user.click(input);
    await user.click(await screen.findByRole('option', { name: 'B' }));
  } else await replaceEditText(user, input, value);
  if (dbhOnly) await enterDbh(user, String(dbh.to));
  if (field === 'measuredDBH' || dbhOnly) await act(async () => user.tab());
  await saveChanges(user);
  expect(JSON.parse(String(posted(PREVIEW)[0].init?.body)).newRow).toEqual({ [canonical]: change.to, ...(dbhOnly ? { MeasuredDBH: dbh.to } : {}) });
  if (dbhOnly !== 'normalized') await user.click(await screen.findByTestId('edit-preview-apply'));
  if (renewed) {
    await screen.findByTestId('edit-preview-refreshed-banner');
    await user.click(screen.getByTestId('edit-preview-apply'));
  }
  const undo = await screen.findByRole('button', { name: 'Undo' });
  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  expect(tagReads(), 'Apply must not download either tag list').toEqual([1, 1]);

  for (const stage of ['Apply', 'Undo']) {
    if (stage === 'Undo') {
      const beforeUndo = tagReads();
      await user.click(undo);
      await screen.findByText('Edit reverted');
      expect(tagReads(), 'Undo must not download either tag list').toEqual(beforeUndo);
    }
    await user.dblClick(cell('treeTag'));
    await expectTagOptions(user, renewed ? ROW : stored, renewed ? { ...ROW, treeTag: TAG_EDIT.to } : undefined);
    await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.cancelRow }));
    const refreshed = stage === 'Apply' ? 2 : 3;
    expect.soft(tagReads(), `tag reads after ${stage} and focus`).toEqual([affected === 'trees' ? refreshed : 1, affected === 'stems' ? refreshed : 1]);
  }
  expect(posted(APPLY).map(({ init }) => JSON.parse(String(init?.body)).planHash)).toEqual(
    renewed ? [plan.planHash, freshPlan.planHash] : [dbhOnly ? freshPlan.planHash : plan.planHash]
  );
  expect(posted('/api/edits/revert')).toHaveLength(1);
  expect(requests.filter(({ url }) => url.startsWith('/api/fetchall/attributes/'))).toHaveLength(1);
});

it.each(['create', 'delete'])('refreshes both tag lists only on demand after confirmed %s', async mutation => {
  const creating = mutation === 'create';
  const endpoint = `/api/fixeddata/measurementssummary/${scope.site.schemaName}/coreMeasurementID`;
  const other = { ...ROW, id: 2, coreMeasurementID: 502, treeTag: '0179', stemTag: '002' };
  overrideResponses(url => {
    if (url === endpoint) {
      writes++;
      return creating
        ? json({ message: 'Insert successful', createdIDs: { measurementssummary: other.coreMeasurementID } })
        : json({ message: 'Delete successful' });
    }
    const hasOther = creating ? writes > 0 : writes === 0;
    const tags = hasOther ? [ROW, other] : [ROW];
    const rows = creating && !writes ? [ROW, { ...other, isNew: true }] : tags;
    if (url.startsWith(FILTER)) return json({ output: rows, totalCount: rows.length });
    return tagResponse(url, tags);
  });
  const { user } = renderGrid({ dedupingInterval: 1500 });
  await waitFor(() => expect(cell('treeTag', other.id)).toBeInTheDocument());
  expect(tagReads()).toEqual([1, 1]);
  if (creating) {
    await user.dblClick(cell('measuredDBH', other.id));
    await enterDbh(user, '15', other.id);
    await saveChanges(user);
  } else {
    await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.detailsFor(other.treeTag, other.stemTag) }));
    await user.click(await screen.findByRole('button', { name: VIEW_DATA_TEXT.deleteMeasurement }));
    await user.click(await screen.findByRole('button', { name: VIEW_DATA_TEXT.deleteConfirm }));
  }
  expect(await screen.findByText(creating ? NEW_ROW_ADDED_MESSAGE : ROW_DELETED_MESSAGE)).toBeVisible();
  expect(posted(endpoint)).toHaveLength(1);
  expect(posted(endpoint)[0].init?.method).toBe(creating ? 'POST' : 'DELETE');
  expect(JSON.parse(String(posted(endpoint)[0].init?.body)).newRow).toMatchObject({ coreMeasurementID: other.coreMeasurementID });
  expect(tagReads()).toEqual([1, 1]);
  await user.dblClick(cell('treeTag'));
  await expectTagOptions(user, creating ? other : ROW, creating ? undefined : other);
  expect(tagReads()).toEqual([2, 2]);
});

it.each([200, 503])('reloads an evicted tag list once when focused during a held %i response', async status => {
  const held = deferredResponse(json([]));
  let treeReads = 0;
  overrideResponses(url => {
    if (url.startsWith('/api/fetchall/trees/')) return ++treeReads === 2 ? held.promise : tagResponse(url);
    if (url === PREVIEW) return editResponse(url, { ...PLAN, fieldChanges: [TAG_EDIT], speciesCorrection: undefined });
    if (url === APPLY) {
      stored = { ...stored, treeTag: TAG_EDIT.to };
      return editResponse(APPLY, APPLIED);
    }
  });
  const { user } = renderGrid({ dedupingInterval: 1500 });
  await user.click(await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow }));
  expect(treeReads).toBe(1);
  await replaceEditText(user, await within(cell('treeTag')).findByRole('combobox'), '0179');
  await act(async () => {
    void mutate(key => Array.isArray(key) && key[0] === 'select:trees');
  });
  expect(treeReads).toBe(2);
  await saveChanges(user);
  await user.click(await screen.findByTestId('edit-preview-apply'));
  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  expect(treeReads).toBe(2);

  await user.click(await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow }));
  await user.click(await within(cell('treeTag')).findByRole('combobox'));
  expect(treeReads).toBe(2);
  await act(async () => held.resolve(json([{ TreeTag: 'obsolete', CensusID: ROW.censusID }], status)));
  expect(await screen.findByRole('option', { name: '0179' })).toBeVisible();
  expect(screen.queryByRole('option', { name: 'obsolete' })).not.toBeInTheDocument();
  expect(screen.queryByText('Could not load tree tag choices.')).not.toBeInTheDocument();
  expect(treeReads).toBe(3);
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

it('records a confirmed mixed-field write with a failed save validation read', async () => {
  const user = userEvent.setup();
  const normal = respond;
  respond = url => {
    if (writes && url.startsWith(VALIDATION)) return json({}, 503);
    if (url === PREVIEW) return editResponse(PREVIEW, { ...PLAN, maxSeverity: 'info' });
    if (url === APPLY) {
      writes++;
      stored = { ...stored, treeTag: '010203X', speciesCode: 'QURU' };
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
    observations: { speciesInDiff: true }
  });
  expect(record.requests).toEqual(expect.arrayContaining([expect.objectContaining({ operation: 'validation', status: 503 })]));
  expect(JSON.parse(String(posted(PREVIEW)[0].init?.body)).newRow).toEqual({ SpeciesCode: 'QURU', TreeTag: '010203X' });
  expect(record.observations.lostInput).not.toBe(true);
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
  await enableInfiniteScroll(user);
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
  overrideResponses(url => (url === PREVIEW ? editResponse(PREVIEW, TAG_PLAN) : tagResponse(url)));
  render(<Grid dedupingInterval={1500} />);
  await selectSpecies(user, await openSpeciesEditor(user));
  expect(tagReads()).toEqual([1, 1]);
  await replaceEditText(user, within(cell('treeTag')).getByRole('combobox'), TAG_EDIT.to);
  await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
  await user.click(await screen.findByRole('button', { name: 'Cancel' }));
  expect(await expectRecords(1)).toMatchObject({ outcome: 'cancelled', write: 'none' });
  expect(posted(PREVIEW)).toHaveLength(0);
  await waitFor(() => expect(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow })).toBeInTheDocument());
  await saveChanges(user);
  await user.click(await screen.findByTestId('edit-preview-cancel'));
  expect(await expectRecords(2)).toMatchObject({ outcome: 'cancelled', write: 'none' });
  await waitFor(() => expect(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow })).toBeInTheDocument());
  await expectTagOptions(user, ROW);
  expect(tagReads()).toEqual([1, 1]);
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
  scope.census = { plotID: 1, plotCensusNumber: censusID, censusIDs: [censusID], dateRanges: [{ censusID: censusID }] };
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
  const apply = deferredResponse(editResponse(APPLY, {}, 503));
  const other = { ...ROW, censusID: 2, treeTag: 'census-two' };
  overrideResponses(url => {
    if (url === APPLY) return apply.promise;
    if (url === PREVIEW) return editResponse(PREVIEW, TAG_PLAN);
    if (url.endsWith('&censusID=2')) return tagResponse(url, [other]);
    if (url.startsWith(FILTER) && url.endsWith('/1/2')) return json({ output: [other], totalCount: 1 });
    return tagResponse(url);
  });
  const { rerender } = render(<Grid dedupingInterval={1500} />);
  await selectSpecies(user, await openSpeciesEditor(user));
  expect(tagReads()).toEqual([1, 1]);
  await replaceEditText(user, within(cell('treeTag')).getByRole('combobox'), TAG_EDIT.to);
  await saveChanges(user);
  await user.click(await screen.findByTestId('edit-preview-apply'));
  await waitFor(() => expect(posted(APPLY)).toHaveLength(1));
  switchCensus(other.censusID);
  rerender(<Grid dedupingInterval={1500} />);
  await waitFor(() => expect(cell('treeTag')).toHaveTextContent(other.treeTag));
  expect(tagReads(2)).toEqual([1, 1]);
  expect(records).toHaveLength(0);
  stored = { ...ROW, treeTag: TAG_EDIT.to, speciesCode: 'QURU' };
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
  expect(tagReads()).toEqual([1, 1]);
  for (const row of [other, stored]) {
    switchCensus(row.censusID);
    rerender(<Grid dedupingInterval={1500} />);
    await waitFor(() => expect(cell('treeTag')).toHaveTextContent(row.treeTag));
    await user.dblClick(cell('treeTag'));
    await expectTagOptions(user, row);
    expect(tagReads(row.censusID)).toEqual(row === other ? [1, 1] : [2, 1]);
  }
});

it('keeps current site provenance when B publishes after A → B → A and reuses A across censuses', async () => {
  const user = userEvent.setup();
  const lateB = deferredResponse(json([]));
  const normal = respond;
  const firstSite = scope.site;
  const speciesReads = () => requests.filter(request => request.url.startsWith(SPECIES));
  respond = url => (url.startsWith(SPECIES) && url.includes('schema=testscope_b') ? lateB.promise : normal(url));
  const { rerender } = render(<Grid />);
  await waitFor(() => expect(speciesReads()).toHaveLength(1));
  switchCensus(2);
  rerender(<Grid />);
  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  expect(speciesReads()).toHaveLength(1);
  scope.site = { ...firstSite, schemaName: 'testscope_b' };
  rerender(<Grid />);
  await waitFor(() => expect(speciesReads()).toHaveLength(2));
  scope.site = firstSite;
  rerender(<Grid />);
  const input = await openSpeciesEditor(user);
  await user.type(input, 'X');
  await act(async () => lateB.resolve(json([{ SpeciesCode: 'ACRUX' }])));
  await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
  expect(await expectRecords(1)).toMatchObject({
    outcome: 'blocked',
    write: 'none',
    observations: { lookupProvenanceAtIntent: 'current', lookupProvenanceAtSave: 'current', lookupAtSave: 'ready' }
  });
  expect(input).toHaveValue('ACRUX');
  expect(speciesReads()).toHaveLength(2);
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

it.each(['click', 'Enter'] as const)('records explicit restoration via %s after typing a different species', async gesture => {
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
    await user.keyboard('{ArrowDown}');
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
  await expectRecords(4);
  expectSaveAt(3, retryAt);
  expect(records[3]).toMatchObject({
    outcome: 'failed',
    write: 'none',
    marks: { confirm: confirmedAt - retryAt }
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
  expect(records[3].requests).toMatchObject([
    { operation: 'preview', status: 503 },
    { operation: 'validation', status: 200 },
    { operation: 'grid', status: 200 }
  ]);
});

it.each(['initial automatic', 'renewed 409'])('records already-current when the %s applied plan changes DBH only', async path => {
  const user = userEvent.setup();
  const normal = respond;
  const renewed = path === 'renewed 409';
  const dbhChange = { field: 'MeasuredDBH', from: ROW.measuredDBH, to: 13 };
  const dbhOnly = { ...PLAN, fieldChanges: [dbhChange], maxSeverity: 'info', speciesCorrection: undefined, planHash: 'b'.repeat(64) };
  respond = url => {
    if (url === PREVIEW) {
      if (!renewed) stored = { ...stored, speciesCode: 'QURU' };
      return editResponse(url, renewed ? { ...PLAN, fieldChanges: [...PLAN.fieldChanges, dbhChange] } : dbhOnly);
    }
    if (url === APPLY) {
      if (renewed && posted(APPLY).length === 1) {
        stored = { ...stored, speciesCode: 'QURU' };
        return editResponse(url, { freshPlan: dbhOnly }, 409);
      }
      writes++;
      stored = { ...stored, measuredDBH: dbhChange.to };
      return editResponse(url, APPLIED);
    }
    return normal(url);
  };
  render(<Grid />);
  await selectSpecies(user, await openSpeciesEditor(user));
  await enterDbh(user, '13');
  await user.keyboard('{Enter}');
  await saveChanges(user);
  if (renewed) {
    await user.click(await screen.findByTestId('edit-preview-apply'));
    await screen.findByTestId('edit-preview-refreshed-banner');
    await user.click(screen.getByTestId('edit-preview-apply'));
  }
  const record = await expectRecords(1);
  expect(posted(PREVIEW).map(({ init }) => JSON.parse(String(init?.body)).newRow)).toEqual([{ SpeciesCode: 'QURU', MeasuredDBH: 13 }]);
  expect(posted(APPLY).map(({ init }) => JSON.parse(String(init?.body)).planHash)).toEqual(renewed ? [PLAN.planHash, dbhOnly.planHash] : [dbhOnly.planHash]);
  expect(record.requests.map(({ operation, status }) => [operation, status])).toEqual([
    ['preview', 200],
    ...(renewed ? [['apply', 409]] : []),
    ['apply', 200],
    ['validation', 200],
    ['grid', 200]
  ]);
  expect(writes).toBe(1);
  expect(record).toMatchObject({ write: 'confirmed', observations: { speciesInDiff: true } });
  expect(record.outcome, 'a DBH-only acknowledged plan must never count as a species write').toBe('already-current');
});

it.each(['confirmation Cancel', 'negative DBH'])('records explicit restoration of a retained replacement after %s', async exit => {
  const user = useTestClock();
  render(<Grid />);
  await selectSpecies(user, await openSpeciesEditor(user));
  const blocked = exit === 'negative DBH';
  if (blocked) {
    await enterDbh(user, '-1');
    await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
    await screen.findByText(/fix the highlighted invalid value/);
  } else {
    await openSaveConfirmation(user);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
  }
  const previous = await expectRecords(1);
  expect(previous).toMatchObject({ outcome: blocked ? 'blocked' : 'cancelled', write: 'none' });
  const snapshot = structuredClone(previous);
  if (blocked) await enterDbh(user, String(ROW.measuredDBH));
  const input = within(cell('speciesCode')).getByRole<HTMLInputElement>('combobox');
  expect(input).toHaveValue('QURU');
  await selectSpecies(user, input, ROW.speciesCode);
  expect(input).toHaveValue(ROW.speciesCode);
  await advanceTime(TWO_FRAMES_MS);
  expect(records).toEqual([snapshot]);
  await saveChanges(user);
  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  await advanceTime(TWO_FRAMES_MS);
  expect(posted(PREVIEW)).toHaveLength(0);
  expect(posted(APPLY)).toHaveLength(0);
  expect(
    records.map(record => record.outcome),
    'selecting the original from a retained draft should produce one fresh attempt'
  ).toEqual([snapshot.outcome, 'unchanged']);
  expect(records[0]).toEqual(snapshot);
  expect(records[1].id).not.toBe(snapshot.id);
  expect(records[1]).toMatchObject({ write: 'none', observations: { restoredOriginal: true, speciesInDiff: false } });
  expect(records[1].observations.lostInput).not.toBe(true);
  await advanceTime(HUMAN_PAUSE_MS);
  expect(records).toHaveLength(2);
});

it.each([
  ['Delete', 'row Cancel'],
  ['Backspace', 'blocked Save'],
  ['Delete', 'confirmation Cancel'],
  ['Backspace', 'row Cancel after typing']
])('starts a species attempt on view-mode %s through %s', async (key, exit) => {
  const user = useTestClock();
  const emittedAt: number[] = [];
  vi.stubGlobal('__forestGeoLocalTiming', {
    full: true,
    emit(record: InteractionRecord) {
      emittedAt.push(performance.now());
      records.push(record);
    }
  });
  render(<Grid />);
  await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  const speciesCell = cell('speciesCode');
  await user.click(speciesCell);
  expect(speciesCell).toHaveFocus();
  const keyAt = performance.now();
  await user.keyboard(`{${key}}`);
  const input = await within(speciesCell).findByRole('combobox');
  expect(input).toHaveValue('');
  await advanceTime(TWO_FRAMES_MS);
  if (exit === 'row Cancel after typing') await user.type(input, 'Q');
  expect(records).toHaveLength(0);
  if (exit === 'blocked Save') {
    await enterDbh(user, '-1');
    await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow }));
    await screen.findByText(/fix the highlighted invalid value/);
  } else if (exit === 'confirmation Cancel') {
    await openSaveConfirmation(user);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.saveRow });
  } else {
    await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.cancelRow }));
    await screen.findByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  }
  expect(posted(PREVIEW)).toHaveLength(0);
  expect(posted(APPLY)).toHaveLength(0);
  expect(
    records.map(record => record.outcome),
    'the actual keyboard clear should produce one terminal record'
  ).toEqual([exit === 'blocked Save' ? 'blocked' : 'cancelled']);
  expect(records[0]).toMatchObject({ write: 'none', requests: [] });
  expect(records[0].elapsedMs, 'the attempt must start at the view-mode key, even when typing follows').toBe(emittedAt[0] - keyAt);
  await advanceTime(HUMAN_PAUSE_MS);
  expect(records).toHaveLength(1);
});

it('ignores a keyboard clear of another field and a species clear refused while a different row is editing', async () => {
  const user = useTestClock();
  const normal = respond;
  const other = { ...ROW, id: 2, coreMeasurementID: 502, treeTag: '010204' };
  respond = url => (url.startsWith(FILTER) ? json({ output: [ROW, other], totalCount: 2 }) : normal(url));
  render(<Grid />);
  await screen.findAllByRole('menuitem', { name: VIEW_DATA_TEXT.editRow });
  await user.click(cell('measuredDBH'));
  await user.keyboard('{Delete}');
  expect(await within(cell('measuredDBH')).findByRole('textbox', { name: 'edit measurements input' })).toBeVisible();
  const refused = cell('speciesCode', other.id);
  await user.click(refused);
  expect(refused).toHaveFocus();
  await user.keyboard('{Backspace}');
  expect(within(refused).queryByRole('combobox')).not.toBeInTheDocument();
  await user.click(screen.getByRole('menuitem', { name: VIEW_DATA_TEXT.cancelRow }));
  await advanceTime(HUMAN_PAUSE_MS);
  expect(records).toHaveLength(0);
  expect(posted(PREVIEW)).toHaveLength(0);
  expect(posted(APPLY)).toHaveLength(0);
});

it.each([
  { endpoint: PREVIEW, infinite: false },
  { endpoint: APPLY, infinite: false },
  { endpoint: PREVIEW, infinite: true },
  { endpoint: APPLY, infinite: true }
])('settles a rejected $endpoint after owned reads (infinite=$infinite)', async ({ endpoint, infinite }) => {
  const user = useTestClock();
  const normal = respond;
  const rejected = deferredResponse();
  const validation = deferredResponse();
  const grid = deferredResponse();
  let rejecting = false;
  respond = url => {
    if (url === endpoint) return rejected.promise;
    if (url === PREVIEW) return editResponse(PREVIEW, TAG_PLAN);
    if (rejecting && url.startsWith(VALIDATION)) return validation.promise;
    if (rejecting && url.startsWith(FILTER) && !infiniteRead(url)) return grid.promise;
    return tagResponse(url) ?? normal(url);
  };
  render(<Grid infinite={infinite} dedupingInterval={1500} />);
  if (infinite) await enableInfiniteScroll(user);
  await selectSpecies(user, await openSpeciesEditor(user));
  expect(tagReads()).toEqual([1, 1]);
  if (endpoint === APPLY) await replaceEditText(user, within(cell('treeTag')).getByRole('combobox'), TAG_EDIT.to);
  const priorGridReads = gridReads().length;
  const validationReads = () => requests.filter(request => request.url.startsWith(VALIDATION));
  const priorValidationReads = validationReads().length;
  const save = await openSaveConfirmation(user);
  const confirmAt = performance.now();
  await user.click(save);
  if (endpoint === APPLY) await user.click(await screen.findByTestId('edit-preview-apply'));
  expect(posted(endpoint)).toHaveLength(1);
  expect(records).toHaveLength(0);
  await advanceTime(TWO_FRAMES_MS);
  const failedAt = performance.now();
  rejecting = true;
  await act(async () => rejected.resolve(editResponse(endpoint, {}, 503)));
  await waitFor(() => expect(validationReads()).toHaveLength(priorValidationReads + 1));
  expect(await within(cell('speciesCode')).findByRole('combobox')).toHaveValue('QURU');
  expect.soft(records, 'failure should stay pending while its validation is held').toHaveLength(0);
  await advanceTime(TWO_FRAMES_MS);
  const validationAt = performance.now();
  await act(async () => validation.resolve(json({ failed: [] })));
  await waitFor(() =>
    expect(
      gridReads()
        .slice(priorGridReads)
        .map(({ url }) => infiniteRead(url))
    ).toEqual([false])
  );
  if (!infinite) expect.soft(records, 'the failed paginated save should also wait for its own SWR read').toHaveLength(0);
  await advanceTime(TWO_FRAMES_MS);
  const gridAt = performance.now();
  const releaseGrid = () => act(async () => grid.resolve(json({ output: [stored], totalCount: 1 })));
  if (!infinite) await releaseGrid();
  const record = await expectRecords(1);
  if (infinite) await releaseGrid();
  expect(record).toMatchObject({ outcome: 'failed', write: endpoint === APPLY ? 'unknown' : 'none', refreshStrategy: infinite ? 'infinite' : 'paginated' });
  const failureMark = record.marks.confirm! + failedAt - confirmAt;
  expect.soft(record.marks, 'mark the actual failure time').toHaveProperty('failed', failureMark);
  expect
    .soft(record.marks.settled, 'settle after the last applicable owned read')
    .toBeGreaterThanOrEqual(failureMark + (infinite ? validationAt : gridAt) - failedAt);
  expect
    .soft(record.requests)
    .toMatchObject([
      { operation: 'preview', status: endpoint === PREVIEW ? 503 : 200 },
      ...(endpoint === APPLY ? [{ operation: 'apply', status: 503 }] : []),
      { operation: 'validation', status: 200 },
      ...(infinite ? [] : [{ operation: 'grid', status: 200 }])
    ]);
  expect(posted(PREVIEW)).toHaveLength(1);
  expect(posted(APPLY)).toHaveLength(endpoint === APPLY ? 1 : 0);
  expect(writes).toBe(0);
  await advanceTime(HUMAN_PAUSE_MS);
  expect(records).toHaveLength(1);
  expect(validationReads()).toHaveLength(priorValidationReads + 1);
  expect(gridReads()).toHaveLength(priorGridReads + 1);
  if (endpoint === APPLY) {
    await expectTagOptions(user, ROW);
    expect(tagReads()).toEqual([1, 1]);
  }
});

it('settles a replaced SWR read and completes its replacement even when frame cancellation throws', async () => {
  const user = useTestClock();
  const normal = respond;
  const owned = deferredResponse();
  let postWriteReads = 0;
  respond = url => {
    if (writes && url.startsWith(FILTER) && ++postWriteReads === 1) return owned.promise;
    return normal(url);
  };
  render(<Grid />);
  await user.click(await beginReview(user));
  await waitFor(() => expect(postWriteReads).toBe(1));
  await advanceTime(TWO_FRAMES_MS);
  await act(async () => owned.resolve(json({ output: [stored], totalCount: 1 })));
  expect(records, 'the owned SWR result is awaiting frame observation').toHaveLength(0);
  const cancelFrame = vi.spyOn(window, 'cancelAnimationFrame').mockImplementationOnce(() => {
    throw new Error('injected grid frame cancellation fault');
  });
  try {
    stored = { ...stored, measuredDBH: 14 };
    await act(() => mutate(key => Array.isArray(key) && key[0] === 'grid:measurementssummary', undefined, { revalidate: true }));
    expect(cancelFrame).toHaveBeenCalled();
  } finally {
    cancelFrame.mockRestore();
  }
  await advanceTime(TWO_FRAMES_MS);
  expect.soft(postWriteReads, 'replacement must reach HTTP despite the cancellation fault').toBe(2);
  expect.soft(cell('measuredDBH'), 'replacement data must reach the real grid').toHaveTextContent('14');
  expect.soft(records).toMatchObject([{ outcome: 'superseded', write: 'confirmed' }]);
  await advanceTime(HUMAN_PAUSE_MS);
  expect(
    records.map(record => record.outcome),
    'a stale read observer must not replace or duplicate settlement'
  ).toEqual(['superseded']);
  expect(writes).toBe(1);
});

it.each(['Enter', 'Tab'])('selects the highlighted Tree Tag with %s and keeps unrelated choices out on Tab', async key => {
  overrideResponses(url => (url.startsWith('/api/fetchall/trees/') ? tagResponse(url, [ROW, { ...ROW, treeTag: '045678' }]) : undefined));
  const { user } = renderGrid();
  await user.dblClick(await screen.findByRole('gridcell', { name: ROW.treeTag }));
  const input = await within(cell('treeTag')).findByRole('combobox');
  expect(input).toHaveValue(ROW.treeTag);
  await replaceEditText(user, input, '045');
  const option = await screen.findByRole('option', { name: '045678' });
  expect(within(screen.getByRole('listbox')).getAllByRole('option')).toEqual([option]);
  await user.keyboard('{ArrowDown}');
  expect(input).toHaveAttribute('aria-activedescendant', option.id);
  expect(input).toHaveValue('045');
  if (key === 'Enter') await user.keyboard('{Enter}');
  else fireEvent.keyDown(input, { key });
  expect(within(cell('treeTag')).getByRole('combobox'), `${key} selects the highlighted tree tag`).toHaveValue('045678');
  if (key === 'Tab') {
    expect(screen.queryByRole('option', { name: ROW.treeTag }), 'Tab should keep unrelated suggestions out of the list').not.toBeInTheDocument();
    return;
  }
  expect(within(cell('stemTag')).getByRole('combobox'), 'Enter advances focus to Stem Tag').toHaveFocus();
  await user.click(input);
  fireEvent.input(input, { target: { value: '100021A' } });
  expect(screen.queryAllByRole('option')).toHaveLength(0);
  fireEvent.keyDown(input, { key: 'Tab' });
  expect(screen.queryAllByRole('option').map(option => option.textContent)).toEqual([]);
});
