import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import UploadFireSQL from './uploadfiresql';
import UploadError from './uploaderror';
import { FileWithStream, ReviewStates, type UploadFireProps } from '@/config/macros/uploadsystemmacros';
import { FormType, SourceFormat } from '@/config/macros/formdetails';
import { UploadMode } from '@/config/uploadmodes';
import { HTTPResponses } from '@/config/macros';
import { UPLOAD_REFUSED_CODE } from '@/lib/uploads/upload-refused-error';

vi.mock('@/app/contexts/compat-hooks', () => ({
  usePlotContext: () => ({ plotID: 7, plotName: 'Test Plot', dimensionX: 100, dimensionY: 100 }),
  useOrgCensusContext: () => ({ dateRanges: [{ censusID: 3 }] })
}));

vi.mock('@/app/hooks/usebackgroundvalidation', () => ({
  useBackgroundValidation: () => ({ startValidation: vi.fn() })
}));

vi.mock('@/app/hooks/useuploadsession', async importOriginal => ({
  ...(await importOriginal<typeof import('@/app/hooks/useuploadsession')>()),
  useUploadSession: () => ({
    sessionId: 'refusal-session',
    getCurrentSessionId: () => 'refusal-session',
    createSession: vi.fn().mockResolvedValue('refusal-session'),
    updateState: vi.fn().mockResolvedValue(undefined),
    completeSession: vi.fn().mockResolvedValue(undefined),
    cancelSession: vi.fn().mockResolvedValue(undefined),
    sendManualHeartbeat: vi.fn().mockResolvedValue(true),
    isSessionActive: true
  })
}));

vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { name: 'Test User' } }, status: 'authenticated' })
}));

vi.mock('@/app/contexts/animationcacheprovider', () => ({
  useAnimationCacheContext: () => ({ getAnimationUrl: (path: string) => path })
}));

vi.mock('@lottiefiles/dotlottie-react', () => ({
  DotLottieReact: () => null
}));

const SQL_PACKET_LOAD_PATH = '/api/sqlpacketload';
const REFUSAL_SENTENCE =
  'Clean re-upload refused: active species rows are already referenced by trees or species limits for the following SpeciesCode value(s): querc1. Use Revisions Upload instead.';

describe('UploadFireSQL: a reference Clean Re-Upload the server refuses', () => {
  const fetchMock = vi.fn();
  const setUploadError = vi.fn();
  const setReviewState = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    setUploadError.mockReset();
    setReviewState.mockReset();
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: REFUSAL_SENTENCE, code: UPLOAD_REFUSED_CODE }), {
          status: HTTPResponses.CONFLICT,
          headers: { 'Content-Type': 'application/json' }
        })
    );
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderSpeciesCleanReupload() {
    const file = new FileWithStream(new File(['spcode,species\nquerc1,alba'], 'species.csv', { type: 'text/csv' }), false);
    const props: UploadFireProps = {
      schema: 'forestgeo_testing',
      uploadForm: FormType.species,
      uploadMode: UploadMode.CLEAN_REUPLOAD,
      sourceFormat: SourceFormat.csv,
      personnelRecording: '',
      acceptedFiles: [file],
      parsedData: {},
      selectedDelimiters: { 'species.csv': ',' },
      quadratOverlapAcknowledgment: null,
      onQuadratOverlapAcknowledgmentRequired: vi.fn(),
      setUploadOutcome: vi.fn(),
      setIsDataUnsaved: vi.fn(),
      setUploadError,
      setErrorComponent: vi.fn(),
      setReviewState,
      setAllRowToCMID: vi.fn(),
      setValidationRequested: vi.fn()
    };
    return render(<UploadFireSQL {...props} />);
  }

  it('makes exactly one request and hands the wizard the refusal as a plain sentence', async () => {
    renderSpeciesCleanReupload();

    await waitFor(() => expect(setUploadError).toHaveBeenCalled(), { timeout: 10_000 });

    const sqlPacketLoadRequests = fetchMock.mock.calls.filter(call => String(call[0]).includes(SQL_PACKET_LOAD_PATH));
    expect(sqlPacketLoadRequests, 'a refusal is deterministic and must not be retried').toHaveLength(1);
    expect(setReviewState).toHaveBeenCalledWith(ReviewStates.ERRORS);
    const shownError = setUploadError.mock.calls[0][0] as Error;
    expect(shownError.message).toBe(REFUSAL_SENTENCE);
  });

  it('does not retry a refusal whose sentence contains a word the retry loop looks for', async () => {
    const sentenceNamingTimeout = REFUSAL_SENTENCE.replace('querc1', 'timeout');
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ error: sentenceNamingTimeout, code: UPLOAD_REFUSED_CODE }), {
          status: HTTPResponses.CONFLICT,
          headers: { 'Content-Type': 'application/json' }
        })
    );
    renderSpeciesCleanReupload();

    await waitFor(() => expect(setUploadError).toHaveBeenCalled(), { timeout: 20_000 });

    const sqlPacketLoadRequests = fetchMock.mock.calls.filter(call => String(call[0]).includes(SQL_PACKET_LOAD_PATH));
    console.log(`[uploadfiresql refusal] requests=${sqlPacketLoadRequests.length} shown="${(setUploadError.mock.calls[0][0] as Error).message}"`);
    expect(sqlPacketLoadRequests).toHaveLength(1);
    expect((setUploadError.mock.calls[0][0] as Error).message).toBe(sentenceNamingTimeout);
  }, 30_000);

  it('shows the refusal in the error segment as the sentence alone, with no JSON and no status prefix', async () => {
    renderSpeciesCleanReupload();
    await waitFor(() => expect(setUploadError).toHaveBeenCalled(), { timeout: 10_000 });
    const shownError = setUploadError.mock.calls[0][0];

    render(
      <UploadError
        error={shownError}
        component="UploadFire"
        acceptedFiles={[]}
        setAcceptedFiles={vi.fn()}
        setReviewState={vi.fn()}
        handleReturnToStart={vi.fn()}
        resetError={vi.fn()}
      />
    );

    const shownText = screen.getByText(/Clean re-upload refused/).textContent ?? '';
    expect(shownText).toBe(REFUSAL_SENTENCE);
    expect(shownText).not.toContain('{');
  });
});
