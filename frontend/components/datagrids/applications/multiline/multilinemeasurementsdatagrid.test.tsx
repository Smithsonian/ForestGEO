import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { LocalizationProvider } from '@mui/x-date-pickers';
import { AdapterMoment } from '@mui/x-date-pickers/AdapterMoment';
import MultilineMeasurementsDataGrid from '@/components/datagrids/applications/multiline/multilinemeasurementsdatagrid';
import * as clientMacros from '@/components/client/clientmacros';

vi.unmock('@/lib/db/definitions/views');
vi.unmock('@/lib/db/definitions/zones');
vi.unmock('@/lib/db/definitions/personnel');
vi.unmock('@/lib/db/definitions/core');
vi.unmock('@/lib/db/definitions/taxonomies');
vi.mock('@/app/contexts/compat-hooks', () => {
  const site = { schemaName: 'testschema', siteName: 'Test Site' };
  const plot = { plotID: 1, plotName: 'Test Plot' };
  const census = { plotCensusNumber: 1, dateRanges: [{ censusID: 1 }] };
  return { useSiteContext: () => site, usePlotContext: () => plot, useOrgCensusContext: () => census };
});

const BULKCRUD_ENDPOINT = '/api/bulkcrud';
const PICK_LIST_OPTIONS = { treeTag: [], stemTag: [], quadratName: ['Q01'], speciesCode: ['ACERRU'], codes: ['A'] };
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

describe('Manual measurement entry cells (#635)', () => {
  let fetchSpy: MockInstance<typeof fetch>;
  let optionsSpy: MockInstance<typeof clientMacros.loadSelectableOptions>;

  beforeEach(async () => {
    optionsSpy = vi.spyOn(clientMacros, 'loadSelectableOptions').mockImplementation(async (_site, _plot, _census, setOptions) => setOptions(PICK_LIST_OPTIONS));
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({}));
    render(
      <LocalizationProvider dateAdapter={AdapterMoment}>
        <MultilineMeasurementsDataGrid setChangesSubmitted={vi.fn()} setIsSubmittingChanges={vi.fn()} />
      </LocalizationProvider>
    );
    await userEvent.click(await screen.findByRole('button', { name: /New Row/ }));
  });

  afterEach(() => {
    optionsSpy.mockRestore();
    fetchSpy.mockRestore();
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
