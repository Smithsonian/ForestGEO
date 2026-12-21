import React from 'react';
import { act, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import MultilineAttributesDataGrid from '@/components/datagrids/applications/multiline/multilineattributesdatagrid';
import MultilineModal from '@/components/datagrids/applications/multiline/multilinemodal';
import IsolatedMultilineDataGridCommons from './isolatedmultilinedatagridcommons';
import type { ChoiceList } from '@/lib/query/selectOptions';
import type { QuadratOverlapSummary } from '@/lib/provisioning/quadrat-collection-validation';

import { mutate } from 'swr';
import { useSelectOptions } from '@/lib/query/useSelectOptions';

vi.unmock('@/config/datamapper');

vi.mock('@/lib/db/definitions/views', () => ({
  getAllTaxonomiesViewHCs: () => ({}),
  getAllViewFullTableViewsHCs: () => ({}),
  getMeasurementsSummaryViewHCs: () => ({}),
  getStemTaxonomiesViewHCs: () => ({})
}));
vi.mock('@/lib/db/definitions/zones', () => ({
  getQuadratHCs: () => ({})
}));
vi.mock('@/lib/db/definitions/personnel', () => ({
  getPersonnelHCs: () => ({})
}));
vi.mock('@/lib/db/definitions/core', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/db/definitions/core')>();
  return {
    ...actual,
    getCoreMeasurementsHCs: () => ({}),
    getFailedMeasurementsHCs: () => ({})
  };
});
vi.mock('@/lib/db/definitions/taxonomies', () => ({
  getSpeciesLimitsHCs: () => ({})
}));
const validityHarness = vi.hoisted(() => ({ triggerRefresh: vi.fn() }));
vi.mock('@/app/contexts/datavalidityprovider', () => ({
  useDataValidityContext: () => ({ triggerRefresh: validityHarness.triggerRefresh })
}));
vi.mock('@/app/contexts/compat-hooks', () => ({
  usePlotContext: () => ({ plotID: 1, plotName: 'Test Plot' }),
  useOrgCensusContext: () => ({ plotID: 1, plotCensusNumber: 1, dateRanges: [{ censusID: 1 }] }),
  useSiteContext: () => ({ schemaName: 'testschema', siteName: 'Test Site' })
}));

const NEW_ATTRIBUTE_CODE = 'ATTR100';
const EDITED_ATTRIBUTE_CODE = 'ATTR200';
const FIRST_EDITABLE_FIELD = 'code';

function getDataRows(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.MuiDataGrid-row'));
}

function codeCellText(rowIndex: number): string | null | undefined {
  return getDataRows()[rowIndex]?.querySelector(`[data-field="${FIRST_EDITABLE_FIELD}"]`)?.textContent;
}

function getCodeEditorInput(): HTMLInputElement | null {
  return document.querySelector<HTMLInputElement>(`.MuiDataGrid-row [data-field="${FIRST_EDITABLE_FIELD}"] input`);
}

function describeGridState(): string {
  const rows = getDataRows().map(row => row.textContent);
  return `rows=${JSON.stringify(rows)} codeEditorPresent=${getCodeEditorInput() !== null} activeElement=${document.activeElement?.tagName}`;
}

async function addNewRowAndWaitForEditor(user: ReturnType<typeof userEvent.setup>): Promise<HTMLInputElement> {
  await user.click(screen.getByRole('button', { name: /New Row/ }));
  await waitFor(() => expect(getCodeEditorInput(), `code editor never opened: ${describeGridState()}`).not.toBeNull());
  await waitFor(() => expect(document.activeElement, `editor not focused: ${describeGridState()}`).toBe(getCodeEditorInput()));
  return getCodeEditorInput() as HTMLInputElement;
}

describe('IsolatedMultilineDataGridCommons new-row editing (#529)', () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleErrorSpy = vi.spyOn(console, 'error');
    render(<MultilineAttributesDataGrid setChangesSubmitted={vi.fn()} setIsSubmittingChanges={vi.fn()} />);
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
  });

  it("opens the new row's first editable cell in edit mode with focus, and Enter commits it back to view mode", async () => {
    const user = userEvent.setup();
    const codeInput = await addNewRowAndWaitForEditor(user);
    await user.type(codeInput, `${NEW_ATTRIBUTE_CODE}{enter}`);

    await waitFor(() => expect(getCodeEditorInput(), `cell stayed in edit mode after Enter: ${describeGridState()}`).toBeNull());
    expect(getDataRows(), describeGridState()).toHaveLength(1);
    expect(getDataRows()[0].querySelector(`[data-field="${FIRST_EDITABLE_FIELD}"]`)?.textContent).toBe(NEW_ATTRIBUTE_CODE);
    expect(consoleErrorSpy.mock.calls.map(call => String(call[0]))).toEqual([]);
  });

  it.each(['', NEW_ATTRIBUTE_CODE])('discards a new row with draft code %j using a real click, then opens a fresh editor', async draftCode => {
    const user = userEvent.setup();
    const codeInput = await addNewRowAndWaitForEditor(user);
    if (draftCode) await user.type(codeInput, draftCode);

    await user.click(screen.getByRole('button', { name: /Discard all changes/ }));
    await waitFor(() => expect(getDataRows(), `discarded row still rendered: ${describeGridState()}`).toHaveLength(0));
    expect(screen.getByRole('button', { name: /^Save$/ })).toBeDisabled();

    const secondCodeInput = await addNewRowAndWaitForEditor(user);
    expect(getDataRows(), describeGridState()).toHaveLength(1);
    expect(secondCodeInput.value, describeGridState()).toBe('');
    await user.type(secondCodeInput, `${NEW_ATTRIBUTE_CODE}{enter}`);
    await waitFor(() => expect(getCodeEditorInput()).toBeNull());
    expect(getDataRows(), describeGridState()).toHaveLength(1);
    expect(getDataRows()[0].querySelector(`[data-field="${FIRST_EDITABLE_FIELD}"]`)?.textContent).toBe(NEW_ATTRIBUTE_CODE);
    expect(consoleErrorSpy.mock.calls.map(call => String(call[0]))).toEqual([]);
  });

  it('keeps an unsaved edit on screen when New Row is clicked, for a new row and for an edited saved row (#510)', async () => {
    const user = userEvent.setup();
    const codeInput = await addNewRowAndWaitForEditor(user);
    await user.type(codeInput, `${NEW_ATTRIBUTE_CODE}{enter}`);
    await waitFor(() => expect(getCodeEditorInput()).toBeNull());

    await addNewRowAndWaitForEditor(user);
    console.log('[#510] after New Row over an unsaved new row:', describeGridState());
    expect(getDataRows(), describeGridState()).toHaveLength(2);
    expect(codeCellText(0), `the first row lost its unsaved code: ${describeGridState()}`).toBe(NEW_ATTRIBUTE_CODE);

    await user.click(screen.getByRole('button', { name: /Discard all changes/ }));
    await waitFor(() => expect(getDataRows(), describeGridState()).toHaveLength(0));
    const savedCodeInput = await addNewRowAndWaitForEditor(user);
    await user.type(savedCodeInput, `${NEW_ATTRIBUTE_CODE}{enter}`);
    await waitFor(() => expect(getCodeEditorInput()).toBeNull());
    await user.click(screen.getByRole('button', { name: /^Save$/ }));
    await user.dblClick(getDataRows()[0].querySelector<HTMLElement>(`[data-field="${FIRST_EDITABLE_FIELD}"]`)!);
    await waitFor(() => expect(getCodeEditorInput()).not.toBeNull());
    await user.clear(getCodeEditorInput()!);
    await user.type(getCodeEditorInput()!, `${EDITED_ATTRIBUTE_CODE}{enter}`);
    await waitFor(() => expect(getCodeEditorInput()).toBeNull());

    await addNewRowAndWaitForEditor(user);
    console.log('[#510] after New Row over an edited saved row:', describeGridState());
    expect(codeCellText(0), `the saved row reverted to its last-saved code: ${describeGridState()}`).toBe(EDITED_ATTRIBUTE_CODE);
    expect(consoleErrorSpy.mock.calls.map(call => String(call[0]))).toEqual([]);
  });

  it('restores edits to a saved row while removing an unsaved new row', async () => {
    const user = userEvent.setup();
    const codeInput = await addNewRowAndWaitForEditor(user);
    await user.type(codeInput, `${NEW_ATTRIBUTE_CODE}{enter}`);
    await waitFor(() => expect(getCodeEditorInput()).toBeNull());
    await user.click(screen.getByRole('button', { name: /^Save$/ }));
    expect(screen.getByRole('button', { name: /Finalize Changes/ })).toBeEnabled();

    await user.dblClick(getDataRows()[0].querySelector<HTMLElement>(`[data-field="${FIRST_EDITABLE_FIELD}"]`)!);
    await waitFor(() => expect(getCodeEditorInput()).not.toBeNull());
    await user.clear(getCodeEditorInput()!);
    await user.type(getCodeEditorInput()!, 'CHANGED{enter}');
    await waitFor(() => expect(getCodeEditorInput()).toBeNull());

    const newCodeInput = await addNewRowAndWaitForEditor(user);
    await user.type(newCodeInput, 'UNSAVED');
    await user.click(screen.getByRole('button', { name: /Discard all changes/ }));

    await waitFor(() => expect(getDataRows(), describeGridState()).toHaveLength(1));
    expect(getDataRows()[0].querySelector(`[data-field="${FIRST_EDITABLE_FIELD}"]`)?.textContent).toBe(NEW_ATTRIBUTE_CODE);
    expect(screen.getByRole('button', { name: /^Save$/ })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Finalize Changes/ })).toBeEnabled();
    expect(consoleErrorSpy.mock.calls.map(call => String(call[0]))).toEqual([]);
  });
});

const BULKCRUD_ENDPOINT = '/api/bulkcrud';
const HTTP_STATUS_OK = 200;
const HTTP_STATUS_INTERNAL_SERVER_ERROR = 500;
const BULKCRUD_FAILURE_MESSAGE = 'Attribute code ATTR100 already exists';

function createDeferredResponse() {
  let resolveResponse: (response: Response) => void = () => {};
  const promise = new Promise<Response>(resolve => {
    resolveResponse = resolve;
  });
  return { promise, resolveResponse };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('Manual Input Form while Finalize Changes is in flight (#511)', () => {
  let deferredBulkcrud: ReturnType<typeof createDeferredResponse>;
  let fetchSpy: MockInstance<typeof fetch>;
  let handleCloseManualEntryForm: ReturnType<typeof vi.fn<() => void>>;

  function bulkcrudCallCount(): number {
    return fetchSpy.mock.calls.filter(([input]) => String(input).includes(BULKCRUD_ENDPOINT)).length;
  }

  function describeSubmitState(): string {
    const closeButton = screen.queryByRole('button', { name: 'close' });
    const finalizeButton = screen.queryByRole('button', { name: /Finalize Changes/ });
    return `closeDisabled=${closeButton?.hasAttribute('disabled')} finalizeDisabled=${finalizeButton?.hasAttribute('disabled')} bulkcrudCalls=${bulkcrudCallCount()} closeCalls=${handleCloseManualEntryForm.mock.calls.length}`;
  }

  async function saveOneRowAndFinalize(user: ReturnType<typeof userEvent.setup>) {
    const codeInput = await addNewRowAndWaitForEditor(user);
    await user.type(codeInput, `${NEW_ATTRIBUTE_CODE}{enter}`);
    await waitFor(() => expect(getCodeEditorInput()).toBeNull());
    await user.click(screen.getByRole('button', { name: /^Save$/ }));
    await user.click(screen.getByRole('button', { name: /Finalize Changes/ }));
  }

  beforeEach(() => {
    deferredBulkcrud = createDeferredResponse();
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes(BULKCRUD_ENDPOINT)) return deferredBulkcrud.promise;
      return Promise.resolve(jsonResponse(HTTP_STATUS_OK, {}));
    });
    handleCloseManualEntryForm = vi.fn<() => void>();
    render(<MultilineModal isManualEntryFormOpen handleCloseManualEntryForm={handleCloseManualEntryForm} formType="attributes" />);
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('disables Close and Finalize until the submission succeeds, then closes the form once', async () => {
    const user = userEvent.setup();
    await saveOneRowAndFinalize(user);

    await waitFor(() => expect(screen.getByRole('button', { name: 'close' }), describeSubmitState()).toBeDisabled());
    expect(screen.getByRole('button', { name: /Finalize Changes/ }), describeSubmitState()).toBeDisabled();
    expect(handleCloseManualEntryForm, describeSubmitState()).not.toHaveBeenCalled();

    await act(async () =>
      deferredBulkcrud.resolveResponse(
        jsonResponse(HTTP_STATUS_OK, { message: BULKCRUD_SUCCESS_MESSAGE, savedRowCount: 1, skippedRows: [], overlapSummary: null })
      )
    );

    await waitFor(() => expect(handleCloseManualEntryForm, describeSubmitState()).toHaveBeenCalledTimes(1));
    expect(screen.getByRole('button', { name: 'close' }), describeSubmitState()).toBeEnabled();
  });

  it('re-enables Close and keeps the form open with the server error when the submission fails', async () => {
    const user = userEvent.setup();
    await saveOneRowAndFinalize(user);
    await waitFor(() => expect(screen.getByRole('button', { name: 'close' }), describeSubmitState()).toBeDisabled());

    await act(async () => deferredBulkcrud.resolveResponse(jsonResponse(HTTP_STATUS_INTERNAL_SERVER_ERROR, { error: BULKCRUD_FAILURE_MESSAGE })));

    await waitFor(() => expect(screen.getByRole('button', { name: 'close' }), describeSubmitState()).toBeEnabled());
    expect(screen.getByText(BULKCRUD_FAILURE_MESSAGE), describeSubmitState()).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Finalize Changes/ }), describeSubmitState()).toBeEnabled();
    expect(handleCloseManualEntryForm, describeSubmitState()).not.toHaveBeenCalled();
  });
});

const HTTP_STATUS_CONFLICT = 409;
const ROLES_ENDPOINT = '/api/fetchall/roles';
const BULKCRUD_SUCCESS_MESSAGE = 'Insert to SQL successful';
const EDIT_EXISTING_ENTRIES_SENTENCE = 'Existing entries are changed by editing them in the grid.';
const READY_TO_FINALIZE_MESSAGE = 'Rows saved and ready to finalize.';
const MISSING_REQUIRED_VALUES_MESSAGE = 'Some rows are missing required values. Complete the red rows before finalizing.';
const QUADRAT_SIZE = '20';
const QUADRAT_AREA = '400';
const QUADRAT_START = '0';
const SAVE_UNCONFIRMED_MESSAGE = 'The save could not be confirmed. Check the grid before finalizing again.';
const ALL_ROWS_ALREADY_EXIST_CODE = 'ALL_ROWS_ALREADY_EXIST';
const SUBMIT_REPORT_TEST_ID = 'manual-entry-submit-report';
const EXISTING_CODE = 'A';
const SAVED_CODE = 'ATTR300';
const ADDED_WHILE_PENDING_CODE = 'ATTR301';
const EDITED_DESCRIPTION = 'edited while pending';
const DELETE_ACTION_LABEL = 'Delete';
const ATTRIBUTES_NAME_FIELD = 'code';
const QUADRATS_NAME_FIELD = 'quadrat';
const PERSONNEL_NAME_FIELD = 'firstname';
const NAME_FIELD_BY_FORM_TYPE = { attributes: ATTRIBUTES_NAME_FIELD, quadrats: QUADRATS_NAME_FIELD, personnel: PERSONNEL_NAME_FIELD };
const DESCRIPTION_FIELD = 'description';
const OVERLAPPING_QUADRAT = 'S1OVER';
const OVERLAP_PAIR_MESSAGE = 'Quadrat "Q02" overlaps quadrat "S1OVER".';
const TRUNCATED_REPORTED_PAIR_COUNT = 25;
const TRUNCATED_MINIMUM_PAIR_COUNT = 26;
const TRUNCATED_PAIRS_SENTENCE = 'Showing 25 of at least 26 overlapping pairs.';
const NOT_A_SUBMITTED_ROW_ID = 'not-a-submitted-row';
const PERSONNEL_FIRST_NAME = 'Ada';
const PERSONNEL_LAST_NAME = 'Lovelace';
const PERSONNEL_ROLE = 'Botanist';
const ALL_STEM_CODES_EXIST_ERROR = `Nothing was saved: every stem code entered already exists (${EXISTING_CODE}, ${SAVED_CODE}). ${EDIT_EXISTING_ENTRIES_SENTENCE}`;

interface SkippedRowReply {
  rowID: string;
  name: string;
}

function overlapSummaryOf(pairMessages: string[], { truncated, minimumPairCount }: { truncated: boolean; minimumPairCount: number }): QuadratOverlapSummary {
  return {
    layoutSignature: 'form-test-layout',
    reportedPairCount: pairMessages.length,
    minimumPairCount,
    truncated,
    pairs: pairMessages.map((message, index) => ({ key: `pair-${index}`, message }))
  };
}

describe('Manual Input Form after Finalize Changes: existing entries and overlaps', () => {
  let deferredBulkcrud: ReturnType<typeof createDeferredResponse>;
  let fetchSpy: MockInstance<typeof fetch>;
  let handleCloseManualEntryForm: ReturnType<typeof vi.fn<() => void>>;
  let nameField: string;

  beforeEach(() => {
    validityHarness.triggerRefresh.mockClear();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  function renderManualForm(formType: 'attributes' | 'quadrats' | 'personnel') {
    nameField = NAME_FIELD_BY_FORM_TYPE[formType];
    deferredBulkcrud = createDeferredResponse();
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input: RequestInfo | URL) => {
      if (String(input).includes(BULKCRUD_ENDPOINT)) return deferredBulkcrud.promise;
      if (String(input).includes(ROLES_ENDPOINT)) return Promise.resolve(jsonResponse(HTTP_STATUS_OK, []));
      return Promise.resolve(jsonResponse(HTTP_STATUS_OK, {}));
    });
    handleCloseManualEntryForm = vi.fn<() => void>();
    return render(<MultilineModal isManualEntryFormOpen handleCloseManualEntryForm={handleCloseManualEntryForm} formType={formType} />);
  }

  function bulkcrudCallCount(): number {
    return fetchSpy.mock.calls.filter(([input]) => String(input).includes(BULKCRUD_ENDPOINT)).length;
  }

  function rowTexts(): (string | null | undefined)[] {
    return getDataRows().map(row => row.querySelector(`[data-field="${nameField}"]`)?.textContent);
  }

  function describeFormState(): string {
    const report = screen.queryByTestId(SUBMIT_REPORT_TEST_ID)?.textContent;
    return `closeCalls=${handleCloseManualEntryForm.mock.calls.length} bulkcrudCalls=${bulkcrudCallCount()} rows=${JSON.stringify(rowTexts())} report=${JSON.stringify(report)}`;
  }

  async function enterRows(user: ReturnType<typeof userEvent.setup>, fieldName: string, names: string[]) {
    for (const name of names) {
      await user.click(screen.getByRole('button', { name: /New Row/ }));
      const editorSelector = `.MuiDataGrid-row [data-field="${fieldName}"] input`;
      const input = await waitFor(() => {
        const found = document.querySelector<HTMLInputElement>(editorSelector);
        expect(found, `editor of ${fieldName} never opened: ${describeFormState()}`).not.toBeNull();
        return found!;
      });
      await user.type(input, `${name}{enter}`);
      await waitFor(() => expect(document.querySelector(editorSelector), `editor of ${fieldName} stayed open: ${describeFormState()}`).toBeNull());
    }
  }

  async function saveAndFinalize(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: /^Save$/ }));
    await user.click(screen.getByRole('button', { name: /Finalize Changes/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'close' }), describeFormState()).toBeDisabled());
  }

  async function finalizeStemCodes(user: ReturnType<typeof userEvent.setup>) {
    renderManualForm('attributes');
    await enterRows(user, ATTRIBUTES_NAME_FIELD, [EXISTING_CODE, SAVED_CODE]);
    await saveAndFinalize(user);
  }

  async function finalizeOneQuadrat(user: ReturnType<typeof userEvent.setup>) {
    renderManualForm('quadrats');
    await enterRows(user, QUADRATS_NAME_FIELD, [OVERLAPPING_QUADRAT]);
    await editCell(user, 0, 'startx', QUADRAT_START, { commit: true });
    await editCell(user, 0, 'starty', QUADRAT_START, { commit: true });
    await editCell(user, 0, 'area', QUADRAT_AREA, { commit: true });
    await saveAndFinalize(user);
  }

  function submittedFileRowSet(): Record<string, Record<string, string | null>> {
    const bulkcrudCalls = fetchSpy.mock.calls.filter(([input]) => String(input).includes(BULKCRUD_ENDPOINT));
    expect(bulkcrudCalls, 'exactly one bulkcrud request is expected').toHaveLength(1);
    return JSON.parse(String((bulkcrudCalls[0][1] as RequestInit).body)).fileRowSet;
  }

  function rowIDOf(fieldName: string, name: string): string {
    const rowSet = submittedFileRowSet();
    const rowID = Object.keys(rowSet).find(key => rowSet[key][fieldName] === name);
    if (!rowID) throw new Error(`no submitted row has ${fieldName}=${name}: ${JSON.stringify(rowSet)}`);
    return rowID;
  }

  function completeOutcome({
    skippedRows = [],
    overlapSummary = null
  }: { skippedRows?: SkippedRowReply[]; overlapSummary?: QuadratOverlapSummary | null } = {}) {
    return {
      message: BULKCRUD_SUCCESS_MESSAGE,
      savedRowCount: Object.keys(submittedFileRowSet()).length - skippedRows.length,
      skippedRows,
      overlapSummary
    };
  }

  async function releaseReply(response: Response) {
    await act(async () => deferredBulkcrud.resolveResponse(response));
    await waitFor(() => expect(screen.getByRole('button', { name: 'close' }), describeFormState()).toBeEnabled());
  }

  function rowIndexOf(name: string): number {
    const rowIndex = rowTexts().indexOf(name);
    expect(rowIndex, `row ${name} is not in the grid: ${describeFormState()}`).toBeGreaterThanOrEqual(0);
    return rowIndex;
  }

  function cellEditorOf(rowIndex: number, fieldName: string): HTMLInputElement | HTMLTextAreaElement | null {
    return getDataRows()[rowIndex].querySelector<HTMLInputElement | HTMLTextAreaElement>(
      `[data-field="${fieldName}"] input, [data-field="${fieldName}"] textarea`
    );
  }

  async function editCell(user: ReturnType<typeof userEvent.setup>, rowIndex: number, fieldName: string, text: string, { commit }: { commit: boolean }) {
    await user.dblClick(getDataRows()[rowIndex].querySelector<HTMLElement>(`[data-field="${fieldName}"]`)!);
    const editor = await waitFor(() => {
      const found = cellEditorOf(rowIndex, fieldName);
      expect(found, `editor of ${fieldName} never opened: ${describeFormState()}`).not.toBeNull();
      return found!;
    });
    await user.type(editor, commit ? `${text}{enter}` : text);
  }

  async function editDescription(user: ReturnType<typeof userEvent.setup>, rowIndex: number, text: string, { commit }: { commit: boolean }) {
    await editCell(user, rowIndex, DESCRIPTION_FIELD, text, { commit });
  }

  async function pressDeleteAction(user: ReturnType<typeof userEvent.setup>, rowIndex: number) {
    await user.click(within(getDataRows()[rowIndex]).getByRole('menuitem', { name: DELETE_ACTION_LABEL }));
  }

  function descriptionTextOf(rowIndex: number): string | null | undefined {
    return getDataRows()[rowIndex].querySelector(`[data-field="${DESCRIPTION_FIELD}"]`)?.textContent;
  }

  function expectFormStaysOpen() {
    expect(handleCloseManualEntryForm, `the form closed on a reply that needs the researcher's attention: ${describeFormState()}`).not.toHaveBeenCalled();
  }

  function skipExistingCodeReply(): Response {
    return jsonResponse(HTTP_STATUS_OK, completeOutcome({ skippedRows: [{ rowID: rowIDOf(ATTRIBUTES_NAME_FIELD, EXISTING_CODE), name: EXISTING_CODE }] }));
  }

  it.each([
    ['partial', false],
    ['saved', true],
    ['all skipped', false],
    ['unknown', true],
    ['rejected', false]
  ])('2a choices: %s manual code definitions, detached=%s', async (outcome, detached) => {
    const user = userEvent.setup();
    const writer = renderManualForm('attributes');
    const submit = fetchSpy.getMockImplementation()!;
    let values = [EXISTING_CODE];
    const read = vi.fn((schema: string) => Response.json((schema === 'testschema' ? values : ['OTHER']).map(code => ({ code, speciesCode: 'SP' }))));
    fetchSpy.mockImplementation((input, init) => {
      const url = new URL(String(input), 'http://localhost');
      return url.pathname.startsWith('/api/fetchall/') ? Promise.resolve(read(url.searchParams.get('schema') ?? '')) : submit(input, init);
    });
    const useChoices = (schemaName: string) => useSelectOptions({ schemaName }, undefined, undefined, 'all');
    const other = renderHook(() => useChoices('other'));
    let target = renderHook(() => useChoices('testschema'));
    const changed = outcome === 'partial' || outcome === 'saved';
    try {
      await waitFor(() => expect(target.result.current.attributes.options).toEqual([EXISTING_CODE]));
      expect(other.result.current.attributes.options).toEqual(['OTHER']);
      expect(read).toHaveBeenCalledTimes(4);
      await enterRows(user, ATTRIBUTES_NAME_FIELD, [EXISTING_CODE, SAVED_CODE]);
      await saveAndFinalize(user);
      if (detached) target.unmount();
      if (changed) values = [EXISTING_CODE, SAVED_CODE];
      const response =
        outcome === 'partial'
          ? skipExistingCodeReply()
          : outcome === 'saved'
            ? jsonResponse(HTTP_STATUS_OK, completeOutcome())
            : outcome === 'all skipped'
              ? jsonResponse(HTTP_STATUS_CONFLICT, {
                  error: ALL_STEM_CODES_EXIST_ERROR,
                  code: ALL_ROWS_ALREADY_EXIST_CODE,
                  skippedRows: [EXISTING_CODE, SAVED_CODE].map(name => ({ rowID: rowIDOf(ATTRIBUTES_NAME_FIELD, name), name }))
                })
              : outcome === 'unknown'
                ? jsonResponse(HTTP_STATUS_OK, { success: true })
                : jsonResponse(400, { error: 'Write refused' });
      await releaseReply(response);
      expect(bulkcrudCallCount()).toBe(1);
      if (outcome === 'partial') expect(rowTexts()).toEqual([EXISTING_CODE]);
      if (outcome === 'saved') expect(handleCloseManualEntryForm).toHaveBeenCalledTimes(1);
      if (detached) {
        expect(read).toHaveBeenCalledTimes(4);
        target = renderHook(() => useChoices('testschema'));
        await act(async () => {});
      }
      expect(other.result.current.attributes.options).toEqual(['OTHER']);
      expect(target.result.current.species.options).toEqual(['SP']);
      expect(target.result.current.attributes.options, 'code definitions after Finalize').toEqual(values);
      expect(read).toHaveBeenCalledTimes(changed ? 5 : 4);
    } finally {
      await act(async () => deferredBulkcrud.resolveResponse(jsonResponse(400, {})));
      writer.unmount();
      other.unmount();
      target.unmount();
      await mutate(() => true, undefined, { revalidate: true });
    }
  });

  it.each([
    {
      form: 'measurements',
      lists: ['trees', 'stems'],
      values: { tag: 'NEW', stemtag: 'NEW', spcode: 'SP', quadrat: 'Q', lx: '1', ly: '1', date: '2020-01-01' }
    },
    { form: 'species', lists: ['species'], values: { spcode: 'NEW', species: 'alba' } },
    { form: 'quadrats', lists: ['quadrats'], values: { quadrat: 'NEW', startx: '0', starty: '0', dimx: '2', dimy: '2', area: '4' } },
    { form: 'personnel', lists: [], values: { firstname: 'Ada', lastname: 'Lovelace', role: 'Recorder' } }
  ] as const)('2a choices: successful manual $form submission', async ({ form, lists, values }) => {
    const user = userEvent.setup();
    const submitted = vi.fn();
    const reply = createDeferredResponse();
    const affected: readonly ChoiceList[] = lists;
    const read = vi.fn((url: URL) => {
      const value =
        url.searchParams.get('schema') !== 'testschema' ? 'OTHER' : saved && affected.some(list => url.pathname.includes('/' + list + '/')) ? 'NEW' : 'OLD';
      return Response.json([{ code: value, speciesCode: value, quadratName: value, treeTag: value, stemTag: value, plotID: 1, isActive: true, censusID: 1 }]);
    });
    let saved = false;
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(input => {
      const url = new URL(String(input), 'http://localhost');
      return url.pathname === BULKCRUD_ENDPOINT ? reply.promise : Promise.resolve(read(url));
    });
    const useChoices = (schemaName: string) =>
      useSelectOptions(
        { schemaName },
        { plotID: 1 },
        { plotID: 1, plotCensusNumber: 1, censusIDs: [1], dateRanges: [{ censusID: 1 }], description: '', isActive: true },
        'all'
      );
    const other = renderHook(() => useChoices('other'));
    let target = renderHook(() => useChoices('testschema'));
    const detached = form === 'quadrats';
    const writer = render(
      <IsolatedMultilineDataGridCommons
        gridType={form}
        initialRow={values}
        gridColumns={Object.keys(values).map(field => ({ field, editable: false }))}
        refresh={false}
        setRefresh={vi.fn()}
        setChangesSubmitted={submitted}
        setIsSubmittingChanges={vi.fn()}
      />
    );
    try {
      await waitFor(() => expect(target.result.current.attributes.options).toEqual(['OLD']));
      expect(target.result.current.trees.options).toEqual(['OLD']);
      expect(other.result.current.trees.options).toEqual(['OTHER']);
      expect(read).toHaveBeenCalledTimes(10);
      if (detached) target.unmount();
      await user.click(screen.getByRole('button', { name: /New Row/ }));
      await user.click(screen.getByRole('button', { name: /^Save$/ }));
      await user.click(screen.getByRole('button', { name: /Finalize Changes/ }));
      expect(bulkcrudCallCount()).toBe(1);
      saved = true;
      await act(async () =>
        reply.resolveResponse(jsonResponse(HTTP_STATUS_OK, { message: BULKCRUD_SUCCESS_MESSAGE, savedRowCount: 1, skippedRows: [], overlapSummary: null }))
      );
      expect(submitted).toHaveBeenCalledWith(true);
      if (detached || form === 'measurements') expect(read).toHaveBeenCalledTimes(10);
      if (detached) target = renderHook(() => useChoices('testschema'));
      await act(async () => affected.forEach(list => target.result.current[list].focus()));
      expect(target.result.current.attributes.options).toEqual(['OLD']);
      expect(other.result.current[affected[0] ?? 'trees'].options).toEqual(['OTHER']);
      for (const list of affected) expect(target.result.current[list].options, `${list} after Finalize`).toEqual(['NEW']);
      expect(read).toHaveBeenCalledTimes(10 + affected.length);
    } finally {
      await act(async () => reply.resolveResponse(jsonResponse(400, {})));
      writer.unmount();
      target.unmount();
      other.unmount();
      await mutate(() => true, undefined, { revalidate: true });
    }
  });

  it('stays open and lists the skipped code when one of two rows already exists', async () => {
    const user = userEvent.setup();
    await finalizeStemCodes(user);

    await releaseReply(skipExistingCodeReply());

    expectFormStaysOpen();
    const report = (await screen.findByTestId(SUBMIT_REPORT_TEST_ID)).textContent;
    console.log(`[C1] ${describeFormState()}`);
    expect(report).toContain(EXISTING_CODE);
    expect(report).toContain('Saved 1 of 2 rows.');
    expect(report).toContain(EDIT_EXISTING_ENTRIES_SENTENCE);
    expect(
      screen.queryByText(READY_TO_FINALIZE_MESSAGE),
      'the report says some rows were not saved, so "ready to finalize" must be gone'
    ).not.toBeInTheDocument();
    expect(rowTexts(), 'only the skipped row stays in the form').toEqual([EXISTING_CODE]);
    expect(validityHarness.triggerRefresh, 'the saved row changed the data, so the validity refresh runs').toHaveBeenCalledTimes(1);
  });

  it('stays open with both rows and the refusal sentence when every row already exists', async () => {
    const user = userEvent.setup();
    await finalizeStemCodes(user);
    const skippedRows = [
      { rowID: rowIDOf(ATTRIBUTES_NAME_FIELD, EXISTING_CODE), name: EXISTING_CODE },
      { rowID: rowIDOf(ATTRIBUTES_NAME_FIELD, SAVED_CODE), name: SAVED_CODE }
    ];

    await releaseReply(jsonResponse(HTTP_STATUS_CONFLICT, { error: ALL_STEM_CODES_EXIST_ERROR, code: ALL_ROWS_ALREADY_EXIST_CODE, skippedRows }));

    console.log(`[C2] ${describeFormState()}`);
    expect(screen.getByText(ALL_STEM_CODES_EXIST_ERROR)).toBeInTheDocument();
    expectFormStaysOpen();
    expect(rowTexts(), 'nothing was saved, so both rows stay').toEqual([EXISTING_CODE, SAVED_CODE]);
  });

  it('stays open and lists the overlapping pair when a saved quadrat overlaps another', async () => {
    const user = userEvent.setup();
    await finalizeOneQuadrat(user);
    const overlapSummary = overlapSummaryOf([OVERLAP_PAIR_MESSAGE], { truncated: false, minimumPairCount: 1 });

    await releaseReply(jsonResponse(HTTP_STATUS_OK, completeOutcome({ overlapSummary })));

    expectFormStaysOpen();
    const report = (await screen.findByTestId(SUBMIT_REPORT_TEST_ID)).textContent;
    console.log(`[C3] ${describeFormState()}`);
    expect(report).toContain(OVERLAP_PAIR_MESSAGE);
    expect(report).toContain('Saved 1 of 1 rows.');
    expect(report).toContain(EDIT_EXISTING_ENTRIES_SENTENCE);
    expect(rowTexts(), 'the saved quadrat leaves the form').toEqual([]);
  });

  it('tells the reader how many pairs were left out when the summary is truncated', async () => {
    const user = userEvent.setup();
    await finalizeOneQuadrat(user);
    const pairMessages = Array.from({ length: TRUNCATED_REPORTED_PAIR_COUNT }, (_, index) => `Quadrat "Q${index}" overlaps quadrat "${OVERLAPPING_QUADRAT}".`);
    const overlapSummary = overlapSummaryOf(pairMessages, { truncated: true, minimumPairCount: TRUNCATED_MINIMUM_PAIR_COUNT });

    await releaseReply(jsonResponse(HTTP_STATUS_OK, completeOutcome({ overlapSummary })));

    expectFormStaysOpen();
    const report = (await screen.findByTestId(SUBMIT_REPORT_TEST_ID)).textContent;
    console.log(`[C4] ${describeFormState()}`);
    expect(report).toContain(TRUNCATED_PAIRS_SENTENCE);
  });

  it('keeps a row that was added while the reply was pending', async () => {
    const user = userEvent.setup();
    await finalizeStemCodes(user);
    await enterRows(user, ATTRIBUTES_NAME_FIELD, [ADDED_WHILE_PENDING_CODE]);

    await releaseReply(skipExistingCodeReply());

    expectFormStaysOpen();
    console.log(`[C5] ${describeFormState()}`);
    expect(rowTexts(), 'the skipped row and the row added while pending stay; the saved row leaves').toEqual([EXISTING_CODE, ADDED_WHILE_PENDING_CODE]);
  });

  it('keeps a submitted row that was edited while the reply was pending', async () => {
    const user = userEvent.setup();
    await finalizeStemCodes(user);
    await editDescription(user, rowIndexOf(SAVED_CODE), EDITED_DESCRIPTION, { commit: true });

    await releaseReply(skipExistingCodeReply());

    expectFormStaysOpen();
    console.log(`[C6a] ${describeFormState()}`);
    expect(rowTexts()).toEqual([EXISTING_CODE, SAVED_CODE]);
    expect(descriptionTextOf(rowIndexOf(SAVED_CODE)), 'the edit was made after the rows were submitted').toBe(EDITED_DESCRIPTION);
    expect(screen.getByTestId(SUBMIT_REPORT_TEST_ID).textContent).toContain('Saved 1 of 2 rows.');
    expect(screen.getByRole('button', { name: /Finalize Changes/ }), 'an unsaved edit blocks Finalize').toBeDisabled();
    await user.click(screen.getByRole('button', { name: /^Save$/ }));
    expect(screen.getByRole('button', { name: /Finalize Changes/ }), 'saving the edit allows Finalize').toBeEnabled();
  });

  it('keeps a submitted row that was edited and saved while the reply was pending', async () => {
    const user = userEvent.setup();
    await finalizeStemCodes(user);
    await editDescription(user, rowIndexOf(SAVED_CODE), EDITED_DESCRIPTION, { commit: true });
    await user.click(screen.getByRole('button', { name: /^Save$/ }));
    expect(screen.getByRole('button', { name: /^Save$/ }), 'the edit is saved before the reply arrives').toBeDisabled();

    await releaseReply(skipExistingCodeReply());

    expectFormStaysOpen();
    console.log(`[C6b] ${describeFormState()}`);
    expect(rowTexts()).toEqual([EXISTING_CODE, SAVED_CODE]);
    expect(descriptionTextOf(rowIndexOf(SAVED_CODE))).toBe(EDITED_DESCRIPTION);
    expect(screen.getByTestId(SUBMIT_REPORT_TEST_ID).textContent).toContain('Saved 1 of 2 rows.');
  });

  it('keeps a submitted row whose editor was still open when the reply arrived', async () => {
    const user = userEvent.setup();
    await finalizeStemCodes(user);
    const savedRowIndex = rowIndexOf(SAVED_CODE);
    await editDescription(user, savedRowIndex, EDITED_DESCRIPTION, { commit: false });
    expect(cellEditorOf(savedRowIndex, DESCRIPTION_FIELD), 'the description editor is open before the reply').not.toBeNull();

    await releaseReply(skipExistingCodeReply());

    expectFormStaysOpen();
    console.log(`[C6c] ${describeFormState()}`);
    expect(rowTexts()).toEqual([EXISTING_CODE, SAVED_CODE]);
    expect(cellEditorOf(rowIndexOf(SAVED_CODE), DESCRIPTION_FIELD)?.value, 'the open editor keeps what was typed').toBe(EDITED_DESCRIPTION);
    expect(screen.getByTestId(SUBMIT_REPORT_TEST_ID).textContent).toContain('Saved 1 of 2 rows.');
  });

  it('keeps a submitted row that was marked for deletion while the reply was pending', async () => {
    const user = userEvent.setup();
    await finalizeStemCodes(user);
    expect(screen.getByRole('button', { name: /^Save$/ }), 'nothing is unsaved before the Delete action').toBeDisabled();
    await pressDeleteAction(user, rowIndexOf(SAVED_CODE));
    expect(screen.getByRole('button', { name: /^Save$/ }), 'the Delete mark is an unsaved change').toBeEnabled();

    await releaseReply(skipExistingCodeReply());

    expectFormStaysOpen();
    console.log(`[C6d] after the reply: ${describeFormState()}`);
    expect(rowTexts(), 'a row marked for deletion must stay until the mark is saved').toEqual([EXISTING_CODE, SAVED_CODE]);
    expect(screen.getByTestId(SUBMIT_REPORT_TEST_ID).textContent).toContain('Saved 1 of 2 rows.');
    expect(screen.getByRole('button', { name: /Finalize Changes/ }), 'the unsaved Delete mark blocks Finalize').toBeDisabled();
    await user.click(screen.getByRole('button', { name: /^Save$/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Finalize Changes/ }), describeFormState()).toBeEnabled());
    expect(rowTexts(), 'saving the mark removes the row').toEqual([EXISTING_CODE]);
  });

  it.each([
    { replyName: 'a 200 whose body is a gateway page', buildReply: () => new Response('<html>502 bad gateway</html>', { status: HTTP_STATUS_OK }) },
    { replyName: 'a 200 with the old { success: true } body', buildReply: () => jsonResponse(HTTP_STATUS_OK, { success: true }) },
    {
      replyName: 'a 200 that skips a row that was never submitted',
      buildReply: () =>
        jsonResponse(HTTP_STATUS_OK, {
          ...completeOutcome({ skippedRows: [{ rowID: NOT_A_SUBMITTED_ROW_ID, name: EXISTING_CODE }] }),
          savedRowCount: 1
        })
    }
  ])('stays open with its rows when a 200 reply cannot be confirmed: $replyName', async ({ buildReply }) => {
    const user = userEvent.setup();
    await finalizeStemCodes(user);

    await releaseReply(buildReply());

    expectFormStaysOpen();
    console.log(`[C7] ${describeFormState()}`);
    expect(rowTexts()).toEqual([EXISTING_CODE, SAVED_CODE]);
    expect(screen.getByText(SAVE_UNCONFIRMED_MESSAGE)).toBeInTheDocument();
    expect(bulkcrudCallCount(), 'an unconfirmed save is never retried by the form').toBe(1);
    expect(validityHarness.triggerRefresh, 'the save may have been written, so the validity refresh runs').toHaveBeenCalledTimes(1);
  });

  it('stays open with its rows and says the save could not be confirmed when the Finalize request fails to send', async () => {
    const unhandledRejections: unknown[] = [];
    const recordUnhandledRejection = (reason: unknown) => unhandledRejections.push(reason);
    process.on('unhandledRejection', recordUnhandledRejection);
    try {
      const user = userEvent.setup();
      let failBulkcrudRequest: (error: Error) => void = () => {};
      renderManualForm('attributes');
      fetchSpy.mockImplementation((input: RequestInfo | URL) => {
        if (String(input).includes(BULKCRUD_ENDPOINT)) {
          return new Promise<Response>((_, reject) => {
            failBulkcrudRequest = reject;
          });
        }
        return Promise.resolve(jsonResponse(HTTP_STATUS_OK, {}));
      });
      await enterRows(user, ATTRIBUTES_NAME_FIELD, [EXISTING_CODE, SAVED_CODE]);
      await saveAndFinalize(user);

      await act(async () => failBulkcrudRequest(new TypeError('Failed to fetch')));
      await waitFor(() => expect(screen.getByRole('button', { name: 'close' }), describeFormState()).toBeEnabled());
      await new Promise(resolve => setTimeout(resolve, 0));

      console.log(`[C10] ${describeFormState()} unhandledRejections=${unhandledRejections.length}`);
      expect(
        screen.getByText(SAVE_UNCONFIRMED_MESSAGE),
        'the request may have reached the server, so the form must say the save is unconfirmed'
      ).toBeInTheDocument();
      expectFormStaysOpen();
      expect(rowTexts(), 'every row stays so the researcher can check the grid').toEqual([EXISTING_CODE, SAVED_CODE]);
      expect(validityHarness.triggerRefresh, 'the save may have been written, so the validity refresh runs').toHaveBeenCalledTimes(1);
      expect(unhandledRejections, 'a failed request must be handled, not left as an unhandled rejection').toEqual([]);
    } finally {
      process.off('unhandledRejection', recordUnhandledRejection);
    }
  });

  it('a personnel form still closes on any 200', async () => {
    const user = userEvent.setup();
    renderManualForm('personnel');
    await user.click(screen.getByRole('button', { name: /New Row/ }));
    const firstNameEditor = await waitFor(() => {
      const found = cellEditorOf(0, PERSONNEL_NAME_FIELD);
      expect(found, 'first name editor never opened').not.toBeNull();
      return found!;
    });
    await user.type(firstNameEditor, `${PERSONNEL_FIRST_NAME}{enter}`);
    await editCell(user, 0, 'lastname', PERSONNEL_LAST_NAME, { commit: true });
    await editCell(user, 0, 'role', PERSONNEL_ROLE, { commit: true });
    await saveAndFinalize(user);

    await releaseReply(new Response('', { status: HTTP_STATUS_OK }));

    console.log(`[C8] ${describeFormState()}`);
    expect(handleCloseManualEntryForm, describeFormState()).toHaveBeenCalledTimes(1);
  });

  it('does not let a quadrat row whose Area was never entered be finalized', async () => {
    const user = userEvent.setup();
    renderManualForm('quadrats');
    await enterRows(user, QUADRATS_NAME_FIELD, [OVERLAPPING_QUADRAT]);
    await editCell(user, 0, 'dimx', QUADRAT_SIZE, { commit: true });
    await editCell(user, 0, 'dimy', QUADRAT_SIZE, { commit: true });
    await editCell(user, 0, 'startx', QUADRAT_START, { commit: true });
    await editCell(user, 0, 'starty', QUADRAT_START, { commit: true });

    await user.click(screen.getByRole('button', { name: /^Save$/ }));

    console.log(`[C9] ${describeFormState()}`);
    expect(screen.getByText(MISSING_REQUIRED_VALUES_MESSAGE), 'the Area was never entered, so the row is missing a required value').toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Finalize Changes/ }), 'a quadrat with no Area must not be finalizable').toBeDisabled();
    expect(bulkcrudCallCount(), 'nothing may be sent for a quadrat with no Area').toBe(0);
  });

  it('does not let a quadrat row whose Start X and Start Y were never entered be finalized', async () => {
    const user = userEvent.setup();
    renderManualForm('quadrats');
    await enterRows(user, QUADRATS_NAME_FIELD, [OVERLAPPING_QUADRAT]);
    for (const startField of ['startx', 'starty']) {
      expect(
        getDataRows()[0].querySelector(`[data-field="${startField}"]`)?.textContent,
        `${startField} of a new quadrat row must start empty, not pre-filled with a position the researcher never typed`
      ).toBe('');
    }
    await editCell(user, 0, 'dimx', QUADRAT_SIZE, { commit: true });
    await editCell(user, 0, 'dimy', QUADRAT_SIZE, { commit: true });
    await editCell(user, 0, 'area', QUADRAT_AREA, { commit: true });

    await user.click(screen.getByRole('button', { name: /^Save$/ }));

    console.log(`[C10] ${describeFormState()}`);
    expect(
      screen.getByText(MISSING_REQUIRED_VALUES_MESSAGE),
      'Start X and Start Y were never entered, so the row is missing required values; an untouched 0 must not stand in for a position'
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Finalize Changes/ }), 'a quadrat with no start position must not be finalizable').toBeDisabled();
    expect(bulkcrudCallCount(), 'nothing may be sent for a quadrat with no start position').toBe(0);
  });
});
