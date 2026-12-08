import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import UploadComplete from '@/components/uploadsystem/segments/uploadcomplete';
import { FormType, SourceFormat } from '@/config/macros/formdetails';
import { HTTPResponses } from '@/config/macros';
import type { SourceFileStorageScope, SourceFilesNotStored } from '@/components/uploadsystemhelpers/storesourcefile';

const SCHEMA = 'forestgeo_testing';
const PLOT_ID = 11;
const UPLOAD_CENSUS_NUMBER = 2;
const CENSUS_SELECTED_AFTER_UPLOAD = 3;
const CENSUS_ID = 2001;
const FILES_ENDPOINT = '/api/files/upload';
const CLOSE_BUTTON_NAME = 'Close';
const RETRY_ONE_NAME = 'Try storing the file again';
const RETRY_SEVERAL_NAME = 'Try storing the files again';

const { currentCensus, mockCensusDispatch } = vi.hoisted(() => ({
  currentCensus: { value: { plotCensusNumber: 2, dateRanges: [{ censusID: 2001, plotID: 11 }] } },
  mockCensusDispatch: vi.fn()
}));

vi.mock('@/app/contexts/datavalidityprovider', () => ({ useDataValidityContext: () => ({ triggerRefresh: vi.fn() }) }));
vi.mock('@/app/contexts/listselectionprovider', () => ({
  useOrgCensusListDispatch: () => vi.fn(),
  usePlotListDispatch: () => vi.fn(),
  useQuadratListDispatch: () => vi.fn()
}));
vi.mock('@/app/contexts/compat-hooks', () => ({
  usePlotContext: () => ({ plotID: 11, plotName: 'serc' }),
  useSiteContext: () => ({ schemaName: 'forestgeo_testing' }),
  useOrgCensusContext: () => currentCensus.value,
  useOrgCensusDispatch: () => mockCensusDispatch
}));
vi.mock('@/lib/db/definitions/timekeeping', () => ({
  createAndUpdateCensusList: async () => [currentCensus.value],
  reconcileCurrentCensusSelection: () => currentCensus.value
}));
vi.mock('@/ailogger', () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const UPLOAD_SCOPE: SourceFileStorageScope = {
  schema: SCHEMA,
  plotID: PLOT_ID,
  plotName: 'serc',
  plotCensusNumber: UPLOAD_CENSUS_NUMBER,
  formType: FormType.measurements,
  sourceFormat: SourceFormat.csv
};
const FIRST_FILE = new File(['tag\nT1\n'], 'first.csv', { type: 'text/csv' });
const SECOND_FILE = new File(['tag\nT2\n'], 'second.csv', { type: 'text/csv' });

function notStored(...files: File[]): SourceFilesNotStored {
  return { scope: UPLOAD_SCOPE, files };
}

function answer(status: number): Response {
  return { ok: status === HTTPResponses.OK, status, json: async () => [] } as Response;
}

type StorageAnswer = () => Promise<Response>;
const storageAnswers: { byFileName: Map<string, StorageAnswer> } = { byFileName: new Map() };

function routeRequests(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(String(input), 'http://localhost');
  if (url.pathname === FILES_ENDPOINT) {
    const answerFor = storageAnswers.byFileName.get(url.searchParams.get('fileName') ?? '');
    return answerFor ? answerFor() : Promise.resolve(answer(HTTPResponses.OK));
  }
  if (url.pathname.startsWith('/api/fetchall/') || url.pathname === '/api/query') return Promise.resolve(answer(HTTPResponses.OK));
  return Promise.reject(new Error(`Unexpected fetch URL: ${url.pathname}`));
}

function requestsToFilesRoute() {
  return vi
    .mocked(fetch)
    .mock.calls.map(([input]) => new URL(String(input), 'http://localhost'))
    .filter(url => url.pathname === FILES_ENDPOINT);
}

async function renderCompletedDialog(sourceFilesNotStored: SourceFilesNotStored | null, handleCloseUploadModal = vi.fn()) {
  const view = render(
    <UploadComplete handleCloseUploadModal={handleCloseUploadModal} uploadForm={FormType.measurements} sourceFilesNotStored={sourceFilesNotStored} />
  );
  await screen.findByRole('button', { name: CLOSE_BUTTON_NAME });
  vi.mocked(fetch).mockClear();
  return { ...view, handleCloseUploadModal };
}

describe('UploadComplete when source files were not stored', () => {
  beforeEach(() => {
    currentCensus.value = { plotCensusNumber: UPLOAD_CENSUS_NUMBER, dateRanges: [{ censusID: CENSUS_ID, plotID: PLOT_ID }] };
    storageAnswers.byFileName.clear();
    vi.stubGlobal('fetch', vi.fn(routeRequests));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows no warning when every source file was stored', async () => {
    await renderCompletedDialog(null);

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /storing the file/i })).not.toBeInTheDocument();
  });

  it('keeps the data result and names the one file that was not stored, with a retry button', async () => {
    await renderCompletedDialog(notStored(FIRST_FILE));

    expect(screen.getByText('Your data has been processed and uploaded successfully.')).toBeInTheDocument();
    const warning = screen.getByRole('alert');
    expect(warning).toHaveTextContent('Your data was loaded, but the source file was not stored: first.csv.');
    expect(within(warning).getByRole('button', { name: RETRY_ONE_NAME })).toBeEnabled();
  });

  it('warns while application data is still refreshing, and the end of the refresh does not reset a retry that already succeeded', async () => {
    const user = userEvent.setup();
    let finishRefresh!: () => void;
    const refreshHeld = new Promise<void>(resolve => (finishRefresh = resolve));
    vi.mocked(fetch).mockImplementation(async input => {
      if (String(input).startsWith('/api/fetchall/')) await refreshHeld;
      return routeRequests(input as RequestInfo | URL);
    });
    render(<UploadComplete handleCloseUploadModal={vi.fn()} uploadForm={FormType.measurements} sourceFilesNotStored={notStored(FIRST_FILE)} />);

    expect(screen.getByText('Refreshing application data...')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: RETRY_ONE_NAME }));
    await screen.findByText('The source file is now stored.');

    await act(async () => finishRefresh());
    await screen.findByRole('button', { name: CLOSE_BUTTON_NAME });
    expect(screen.getByText('The source file is now stored.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: RETRY_ONE_NAME })).not.toBeInTheDocument();
  });

  it('names every file that was not stored and pluralises the retry button', async () => {
    await renderCompletedDialog(notStored(FIRST_FILE, SECOND_FILE));

    expect(screen.getByRole('alert')).toHaveTextContent('the source files were not stored: first.csv, second.csv.');
    expect(screen.getByRole('button', { name: RETRY_SEVERAL_NAME })).toBeEnabled();
  });

  it('does not close the dialog by itself while the warning shows', async () => {
    const { handleCloseUploadModal } = await renderCompletedDialog(notStored(FIRST_FILE));
    await new Promise(resolve => setTimeout(resolve, 50));

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(handleCloseUploadModal).not.toHaveBeenCalled();
  });

  it('retries with one request per missing file, to the files route only, using the scope of the upload and not the census selected now', async () => {
    const user = userEvent.setup();
    const { rerender } = await renderCompletedDialog(notStored(FIRST_FILE, SECOND_FILE));
    currentCensus.value = { plotCensusNumber: CENSUS_SELECTED_AFTER_UPLOAD, dateRanges: [{ censusID: CENSUS_ID + 1, plotID: PLOT_ID }] };
    rerender(<UploadComplete handleCloseUploadModal={vi.fn()} uploadForm={FormType.measurements} sourceFilesNotStored={notStored(FIRST_FILE, SECOND_FILE)} />);

    await user.click(screen.getByRole('button', { name: RETRY_SEVERAL_NAME }));
    await screen.findByText('The source files are now stored.');

    const allRequests = vi.mocked(fetch).mock.calls.map(([input]) => String(input).split('?')[0]);
    expect(allRequests, 'a retry must never repeat the data upload, the collapser, validation or the refresh').toEqual([FILES_ENDPOINT, FILES_ENDPOINT]);
    const sentScopes = requestsToFilesRoute().map(url => Object.fromEntries(url.searchParams));
    expect(sentScopes).toEqual([
      { fileName: 'first.csv', schema: SCHEMA, plotID: '11', plotName: 'serc', census: '2', formType: 'measurements', sourceFormat: 'csv' },
      { fileName: 'second.csv', schema: SCHEMA, plotID: '11', plotName: 'serc', census: '2', formType: 'measurements', sourceFormat: 'csv' }
    ]);
  });

  it('clears the warning and says the file is stored once the retry succeeds', async () => {
    const user = userEvent.setup();
    await renderCompletedDialog(notStored(FIRST_FILE));

    await user.click(screen.getByRole('button', { name: RETRY_ONE_NAME }));

    expect(await screen.findByText('The source file is now stored.')).toBeInTheDocument();
    expect(screen.queryByText(/was not stored/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: RETRY_ONE_NAME })).not.toBeInTheDocument();
  });

  it.each([
    ['a 500 answer', () => Promise.resolve(answer(HTTPResponses.INTERNAL_SERVER_ERROR))],
    ['a dropped connection', () => Promise.reject(new TypeError('Failed to fetch'))]
  ])('keeps the warning and the button when the retry fails with %s', async (_label, failure) => {
    const user = userEvent.setup();
    storageAnswers.byFileName.set('first.csv', failure);
    await renderCompletedDialog(notStored(FIRST_FILE));

    await user.click(screen.getByRole('button', { name: RETRY_ONE_NAME }));

    await waitFor(() => expect(screen.getByRole('button', { name: RETRY_ONE_NAME })).toBeEnabled());
    expect(screen.getByRole('alert')).toHaveTextContent('Your data was loaded, but the source file was not stored: first.csv.');
    expect(screen.queryByText(/now stored/)).not.toBeInTheDocument();
  });

  it('after a partial success lists only the file still missing and retries only that one', async () => {
    const user = userEvent.setup();
    storageAnswers.byFileName.set('second.csv', () => Promise.resolve(answer(HTTPResponses.INTERNAL_SERVER_ERROR)));
    await renderCompletedDialog(notStored(FIRST_FILE, SECOND_FILE));

    await user.click(screen.getByRole('button', { name: RETRY_SEVERAL_NAME }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('the source file was not stored: second.csv.'));

    vi.mocked(fetch).mockClear();
    await user.click(screen.getByRole('button', { name: RETRY_ONE_NAME }));

    await waitFor(() => expect(requestsToFilesRoute().map(url => url.searchParams.get('fileName'))).toEqual(['second.csv']));
  });

  it('shows a busy state and ignores a second click while the retry is running', async () => {
    let finishStoring!: () => void;
    storageAnswers.byFileName.set('first.csv', () => new Promise<Response>(resolve => (finishStoring = () => resolve(answer(HTTPResponses.OK)))));
    await renderCompletedDialog(notStored(FIRST_FILE));
    const retryButton = screen.getByRole('button', { name: RETRY_ONE_NAME });

    fireEvent.click(retryButton);
    fireEvent.click(retryButton);

    await waitFor(() => expect(retryButton).toBeDisabled());
    expect(requestsToFilesRoute(), 'the second click must not send a second request').toHaveLength(1);
    await act(async () => finishStoring());
    await screen.findByText('The source file is now stored.');
    expect(requestsToFilesRoute()).toHaveLength(1);
  });

  it('can be driven from the keyboard', async () => {
    const user = userEvent.setup();
    await renderCompletedDialog(notStored(FIRST_FILE));

    await user.tab();
    expect(screen.getByRole('button', { name: RETRY_ONE_NAME })).toHaveFocus();
    await user.keyboard('{Enter}');

    expect(await screen.findByText('The source file is now stored.')).toBeInTheDocument();
  });

  it('can be closed by hand while the retry is running, and the answer then changes nothing', async () => {
    let finishStoring!: () => void;
    storageAnswers.byFileName.set('first.csv', () => new Promise<Response>(resolve => (finishStoring = () => resolve(answer(HTTPResponses.OK)))));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { unmount } = await renderCompletedDialog(notStored(FIRST_FILE));
    fireEvent.click(screen.getByRole('button', { name: RETRY_ONE_NAME }));
    await waitFor(() => expect(requestsToFilesRoute()).toHaveLength(1));

    unmount();
    await act(async () => finishStoring());

    expect(consoleError).not.toHaveBeenCalled();
    consoleError.mockRestore();
  });
});
