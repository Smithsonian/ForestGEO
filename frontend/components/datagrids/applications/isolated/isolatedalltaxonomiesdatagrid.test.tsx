import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { GridColDef, GridRenderCellParams } from '@mui/x-data-grid';
import IsolatedAllTaxonomiesViewDataGrid from './isolatedalltaxonomiesdatagrid';
import { SPECIES_LIMITS_SAVED_MESSAGE } from '@/components/client/modals/specieslimitsmodal';
import { HTTPResponses } from '@/config/macros';

const SPECIES_LIMITS_LIST_PATH_PREFIX = '/api/specieslimits/';
const SPECIES_LIMITS_WRITE_PATH_PREFIX = '/api/fixeddata/specieslimits/';
const SERVER_REJECTION_MESSAGE = 'Species limit rejected by the server';

const TEST_FIXTURES = vi.hoisted(() => ({
  speciesRow: { id: 201, speciesID: 201, speciesName: 'berteriana', speciesCode: 'RUBI04' },
  limits: [{ speciesLimitID: 1, speciesID: 201, plotID: 1, censusID: 5, limitType: 'DBH', lowerBound: 5, upperBound: 60 }],
  site: { schemaName: 'testschema', siteName: 'Test Site' },
  plot: { plotID: 1, plotName: 'Test Plot', defaultDBHUnits: 'cm' },
  census: { plotCensusNumber: 5, dateRanges: [{ censusID: 5 }] }
}));

const FIRST_CENSUS = { plotCensusNumber: 5, dateRanges: [{ censusID: 5 }] };
const SECOND_CENSUS = { plotCensusNumber: 6, dateRanges: [{ censusID: 6 }] };
const LOWER_LIMIT_LABEL = 'Lower Limit';

// Same module setup as isolatedfailedmeasurementsdatagrid.test.tsx: the column modules need the
// real definitions, and the grid itself is replaced.
vi.mock('@mui/x-data-grid', () => ({
  DataGrid: () => <div>Mock DataGrid</div>,
  GridColDef: {},
  GridRenderEditCellParams: {},
  getGridNumericOperators: () => [],
  useGridApiRef: () => ({ current: {} })
}));
// platform-mocks.ts stubs these with (almost) empty modules; datagridcolumns.tsx reads core exports at load time.
vi.mock('@/lib/db/definitions/core', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/views', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/zones', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/personnel', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/taxonomies', async importOriginal => importOriginal());
vi.mock('@/lib/db/definitions/unifiedchangelog', async importOriginal => importOriginal());
vi.mock('@/app/contexts/compat-hooks', () => ({
  useSiteContext: () => TEST_FIXTURES.site,
  usePlotContext: () => TEST_FIXTURES.plot,
  useOrgCensusContext: () => TEST_FIXTURES.census
}));
vi.mock('@/components/client/clientmacros', () => ({
  standardizeGridColumns: (columns: GridColDef[]) => columns,
  selectableAutocomplete: () => <div>Mock Autocomplete</div>,
  loadSelectableOptions: vi.fn(),
  selectableOptionKeyForField: (field: string) => field
}));
vi.mock('@/components/uploadsystemhelpers/uploadparentmodal', () => ({ default: () => null }));
vi.mock('@/components/datagrids/applications/multiline/multilinemodal', () => ({ default: () => null }));
vi.mock('@/components/datagrids/isolateddatagridcommons', () => ({
  default: function MockIsolatedDataGridCommons({ gridColumns }: { gridColumns: GridColDef[] }) {
    const speciesLimitsColumn = gridColumns.find(column => column.field === 'speciesLimits');
    return <div data-testid="species-limits-cell">{speciesLimitsColumn?.renderCell?.({ row: TEST_FIXTURES.speciesRow } as GridRenderCellParams)}</div>;
  }
}));

function stubSpeciesLimitsApi(writeResponse: () => Response) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith(SPECIES_LIMITS_LIST_PATH_PREFIX)) {
      return new Response(JSON.stringify(TEST_FIXTURES.limits), { status: HTTPResponses.OK });
    }
    if (url.startsWith(SPECIES_LIMITS_WRITE_PATH_PREFIX)) return writeResponse();
    throw new Error(`[isolatedalltaxonomiesdatagrid test] unexpected fetch ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

async function openSpeciesLimitsAndSave() {
  fireEvent.click(await screen.findByRole('button', { name: /species limits/i }));
  await screen.findByRole('dialog');
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
}

const speciesLimitsListUrl = (plotCensusNumber: number) =>
  `${SPECIES_LIMITS_LIST_PATH_PREFIX}${TEST_FIXTURES.plot.plotID}/${plotCensusNumber}?schema=${TEST_FIXTURES.site.schemaName}`;

function limitFor(censusID: number, lowerBound: number) {
  return { ...TEST_FIXTURES.limits[0], censusID, lowerBound };
}

function listCalls(fetchMock: ReturnType<typeof vi.fn>): string[] {
  return fetchMock.mock.calls.map(([input]) => String(input)).filter(url => url.startsWith(SPECIES_LIMITS_LIST_PATH_PREFIX));
}

describe('IsolatedAllTaxonomiesViewDataGrid - species limits scope and refresh', () => {
  beforeEach(() => {
    TEST_FIXTURES.census = FIRST_CENSUS;
  });

  afterEach(() => {
    TEST_FIXTURES.census = FIRST_CENSUS;
    vi.unstubAllGlobals();
  });

  it('refetches the limits when the census changes while the current list is not empty', async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const censusID =
        url === speciesLimitsListUrl(SECOND_CENSUS.plotCensusNumber) ? SECOND_CENSUS.dateRanges[0].censusID : FIRST_CENSUS.dateRanges[0].censusID;
      return new Response(JSON.stringify([limitFor(censusID, 5)]), { status: HTTPResponses.OK });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<IsolatedAllTaxonomiesViewDataGrid />);
    await waitFor(() => expect(listCalls(fetchMock)).toHaveLength(1));

    TEST_FIXTURES.census = SECOND_CENSUS;
    rerender(<IsolatedAllTaxonomiesViewDataGrid />);
    await waitFor(() => expect(listCalls(fetchMock)).toContain(speciesLimitsListUrl(SECOND_CENSUS.plotCensusNumber)));

    console.log(`[alltaxonomies census switch] list calls=${JSON.stringify(listCalls(fetchMock))}`);
    expect(listCalls(fetchMock)).toEqual([speciesLimitsListUrl(FIRST_CENSUS.plotCensusNumber), speciesLimitsListUrl(SECOND_CENSUS.plotCensusNumber)]);
  });

  it('ignores a late answer for the previous census', async () => {
    let answerFirstCensus: (response: Response) => void = () => {};
    const firstCensusAnswer = new Promise<Response>(resolve => {
      answerFirstCensus = resolve;
    });
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input) === speciesLimitsListUrl(FIRST_CENSUS.plotCensusNumber)) return firstCensusAnswer;
      return new Response(JSON.stringify([]), { status: HTTPResponses.OK });
    });
    vi.stubGlobal('fetch', fetchMock);
    const { rerender } = render(<IsolatedAllTaxonomiesViewDataGrid />);
    await waitFor(() => expect(listCalls(fetchMock)).toHaveLength(1));

    TEST_FIXTURES.census = SECOND_CENSUS;
    rerender(<IsolatedAllTaxonomiesViewDataGrid />);
    await waitFor(() => expect(listCalls(fetchMock)).toHaveLength(2));
    answerFirstCensus(new Response(JSON.stringify([limitFor(FIRST_CENSUS.dateRanges[0].censusID, 5)]), { status: HTTPResponses.OK }));
    await new Promise(resolve => setTimeout(resolve, 0));

    const cellText = screen.getByTestId('species-limits-cell').textContent;
    console.log(`[alltaxonomies late answer] cell=${JSON.stringify(cellText)}`);
    expect(cellText, 'the first census answered late; the second census has no limit for this species').toMatch(/add/i);
  });

  it('does not keep refetching a census that has no limits', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify([]), { status: HTTPResponses.OK }));
    vi.stubGlobal('fetch', fetchMock);
    render(<IsolatedAllTaxonomiesViewDataGrid />);
    await waitFor(() => expect(listCalls(fetchMock)).toHaveLength(1));

    await new Promise(resolve => setTimeout(resolve, 50));

    console.log(`[alltaxonomies empty census] list calls=${JSON.stringify(listCalls(fetchMock))}`);
    expect(listCalls(fetchMock)).toHaveLength(1);
  });

  describe('species limits button availability', () => {
    const speciesLimitsButton = () => screen.findByRole('button', { name: /species limits/i });

    it('is disabled while the current census limits load, then enabled with the right label', async () => {
      let answerSecondCensus: (response: Response) => void = () => {};
      const secondCensusAnswer = new Promise<Response>(resolve => {
        answerSecondCensus = resolve;
      });
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        if (String(input) === speciesLimitsListUrl(SECOND_CENSUS.plotCensusNumber)) return secondCensusAnswer;
        return new Response(JSON.stringify([limitFor(FIRST_CENSUS.dateRanges[0].censusID, 5)]), { status: HTTPResponses.OK });
      });
      vi.stubGlobal('fetch', fetchMock);
      const { rerender } = render(<IsolatedAllTaxonomiesViewDataGrid />);
      await waitFor(async () => expect(await speciesLimitsButton()).toBeEnabled());

      TEST_FIXTURES.census = SECOND_CENSUS;
      rerender(<IsolatedAllTaxonomiesViewDataGrid />);
      await waitFor(() => expect(listCalls(fetchMock)).toHaveLength(2));
      console.log(
        `[alltaxonomies button loading] disabled=${(await speciesLimitsButton()).hasAttribute('disabled')} text=${JSON.stringify(screen.getByTestId('species-limits-cell').textContent)}`
      );
      expect(await speciesLimitsButton(), 'the second census limits have not arrived, so Add must not be offered').toBeDisabled();

      answerSecondCensus(new Response(JSON.stringify([limitFor(SECOND_CENSUS.dateRanges[0].censusID, 5)]), { status: HTTPResponses.OK }));
      await waitFor(async () => expect(await speciesLimitsButton()).toBeEnabled());
      expect(screen.getByTestId('species-limits-cell').textContent).toMatch(/modify/i);
    });

    it('stays disabled when the limits request fails', async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ error: 'boom' }), { status: HTTPResponses.INTERNAL_SERVER_ERROR }));
      vi.stubGlobal('fetch', fetchMock);
      render(<IsolatedAllTaxonomiesViewDataGrid />);
      await waitFor(() => expect(listCalls(fetchMock)).toHaveLength(1));
      await new Promise(resolve => setTimeout(resolve, 0));

      console.log(`[alltaxonomies button failed load] disabled=${(await speciesLimitsButton()).hasAttribute('disabled')}`);
      expect(await speciesLimitsButton()).toBeDisabled();
    });

    it('is disabled between a save and the answer of the reload that follows it', async () => {
      let answerReload: (response: Response) => void = () => {};
      const reloadAnswer = new Promise<Response>(resolve => {
        answerReload = resolve;
      });
      const savedLimit = limitFor(FIRST_CENSUS.dateRanges[0].censusID, 8);
      let listRequests = 0;
      const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
        if (!String(input).startsWith(SPECIES_LIMITS_LIST_PATH_PREFIX)) return new Response(JSON.stringify({}), { status: HTTPResponses.OK });
        listRequests += 1;
        return listRequests === 1
          ? new Response(JSON.stringify([limitFor(FIRST_CENSUS.dateRanges[0].censusID, 5)]), { status: HTTPResponses.OK })
          : reloadAnswer;
      });
      vi.stubGlobal('fetch', fetchMock);
      render(<IsolatedAllTaxonomiesViewDataGrid />);
      await waitFor(async () => expect(await speciesLimitsButton()).toBeEnabled());

      fireEvent.click(await speciesLimitsButton());
      fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(listRequests).toBe(2));

      console.log(`[alltaxonomies button after save] disabled=${(await speciesLimitsButton()).hasAttribute('disabled')}`);
      expect(await speciesLimitsButton(), 'the list still lacks what was just saved; reopening now could POST a duplicate').toBeDisabled();

      answerReload(new Response(JSON.stringify([savedLimit]), { status: HTTPResponses.OK }));
      await waitFor(async () => expect(await speciesLimitsButton()).toBeEnabled());
    });
  });

  it('shows the new value after each of two saves in a row', async () => {
    const firstEditedLower = 8;
    const secondEditedLower = 9;
    let persistedLimit = limitFor(FIRST_CENSUS.dateRanges[0].censusID, 5);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(SPECIES_LIMITS_LIST_PATH_PREFIX)) return new Response(JSON.stringify([persistedLimit]), { status: HTTPResponses.OK });
      persistedLimit = { ...persistedLimit, ...JSON.parse(String(init?.body)).newRow, speciesLimitID: persistedLimit.speciesLimitID };
      return new Response(JSON.stringify({}), { status: HTTPResponses.OK });
    });
    vi.stubGlobal('fetch', fetchMock);
    render(<IsolatedAllTaxonomiesViewDataGrid />);

    async function saveLowerLimitAndReopen(newLower: number) {
      fireEvent.click(await screen.findByRole('button', { name: /species limits/i }));
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(within(dialog).getByRole('spinbutton', { name: LOWER_LIMIT_LABEL }), { target: { value: String(newLower) } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(persistedLimit.lowerBound).toBe(newLower));
      fireEvent.click(await screen.findByRole('button', { name: /species limits/i }));
      return (await screen.findByRole('spinbutton', { name: LOWER_LIMIT_LABEL })) as HTMLInputElement;
    }

    const lowerAfterFirstSave = await saveLowerLimitAndReopen(firstEditedLower);
    await waitFor(() => expect(lowerAfterFirstSave.value).toBe(String(firstEditedLower)));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const lowerAfterSecondSave = await saveLowerLimitAndReopen(secondEditedLower);
    console.log(
      `[alltaxonomies two saves] list calls=${listCalls(fetchMock).length} lowerAfterFirst=${lowerAfterFirstSave.value} lowerAfterSecond=${lowerAfterSecondSave.value}`
    );
    await waitFor(() => expect(lowerAfterSecondSave.value).toBe(String(secondEditedLower)));
  });
});

describe('IsolatedAllTaxonomiesViewDataGrid - species limits save notification (#524 item 10)', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the saved message in its own Snackbar after a 200', async () => {
    const fetchMock = stubSpeciesLimitsApi(() => new Response(JSON.stringify({}), { status: HTTPResponses.OK }));
    render(<IsolatedAllTaxonomiesViewDataGrid />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());

    await openSpeciesLimitsAndSave();

    const notice = await screen.findByText(SPECIES_LIMITS_SAVED_MESSAGE);
    console.log(`[alltaxonomies 200] snackbar text=${JSON.stringify(notice.textContent)} dialogOpen=${screen.queryByRole('dialog') !== null}`);
    expect(notice).toBeInTheDocument();
  });

  it('shows the server message while the dialog is still open after a 500', async () => {
    stubSpeciesLimitsApi(
      () =>
        new Response(JSON.stringify({ error: SERVER_REJECTION_MESSAGE }), {
          status: HTTPResponses.INTERNAL_SERVER_ERROR,
          headers: { 'Content-Type': 'application/json' }
        })
    );
    render(<IsolatedAllTaxonomiesViewDataGrid />);

    await openSpeciesLimitsAndSave();

    const notice = await screen.findByText(SERVER_REJECTION_MESSAGE);
    console.log(`[alltaxonomies 500] snackbar text=${JSON.stringify(notice.textContent)} dialogOpen=${screen.queryByRole('dialog') !== null}`);
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });
});
