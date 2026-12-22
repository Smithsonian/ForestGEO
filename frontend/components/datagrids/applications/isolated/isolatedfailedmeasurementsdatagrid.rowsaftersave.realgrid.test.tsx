import { setImmediate } from 'node:timers/promises';
import React from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mutate, SWRConfig } from 'swr';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalizationProvider } from '@mui/x-date-pickers';
import { AdapterMoment } from '@mui/x-date-pickers/AdapterMoment';
import MapperFactory from '@/config/datamapper';
import { ROW_UPDATED_MESSAGE } from '@/components/datagrids/rowmutationmessages';
import { GRID_REFRESH_FAILED_MESSAGE } from '@/components/datagrids/isolateddatagridcommons';
import ailogger from '@/ailogger';
import { invalidateChoices } from '@/lib/query/selectOptions';
import IsolatedFailedMeasurementsDataGrid from './isolatedfailedmeasurementsdatagrid';

// Issue #514: after a save that promotes one failed row, the Fix Failed Rows grid must
// show exactly the rows the server still lists. A row keyed by its page index (GenericMapper
// assigns id = index + 1 to a row without one) hands its id to a different row once the
// refetched set drops the promoted row. Only fetch is faked; the grid, SWR cache, mapper
// and invalidation fan-out are the real ones the modal runs with in the app.

const mocks = vi.hoisted(() => {
  // The commons grid reads this flag at module evaluation time; keeping every column
  // mounted makes the real MUI cells queryable under jsdom.
  const originalE2ETesting = process.env.NEXT_PUBLIC_E2E_TESTING;
  process.env.NEXT_PUBLIC_E2E_TESTING = 'true';
  return { triggerRefresh: vi.fn(), originalE2ETesting };
});

const PLOT_ID = 48;
const CENSUS_ID = 71;
const VALID_SPECIES_CODE = 'DEMO26';
const INVALID_SPECIES_CODE = 'TYPO26';
const VALID_QUADRAT = 'Q0101';
const VALID_CODE = 'M';
const INVALID_SPECIES_REASON = 'SpCode invalid';
const EDIT_OPERATION_ID = 51401;
const SPECIES_COMBOBOX_INDEX = 2;
const SPECIES_SUGGESTION_WAIT_MS = 5000;
const SAVE_SETTLE_WAIT_MS = 5000;
const STATUS_OK = 200;
const STATUS_INTERNAL_SERVER_ERROR = 500;
const STATUS_NOT_FOUND = 404;
// What IsolatedDataGridCommons logs when MUI runs processRowUpdate during a save already in flight.
const SECOND_ROW_UPDATE_LOG_MESSAGES = ['Row update error:', 'Error processing row update:'];

const ENDPOINTS = {
  editPreview: '/api/edits/preview',
  editApply: '/api/edits/apply',
  reingestSingleFailure: '/api/reingestsinglefailure/',
  failedMeasurementsPage: '/api/fixeddata/failedmeasurements/',
  failedMeasurementsFilteredPage: '/api/fixeddatafilter/failedmeasurements/',
  attributes: '/api/fetchall/attributes/',
  trees: '/api/fetchall/trees/',
  stems: '/api/fetchall/stems/',
  quadrats: '/api/fetchall/quadrats/',
  species: '/api/fetchall/species/'
} as const;

vi.mock('@/app/contexts/compat-hooks', () => {
  const plot = { plotID: 48, plotName: 'Rehersal' };
  const census = { plotID: 48, censusIDs: [71], plotCensusNumber: 3, dateRanges: [{ censusID: 71, startDate: '2020-01-01', endDate: '2020-12-31' }] };
  const site = { schemaName: 'forestgeo_testing', siteName: 'Test Site' };
  return {
    usePlotContext: () => plot,
    useOrgCensusContext: () => census,
    useSiteContext: () => site,
    useQuadratContext: () => undefined
  };
});
vi.mock('@/app/contexts/datavalidityprovider', () => ({ useDataValidityContext: () => ({ triggerRefresh: mocks.triggerRefresh }) }));
vi.mock('@/config/datamapper', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/core', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/views', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/zones', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/personnel', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/taxonomies', async importOriginal => importOriginal());
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null, status: 'authenticated' }) }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
// Layout-only decorations; the DataGrid itself is the real MUI grid.
vi.mock('@/components/client/datagridelements', () => ({ EditToolbar: () => null }));
vi.mock('@/components/datagrids/customgridpagination', () => ({
  default: () => null,
  DEFAULT_PAGE_SIZE_OPTIONS: [50],
  getPersistedGridPageSize: () => 50
}));
vi.mock('@/components/datagrids/infinitegridscrollbridge', () => ({ default: () => null }));
vi.mock('@/components/loading', () => ({ LoadingBar: () => null, ContentSkeleton: () => <div data-testid="grid-skeleton" /> }));
vi.mock('@/components/errorboundary', () => ({ ErrorBoundary: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

// A failed row as the fixeddata route reads it from the database, before mapping.
type StoredFailedRow = Record<string, unknown>;

function storedFailedRow(coreMeasurementID: number, tag: string): StoredFailedRow {
  return {
    FailedMeasurementID: coreMeasurementID,
    PlotID: PLOT_ID,
    CensusID: CENSUS_ID,
    Tag: tag,
    StemTag: '1',
    SpCode: INVALID_SPECIES_CODE,
    Quadrat: VALID_QUADRAT,
    X: 8.5,
    Y: 12.75,
    DBH: 12.34,
    HOM: 1.3,
    Date: '2020-06-15',
    Codes: VALID_CODE,
    Description: `Invalid species code: "${INVALID_SPECIES_CODE}"`,
    OriginalFailureReasons: INVALID_SPECIES_REASON,
    CurrentFailureReasons: INVALID_SPECIES_REASON,
    FailureReasons: INVALID_SPECIES_REASON,
    LastValidatedAt: null
  };
}

const STORED_FAILED_ROWS = [storedFailedRow(91026, 'AGT1013-126'), storedFailedRow(91027, 'AGT1013-127'), storedFailedRow(91028, 'AGT1013-128')];
const ALL_TAGS = STORED_FAILED_ROWS.map(row => String(row.Tag));
const CORE_MEASUREMENT_ID_BY_TAG = new Map(STORED_FAILED_ROWS.map(row => [String(row.Tag), String(row.FailedMeasurementID)]));
const ROW_REQUIRING_CODES = { ...STORED_FAILED_ROWS[0], SpCode: VALID_SPECIES_CODE, DBH: 0 };

function jsonResponse(body: unknown, status = STATUS_OK): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

const unavailable = () => jsonResponse({ error: 'Unavailable' }, 503);
const speciesChoices = [{ speciesCode: VALID_SPECIES_CODE }];

// What app/api/fixeddata answers for the failedmeasurements page: the stored rows mapped
// by the same mapper the route uses, then serialized over the wire.
function failedMeasurementsPage(storedRows: StoredFailedRow[]): Response {
  const output = MapperFactory.getMapper<StoredFailedRow, StoredFailedRow>('failedmeasurements').mapData(storedRows);
  return jsonResponse({ output, totalCount: storedRows.length, finishedQuery: 'SELECT failed rows' });
}

function previewPlan(targetID: number) {
  return {
    dataType: 'failedmeasurements',
    targetID,
    fieldChanges: [{ field: 'spCode', from: INVALID_SPECIES_CODE, to: VALID_SPECIES_CODE }],
    effects: [],
    maxSeverity: 'warn',
    canApply: true,
    planHash: 'plan-hash-514',
    generatedAt: '2026-11-25T00:00:00.000Z'
  };
}

// A server with three failed rows. Reingesting a corrected row promotes it, so every
// later page read lists only the rows that are still failed.
function installFailedRowsServer({
  failPageReadsAfterReingest = false,
  rows = STORED_FAILED_ROWS,
  attributes = () => jsonResponse([{ code: VALID_CODE, description: 'Missing stem', status: 'alive' }]),
  species = () => jsonResponse(speciesChoices),
  trees,
  tagGate
}: {
  failPageReadsAfterReingest?: boolean;
  rows?: StoredFailedRow[];
  attributes?: () => Response;
  species?: () => Response;
  trees?: () => Promise<Response>;
  tagGate?: Promise<void>;
} = {}) {
  const promotedIDs = new Set<number>();
  let previewTargetID: number | null = null;
  const pageReads: string[][] = [];

  vi.mocked(globalThis.fetch).mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    if (url.includes(ENDPOINTS.editPreview)) {
      const edit = JSON.parse(String(init?.body));
      previewTargetID = Number(edit.targetID);
      const plan = previewPlan(previewTargetID);
      if (edit.newRow.DBH !== undefined) plan.fieldChanges = [{ field: 'DBH', from: '12.34', to: String(edit.newRow.DBH) }];
      return jsonResponse(plan);
    }
    if (url.includes(ENDPOINTS.editApply)) {
      return jsonResponse({
        updatedIDs: { failedmeasurements: previewTargetID },
        applyErrors: [],
        editOperationID: EDIT_OPERATION_ID,
        validationPending: false
      });
    }
    if (url.includes(ENDPOINTS.reingestSingleFailure)) {
      promotedIDs.add(Number(url.split('/').pop()));
      return jsonResponse({ message: 'reingested' });
    }
    if (url.includes(ENDPOINTS.attributes)) return attributes();
    if (url.includes(ENDPOINTS.trees)) {
      if (trees) return trees();
      await tagGate;
      const tagRows = rows.map(row => ({ treeTag: row.Tag, censusID: CENSUS_ID }));
      return jsonResponse(promotedIDs.size ? [...tagRows, { treeTag: '000FRESH', censusID: CENSUS_ID }] : tagRows);
    }
    if (url.includes(ENDPOINTS.stems)) {
      await tagGate;
      return jsonResponse([{ stemTag: promotedIDs.size ? '002' : '1', censusID: CENSUS_ID }]);
    }
    if (url.includes(ENDPOINTS.quadrats)) return jsonResponse([{ quadratName: VALID_QUADRAT, plotID: PLOT_ID, isActive: 1 }]);
    if (url.includes(ENDPOINTS.species)) return species();
    if (url.includes(ENDPOINTS.failedMeasurementsPage) || url.includes(ENDPOINTS.failedMeasurementsFilteredPage)) {
      if (failPageReadsAfterReingest && promotedIDs.size > 0) {
        pageReads.push([`HTTP ${STATUS_INTERNAL_SERVER_ERROR}`]);
        return jsonResponse({ error: 'Failed to retrieve data' }, STATUS_INTERNAL_SERVER_ERROR);
      }
      const stillFailed = rows.filter(row => !promotedIDs.has(Number(row.FailedMeasurementID)));
      pageReads.push(stillFailed.map(row => String(row.Tag)));
      return failedMeasurementsPage(stillFailed);
    }
    return jsonResponse({ message: `Unexpected network request: ${method} ${url}` }, STATUS_NOT_FOUND);
  });

  return { promotedIDs, pageReads };
}

function failedRowsView(dedupingInterval = 0, second = false) {
  // No SWR provider of its own: the app's grid shares SWR's default cache with
  // invalidateAfter's global mutate, and that shared cache is part of what is under test.
  return (
    <SWRConfig value={{ revalidateOnFocus: false, dedupingInterval }}>
      <LocalizationProvider dateAdapter={AdapterMoment}>
        {(second ? ['original', 'second'] : ['original']).map(name => (
          <div key={name} data-testid={name} style={{ width: 4200, height: 720 }}>
            <IsolatedFailedMeasurementsDataGrid />
          </div>
        ))}
      </LocalizationProvider>
    </SWRConfig>
  );
}

const renderFixFailedRowsGrid = () => ({ user: userEvent.setup(), ...render(failedRowsView()) });

function secondRowUpdateAttempts(): string[] {
  return vi
    .mocked(ailogger.error)
    .mock.calls.filter(([message]) => SECOND_ROW_UPDATE_LOG_MESSAGES.includes(String(message)))
    .map(([message, error]) => `${String(message)} ${error instanceof Error ? error.message : String(error)}`);
}

function rowForTag(tag: string): HTMLElement {
  return screen.getByRole('row', { name: new RegExp(tag) });
}

function requestsFor(path: string) {
  return vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes(path));
}

const previewBodies = () => requestsFor(ENDPOINTS.editPreview).map(([, init]) => JSON.parse(String(init?.body)));

interface RenderedFailedRow {
  rowID: string | null;
  tag: string;
  spCode: string;
  currentFailureReasons: string;
}

function renderedFailedRows(): RenderedFailedRow[] {
  return Array.from(document.querySelectorAll('[role="row"][data-id]'), row => ({
    rowID: row.getAttribute('data-id'),
    tag: row.querySelector('[data-field="tag"]')?.textContent ?? '',
    spCode: row.querySelector('[data-field="spCode"]')?.textContent ?? '',
    currentFailureReasons: row.querySelector('[data-field="currentFailureReasons"]')?.textContent ?? ''
  }));
}

async function correctSpeciesAndSave(user: ReturnType<typeof userEvent.setup>, tag: string) {
  const row = rowForTag(tag);
  await user.click(within(row).getByRole('menuitem', { name: /Edit this row/i }));
  await waitFor(() => expect(within(row).getAllByRole('combobox').length).toBeGreaterThan(SPECIES_COMBOBOX_INDEX));
  const speciesInput = within(row).getAllByRole('combobox')[SPECIES_COMBOBOX_INDEX] as HTMLInputElement;
  await user.click(speciesInput);
  await user.clear(speciesInput);
  await user.type(speciesInput, VALID_SPECIES_CODE);
  await waitFor(() => expect(screen.getByRole('option', { name: VALID_SPECIES_CODE })).toBeInTheDocument(), { timeout: SPECIES_SUGGESTION_WAIT_MS });
  await user.click(screen.getByRole('option', { name: VALID_SPECIES_CODE }));
  await user.click(within(row).getByRole('menuitem', { name: /Save your changes/i }));
  await user.click(await screen.findByRole('button', { name: 'Save Changes' }));
  await user.click(await screen.findByTestId('edit-preview-apply'));
}

const originalResizeObserverDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'ResizeObserver');
const originalBoundingRectDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'getBoundingClientRect');
const originalScrollIntoViewDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');

beforeAll(() => {
  class TestResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  (globalThis as unknown as { ResizeObserver: typeof TestResizeObserver }).ResizeObserver = TestResizeObserver;
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
  HTMLElement.prototype.getBoundingClientRect = function () {
    const width = Number.parseFloat(this.style.width) || 5000;
    const height = Number.parseFloat(this.style.height) || 600;
    return { x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height, toJSON: () => ({}) } as DOMRect;
  };
});

afterAll(() => {
  const restoreDescriptor = (target: object, property: string, descriptor: PropertyDescriptor | undefined) => {
    if (descriptor) Object.defineProperty(target, property, descriptor);
    else delete (target as Record<string, unknown>)[property];
  };
  restoreDescriptor(globalThis, 'ResizeObserver', originalResizeObserverDescriptor);
  restoreDescriptor(HTMLElement.prototype, 'getBoundingClientRect', originalBoundingRectDescriptor);
  restoreDescriptor(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoViewDescriptor);
  if (mocks.originalE2ETesting === undefined) delete process.env.NEXT_PUBLIC_E2E_TESTING;
  else process.env.NEXT_PUBLIC_E2E_TESTING = mocks.originalE2ETesting;
});

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(async () => {
  cleanup();
  await mutate(() => true, undefined, { revalidate: true });
});

describe('2a regression', () => {
  it.each(['held tags', 'empty species', 'failed species'] as const)('shows failed rows with %s', async scenario => {
    const tags = Promise.withResolvers<void>();
    const server = installFailedRowsServer({
      species: scenario === 'failed species' ? unavailable : () => jsonResponse(scenario === 'empty species' ? [] : speciesChoices),
      tagGate: scenario === 'held tags' ? tags.promise : undefined
    });
    const fetchMock = vi.mocked(fetch);
    renderFixFailedRowsGrid();
    try {
      await waitFor(() => expect(requestsFor(ENDPOINTS.species)).toHaveLength(1));
      const speciesIndex = fetchMock.mock.calls.findIndex(([input]) => String(input).includes(ENDPOINTS.species));
      await act(async () => {
        await fetchMock.mock.results[speciesIndex].value;
        await setImmediate();
      });
      await waitFor(() =>
        expect(
          renderedFailedRows().map(row => row.tag),
          `failed rows should be visible with ${scenario}`
        ).toEqual(ALL_TAGS)
      );
    } finally {
      await act(async () => tags.resolve());
    }
    if (scenario === 'held tags') await waitFor(() => expect(renderedFailedRows().map(row => row.tag)).toEqual(ALL_TAGS));
    expect(server.pageReads).toEqual([ALL_TAGS]);
    await waitFor(() => expect(requestsFor(ENDPOINTS.trees)).toHaveLength(1));
    expect(requestsFor(ENDPOINTS.reingestSingleFailure)).toHaveLength(0);
  });

  it.each([
    ['uppercase', VALID_SPECIES_CODE, VALID_QUADRAT],
    ['lowercase species', VALID_SPECIES_CODE.toLowerCase(), VALID_QUADRAT],
    ['lowercase quadrat', VALID_SPECIES_CODE, VALID_QUADRAT.toLowerCase()],
    ['one Shift+Tab from Tree Tag', VALID_SPECIES_CODE, VALID_QUADRAT]
  ])('previews eligible failed-row edits with %s', async (scenario, species, quadrat) => {
    const targetID = 91026;
    const [tag, controlTag] = ALL_TAGS;
    const row = {
      ...STORED_FAILED_ROWS[0],
      SpCode: species,
      Quadrat: quadrat,
      OriginalFailureReasons: null,
      CurrentFailureReasons: null,
      FailureReasons: null,
      Description: ''
    };
    const control = { ...row, FailedMeasurementID: 91027, Tag: controlTag, SpCode: INVALID_SPECIES_CODE, Quadrat: 'Q9999' };
    const server = installFailedRowsServer({ rows: [row, control] });
    const { user } = renderFixFailedRowsGrid();
    const element = await screen.findByRole('row', { name: new RegExp(tag) });
    expect(server.pageReads).toEqual([[tag, controlTag]]);
    await waitFor(() => {
      const icons = within(rowForTag(controlTag)).queryAllByTestId('ErrorOutlineIcon');
      const invalidFields = icons.map(icon => icon.closest('[data-field]')?.getAttribute('data-field'));
      expect(invalidFields.sort(), 'both known nonmembers show invalid chips').toEqual(['quadrat', 'spCode']);
    });
    expect(requestsFor(ENDPOINTS.species)).toHaveLength(1);
    expect(requestsFor(ENDPOINTS.quadrats)).toHaveLength(1);
    for (const cell of element.querySelectorAll<HTMLElement>('[data-field="spCode"], [data-field="quadrat"]')) {
      expect(within(cell).queryByTestId('ErrorOutlineIcon'), 'a listed choice has no invalid icon').toBeNull();
      expect(within(cell).queryByText(/invalid/i), 'a listed choice has no invalid label').toBeNull();
    }
    await user.click(within(element).getByRole('menuitem', { name: /Edit this row/i }));
    if (scenario === 'one Shift+Tab from Tree Tag') {
      const draft = within(element.querySelector<HTMLElement>('[data-field="tag"]')!).getByRole('combobox');
      await user.type(draft, 'a');
      expect(draft).toHaveFocus();
      expect(draft).toHaveValue('AGT1013-126a');
      await user.tab({ shift: true });
      await waitFor(() => expect(requestsFor(ENDPOINTS.editPreview), 'one preview after Shift+Tab from Tree Tag').toHaveLength(1));
      expect(previewBodies()[0]).toMatchObject({ targetID: 91026, newRow: { Tag: 'AGT1013-126a' } });
      await user.click(await screen.findByTestId('edit-preview-cancel'));
      await waitFor(() => expect(screen.queryByTestId('edit-preview-cancel')).not.toBeInTheDocument());
      expect(requestsFor(ENDPOINTS.editPreview)).toHaveLength(1);
      expect(requestsFor(ENDPOINTS.editApply)).toHaveLength(0);
      expect(requestsFor(ENDPOINTS.reingestSingleFailure)).toHaveLength(0);
      return;
    }
    const dbh = within(element.querySelector<HTMLElement>('[data-field="dbh"]')!).getByRole('textbox', { name: 'edit measurements input' });
    await user.clear(dbh);
    await user.type(dbh, '15');
    const field = scenario === 'lowercase species' ? 'spCode' : 'quadrat';
    const original = field === 'spCode' ? species : quadrat;
    const typed = original[0].toUpperCase() + original.slice(1);
    if (scenario !== 'uppercase') {
      const cell = within(element.querySelector<HTMLElement>(`[data-field="${field}"]`)!);
      const input = cell.getByRole('combobox');
      await user.clear(input);
      await user.type(input, typed);
      await user.tab({ shift: true });
    }
    await user.click(within(element).getByRole('menuitem', { name: /Save your changes/i }));
    await user.click(await screen.findByRole('button', { name: 'Save Changes' }));
    await user.click(await screen.findByTestId('edit-preview-apply'));
    expect(await screen.findByText(ROW_UPDATED_MESSAGE)).toBeVisible();
    const expectedChoice = scenario === 'uppercase' ? {} : { [field === 'spCode' ? 'SpCode' : 'Quadrat']: typed };
    expect(previewBodies()).toEqual([expect.objectContaining({ targetID, newRow: { DBH: 15, ...expectedChoice } })]);
    expect(requestsFor(ENDPOINTS.editApply)).toHaveLength(1);
    const reingestedIDs = requestsFor(ENDPOINTS.reingestSingleFailure).map(([input]) => String(input).split('/').at(-1));
    expect(reingestedIDs, 'the eligible row reingests once').toEqual([String(targetID)]);
  });

  it.each(['empty', 'failed', 'failed with missing X'] as const)('distinguishes %s code choices when deciding reingestion', async scenario => {
    const [tag] = ALL_TAGS;
    const row = {
      ...ROW_REQUIRING_CODES,
      X: scenario === 'failed with missing X' ? -1 : '0.000000',
      Y: '0.000000',
      CurrentFailureReasons: null,
      FailureReasons: null
    };
    let recovered = false;
    installFailedRowsServer({
      rows: [row],
      attributes: () => (recovered ? jsonResponse([{ code: VALID_CODE }]) : scenario === 'empty' ? jsonResponse([]) : unavailable())
    });
    const { user } = renderFixFailedRowsGrid();
    const element = await screen.findByRole('row', { name: new RegExp(tag) });
    const codeCell = within(element.querySelector<HTMLElement>('[data-field="codes"]')!);
    const waiting = 'Waiting for choices to check this row.';
    const retry = await screen.findByRole('button', { name: 'Retry code choices' });
    expect(requestsFor(ENDPOINTS.attributes)).toHaveLength(1);
    if (scenario === 'empty') {
      expect(codeCell.getByText('Invalid Codes')).toBeVisible();
      expect(within(element).queryByText(waiting)).toBeNull();
    } else {
      expect(codeCell.queryByText('Invalid Codes')).toBeNull();
      expect(within(element).getByText(waiting)).toBeVisible();
    }
    await user.click(within(element).getByRole('menuitem', { name: /Edit this row/i }));
    const tagField = within(element.querySelector<HTMLElement>('[data-field="tag"]')!).getByRole('combobox');
    await user.type(tagField, 'a');
    const save = within(element).getByRole('menuitem', { name: /Save your changes/i });
    await user.click(save);
    if (scenario === 'failed') {
      expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull();
      expect(tagField).toHaveValue(tag + 'a');
      expect(requestsFor(ENDPOINTS.editPreview)).toHaveLength(0);
      recovered = true;
      await user.click(retry);
      await waitFor(() => expect(within(element).queryByText(waiting)).toBeNull());
      expect(requestsFor(ENDPOINTS.attributes)).toHaveLength(2);
      expect(tagField).toHaveValue(tag + 'a');
      await user.click(save);
      recovered = false;
      await act(() => invalidateChoices({ siteSchema: 'forestgeo_testing' }, ['attributes']));
      await user.click(await screen.findByRole('button', { name: 'Save Changes' }));
      expect(requestsFor(ENDPOINTS.editPreview)).toHaveLength(0);
      expect(tagField).toHaveValue(tag + 'a');
      recovered = true;
      await user.click(await screen.findByRole('button', { name: 'Retry code choices' }));
      await waitFor(() => expect(within(element).queryByText(waiting)).toBeNull());
      await user.click(save);
    }
    await user.click(await screen.findByRole('button', { name: 'Save Changes' }));
    await user.click(await screen.findByTestId('edit-preview-apply'));
    expect(await screen.findByText(ROW_UPDATED_MESSAGE)).toBeVisible();
    expect(requestsFor(ENDPOINTS.editApply)).toHaveLength(1);
    expect(requestsFor(ENDPOINTS.reingestSingleFailure)).toHaveLength(scenario === 'failed' ? 1 : 0);
  });

  it('warns and keeps the draft on Shift+Tab when the row needs unavailable code choices', async () => {
    const [tag] = ALL_TAGS;
    installFailedRowsServer({ rows: [ROW_REQUIRING_CODES], attributes: unavailable });
    const { user } = renderFixFailedRowsGrid();
    await screen.findByRole('button', { name: 'Retry code choices' });
    const element = await screen.findByRole('row', { name: new RegExp(tag) });
    await user.click(within(element).getByRole('menuitem', { name: /Edit this row/i }));
    const tagCell = within(element.querySelector<HTMLElement>('[data-field="tag"]')!);
    const draft = tagCell.getByRole('combobox');
    await user.type(draft, 'a');
    expect(draft).toHaveFocus();
    await user.tab({ shift: true });

    expect(await screen.findByRole('alert')).toHaveTextContent(/^Waiting for choices to check this row\.$/);
    expect(draft).toHaveValue(tag + 'a');
    expect(screen.queryByRole('button', { name: 'Save Changes' })).toBeNull();
    expect(requestsFor(ENDPOINTS.editPreview)).toHaveLength(0);

    await user.click(within(element).getByRole('menuitem', { name: /Cancel your changes/i }));
    await waitFor(() => expect(draft).not.toBeInTheDocument());
    expect(tagCell.getByText(tag, { exact: true })).toBeVisible();
    expect(requestsFor(ENDPOINTS.editPreview)).toHaveLength(0);
    expect(requestsFor(ENDPOINTS.reingestSingleFailure)).toHaveLength(0);
  });

  it('retries a healthy list with a missing reference while preserving the stored reason', async () => {
    let referenceAdded = false;
    installFailedRowsServer({
      rows: STORED_FAILED_ROWS.slice(0, 1),
      species: () => jsonResponse(referenceAdded ? [...speciesChoices, { speciesCode: INVALID_SPECIES_CODE }] : speciesChoices)
    });
    renderFixFailedRowsGrid();
    const element = await screen.findByRole('row', { name: new RegExp(ALL_TAGS[0]) });
    expect(await within(element).findByTestId('ErrorOutlineIcon')).toBeVisible();
    const retry = await screen.findByRole('button', { name: 'Retry species choices' });
    expect(requestsFor(ENDPOINTS.species)).toHaveLength(1);
    referenceAdded = true;
    await userEvent.click(retry);
    await waitFor(() => expect(within(element).queryByTestId('ErrorOutlineIcon')).toBeNull());
    expect(requestsFor(ENDPOINTS.species)).toHaveLength(2);
    expect(element.querySelector('[data-field="currentFailureReasons"]')).toHaveTextContent(INVALID_SPECIES_REASON);
    expect(requestsFor(ENDPOINTS.reingestSingleFailure)).toHaveLength(0);
  });

  it.each(['fulfilled', 'rejected'] as const)('shares a fresh tag read after an evicted request is %s', async outcome => {
    const first = Promise.withResolvers<Response>();
    const settle = () =>
      act(async () => {
        if (outcome === 'rejected') first.reject(new Error('Obsolete tag read'));
        else first.resolve(jsonResponse([{ treeTag: 'obsolete', censusID: CENSUS_ID }]));
        await Promise.allSettled([first.promise]);
      });
    installFailedRowsServer({
      trees: () => (requestsFor(ENDPOINTS.trees).length === 1 ? first.promise : Promise.resolve(jsonResponse([{ treeTag: 'fresh', censusID: CENSUS_ID }])))
    });
    const dedupingInterval = 5000;
    const view = render(failedRowsView(dedupingInterval));
    const user = userEvent.setup();
    const [promotedTag, remainingTag] = ALL_TAGS;
    try {
      await waitFor(() => expect(requestsFor(ENDPOINTS.trees)).toHaveLength(1));
      if (outcome === 'fulfilled') {
        await screen.findByRole('row', { name: new RegExp(promotedTag) });
        await correctSpeciesAndSave(user, promotedTag);
        expect(await screen.findByText(ROW_UPDATED_MESSAGE)).toBeVisible();
        expect(requestsFor(ENDPOINTS.reingestSingleFailure)).toHaveLength(1);
        view.rerender(failedRowsView(dedupingInterval, true));
      } else {
        await act(() => invalidateChoices({ siteSchema: 'forestgeo_testing', plotID: PLOT_ID, censusID: CENSUS_ID }, ['trees']));
      }
      await settle();
      if (outcome === 'rejected') view.rerender(failedRowsView(dedupingInterval, true));
      expect(screen.queryByText('Could not load tree tag choices.')).toBeNull();
      for (const name of ['original', 'second']) {
        const container = within(screen.getByTestId(name));
        const row = await container.findByRole('row', { name: new RegExp(remainingTag) });
        await user.click(within(row).getByRole('menuitem', { name: /Edit this row/i }));
        const input = within(row.querySelector<HTMLElement>('[data-field="tag"]')!).getByRole('combobox');
        await user.click(input);
        expect(await screen.findByRole('option', { name: 'fresh' })).toBeVisible();
        expect(screen.queryByRole('option', { name: 'obsolete' })).toBeNull();
        expect(screen.queryByText('Could not load tree tag choices.')).toBeNull();
      }
      expect(requestsFor(ENDPOINTS.trees)).toHaveLength(2);
    } finally {
      await settle();
      view.unmount();
    }
  });
});

describe('Fix Failed Rows after a save promotes a row (#514)', () => {
  it.each([
    { promotedTag: 'AGT1013-126', position: 'first' },
    { promotedTag: 'AGT1013-127', position: 'middle' }
  ])('shows only the still-failed rows once the $position row ($promotedTag) is corrected and promoted', async ({ promotedTag }) => {
    const server = installFailedRowsServer();
    renderFixFailedRowsGrid();
    const user = userEvent.setup();
    await waitFor(() => expect(renderedFailedRows().map(row => row.tag)).toEqual(ALL_TAGS));
    expect(server.pageReads).toEqual([ALL_TAGS]);
    await waitFor(() => expect(requestsFor(ENDPOINTS.stems)).toHaveLength(1));
    console.log('[#514 fix failed rows] before save', JSON.stringify(renderedFailedRows()));

    await correctSpeciesAndSave(user, promotedTag);
    await waitFor(() => expect(screen.getByText(ROW_UPDATED_MESSAGE)).toBeInTheDocument(), { timeout: SAVE_SETTLE_WAIT_MS });
    await waitFor(() => expect(screen.queryByRole('progressbar')).not.toBeInTheDocument());

    const stillFailedTags = ALL_TAGS.filter(tag => tag !== promotedTag);
    const renderedAfterSave = renderedFailedRows();
    console.log(
      '[#514 fix failed rows] after save',
      JSON.stringify({ promotedIDs: Array.from(server.promotedIDs), pageReads: server.pageReads, rendered: renderedAfterSave })
    );
    console.log('[#264 fix failed rows] second row-update attempts during the save', JSON.stringify(secondRowUpdateAttempts()));
    expect(
      secondRowUpdateAttempts(),
      'the refetch that drops the promoted row mid-save must not make MUI run a second save (shown as an "Error: Another row save is already in progress." toast)'
    ).toEqual([]);
    expect(server.pageReads.at(-1), 'the server no longer lists the promoted row').toEqual(stillFailedTags);
    expect(
      renderedAfterSave.map(row => row.tag),
      'the grid lists exactly the rows the server still lists'
    ).toEqual(stillFailedTags);
    for (const row of renderedAfterSave) {
      expect(row.spCode, `${row.tag} still shows its uncorrected species`).toContain(INVALID_SPECIES_CODE);
      expect(row.spCode, `${row.tag} is not showing the promoted row's corrected species`).not.toContain(VALID_SPECIES_CODE);
      expect(row.currentFailureReasons, `${row.tag} still shows its failure reason`).toBe(INVALID_SPECIES_REASON);
    }
    expect(
      renderedAfterSave.map(row => row.rowID),
      'each row is keyed by its CoreMeasurementID, not by its position on the page'
    ).toEqual(stillFailedTags.map(tag => CORE_MEASUREMENT_ID_BY_TAG.get(tag)));
    expect(requestsFor(ENDPOINTS.trees)).toHaveLength(1);
    expect(requestsFor(ENDPOINTS.stems)).toHaveLength(1);
    const remainingRow = rowForTag(stillFailedTags[0]);
    await user.click(within(remainingRow).getByRole('menuitem', { name: /Edit this row/i }));
    await user.click(within(remainingRow.querySelector<HTMLElement>('[data-field="tag"]')!).getByRole('combobox'));
    expect(await screen.findByRole('option', { name: '000FRESH' })).toBeVisible();
    expect(requestsFor(ENDPOINTS.trees)).toHaveLength(2);
    await user.click(within(remainingRow.querySelector<HTMLElement>('[data-field="stemTag"]')!).getByRole('combobox'));
    expect(await screen.findByRole('option', { name: '002' })).toBeVisible();
    expect(screen.queryByRole('option', { name: '1' })).toBeNull();
    expect(requestsFor(ENDPOINTS.stems)).toHaveLength(2);
  });

  it('keeps the saved row and reports the failed refresh, instead of restoring the stale cached page, when the reread after the save fails', async () => {
    const promotedTag = ALL_TAGS[0];
    const server = installFailedRowsServer({ failPageReadsAfterReingest: true });
    renderFixFailedRowsGrid();
    const user = userEvent.setup();
    await waitFor(() => expect(renderedFailedRows().map(row => row.tag)).toEqual(ALL_TAGS));
    expect(server.pageReads).toEqual([ALL_TAGS]);

    await correctSpeciesAndSave(user, promotedTag);
    const refreshFailedNotice = `Changes were saved, but ${GRID_REFRESH_FAILED_MESSAGE.toLowerCase()}`;
    await waitFor(() => expect(screen.getByText(new RegExp(refreshFailedNotice))).toBeInTheDocument(), { timeout: SAVE_SETTLE_WAIT_MS });

    const renderedAfterSave = renderedFailedRows();
    console.log('[#514 fix failed rows] reread failed', JSON.stringify({ pageReads: server.pageReads, rendered: renderedAfterSave }));
    expect(screen.queryByText(ROW_UPDATED_MESSAGE), 'a save whose reread failed is not reported as a clean success').not.toBeInTheDocument();
    const savedRow = renderedAfterSave.find(row => row.rowID === CORE_MEASUREMENT_ID_BY_TAG.get(promotedTag));
    expect(savedRow, `the saved row ${promotedTag} is still listed`).toBeDefined();
    expect(savedRow?.spCode, 'the saved row shows the species it was saved with, not the cached pre-save value').toContain(VALID_SPECIES_CODE);
  });
});
