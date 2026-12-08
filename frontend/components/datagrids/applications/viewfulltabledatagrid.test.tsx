import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { SWRConfig } from 'swr';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import ViewFullTableDataGrid from './viewfulltabledatagrid';

const TEST_SCHEMA = 'testschema';
const TEST_PLOT_ID = 7;
const TEST_CENSUS_ID = 42;
const REFRESH_ENDPOINT = `/api/refreshviews/viewfulltable/${TEST_SCHEMA}`;
const RESET_VIEW_LABEL = 'Reset View';
const STALE_TREE_TAG = 'STALE-TREE';
const RESTORED_TREE_TAG = 'RESTORED-TREE';
const REFRESH_FAILURE_MESSAGE = 'Reset View failed';

const { setLoadingMock, loggerErrorMock, selectedScope } = vi.hoisted(() => ({
  setLoadingMock: vi.fn(),
  loggerErrorMock: vi.fn(),
  selectedScope: { plotID: 7 as number | undefined, censusID: 42 as number | undefined }
}));

vi.mock('@/lib/db/definitions/views', () => ({
  getAllTaxonomiesViewHCs: () => ({}),
  getAllViewFullTableViewsHCs: () => ({}),
  getMeasurementsSummaryViewHCs: () => ({}),
  getStemTaxonomiesViewHCs: () => ({})
}));
vi.mock('@/lib/db/definitions/zones', () => ({ getQuadratHCs: () => ({}) }));
vi.mock('@/lib/db/definitions/personnel', () => ({ getPersonnelHCs: () => ({}) }));
vi.mock('@/lib/db/definitions/taxonomies', () => ({ getSpeciesLimitsHCs: () => ({}) }));
vi.mock('@/lib/db/definitions/core', async importOriginal => ({
  ...((await importOriginal()) as object),
  getCoreMeasurementsHCs: () => ({}),
  getFailedMeasurementsHCs: () => ({})
}));
vi.mock('@/app/contexts/compat-hooks', () => ({
  usePlotContext: () => ({ plotID: selectedScope.plotID, plotName: 'Test Plot' }),
  useOrgCensusContext: () => ({ plotCensusNumber: 3, dateRanges: selectedScope.censusID === undefined ? [] : [{ censusID: selectedScope.censusID }] }),
  useQuadratContext: () => ({ quadratID: undefined }),
  useSiteContext: () => ({ schemaName: 'testschema', siteName: 'Test Site' })
}));
vi.mock('@/app/contexts/loadingprovider', () => ({ useLoading: () => ({ setLoading: setLoadingMock }) }));
vi.mock('@/app/contexts/datavalidityprovider', () => ({ useDataValidityContext: () => ({ triggerRefresh: vi.fn() }) }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null, status: 'authenticated' }) }));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/ailogger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: loggerErrorMock } }));

// The toolbar and the MUI grid are replaced by thin stand-ins; IsolatedDataGridCommons itself, its fetch and its refresh effect are real.
vi.mock('@/components/client/datagridelements', () => ({
  EditToolbar: ({ dynamicButtons = [] }: { dynamicButtons?: Array<{ label: string; onClick: () => void }> }) => (
    <div>
      {dynamicButtons.map(button => (
        <button key={button.label} type="button" onClick={button.onClick}>
          {button.label}
        </button>
      ))}
    </div>
  )
}));
vi.mock('@/config/styleddatagrid', () => ({
  StyledDataGrid: (props: StubGridProps) => {
    const Toolbar = props.slots?.toolbar;
    return (
      <div>
        {Toolbar && <Toolbar {...props.slotProps?.toolbar} />}
        {(props.rows ?? []).map(row => (
          <div key={row.id} data-testid="grid-row">
            {row.treeTag}
          </div>
        ))}
      </div>
    );
  }
}));

interface StubGridProps {
  rows?: Array<{ id: number; treeTag: string }>;
  slots?: { toolbar?: React.ComponentType<Record<string, unknown>> };
  slotProps?: { toolbar?: Record<string, unknown> };
}

type RefreshAnswer = { kind: 'ok' } | { kind: 'status'; status: number } | { kind: 'network-error' };

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

function installFetch(refreshAnswers: RefreshAnswer[], listReadsToFailAfterRebuild = 0) {
  const refreshCalls: Array<{ url: string; init?: RequestInit }> = [];
  let listCalls = 0;
  let viewRebuilt = false;
  let listFailuresServed = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('/api/refreshviews/')) {
      refreshCalls.push({ url, init });
      const answer = refreshAnswers[refreshCalls.length - 1] ?? { kind: 'ok' };
      if (answer.kind === 'network-error') throw new TypeError('Failed to fetch');
      if (answer.kind === 'status') return jsonResponse({ error: 'rebuild failed' }, answer.status);
      viewRebuilt = true;
      return jsonResponse({ success: true });
    }
    listCalls++;
    if (viewRebuilt && listFailuresServed < listReadsToFailAfterRebuild) {
      listFailuresServed++;
      return jsonResponse({ error: 'list unavailable' }, 503);
    }
    return jsonResponse({ output: [{ id: 1, treeTag: viewRebuilt ? RESTORED_TREE_TAG : STALE_TREE_TAG }], totalCount: 1 });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { refreshCalls, listCallCount: () => listCalls };
}

async function renderGridShowingStaleRow() {
  render(
    <SWRConfig value={{ provider: () => new Map(), revalidateOnFocus: false, dedupingInterval: 0 }}>
      <ViewFullTableDataGrid />
    </SWRConfig>
  );
  await screen.findByText(STALE_TREE_TAG);
  return userEvent.setup();
}

describe('ViewFullTableDataGrid Reset View', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    selectedScope.plotID = TEST_PLOT_ID;
    selectedScope.censusID = TEST_CENSUS_ID;
  });

  it.each([
    { label: 'no census', plotID: TEST_PLOT_ID as number | undefined, censusID: undefined as number | undefined },
    { label: 'no plot', plotID: undefined, censusID: TEST_CENSUS_ID },
    { label: 'neither a plot nor a census', plotID: undefined, censusID: undefined }
  ])('sends nothing and shows the failure message when $label is selected, because a bodyless request rebuilds the whole site', async scope => {
    selectedScope.plotID = scope.plotID;
    selectedScope.censusID = scope.censusID;
    const { refreshCalls } = installFetch([{ kind: 'ok' }]);
    render(
      <SWRConfig value={{ provider: () => new Map(), revalidateOnFocus: false, dedupingInterval: 0 }}>
        <ViewFullTableDataGrid />
      </SWRConfig>
    );
    const user = userEvent.setup();

    await user.click(await screen.findByRole('button', { name: RESET_VIEW_LABEL }));

    expect(await screen.findByRole('alert')).toHaveTextContent(REFRESH_FAILURE_MESSAGE);
    console.log('[reset view] refresh requests with scope', JSON.stringify(scope), '->', refreshCalls.length);
    expect(refreshCalls, 'a refresh request without a plot and census would rebuild the view for every census of the site').toEqual([]);
  });

  it('POSTs the plot and census scope to the viewfulltable refresh endpoint', async () => {
    const { refreshCalls } = installFetch([{ kind: 'ok' }]);
    const user = await renderGridShowingStaleRow();

    await user.click(screen.getByRole('button', { name: RESET_VIEW_LABEL }));

    await waitFor(() => expect(refreshCalls).toHaveLength(1));
    const [{ url, init }] = refreshCalls;
    console.log('[reset view] request:', url, JSON.stringify({ method: init?.method, body: init?.body }));
    expect(url).toBe(REFRESH_ENDPOINT);
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ plotID: TEST_PLOT_ID, censusID: TEST_CENSUS_ID });
  });

  it('reloads the grid after the view is rebuilt, showing the rebuilt row, and clears the loading overlay', async () => {
    const { listCallCount } = installFetch([{ kind: 'ok' }]);
    const user = await renderGridShowingStaleRow();
    const listCallsBeforeReset = listCallCount();

    await user.click(screen.getByRole('button', { name: RESET_VIEW_LABEL }));

    expect(await screen.findByText(RESTORED_TREE_TAG)).toBeInTheDocument();
    expect(screen.queryByText(STALE_TREE_TAG)).not.toBeInTheDocument();
    expect(listCallCount(), 'the grid refetched its rows').toBeGreaterThan(listCallsBeforeReset);
    expect(setLoadingMock).toHaveBeenCalledWith(true, expect.any(String));
    expect(setLoadingMock).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    { label: 'answers 500', answer: { kind: 'status', status: 500 } as RefreshAnswer },
    { label: 'cannot be reached', answer: { kind: 'network-error' } as RefreshAnswer }
  ])('shows an error, logs it and does not reload when the refresh $label', async ({ answer }) => {
    const { listCallCount } = installFetch([answer]);
    const user = await renderGridShowingStaleRow();
    const listCallsBeforeReset = listCallCount();

    await user.click(screen.getByRole('button', { name: RESET_VIEW_LABEL }));

    expect(await screen.findByRole('alert')).toHaveTextContent(REFRESH_FAILURE_MESSAGE);
    expect(loggerErrorMock).toHaveBeenCalled();
    expect(listCallCount(), 'a failed rebuild must not pretend to have refreshed the grid').toBe(listCallsBeforeReset);
    expect(screen.getByText(STALE_TREE_TAG)).toBeInTheDocument();
    expect(setLoadingMock).toHaveBeenLastCalledWith(false);
  });

  it('works again on the next click after a failed attempt', async () => {
    const { refreshCalls } = installFetch([{ kind: 'status', status: 500 }, { kind: 'ok' }]);
    const user = await renderGridShowingStaleRow();

    await user.click(screen.getByRole('button', { name: RESET_VIEW_LABEL }));
    await screen.findByRole('alert');
    await user.click(screen.getByRole('button', { name: RESET_VIEW_LABEL }));

    expect(await screen.findByText(RESTORED_TREE_TAG)).toBeInTheDocument();
    expect(refreshCalls).toHaveLength(2);
  });

  it('works again on the next click after a successful one', async () => {
    const { refreshCalls } = installFetch([{ kind: 'ok' }, { kind: 'ok' }]);
    const user = await renderGridShowingStaleRow();

    await user.click(screen.getByRole('button', { name: RESET_VIEW_LABEL }));
    await screen.findByText(RESTORED_TREE_TAG);
    await user.click(screen.getByRole('button', { name: RESET_VIEW_LABEL }));

    await waitFor(() => expect(refreshCalls).toHaveLength(2));
  });
});

describe('Reset View when the grid cannot reload its rows after the rebuild', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("shows the grid's own load failure and still lets the next click reload the grid", async () => {
    const { refreshCalls } = installFetch([{ kind: 'ok' }, { kind: 'ok' }], 1);
    const user = await renderGridShowingStaleRow();

    await user.click(screen.getByRole('button', { name: RESET_VIEW_LABEL }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Error fetching data');
    await user.click(screen.getByRole('button', { name: RESET_VIEW_LABEL }));

    expect(await screen.findByText(RESTORED_TREE_TAG)).toBeInTheDocument();
    expect(refreshCalls).toHaveLength(2);
  });
});
