import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import UploadComplete from '@/components/uploadsystem/segments/uploadcomplete';
import { FormType } from '@/config/macros/formdetails';
import { useAppStore } from '@/config/store/appstore';
import { ValidationRunner } from '@/config/validation-runner';
import type { ValidationRunScope } from '@/config/validation-runner-utils';
import { VALIDATION_RUN_MESSAGES } from '@/config/validationrunmessages';

const SCHEMA = 'forestgeo_testing';
const PLOT_ID = 11;
const CENSUS_ID = 2001;
const OTHER_CENSUS_ID = 2002;
const SCOPE: ValidationRunScope = { schema: SCHEMA, plotID: PLOT_ID, censusID: CENSUS_ID };
const RUN_VALIDATION_BUTTON_NAME = VALIDATION_RUN_MESSAGES.runValidationButton;
const CLOSE_BUTTON_NAME = 'Close';
const MAXIMUM_TAB_PRESSES = 10;
const REFRESH_NEVER_FINISHES_PATH = '/api/fetchall/plots';
const GENERIC_SUCCESS_TEXT = 'Your data has been processed and uploaded successfully.';

const { mockTriggerRefresh, mockCensusListDispatch, mockPlotListDispatch, mockQuadratListDispatch, mockCensusDispatch, currentCensus } = vi.hoisted(() => ({
  mockTriggerRefresh: vi.fn(),
  mockCensusListDispatch: vi.fn(),
  mockPlotListDispatch: vi.fn(),
  mockQuadratListDispatch: vi.fn(),
  mockCensusDispatch: vi.fn(),
  currentCensus: {
    value: { plotCensusNumber: 2, dateRanges: [{ censusID: 2001, plotID: 11, startDate: '2024-01-01', endDate: '2024-12-31' }] }
  }
}));

vi.mock('@/app/contexts/datavalidityprovider', () => ({
  useDataValidityContext: () => ({ triggerRefresh: mockTriggerRefresh })
}));

vi.mock('@/app/contexts/listselectionprovider', () => ({
  useOrgCensusListDispatch: () => mockCensusListDispatch,
  usePlotListDispatch: () => mockPlotListDispatch,
  useQuadratListDispatch: () => mockQuadratListDispatch
}));

vi.mock('@/app/contexts/compat-hooks', () => ({
  usePlotContext: () => ({ plotID: 11 }),
  useSiteContext: () => ({ schemaName: 'forestgeo_testing' }),
  useOrgCensusContext: () => currentCensus.value,
  useOrgCensusDispatch: () => mockCensusDispatch
}));

vi.mock('@/lib/db/definitions/timekeeping', () => ({
  createAndUpdateCensusList: async () => [currentCensus.value],
  reconcileCurrentCensusSelection: () => currentCensus.value
}));

vi.mock('@/ailogger', () => ({
  default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() }
}));

type DialogState = 'refreshing' | 'completed';

function jsonResponse(body: unknown): Promise<Response> {
  return Promise.resolve({ ok: true, json: async () => body } as Response);
}

function routeRefreshRequests(dialogState: DialogState) {
  return (input: RequestInfo | URL): Promise<Response> => {
    const url = String(input);
    if (dialogState === 'refreshing' && url.includes(REFRESH_NEVER_FINISHES_PATH)) return new Promise<Response>(() => {});
    if (url.includes('/api/fetchall/plots')) return jsonResponse([{ plotID: PLOT_ID, plotName: 'serc' }]);
    if (url.includes('/api/fetchall/census/')) return jsonResponse([{ censusID: CENSUS_ID }]);
    if (url.includes('/api/fetchall/quadrats/')) return jsonResponse([{ quadratID: 1, quadratName: '1314' }]);
    if (url === '/api/query') return jsonResponse({});
    return Promise.reject(new Error(`Unexpected fetch URL: ${url}`));
  };
}

function putValidationInState(view: Parameters<ReturnType<typeof useAppStore.getState>['setBackgroundValidation']>[0]): void {
  act(() => useAppStore.getState().setBackgroundValidation(view));
}

function waitingForThisCensus() {
  return { validationScope: SCOPE, validationStatus: 'waiting' as const, validationDrivenByThisTab: false, validationHasPendingRequest: true };
}

async function renderDialog(dialogState: DialogState, validationRequested: boolean | undefined) {
  render(<UploadComplete handleCloseUploadModal={vi.fn()} uploadForm={FormType.measurements} validationRequested={validationRequested} />);
  if (dialogState === 'completed') {
    await screen.findByRole('button', { name: CLOSE_BUTTON_NAME });
    expect(screen.getByText(GENERIC_SUCCESS_TEXT)).toBeInTheDocument();
  } else {
    await screen.findByText(/Refreshing application data/);
    expect(screen.queryByRole('button', { name: CLOSE_BUTTON_NAME })).not.toBeInTheDocument();
  }
}

function logDialogText(label: string): void {
  console.log(`[#611 completion dialog] ${label}: buttons=${JSON.stringify(screen.queryAllByRole('button').map(button => button.textContent))}`);
}

describe('UploadComplete: the validation its upload asked for (#611)', () => {
  let runNow: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    currentCensus.value = { plotCensusNumber: 2, dateRanges: [{ censusID: CENSUS_ID, plotID: PLOT_ID, startDate: '2024-01-01', endDate: '2024-12-31' }] };
    useAppStore.getState().setBackgroundValidation({
      validationScope: null,
      validationStatus: 'idle',
      validationDrivenByThisTab: false,
      validationNotStartedReason: null,
      validationHasPendingRequest: false
    });
    runNow = vi.spyOn(ValidationRunner, 'runNow').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', vi.fn(routeRefreshRequests('completed')));
  });

  afterEach(() => {
    runNow.mockRestore();
    vi.unstubAllGlobals();
  });

  it.each<DialogState>(['refreshing', 'completed'])(
    'a waiting validation the upload asked for shows the waiting sentence and Run validation in the %s branch',
    async dialogState => {
      vi.stubGlobal('fetch', vi.fn(routeRefreshRequests(dialogState)));
      putValidationInState(waitingForThisCensus());

      await renderDialog(dialogState, true);

      logDialogText(`waiting, ${dialogState}`);
      expect(screen.getByText(VALIDATION_RUN_MESSAGES.waiting)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: RUN_VALIDATION_BUTTON_NAME })).toBeInTheDocument();
    }
  );

  it('the button is reached with Tab before Close, and fires on Enter through the same runNow as the badge', async () => {
    const user = userEvent.setup();
    putValidationInState(waitingForThisCensus());
    await renderDialog('completed', true);

    const focusOrder: string[] = [];
    for (let pressCount = 0; pressCount < MAXIMUM_TAB_PRESSES; pressCount += 1) {
      await user.tab();
      const focusedName = document.activeElement?.textContent ?? '';
      focusOrder.push(focusedName);
      if (focusedName === RUN_VALIDATION_BUTTON_NAME) break;
    }
    console.log(`[#611 completion dialog] focus order: ${JSON.stringify(focusOrder)}`);

    expect(document.activeElement).toBe(screen.getByRole('button', { name: RUN_VALIDATION_BUTTON_NAME }));
    expect(focusOrder, 'Close must not take focus before Run validation').not.toContain(CLOSE_BUTTON_NAME);
    expect(runNow).not.toHaveBeenCalled();

    await user.keyboard('{Enter}');

    expect(runNow).toHaveBeenCalledTimes(1);
    expect(runNow).toHaveBeenCalledWith(SCOPE);
  });

  it('a validation that could not start because the census was locked shows that sentence and Run validation', async () => {
    putValidationInState({
      validationScope: SCOPE,
      validationStatus: 'not_started',
      validationNotStartedReason: 'scope-locked',
      validationDrivenByThisTab: false,
      validationHasPendingRequest: true
    });

    await renderDialog('completed', true);

    logDialogText('not started, scope locked');
    expect(screen.getByText(VALIDATION_RUN_MESSAGES.notStartedScopeLocked)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: RUN_VALIDATION_BUTTON_NAME })).toBeInTheDocument();
  });

  it('the notice and the button disappear when the validation starts while the dialog is open', async () => {
    putValidationInState(waitingForThisCensus());
    await renderDialog('completed', true);
    expect(screen.getByText(VALIDATION_RUN_MESSAGES.waiting)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: RUN_VALIDATION_BUTTON_NAME })).toBeInTheDocument();

    putValidationInState({ validationStatus: 'running', validationDrivenByThisTab: true });

    await waitFor(() => expect(screen.queryByRole('button', { name: RUN_VALIDATION_BUTTON_NAME })).not.toBeInTheDocument());
    logDialogText('after the run started');
    expect(screen.queryByText(VALIDATION_RUN_MESSAGES.waiting)).not.toBeInTheDocument();
    expect(screen.queryByText(VALIDATION_RUN_MESSAGES.watching)).not.toBeInTheDocument();
  });

  it('a validation that another tab or session is running shows nothing in the dialog', async () => {
    putValidationInState({ validationScope: SCOPE, validationStatus: 'running', validationDrivenByThisTab: false });

    await renderDialog('completed', true);

    logDialogText('watching');
    expect(screen.queryByText(VALIDATION_RUN_MESSAGES.watching)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: RUN_VALIDATION_BUTTON_NAME })).not.toBeInTheDocument();
  });

  it('an upload that asked for no validation shows nothing although another upload of this census has a pending request', async () => {
    putValidationInState(waitingForThisCensus());

    await renderDialog('completed', false);

    logDialogText('waiting, validation not requested by this upload');
    expect(useAppStore.getState().validationHasPendingRequest).toBe(true);
    expect(screen.queryByText(VALIDATION_RUN_MESSAGES.waiting)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: RUN_VALIDATION_BUTTON_NAME })).not.toBeInTheDocument();
  });

  it('the waiting state of another census shows nothing', async () => {
    putValidationInState({ ...waitingForThisCensus(), validationScope: { ...SCOPE, censusID: OTHER_CENSUS_ID } });

    await renderDialog('completed', true);

    logDialogText('waiting, another census');
    expect(screen.queryByText(VALIDATION_RUN_MESSAGES.waiting)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: RUN_VALIDATION_BUTTON_NAME })).not.toBeInTheDocument();
  });
});
