import { setImmediate } from 'node:timers/promises';
import React from 'react';
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { mutate } from 'swr';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { LocalizationProvider } from '@mui/x-date-pickers';
import { AdapterMoment } from '@mui/x-date-pickers/AdapterMoment';
import MultilineMeasurementsDataGrid from '@/components/datagrids/applications/multiline/multilinemeasurementsdatagrid';

vi.unmock('@/config/datamapper');
vi.unmock('@/lib/db/definitions/views');
vi.unmock('@/lib/db/definitions/zones');
vi.unmock('@/lib/db/definitions/personnel');
vi.unmock('@/lib/db/definitions/core');
vi.unmock('@/lib/db/definitions/taxonomies');
vi.mock('@/app/contexts/compat-hooks', () => {
  const site = { schemaName: 'testschema', siteName: 'Test Site' };
  const plot = { plotID: 1, plotName: 'Test Plot' };
  const census = { plotID: 1, censusIDs: [1], plotCensusNumber: 1, dateRanges: [{ censusID: 1 }] };
  return { useSiteContext: () => site, usePlotContext: () => plot, useOrgCensusContext: () => census };
});

const BULKCRUD_ENDPOINT = '/api/bulkcrud';
const WIRE_CHOICES: Record<string, object[]> = {
  trees: [
    { treeTag: '1179', censusID: 1 },
    { treeTag: '1794', censusID: 1 }
  ],
  stems: [{ stemTag: '1', censusID: 1 }],
  quadrats: [{ quadratName: 'Q01', plotID: 1, isActive: 1 }],
  species: [{ speciesCode: 'ACERRU' }],
  attributes: [{ code: 'A', description: 'Alive', status: 'alive' }]
};
const NON_ZERO_FIRST_VALUE = '7';
const TYPED_VALUES = { lx: '1.25', ly: '2.5', dbh: '12.345678', hom: '1.3', description: 'Field note' };

function cellFor(field: string): HTMLElement {
  return document.querySelector<HTMLElement>(`.MuiDataGrid-row [data-field="${field}"]`)!;
}

function describeCell(field: string): string {
  const cell = cellFor(field);
  return `${field}: editing=${cell.classList.contains('MuiDataGrid-cell--editing')} inputs=${cell.querySelectorAll('input').length} text=${JSON.stringify(cell.textContent)}`;
}

async function openEditor(user: ReturnType<typeof userEvent.setup>, field: string): Promise<HTMLInputElement> {
  await user.dblClick(cellFor(field));
  await waitFor(() => expect(cellFor(field).querySelector('input'), `no input opened; ${describeCell(field)}`).not.toBeNull());
  return cellFor(field).querySelector('input')!;
}

async function typeInto(user: ReturnType<typeof userEvent.setup>, field: string, value: string) {
  const input = await openEditor(user, field);
  await user.clear(input);
  if (value) await user.type(input, value);
  await user.keyboard('{Enter}');
  await waitFor(() => expect(cellFor(field).querySelector('input'), `editor stayed open; ${describeCell(field)}`).toBeNull());
}

function installManualEntryServer(speciesState: 'ready' | 'empty' | 'failed' = 'ready', tagGate?: Promise<void>) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const list = /\/api\/fetchall\/(\w+)\//.exec(String(input))?.[1];
    if (!list) return Response.json({});
    if (list === 'trees' || list === 'stems') await tagGate;
    if (list === 'species' && speciesState === 'failed') return Response.json({ error: 'Unavailable' }, { status: 503 });
    return Response.json(list === 'species' && speciesState === 'empty' ? [] : WIRE_CHOICES[list]);
  });
}

function renderManualEntry() {
  return render(
    <LocalizationProvider dateAdapter={AdapterMoment}>
      <MultilineMeasurementsDataGrid setChangesSubmitted={vi.fn()} setIsSubmittingChanges={vi.fn()} />
    </LocalizationProvider>
  );
}

afterEach(async () => {
  cleanup();
  await mutate(() => true, undefined, { revalidate: true });
  vi.restoreAllMocks();
});

describe('2a regression', () => {
  it.each(['held tags', 'empty species', 'failed species'] as const)('offers New Row with %s', async scenario => {
    const tags = Promise.withResolvers<void>();
    const speciesState = scenario === 'empty species' ? 'empty' : scenario === 'failed species' ? 'failed' : 'ready';
    const fetchSpy = installManualEntryServer(speciesState, scenario === 'held tags' ? tags.promise : undefined);
    renderManualEntry();
    try {
      const speciesFetch = await waitFor(() => {
        const replies = fetchSpy.mock.calls.flatMap(([input], index) =>
          String(input).includes('/api/fetchall/species/') ? [fetchSpy.mock.results[index]] : []
        );
        expect(replies).toHaveLength(1);
        return replies[0];
      });
      await act(async () => {
        await speciesFetch.value;
        await setImmediate();
      });
      await waitFor(() => expect(Boolean(screen.queryByRole('button', { name: /New Row/ })), `New Row should be visible with ${scenario}`).toBe(true));
      if (scenario === 'held tags') {
        const user = userEvent.setup();
        await user.click(screen.getByRole('button', { name: /New Row/ }));
        const input = await openEditor(user, 'tag');
        await user.type(input, '000draft');
        await act(async () => tags.resolve());
        expect(input).toHaveValue('000draft');
      }
    } finally {
      await act(async () => tags.resolve());
      if (scenario === 'held tags') expect(await screen.findByRole('button', { name: /New Row/ })).toBeEnabled();
    }
  });

  it.each([
    ['Tab', '000TEST', '000TEST'],
    ['Shift+Tab', '000TEST', '000TEST'],
    ['arrow then Tab', '179', '1794'],
    ['click-away', '000TEST', '000TEST'],
    ['explicit selection', '179', '1794']
  ])('retains the tree tag after %s and New Row', async (exit, typed, saved) => {
    const user = userEvent.setup();
    const fetchSpy = installManualEntryServer();
    renderManualEntry();
    const newRow = await screen.findByRole('button', { name: /New Row/ });
    await waitFor(() => expect(fetchSpy.mock.calls.filter(([input]) => String(input).includes('/api/fetchall/species/'))).toHaveLength(1));
    await user.click(newRow);
    const input = await openEditor(user, 'tag');
    await user.type(input, typed);
    expect(input).toHaveValue(typed);
    if (exit === 'Tab') await user.tab();
    if (exit === 'Shift+Tab') await user.tab({ shift: true });
    if (exit === 'arrow then Tab') {
      expect(await screen.findByRole('option', { name: saved })).toBeVisible();
      await user.keyboard('{ArrowDown}{ArrowDown}{Tab}');
    }
    if (exit === 'explicit selection') await user.click(await screen.findByRole('option', { name: saved }));
    await user.click(newRow);
    await waitFor(() => expect(document.querySelectorAll('.MuiDataGrid-row')).toHaveLength(2));
    expect(cellFor('tag').textContent?.trim(), 'the first row keeps the tag after adding a second row').toBe(saved);
  });

  it.each(['Tab', 'click-away'])('keeps a typed complete code after %s and New Row', async exit => {
    const user = userEvent.setup();
    installManualEntryServer();
    renderManualEntry();
    const newRow = await screen.findByRole('button', { name: /New Row/ });
    await user.click(newRow);
    await user.type(await openEditor(user, 'codes'), 'A');
    expect(await screen.findByRole('option', { name: 'A' })).toBeVisible();
    if (exit === 'Tab') await user.tab();
    else await user.click(cellFor('description'));
    await waitFor(() => expect(cellFor('codes').querySelector('input')).toBeNull());
    await user.click(newRow);
    await waitFor(() => expect(document.querySelectorAll('.MuiDataGrid-row')).toHaveLength(2));
    expect(cellFor('codes').textContent?.trim(), 'the first row retains code A after adding a second row').toBe('A');
    await openEditor(user, 'codes');
    expect(within(cellFor('codes')).getByText('A', { exact: true })).toBeVisible();
  });

  it('keeps a typed value and selected codes when a failed species lookup recovers', async () => {
    const user = userEvent.setup();
    const network = installManualEntryServer('failed');
    renderManualEntry();
    const retry = await screen.findByRole('button', { name: 'Retry species choices' });
    await user.click(screen.getByRole('button', { name: /New Row/ }));
    const codes = await openEditor(user, 'codes');
    await user.click(codes);
    await user.click(await screen.findByRole('option', { name: 'A' }));
    const input = await openEditor(user, 'spcode');
    await user.type(input, 'Acerru');
    const originalFetch = network.getMockImplementation()!;
    network.mockImplementation((url, init) =>
      String(url).includes('/api/fetchall/species/') ? Promise.resolve(Response.json(WIRE_CHOICES.species)) : originalFetch(url, init)
    );
    await user.click(retry);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry species choices' })).toBeNull());
    expect(cellFor('spcode')).toHaveTextContent('Acerru');
    expect(cellFor('codes')).toHaveTextContent('A');
    expect(network.mock.calls.filter(([url]) => String(url).includes('/api/fetchall/species/'))).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: /Discard all changes/ }));
    expect(document.querySelectorAll('.MuiDataGrid-row')).toHaveLength(0);
  });
});

describe('Manual measurement entry cells (#635)', () => {
  let fetchSpy: MockInstance<typeof fetch>;

  beforeEach(async () => {
    fetchSpy = installManualEntryServer();
    renderManualEntry();
    await waitFor(() => expect(fetchSpy.mock.calls.filter(([input]) => String(input).includes('/api/fetchall/species/'))).toHaveLength(1));
    await userEvent.click(await screen.findByRole('button', { name: /New Row/ }));
  });

  it.each(Object.keys(TYPED_VALUES))('opens an input in the %s cell', async field => {
    await openEditor(userEvent.setup(), field);
  });

  it.each(['tag', 'stemtag', 'spcode', 'quadrat', 'codes'])('keeps the pick list in the %s cell', async field => {
    expect(await openEditor(userEvent.setup(), field)).toHaveAttribute('role', 'combobox');
  });

  it('keeps the date picker in the date cell', async () => {
    await openEditor(userEvent.setup(), 'date');
    expect(cellFor('date').querySelector('button[aria-label^="Choose date"]'), describeCell('date')).not.toBeNull();
  });

  it.each([
    ['typed', TYPED_VALUES, TYPED_VALUES],
    ['cleared and zero', { lx: '0', ly: '0', dbh: '', hom: '' }, { lx: '0', ly: '0', dbh: null, hom: null }]
  ])('submits %s values as entered', async (_name, entered, submitted) => {
    const user = userEvent.setup();
    for (const [field, value] of Object.entries({ tag: 'WE0001', spcode: 'ACERRU', quadrat: 'Q01', ...entered })) {
      if (value === '0' || value === '') await typeInto(user, field, NON_ZERO_FIRST_VALUE);
      await typeInto(user, field, value);
    }
    await user.dblClick(cellFor('date'));
    await waitFor(() => expect(cellFor('date').querySelector('[role="spinbutton"]')).not.toBeNull());
    await user.click(cellFor('date').querySelector('[role="spinbutton"]')!);
    await user.keyboard('06152024');
    await user.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Finalize Changes/ }), document.querySelector('.MuiDataGrid-row')?.textContent ?? '').toBeEnabled()
    );
    await user.click(screen.getByRole('button', { name: /Finalize Changes/ }));
    const request = fetchSpy.mock.calls.find(([input]) => String(input) === BULKCRUD_ENDPOINT);
    const [row] = Object.values(JSON.parse(String(request?.[1]?.body)).fileRowSet);
    console.log('[#635] submitted row:', JSON.stringify(row));
    expect(row).toMatchObject(submitted);
  });
});
