import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, renderHook, waitFor } from '@testing-library/react';
import { useMemo } from 'react';
import UploadFireSQL from './uploadfiresql';
import { FileWithStream, ReviewStates, type UploadFireProps } from '@/config/macros/uploadsystemmacros';
import { FormType, SourceFormat } from '@/config/macros/formdetails';
import { UploadMode } from '@/config/uploadmodes';
import { ConcurrentUploadError } from '@/app/hooks/useuploadsession';
import { CONCURRENT_UPLOAD_MESSAGE } from '@/lib/errorhelpers';
import { isUploadSessionRestartRequiredError } from '@/components/uploadsystemhelpers/uploadsessionconflicts';
import { HTTPResponses } from '@/config/macros';
import { findRetryClassifierSubstrings } from '@/tests/setup/retry-classifier-substrings';

import { mutate } from 'swr';
import { useSelectOptions } from '@/lib/query/useSelectOptions';
import type { ChoiceList } from '@/lib/query/selectOptions';

vi.unmock('@/config/datamapper');

const startValidation = vi.fn();
const selectedCensus = vi.hoisted(() => ({ censusID: 3 }));
const uploadSession = vi.hoisted(() => ({
  onSessionExpired: null as null | (() => void),
  currentSessionId: 'test-session-id' as string | null,
  /** Session IDs the next createSession calls hand out, one per upload attempt; empty keeps the current ID. */
  sessionIdsForNextAttempts: [] as string[],
  /** How many times the wizard called sendManualHeartbeat in the current test. */
  heartbeatCalls: 0,
  /** What the server answers a heartbeat: the session is live, it has ended there (HTTP 404), or no answer. */
  heartbeatAnswer: 'live' as 'live' | 'session-ended' | 'unanswered',
  /** The next updateState call with this state waits until the test calls releaseHeldStateUpdate; later calls are not held. */
  stateToHold: null as string | null,
  releaseHeldStateUpdate: null as null | ((error?: Error) => void)
}));

vi.mock('@/app/contexts/compat-hooks', () => ({
  usePlotContext: () => useMemo(() => ({ plotID: 7, plotName: 'Test Plot', dimensionX: 100, dimensionY: 100 }), []),
  useOrgCensusContext: () => useMemo(() => ({ plotID: 7, dateRanges: [{ censusID: selectedCensus.censusID }] }), [selectedCensus.censusID])
}));

vi.mock('@/app/hooks/usebackgroundvalidation', () => ({
  useBackgroundValidation: () => ({ startValidation })
}));

const createSession = vi.hoisted(() =>
  vi.fn(async () => {
    uploadSession.currentSessionId = uploadSession.sessionIdsForNextAttempts.shift() ?? uploadSession.currentSessionId;
    return uploadSession.currentSessionId;
  })
);

vi.mock('@/app/hooks/useuploadsession', async importOriginal => ({
  ...(await importOriginal<typeof import('@/app/hooks/useuploadsession')>()),
  useUploadSession: (options: { onSessionExpired?: () => void }) => {
    uploadSession.onSessionExpired = options.onSessionExpired ?? null;
    const actions = useMemo(
      () => ({
        getCurrentSessionId: () => uploadSession.currentSessionId,
        createSession,
        updateState: vi.fn(async (state: string) => {
          if (state !== uploadSession.stateToHold) return;
          uploadSession.stateToHold = null;
          await new Promise<void>((resolve, reject) => {
            uploadSession.releaseHeldStateUpdate = error => (error ? reject(error) : resolve());
          });
        }),
        completeSession: vi.fn().mockResolvedValue(undefined),
        cancelSession: vi.fn().mockResolvedValue(undefined),
        // As the real hook (app/hooks/useuploadsession.ts): true for a live session; on HTTP 404 it drops the
        // session ID, reports the expiry and returns false; with no answer it only returns false.
        sendManualHeartbeat: vi.fn(async () => {
          uploadSession.heartbeatCalls += 1;
          if (uploadSession.heartbeatAnswer === 'session-ended') {
            uploadSession.currentSessionId = null;
            uploadSession.onSessionExpired?.();
          }
          return uploadSession.heartbeatAnswer === 'live';
        }),
        isSessionActive: true
      }),
      []
    );
    return { sessionId: uploadSession.currentSessionId, ...actions };
  }
}));

vi.mock('next-auth/react', () => ({
  useSession: () => useMemo(() => ({ data: { user: { name: 'Test User' } }, status: 'authenticated' }), [])
}));

vi.mock('@/app/contexts/animationcacheprovider', () => ({
  useAnimationCacheContext: () => ({ getAnimationUrl: (path: string) => path })
}));

// The real player loads a WASM asset over the network and requires IntersectionObserver, neither
// of which exist in this unit-test environment; the progress animation is not under test here.
vi.mock('@lottiefiles/dotlottie-react', () => ({
  DotLottieReact: () => null
}));

function buildQuadratFile(): FileWithStream {
  const csvContent = ['quadrat,startx,starty,dimx,dimy,area,quadratshape', 'Q0001,0,0,20,20,400,square'].join('\n');
  const raw = new File([csvContent], 'quadrats.csv', { type: 'text/csv' });
  return new FileWithStream(raw, false);
}

function buildMultiChunkQuadratFile(): FileWithStream {
  const rows = Array.from(
    { length: 10_000 },
    (_, index) => `Q${String(index + 1).padStart(5, '0')},${index % 100},${Math.floor(index / 100)},1,1,1,square,valid-multi-chunk-regression-row`
  );
  const csvContent = ['quadrat,startx,starty,dimx,dimy,area,quadratshape,notes', ...rows].join('\n');
  const raw = new File([csvContent], 'quadrats-multi-chunk.csv', { type: 'text/csv' });
  return new FileWithStream(raw, false);
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

// The scope the mocked plot and census contexts above give the wizard.
const WIZARD_SCHEMA = 'forestgeo_testing';
const WIZARD_PLOT_ID = 7;
const WIZARD_CENSUS_ID = 3;
const UPLOAD_COMPLETION_TIMEOUT_MS = 10_000;
const SQL_PACKET_LOAD_PATH = '/api/sqlpacketload';
const CENSUS_REPLACEMENT_PATH = '/api/uploadsession/censusreplacement';
const CENSUS_REPLACED_ANSWER = { completed: true, deletedRows: 0 };
const REPLACING_CENSUS_STATUS = 'Replacing existing census data...';

/** The fetch and callbacks of the wizard that wizardProps renders, shared by the describe blocks below that use it. */
const wizardFetch = vi.fn();
const wizardCallbacks = {
  setUploadOutcome: vi.fn(),
  setIsDataUnsaved: vi.fn(),
  setUploadError: vi.fn(),
  setErrorComponent: vi.fn(),
  setReviewState: vi.fn(),
  setAllRowToCMID: vi.fn(),
  setValidationRequested: vi.fn()
};

function resetWizardMocks(): void {
  for (const mock of [wizardFetch, startValidation, ...Object.values(wizardCallbacks)]) mock.mockReset();
  vi.stubGlobal('fetch', wizardFetch);
}

/** Props of a measurements Clean Re-Upload of the given CSV files into the mocked scope. */
function wizardProps(acceptedFiles: FileWithStream[], overrides: Partial<UploadFireProps> = {}): UploadFireProps {
  return {
    schema: WIZARD_SCHEMA,
    uploadForm: FormType.measurements,
    uploadMode: UploadMode.CLEAN_REUPLOAD,
    sourceFormat: SourceFormat.csv,
    personnelRecording: '',
    acceptedFiles,
    parsedData: {},
    selectedDelimiters: Object.fromEntries(acceptedFiles.map(file => [file.name, ','])),
    quadratOverlapAcknowledgment: null,
    onQuadratOverlapAcknowledgmentRequired: vi.fn(),
    ...wizardCallbacks,
    ...overrides
  };
}

function recordedOutcomes() {
  return wizardCallbacks.setUploadOutcome.mock.calls.map(([outcome]) => outcome).filter(outcome => outcome !== undefined);
}

describe('UploadFireSQL — the /api/sqlpacketload request body', () => {
  const fetchMock = vi.fn();
  const setReviewState = vi.fn();
  const setIsDataUnsaved = vi.fn();
  const setUploadError = vi.fn();
  const setErrorComponent = vi.fn();
  const setUploadOutcome = vi.fn();
  const setAllRowToCMID = vi.fn();
  const setValidationRequested = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    setReviewState.mockReset();
    setIsDataUnsaved.mockReset();
    setUploadError.mockReset();
    setErrorComponent.mockReset();
    setUploadOutcome.mockReset();
    setAllRowToCMID.mockReset();
    setValidationRequested.mockReset();
    startValidation.mockReset();
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ transactionCompleted: true, batchID: 'BATCH-TEST' })));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function renderQuadratUpload() {
    const props: UploadFireProps = {
      schema: 'forestgeo_testing',
      uploadForm: FormType.quadrats,
      uploadMode: UploadMode.CLEAN_REUPLOAD,
      sourceFormat: SourceFormat.csv,
      personnelRecording: '',
      acceptedFiles: [buildQuadratFile()],
      parsedData: {},
      selectedDelimiters: { 'quadrats.csv': ',' },
      quadratOverlapAcknowledgment: null,
      onQuadratOverlapAcknowledgmentRequired: vi.fn(),
      setUploadOutcome,
      setIsDataUnsaved,
      setUploadError,
      setErrorComponent,
      setReviewState,
      setAllRowToCMID,
      setValidationRequested
    };
    return render(<UploadFireSQL {...props} />);
  }

  // Quadrats uploads (non-measurements) never populate `rawPayload`, so uploadToSql always takes
  // the `fileRowSet` JSON.stringify branch — the real production path a quadrat file travels.
  it('sends a quadrats upload through the fileRowSet branch, with no coordinate-orientation field', async () => {
    renderQuadratUpload();

    await waitFor(() => {
      const sqlPacketLoadCalls = fetchMock.mock.calls.filter(call => String(call[0]).includes('/api/sqlpacketload'));
      expect(sqlPacketLoadCalls.length).toBeGreaterThan(0);
    });

    const sqlPacketLoadCall = fetchMock.mock.calls.find(call => String(call[0]).includes('/api/sqlpacketload'));
    expect(sqlPacketLoadCall).toBeDefined();
    const requestInit = sqlPacketLoadCall?.[1] as RequestInit;
    const requestBody = JSON.parse(String(requestInit.body));

    expect(requestBody.formType).toBe(FormType.quadrats);
    // Coordinates are south-west by definition, so the client must not negotiate an orientation.
    expect(requestBody.coordinateReferenceCorner).toBeUndefined();
    // fileRowSet branch: the request must NOT carry rawRows (that is the measurements-mapping branch).
    expect(requestBody.fileRowSet).toBeDefined();
    expect(requestBody.rawRows).toBeUndefined();
  });

  it('returns a server-discovered overlap challenge to the review step instead of a generic error', async () => {
    const overlapSummary = {
      layoutSignature: 'quadrat-layout-v1-0123456789abcdef',
      reportedPairCount: 1,
      minimumPairCount: 1,
      truncated: false,
      pairs: [{ key: 'pair-1', message: 'Quadrat "Q0001" overlaps quadrat "EXISTING".' }]
    };
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          code: 'QUADRAT_OVERLAPS_REQUIRE_ACKNOWLEDGMENT',
          error: 'Review and confirm overlaps.',
          overlapSummaries: [overlapSummary]
        },
        400
      )
    );
    const onAcknowledgmentRequired = vi.fn();

    const props: UploadFireProps = {
      schema: 'forestgeo_testing',
      uploadForm: FormType.quadrats,
      uploadMode: UploadMode.REVISIONS,
      sourceFormat: SourceFormat.csv,
      personnelRecording: '',
      acceptedFiles: [buildQuadratFile()],
      parsedData: {},
      selectedDelimiters: { 'quadrats.csv': ',' },
      quadratOverlapAcknowledgment: null,
      onQuadratOverlapAcknowledgmentRequired: onAcknowledgmentRequired,
      setUploadOutcome,
      setIsDataUnsaved,
      setUploadError,
      setErrorComponent,
      setReviewState,
      setAllRowToCMID,
      setValidationRequested
    };
    render(<UploadFireSQL {...props} />);

    await waitFor(() => {
      expect(onAcknowledgmentRequired).toHaveBeenCalledWith([overlapSummary]);
    });
    expect(setUploadError).not.toHaveBeenCalled();
    expect(setReviewState).not.toHaveBeenCalledWith(ReviewStates.ERRORS);
  });

  it('uploads a quadrat file atomically in one clean-reupload request', async () => {
    const props: UploadFireProps = {
      schema: 'forestgeo_testing',
      uploadForm: FormType.quadrats,
      uploadMode: UploadMode.CLEAN_REUPLOAD,
      sourceFormat: SourceFormat.csv,
      personnelRecording: '',
      acceptedFiles: [buildMultiChunkQuadratFile()],
      parsedData: {},
      selectedDelimiters: { 'quadrats-multi-chunk.csv': ',' },
      quadratOverlapAcknowledgment: null,
      onQuadratOverlapAcknowledgmentRequired: vi.fn(),
      setUploadOutcome,
      setIsDataUnsaved,
      setUploadError,
      setErrorComponent,
      setReviewState,
      setAllRowToCMID,
      setValidationRequested
    };

    render(<UploadFireSQL {...props} />);

    await waitFor(
      () => {
        const sqlPacketLoadCalls = fetchMock.mock.calls.filter(call => String(call[0]).includes('/api/sqlpacketload'));
        expect(sqlPacketLoadCalls.length).toBe(1);
      },
      { timeout: 10_000 }
    );

    const requestBodies = fetchMock.mock.calls
      .filter(call => String(call[0]).includes('/api/sqlpacketload'))
      .map(call => JSON.parse(String((call[1] as RequestInit).body)));
    expect(requestBodies.map(body => body.uploadMode)).toEqual([UploadMode.CLEAN_REUPLOAD]);
    // #507: the fileRowSet (client-resolved) branch must also send chunkSequence,
    // not only the rawPayload (server-resolved) branch.
    expect(requestBodies[0].chunkSequence).toBe(1);
  });

  it.each([
    { form: FormType.species, headers: 'spcode,species,authority', key: 'spcode', row: (code: string) => `${code},alba,${'authority '.repeat(10)}` },
    { form: FormType.attributes, headers: 'code,description,status', key: 'code', row: (code: string) => `${code},${'description '.repeat(10)},alive` },
    {
      form: FormType.personnel,
      headers: 'firstname,lastname,role,roledescription',
      key: 'firstname',
      row: (code: string) => `${code},Tester,Recorder,${'description '.repeat(10)}`
    }
  ])('preserves every row of a $form file larger than 256 KB in one clean-reupload request (#472)', async ({ form, headers, key, row }) => {
    const codes = Array.from({ length: 3_000 }, (_, index) => `R${String(index).padStart(5, '0')}`);
    const file = new FileWithStream(new File([[headers, ...codes.map(row)].join('\n')], `${form}.csv`, { type: 'text/csv' }), false);
    expect(file.size).toBeGreaterThan(256 * 1024);

    render(
      <UploadFireSQL
        schema="forestgeo_testing"
        uploadForm={form}
        uploadMode={UploadMode.CLEAN_REUPLOAD}
        sourceFormat={SourceFormat.csv}
        personnelRecording=""
        acceptedFiles={[file]}
        parsedData={{}}
        selectedDelimiters={{ [file.name]: ',' }}
        setUploadOutcome={setUploadOutcome}
        setIsDataUnsaved={setIsDataUnsaved}
        setUploadError={setUploadError}
        setErrorComponent={setErrorComponent}
        setReviewState={setReviewState}
        setAllRowToCMID={setAllRowToCMID}
        setValidationRequested={setValidationRequested}
      />
    );

    // Wait until the entire SQL upload finishes: checking at the first request can
    // pass while a later chunk is still queued to delete the rows it just inserted.
    await waitFor(() => expect(setReviewState).toHaveBeenCalledWith(ReviewStates.UPLOAD_AZURE), { timeout: 10_000 });
    expect(setUploadError).not.toHaveBeenCalled();

    const requests = fetchMock.mock.calls
      .filter(call => String(call[0]).includes('/api/sqlpacketload'))
      .map(call => JSON.parse(String((call[1] as RequestInit).body)));
    expect(requests).toHaveLength(1);
    expect(requests[0].uploadMode).toBe(UploadMode.CLEAN_REUPLOAD);
    const uploadedRows = Object.values(requests[0].fileRowSet) as Record<string, string>[];
    expect(uploadedRows).toHaveLength(codes.length);
    expect(new Set(uploadedRows.map(uploadedRow => uploadedRow[key]))).toEqual(new Set(codes));
  });
  it('rejects a compact reference file above the row limit before sending any rows', async () => {
    const csv = ['code,description,status', ...Array.from({ length: 10001 }, (_, i) => `A${i},description,alive`)].join('\n');
    const file = new FileWithStream(new File([csv], 'attributes.csv', { type: 'text/csv' }), false);
    expect(file.size).toBeLessThan(8 * 1024 * 1024);
    render(
      <UploadFireSQL
        schema="forestgeo_testing"
        uploadForm={FormType.attributes}
        uploadMode={UploadMode.CLEAN_REUPLOAD}
        sourceFormat={SourceFormat.csv}
        personnelRecording=""
        acceptedFiles={[file]}
        parsedData={{}}
        selectedDelimiters={{ 'attributes.csv': ',' }}
        quadratOverlapAcknowledgment={null}
        onQuadratOverlapAcknowledgmentRequired={vi.fn()}
        setUploadOutcome={setUploadOutcome}
        setIsDataUnsaved={setIsDataUnsaved}
        setUploadError={setUploadError}
        setErrorComponent={setErrorComponent}
        setReviewState={setReviewState}
        setAllRowToCMID={setAllRowToCMID}
        setValidationRequested={setValidationRequested}
      />
    );
    await waitFor(() => expect(setUploadError).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('10,000 rows per file') })));
    expect(fetchMock.mock.calls.filter(call => String(call[0]).includes('/api/sqlpacketload'))).toHaveLength(0);
  });

  it('shows the one-upload-at-a-time message when the census already has an upload in progress (#615)', async () => {
    createSession.mockRejectedValueOnce(new ConcurrentUploadError('Another upload is in progress for Plot 7, Census 3. Session: existing-session'));

    renderQuadratUpload();

    await waitFor(() => expect(setUploadError).toHaveBeenCalled());
    const shownError = setUploadError.mock.calls[0]?.[0] as Error;
    expect(shownError.message, `wizard showed: ${shownError.message}`).toBe(CONCURRENT_UPLOAD_MESSAGE);
    expect(setReviewState).toHaveBeenCalledWith(ReviewStates.ERRORS);
    expect(fetchMock.mock.calls.filter(call => String(call[0]).includes('/api/sqlpacketload'))).toHaveLength(0);
  });
});

// The rawPayload branch is only reachable on the measurements + column-mapping flow. Covered
// separately so a later encoding change cannot silently diverge the two JSON.stringify branches.
describe('UploadFireSQL — the rawPayload request branch (measurements/mapping flow)', () => {
  const fetchMock = vi.fn();
  const setReviewState = vi.fn();
  const setIsDataUnsaved = vi.fn();
  const setUploadError = vi.fn();
  const setErrorComponent = vi.fn();
  const setUploadOutcome = vi.fn();
  const setAllRowToCMID = vi.fn();
  const setValidationRequested = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    setReviewState.mockReset();
    setIsDataUnsaved.mockReset();
    setUploadError.mockReset();
    setErrorComponent.mockReset();
    setUploadOutcome.mockReset();
    setAllRowToCMID.mockReset();
    setValidationRequested.mockReset();
    startValidation.mockReset();
    fetchMock.mockImplementation(() => Promise.resolve(jsonResponse({ transactionCompleted: true, batchID: 'BATCH-TEST', failingRows: [] })));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([1, 10_001])('sends all %i measurement rows through the rawPayload branch, retaining chunking for large files', async rowCount => {
    const csvContent = ['tag,spcode,quadrat,lx,ly,date', ...Array.from({ length: rowCount }, (_, index) => `${index + 1},ABAL,Q0001,1.5,2.5,2020-01-01`)].join(
      '\n'
    );
    const raw = new File([csvContent], 'measurements.csv', { type: 'text/csv' });
    const file = new FileWithStream(raw, false);

    const props: UploadFireProps = {
      schema: 'forestgeo_testing',
      uploadForm: FormType.measurements,
      uploadMode: UploadMode.CLEAN_REUPLOAD,
      sourceFormat: SourceFormat.csv,
      personnelRecording: '',
      acceptedFiles: [file],
      parsedData: {},
      selectedDelimiters: { 'measurements.csv': ',' },
      quadratOverlapAcknowledgment: null,
      onQuadratOverlapAcknowledgmentRequired: vi.fn(),
      setUploadOutcome,
      setIsDataUnsaved,
      setUploadError,
      setErrorComponent,
      setReviewState,
      setAllRowToCMID,
      setValidationRequested
    };

    render(<UploadFireSQL {...props} />);

    const requestBodies = () =>
      fetchMock.mock.calls.filter(call => String(call[0]).includes('/api/sqlpacketload')).map(call => JSON.parse(String((call[1] as RequestInit).body)));
    // The 10,000-row case parses ~330KB in jsdom before the last chunk is requested; the default
    // 1s waitFor budget is enough locally but not under CI load.
    await waitFor(() => expect(requestBodies().flatMap(body => body.rawRows)).toHaveLength(rowCount), { timeout: 10_000 });

    const requests = requestBodies();
    if (rowCount > 1) {
      expect(file.size).toBeGreaterThan(256 * 1024);
      expect(requests.length).toBeGreaterThan(1);
    } else {
      expect(requests).toHaveLength(1);
    }
    for (const requestBody of requests) {
      // rawPayload branch: the request must carry rawRows, not a fileRowSet.
      expect(requestBody.rawRows).toBeDefined();
      expect(requestBody.fileRowSet).toBeUndefined();
    }

    // #507: every chunk request must carry its own stable 1-based chunkSequence
    // (PapaParse's actualChunkCount at parse time), and every chunk of this
    // upload must occupy a DISTINCT position — proving two different chunks
    // never collapse onto the same identity even though the queue may upload
    // them out of parse order.
    const chunkSequences = requests.map(requestBody => requestBody.chunkSequence);
    for (const value of chunkSequences) {
      expect(Number.isInteger(value) && value > 0, `chunkSequence must be a positive integer, got ${JSON.stringify(value)}`).toBe(true);
    }
    expect([...chunkSequences].sort((a, b) => a - b)).toEqual(Array.from({ length: requests.length }, (_, index) => index + 1));
  });

  // Issue #504: skipEmptyLines must be 'greedy' for measurements specifically, so a delimiter-only
  // padding row is skipped before staging and never trips the staging guard. Other form types
  // retain their existing (boolean `true`) parsing behavior.
  it('excludes delimiter-only padding rows from rawRows for a measurements file, sending only the real data rows', async () => {
    const csvContent = [
      'tag,spcode,quadrat,lx,ly,date',
      '1,ABAL,Q0001,1.5,2.5,2020-01-01',
      ',,,,,', // delimiter-only padding: 5 commas for the 6 header columns
      '2,ABAL,Q0001,3.5,4.5,2020-01-02'
    ].join('\n');
    const raw = new File([csvContent], 'measurements.csv', { type: 'text/csv' });
    const file = new FileWithStream(raw, false);

    const props: UploadFireProps = {
      schema: 'forestgeo_testing',
      uploadForm: FormType.measurements,
      uploadMode: UploadMode.CLEAN_REUPLOAD,
      sourceFormat: SourceFormat.csv,
      personnelRecording: '',
      acceptedFiles: [file],
      parsedData: {},
      selectedDelimiters: { 'measurements.csv': ',' },
      quadratOverlapAcknowledgment: null,
      onQuadratOverlapAcknowledgmentRequired: vi.fn(),
      setUploadOutcome,
      setIsDataUnsaved,
      setUploadError,
      setErrorComponent,
      setReviewState,
      setAllRowToCMID,
      setValidationRequested
    };

    render(<UploadFireSQL {...props} />);

    const requestBodies = () =>
      fetchMock.mock.calls.filter(call => String(call[0]).includes('/api/sqlpacketload')).map(call => JSON.parse(String((call[1] as RequestInit).body)));

    await waitFor(() => expect(requestBodies().flatMap(body => body.rawRows)).toHaveLength(2));

    const sentTags = requestBodies()
      .flatMap(body => body.rawRows)
      .map((rawRow: Record<string, unknown>) => rawRow.tag);
    expect(new Set(sentTags)).toEqual(new Set(['1', '2']));
  });

  // A row the server rejects (data.failingRows) is sent to /api/batchedupload once every file is
  // ingested, so the failed measurement can be recovered later. Its plot coordinates must survive
  // that hop, or a failed row's RawPlotX/RawPlotY end up NULL even when the source file carried px/py.
  it('carries plotX/plotY from a server-rejected row into the /api/batchedupload payload', async () => {
    const csvContent = ['tag,spcode,quadrat,lx,ly,date', '1,ABAL,Q0001,1.5,2.5,2020-01-01'].join('\n');
    const raw = new File([csvContent], 'measurements.csv', { type: 'text/csv' });
    const file = new FileWithStream(raw, false);

    fetchMock.mockImplementation((url: RequestInfo | URL) => {
      if (String(url).includes('/api/sqlpacketload')) {
        return Promise.resolve(
          jsonResponse({
            transactionCompleted: true,
            batchID: 'BATCH-TEST',
            failingRows: [
              {
                tag: '2',
                spcode: 'ABAL',
                quadrat: 'Q0001',
                lx: '1.5',
                ly: '2.5',
                px: 0,
                py: '267.5',
                date: '2020-01-01',
                failureReason: 'Duplicate row'
              }
            ]
          })
        );
      }
      if (String(url).includes(CENSUS_REPLACEMENT_PATH)) return Promise.resolve(jsonResponse(CENSUS_REPLACED_ANSWER));
      return Promise.resolve(jsonResponse({ message: 'Inserted ingestion error rows', rowCount: 1 }));
    });

    const props: UploadFireProps = {
      schema: 'forestgeo_testing',
      uploadForm: FormType.measurements,
      uploadMode: UploadMode.CLEAN_REUPLOAD,
      sourceFormat: SourceFormat.csv,
      personnelRecording: '',
      acceptedFiles: [file],
      parsedData: {},
      selectedDelimiters: { 'measurements.csv': ',' },
      quadratOverlapAcknowledgment: null,
      onQuadratOverlapAcknowledgmentRequired: vi.fn(),
      setUploadOutcome,
      setIsDataUnsaved,
      setUploadError,
      setErrorComponent,
      setReviewState,
      setAllRowToCMID,
      setValidationRequested
    };

    render(<UploadFireSQL {...props} />);

    await waitFor(() => {
      const batchedUploadCalls = fetchMock.mock.calls.filter(call => String(call[0]).includes('/api/batchedupload'));
      expect(batchedUploadCalls.length).toBeGreaterThan(0);
    });

    const batchedUploadCall = fetchMock.mock.calls.find(call => String(call[0]).includes('/api/batchedupload'));
    expect(batchedUploadCall).toBeDefined();
    const requestBody = JSON.parse(String((batchedUploadCall?.[1] as RequestInit).body));

    expect(requestBody).toHaveLength(1);
    expect(requestBody[0].plotX).toBe(0);
    expect(requestBody[0].plotY).toBe('267.5');
  });
});

// Drives the measurements path end to end through the mocked endpoints the real
// component calls, so the outcome is checked against what /api/verifysession returns.
describe('UploadFireSQL — the reconciled upload outcome (#525 item 4)', () => {
  const fetchMock = wizardFetch;
  const { setReviewState, setUploadError, setUploadOutcome, setValidationRequested } = wizardCallbacks;
  const ARCGIS_FILE_NAME = 'arcgis-import.xlsx';
  const ARCGIS_STAGED_ROWS = 4;
  const ARCGIS_COMMITTED_ROWS = 3;
  const ARCGIS_SERVER_BATCH = 'arc0000000000000000000000561';

  interface VerifiedCounts {
    processedCount: number;
    failedCount: number;
  }

  function buildMeasurementFile(fileName: string, rowCount: number): FileWithStream {
    const rows = Array.from({ length: rowCount }, (_, index) => `${index + 1},ABAL,Q0001,1.5,2.5,2020-01-01`);
    return new FileWithStream(new File([['tag,spcode,quadrat,lx,ly,date', ...rows].join('\n')], fileName, { type: 'text/csv' }), false);
  }

  function routeMeasurementUpload(
    stagedRowsByFile: Record<string, number>,
    verifiedByFile: Record<string, VerifiedCounts>,
    sqlPacketLoadExtras: Record<string, unknown> = {}
  ) {
    return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname === SQL_PACKET_LOAD_PATH) {
        const body = JSON.parse(String(init?.body));
        return Promise.resolve(jsonResponse({ transactionCompleted: true, batchID: body.batchID, failingRows: [], ...sqlPacketLoadExtras }));
      }
      if (url.pathname === CENSUS_REPLACEMENT_PATH) return Promise.resolve(jsonResponse(CENSUS_REPLACED_ANSWER));
      if (url.pathname === '/api/arcgis/commit') return Promise.resolve(jsonResponse({ rowCount: ARCGIS_COMMITTED_ROWS, batchID: ARCGIS_SERVER_BATCH }));
      if (url.pathname === '/api/verifyupload') return Promise.resolve(jsonResponse({ count: stagedRowsByFile[url.searchParams.get('fileName') ?? ''] }));
      if (url.pathname === '/api/verifyprocessing') return Promise.resolve(jsonResponse({ processedCount: 0, failedCount: 0, remainingCount: 0 }));
      if (url.pathname === '/api/verifysession') return Promise.resolve(jsonResponse(verifiedByFile[url.searchParams.get('fileID') ?? '']));
      return Promise.resolve(jsonResponse({ message: 'ok' }));
    };
  }

  function renderMeasurementUpload(acceptedFiles: FileWithStream[], overrides: Partial<UploadFireProps> = {}) {
    return render(<UploadFireSQL {...wizardProps(acceptedFiles, overrides)} />);
  }

  function logCalls(label: string) {
    console.log(
      `[#525 item 4] ${label}: setUploadOutcome=${JSON.stringify(setUploadOutcome.mock.calls)} reviewStates=${JSON.stringify(setReviewState.mock.calls)} uploadError=${String(setUploadError.mock.calls[0]?.[0]?.message ?? '')}`
    );
  }

  function callOrderOf(mock: ReturnType<typeof vi.fn>, predicate: (args: unknown[]) => boolean): number {
    const index = mock.mock.calls.findIndex(predicate);
    expect(index, 'expected the call to have happened').toBeGreaterThanOrEqual(0);
    return mock.mock.invocationCallOrder[index];
  }

  beforeEach(() => {
    resetWizardMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('records the verified totals once, before moving to UPLOAD_AZURE', async () => {
    fetchMock.mockImplementation(routeMeasurementUpload({ 'measurements.csv': 3 }, { 'measurements.csv': { processedCount: 2, failedCount: 1 } }));
    renderMeasurementUpload([buildMeasurementFile('measurements.csv', 3)]);

    await waitFor(() => expect(setReviewState).toHaveBeenCalledWith(ReviewStates.UPLOAD_AZURE), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });
    logCalls('single file');
    expect(recordedOutcomes()).toEqual([{ kind: 'ingestion', sourceRows: 3, insertedRows: 2, failedRows: 1 }]);
    expect(callOrderOf(setUploadOutcome, ([outcome]) => outcome !== undefined)).toBeLessThan(
      callOrderOf(setReviewState, ([state]) => state === ReviewStates.UPLOAD_AZURE)
    );
  });

  it('asks for validation, setting the request before starting it, once a measurements upload is verified (#611)', async () => {
    fetchMock.mockImplementation(routeMeasurementUpload({ 'measurements.csv': 3 }, { 'measurements.csv': { processedCount: 2, failedCount: 1 } }));
    renderMeasurementUpload([buildMeasurementFile('measurements.csv', 3)]);

    await waitFor(() => expect(setReviewState).toHaveBeenCalledWith(ReviewStates.UPLOAD_AZURE), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });

    console.log(
      `[#611] setValidationRequested=${JSON.stringify(setValidationRequested.mock.calls)} startValidation=${JSON.stringify(startValidation.mock.calls)}`
    );
    expect(startValidation).toHaveBeenCalledTimes(1);
    expect(startValidation).toHaveBeenCalledWith({ schema: 'forestgeo_testing', plotID: 7, censusID: 3 });
    expect(setValidationRequested).toHaveBeenCalledTimes(1);
    expect(setValidationRequested).toHaveBeenCalledWith(true);
    expect(setValidationRequested.mock.invocationCallOrder[0]).toBeLessThan(startValidation.mock.invocationCallOrder[0]);
    expect(startValidation.mock.invocationCallOrder[0]).toBeLessThan(callOrderOf(setReviewState, ([state]) => state === ReviewStates.UPLOAD_AZURE));
  });

  it('sums the verified totals across files', async () => {
    fetchMock.mockImplementation(
      routeMeasurementUpload(
        { 'first.csv': 3, 'second.csv': 2 },
        { 'first.csv': { processedCount: 2, failedCount: 1 }, 'second.csv': { processedCount: 2, failedCount: 0 } }
      )
    );
    renderMeasurementUpload([buildMeasurementFile('first.csv', 3), buildMeasurementFile('second.csv', 2)]);

    await waitFor(() => expect(setReviewState).toHaveBeenCalledWith(ReviewStates.UPLOAD_AZURE), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });
    logCalls('two files');
    expect(recordedOutcomes()).toEqual([{ kind: 'ingestion', sourceRows: 5, insertedRows: 4, failedRows: 1 }]);
  });

  it('ignores a large per-chunk droppedCount and reports only the verified totals', async () => {
    const replayInflatedDroppedCount = 999;
    fetchMock.mockImplementation(
      routeMeasurementUpload(
        { 'measurements.csv': 3 },
        { 'measurements.csv': { processedCount: 2, failedCount: 1 } },
        {
          dataIntegrityWarning: true,
          expectedCount: 3,
          insertedCount: 0,
          droppedCount: replayInflatedDroppedCount
        }
      )
    );
    renderMeasurementUpload([buildMeasurementFile('measurements.csv', 3)]);

    await waitFor(() => expect(setReviewState).toHaveBeenCalledWith(ReviewStates.UPLOAD_AZURE), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });
    logCalls('large droppedCount');
    expect(recordedOutcomes()).toEqual([{ kind: 'ingestion', sourceRows: 3, insertedRows: 2, failedRows: 1 }]);
  });

  it('never records an outcome when reconciliation fails, and goes to ERRORS', async () => {
    fetchMock.mockImplementation(routeMeasurementUpload({ 'measurements.csv': 3 }, { 'measurements.csv': { processedCount: 1, failedCount: 1 } }));
    renderMeasurementUpload([buildMeasurementFile('measurements.csv', 3)]);

    await waitFor(() => expect(setReviewState).toHaveBeenCalledWith(ReviewStates.ERRORS), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });
    logCalls('mismatch');
    expect(recordedOutcomes()).toEqual([]);
    expect(setUploadError.mock.calls[0]?.[0]?.message).toContain('Upload reconciliation failed');
  });

  it('clears any previous outcome before the first /api/sqlpacketload request of a fresh attempt', async () => {
    fetchMock.mockImplementation(routeMeasurementUpload({ 'measurements.csv': 3 }, { 'measurements.csv': { processedCount: 2, failedCount: 1 } }));
    renderMeasurementUpload([buildMeasurementFile('measurements.csv', 3)]);

    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url).includes(SQL_PACKET_LOAD_PATH))).toBe(true), {
      timeout: UPLOAD_COMPLETION_TIMEOUT_MS
    });
    logCalls('fresh attempt');
    expect(callOrderOf(setUploadOutcome, ([outcome]) => outcome === undefined)).toBeLessThan(
      callOrderOf(fetchMock, ([url]) => String(url).includes(SQL_PACKET_LOAD_PATH))
    );
  });

  it('does not count an ArcGIS commit drop twice: failed equals the verified failedCount', async () => {
    fetchMock.mockImplementation(
      routeMeasurementUpload({ [ARCGIS_FILE_NAME]: ARCGIS_COMMITTED_ROWS }, { [ARCGIS_FILE_NAME]: { processedCount: 3, failedCount: 1 } })
    );
    const arcgisFile = new FileWithStream(new File(['xlsx'], ARCGIS_FILE_NAME), false);
    renderMeasurementUpload([arcgisFile], {
      sourceFormat: SourceFormat.arcgis_xlsx,
      arcgisImportSession: { importSessionId: 'arcgis-session-525', fileName: ARCGIS_FILE_NAME, rowCount: ARCGIS_STAGED_ROWS },
      selectedDelimiters: {}
    });

    await waitFor(() => expect(setReviewState).toHaveBeenCalledWith(ReviewStates.UPLOAD_AZURE), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });
    logCalls('ArcGIS');
    expect(recordedOutcomes()).toEqual([{ kind: 'ingestion', sourceRows: ARCGIS_STAGED_ROWS, insertedRows: 3, failedRows: 1 }]);
  });

  it('sends no batch, then verifies and ingests the batch the ArcGIS commit returns (UA1, #561)', async () => {
    fetchMock.mockImplementation(
      routeMeasurementUpload({ [ARCGIS_FILE_NAME]: ARCGIS_COMMITTED_ROWS }, { [ARCGIS_FILE_NAME]: { processedCount: 3, failedCount: 1 } })
    );
    const arcgisFile = new FileWithStream(new File(['xlsx'], ARCGIS_FILE_NAME), false);
    renderMeasurementUpload([arcgisFile], {
      sourceFormat: SourceFormat.arcgis_xlsx,
      arcgisImportSession: { importSessionId: 'arcgis-session-561', fileName: ARCGIS_FILE_NAME, rowCount: ARCGIS_STAGED_ROWS },
      selectedDelimiters: {}
    });

    await waitFor(() => expect(setReviewState).toHaveBeenCalledWith(ReviewStates.UPLOAD_AZURE), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });
    const requestedURLs = fetchMock.mock.calls.map(([input]) => new URL(String(input), 'http://localhost'));
    const commitBody = JSON.parse(String(fetchMock.mock.calls.find(([input]) => String(input).includes('/api/arcgis/commit'))?.[1]?.body));
    const verify = requestedURLs.find(url => url.pathname === '/api/verifyupload');
    const ingest = requestedURLs.find(url => url.pathname.startsWith('/api/setupbulkprocedure/'));
    console.log(`[UA1] commit body=${JSON.stringify(commitBody)} verify=${verify?.search} ingest=${ingest?.pathname}`);
    expect(commitBody, 'a stale-batch guard (P21) refuses any batch the UI sends, so the UI sends none').not.toHaveProperty('batchID');
    expect(verify?.searchParams.get('batchID')).toBe(ARCGIS_SERVER_BATCH);
    expect(ingest?.pathname).toBe(`/api/setupbulkprocedure/${encodeURIComponent(ARCGIS_FILE_NAME)}/${ARCGIS_SERVER_BATCH}`);
  });

  it('fails the upload when the commit answer carries no batch (catches: a silent fallback to a batch the server never staged)', async () => {
    const route = routeMeasurementUpload({ [ARCGIS_FILE_NAME]: ARCGIS_COMMITTED_ROWS }, { [ARCGIS_FILE_NAME]: { processedCount: 3, failedCount: 1 } });
    fetchMock.mockImplementation((input: RequestInfo | URL, init?: RequestInit) =>
      new URL(String(input), 'http://localhost').pathname === '/api/arcgis/commit'
        ? Promise.resolve(jsonResponse({ rowCount: ARCGIS_COMMITTED_ROWS }))
        : route(input, init)
    );
    const arcgisFile = new FileWithStream(new File(['xlsx'], ARCGIS_FILE_NAME), false);
    renderMeasurementUpload([arcgisFile], {
      sourceFormat: SourceFormat.arcgis_xlsx,
      arcgisImportSession: { importSessionId: 'arcgis-session-561', fileName: ARCGIS_FILE_NAME, rowCount: ARCGIS_STAGED_ROWS },
      selectedDelimiters: {}
    });

    await waitFor(() => expect(setUploadError).toHaveBeenCalled(), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });
    const reportedError = String(setUploadError.mock.calls[0]?.[0]?.message ?? setUploadError.mock.calls[0]?.[0]);
    console.log(`[UA1] missing batch error: ${reportedError}`);
    expect(reportedError).toContain(ARCGIS_FILE_NAME);
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes('/api/setupbulkprocedure/'))).toBe(false);
  });
});

describe('UploadFireSQL — rows rejected before staging are recorded only after every file is ingested (#610)', () => {
  const fetchMock = wizardFetch;
  const { setReviewState, setUploadError } = wizardCallbacks;

  const REJECTED_ROWS_PATH_PREFIX = '/api/batchedupload/';
  const INGEST_FILE_PATH_PREFIX = '/api/setupbulkprocedure/';
  const MOVE_BATCH_TO_FAILED_PATH_PREFIX = '/api/setupbulkfailure/';
  const COLLAPSER_PATH_PREFIX = '/api/setupbulkcollapser/';
  const VERIFY_UPLOAD_PATH = '/api/verifyupload';
  const VERIFY_PROCESSING_PATH = '/api/verifyprocessing';
  const VERIFY_SESSION_PATH = '/api/verifysession';
  const DISCOVER_STAGED_BATCHES_PATH_PREFIX = '/api/setupbulkprocessor/';
  const CENSUS_KEPT_MESSAGE = 'Upload session did not store what was declared (first.csv: declared 5 row(s), 1 staged). The existing census data was kept.';
  // HTTPResponses has no gateway timeout: it is the answer of the proxy in front of the app, not of a route.
  const HTTP_GATEWAY_TIMEOUT = 504;
  // Long enough that a request sent while ingestion is still in flight is recorded before its response.
  const INGEST_RESPONSE_DELAY_MS = 25;
  // Long enough for a request the wizard is about to send to have been sent.
  const WIZARD_SETTLE_MS = 50;
  const CSV_HEADER = 'tag,spcode,quadrat,lx,ly,date';
  const UPLOAD_CHUNK_SIZE_BYTES = 256 * 1024;
  // Enough rows that the wizard's 256 KB parser chunks split the file, with the first and the last row rejected.
  const MULTI_CHUNK_ROW_COUNT = 10_001;
  const SERVER_REJECTION_REASON = 'Missing required fields: lx, ly';
  // What the wizard's own row check (validateMeasurementRow) gives a row with blank coordinates.
  const BROWSER_REJECTION_REASON = 'Missing required fields: lx, ly';
  // What App Insights' fetch instrumentation throws; the wizard treats it as "not a data error".
  const MONITORING_ERROR_MESSAGE = 'AI (Internal): Maximum ajax per page view limit reached';
  // The lost-response check polls for about two minutes; the test's clock is advanced in these steps.
  const WIZARD_CLOCK_STEP_MS = 1_000;
  const WIZARD_CLOCK_LIMIT_MS = 300_000;
  // The wizard skips its move to failed rows when the error text contains this phrase, and a 5xx answer of
  // /api/setupbulkprocedure repeats the file name, so a file of this name takes that branch.
  const FILE_NAME_THE_WIZARD_TAKES_FOR_HANDLED = 'handled internally.csv';
  // The wizard treats an error whose text contains this as monitoring noise, so a census-change error that repeated
  // the file name would be swallowed; a file of an ordinary name ends the same way.
  const FILE_NAME_WITH_A_TELEMETRY_CLASSIFIER_SUBSTRING = 'maxAjaxCallsPerView.csv';
  const OTHER_CENSUS_ID = 4;
  const DEFAULT_SESSION_ID = 'test-session-id';
  const FIRST_ATTEMPT_SESSION_ID = 'session-of-the-first-attempt';
  const SECOND_ATTEMPT_SESSION_ID = 'session-of-the-second-attempt';
  const REFERENCE_FILE_NAME = 'attributes-blank-code.csv';
  const REFERENCE_FILE_CONTENT = ['code,description,status', ',row with no code,alive', 'WALK9,valid row,alive'].join('\n');
  const REFERENCE_REJECTION_REASON = 'Missing required fields: code';

  /** The mocked server rejects every row whose coordinates are blank, as the real one does. */
  const acceptedRow = (tag: string) => `${tag},ABAL,Q0001,1.5,2.5,2020-01-01`;
  const rowTheServerRejects = (tag: string) => `${tag},ABAL,Q0001,,,2020-01-01`;

  type IngestionResponse = 'answered' | 'held' | 'monitoring-error' | 'gateway-timeout' | 'setup-unavailable';
  type RejectedRowAcknowledgement = 'confirmed' | 'http-error' | 'one-row-short';
  type CensusReplacementAnswer = 'completed' | 'not-completed' | 'unavailable' | 'refused' | 'connection-lost-in-body' | 'cut-off-json';

  interface StandInServerOptions {
    failStagingOf?: string;
    rejectedRowAcknowledgement?: RejectedRowAcknowledgement;
    /** Each /api/batchedupload response waits until the test calls releaseNextRejectedRowAcknowledgement(). */
    holdRejectedRowAcknowledgements?: boolean;
    /** How /api/setupbulkprocedure ends for a file, as the browser sees it. Default: 'answered'. 'held' waits for releaseHeldIngestionResponse(). */
    ingestionResponseByFile?: Record<string, IngestionResponse>;
    refuseMoveToFailedRows?: boolean;
    /** The answers of /api/uploadsession/censusreplacement in order; once used up it answers 'completed'. */
    censusReplacementAnswers?: CensusReplacementAnswer[];
  }

  interface WizardRequestEvent {
    phase: 'request' | 'response' | 'no-response';
    path: string;
    fileName: string | null;
    batch: string | null;
  }

  let requestLog: WizardRequestEvent[] = [];
  /** Rows staged per "<file>/<batch>", from the /api/sqlpacketload bodies. */
  let stagedRowsByBatch = new Map<string, number>();
  let ingestedBatches = new Set<string>();
  /** Batches whose processing request the browser lost while the server handler carried on. */
  let batchesStillIngesting = new Set<string>();
  let heldRejectedRowAcknowledgements: (() => void)[] = [];
  let heldIngestionResponses = new Map<string, () => void>();
  /** The census each file's rows were staged in, from the /api/sqlpacketload bodies. */
  let stagedCensusByFile = new Map<string, number>();

  const batchKey = (fileName: string, batchID: string) => `${fileName}/${batchID}`;

  function buildMeasurementFile(fileName: string, rows: string[]): FileWithStream {
    return new FileWithStream(new File([[CSV_HEADER, ...rows].join('\n')], fileName, { type: 'text/csv' }), false);
  }

  /**
   * A blank first line makes the up-front header read (extractCsvHeaderRow: one preview row, blank rows skipped)
   * return no headers, so the wizard falls back to checking the rows itself and sends only the valid ones.
   */
  function buildMeasurementFileWithBlankFirstLine(fileName: string, rows: string[]): FileWithStream {
    return new FileWithStream(new File([['', CSV_HEADER, ...rows].join('\n')], fileName, { type: 'text/csv' }), false);
  }

  function isBlank(value: unknown): boolean {
    return value === null || value === undefined || value === '';
  }

  /**
   * Stands in for the server and records every request and response in the order it happens.
   *  - /api/sqlpacketload stages the rows that have coordinates under the request's file and batch, and returns
   *    the others as failingRows.
   *  - /api/setupbulkprocedure ingests exactly the file and batch in its URL; /api/verifysession reports a staged
   *    batch as processed only once it has been ingested, and as remaining until then.
   *  - A processing request the browser loses ('monitoring-error', 'gateway-timeout') leaves the server handler
   *    running: the batch stays "remaining" and is finished when the collapser request arrives, the latest
   *    moment at which the wizard's final check would still find it complete.
   */
  function standInServer(options: StandInServerOptions = {}) {
    const censusReplacementAnswers = [...(options.censusReplacementAnswers ?? [])];
    return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input), 'http://localhost');
      const respond = (
        event: { fileName: string | null; batch?: string | null },
        body: unknown,
        response: { status?: number; delayMs?: number; beforeResponse?: () => void; heldUntilReleased?: (release: () => void) => void } = {}
      ): Promise<Response> => {
        const logged = { path: url.pathname, fileName: event.fileName, batch: event.batch ?? null };
        requestLog.push({ phase: 'request', ...logged });
        return new Promise(resolve => {
          const deliver = () => {
            response.beforeResponse?.();
            requestLog.push({ phase: 'response', ...logged });
            resolve(jsonResponse(body, response.status));
          };
          if (response.heldUntilReleased) {
            response.heldUntilReleased(deliver);
          } else {
            setTimeout(deliver, response.delayMs ?? 0);
          }
        });
      };

      if (url.pathname === SQL_PACKET_LOAD_PATH) {
        const body = JSON.parse(String(init?.body));
        if (body.fileName === options.failStagingOf) {
          return respond({ fileName: body.fileName }, { error: `chunk of ${body.fileName} refused` }, { status: HTTPResponses.BAD_REQUEST });
        }
        if (!body.rawRows && body.batchID) {
          // A measurements file the wizard validated itself (its header row could not be read up front): it sends only
          // the valid rows, all staged under the file's batch, and the server rejects none.
          const batch = batchKey(body.fileName, body.batchID);
          stagedRowsByBatch.set(batch, (stagedRowsByBatch.get(batch) ?? 0) + Object.keys(body.fileRowSet).length);
          stagedCensusByFile.set(body.fileName, body.census.dateRanges[0].censusID);
          return respond({ fileName: body.fileName, batch }, { transactionCompleted: true, batchID: body.batchID, failingRows: [] });
        }
        if (!body.rawRows) {
          // A reference-form upload: the client validated the rows itself and sends only the valid ones.
          return respond({ fileName: body.fileName }, { transactionCompleted: true, failingRows: [] });
        }
        const rawRows = body.rawRows as Record<string, string>[];
        const failingRows = rawRows
          .filter(row => isBlank(row.lx) || isBlank(row.ly))
          .map(row => ({ tag: row.tag, spcode: row.spcode, quadrat: row.quadrat, lx: null, ly: null, date: row.date, failureReason: SERVER_REJECTION_REASON }));
        const batch = batchKey(body.fileName, body.batchID);
        stagedRowsByBatch.set(batch, (stagedRowsByBatch.get(batch) ?? 0) + rawRows.length - failingRows.length);
        stagedCensusByFile.set(body.fileName, body.census.dateRanges[0].censusID);
        return respond({ fileName: body.fileName, batch }, { transactionCompleted: true, batchID: body.batchID, failingRows });
      }

      if (url.pathname.startsWith(REJECTED_ROWS_PATH_PREFIX)) {
        const rows = JSON.parse(String(init?.body)) as unknown[];
        const event = { fileName: url.searchParams.get('fileID') };
        const heldUntilReleased = options.holdRejectedRowAcknowledgements ? (release: () => void) => heldRejectedRowAcknowledgements.push(release) : undefined;
        if (options.rejectedRowAcknowledgement === 'http-error') {
          return respond(event, { message: 'Database error' }, { status: HTTPResponses.INTERNAL_SERVER_ERROR, heldUntilReleased });
        }
        const confirmedRows = options.rejectedRowAcknowledgement === 'one-row-short' ? rows.length - 1 : rows.length;
        return respond(event, { message: 'Inserted ingestion error rows', rowCount: confirmedRows }, { heldUntilReleased });
      }

      if (url.pathname.startsWith(INGEST_FILE_PATH_PREFIX)) {
        const [fileName, batchID] = url.pathname.slice(INGEST_FILE_PATH_PREFIX.length).split('/').map(decodeURIComponent);
        const batch = batchKey(fileName, batchID);
        const event = { fileName, batch };
        const ingestionResponse = options.ingestionResponseByFile?.[fileName] ?? 'answered';
        if (ingestionResponse === 'monitoring-error') {
          requestLog.push({ phase: 'request', path: url.pathname, ...event }, { phase: 'no-response', path: url.pathname, ...event });
          batchesStillIngesting.add(batch);
          return Promise.reject(new Error(MONITORING_ERROR_MESSAGE));
        }
        if (ingestionResponse === 'gateway-timeout') {
          batchesStillIngesting.add(batch);
          return respond(event, 'upstream request timeout', { status: HTTP_GATEWAY_TIMEOUT, delayMs: INGEST_RESPONSE_DELAY_MS });
        }
        if (ingestionResponse === 'setup-unavailable') {
          // The real route's 503 body: { error, fileID, batchID } (setupbulkprocedure/[fileID]/[batchID]/route.ts).
          batchesStillIngesting.add(batch);
          return respond(
            event,
            { error: 'Batch setup failed', fileID: fileName, batchID },
            { status: HTTPResponses.SERVICE_UNAVAILABLE, delayMs: INGEST_RESPONSE_DELAY_MS }
          );
        }
        const message = (stagedRowsByBatch.get(batch) ?? 0) > 0 ? 'processed' : 'No data found';
        return respond(
          event,
          { attemptsNeeded: 1, batchFailedButHandled: false, message },
          {
            delayMs: INGEST_RESPONSE_DELAY_MS,
            beforeResponse: () => ingestedBatches.add(batch),
            heldUntilReleased: ingestionResponse === 'held' ? release => heldIngestionResponses.set(fileName, release) : undefined
          }
        );
      }

      if (url.pathname === CENSUS_REPLACEMENT_PATH) {
        const answer = censusReplacementAnswers.shift() ?? 'completed';
        if (answer === 'cut-off-json') return Promise.resolve(new Response('{"completed":'));
        if (answer === 'connection-lost-in-body') {
          return Promise.resolve(new Response(new ReadableStream({ start: body => body.error(new TypeError('connection dropped')) })));
        }
        if (answer === 'unavailable') return respond({ fileName: null }, { error: 'Service unavailable' }, { status: HTTPResponses.SERVICE_UNAVAILABLE });
        if (answer === 'refused') return respond({ fileName: null }, { error: CENSUS_KEPT_MESSAGE }, { status: HTTPResponses.CONFLICT });
        return respond({ fileName: null }, { completed: answer === 'completed', deletedRows: 0 });
      }

      if (url.pathname.startsWith(MOVE_BATCH_TO_FAILED_PATH_PREFIX)) {
        const [fileName, batchID] = url.pathname.slice(MOVE_BATCH_TO_FAILED_PATH_PREFIX.length).split('/').map(decodeURIComponent);
        const event = { fileName, batch: batchKey(fileName, batchID) };
        return options.refuseMoveToFailedRows
          ? respond(event, { error: 'batch is locked by a running ingestion' }, { status: HTTPResponses.INTERNAL_SERVER_ERROR })
          : respond(event, { message: 'moved' });
      }

      if (url.pathname.startsWith(COLLAPSER_PATH_PREFIX)) {
        for (const batch of batchesStillIngesting) ingestedBatches.add(batch);
        batchesStillIngesting.clear();
        return respond({ fileName: null }, { message: 'collapsed' });
      }

      if (url.pathname.startsWith(DISCOVER_STAGED_BATCHES_PATH_PREFIX)) {
        const requestedCensus = Number(url.pathname.split('/').pop());
        const stagedAndNotIngested = [...stagedRowsByBatch.keys()]
          .filter(batch => !ingestedBatches.has(batch))
          .map(batch => ({ fileID: batch.slice(0, batch.lastIndexOf('/')), batchID: batch.slice(batch.lastIndexOf('/') + 1) }))
          .filter(({ fileID }) => stagedCensusByFile.get(fileID) === requestedCensus);
        return respond({ fileName: null }, stagedAndNotIngested);
      }

      if (url.pathname === VERIFY_UPLOAD_PATH) {
        const fileName = url.searchParams.get('fileName') ?? '';
        const batch = batchKey(fileName, url.searchParams.get('batchID') ?? '');
        return respond({ fileName, batch }, { count: stagedRowsByBatch.get(batch) ?? 0 });
      }

      if (url.pathname === VERIFY_PROCESSING_PATH) return respond({ fileName: null }, { processedCount: 0, failedCount: 0, remainingCount: 0 });

      if (url.pathname === VERIFY_SESSION_PATH) {
        const fileName = url.searchParams.get('fileID') ?? '';
        const batch = batchKey(fileName, url.searchParams.get('batchID') ?? '');
        const stagedRows = stagedRowsByBatch.get(batch) ?? 0;
        const processedCount = ingestedBatches.has(batch) ? stagedRows : 0;
        // Rejected rows sit under /api/batchedupload's own batch, so the upload's batch never counts them.
        return respond({ fileName, batch }, { processedCount, failedCount: 0, remainingCount: stagedRows - processedCount, totalAccounted: processedCount });
      }

      return respond({ fileName: null }, { message: 'ok' });
    };
  }

  function renderMeasurementUpload(acceptedFiles: FileWithStream[]) {
    return render(<UploadFireSQL {...wizardProps(acceptedFiles)} />);
  }

  function describeRequestLog(): string {
    return requestLog.map((event, index) => `${index}:${event.phase} ${event.path}${event.fileName ? ` [${event.batch ?? event.fileName}]` : ''}`).join('\n');
  }

  function positionsOf(phase: WizardRequestEvent['phase'], pathPrefix: string, batch?: string): number[] {
    return requestLog.flatMap((event, index) =>
      event.phase === phase && event.path.startsWith(pathPrefix) && (batch === undefined || event.batch === batch) ? [index] : []
    );
  }

  function rejectedRowCalls(): { url: URL; rows: { tag: unknown; failureReasons: unknown }[] }[] {
    return fetchMock.mock.calls
      .map(([input, init]) => ({ url: new URL(String(input), 'http://localhost'), init: init as RequestInit }))
      .filter(({ url }) => url.pathname.startsWith(REJECTED_ROWS_PATH_PREFIX))
      .map(({ url, init }) => ({ url, rows: JSON.parse(String(init.body)) as { tag: unknown; failureReasons: unknown }[] }));
  }

  /** What was recorded: per request, the file and each row's tag with the reason it was rejected for. */
  function rejectedRowRequests(): { fileName: string | null; rows: { tag: unknown; failureReasons: unknown }[] }[] {
    return rejectedRowCalls().map(({ url, rows }) => ({
      fileName: url.searchParams.get('fileID'),
      rows: rows.map(row => ({ tag: row.tag, failureReasons: row.failureReasons }))
    }));
  }

  /** Where it was recorded: the route reads schema, plot and census from the query string before any cookie. */
  function rejectedRowRequestScopes(): { path: string; schema: string | null; plotID: string | null; censusID: string | null }[] {
    return rejectedRowCalls().map(({ url }) => ({
      path: url.pathname,
      schema: url.searchParams.get('schema'),
      plotID: url.searchParams.get('plotID'),
      censusID: url.searchParams.get('censusID')
    }));
  }

  const WIZARD_SCOPE_ON_THE_REQUEST = {
    path: `${REJECTED_ROWS_PATH_PREFIX}${WIZARD_SCHEMA}/${WIZARD_PLOT_ID}/${WIZARD_CENSUS_ID}`,
    schema: WIZARD_SCHEMA,
    plotID: String(WIZARD_PLOT_ID),
    censusID: String(WIZARD_CENSUS_ID)
  };

  const rejectedRow = (tag: string) => ({ tag, failureReasons: SERVER_REJECTION_REASON });

  function reviewStatesReached(): ReviewStates[] {
    return setReviewState.mock.calls.map(([state]) => state as ReviewStates);
  }

  function uploadErrorMessage(): string {
    return String(setUploadError.mock.calls[0]?.[0]?.message ?? '');
  }

  function uploadHasEnded(): boolean {
    return reviewStatesReached().some(state => state === ReviewStates.UPLOAD_AZURE || state === ReviewStates.ERRORS);
  }

  function logRun(label: string): void {
    console.log(
      `[#610 ${label}] request log:\n${describeRequestLog()}\nreviewStates=${JSON.stringify(reviewStatesReached())} ` +
        `outcomes=${JSON.stringify(recordedOutcomes())} uploadError=${uploadErrorMessage()}`
    );
  }

  async function waitForUploadToEnd(label: string): Promise<void> {
    await waitFor(() => expect(uploadHasEnded(), `the upload neither completed nor failed\n${describeRequestLog()}`).toBe(true), {
      timeout: UPLOAD_COMPLETION_TIMEOUT_MS
    });
    logRun(label);
  }

  function expectUploadReportedComplete(): void {
    expect(reviewStatesReached(), `the upload must end complete; it reported: ${uploadErrorMessage()}\n${describeRequestLog()}`).toEqual([
      ReviewStates.UPLOAD_AZURE
    ]);
    expect(setUploadError).not.toHaveBeenCalled();
  }

  function expectUploadReportedFailed(): void {
    expect(reviewStatesReached(), `the upload must end failed, never complete\n${describeRequestLog()}`).toEqual([ReviewStates.ERRORS]);
    expect(recordedOutcomes(), 'a failed upload reports no outcome').toEqual([]);
  }

  /**
   * Every batch that holds staged rows was ingested exactly once, and no rejected row was sent before the last
   * of them had answered. A file with nothing staged has nothing to ingest, so no request is required for it.
   */
  function expectRejectedRowsRecordedOnlyAfterIngestion(): void {
    const rejectedRowPosts = positionsOf('request', REJECTED_ROWS_PATH_PREFIX);
    expect(rejectedRowPosts.length, `at least one ${REJECTED_ROWS_PATH_PREFIX} request\n${describeRequestLog()}`).toBeGreaterThan(0);
    const firstRejectedRowPost = Math.min(...rejectedRowPosts);
    const batchesWithStagedRows = [...stagedRowsByBatch].filter(([, stagedRows]) => stagedRows > 0).map(([batch]) => batch);
    expect(batchesWithStagedRows.length, 'the scenario must stage at least one row').toBeGreaterThan(0);

    for (const batch of batchesWithStagedRows) {
      const ingestionResponses = positionsOf('response', INGEST_FILE_PATH_PREFIX, batch);
      expect(ingestionResponses, `${batch} holds staged rows and must be ingested exactly once\n${describeRequestLog()}`).toHaveLength(1);
      expect(
        firstRejectedRowPost,
        `the first ${REJECTED_ROWS_PATH_PREFIX} request (event ${firstRejectedRowPost}) must come after the ${INGEST_FILE_PATH_PREFIX} response ` +
          `for ${batch} (event ${ingestionResponses[0]}); recorded earlier, the row is deleted by ingestion.\n${describeRequestLog()}`
      ).toBeGreaterThan(ingestionResponses[0]);
    }
  }

  function releaseNextRejectedRowAcknowledgement(): void {
    const release = heldRejectedRowAcknowledgements.shift();
    expect(release, 'a rejected-row request must be waiting for its acknowledgement').toBeDefined();
    release!();
  }

  function releaseHeldIngestionResponse(fileName: string): void {
    const release = heldIngestionResponses.get(fileName);
    expect(release, `the processing request for ${fileName} must be waiting for its response\n${describeRequestLog()}`).toBeDefined();
    heldIngestionResponses.delete(fileName);
    release!();
  }

  /**
   * Every rejected-row request addressed to a census other than the one its file was staged in. The route takes the
   * census from the query string before the path, so both are compared with the staging census.
   */
  function rejectedRowRequestsOutsideTheirOwnCensus(): {
    fileName: string | null;
    recordedInCensusPath: string | undefined;
    recordedInCensusQuery: string | null;
    stagedInCensus: number | undefined;
  }[] {
    return rejectedRowCalls()
      .map(({ url }) => ({
        fileName: url.searchParams.get('fileID'),
        recordedInCensusPath: url.pathname.split('/').pop(),
        recordedInCensusQuery: url.searchParams.get('censusID'),
        stagedInCensus: stagedCensusByFile.get(url.searchParams.get('fileID') ?? '')
      }))
      .filter(request => request.recordedInCensusPath !== String(request.stagedInCensus) || request.recordedInCensusQuery !== String(request.stagedInCensus));
  }

  /** Runs the wizard's two minutes of lost-response polling on the fake clock the test installed. */
  async function runWizardClockUntilUploadEnds(): Promise<void> {
    for (let elapsedMs = 0; !uploadHasEnded() && elapsedMs < WIZARD_CLOCK_LIMIT_MS; elapsedMs += WIZARD_CLOCK_STEP_MS) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(WIZARD_CLOCK_STEP_MS);
        await new Promise(resolve => setImmediate(resolve));
      });
    }
    expect(uploadHasEnded(), `the upload neither completed nor failed within ${WIZARD_CLOCK_LIMIT_MS} ms of wizard time`).toBe(true);
  }

  function resetWizardHarness(): void {
    selectedCensus.censusID = WIZARD_CENSUS_ID;
    uploadSession.onSessionExpired = null;
    uploadSession.currentSessionId = DEFAULT_SESSION_ID;
    uploadSession.sessionIdsForNextAttempts = [];
    uploadSession.heartbeatAnswer = 'live';
    uploadSession.heartbeatCalls = 0;
    uploadSession.stateToHold = null;
    uploadSession.releaseHeldStateUpdate = null;
  }

  async function waitForRejectedRowRequests(count: number): Promise<void> {
    await waitFor(() => expect(positionsOf('request', REJECTED_ROWS_PATH_PREFIX), describeRequestLog()).toHaveLength(count), {
      timeout: UPLOAD_COMPLETION_TIMEOUT_MS
    });
  }

  async function letTheWizardSendWhatItWouldSendNext(): Promise<void> {
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, WIZARD_SETTLE_MS));
    });
  }

  const twoFilesWithOneRejectedRowEach = () => [
    buildMeasurementFile('first.csv', [acceptedRow('A0001'), rowTheServerRejects('A0002')]),
    buildMeasurementFile('second.csv', [rowTheServerRejects('B0001'), acceptedRow('B0002')])
  ];

  beforeEach(() => {
    resetWizardMocks();
    requestLog = [];
    stagedRowsByBatch = new Map();
    ingestedBatches = new Set();
    batchesStillIngesting = new Set();
    heldRejectedRowAcknowledgements = [];
    heldIngestionResponses = new Map();
    stagedCensusByFile = new Map();
    resetWizardHarness();
  });

  afterEach(() => {
    resetWizardHarness();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each<{
    name: string;
    form?: FormType.quadrats | FormType.attributes | FormType.species | FormType.measurements;
    files?: number;
    detached?: boolean;
    fail?: string;
    ingestion?: IngestionResponse;
    refill?: boolean;
    arcgis?: boolean;
    blankCode?: boolean;
  }>([
    { name: 'quadrats', form: FormType.quadrats, files: 2 },
    { name: 'attributes before later refusal', form: FormType.attributes, files: 2, detached: true, fail: 'second.csv' },
    { name: 'species', form: FormType.species },
    { name: 'refused species', form: FormType.species, fail: 'first.csv' },
    { name: 'attributes with no usable code', form: FormType.attributes, blankCode: true },
    { name: 'ingestion', files: 2 },
    { name: 'ingestion before failed collapser', detached: true, fail: 'collapse', ingestion: 'held' },
    { name: 'replacement before failed collapser', fail: 'collapse after replacement', ingestion: 'monitoring-error' },
    { name: 'replacement before processing fails', fail: 'after replacement' },
    { name: 'staging without ingestion', files: 2, fail: 'second.csv' },
    { name: 'monitoring error then verified ingestion', ingestion: 'monitoring-error' },
    { name: 'monitoring error with intervening tag reads', ingestion: 'monitoring-error', refill: true },
    { name: 'ArcGIS commit then recovered ingestion', arcgis: true, ingestion: 'gateway-timeout', refill: true }
  ])('2a choices: $name', async ({ name, form = FormType.measurements, files = 1, detached, fail, ingestion = 'answered', refill, arcgis, blankCode }) => {
    const measurements = form === FormType.measurements;
    const list = measurements ? 'trees' : form;
    const processingRefused = fail === 'after replacement';
    const replacementOnly = processingRefused || fail === 'collapse after replacement';
    const names = arcgis ? ['first.xlsx'] : ['first.csv', 'second.csv'].slice(0, files);
    const [firstFile] = names;
    const referenceCsv = {
      quadrats: (code: string) => `quadrat,startx,starty,dimx,dimy,area,quadratshape\n${code},0,0,20,20,400,square`,
      attributes: (code: string) => `code,description,status\n${code},description,alive`,
      species: (code: string) => `spcode,species,authority\n${code},alba,author`
    };
    const accepted = names.map((file, i) => {
      if (arcgis) return new FileWithStream(new File(['xlsx'], file), false);
      if (measurements) return buildMeasurementFile(file, [acceptedRow(`TAG${i}`)]);
      return new FileWithStream(new File([referenceCsv[form](blankCode ? ' ' : `NEW${i}`)], file, { type: 'text/csv' }), false);
    });
    const server = standInServer({ failStagingOf: fail, ingestionResponseByFile: { [firstFile]: ingestion } });
    const releaseIngestion = Promise.withResolvers<void>();
    const pausePath = arcgis ? VERIFY_SESSION_PATH : COLLAPSER_PATH_PREFIX;
    let ingestionPaused = false;
    let referenceWrites = 0;
    let expectedReads = measurements ? 7 : 10;
    const plotID = WIZARD_PLOT_ID;
    const read = vi.fn((url: URL) => {
      const censusID = Number(url.searchParams.get('censusID'));
      const other = url.searchParams.get('schema') !== WIZARD_SCHEMA || (censusID > 0 && censusID !== WIZARD_CENSUS_ID);
      const value = other ? 'OTHER' : referenceWrites ? `NEW${referenceWrites - 1}` : 'OLD';
      const tagList = url.pathname.includes('/trees/') || url.pathname.includes('/stems/');
      const tags = ingestedBatches.size ? ['TAG0', 'TAG1'].slice(0, ingestedBatches.size) : ['OLD'];
      const data = !other && tagList ? tags : [value];
      return Response.json(data.map(tag => ({ treeTag: tag, stemTag: tag, censusID, code: tag, speciesCode: tag, quadratName: tag, plotID, isActive: true })));
    });
    fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost');
      if (url.pathname.startsWith('/api/fetchall/')) return read(url);
      if (fail?.startsWith('collapse') && url.pathname.startsWith(COLLAPSER_PATH_PREFIX)) return jsonResponse({ error: 'Reread failed' }, 400);
      if (url.pathname === '/api/arcgis/commit') {
        stagedRowsByBatch.set(batchKey(firstFile, 'arcgis-batch'), 1);
        return jsonResponse({ batchID: 'arcgis-batch', fileName: firstFile, rowCount: 1, alreadyCommitted: false });
      }
      if (refill && url.pathname.startsWith(pausePath) && batchesStillIngesting.size) {
        ingestionPaused = true;
        await releaseIngestion.promise;
        if (arcgis) {
          for (const batch of batchesStillIngesting) ingestedBatches.add(batch);
          batchesStillIngesting.clear();
        }
      }
      const response = await server(input, init);
      if (!measurements && url.pathname === SQL_PACKET_LOAD_PATH && response.ok) referenceWrites++;
      return response;
    });
    const useChoices = (schemaName: string, censusID = WIZARD_CENSUS_ID) =>
      useSelectOptions(
        { schemaName },
        { plotID },
        { plotID, plotCensusNumber: 1, dateRanges: [{ censusID }], censusIDs: [censusID], description: '', isActive: true },
        'all'
      );
    const other = renderHook(() => useChoices(measurements ? WIZARD_SCHEMA : 'forestgeo_other', measurements ? OTHER_CENSUS_ID : WIZARD_CENSUS_ID));
    let target = renderHook(() => useChoices(WIZARD_SCHEMA));
    const affected: ChoiceList[] = measurements ? ['trees', 'stems'] : [list];
    const unaffected = list === 'attributes' ? 'species' : 'attributes';
    const options = () => affected.map(key => target.result.current[key].options);
    const focusChoices = () => act(async () => affected.forEach(key => target.result.current[key].focus()));
    let writer: ReturnType<typeof render> | undefined;
    try {
      await waitFor(() => expect(options()).toEqual(affected.map(() => ['OLD'])));
      expect(other.result.current[list].options).toEqual(['OTHER']);
      expect(read).toHaveBeenCalledTimes(expectedReads);
      if (detached) target.unmount();
      if (processingRefused) uploadSession.stateToHold = 'processing';
      const arcgisProps = arcgis
        ? { sourceFormat: SourceFormat.arcgis_xlsx, arcgisImportSession: { importSessionId: 'arcgis-import', fileName: firstFile, rowCount: 1 } }
        : {};
      writer = render(<UploadFireSQL {...wizardProps(accepted, { uploadForm: form, ...arcgisProps })} />);
      if (processingRefused) {
        await waitFor(() => expect(uploadSession.releaseHeldStateUpdate).toBeTypeOf('function'));
        act(() => uploadSession.releaseHeldStateUpdate?.(new Error('Processing state refused')));
      }
      if (fail === 'collapse') {
        await waitFor(() => expect(heldIngestionResponses.has(firstFile)).toBe(true));
        expect(read, 'staging alone must not reload tag choices').toHaveBeenCalledTimes(expectedReads);
        await act(async () => releaseHeldIngestionResponse(firstFile));
      }
      if (refill) {
        await waitFor(() => expect(ingestionPaused).toBe(true));
        expect(read, 'replacement or ArcGIS commit must not trigger a tag read').toHaveBeenCalledTimes(expectedReads);
        await focusChoices();
        expect(options()).toEqual([['OLD'], ['OLD']]);
        expectedReads += affected.length;
        expect(read, 'both tag caches must be refilled while ingestion is still pending').toHaveBeenCalledTimes(expectedReads);
        await act(async () => releaseIngestion.resolve());
      }
      await waitForUploadToEnd(`2a ${name}`);
      if (fail) expectUploadReportedFailed();
      else expectUploadReportedComplete();
      const changes = measurements ? ingestedBatches.size : referenceWrites;
      expect(changes).toBe(blankCode || replacementOnly || fail === 'first.csv' || (measurements && fail === 'second.csv') ? 0 : fail ? 1 : files);
      if (blankCode) {
        expect(positionsOf('request', SQL_PACKET_LOAD_PATH)).toEqual([]);
        expect(positionsOf('response', REJECTED_ROWS_PATH_PREFIX)).toHaveLength(1);
      }
      if (replacementOnly) expect(positionsOf('response', CENSUS_REPLACEMENT_PATH)).toHaveLength(1);
      if (processingRefused) expect(positionsOf('request', INGEST_FILE_PATH_PREFIX)).toEqual([]);
      if (!fail && (ingestion === 'monitoring-error' || arcgis)) {
        expect(recordedOutcomes()).toEqual([{ kind: 'ingestion', sourceRows: 1, insertedRows: 1, failedRows: 0 }]);
        expect(rejectedRowRequests()).toEqual([]);
        expect(positionsOf('response', VERIFY_SESSION_PATH)).toHaveLength(arcgis ? 2 : 1);
      }
      if (detached || measurements) expect(read).toHaveBeenCalledTimes(expectedReads);
      if (detached) target = renderHook(() => useChoices(WIZARD_SCHEMA));
      await focusChoices();
      expect(other.result.current[list].options).toEqual(['OTHER']);
      expect(target.result.current[unaffected].options).toEqual(['OLD']);
      const expected = changes && measurements ? ['TAG0', 'TAG1'].slice(0, changes) : [changes ? `NEW${changes - 1}` : 'OLD'];
      expect(options(), 'choices after confirmed upload writes').toEqual(affected.map(() => expected));
      expect(read).toHaveBeenCalledTimes(expectedReads + (changes || replacementOnly ? affected.length : 0));
    } finally {
      await act(async () => {
        releaseIngestion.resolve();
        heldIngestionResponses.get(firstFile)?.();
      });
      writer?.unmount();
      target.unmount();
      other.unmount();
      await mutate(() => true, undefined, { revalidate: true });
    }
  });

  it('one file: records the rejected row, with its reason, after the file has been ingested, and counts it once', async () => {
    fetchMock.mockImplementation(standInServer());
    renderMeasurementUpload([
      buildMeasurementFile('measurements.csv', [acceptedRow('T0001'), rowTheServerRejects('T0002'), acceptedRow('T0003'), acceptedRow('T0004')])
    ]);

    await waitForUploadToEnd('one file');

    expectRejectedRowsRecordedOnlyAfterIngestion();
    expectUploadReportedComplete();
    expect(rejectedRowRequests()).toEqual([{ fileName: 'measurements.csv', rows: [rejectedRow('T0002')] }]);
    expect(recordedOutcomes()).toEqual([{ kind: 'ingestion', sourceRows: 4, insertedRows: 3, failedRows: 1 }]);
  });

  it("several files: records every file's rejected rows only after the LAST file with staged rows has been ingested, each in the wizard's own scope", async () => {
    fetchMock.mockImplementation(standInServer());
    renderMeasurementUpload([
      buildMeasurementFile('first.csv', [acceptedRow('A0001'), rowTheServerRejects('A0002')]),
      buildMeasurementFile('second.csv', [rowTheServerRejects('B0001'), acceptedRow('B0002')]),
      buildMeasurementFile('third-all-rejected.csv', [rowTheServerRejects('C0001'), rowTheServerRejects('C0002')])
    ]);

    await waitForUploadToEnd('several files');

    expectRejectedRowsRecordedOnlyAfterIngestion();
    expectUploadReportedComplete();
    expect(rejectedRowRequests()).toEqual([
      { fileName: 'first.csv', rows: [rejectedRow('A0002')] },
      { fileName: 'second.csv', rows: [rejectedRow('B0001')] },
      { fileName: 'third-all-rejected.csv', rows: [rejectedRow('C0001'), rejectedRow('C0002')] }
    ]);
    expect(recordedOutcomes()).toEqual([{ kind: 'ingestion', sourceRows: 6, insertedRows: 2, failedRows: 4 }]);
    expect(
      rejectedRowRequestScopes(),
      'each request names its own schema, plot and census in the query string; without all three, the route takes the missing ones from cookies another tab may have changed'
    ).toEqual([WIZARD_SCOPE_ON_THE_REQUEST, WIZARD_SCOPE_ON_THE_REQUEST, WIZARD_SCOPE_ON_THE_REQUEST]);
  });

  it('one file sent in several chunks: records one request per chunk that had a rejected row, all after ingestion', async () => {
    const tagOf = (rowNumber: number) => `M${String(rowNumber).padStart(5, '0')}`;
    const rows = Array.from({ length: MULTI_CHUNK_ROW_COUNT }, (_, index) => {
      const rowNumber = index + 1;
      return rowNumber === 1 || rowNumber === MULTI_CHUNK_ROW_COUNT ? rowTheServerRejects(tagOf(rowNumber)) : acceptedRow(tagOf(rowNumber));
    });
    const file = buildMeasurementFile('large.csv', rows);
    expect(file.size).toBeGreaterThan(UPLOAD_CHUNK_SIZE_BYTES);
    fetchMock.mockImplementation(standInServer());
    renderMeasurementUpload([file]);

    await waitForUploadToEnd('several chunks');

    expect(positionsOf('request', SQL_PACKET_LOAD_PATH).length, 'the file must really have been sent in more than one chunk').toBeGreaterThan(1);
    expectRejectedRowsRecordedOnlyAfterIngestion();
    expectUploadReportedComplete();
    expect(rejectedRowRequests()).toEqual([
      { fileName: 'large.csv', rows: [rejectedRow(tagOf(1))] },
      { fileName: 'large.csv', rows: [rejectedRow(tagOf(MULTI_CHUNK_ROW_COUNT))] }
    ]);
    expect(recordedOutcomes()).toEqual([{ kind: 'ingestion', sourceRows: MULTI_CHUNK_ROW_COUNT, insertedRows: MULTI_CHUNK_ROW_COUNT - 2, failedRows: 2 }]);
  });

  it('a file the wizard checks itself (its first line is blank): records the rows the wizard rejected, with their reason, after the file has been ingested', async () => {
    fetchMock.mockImplementation(standInServer());
    renderMeasurementUpload([
      buildMeasurementFileWithBlankFirstLine('blank-first-line.csv', [acceptedRow('W0001'), rowTheServerRejects('W0002'), acceptedRow('W0003')])
    ]);

    await waitForUploadToEnd('rows rejected by the wizard itself');

    const stagingRequests = fetchMock.mock.calls
      .filter(([input]) => new URL(String(input), 'http://localhost').pathname === SQL_PACKET_LOAD_PATH)
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)) as { rawRows?: unknown; fileRowSet?: Record<string, unknown> });
    expect(
      stagingRequests.map(body => ({ sentRawRows: body.rawRows !== undefined, validRowsSent: Object.keys(body.fileRowSet ?? {}).length })),
      'the wizard must check this file itself and send only its two valid rows; otherwise this test does not reach the browser-rejected path'
    ).toEqual([{ sentRawRows: false, validRowsSent: 2 }]);
    expectRejectedRowsRecordedOnlyAfterIngestion();
    expectUploadReportedComplete();
    expect(rejectedRowRequests()).toEqual([{ fileName: 'blank-first-line.csv', rows: [{ tag: 'W0002', failureReasons: BROWSER_REJECTION_REASON }] }]);
    expect(rejectedRowRequestScopes()).toEqual([WIZARD_SCOPE_ON_THE_REQUEST]);
    expect(recordedOutcomes()).toEqual([{ kind: 'ingestion', sourceRows: 3, insertedRows: 2, failedRows: 1 }]);
  });

  it('an upload that fails while a later file is being staged records no rejected rows', async () => {
    fetchMock.mockImplementation(standInServer({ failStagingOf: 'second.csv' }));
    renderMeasurementUpload([
      buildMeasurementFile('first.csv', [acceptedRow('A0001'), rowTheServerRejects('A0002')]),
      buildMeasurementFile('second.csv', [acceptedRow('B0001')])
    ]);

    await waitForUploadToEnd('staging failure');

    expectUploadReportedFailed();
    expect(positionsOf('request', INGEST_FILE_PATH_PREFIX), 'no file is ingested after a staging failure').toEqual([]);
    expect(rejectedRowRequests(), 'a failed upload must not leave rejected rows behind as if they had been accounted for').toEqual([]);
  });

  it.each<[string, RejectedRowAcknowledgement]>([
    ['answers the rejected-row request with an error', 'http-error'],
    ['confirms one row fewer than it was sent', 'one-row-short']
  ])('does not report the upload complete when the server %s', async (_described, acknowledgement) => {
    fetchMock.mockImplementation(standInServer({ rejectedRowAcknowledgement: acknowledgement }));
    renderMeasurementUpload([buildMeasurementFile('measurements.csv', [acceptedRow('T0001'), rowTheServerRejects('T0002'), rowTheServerRejects('T0003')])]);

    await waitForUploadToEnd(`acknowledgement ${acknowledgement}`);

    expectRejectedRowsRecordedOnlyAfterIngestion();
    expectUploadReportedFailed();
    expect(startValidation, 'validation starts only for a completed upload').not.toHaveBeenCalled();
  });

  it('stops recording when the wizard is left while a rejected-row request is pending', async () => {
    fetchMock.mockImplementation(standInServer({ holdRejectedRowAcknowledgements: true }));
    const { unmount } = renderMeasurementUpload(twoFilesWithOneRejectedRowEach());
    await waitForRejectedRowRequests(1);
    expectRejectedRowsRecordedOnlyAfterIngestion();

    unmount();
    releaseNextRejectedRowAcknowledgement();
    await letTheWizardSendWhatItWouldSendNext();
    logRun('left during recording');

    expect(rejectedRowRequests(), "the second file's rows must not be sent by a wizard that is no longer on screen").toEqual([
      { fileName: 'first.csv', rows: [rejectedRow('A0002')] }
    ]);
    expect(reviewStatesReached(), 'a wizard that was left reports nothing').toEqual([]);
    expect(setUploadError).not.toHaveBeenCalled();
    expect(recordedOutcomes()).toEqual([]);
  });

  it('stops recording when the upload session expires while a rejected-row request is pending, and ends as failed', async () => {
    fetchMock.mockImplementation(standInServer({ holdRejectedRowAcknowledgements: true }));
    renderMeasurementUpload(twoFilesWithOneRejectedRowEach());
    await waitForRejectedRowRequests(1);
    expectRejectedRowsRecordedOnlyAfterIngestion();

    expect(uploadSession.onSessionExpired, 'the wizard must have given the session hook its expiry callback').not.toBeNull();
    uploadSession.onSessionExpired!();
    releaseNextRejectedRowAcknowledgement();
    await letTheWizardSendWhatItWouldSendNext();

    expect(rejectedRowRequests(), "the second file's rows must not be written under a session that has ended").toEqual([
      { fileName: 'first.csv', rows: [rejectedRow('A0002')] }
    ]);
    await waitForUploadToEnd('session expired during recording');
    expectUploadReportedFailed();
    expect(isUploadSessionRestartRequiredError(setUploadError.mock.calls[0]?.[0]), `reported: ${uploadErrorMessage()}`).toBe(true);
  });

  it("records nothing and does not report complete when a file's processing request ends in a monitoring error", async () => {
    fetchMock.mockImplementation(standInServer({ ingestionResponseByFile: { 'measurements.csv': 'monitoring-error' } }));
    renderMeasurementUpload([buildMeasurementFile('measurements.csv', [acceptedRow('T0001'), rowTheServerRejects('T0002'), acceptedRow('T0003')])]);

    await waitForUploadToEnd('monitoring error on the processing request');

    expect(rejectedRowRequests(), 'the server may still be ingesting measurements.csv, and ingestion deletes rejected rows it finds').toEqual([]);
    expectUploadReportedFailed();
  });

  it('records nothing and does not report complete when a lost processing response is never confirmed and the move to failed rows is refused', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fetchMock.mockImplementation(standInServer({ ingestionResponseByFile: { 'measurements.csv': 'gateway-timeout' }, refuseMoveToFailedRows: true }));
    renderMeasurementUpload([buildMeasurementFile('measurements.csv', [acceptedRow('T0001'), rowTheServerRejects('T0002'), acceptedRow('T0003')])]);

    await runWizardClockUntilUploadEnds();
    logRun('lost processing response, unconfirmed');

    expect(
      positionsOf('response', MOVE_BATCH_TO_FAILED_PATH_PREFIX),
      'the wizard must have tried to move the batch to failed rows and been refused'
    ).toHaveLength(1);
    expect(rejectedRowRequests(), 'the server may still be ingesting measurements.csv, and ingestion deletes rejected rows it finds').toEqual([]);
    expectUploadReportedFailed();
  });

  it('records nothing and does not report complete when the check on a lost processing response is cut short', async () => {
    fetchMock.mockImplementation(standInServer({ ingestionResponseByFile: { 'measurements.csv': 'gateway-timeout' } }));
    const files = [buildMeasurementFile('measurements.csv', [acceptedRow('T0001'), rowTheServerRejects('T0002'), acceptedRow('T0003')])];
    const { rerender } = renderMeasurementUpload(files);
    await waitFor(() => expect(positionsOf('response', VERIFY_SESSION_PATH), describeRequestLog()).toHaveLength(1), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });
    await letTheWizardSendWhatItWouldSendNext();

    // A re-render with a changed prop identity re-runs the wizard's upload effect, whose cleanup stops the check.
    rerender(<UploadFireSQL {...wizardProps(files)} />);
    await waitForUploadToEnd('lost processing response, check cut short');

    expect(positionsOf('request', MOVE_BATCH_TO_FAILED_PATH_PREFIX), 'a check that was cut short moves nothing').toEqual([]);
    expect(rejectedRowRequests(), 'the server may still be ingesting measurements.csv, and ingestion deletes rejected rows it finds').toEqual([]);
    expectUploadReportedFailed();
  });

  it("records no file's rejected rows when another file's ingestion is unconfirmed", async () => {
    fetchMock.mockImplementation(standInServer({ ingestionResponseByFile: { 'a-clean.csv': 'monitoring-error' } }));
    renderMeasurementUpload([
      buildMeasurementFile('a-clean.csv', [acceptedRow('A0001')]),
      buildMeasurementFile('b-has-reject.csv', [acceptedRow('B0001'), rowTheServerRejects('B0002')])
    ]);

    await waitForUploadToEnd('unconfirmed ingestion of another file');

    expect(positionsOf('response', INGEST_FILE_PATH_PREFIX), `b-has-reject.csv itself must have been ingested\n${describeRequestLog()}`).toHaveLength(1);
    expect(
      rejectedRowRequests(),
      "on a first upload the ingestion of a-clean.csv, which may still be running, deletes every failed row of the census, b-has-reject.csv's included"
    ).toEqual([]);
    expectUploadReportedFailed();
  });

  it("records nothing and does not report complete when the wizard takes a lost processing response for handled because of the file's name", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    fetchMock.mockImplementation(
      standInServer({ ingestionResponseByFile: { [FILE_NAME_THE_WIZARD_TAKES_FOR_HANDLED]: 'setup-unavailable' }, refuseMoveToFailedRows: true })
    );
    renderMeasurementUpload([
      buildMeasurementFile(FILE_NAME_THE_WIZARD_TAKES_FOR_HANDLED, [acceptedRow('T0001'), rowTheServerRejects('T0002'), acceptedRow('T0003')])
    ]);

    await runWizardClockUntilUploadEnds();
    logRun('lost processing response, file name taken for handled');

    expect(
      rejectedRowRequests(),
      `the ingestion of ${FILE_NAME_THE_WIZARD_TAKES_FOR_HANDLED} was neither confirmed nor moved to failed rows, so the server may still be ingesting it`
    ).toEqual([]);
    expectUploadReportedFailed();
  });

  it("never records one upload attempt's rejected rows from another attempt's processing run", async () => {
    uploadSession.sessionIdsForNextAttempts = [FIRST_ATTEMPT_SESSION_ID, SECOND_ATTEMPT_SESSION_ID];
    fetchMock.mockImplementation(standInServer({ ingestionResponseByFile: { 'A.csv': 'held' } }));
    const { rerender } = renderMeasurementUpload([buildMeasurementFile('A.csv', [acceptedRow('A0001'), rowTheServerRejects('A0002')])]);
    await waitFor(() => expect(heldIngestionResponses.has('A.csv'), describeRequestLog()).toBe(true), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });

    // The census selection changes under the mounted wizard (the hub layout reconciles a stale selection), which
    // starts a second attempt while the first attempt's processing run is still waiting for A.csv.
    selectedCensus.censusID = OTHER_CENSUS_ID;
    const secondAttemptFiles = [buildMeasurementFile('B.csv', [acceptedRow('B0001'), rowTheServerRejects('B0002')])];
    await act(async () => {
      rerender(<UploadFireSQL {...wizardProps(secondAttemptFiles)} />);
    });
    await waitFor(() => expect(uploadSession.currentSessionId).toBe(SECOND_ATTEMPT_SESSION_ID), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });
    // The second attempt parses B.csv and queues its staging behind the first attempt's pending processing request.
    await letTheWizardSendWhatItWouldSendNext();
    releaseHeldIngestionResponse('A.csv');
    await waitFor(() => expect(stagedCensusByFile.get('B.csv'), `B.csv must be staged by the second attempt\n${describeRequestLog()}`).toBe(OTHER_CENSUS_ID), {
      timeout: UPLOAD_COMPLETION_TIMEOUT_MS
    });
    await letTheWizardSendWhatItWouldSendNext();
    logRun('second attempt on the same wizard');

    const [firstAttemptIngestionResponse] = positionsOf('response', INGEST_FILE_PATH_PREFIX);
    expect(
      requestLog[firstAttemptIngestionResponse + 1],
      `the scenario needs B.csv staged before the first attempt's processing run resumes, so that the run finds the second attempt's rows held\n${describeRequestLog()}`
    ).toMatchObject({ phase: 'request', path: SQL_PACKET_LOAD_PATH, fileName: 'B.csv' });
    expect(
      rejectedRowRequestsOutsideTheirOwnCensus(),
      `the first attempt's processing run (census ${WIZARD_CENSUS_ID}) must not record rows the second attempt holds for census ${OTHER_CENSUS_ID}`
    ).toEqual([]);
    expect(reviewStatesReached(), `the first attempt no longer owns the wizard and must not end it on the errors state\n${describeRequestLog()}`).not.toContain(
      ReviewStates.ERRORS
    );
    expect(setUploadError, 'the first attempt must not report an error for the attempt that replaced it').not.toHaveBeenCalled();
  });

  it("never records the second attempt's rejected rows from the first attempt's processing run, which was still waiting to enter processing", async () => {
    uploadSession.sessionIdsForNextAttempts = [FIRST_ATTEMPT_SESSION_ID, SECOND_ATTEMPT_SESSION_ID];
    uploadSession.stateToHold = 'processing';
    fetchMock.mockImplementation(standInServer());
    const { rerender } = renderMeasurementUpload([buildMeasurementFile('A.csv', [acceptedRow('A0001'), rowTheServerRejects('A0002')])]);
    await waitFor(
      () => expect(uploadSession.releaseHeldStateUpdate, `the first attempt must be waiting to enter processing\n${describeRequestLog()}`).not.toBeNull(),
      {
        timeout: UPLOAD_COMPLETION_TIMEOUT_MS
      }
    );
    expect(stagedCensusByFile.get('A.csv'), 'the first attempt must have staged A.csv in its own census').toBe(WIZARD_CENSUS_ID);

    // The census selection changes under the mounted wizard, which starts a second attempt that stages a file of
    // the same name with other rows, while the first attempt's processing run still waits to enter processing.
    selectedCensus.censusID = OTHER_CENSUS_ID;
    const secondAttemptFiles = [buildMeasurementFile('A.csv', [acceptedRow('N0001'), rowTheServerRejects('N0002')])];
    await act(async () => {
      rerender(<UploadFireSQL {...wizardProps(secondAttemptFiles)} />);
    });
    await waitFor(() => expect(uploadSession.currentSessionId).toBe(SECOND_ATTEMPT_SESSION_ID), { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });
    await waitFor(
      () =>
        expect(stagedCensusByFile.get('A.csv'), `the second attempt must stage its A.csv in census ${OTHER_CENSUS_ID}\n${describeRequestLog()}`).toBe(
          OTHER_CENSUS_ID
        ),
      {
        timeout: UPLOAD_COMPLETION_TIMEOUT_MS
      }
    );

    const ingestionResponsesBeforeRelease = positionsOf('response', INGEST_FILE_PATH_PREFIX).length;
    await act(async () => {
      uploadSession.releaseHeldStateUpdate!();
    });
    // The first attempt's run reaches its rejected-row step right after its processing request is answered, so the
    // assertions below wait for that answer instead of a fixed time that a slow processing response could outlast.
    await waitFor(
      () =>
        expect(
          positionsOf('response', INGEST_FILE_PATH_PREFIX).length,
          `the first attempt's processing request must have been answered\n${describeRequestLog()}`
        ).toBeGreaterThan(ingestionResponsesBeforeRelease),
      { timeout: UPLOAD_COMPLETION_TIMEOUT_MS }
    );
    await letTheWizardSendWhatItWouldSendNext();
    logRun('first attempt released into processing after the second attempt staged');

    const secondAttemptRowsRecordedInFirstAttemptsCensus = rejectedRowCalls().filter(
      ({ url, rows }) =>
        rows.some(row => row.tag === 'N0002') &&
        (url.pathname.split('/').pop() !== String(OTHER_CENSUS_ID) || url.searchParams.get('censusID') !== String(OTHER_CENSUS_ID))
    );
    expect(
      secondAttemptRowsRecordedInFirstAttemptsCensus.map(({ url, rows }) => ({
        path: url.pathname,
        fileName: url.searchParams.get('fileID'),
        tags: rows.map(row => row.tag)
      })),
      `the first attempt's processing run (census ${WIZARD_CENSUS_ID}) must record rows tagged N0002, which only the second attempt rejected, nowhere but census ${OTHER_CENSUS_ID}\n${describeRequestLog()}`
    ).toEqual([]);
    expect(reviewStatesReached(), `the first attempt no longer owns the wizard and must not end it on the errors state\n${describeRequestLog()}`).not.toContain(
      ReviewStates.ERRORS
    );
    expect(setUploadError, 'the first attempt must not report an error for the attempt that replaced it').not.toHaveBeenCalled();
  });

  it("never records a held file's rejected rows in another census and ends on the errors state when the census selection changes while the wizard is entering uploading, even for a file whose name contains a telemetry-classifier substring", async () => {
    const heldFileName = FILE_NAME_WITH_A_TELEMETRY_CLASSIFIER_SUBSTRING;
    uploadSession.stateToHold = 'uploading';
    fetchMock.mockImplementation(standInServer());
    const filesOfTheFirstCensus = [buildMeasurementFile(heldFileName, [acceptedRow('A0001'), rowTheServerRejects('A0002')])];
    const { rerender } = renderMeasurementUpload(filesOfTheFirstCensus);
    await waitFor(() => expect(uploadSession.releaseHeldStateUpdate, `the upload must be waiting to enter uploading\n${describeRequestLog()}`).not.toBeNull(), {
      timeout: UPLOAD_COMPLETION_TIMEOUT_MS
    });

    // The hub layout reconciles a stale census selection under the mounted wizard while the upload is still entering uploading.
    selectedCensus.censusID = OTHER_CENSUS_ID;
    await act(async () => {
      rerender(<UploadFireSQL {...wizardProps(filesOfTheFirstCensus)} />);
    });
    // In the browser the move to uploaded is a network call, so the wizard has rendered the new census before it marks the file
    // uploaded; an instant mock lets the wizard start a second upload of the new census instead, so that call is held too.
    const releaseEnteringUploading = uploadSession.releaseHeldStateUpdate!;
    uploadSession.releaseHeldStateUpdate = null;
    uploadSession.stateToHold = 'uploaded';
    await act(async () => {
      releaseEnteringUploading();
    });
    await waitFor(
      () => expect(uploadSession.releaseHeldStateUpdate, `the upload must be waiting to be marked uploaded\n${describeRequestLog()}`).not.toBeNull(),
      { timeout: UPLOAD_COMPLETION_TIMEOUT_MS }
    );
    await act(async () => {
      uploadSession.releaseHeldStateUpdate!();
    });
    await waitForUploadToEnd('census changed while entering uploading');

    expect(stagedCensusByFile.get(heldFileName), `${heldFileName} must have been staged in the census the upload started in`).toBe(WIZARD_CENSUS_ID);
    expect(
      rejectedRowRequestsOutsideTheirOwnCensus(),
      `${heldFileName} was staged in census ${WIZARD_CENSUS_ID}; its rejected rows must not be recorded in census ${OTHER_CENSUS_ID}\n${describeRequestLog()}`
    ).toEqual([]);
    expectUploadReportedFailed();
    expect(setUploadError, `the user must be told the upload failed\n${describeRequestLog()}`).toHaveBeenCalledTimes(1);
    expect(setUploadError.mock.calls[0]?.[0]).toBeInstanceOf(Error);
  });

  it.each<[string, 'session-ended' | 'unanswered']>([
    ['the server no longer holds the session as live (another tab completed it)', 'session-ended'],
    ['the heartbeat is not answered', 'unanswered']
  ])('records nothing and ends as failed when, just before recording, %s', async (_described, heartbeatAnswer) => {
    uploadSession.heartbeatAnswer = heartbeatAnswer;
    fetchMock.mockImplementation(standInServer());
    renderMeasurementUpload([buildMeasurementFile('measurements.csv', [acceptedRow('T0001'), rowTheServerRejects('T0002'), acceptedRow('T0003')])]);

    await waitForUploadToEnd(`heartbeat before recording: ${heartbeatAnswer}`);

    expect(positionsOf('response', INGEST_FILE_PATH_PREFIX), `the file must have been ingested before the stop\n${describeRequestLog()}`).toHaveLength(1);
    expect(rejectedRowRequests(), 'a session that ended on the server may belong to an upload whose census another upload has since replaced').toEqual([]);
    expectUploadReportedFailed();
    expect(isUploadSessionRestartRequiredError(setUploadError.mock.calls[0]?.[0]), `reported: ${uploadErrorMessage()}`).toBe(true);
  });

  it('an upload with no rejected row does not depend on the heartbeat: it completes as before', async () => {
    uploadSession.heartbeatAnswer = 'unanswered';
    fetchMock.mockImplementation(standInServer());
    renderMeasurementUpload([buildMeasurementFile('measurements.csv', [acceptedRow('T0001'), acceptedRow('T0002')])]);

    await waitForUploadToEnd('no rejected row, heartbeat unanswered');

    expect(uploadSession.heartbeatCalls, 'a wizard that holds no rejected row must not send the heartbeat').toBe(0);
    expect(rejectedRowRequests()).toEqual([]);
    expectUploadReportedComplete();
    expect(recordedOutcomes()).toEqual([{ kind: 'ingestion', sourceRows: 2, insertedRows: 2, failedRows: 0 }]);
  });

  it('starts no further server work when the session expires while the last rejected-row request is pending', async () => {
    fetchMock.mockImplementation(standInServer({ holdRejectedRowAcknowledgements: true }));
    renderMeasurementUpload([buildMeasurementFile('measurements.csv', [acceptedRow('T0001'), rowTheServerRejects('T0002')])]);
    await waitForRejectedRowRequests(1);
    expectRejectedRowsRecordedOnlyAfterIngestion();

    expect(uploadSession.onSessionExpired, 'the wizard must have given the session hook its expiry callback').not.toBeNull();
    uploadSession.onSessionExpired!();
    releaseNextRejectedRowAcknowledgement();
    await waitForUploadToEnd('session expired during the last recording request');

    expect(
      positionsOf('request', VERIFY_PROCESSING_PATH),
      `an upload whose session has ended must not go on to verification and collapsing\n${describeRequestLog()}`
    ).toEqual([]);
    expectUploadReportedFailed();
    expect(isUploadSessionRestartRequiredError(setUploadError.mock.calls[0]?.[0]), `reported: ${uploadErrorMessage()}`).toBe(true);
  });

  describe('the census replacement request of a Clean Re-Upload', () => {
    const censusReplacementCalls = () =>
      fetchMock.mock.calls
        .filter(([input]) => new URL(String(input), 'http://localhost').pathname === CENSUS_REPLACEMENT_PATH)
        .map(([, init]) => ({ headers: (init as RequestInit).headers as Record<string, string>, body: JSON.parse(String((init as RequestInit).body)) }));
    const oneValidFileAndOneAllRejectedFile = () => [
      buildMeasurementFile('first.csv', [acceptedRow('A0001'), rowTheServerRejects('A0002')]),
      buildMeasurementFile('all-rejected.csv', [rowTheServerRejects('B0001')])
    ];

    it('is sent once after every file is stored and verified and before any file is processed, declaring every file with its staged row count', async () => {
      fetchMock.mockImplementation(standInServer());
      renderMeasurementUpload(oneValidFileAndOneAllRejectedFile());

      await waitForUploadToEnd('census replacement order');

      const [request] = censusReplacementCalls();
      expect(censusReplacementCalls()).toHaveLength(1);
      expect(request.headers['x-upload-session-id']).toBe(DEFAULT_SESSION_ID);
      expect(request.body).toEqual({
        schema: WIZARD_SCHEMA,
        files: [
          { fileName: 'first.csv', batchID: expect.any(String), expectedRows: 1 },
          { fileName: 'all-rejected.csv', batchID: expect.any(String), expectedRows: 0 }
        ]
      });
      const [replacementRequestPosition] = positionsOf('request', CENSUS_REPLACEMENT_PATH);
      const lastStoredOrVerified = Math.max(...positionsOf('response', SQL_PACKET_LOAD_PATH), ...positionsOf('response', VERIFY_UPLOAD_PATH));
      expect(replacementRequestPosition, describeRequestLog()).toBeGreaterThan(lastStoredOrVerified);
      expect(replacementRequestPosition, describeRequestLog()).toBeLessThan(Math.min(...positionsOf('request', INGEST_FILE_PATH_PREFIX)));
      expectUploadReportedComplete();
    });

    it.each([
      ['repeats while the server answers completed: false', ['not-completed', 'not-completed', 'completed'] as CensusReplacementAnswer[], 3],
      ['repeats after one unavailable answer', ['unavailable', 'completed'] as CensusReplacementAnswer[], 2],
      ['repeats when the connection drops while the answer is being read', ['connection-lost-in-body', 'completed'] as CensusReplacementAnswer[], 2],
      ['repeats after an answer that is cut off', ['cut-off-json', 'completed'] as CensusReplacementAnswer[], 2]
    ])('%s, then processes', async (_label, answers, expectedRequests) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      fetchMock.mockImplementation(standInServer({ censusReplacementAnswers: answers }));
      renderMeasurementUpload(oneValidFileAndOneAllRejectedFile());

      await runWizardClockUntilUploadEnds();
      logRun('census replacement repeated');

      expect(censusReplacementCalls()).toHaveLength(expectedRequests);
      expectUploadReportedComplete();
    });

    it.each([
      ['stops after five unavailable answers in a row', Array(5).fill('unavailable') as CensusReplacementAnswer[], 5],
      ['stops at once when the server refuses and says the existing data was kept', ['refused'] as CensusReplacementAnswer[], 1]
    ])('%s, ingests nothing and reports the upload as failed', async (_label, answers, expectedRequests) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      fetchMock.mockImplementation(standInServer({ censusReplacementAnswers: answers }));
      renderMeasurementUpload(oneValidFileAndOneAllRejectedFile());

      await runWizardClockUntilUploadEnds();
      logRun('census replacement stopped');

      expect(censusReplacementCalls()).toHaveLength(expectedRequests);
      expect(positionsOf('request', INGEST_FILE_PATH_PREFIX), 'no file may be ingested before the census was replaced').toEqual([]);
      expect(rejectedRowRequests(), 'no rejected row may be recorded into the old census').toEqual([]);
      expectUploadReportedFailed();
    });

    it('says the census is being replaced while the replacement request runs and stops saying it afterwards', async () => {
      let finishReplacement: () => void = () => undefined;
      const server = standInServer();
      fetchMock.mockImplementation((input, init) => {
        if (new URL(String(input), 'http://localhost').pathname !== CENSUS_REPLACEMENT_PATH) return server(input, init);
        return new Promise<Response>(resolve => {
          finishReplacement = () => resolve(jsonResponse(CENSUS_REPLACED_ANSWER));
        });
      });
      const { findByText, queryByText } = renderMeasurementUpload(oneValidFileAndOneAllRejectedFile());

      await findByText(REPLACING_CENSUS_STATUS, undefined, { timeout: UPLOAD_COMPLETION_TIMEOUT_MS });
      act(() => finishReplacement());
      await waitForUploadToEnd('census replacement status');

      expect(queryByText(REPLACING_CENSUS_STATUS), describeRequestLog()).toBeNull();
      expectUploadReportedComplete();
    });

    it('tells the wizard the census is about to be replaced before the first replacement request is sent, and not before the files are stored', async () => {
      const onCensusReplacementStarting = vi.fn();
      fetchMock.mockImplementation(standInServer());
      render(<UploadFireSQL {...wizardProps(oneValidFileAndOneAllRejectedFile(), { onCensusReplacementStarting })} />);

      await waitForUploadToEnd('census replacement announced');

      expect(createSession, 'the session is created as a measurements upload').toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Number),
        expect.any(String),
        UploadMode.CLEAN_REUPLOAD,
        FormType.measurements
      );
      expect(onCensusReplacementStarting).toHaveBeenCalledTimes(1);
      const announcedAt = onCensusReplacementStarting.mock.invocationCallOrder[0];
      const firstReplacementRequestAt =
        fetchMock.mock.invocationCallOrder[fetchMock.mock.calls.findIndex(([input]) => String(input) === CENSUS_REPLACEMENT_PATH)];
      const lastStagingRequestAt = Math.max(
        ...fetchMock.mock.calls.flatMap(([input], index) => (String(input) === SQL_PACKET_LOAD_PATH ? [fetchMock.mock.invocationCallOrder[index]] : []))
      );
      expect(announcedAt, 'announced before the replacement request is sent').toBeLessThan(firstReplacementRequestAt);
      expect(announcedAt, 'not announced while files are still being stored').toBeGreaterThan(lastStagingRequestAt);
    });

    it('never tells the wizard about a replacement in a revisions upload', async () => {
      const onCensusReplacementStarting = vi.fn();
      fetchMock.mockImplementation(standInServer());
      render(<UploadFireSQL {...wizardProps(oneValidFileAndOneAllRejectedFile(), { uploadMode: UploadMode.REVISIONS, onCensusReplacementStarting })} />);

      await waitForUploadToEnd('revisions upload announces nothing');

      expect(onCensusReplacementStarting).not.toHaveBeenCalled();
    });

    it('is never sent by a revisions upload', async () => {
      fetchMock.mockImplementation(standInServer());
      render(<UploadFireSQL {...wizardProps(oneValidFileAndOneAllRejectedFile(), { uploadMode: UploadMode.REVISIONS })} />);

      await waitForUploadToEnd('revisions upload');

      expect(censusReplacementCalls()).toEqual([]);
    });
  });

  describe('a dropped connection', () => {
    const SECOND_CHUNK_SEQUENCE = 2;
    const REQUESTS_FOR_ONE_CHUNK_WHEN_ATTEMPTS_RUN_OUT = 4;
    const FETCH_FAILURE_MESSAGE = 'Failed to fetch';
    const LOST_CONNECTION_SENTENCE = (fileName: string) =>
      `The connection to the server was lost while uploading ${fileName}; check the connection and start the upload again.`;
    // Shorter than the shortest backoff (1000 ms), so the wizard is still waiting to resend.
    const PART_OF_THE_BACKOFF_MS = 400;
    const WIZARD_CLOCK_SMALL_STEP_MS = 25;
    const LONG_AFTER_ANY_BACKOFF_MS = 30_000;

    type LostConnection = 'request-never-arrives' | 'answer-never-arrives' | 'answer-cut-off-midway' | 'aborted';

    interface SqlPacketLoadRequest {
      chunkSequence: number;
      batchID: string;
      body: string;
    }

    const sqlPacketLoadRequests = (): SqlPacketLoadRequest[] =>
      fetchMock.mock.calls
        .filter(([input]) => new URL(String(input), 'http://localhost').pathname === SQL_PACKET_LOAD_PATH)
        .map(([, init]) => {
          const body = String((init as RequestInit).body);
          const { chunkSequence, batchID } = JSON.parse(body);
          return { chunkSequence, batchID, body };
        });

    const requestsOfChunk = (chunkSequence: number) => sqlPacketLoadRequests().filter(request => request.chunkSequence === chunkSequence);

    /**
     * The stand-in server, with the connection lost for the listed requests of a chunk in order. A chunk whose answer
     * was lost has been stored; when it is sent again the server answers what it answered the first time and stores
     * nothing, as /api/sqlpacketload does (tests/integration/sqlpacketload-resend.integration.test.ts).
     */
    function standInServerLosingConnections(lossesByChunk: Record<number, LostConnection[]>) {
      const server = standInServer();
      const remainingLosses = new Map(Object.entries(lossesByChunk).map(([chunkSequence, losses]) => [Number(chunkSequence), [...losses]]));
      const storedAnswers = new Map<string, unknown>();
      return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        if (new URL(String(input), 'http://localhost').pathname !== SQL_PACKET_LOAD_PATH) return server(input, init);
        const { chunkSequence, batchID } = JSON.parse(String(init?.body));
        const chunk = `${batchID}:${chunkSequence}`;
        const loss = remainingLosses.get(chunkSequence)?.shift();
        if (loss === 'request-never-arrives') throw new TypeError(FETCH_FAILURE_MESSAGE);
        if (loss === 'aborted') throw Object.assign(new Error('The user aborted a request.'), { name: 'AbortError' });
        if (storedAnswers.has(chunk)) return jsonResponse(storedAnswers.get(chunk));
        const answer = await server(input, init);
        storedAnswers.set(chunk, await answer.clone().json());
        if (loss === 'answer-never-arrives') throw new TypeError(FETCH_FAILURE_MESSAGE);
        if (loss === 'answer-cut-off-midway') {
          return new Response(new ReadableStream({ start: body => body.error(new TypeError('network error')) }), { status: answer.status });
        }
        return answer;
      };
    }

    const twoChunkFile = (fileName: string) => {
      const rows = Array.from({ length: MULTI_CHUNK_ROW_COUNT }, (_, index) => acceptedRow(`D${String(index + 1).padStart(5, '0')}`));
      const file = buildMeasurementFile(fileName, rows);
      expect(file.size, 'the file must be sent in more than one chunk').toBeGreaterThan(UPLOAD_CHUNK_SIZE_BYTES);
      return file;
    };

    /** Advances the wizard's clock in small steps until the condition holds, so no step overshoots a backoff. */
    async function runWizardClockUntil(condition: () => boolean, label: string): Promise<void> {
      for (let elapsedMs = 0; !condition() && elapsedMs < WIZARD_CLOCK_LIMIT_MS; elapsedMs += WIZARD_CLOCK_SMALL_STEP_MS) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(WIZARD_CLOCK_SMALL_STEP_MS);
          await new Promise(resolve => setImmediate(resolve));
        });
      }
      expect(condition(), `${label}\n${describeRequestLog()}`).toBe(true);
    }

    const waitUntilChunkTwoWasSent = () => runWizardClockUntil(() => requestsOfChunk(SECOND_CHUNK_SEQUENCE).length >= 1, 'chunk 2 was never sent');

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });

    it.each([
      ['its request never arrives', 'request-never-arrives' as LostConnection],
      ['its answer never arrives, though the server stored the chunk', 'answer-never-arrives' as LostConnection],
      ['its answer is cut off while being read, though the server stored the chunk', 'answer-cut-off-midway' as LostConnection]
    ])('is repeated once and the upload completes when chunk 2: %s', async (_label, loss) => {
      fetchMock.mockImplementation(standInServerLosingConnections({ [SECOND_CHUNK_SEQUENCE]: [loss] }));
      renderMeasurementUpload([twoChunkFile('large.csv')]);

      await runWizardClockUntilUploadEnds();
      logRun(`chunk 2 ${loss}`);

      const chunkTwoRequests = requestsOfChunk(SECOND_CHUNK_SEQUENCE);
      expect(chunkTwoRequests, 'chunk 2 is sent, lost once, and sent again').toHaveLength(2);
      expect(chunkTwoRequests[1].body, 'the second request repeats the first exactly').toBe(chunkTwoRequests[0].body);
      expect(requestsOfChunk(1), 'chunk 1 was not repeated').toHaveLength(1);
      expectUploadReportedComplete();
      expect(recordedOutcomes()).toEqual([{ kind: 'ingestion', sourceRows: MULTI_CHUNK_ROW_COUNT, insertedRows: MULTI_CHUNK_ROW_COUNT, failedRows: 0 }]);
    });

    it('is repeated with the upload backoff: not before the shortest wait, and the third attempt later than the second', async () => {
      fetchMock.mockImplementation(standInServerLosingConnections({ [SECOND_CHUNK_SEQUENCE]: ['request-never-arrives', 'request-never-arrives'] }));
      renderMeasurementUpload([twoChunkFile('large.csv')]);
      await waitUntilChunkTwoWasSent();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(PART_OF_THE_BACKOFF_MS);
      });
      expect(requestsOfChunk(SECOND_CHUNK_SEQUENCE), 'still waiting after 400 ms').toHaveLength(1);

      await runWizardClockUntilUploadEnds();
      expect(requestsOfChunk(SECOND_CHUNK_SEQUENCE)).toHaveLength(3);
      expectUploadReportedComplete();
    });

    it('gives up after the same number of attempts as a 502 and says in a plain sentence that the connection was lost', async () => {
      const fileName = 'large.csv';
      fetchMock.mockImplementation(
        standInServerLosingConnections({ [SECOND_CHUNK_SEQUENCE]: Array(REQUESTS_FOR_ONE_CHUNK_WHEN_ATTEMPTS_RUN_OUT).fill('request-never-arrives') })
      );
      renderMeasurementUpload([twoChunkFile(fileName)]);

      await runWizardClockUntilUploadEnds();
      logRun('attempts run out');

      expect(requestsOfChunk(SECOND_CHUNK_SEQUENCE)).toHaveLength(REQUESTS_FOR_ONE_CHUNK_WHEN_ATTEMPTS_RUN_OUT);
      expectUploadReportedFailed();
      expect(uploadErrorMessage()).toBe(LOST_CONNECTION_SENTENCE(fileName));
      expect(uploadErrorMessage()).not.toContain(FETCH_FAILURE_MESSAGE);
      expect(findRetryClassifierSubstrings(uploadErrorMessage()), 'the sentence must not be mistaken for a retryable or session-conflict message').toEqual([]);
    });

    it('is never repeated when the request was aborted', async () => {
      fetchMock.mockImplementation(standInServerLosingConnections({ [SECOND_CHUNK_SEQUENCE]: ['aborted'] }));
      renderMeasurementUpload([twoChunkFile('large.csv')]);
      await waitUntilChunkTwoWasSent();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(LONG_AFTER_ANY_BACKOFF_MS);
      });

      expect(requestsOfChunk(SECOND_CHUNK_SEQUENCE)).toHaveLength(1);
    });

    it('is not repeated when the wizard was closed while it waited to repeat it', async () => {
      fetchMock.mockImplementation(standInServerLosingConnections({ [SECOND_CHUNK_SEQUENCE]: ['request-never-arrives'] }));
      const { unmount } = renderMeasurementUpload([twoChunkFile('large.csv')]);
      await waitUntilChunkTwoWasSent();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(PART_OF_THE_BACKOFF_MS);
      });

      unmount();
      await vi.advanceTimersByTimeAsync(LONG_AFTER_ANY_BACKOFF_MS);

      expect(requestsOfChunk(SECOND_CHUNK_SEQUENCE), describeRequestLog()).toHaveLength(1);
    });

    it('is repeated for the check that every stored row arrived, and the upload completes', async () => {
      const server = standInServerLosingConnections({});
      let verificationsSeen = 0;
      fetchMock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (new URL(String(input), 'http://localhost').pathname === VERIFY_UPLOAD_PATH && (verificationsSeen += 1) === 1)
          throw new TypeError(FETCH_FAILURE_MESSAGE);
        return server(input, init);
      });
      renderMeasurementUpload([buildMeasurementFile('small.csv', [acceptedRow('V0001'), acceptedRow('V0002')])]);

      await runWizardClockUntilUploadEnds();

      expect(verificationsSeen, 'the check is sent, lost once, and sent again').toBe(2);
      expectUploadReportedComplete();
    });

    it('lets the same file be uploaded again after Return to Start, under a new batch ID', async () => {
      const fileName = 'again.csv';
      fetchMock.mockImplementation(
        standInServerLosingConnections({ [SECOND_CHUNK_SEQUENCE]: Array(REQUESTS_FOR_ONE_CHUNK_WHEN_ATTEMPTS_RUN_OUT).fill('request-never-arrives') })
      );
      const failedAttempt = renderMeasurementUpload([twoChunkFile(fileName)]);
      await runWizardClockUntilUploadEnds();
      const batchOfFailedAttempt = sqlPacketLoadRequests()[0].batchID;
      failedAttempt.unmount();
      setReviewState.mockClear();
      setUploadError.mockClear();
      fetchMock.mockClear();
      fetchMock.mockImplementation(standInServer());

      renderMeasurementUpload([twoChunkFile(fileName)]);
      await runWizardClockUntilUploadEnds();

      const batchesOfSecondAttempt = new Set(sqlPacketLoadRequests().map(request => request.batchID));
      expect([...batchesOfSecondAttempt]).toHaveLength(1);
      expect(batchesOfSecondAttempt.has(batchOfFailedAttempt), 'the second attempt must not reuse the failed attempt batch').toBe(false);
      expectUploadReportedComplete();
    });
  });

  it('a reference-form upload still records its rejected rows during the upload, before it completes', async () => {
    fetchMock.mockImplementation(standInServer());
    const file = new FileWithStream(new File([REFERENCE_FILE_CONTENT], REFERENCE_FILE_NAME, { type: 'text/csv' }), false);
    render(<UploadFireSQL {...wizardProps([file], { uploadForm: FormType.attributes })} />);

    await waitForUploadToEnd('reference form');

    expectUploadReportedComplete();
    expect(rejectedRowRequests(), 'a reference upload has no processing phase: rows held for it would never be recorded').toEqual([
      { fileName: REFERENCE_FILE_NAME, rows: [{ tag: null, failureReasons: REFERENCE_REJECTION_REASON }] }
    ]);
    expect(positionsOf('request', INGEST_FILE_PATH_PREFIX), 'a reference upload is never ingested').toEqual([]);
    const [stagingResponse] = positionsOf('response', SQL_PACKET_LOAD_PATH);
    const [rejectedRowPost] = positionsOf('request', REJECTED_ROWS_PATH_PREFIX);
    expect(rejectedRowPost, `recorded right after the file's rows were sent\n${describeRequestLog()}`).toBeGreaterThan(stagingResponse);
    const rejectedRowFetchOrder =
      fetchMock.mock.invocationCallOrder[fetchMock.mock.calls.findIndex(([input]) => String(input).includes(REJECTED_ROWS_PATH_PREFIX))];
    const completionOrder = setReviewState.mock.invocationCallOrder[0];
    expect(rejectedRowFetchOrder, 'recorded before the upload reports complete').toBeLessThan(completionOrder);
    expect(rejectedRowRequestScopes()).toEqual([WIZARD_SCOPE_ON_THE_REQUEST]);
  });
});
