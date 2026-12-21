import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { mutate, SWRConfig } from 'swr';
import { afterEach, expect, it, vi } from 'vitest';
import { ChoiceNotices } from '@/components/client/choicenotices';
import { buildEditableFieldsDiffForSurface } from '@/components/datagrids/measurementscommonsutils';
import type { OrgCensusRDS } from '@/lib/db/definitions/timekeeping';
import { queryKey } from './queryKey';
import { type ChoiceList, choiceScopeForSelection, invalidateChoices, tagChoicesForDiff } from './selectOptions';
import { useSelectOptions } from './useSelectOptions';

vi.unmock('@/config/datamapper');

const site = { schemaName: 'forestgeo_testing_choices' };
const plot = { plotID: 22 };
const census: OrgCensusRDS = {
  ...plot,
  plotCensusNumber: 3,
  censusIDs: [6],
  dateRanges: [{ censusID: 6 }, { censusID: 5 }],
  description: '',
  isActive: true
};
const lists = ['species', 'attributes', 'quadrats', 'trees', 'stems'] as const;
const fields = { species: 'SpeciesCode', attributes: 'code', quadrats: 'QuadratName', trees: 'TreeTag', stems: 'stemTag' };
const labels = { species: 'species', attributes: 'code', quadrats: 'quadrat', trees: 'tree tag', stems: 'stem tag' };
const scope = choiceScopeForSelection(site, plot, census);
const fixtures = {
  species: [{ SpeciesCode: 'QURU' }, { speciesCode: 'ACRU' }, { SpeciesCode: 'ACRU' }, { SpeciesCode: '  ' }, { SpeciesCode: null }],
  attributes: [{ Code: 'M', Description: 'Missing', Status: 'active' }, { code: 'A' }],
  quadrats: [
    { QuadratName: 'Shared', PlotID: 22, IsActive: 1 },
    { quadratName: 'Shared', plotID: 23, isActive: true },
    { quadratName: 'Foreign', plotID: 23, isActive: 1 },
    { quadratName: 'Inactive', plotID: 22, isActive: 0 },
    { id: 1, quadratID: 2, quadratName: 'Mapped inactive', plotID: 22 }
  ],
  trees: [
    { TreeTag: '0017', CensusID: 5 },
    { treeTag: '0017', censusID: 6 },
    { TreeTag: ' aB ', CensusID: 6 }
  ],
  stems: [
    { stemTag: '001', censusID: 6 },
    { id: 1, stemGUID: 2, censusID: 5 }
  ]
};

const config = { dedupingInterval: 2000, focusThrottleInterval: 5000, revalidateOnFocus: true, revalidateOnReconnect: true, shouldRetryOnError: true };
const localCache = () => new Map();
const providerEvents = new EventTarget();
const onProviderEvent = (name: string) => (callback: () => void) => {
  const listener = () => callback();
  providerEvents.addEventListener(name, listener);
  return () => providerEvents.removeEventListener(name, listener);
};
function Isolated({ children }: PropsWithChildren) {
  return (
    <SWRConfig value={{ ...config, provider: localCache, initFocus: onProviderEvent('focus'), initReconnect: onProviderEvent('online') }}>{children}</SWRConfig>
  );
}
function DefaultCache({ children }: PropsWithChildren) {
  return <SWRConfig value={config}>{children}</SWRConfig>;
}

function deferred() {
  let resolve!: (response: Response) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function transport(reply: (list: ChoiceList, url: URL) => Promise<Response> | Response = list => Response.json(fixtures[list])) {
  const fetchMock = vi.fn(async (url: string, _options: RequestInit) => {
    const list = lists.find(list => url.startsWith(`/api/fetchall/${list}/`));
    if (!list) throw new Error('Unexpected request');
    return reply(list, new URL(url, 'http://localhost'));
  });
  vi.stubGlobal('fetch', fetchMock);
  return {
    fetchMock,
    reads: (list: ChoiceList) => fetchMock.mock.calls.filter(([url]) => url.startsWith(`/api/fetchall/${list}/`)).map(([url]) => url)
  };
}

function Consumer({
  list = 'trees',
  name = 'first',
  mode = 'all',
  siteSelected = true,
  mismatch = false
}: {
  list?: ChoiceList;
  name?: string;
  mode?: 'all' | 'codes';
  siteSelected?: boolean;
  mismatch?: boolean;
}) {
  const choices = useSelectOptions(siteSelected ? site : undefined, plot, census, mode);
  return (
    <section aria-label={name}>
      <div aria-label={`${name} options`}>{choices[list].options.join(', ')}</div>
      <input aria-label={`${name} field`} onFocus={choices[list].focus} />
      <ChoiceNotices choices={choices} lists={[list]} mismatchLists={mismatch ? [list] : undefined} />
    </section>
  );
}

const useAll = () => useSelectOptions(site, plot, census, 'all');
const flush = async () => {
  await act(async () => {});
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('publishes each shaped response independently and uses the selected scope despite stale cookies', async () => {
  const tags = deferred();
  const { fetchMock, reads } = transport(list => (list === 'trees' ? tags.promise : Response.json(fixtures[list])));
  document.cookie = 'plotID=99';
  document.cookie = 'censusID=99';
  const { result } = renderHook(useAll, { wrapper: Isolated });
  try {
    await waitFor(() => expect(result.current.species.options).toEqual(['ACRU', 'QURU']));
    expect(result.current.trees).toMatchObject({ enabled: true, pending: true, status: 'loading', options: [] });
    expect(result.current.attributes.metadata.get('M')).toEqual({ code: 'M', description: 'Missing', status: 'active' });
    expect(result.current.quadrats.options).toEqual(['Shared']);
    expect(result.current.stems.options).toEqual(['001']);
    expect(reads('species')).toEqual([`/api/fetchall/species/0/0?schema=${site.schemaName}`]);
    expect(reads('attributes')).toEqual([`/api/fetchall/attributes/0/0?schema=${site.schemaName}`]);
    expect(reads('quadrats')).toEqual([`/api/fetchall/quadrats/22/0?schema=${site.schemaName}&plotID=22`]);
    expect(reads('trees')).toEqual([`/api/fetchall/trees/22/3?schema=${site.schemaName}&plotID=22&censusID=6`]);
    expect(reads('stems')).toEqual([`/api/fetchall/stems/22/3?schema=${site.schemaName}&plotID=22&censusID=6`]);
    expect(fetchMock.mock.calls.map(([, options]) => options)).toEqual(lists.map(() => ({ credentials: 'include' })));
  } finally {
    await act(async () => tags.resolve(Response.json(fixtures.trees)));
    document.cookie = 'plotID=; Max-Age=0';
    document.cookie = 'censusID=; Max-Age=0';
  }
  expect(result.current.trees.options).toEqual([' aB ', '0017']);
});

it('enables just codes in codes mode and disables reads when their selected context is missing', async () => {
  const { reads, fetchMock } = transport();
  const { result, rerender } = renderHook(
    ({ selection, selectedPlot, mode }: { selection?: typeof site; selectedPlot?: typeof plot; mode: 'all' | 'codes' }) =>
      useSelectOptions(selection, selectedPlot, census, mode),
    { wrapper: Isolated, initialProps: { mode: 'all' } }
  );
  for (const list of lists) expect(result.current[list]).toMatchObject({ enabled: false, pending: false, status: undefined });
  act(() => result.current.trees.retry());
  expect(fetchMock).toHaveBeenCalledTimes(0);
  rerender({ selection: site, selectedPlot: plot, mode: 'codes' });
  await waitFor(() => expect(result.current.attributes.options).toEqual(['A', 'M']));
  expect(fetchMock).toHaveBeenCalledTimes(1);
  rerender({ selection: site, mode: 'all' });
  await waitFor(() => expect(result.current.species.status).toBe('ready'));
  expect(result.current.quadrats.enabled).toBe(false);
  rerender({ selection: site, selectedPlot: { plotID: 23 }, mode: 'all' });
  await waitFor(() => expect(result.current.quadrats.options).toEqual(['Foreign', 'Shared']));
  expect(result.current.trees.enabled).toBe(false);
  expect(result.current.stems.enabled).toBe(false);
  expect(reads('attributes')).toHaveLength(1);
  expect(reads('trees')).toHaveLength(0);
});

it('disables all choices for the missing schema sentinel despite a stale cookie', async () => {
  document.cookie = 'schema=forestgeo_testing';
  try {
    expect(document.cookie).toContain('schema=forestgeo_testing');
    const { fetchMock } = transport();
    const { result } = renderHook(() => useSelectOptions({ schemaName: 'undefined' }, plot, census, 'all'), { wrapper: Isolated });
    await flush();

    const enabled = lists.filter(list => result.current[list].enabled);
    expect.soft(enabled, 'no list has a selected schema').toEqual([]);
    expect(fetchMock, 'missing selection cannot issue a cookie-backed request').not.toHaveBeenCalled();
  } finally {
    document.cookie = 'schema=; Max-Age=0';
  }
});

it('shows an unavailable species notice without a site selection', () => {
  const { fetchMock } = transport();
  render(<Consumer list="species" siteSelected={false} />, { wrapper: Isolated });

  expect(screen.getByText('Could not load species choices without the required selection.')).toBeVisible();
  expect(screen.queryByText('Loading species choices…')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Retry species choices' })).not.toBeInTheDocument();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('offers Retry for a ready species list with a mismatch', async () => {
  let species = fixtures.species;
  const { reads } = transport(list => Response.json(list === 'species' ? species : fixtures[list]));
  render(<Consumer list="species" mismatch />, { wrapper: Isolated });

  expect(await screen.findByText('ACRU, QURU')).toBeVisible();
  expect(reads('species')).toHaveLength(1);
  const button = screen.getByRole('button', { name: 'Retry species choices' });
  expect(button).toBeEnabled();
  species = [...species, { SpeciesCode: 'NEW' }];
  fireEvent.click(button);

  expect(await screen.findByText('ACRU, NEW, QURU')).toBeVisible();
  expect(reads('species')).toHaveLength(2);
});

it.each([
  { scenario: 'the initiating subscriber still mounted', withdrawInitiator: false },
  { scenario: 'queued sibling demand and the initiator unmounted', withdrawInitiator: true }
])('shares an incomplete species Retry failure with $scenario', async ({ withdrawInitiator }) => {
  const retry = deferred();
  const recovery = deferred();
  let speciesReads = 0;
  const { reads } = transport(list => {
    if (list !== 'species') return Response.json(fixtures[list]);
    speciesReads++;
    if (speciesReads === 1) return Response.json([]);
    if (speciesReads === 2) return retry.promise;
    return recovery.promise.then(response => response.clone());
  });
  const surface = (names: string[]) => names.map(name => <Consumer key={name} list="species" name={name} />);
  const mounted = withdrawInitiator ? ['sibling'] : ['first', 'sibling'];
  const test = render(surface(['first', 'sibling']), { wrapper: DefaultCache });
  const failureNotice = 'Could not load species choices.';
  const retryButtons = () => screen.queryAllByRole('button', { name: 'Retry species choices' });
  const focus = (name: string) => fireEvent.focus(screen.getByLabelText(`${name} field`));
  try {
    expect(await screen.findAllByText('No species choices are available.')).toHaveLength(2);
    expect(reads('species')).toHaveLength(1);
    fireEvent.click(retryButtons()[0]);
    expect(screen.getAllByText('Loading species choices…')).toHaveLength(2);
    if (withdrawInitiator) {
      focus('sibling');
      test.rerender(surface(mounted));
    }
    expect(reads('species')).toHaveLength(2);

    const [url] = reads('species');
    const key = [...queryKey('select:species', { siteSchema: site.schemaName }), url];
    await act(async () => mutate(key, undefined, { revalidate: false }));
    await act(async () => retry.resolve(Response.json([{ SpeciesCode: 'OBSOLETE' }])));

    expect.soft(screen.queryAllByText(failureNotice), 'all mounted subscribers show the incomplete Retry failure').toHaveLength(mounted.length);
    expect.soft(reads('species'), 'queued demand cannot recover a current failure').toHaveLength(2);

    const withLate = [...mounted, 'late'];
    const readsBeforeMount = reads('species').length;
    test.rerender(surface(withLate));
    await flush();
    expect.soft(screen.queryAllByText(failureNotice), 'a late subscriber shares the failure notice').toHaveLength(withLate.length);
    expect.soft(reads('species'), 'mounting on the failed key does not recover it').toHaveLength(readsBeforeMount);
    for (const name of withLate) {
      expect(screen.getByLabelText(`${name} options`)).toBeEmptyDOMElement();
      const readsBeforeFocus = reads('species').length;
      focus(name);
      await flush();
      expect.soft(reads('species'), `focusing ${name} leaves recovery to Retry`).toHaveLength(readsBeforeFocus);
    }

    const buttons = retryButtons();
    expect.soft(buttons, 'all subscribers can explicitly Retry').toHaveLength(withLate.length);
    for (const button of buttons) expect(button).toBeEnabled();
    act(() => {
      for (const button of buttons) fireEvent.click(button);
    });
    expect(reads('species'), 'all explicit retries share one read').toHaveLength(3);
    await act(async () => recovery.resolve(Response.json([{ SpeciesCode: 'FRESH' }])));
    for (const name of withLate) expect(screen.getByLabelText(`${name} options`)).toHaveTextContent(/^FRESH$/);
    expect(screen.queryAllByText(failureNotice)).toHaveLength(0);
    expect(retryButtons()).toHaveLength(0);
    expect(reads('species')).toHaveLength(3);
  } finally {
    await act(async () => {
      retry.resolve(Response.json([]));
      recovery.resolve(Response.json([]));
    });
    test.unmount();
    await mutate(() => true, undefined, { revalidate: true });
  }
});

it.each(lists)('distinguishes delayed, empty, HTTP, invalid JSON and invalid mapping for %s and recovers once', async list => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
  let reply = deferred();
  const { reads } = transport(current => (current === list ? reply.promise.then(response => response.clone()) : Response.json(fixtures[current])));
  const test = render(<Consumer list={list} />, { wrapper: Isolated });
  const label = labels[list];
  const retry = () => screen.getByRole('button', { name: `Retry ${label} choices` });
  const settle = (response: Response) => act(async () => reply.resolve(response));
  const retryWith = async (response: Response) => {
    reply = deferred();
    fireEvent.click(retry());
    await flush();
    expect(screen.getByRole('status')).toHaveTextContent(`Loading ${label} choices…`);
    await settle(response);
  };

  expect(reads(list)).toHaveLength(1);
  expect(screen.getByRole('status')).toHaveTextContent(`Loading ${label} choices…`);
  await settle(Response.json([]));
  expect(screen.getByRole('status')).toHaveTextContent(`No ${label} choices are available.`);
  fireEvent.focus(screen.getByLabelText('first field'));
  expect(reads(list)).toHaveLength(1);

  await retryWith(Response.json({ secret: 'private payload' }, { status: 503 }));
  expect(screen.getByRole('status')).toHaveTextContent(`Could not load ${label} choices.`);
  expect(screen.queryByText(/private payload/)).toBeNull();
  await retryWith(new Response('{'));
  expect(screen.getByRole('status')).toHaveTextContent(`Could not load ${label} choices.`);
  await retryWith(Response.json([{ unexpected: true }]));
  expect(screen.getByRole('status')).toHaveTextContent(`Could not load ${label} choices.`);

  await act(async () => {
    await vi.advanceTimersByTimeAsync(6000);
    providerEvents.dispatchEvent(new Event('focus'));
    providerEvents.dispatchEvent(new Event('online'));
    fireEvent.focus(screen.getByLabelText('first field'));
    await vi.advanceTimersByTimeAsync(1);
  });
  test.rerender(
    <>
      <Consumer list={list} />
      <Consumer list={list} name="late" />
    </>
  );
  expect(reads(list)).toHaveLength(4);
  expect(screen.getAllByText(`Could not load ${label} choices.`)).toHaveLength(2);

  reply = deferred();
  for (const button of screen.getAllByRole('button', { name: `Retry ${label} choices` })) fireEvent.click(button);
  await settle(Response.json(fixtures[list]));
  expect(reads(list)).toHaveLength(5);
  const recovered = screen.getByLabelText('first options').textContent;
  expect(recovered).toBeTruthy();
  expect(screen.getByLabelText('late options').textContent).toBe(recovered);
  await act(async () => vi.advanceTimersByTimeAsync(config.dedupingInterval + 1));
  test.rerender(<Consumer key="warm" list={list} name="warm" />);
  await act(async () => vi.advanceTimersToNextFrame());
  expect(screen.getByLabelText('warm options').textContent).toBe(recovered);
  expect(reads(list), 'a new warm subscriber does not refetch after dedupe').toHaveLength(5);
});

it.each([
  { field: 'Description', row: { Description: false } },
  { field: 'Status', row: { Status: 0 } }
])('fails code choices with malformed $field and restores metadata on Retry', async ({ row }) => {
  let rows: unknown[] = [{ Code: 'M', ...row }];
  const { reads } = transport(() => Response.json(rows));
  const { result } = renderHook(() => useSelectOptions(site, plot, census, 'codes'), { wrapper: Isolated });
  await flush();

  expect(reads('attributes')).toHaveLength(1);
  expect(result.current.attributes, 'malformed metadata fails the list without publishing choices').toMatchObject({
    status: 'failed',
    options: [],
    retryable: true
  });
  expect(result.current.attributes.metadata.size).toBe(0);

  rows = fixtures.attributes;
  await act(async () => result.current.attributes.focus());
  expect(reads('attributes'), 'a failed list requires explicit Retry').toHaveLength(1);
  await act(async () => result.current.attributes.retry());

  expect(reads('attributes')).toHaveLength(2);
  expect(result.current.attributes).toMatchObject({ status: 'ready', options: ['A', 'M'] });
  expect(result.current.attributes.metadata.get('M')).toEqual({ code: 'M', description: 'Missing', status: 'active' });
});

it.each([
  { kind: 'missing', row: {} },
  { kind: 'null', row: { Description: null, Status: null } }
])('keeps code choices with $kind metadata', async ({ row }) => {
  const { reads } = transport(() => Response.json([{ Code: 'M', ...row }]));
  const { result } = renderHook(() => useSelectOptions(site, plot, census, 'codes'), { wrapper: Isolated });
  await flush();

  expect(reads('attributes')).toHaveLength(1);
  expect(result.current.attributes).toMatchObject({ status: 'ready', options: ['M'] });
  expect(result.current.attributes.metadata.get('M')).toEqual({ code: 'M', description: undefined, status: null });
});

it('keeps retained choices stale only while refreshing or after a failed retry', async () => {
  let held: ReturnType<typeof deferred> | undefined;
  let description = 'Original';
  const { reads } = transport(list => {
    if (list === 'species' && held) return held.promise;
    if (list === 'attributes') return Response.json([{ Code: 'M', Description: description, Status: 'active' }]);
    return Response.json(fixtures[list]);
  });
  const { result } = renderHook(useAll, { wrapper: Isolated });
  await waitFor(() => expect(result.current.species.status).toBe('ready'));
  const options = result.current.species.options;
  held = deferred();
  await act(async () => result.current.species.retry());
  expect(result.current.species).toMatchObject({ status: 'loading', pending: true, stale: true });
  expect(result.current.species.options).toBe(options);
  await act(async () => held?.reject(new Error('private failure')));
  expect(result.current.species).toMatchObject({ status: 'failed', pending: false, stale: true });
  expect(result.current.species.options).toBe(options);
  held = undefined;
  await act(async () => result.current.species.retry());
  expect(result.current.species).toMatchObject({ status: 'ready', stale: false, options });
  expect(reads('species')).toHaveLength(3);
  expect(result.current.attributes.metadata.get('M')?.description).toBe('Original');
  description = 'Updated';
  await act(async () => result.current.attributes.retry());
  expect(result.current.attributes.metadata.get('M')?.description).toBe('Updated');
  expect(reads('attributes')).toHaveLength(2);
});

it('keeps natural scopes through overlapping A → B → A reads and partitions census groups', async () => {
  const a = deferred();
  const b = deferred();
  const { reads } = transport((list, url) => {
    if (list === 'species') return url.searchParams.get('schema') === site.schemaName ? a.promise : b.promise;
    if (list === 'trees' && url.pathname.endsWith('/4')) return Response.json([{ TreeTag: 'New', CensusID: 7 }]);
    return Response.json(fixtures[list]);
  });
  const { result, rerender } = renderHook(({ selectedSite, selectedPlot, group }) => useSelectOptions(selectedSite, selectedPlot, group, 'all'), {
    wrapper: Isolated,
    initialProps: { selectedSite: site, selectedPlot: plot, group: census }
  });
  const aProps = { selectedSite: site, selectedPlot: plot, group: census };
  try {
    rerender({ ...aProps, selectedSite: { schemaName: 'forestgeo_choices_b' } });
    await act(async () => b.resolve(Response.json([{ SpeciesCode: 'B' }])));
    expect(result.current.species.options).toEqual(['B']);
    rerender(aProps);
    expect(result.current.species).toMatchObject({ status: 'loading', options: [] });
    await act(async () => a.resolve(Response.json([{ SpeciesCode: 'A' }])));
    expect(result.current.species.options).toEqual(['A']);
    await waitFor(() => expect(result.current.trees.status).toBe('ready'));
    const tags = result.current.trees.options;
    rerender({ ...aProps, group: { ...census, censusIDs: [5, 6, 5] } });
    expect(result.current.trees.options).toBe(tags);
    expect(reads('trees')).toHaveLength(2);
    rerender({ ...aProps, group: { ...census, dateRanges: [{ censusID: 6 }] } });
    await waitFor(() => expect(result.current.trees.status).toBe('failed'));
    expect(reads('trees')).toHaveLength(3);
    rerender({ ...aProps, group: { ...census, plotCensusNumber: 4, dateRanges: [{ censusID: 7 }] } });
    await waitFor(() => expect(result.current.trees.options).toEqual(['New']));
    rerender({ ...aProps, selectedPlot: { plotID: 23 } });
    await waitFor(() => expect(result.current.quadrats.options).toEqual(['Foreign', 'Shared']));
    expect(result.current.trees.enabled).toBe(false);
    rerender(aProps);
    expect(result.current.trees.options).toBe(tags);
    expect(result.current.quadrats.options).toEqual(['Shared']);
    expect(result.current.species.options).toEqual(['A']);
    expect(reads('species')).toHaveLength(2);
    expect(reads('quadrats')).toHaveLength(3);
    expect(reads('trees')).toHaveLength(4);
  } finally {
    await act(async () => {
      a.resolve(Response.json([]));
      b.resolve(Response.json([]));
    });
  }
});

it('keeps eligible quadrat names when the site also contains a quadrat with a null plot', async () => {
  const rows = [...fixtures.quadrats, { quadratName: 'Orphan', plotID: null, isActive: true }];
  transport(list => Response.json(list === 'quadrats' ? rows : fixtures[list]));
  const { result } = renderHook(useAll, { wrapper: Isolated });
  await flush();
  expect(result.current.quadrats).toMatchObject({ status: 'ready', options: ['Shared'] });
});

it.each([
  { kind: 'missing', row: { quadratName: 'Invalid', isActive: true } },
  { kind: 'mistyped', row: { quadratName: 'Invalid', plotID: '22', isActive: true } }
])('fails quadrat choices with a $kind plot field even when an eligible quadrat is present', async ({ row }) => {
  const rows = [...fixtures.quadrats, row];
  transport(list => Response.json(list === 'quadrats' ? rows : fixtures[list]));
  const { result } = renderHook(useAll, { wrapper: Isolated });
  await flush();
  expect(result.current.quadrats).toMatchObject({ status: 'failed', options: [], stale: false });
});

it.each(['trees', 'stems'] as const)('fails %s with missing or other census IDs even if there is a valid member', async list => {
  let rows = [{ [fields[list]]: 'valid', CensusID: 6 }, { [fields[list]]: 'missing' }];
  const { reads } = transport(current => Response.json(current === list ? rows : fixtures[current]));
  const { result } = renderHook(useAll, { wrapper: Isolated });
  await waitFor(() => expect(result.current[list]).toMatchObject({ status: 'failed', options: [], stale: false }));
  rows = [{ [fields[list]]: 'foreign', CensusID: 45 }];
  await act(async () => result.current[list].retry());
  expect(result.current[list]).toMatchObject({ status: 'failed', options: [] });
  expect(reads(list)).toHaveLength(2);
});

it.each(['trees', 'stems'] as const)('rejects a fractional census ID for %s without publishing choices', async list => {
  const rows = [...fixtures[list], { [fields[list]]: 'FRACTIONAL', CensusID: 6.001 }];
  const { reads } = transport(current => Response.json(current === list ? rows : fixtures[current]));
  const { result } = renderHook(useAll, { wrapper: Isolated });
  await flush();
  expect(reads(list)).toHaveLength(1);
  expect(result.current[list], `${list} cannot accept a census ID that rounds into the group`).toMatchObject({ status: 'failed', options: [], stale: false });
});

it('classifies effective field diffs without treating other edits as tag changes', () => {
  const original = { treeTag: '007', stemTag: '001', speciesCode: 'AA', measuredDBH: 2, attributes: 'A' };
  const viewData = buildEditableFieldsDiffForSurface({ ...original, treeTag: '008' }, original, 'measurementssummary');
  expect(viewData).toEqual({ TreeTag: '008' });
  expect(tagChoicesForDiff(viewData)).toEqual(['trees']);
  const failed = buildEditableFieldsDiffForSurface({ tag: '008', rawStemTag: '002' }, { tag: '007', rawStemTag: '001' }, 'failedmeasurements');
  expect(failed).toEqual({ Tag: '008', StemTag: '002' });
  expect(tagChoicesForDiff(failed)).toEqual(['trees', 'stems']);
  expect(tagChoicesForDiff({ rawTreeTag: '008', stemTag: '002' })).toEqual(['trees', 'stems']);
  expect(tagChoicesForDiff({ attributes: 'B', Codes: 'B', MeasuredDBH: 3, SpeciesCode: 'BB' })).toEqual([]);
});

it('publishes one fresh species read when invalidation supersedes a pending Retry', async () => {
  const retry = deferred();
  const fresh = deferred();
  let speciesReads = 0;
  const { reads } = transport(list => {
    if (list !== 'species') return Response.json(fixtures[list]);
    speciesReads++;
    if (speciesReads === 1) return Response.json([]);
    if (speciesReads === 2) return retry.promise;
    return fresh.promise.then(response => response.clone());
  });
  const test = render(<Consumer list="species" />, { wrapper: DefaultCache });
  let invalidation: Promise<void> | undefined;
  try {
    const button = await screen.findByRole('button', { name: 'Retry species choices' });
    expect(reads('species')).toHaveLength(1);
    fireEvent.click(button);
    expect(reads('species')).toHaveLength(2);

    await act(async () => {
      invalidation = invalidateChoices(scope, ['species']);
    });
    await act(async () => retry.resolve(Response.json([{ SpeciesCode: 'OBSOLETE' }])));
    expect(screen.getByLabelText('first options')).toBeEmptyDOMElement();

    await act(async () => {
      fresh.resolve(Response.json([{ SpeciesCode: 'CURRENT' }]));
      await invalidation;
    });
    expect(screen.getByLabelText('first options').textContent).toBe('CURRENT');
    expect(reads('species'), 'one initial read, one Retry and one revalidation').toHaveLength(3);
  } finally {
    await act(async () => {
      retry.resolve(Response.json([]));
      fresh.resolve(Response.json([]));
      await invalidation;
    });
    test.unmount();
    await mutate(() => true, undefined, { revalidate: true });
  }
});

it.each([
  { rejects: false, focusBefore: true, late: 'during' },
  { rejects: true, focusBefore: true, late: 'during' },
  { rejects: true, focusBefore: false, late: 'inside' },
  { rejects: true, focusBefore: false, late: 'outside' }
])(
  'discards an evicted tag read with $rejects rejection, focus before settlement $focusBefore and late mount $late',
  async ({ rejects, focusBefore, late }) => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const old = deferred();
    const fresh = deferred();
    let reply = old;
    const { reads } = transport(list => (list === 'trees' ? reply.promise : Response.json(fixtures[list])));
    const surface = (second: boolean) => (
      <>
        <Consumer name="first" />
        {second && <Consumer name="late" />}
      </>
    );
    const test = render(surface(false), { wrapper: DefaultCache });
    const focus = (name: string) => fireEvent.focus(screen.getByLabelText(`${name} field`));
    try {
      expect(reads('trees')).toHaveLength(1);
      await act(async () => invalidateChoices(scope, ['trees', 'trees']));
      expect(reads('trees')).toHaveLength(1);
      if (late === 'during') test.rerender(surface(true));
      if (focusBefore) {
        focus('first');
        focus('late');
        expect(reads('trees')).toHaveLength(1);
      }
      reply = fresh;
      await act(async () => {
        if (rejects) old.reject(new Error('Obsolete network rejection'));
        else old.resolve(Response.json([{ treeTag: 'OBSOLETE', censusID: 6 }]));
      });
      expect(screen.queryByText('Could not load tree tag choices.')).toBeNull();
      expect(screen.getByLabelText('first options')).toBeEmptyDOMElement();

      if (!focusBefore) {
        expect(screen.queryByText('Loading tree tag choices…')).toBeNull();
        expect(reads('trees')).toHaveLength(1);
        if (late === 'outside') await act(async () => vi.advanceTimersByTimeAsync(config.dedupingInterval + 1));
        test.rerender(surface(true));
        expect(reads('trees')).toHaveLength(late === 'outside' ? 2 : 1);
        expect(screen.queryByText('Could not load tree tag choices.')).toBeNull();
        expect(screen.getByLabelText('late options')).toBeEmptyDOMElement();
        focus('first');
        focus('late');
        await flush();
      }
      expect(reads('trees')).toHaveLength(2);
      await act(async () => fresh.resolve(Response.json([{ treeTag: 'FRESH', censusID: 6, unusedRawTagPayload: 'omitted' }])));
      expect(screen.getByLabelText('first options')).toHaveTextContent('FRESH');
      expect(screen.getByLabelText('late options')).toHaveTextContent('FRESH');
      expect(screen.queryByText('Loading tree tag choices…')).toBeNull();
      expect(reads('trees')).toHaveLength(2);
      expect(JSON.stringify([...SWRConfig.defaultValue.cache.keys()].map(key => SWRConfig.defaultValue.cache.get(key)?.data))).not.toContain(
        'unusedRawTagPayload'
      );
    } finally {
      await act(async () => {
        old.resolve(Response.json([]));
        fresh.resolve(Response.json([]));
      });
      test.unmount();
      await mutate(() => true, undefined, { revalidate: true });
    }
  }
);

it('withdraws abandoned demand and requires Retry after a fresh failure', async () => {
  const held = deferred();
  const retryRead = deferred();
  let response = held.promise;
  const { reads } = transport(list => (list === 'trees' ? response : Response.json(fixtures[list])));
  const surface = (first: boolean) => (
    <>
      {first && <Consumer name="first" />}
      <Consumer name="other" />
    </>
  );
  const test = render(surface(true), { wrapper: DefaultCache });
  try {
    expect(reads('trees')).toHaveLength(1);
    await act(async () => invalidateChoices(scope, ['trees']));
    fireEvent.focus(screen.getByLabelText('first field'));
    test.rerender(surface(false));
    await act(async () => held.resolve(Response.json(fixtures.trees)));
    expect(reads('trees')).toHaveLength(1);
    expect(screen.getByLabelText('other options')).toBeEmptyDOMElement();
    expect(screen.queryByText('Loading tree tag choices…')).toBeNull();

    response = Promise.resolve(Response.json({ message: 'sensitive' }, { status: 503 }));
    fireEvent.focus(screen.getByLabelText('other field'));
    expect(await screen.findByText('Could not load tree tag choices.')).toBeVisible();
    fireEvent.focus(screen.getByLabelText('other field'));
    await flush();
    expect(reads('trees')).toHaveLength(2);
    response = Promise.resolve(Response.json([{ treeTag: 'Recovered', censusID: 6 }]));
    fireEvent.click(screen.getByRole('button', { name: 'Retry tree tag choices' }));
    await flush();
    expect(reads('trees')).toHaveLength(3);
    expect(screen.getByLabelText('other options')).toHaveTextContent('Recovered');

    response = retryRead.promise;
    fireEvent.focus(screen.getByLabelText('other field'));
    expect(reads('trees')).toHaveLength(3);
    await act(async () => invalidateChoices(scope, ['trees']));
    fireEvent.focus(screen.getByLabelText('other field'));
    expect(reads('trees')).toHaveLength(4);
    await act(async () => invalidateChoices(scope, ['trees']));
    expect(screen.getByLabelText('other options')).toBeEmptyDOMElement();
    fireEvent.focus(screen.getByLabelText('other field'));
    response = Promise.resolve(Response.json([{ treeTag: 'Current', censusID: 6 }]));
    await act(async () => retryRead.reject(new Error('Obsolete retry')));
    expect(reads('trees')).toHaveLength(5);
    expect(screen.getByLabelText('other options')).toHaveTextContent('Current');
  } finally {
    await act(async () => {
      held.resolve(Response.json([]));
      retryRead.resolve(Response.json([]));
    });
    test.unmount();
    await mutate(() => true, undefined, { revalidate: true });
  }
});

it('evicts only affected tag and unmounted small cache entries and preserves other census and plot choices', async () => {
  const otherCensus = { ...census, plotCensusNumber: 4, censusIDs: [7], dateRanges: [{ censusID: 7 }] };
  let value = 'OLD';
  let quadrat = 'First';
  const { reads } = transport((list, url) => {
    const censusID = Number(url.searchParams.get('censusID'));
    const plotID = Number(url.searchParams.get('plotID'));
    if (list === 'trees') return Response.json([{ treeTag: censusID === 6 ? value : 'OTHER', censusID }]);
    if (list === 'stems') return Response.json([{ stemTag: 'STEM', censusID }]);
    if (list === 'quadrats') return Response.json([{ quadratName: plotID === 22 ? quadrat : 'Other plot', plotID, isActive: true }]);
    return Response.json(fixtures[list]);
  });
  const { result, rerender, unmount } = renderHook(({ group, selectedPlot }) => useSelectOptions(site, selectedPlot, group, 'all'), {
    wrapper: DefaultCache,
    initialProps: { group: census, selectedPlot: plot }
  });
  try {
    await waitFor(() => expect(result.current.trees.options).toEqual(['OLD']));
    expect(reads('trees')).toHaveLength(1);
    expect(reads('quadrats')).toHaveLength(1);
    rerender({ group: otherCensus, selectedPlot: plot });
    await waitFor(() => expect(result.current.trees.options).toEqual(['OTHER']));
    rerender({ group: otherCensus, selectedPlot: { plotID: 23 } });
    await waitFor(() => expect(result.current.quadrats.options).toEqual(['Other plot']));
    value = 'NEW';
    quadrat = 'Updated';
    await act(async () => invalidateChoices({ ...scope, censusID: undefined }, ['trees']));
    await act(async () => invalidateChoices(scope, ['trees', 'quadrats']));
    expect(result.current.quadrats.options).toEqual(['Other plot']);
    expect(reads('quadrats')).toHaveLength(2);
    expect(reads('trees')).toHaveLength(2);
    rerender({ group: otherCensus, selectedPlot: plot });
    await waitFor(() => expect(result.current.quadrats.options).toEqual(['Updated']));
    expect(result.current.trees.options).toEqual(['OTHER']);
    const oldStem = result.current.stems.options;
    expect(result.current.trees.stale).toBe(false);
    rerender({ group: census, selectedPlot: plot });
    expect(result.current.trees).toMatchObject({ options: [], stale: false });
    expect(result.current.stems.options).toEqual(['STEM']);
    expect(reads('trees')).toHaveLength(2);
    await act(async () => result.current.trees.focus());
    expect(result.current.trees.options).toEqual(['NEW']);
    expect(reads('trees')).toHaveLength(3);
    expect(reads('quadrats')).toHaveLength(3);
    expect(reads('stems')).toHaveLength(2);
    rerender({ group: otherCensus, selectedPlot: plot });
    expect(result.current.stems.options).toBe(oldStem);
    expect(result.current.trees.options).toEqual(['OTHER']);
  } finally {
    unmount();
    await mutate(() => true, undefined, { revalidate: true });
  }
});
