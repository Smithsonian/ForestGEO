import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor } from '@testing-library/react';
import UploadFireAzure from './uploadfireazure';
import { FormType, SourceFormat } from '@/config/macros/formdetails';
import { ReviewStates } from '@/config/macros/uploadsystemmacros';
import { HTTPResponses } from '@/config/macros';

const SCHEMA = 'forestgeo_testing';
const PLOT_ID = 11;
const PLOT_NAME = 'serc';
const PLOT_CENSUS_NUMBER = 2;
const FILES_ENDPOINT = '/api/files/upload';

vi.mock('@/app/contexts/compat-hooks', () => ({
  usePlotContext: () => ({ plotID: 11, plotName: 'serc' }),
  useSiteContext: () => ({ schemaName: 'forestgeo_testing' }),
  useOrgCensusContext: () => ({ plotCensusNumber: 2 })
}));
vi.mock('@/app/contexts/animationcacheprovider', () => ({ useAnimationCacheContext: () => ({ getAnimationUrl: (name: string) => name }) }));
vi.mock('@lottiefiles/dotlottie-react', () => ({ DotLottieReact: () => null }));
vi.mock('@/ailogger', () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

const GOOD_FILE = new File(['tag,spcode\nT1,ACAL\n'], 'good.csv', { type: 'text/csv' });
const BAD_FILE = new File(['tag,spcode\nT2,ACBE\n'], 'bad.csv', { type: 'text/csv' });

function respondWith(status: number): Response {
  return { ok: status === HTTPResponses.OK, status } as Response;
}

function renderUpload(files: File[]) {
  const callbacks = {
    setReviewState: vi.fn(),
    setUploadError: vi.fn(),
    setErrorComponent: vi.fn(),
    setIsDataUnsaved: vi.fn(),
    setSourceFilesNotStored: vi.fn()
  };
  render(
    <UploadFireAzure
      user="tester"
      acceptedFiles={files as never}
      allRowToCMID={[]}
      uploadForm={FormType.measurements}
      sourceFormat={SourceFormat.csv}
      {...callbacks}
    />
  );
  return callbacks;
}

describe('UploadFireAzure when a source file cannot be stored', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  it.each([
    ['the server answers 500', () => Promise.resolve(respondWith(HTTPResponses.INTERNAL_SERVER_ERROR))],
    ['the server answers 400', () => Promise.resolve(respondWith(HTTPResponses.INVALID_REQUEST))],
    ['the network drops the request (TypeError)', () => Promise.reject(new TypeError('Failed to fetch'))]
  ])('still reaches the completion screen and records the file as not stored when %s', async (_label, answer) => {
    vi.mocked(fetch).mockImplementation(answer);

    const callbacks = renderUpload([GOOD_FILE]);

    await waitFor(() => expect(callbacks.setReviewState).toHaveBeenCalledWith(ReviewStates.COMPLETE));
    expect(callbacks.setReviewState, 'the error screen must never be shown for a file that failed to store').not.toHaveBeenCalledWith(ReviewStates.ERRORS);
    expect(callbacks.setUploadError).not.toHaveBeenCalled();
    expect(callbacks.setSourceFilesNotStored).toHaveBeenCalledWith({
      files: [GOOD_FILE],
      scope: {
        schema: SCHEMA,
        plotID: PLOT_ID,
        plotName: PLOT_NAME,
        plotCensusNumber: PLOT_CENSUS_NUMBER,
        formType: FormType.measurements,
        sourceFormat: SourceFormat.csv
      }
    });
  });

  it('records only the file that failed when another file was stored', async () => {
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) =>
      String(input).includes('fileName=bad.csv') ? respondWith(HTTPResponses.INTERNAL_SERVER_ERROR) : respondWith(HTTPResponses.OK)
    );

    const callbacks = renderUpload([GOOD_FILE, BAD_FILE]);

    await waitFor(() => expect(callbacks.setReviewState).toHaveBeenCalledWith(ReviewStates.COMPLETE));
    const recorded = callbacks.setSourceFilesNotStored.mock.calls.at(-1)?.[0];
    expect(recorded?.files.map((file: File) => file.name)).toEqual(['bad.csv']);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => String(url).split('?')[0])).toEqual([FILES_ENDPOINT, FILES_ENDPOINT]);
  });

  it('records nothing as missing when every file was stored', async () => {
    vi.mocked(fetch).mockResolvedValue(respondWith(HTTPResponses.OK));

    const callbacks = renderUpload([GOOD_FILE, BAD_FILE]);

    await waitFor(() => expect(callbacks.setReviewState).toHaveBeenCalledWith(ReviewStates.COMPLETE));
    expect(callbacks.setSourceFilesNotStored).toHaveBeenLastCalledWith(null);
  });
});
