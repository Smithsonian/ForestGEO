import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { FormType } from '@/config/macros/formdetails';
import { clearAllCaches } from '@/components/uploadsystemhelpers/delimiterdetection';
import UploadParent from './uploadparent';

// The global test setup stubs react-dropzone; the wizard's real accept and drop pipeline is needed here.
vi.unmock('react-dropzone');

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { name: 'Test User', email: 'test@example.com' } }, status: 'authenticated' })
}));

vi.mock('@/app/contexts/compat-hooks', () => ({
  useOrgCensusContext: () => ({ plotCensusNumber: 1, dateRanges: [{ censusID: 1 }] }),
  usePlotContext: () => ({ plotID: 1, plotName: 'Test Plot' }),
  useSiteContext: () => ({ schemaName: 'forestgeo_testing', siteName: 'Test Site' })
}));

vi.mock('@/ailogger', () => ({ default: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } }));

vi.mock('@/components/shared/ContextValidationGuard', () => ({
  default: ({ children }: { children: React.ReactNode }) => <div>{children}</div>
}));

vi.mock('@/app/hooks/useasyncuploadfeature', () => ({ useAsyncUploadFeature: () => false }));
vi.mock('@/app/hooks/usebackgroundvalidation', () => ({ useBackgroundValidation: () => ({ startValidation: vi.fn() }) }));

vi.mock('@/components/uploadsystem/segments/uploadasyncjob', () => ({ default: () => null }));
vi.mock('@/components/uploadsystem/segments/uploadfiresql', () => ({
  default: ({ selectedDelimiters }: { selectedDelimiters: Record<string, string> }) => (
    <div data-testid="delimiters-used-for-upload">{JSON.stringify(selectedDelimiters)}</div>
  )
}));
vi.mock('@/components/uploadsystem/segments/uploaderror', () => ({ default: () => null }));
vi.mock('@/components/uploadsystem/segments/uploadvalidation', () => ({ default: () => null }));
vi.mock('@/components/uploadsystem/segments/uploadvalidationerrors', () => ({ default: () => null }));
vi.mock('@/components/uploadsystem/segments/uploadupdatevalidations', () => ({ default: () => null }));
vi.mock('@/components/uploadsystem/segments/uploadfireazure', () => ({ default: () => null }));
vi.mock('@/components/uploadsystem/segments/uploadcomplete', () => ({ default: () => null }));
vi.mock('@/components/uploadsystem/segments/uploadreingestion', () => ({ default: () => null }));
vi.mock('@/components/uploadsystem/segments/uploadrevisionmatch', () => ({ default: () => null }));
vi.mock('@/components/uploadsystem/segments/uploadrevisionapply', () => ({ default: () => null }));
vi.mock('@/components/uploadsystem/segments/uploadarcgispreflight', () => ({ default: () => null }));
vi.mock('@/components/uploadsystem/segments/measurementreplacementconfirmdialog', () => ({ default: () => null }));
vi.mock('@/components/client/modals/failedmeasurementsmodal', () => ({ default: () => null }));

const CANONICAL_HEADERS = ['tag', 'stemtag', 'spcode', 'quadrat', 'lx', 'ly', 'dbh', 'date'];
const CANONICAL_ROW = ['T001', 'S1', 'ACAL', 'Q1', '1', '2', '10', '2024-01-01'];
const SAME_FILE_NAME = 'census.csv';
const CONTINUE_BUTTON_NAME = /Continue Upload|Fix validation errors to continue|Analyzing files/;

interface FileShape {
  delimiter: string;
  extraColumnCount: number;
}
const SEMICOLON_FILE: FileShape = { delimiter: ';', extraColumnCount: 0 };
// One column wider than the semicolon file, so its preview can be told apart from the old file's.
const COMMA_FILE: FileShape = { delimiter: ',', extraColumnCount: 1 };

function columnCountOf({ extraColumnCount }: FileShape): number {
  return CANONICAL_HEADERS.length + extraColumnCount;
}

function buildFile({ delimiter, extraColumnCount }: FileShape, name = SAME_FILE_NAME): File {
  const extraHeaders = Array.from({ length: extraColumnCount }, (_, index) => `note${index}`);
  const extraCells = extraHeaders.map(() => 'x');
  const content =
    [
      [...CANONICAL_HEADERS, ...extraHeaders],
      [...CANONICAL_ROW, ...extraCells]
    ]
      .map(cells => cells.join(delimiter))
      .join('\n') + '\n';
  return new File([content], name, { type: 'text/csv' });
}

describe('UploadParent keeps a delimiter only for the file it was chosen for', () => {
  beforeEach(() => {
    clearAllCaches();
  });

  function renderFileStep() {
    const user = userEvent.setup();
    const view = render(<UploadParent onReset={vi.fn()} overrideUploadForm={FormType.measurements} />);
    const dropFile = async (file: File) => {
      const input = view.container.querySelector('input[type="file"]') as HTMLInputElement;
      await act(async () => {
        fireEvent.change(input, { target: { files: [file] } });
      });
    };
    return { user, dropFile };
  }

  const continueButton = () => screen.getByRole('button', { name: CONTINUE_BUTTON_NAME });
  const detectedColumnCount = () => screen.queryByText(/columns$/)?.textContent;
  const waitForPreviewOf = (shape: FileShape) =>
    waitFor(() => expect(detectedColumnCount(), 'column count the preview detected').toBe(`Detected: ${columnCountOf(shape)} columns`));

  async function continueAndReadDelimitersUsedForUpload(user: ReturnType<typeof userEvent.setup>) {
    await waitFor(() => expect(continueButton()).toBeEnabled());
    await user.click(continueButton());
    return JSON.parse((await screen.findByTestId('delimiters-used-for-upload')).textContent ?? '{}');
  }

  it('uses a comma for a comma file added after a same-named semicolon file was removed', async () => {
    const { user, dropFile } = renderFileStep();

    await dropFile(buildFile(SEMICOLON_FILE));
    await waitFor(() => expect(continueButton()).toBeEnabled());

    await user.click(screen.getByTestId('remove-file-0'));
    await dropFile(buildFile(COMMA_FILE));
    await waitForPreviewOf(COMMA_FILE);

    expect(await continueAndReadDelimitersUsedForUpload(user)).toEqual({ [SAME_FILE_NAME]: ',' });
  });

  it('uses a comma for a comma file that replaces a same-named semicolon file', async () => {
    const { user, dropFile } = renderFileStep();

    await dropFile(buildFile(SEMICOLON_FILE));
    await waitFor(() => expect(continueButton()).toBeEnabled());

    await dropFile(buildFile(COMMA_FILE));
    const confirmDialog = await screen.findByRole('dialog');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Replace' }));
    await waitForPreviewOf(COMMA_FILE);

    expect(await continueAndReadDelimitersUsedForUpload(user)).toEqual({ [SAME_FILE_NAME]: ',' });
  });

  it('keeps the delimiter a user chose by hand for a file that stays in the list', async () => {
    const { user, dropFile } = renderFileStep();
    const keptFileName = 'kept.csv';

    await dropFile(buildFile(COMMA_FILE, 'removed.csv'));
    await dropFile(buildFile(COMMA_FILE, keptFileName));
    await waitFor(() => expect(continueButton()).toBeEnabled());

    await user.click(screen.getByRole('tab', { name: new RegExp(keptFileName) }));
    await user.click(screen.getByRole('combobox', { name: 'Select delimiter' }));
    await user.click(await screen.findByRole('option', { name: /Pipe/ }));
    await waitFor(() => expect(continueButton()).toBeDisabled());

    await user.click(screen.getByTestId('remove-file-0'));

    await waitFor(() => expect(screen.getAllByText(keptFileName).length).toBeGreaterThan(0));
    expect(detectedColumnCount(), 'column count the preview detected').toBe('Detected: 1 columns');
    expect(continueButton()).toBeDisabled();
  });
});
