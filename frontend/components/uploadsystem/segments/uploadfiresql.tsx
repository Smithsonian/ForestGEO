'use client';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useIsMounted } from '@/app/hooks/useismounted';
import { ReviewStates, UploadFireProps } from '@/config/macros/uploadsystemmacros';
import {
  FileCollectionRowSet,
  FileRow,
  FileRowSet,
  FormType,
  getTableHeaders,
  RequiredTableHeadersByFormType,
  SourceFormat,
  uploadsWholeFileInOneRequest
} from '@/config/macros/formdetails';
import { Alert, Box, LinearProgress, Stack, Typography, useTheme } from '@mui/joy';
import { useOrgCensusContext, usePlotContext } from '@/app/contexts/compat-hooks';
import Papa, { ParseResult } from 'papaparse';
import 'moment-duration-format';
import { DotLottieReact } from '@lottiefiles/dotlottie-react';
import { useSession } from 'next-auth/react';
import { useAnimationCacheContext } from '@/app/contexts/animationcacheprovider';
import { v4 } from 'uuid';
import ailogger from '@/ailogger';
import { detectDelimiter, validateDelimiter } from '@/components/uploadsystemhelpers/delimiterdetection';
import { useUploadSession } from '@/app/hooks/useuploadsession';
import { toFailedMeasurementRequestRows } from '@/components/uploadsystemhelpers/failedmeasurementrequestrows';
import { unclosedQuoteMessage } from '@/components/uploadsystemhelpers/unclosedquote';
import { ETACalculator, formatTimeRemaining, createTransactionAwareQueue } from '@/components/uploadsystemhelpers/uploadprocessingutils';
import {
  buildUploadSessionRestartRequiredError,
  getApiErrorMessage,
  isUploadRefusal,
  isUploadSessionRestartRequiredError,
  parseUploadSessionConflict,
  readResponsePayload
} from '@/components/uploadsystemhelpers/uploadsessionconflicts';
import { abortChunkProcessingAfterPermanentUploadFailure, shouldTimeoutPausedParser } from '@/components/uploadsystemhelpers/uploadqueueguards';
import { generateShortBatchID } from '@/config/utils';
import { UploadRefusedError } from '@/lib/uploads/upload-refused-error';
import {
  isNetworkFailure,
  sendWithTransientRetry,
  UPLOAD_REQUEST_MAX_RETRIES,
  uploadConnectionLostMessage,
  UploadConnectionLostError,
  uploadRetryDelayMs
} from '@/components/uploadsystemhelpers/uploadconnection';
import { useBackgroundValidation } from '@/app/hooks/usebackgroundvalidation';
import { chooseEffectiveCsvMapping, headerBasisMatches, type CsvMappingRejectionCode } from '@/lib/column-mapping/mapping';
import type { ColumnMapping } from '@/lib/column-mapping/types';
import { extractCsvHeaderRow } from '@/lib/column-mapping/csv-headers';
import { CSV_RESOLVE_OPTIONS, collapseRowWithPlan, resolveHeaders, transformHeaderFromPlan } from '@/lib/column-mapping/resolution';
import { aliasesFor, makeLegacyCsvHeaderKey } from '@/lib/column-mapping/fields';
import { transformMeasurementValue, validateMeasurementRow } from '@/lib/column-mapping/measurement-rows';
import { UploadMode } from '@/config/uploadmodes';
import { toError } from '@/lib/errorhelpers';
import { referenceUploadRowLimitError } from '@/lib/uploads/reference-upload-limits';
import { evaluateUploadReconciliation, type UploadReconciliationVerdict } from '@/lib/ingestion/reconciliation';
import type { QuadratOverlapSummary } from '@/lib/provisioning/quadrat-collection-validation';
import { parseQuadratOverlapSummaries } from '@/lib/ingestion/quadrat-overlap-contract';
import { invalidateChoices, type ChoiceList } from '@/lib/query/selectOptions';
import type { QueryScope } from '@/lib/query/queryKey';

const CSV_MAPPING_REJECTION_SENTENCE: Record<CsvMappingRejectionCode, string> = {
  stale: 'the saved column mapping was built from different headers',
  invalid: 'the saved column mapping is no longer valid for this file'
};

class UploadReconciliationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UploadReconciliationError';
  }
}

class QuadratOverlapAcknowledgmentRequiredClientError extends Error {
  constructor(
    message: string,
    readonly overlapSummaries: QuadratOverlapSummary[]
  ) {
    super(message);
    this.name = 'QuadratOverlapAcknowledgmentRequiredClientError';
  }
}

const CENSUS_REPLACEMENT_ENDPOINT = '/api/uploadsession/censusreplacement';
// Longer than Azure's ~230 s cutoff, so Azure's own 5xx answer arrives first and is retried; this only bounds a request Azure never cuts.
const CENSUS_REPLACEMENT_REQUEST_TIMEOUT_MS = 240_000;
const CENSUS_REPLACEMENT_MAX_CONSECUTIVE_FAILURES = 5;
const CENSUS_REPLACEMENT_RETRY_DELAY_MS = 3_000;

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function waitForAbortableDelay(ms: number, signal: AbortSignal, label: string): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(createAbortError(label));
  }

  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener('abort', handleAbort);
      resolve();
    }, ms);

    const handleAbort = () => {
      clearTimeout(timeout);
      signal.removeEventListener('abort', handleAbort);
      reject(createAbortError(label));
    };

    signal.addEventListener('abort', handleAbort, { once: true });
  });
}

/**
 * UploadFireSQL Component
 *
 * Handles bulk measurement data upload and processing with enhanced reliability features:
 *
 * Key Features:
 * - Sequential batch processing to prevent race conditions and data duplication
 * - Application-level deduplication before SQL insertion
 * - Transaction coordination between processors and collapser
 * - Comprehensive error handling and progress tracking
 *
 * Processing Flow:
 * 1. Uploads CSV data in chunks to temporarymeasurements table
 * 2. Processes batches sequentially (not parallel) to prevent contamination
 * 3. Waits for transaction settlement before running collapser
 * 4. Provides real-time progress updates and error reporting
 *
 * This component resolves the record count mismatches that occurred when
 * parallel processing caused duplicate insertions and race conditions.
 */
const UploadFireSQL: React.FC<UploadFireProps> = ({
  acceptedFiles,
  uploadForm,
  uploadMode,
  sourceFormat,
  setUploadOutcome,
  setValidationRequested,
  setIsDataUnsaved,
  schema,
  setUploadError,
  setReviewState,
  selectedDelimiters,
  arcgisImportSession,
  columnMappings,
  quadratOverlapAcknowledgment,
  onQuadratOverlapAcknowledgmentRequired,
  onCensusReplacementStarting
}) => {
  const onCensusReplacementStartingRef = useRef(onCensusReplacementStarting);
  onCensusReplacementStartingRef.current = onCensusReplacementStarting;
  const currentPlot = usePlotContext();
  const currentCensus = useOrgCensusContext();
  const currentPlotID = currentPlot?.plotID ?? null;
  const currentCensusID = currentCensus?.dateRanges?.[0]?.censusID ?? null;
  const { startValidation } = useBackgroundValidation();
  const fatalUploadErrorRef = useRef<Error | null>(null);
  const uploadChoiceScopeRef = useRef<QueryScope | null>(null);

  const markFatalUploadError = useCallback((error: Error): Error => {
    if (!fatalUploadErrorRef.current) {
      fatalUploadErrorRef.current = error;
    }
    return fatalUploadErrorRef.current;
  }, []);

  const handleUploadSessionExpired = useCallback(() => {
    markFatalUploadError(buildUploadSessionRestartRequiredError('the upload could continue'));
  }, [markFatalUploadError]);

  // Session tracking for client disconnection handling
  const {
    sessionId: _sessionId,
    getCurrentSessionId,
    createSession,
    updateState,
    completeSession,
    cancelSession,
    sendManualHeartbeat,
    isSessionActive: _isSessionActive
  } = useUploadSession({
    schema,
    plotId: currentPlotID ?? -1,
    censusId: currentCensusID ?? -1,
    onSessionExpired: handleUploadSessionExpired
  });

  const [totalOperations, setTotalOperations] = useState(0);
  const [completedOperations, setCompletedOperations] = useState<number>(0);
  const [totalChunks, setTotalChunks] = useState(0);
  const [totalBatches, setTotalBatches] = useState(0);
  const [completedChunks, setCompletedChunks] = useState<number>(0);
  const [processedChunks, setProcessedChunks] = useState<number>(0);
  const [uploaded, setUploaded] = useState<boolean>(false);
  const [processed, setProcessed] = useState<boolean>(false);
  const [_verificationStatus, setVerificationStatus] = useState<string>('');
  // Per-file notices shown when upload-time mapping resolution differs from what the user reviewed.
  const [mappingWarnings, setMappingWarnings] = useState<string[]>([]);
  const [isVerifying, setIsVerifying] = useState<boolean>(false);
  const [isReplacingCensus, setIsReplacingCensus] = useState<boolean>(false);
  const [verificationStep, setVerificationStep] = useState<number>(0);
  const [totalVerificationSteps, setTotalVerificationSteps] = useState<number>(0);
  const { data: session } = useSession();
  const chunkSize = 1024 * 256; // 256KB chunks: reduces batch count ~8x vs 32KB (critical for 100k+ row uploads)
  const connectionLimit = 1; // Process batches sequentially to prevent lock contention (file-level locks require serial processing)
  const uploadStartedRef = useRef<boolean>(false);
  const uploadRunningRef = useRef<boolean>(false);
  const batchProcessingStartedRef = useRef<boolean>(false);
  const lastPreparedUploadAttemptRef = useRef<string>('');
  // Transaction-aware queue for managing concurrent operations
  const queue = useMemo(() => createTransactionAwareQueue(connectionLimit), [connectionLimit]);

  // Simplified approach: track operations with completion callbacks
  const activeOperations = useRef(new Set<string>());
  const operationCompletionCallbacks = useRef<(() => void)[]>([]);
  const recoveryVerificationAbortRef = useRef<AbortController | null>(null);

  // Track expected row counts per file for end-to-end verification
  const expectedRowCounts = useRef<Map<string, number>>(new Map());
  const expectedTemporaryRowCounts = useRef<Map<string, number>>(new Map());
  const persistedRejectedRowCounts = useRef<Map<string, number>>(new Map());
  // Rows rejected before staging are recorded only after every file is ingested: ingestBatch deletes
  // unresolved rows of the incoming file (and, on a first load, of the whole census) that it finds.
  const heldRejectedRows = useRef<{ fileName: string; rejectedRows: FileRow[]; stagedInCensusID: number | null }[]>([]);
  // A file whose processing request ended with neither a confirmed ingestion nor a confirmed transfer
  // may still be ingesting on the server, so its cleanups can still run.
  const filesWithUnconfirmedIngestion = useRef<Set<string>>(new Set());
  // Pre-stage rejections the SERVER persisted inside its own commit transaction (ArcGIS
  // dropped-duplicate rows). These land under the file's real batchID, so verifysession
  // already counts them in failedCount — they satisfy the rejected-row accounting check
  // but must NOT be added to the reconciliation's failedRecords a second time.
  const serverAccountedRejectedRowCounts = useRef<Map<string, number>>(new Map());
  const measurementBatchIDs = useRef<Map<string, string>>(new Map());

  const getRequiredUploadSessionId = useCallback((): string => {
    if (fatalUploadErrorRef.current) {
      throw fatalUploadErrorRef.current;
    }

    const currentSessionId = getCurrentSessionId();
    if (!currentSessionId) {
      throw new Error('Upload session is not active');
    }
    return currentSessionId;
  }, [getCurrentSessionId]);

  // Function to wait for all active operations to complete
  const waitForAllOperationsToComplete = useCallback((): Promise<void> => {
    if (activeOperations.current.size === 0) {
      ailogger.info('No active operations to wait for');
      return Promise.resolve();
    }

    ailogger.info(`Waiting for ${activeOperations.current.size} active operations to complete...`);
    return new Promise<void>(resolve => {
      operationCompletionCallbacks.current.push(resolve);
    });
  }, []);

  // refs
  const hasUploaded = useRef(false);
  const { isMountedRef } = useIsMounted(); // Tracks component mount state for async operations

  const uploadAttemptKey = useMemo(() => {
    const fileSignature =
      acceptedFiles.map(file => `${file.name}:${file.size}:${file.lastModified}:${selectedDelimiters[file.name] ?? 'auto'}`).join('|') || 'no-files';
    return [
      uploadForm ?? 'no-form',
      uploadMode ?? 'no-mode',
      sourceFormat ?? SourceFormat.csv,
      schema ?? 'no-schema',
      currentPlotID ?? 'no-plot',
      currentCensusID ?? 'no-census',
      fileSignature,
      sourceFormat === SourceFormat.arcgis_xlsx ? (arcgisImportSession?.importSessionId ?? 'no-arcgis-session') : 'no-arcgis-session'
    ].join('::');
  }, [acceptedFiles, arcgisImportSession?.importSessionId, currentCensusID, currentPlotID, schema, selectedDelimiters, sourceFormat, uploadForm, uploadMode]);

  const _generateErrorRowId = (row: FileRow) =>
    `row-${Object.values(row)
      .join('-')
      .replace(/[^a-zA-Z0-9-]/g, '')}`;

  // Helper function to detect Application Insights monitoring errors
  const isApplicationInsightsError = useCallback((error: unknown): boolean => {
    const errorString = error instanceof Error ? error.message : String(error);
    return (
      errorString.includes('Maximum ajax per page view limit') ||
      errorString.includes('AI (Internal)') ||
      errorString.includes('Failed to calculate the duration of the fetch call') ||
      errorString.includes('maxAjaxCallsPerView') ||
      errorString.includes('ajax monitoring is paused')
    );
  }, []);

  const fetchWithTimeout = useCallback(async (url: string | URL | Request, options: RequestInit | undefined, timeout = 60000, includeBody = false) => {
    const upstreamSignal = options?.signal;
    const controller = new AbortController();
    let timedOut = false;
    const abortFromUpstream = () => {
      controller.abort(upstreamSignal?.reason);
    };

    if (upstreamSignal) {
      if (upstreamSignal.aborted) {
        controller.abort(upstreamSignal.reason);
      } else {
        upstreamSignal.addEventListener('abort', abortFromUpstream, { once: true });
      }
    }

    const timer = setTimeout(() => {
      ailogger.warn(`Request timeout after ${timeout}ms for ${url}`);
      timedOut = true;
      controller.abort();
    }, timeout);

    try {
      const response = await fetch(url, { ...options, signal: controller.signal });

      // Check if response indicates connection issues
      if (!response.ok && response.status >= 500) {
        let serverMessage = '';
        try {
          const errorBody = await response.text();
          serverMessage = errorBody;
          ailogger.error(`Server error ${response.status} for ${url} - response body: ${errorBody}`);
        } catch {
          ailogger.error(`Server error ${response.status} for ${url} - could not read response body`);
        }
        throw new Error(`Server error ${response.status}: ${serverMessage}`);
      }

      if (includeBody) await response.clone().arrayBuffer();
      return response;
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'AbortError') {
        if (timedOut) {
          ailogger.error(`Request aborted due to timeout for ${url}`);
          throw new Error(`Request timeout after ${timeout}ms`);
        }

        throw createAbortError(`Request aborted for ${url}`);
      }
      if (isNetworkFailure(error)) {
        throw new UploadConnectionLostError(undefined, { cause: error });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      upstreamSignal?.removeEventListener('abort', abortFromUpstream);
    }
  }, []);

  const buildClientResponseError = useCallback(
    async (response: Response, context: string): Promise<Error> => {
      const payload = await readResponsePayload(response);
      const overlapSummaries = parseQuadratOverlapSummaries(payload);
      if (response.status === 400 && overlapSummaries) {
        return new QuadratOverlapAcknowledgmentRequiredClientError(getApiErrorMessage(payload) ?? 'Quadrat overlaps require acknowledgment.', overlapSummaries);
      }
      if (response.status === 409 && isUploadRefusal(payload)) {
        return new UploadRefusedError(getApiErrorMessage(payload) ?? response.statusText);
      }

      const uploadSessionConflict = parseUploadSessionConflict(payload);

      if (response.status === 409 && uploadSessionConflict?.restartRequired) {
        return markFatalUploadError(buildUploadSessionRestartRequiredError(context, payload));
      }

      if (response.status === 409 && uploadSessionConflict) {
        return new Error(`Upload session conflict while ${context}: ${uploadSessionConflict.message}`);
      }

      const apiErrorMessage = getApiErrorMessage(payload);
      return new Error(`Client error (${response.status}): ${apiErrorMessage || response.statusText || 'Unknown client error'}`);
    },
    [markFatalUploadError]
  );

  const abortRecoveryVerification = useCallback(() => {
    const controller = recoveryVerificationAbortRef.current;
    if (controller && !controller.signal.aborted) {
      controller.abort();
    }
    recoveryVerificationAbortRef.current = null;
  }, []);

  const verifyBatchOutcomeAfterRequestFailure = useCallback(
    async (fileID: string, batchID: string, expectedRows: number) => {
      if (!schema || !currentPlotID || !currentCensusID) {
        return { handled: false, status: null as null | Record<string, any>, aborted: false };
      }

      const maxAttempts = expectedRows > 0 ? 24 : 1;
      let lastStatus: Record<string, any> | null = null;
      abortRecoveryVerification();
      const recoveryController = new AbortController();
      recoveryVerificationAbortRef.current = recoveryController;

      try {
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          if (!isMountedRef.current || recoveryController.signal.aborted) {
            throw createAbortError(`Recovery verification aborted for ${fileID}-${batchID}`);
          }

          try {
            const response = await fetchWithTimeout(
              `/api/verifysession?schema=${schema}&plotID=${currentPlotID}&censusID=${currentCensusID}&fileID=${encodeURIComponent(fileID)}&batchID=${encodeURIComponent(batchID)}`,
              { method: 'GET', signal: recoveryController.signal },
              20000
            );

            if (response.ok) {
              const status = await response.json();
              lastStatus = status;

              const totalAccounted = Number(status.totalAccounted || 0);
              const remainingCount = Number(status.remainingCount || 0);

              if (remainingCount === 0 && (expectedRows === 0 || totalAccounted >= expectedRows)) {
                return { handled: true, status, aborted: false };
              }

              ailogger.warn(
                `Batch ${fileID}-${batchID} recovery check ${attempt}/${maxAttempts}: accounted ${totalAccounted}/${expectedRows}, remaining ${remainingCount}`
              );
            } else {
              ailogger.warn(`Batch ${fileID}-${batchID} recovery check ${attempt}/${maxAttempts} returned HTTP ${response.status}`);
            }
          } catch (verificationError: unknown) {
            if (verificationError instanceof Error && verificationError.name === 'AbortError') {
              throw verificationError;
            }

            const message = verificationError instanceof Error ? verificationError.message : String(verificationError);
            ailogger.warn(`Batch ${fileID}-${batchID} recovery check ${attempt}/${maxAttempts} failed: ${message}`);
          }

          if (attempt < maxAttempts) {
            await waitForAbortableDelay(5000, recoveryController.signal, `Recovery verification aborted for ${fileID}-${batchID}`);
          }
        }

        return { handled: false, status: lastStatus, aborted: false };
      } catch (error: unknown) {
        if (error instanceof Error && error.name === 'AbortError') {
          ailogger.info(`Stopped recovery polling for ${fileID}-${batchID} after cancellation`);
          return { handled: false, status: lastStatus, aborted: true };
        }

        throw error;
      } finally {
        if (recoveryVerificationAbortRef.current === recoveryController) {
          recoveryVerificationAbortRef.current = null;
        }
      }
    },
    [schema, currentPlotID, currentCensusID, fetchWithTimeout, isMountedRef, abortRecoveryVerification]
  );

  const pushErrorRowsToFailedMeasurements = useCallback(
    async (errorRows: FileRow[], fileName: string): Promise<number> => {
      if (errorRows.length === 0) return 0;

      const failedMeasurementsData = toFailedMeasurementRequestRows(errorRows, currentPlot?.plotID ?? -1, currentCensus?.dateRanges?.[0]?.censusID ?? -1);

      const response = await fetchWithTimeout(
        `/api/batchedupload/${schema}/${currentPlot?.plotID}/${currentCensus?.dateRanges?.[0]?.censusID}?fileID=${encodeURIComponent(fileName)}&schema=${schema}&plotID=${currentPlot?.plotID}&censusID=${currentCensus?.dateRanges?.[0]?.censusID}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(failedMeasurementsData)
        },
        30000
      );

      if (!response.ok) {
        throw new Error(`Failed to persist ${errorRows.length} rejected row(s) for ${fileName}: HTTP ${response.status}`);
      }

      const payload = (await response.json()) as { rowCount?: unknown };
      const persistedCount = Number(payload.rowCount);
      if (!Number.isInteger(persistedCount) || persistedCount !== errorRows.length) {
        throw new Error(`Rejected-row persistence mismatch for ${fileName}: sent ${errorRows.length}, API confirmed ${String(payload.rowCount)}.`);
      }

      persistedRejectedRowCounts.current.set(fileName, (persistedRejectedRowCounts.current.get(fileName) ?? 0) + persistedCount);
      ailogger.info(`Persisted ${persistedCount} rejected row(s) from ${fileName} for final reconciliation`);
      return persistedCount;
    },
    [currentPlot?.plotID, currentCensus?.dateRanges, schema, fetchWithTimeout]
  );

  const replaceCensusBeforeProcessing = useCallback(
    async (attemptSessionId: string, onReplaced: () => void) => {
      const stopIfAttemptIsOver = () => {
        if (!isMountedRef.current || getRequiredUploadSessionId() !== attemptSessionId) {
          throw createAbortError('Stopped replacing the census: the upload was left or another attempt now owns this wizard');
        }
      };
      const declaredFiles = acceptedFiles.map(file => ({
        fileName: file.name,
        batchID: measurementBatchIDs.current.get(file.name),
        expectedRows: expectedTemporaryRowCounts.current.get(file.name) ?? 0
      }));

      let consecutiveFailures = 0;
      for (;;) {
        let response: Response;
        let completed: boolean | undefined;
        try {
          response = await fetchWithTimeout(
            CENSUS_REPLACEMENT_ENDPOINT,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'x-upload-session-id': attemptSessionId },
              body: JSON.stringify({ schema, files: declaredFiles })
            },
            CENSUS_REPLACEMENT_REQUEST_TIMEOUT_MS,
            true
          );
          if (response.ok) {
            completed = ((await response.json()) as { completed?: boolean }).completed;
            if (typeof completed !== 'boolean') throw new Error('The census replacement answered without saying whether it completed.');
          }
        } catch (error: unknown) {
          if (error instanceof Error && error.name === 'AbortError') throw error;
          stopIfAttemptIsOver();
          consecutiveFailures += 1;
          if (consecutiveFailures >= CENSUS_REPLACEMENT_MAX_CONSECUTIVE_FAILURES) throw error;
          ailogger.warn(`Census replacement request failed (${consecutiveFailures} in a row); repeating it`, toError(error));
          await new Promise<void>(resolve => setTimeout(resolve, CENSUS_REPLACEMENT_RETRY_DELAY_MS));
          stopIfAttemptIsOver();
          continue;
        }
        if (completed) onReplaced();
        stopIfAttemptIsOver();
        if (!response.ok) {
          const refusal = await buildClientResponseError(response, 'replacing the existing census data');
          stopIfAttemptIsOver();
          throw refusal;
        }
        if (completed) return;
        consecutiveFailures = 0;
      }
    },
    [acceptedFiles, schema, fetchWithTimeout, buildClientResponseError, getRequiredUploadSessionId, isMountedRef]
  );

  const persistHeldRejectedRows = useCallback(
    async (attemptSessionId: string) => {
      const stopIfAnotherAttemptOwnsTheWizard = () => {
        if (getRequiredUploadSessionId() !== attemptSessionId) {
          throw createAbortError('Stopped recording rejected rows: another upload attempt now owns this wizard');
        }
      };
      stopIfAnotherAttemptOwnsTheWizard();
      if (heldRejectedRows.current.length === 0) {
        return;
      }
      if (filesWithUnconfirmedIngestion.current.size > 0) {
        ailogger.error(
          `Not recording ${heldRejectedRows.current.length} held rejected-row request(s): ingestion was not confirmed for ` +
            Array.from(filesWithUnconfirmedIngestion.current).join(', ')
        );
        return;
      }
      if (heldRejectedRows.current.some(held => held.stagedInCensusID !== currentCensusID)) {
        throw markFatalUploadError(
          new Error(
            'The selected census changed while the files were being staged; rejected rows belong to the census their file was staged in, ' +
              'so none were recorded. Restart the upload.'
          )
        );
      }
      // Another tab can have completed this shared session and replaced the census since the last heartbeat.
      const sessionIsStillLive = await sendManualHeartbeat();
      if (!sessionIsStillLive) {
        throw markFatalUploadError(buildUploadSessionRestartRequiredError('the rejected rows could be recorded'));
      }
      stopIfAnotherAttemptOwnsTheWizard();
      const rejectedRowRequests = heldRejectedRows.current;
      heldRejectedRows.current = [];
      for (const { fileName, rejectedRows } of rejectedRowRequests) {
        if (!isMountedRef.current) {
          throw createAbortError(`Stopped recording rejected rows for ${fileName}: the upload was left`);
        }
        stopIfAnotherAttemptOwnsTheWizard();
        await pushErrorRowsToFailedMeasurements(rejectedRows, fileName);
      }
      stopIfAnotherAttemptOwnsTheWizard();
    },
    [pushErrorRowsToFailedMeasurements, getRequiredUploadSessionId, sendManualHeartbeat, markFatalUploadError, isMountedRef, currentCensusID]
  );

  const estimateChunkCount = useCallback(
    (file: File): number => (uploadsWholeFileInOneRequest(uploadForm) ? 1 : Math.max(1, Math.ceil(file.size / chunkSize))),
    [chunkSize, uploadForm]
  );

  // Unified ETA calculator for overall progress (0-100%)
  // Uses lower alpha for smoother estimates across all stages
  const unifiedETACalculator = useRef<ETACalculator>(new ETACalculator(0.15, 2));
  const [unifiedETA, setUnifiedETA] = useState<string>('Calculating...');

  // Calculate overall progress percentage (0-100) for unified progress bar and ETA calculation
  const calculateOverallProgressValue = useCallback((): number => {
    if (uploadForm !== 'measurements') {
      return totalOperations > 0 ? (completedOperations / totalOperations) * 100 : 0;
    }

    const uploadWeight = 0.4;
    const processingWeight = 0.5;
    const verificationWeight = 0.1;
    let progress = 0;

    if (totalChunks > 0) {
      const uploadProgress = (completedChunks / totalChunks) * 100;
      progress += uploaded ? uploadWeight * 100 : uploadWeight * uploadProgress;
    }

    if (uploaded && totalBatches > 0) {
      const batchProgress = (processedChunks / totalBatches) * 100;
      progress += processed ? processingWeight * 100 : processingWeight * batchProgress;
    }

    if (isVerifying && totalVerificationSteps > 0) {
      progress += verificationWeight * (verificationStep / totalVerificationSteps) * 100;
    } else if (processed) {
      progress += verificationWeight * 100;
    }

    return Math.min(progress, 100);
  }, [
    uploadForm,
    totalOperations,
    completedOperations,
    totalChunks,
    completedChunks,
    uploaded,
    totalBatches,
    processedChunks,
    processed,
    isVerifying,
    totalVerificationSteps,
    verificationStep
  ]);

  // Reset unified ETA calculator when starting fresh
  useEffect(() => {
    if (!uploaded && completedChunks === 0 && totalChunks > 0) {
      unifiedETACalculator.current.reset();
      setUnifiedETA('Calculating...');
    }
  }, [uploaded, completedChunks, totalChunks]);

  // Calculate unified ETA based on overall progress

  // omitted: its underlying values (completedChunks, processedChunks, verificationStep, etc.) are already
  // listed, and including the callback itself causes an infinite re-render loop because useCallback recreates
  // the reference whenever any of its 12 deps change, triggering this effect, which calls setUnifiedETA,
  // which re-renders, which may recreate the callback again.
  useEffect(() => {
    if (uploadForm === 'measurements' && !processed) {
      const currentProgress = calculateOverallProgressValue();

      if (currentProgress > 0 && currentProgress < 100) {
        const etaMs = unifiedETACalculator.current.update(currentProgress, 100);

        if (etaMs === null) {
          setUnifiedETA('Calculating...');
        } else {
          setUnifiedETA(formatTimeRemaining(etaMs));
        }
      } else if (currentProgress >= 100) {
        setUnifiedETA('Complete');
      }
    }
  }, [uploadForm, processed, completedChunks, processedChunks, verificationStep, uploaded, totalChunks, totalBatches, isVerifying, totalVerificationSteps]);

  const uploadToSql = useCallback(
    async (
      fileData: FileCollectionRowSet | null,
      fileName: string,
      batchID: string | undefined,
      firstRowOrdinal: number | null,
      rawPayload?: { rawRows: FileRow[]; csvHeaders: string[]; mapping: ColumnMapping | null; delimiter: string },
      /**
       * This chunk's own 1-based position within the file (PapaParse's
       * `actualChunkCount` at the moment this chunk was parsed, #507) — sent
       * so the server's chunk identity (sqlpacketload/route.ts) is a true
       * positional key rather than a content hash, which collapses two
       * byte-identical chunks at different positions into one. Captured once
       * by the caller before any retry, so every retry of this exact chunk
       * resends the SAME value.
       */
      chunkSequence?: number
    ) => {
      if (!isMountedRef.current) {
        throw createAbortError(`Upload cancelled before starting ${fileName}`);
      }

      const maxRetries = UPLOAD_REQUEST_MAX_RETRIES;
      const operationId = `${fileName}-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;

      // Track this operation (once for all retries)
      activeOperations.current.add(operationId);
      ailogger.info(`Starting upload operation ${operationId} for ${fileName} (${activeOperations.current.size} active operations)`);

      // Use iterative retry loop instead of recursion to prevent stack overflow
      for (let retryCount = 0; retryCount <= maxRetries; retryCount++) {
        try {
          if (!isMountedRef.current) {
            throw createAbortError(`Upload cancelled before retrying ${fileName}`);
          }

          const response = await fetchWithTimeout(
            `/api/sqlpacketload`,
            {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'x-upload-session-id': getRequiredUploadSessionId()
              },
              body: JSON.stringify(
                rawPayload
                  ? {
                      schema,
                      formType: uploadForm,
                      quadratOverlapAcknowledgment: uploadForm === FormType.quadrats ? quadratOverlapAcknowledgment : undefined,
                      sourceFormat: sourceFormat ?? SourceFormat.csv,
                      uploadMode,
                      fileName,
                      plot: currentPlot,
                      census: currentCensus,
                      user: session?.user?.name ?? null,
                      rawRows: rawPayload.rawRows,
                      csvHeaders: rawPayload.csvHeaders,
                      mapping: rawPayload.mapping,
                      delimiter: rawPayload.delimiter,
                      ...(batchID ? { batchID } : {}),
                      ...(firstRowOrdinal !== null ? { firstRowOrdinal } : {}),
                      ...(chunkSequence !== undefined ? { chunkSequence } : {})
                    }
                  : {
                      schema,
                      formType: uploadForm,
                      quadratOverlapAcknowledgment: uploadForm === FormType.quadrats ? quadratOverlapAcknowledgment : undefined,
                      sourceFormat: sourceFormat ?? SourceFormat.csv,
                      uploadMode,
                      fileName,
                      plot: currentPlot,
                      census: currentCensus,
                      user: session?.user?.name ?? null,
                      fileRowSet: fileData?.[fileName] ?? {},
                      ...(batchID ? { batchID } : {}),
                      ...(firstRowOrdinal !== null ? { firstRowOrdinal } : {}),
                      ...(chunkSequence !== undefined ? { chunkSequence } : {})
                    }
              )
            },
            300000,
            true
          ); // 5 minute timeout for large batches; the body is read inside so a connection dropped mid-answer is caught here

          if (!response.ok) {
            // Enhanced error handling for different HTTP status codes
            if (response.status >= 500) {
              throw new Error(`Server error (${response.status}): The server is experiencing issues. This may be temporary.`);
            } else if (response.status === 429) {
              throw new Error(`Rate limit exceeded (${response.status}): Too many requests. Please wait before retrying.`);
            } else if (response.status >= 400) {
              throw await buildClientResponseError(response, `uploading ${fileName}`);
            } else {
              throw new Error(`API returned status ${response.status}`);
            }
          }

          try {
            const data = await response.json();
            // Failing rows are now handled via enhanced error reporting in error rows
            if (data.failingRows) {
              ailogger.info(`Received ${data.failingRows.length} failing rows for ${fileName}`);
            }

            // CRITICAL: Check for data integrity warnings (silent row drops from INSERT IGNORE)
            if (data.dataIntegrityWarning) {
              ailogger.error(
                `DATA INTEGRITY WARNING for ${fileName} (batchID: ${data.batchID}): ` +
                  `Expected ${data.expectedCount} rows, only ${data.insertedCount} were inserted. ` +
                  `${data.droppedCount} row(s) were dropped and moved to failedmeasurements.`
              );
            }

            // Check if the server indicates transaction completion
            if (data.transactionCompleted) {
              ailogger.info(
                `Server confirmed transaction completion for ${fileName} (batchID: ${data.batchID || 'N/A'})` +
                  (data.dataIntegrityWarning ? ` - WARNING: ${data.droppedCount} rows dropped` : '')
              );
            }

            // Mark operation as complete
            activeOperations.current.delete(operationId);
            ailogger.info(`Completed upload operation ${operationId} for ${fileName} (${activeOperations.current.size} remaining operations)`);

            // Notify waiting processes if all operations are complete
            if (activeOperations.current.size === 0) {
              operationCompletionCallbacks.current.forEach(callback => callback());
              operationCompletionCallbacks.current = [];
            }

            return data;
          } catch (e: unknown) {
            const message = e instanceof Error ? e.message : String(e);
            ailogger.error('Error parsing response data:', e instanceof Error ? e : new Error(message));
            throw new Error(`Failed to parse server response: ${message}`);
          }
        } catch (error: unknown) {
          const errorObj = error instanceof Error ? error : new Error(String(error));
          const errorMessage = errorObj.message;

          if (errorObj.name === 'AbortError') {
            activeOperations.current.delete(operationId);
            if (activeOperations.current.size === 0) {
              operationCompletionCallbacks.current.forEach(callback => callback());
              operationCompletionCallbacks.current = [];
            }
            throw errorObj;
          }

          ailogger.error(`Upload attempt ${retryCount + 1}/${maxRetries + 1} failed for ${fileName}: ${errorMessage}`, errorObj);
          const isRetriableServerError = /^Server error 5\d{2}:/i.test(errorMessage) || errorMessage.includes('Server error (5');

          // Determine if we should retry based on error type
          const shouldRetry =
            retryCount < maxRetries &&
            !(errorObj instanceof UploadRefusedError) &&
            (isRetriableServerError ||
              errorObj instanceof UploadConnectionLostError ||
              errorMessage.includes('Rate limit exceeded') ||
              errorMessage.includes('timeout') ||
              errorMessage.includes('ECONNRESET') ||
              errorMessage.includes('PROTOCOL_CONNECTION_LOST'));

          if (shouldRetry) {
            const delay = uploadRetryDelayMs(retryCount);
            ailogger.info(`Retrying upload for ${fileName} in ${delay.toFixed(0)}ms... (attempt ${retryCount + 2}/${maxRetries + 1})`);
            await new Promise(resolve => setTimeout(resolve, delay));
            // Continue to next iteration of retry loop
          } else {
            ailogger.error(`Upload failed permanently for ${fileName} after ${retryCount + 1} attempts:`, errorObj);

            // Mark operation as complete even on failure to prevent hanging
            activeOperations.current.delete(operationId);
            ailogger.info(`Failed upload operation ${operationId} marked complete (${activeOperations.current.size} remaining operations)`);

            // Notify waiting processes if all operations are complete
            if (activeOperations.current.size === 0) {
              operationCompletionCallbacks.current.forEach(callback => callback());
              operationCompletionCallbacks.current = [];
            }

            throw errorObj instanceof UploadConnectionLostError
              ? new UploadConnectionLostError(uploadConnectionLostMessage(`uploading ${fileName}`), { cause: errorObj })
              : errorObj;
          }
        }
      }

      // If we reach here, all retries failed but error wasn't thrown (shouldn't happen)
      throw new Error(`Upload failed for ${fileName} after ${maxRetries + 1} attempts`);
    },
    [
      uploadForm,
      sourceFormat,
      uploadMode,
      currentPlot,
      currentCensus,
      session,
      schema,
      quadratOverlapAcknowledgment,
      fetchWithTimeout,
      getRequiredUploadSessionId,
      isMountedRef,
      buildClientResponseError
    ]
  );

  const submitArcgisImportSession = useCallback(
    async (file: File) => {
      if (!arcgisImportSession) {
        throw new Error(`ArcGIS submit failed: no import session found for ${file.name}. Re-run the pre-flight step.`);
      }
      if (arcgisImportSession.fileName !== file.name) {
        throw new Error(`ArcGIS submit failed: import session file ${arcgisImportSession.fileName} does not match selected file ${file.name}.`);
      }
      if (arcgisImportSession.rowCount <= 0) {
        throw new Error(`ArcGIS submit failed: import session ${arcgisImportSession.importSessionId} contains no rows.`);
      }
      // Seed expected-row-count maps so the post-upload verification block and session
      // reconciliation cover ArcGIS uploads the same way they cover Papa-parsed CSV uploads.
      const stagedRowCount = arcgisImportSession.rowCount;
      expectedRowCounts.current.set(file.name, stagedRowCount);
      expectedTemporaryRowCounts.current.set(file.name, stagedRowCount);

      const response = await fetchWithTimeout(
        `/api/arcgis/commit`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-upload-session-id': getRequiredUploadSessionId() },
          body: JSON.stringify({
            schema,
            plotID: currentPlot?.plotID,
            censusID: currentCensus?.dateRanges?.[0]?.censusID,
            importSessionId: arcgisImportSession.importSessionId,
            fileName: file.name,
            uploadMode
          })
        },
        300000
      );
      if (!response.ok) {
        throw await buildClientResponseError(response, `committing ArcGIS import for ${file.name}`);
      }
      const payload = (await response.json()) as { rowCount?: number; alreadyCommitted?: boolean; batchID?: string };
      // The server derives the commit's batch from the import session (#561) and refuses any other batch a page sends,
      // so verification and ingestion must use the batch it returns.
      if (typeof payload.batchID !== 'string' || payload.batchID.length === 0) {
        throw new Error(`ArcGIS commit for ${file.name} returned no batch ID. Reload the page and run the import again.`);
      }
      measurementBatchIDs.current.set(file.name, payload.batchID);
      const committedTemporaryRows = Number.isFinite(Number(payload.rowCount)) ? Number(payload.rowCount) : stagedRowCount;
      expectedTemporaryRowCounts.current.set(file.name, committedTemporaryRows);
      // Rows the commit dropped (INSERT IGNORE duplicates) were persisted by the server as
      // unresolved failure rows inside the same transaction — a successful commit means they
      // are durably accounted for, and the final reconciliation verdict still checks the
      // actual DB counts. Record them so the rejected-row accounting check accepts the file.
      const serverAccountedRejections = stagedRowCount - committedTemporaryRows;
      if (serverAccountedRejections > 0) {
        serverAccountedRejectedRowCounts.current.set(file.name, serverAccountedRejections);
        ailogger.info(`ArcGIS commit for ${file.name}: ${serverAccountedRejections} dropped row(s) persisted server-side as unresolved failures.`);
      }
      if (payload.alreadyCommitted) {
        ailogger.info(`ArcGIS import session ${arcgisImportSession.importSessionId} was already committed; continuing idempotently.`);
      }
      if (isMountedRef.current) setCompletedChunks(prev => prev + 1);
    },
    [
      arcgisImportSession,
      schema,
      currentPlot,
      currentCensus,
      uploadMode,
      fetchWithTimeout,
      getRequiredUploadSessionId,
      buildClientResponseError,
      isMountedRef,
      setCompletedChunks
    ]
  );

  const parseFileInChunks = useCallback(
    async (file: File, delimiter: string, estimatedChunkCount: number, fileBatchID: string | undefined, onCommitted: () => void) => {
      queue.clear();
      if (sourceFormat === SourceFormat.arcgis_xlsx) {
        await submitArcgisImportSession(file);
        if (uploadMode === UploadMode.CLEAN_REUPLOAD) onCommitted();
        return;
      }
      const expectedHeaders = getTableHeaders(uploadForm!, currentPlot?.usesSubquadrats ?? false);
      const requiredHeaders = RequiredTableHeadersByFormType[uploadForm!];
      const parsingInvalidRows: FileRow[] = [];
      const parsingDiagnostics = {
        extraColumnRows: 0,
        extraColumnSample: null as string | null,
        invalidDateCount: 0,
        invalidDateSamples: new Set<string>(),
        mappingFallbackReason: undefined as string | undefined
      };
      let csvHeaders: string[] | null = null;

      if (!expectedHeaders || !requiredHeaders) {
        ailogger.error(`No headers defined for form type: ${uploadForm}`);
        if (isMountedRef.current) {
          setReviewState(ReviewStates.FILE_MISMATCH_ERROR);
        }
        return;
      }

      // Read the header row up front, outside the delimiter-validation try/catch below, so a
      // failed read cannot be swallowed and silently downgrade a confirmed mapping to legacy
      // header heuristics. For mapping-required uploads a failed read aborts the whole upload.
      const mappingRequired = uploadForm === FormType.measurements && uploadMode !== UploadMode.REVISIONS;
      try {
        csvHeaders = await extractCsvHeaderRow(file, delimiter);
      } catch (headerReadError) {
        const err = headerReadError instanceof Error ? headerReadError : new Error(String(headerReadError));
        if (mappingRequired) {
          throw markFatalUploadError(
            new Error(
              `Could not read the header row of ${file.name} (${err.message}); upload blocked because the column mapping cannot be verified against the file.`
            )
          );
        }
        ailogger.warn(`Header extraction failed for ${file.name}; continuing with legacy header handling.`, err);
      }

      // Validate delimiter and headers before parsing
      try {
        const validation = await validateDelimiter(
          file,
          delimiter,
          expectedHeaders.map(h => h.label)
        );
        if (!validation.isValid) {
          ailogger.warn(
            `Delimiter validation issues for file ${file.name}:`,
            validation.issues.map(i => i.message)
          );
          // Log issues but continue parsing - user may have non-standard format that still works
        }

        // Enhanced header validation with mapping feedback. Headers come from the same
        // Papa-based extractor that seeded the mapping UI, so the mapping plan and the
        // upload's Papa.parse agree on header identity by construction.
        if (csvHeaders && validation.preview && validation.preview.length > 0) {
          const requiredHeaderLabels = requiredHeaders.map(h => h.label);
          const mappingResults: string[] = [];
          const missingRequired: string[] = [];

          // Check which required headers can be mapped
          for (const requiredHeader of requiredHeaderLabels) {
            const normalizedRequired = requiredHeader.toLowerCase().replace(/[_\s-]/g, '');
            const found = csvHeaders.some(csvHeader => {
              const normalizedCsv = csvHeader.toLowerCase().replace(/[_\s-]/g, '');
              return normalizedCsv === normalizedRequired || normalizedCsv.includes(normalizedRequired) || normalizedRequired.includes(normalizedCsv);
            });

            if (found) {
              mappingResults.push(`✓ ${requiredHeader}`);
            } else {
              missingRequired.push(requiredHeader);
              mappingResults.push(`✗ ${requiredHeader} (not found)`);
            }
          }

          ailogger.info(`Header mapping preview for ${file.name}:`, mappingResults);

          if (missingRequired.length > 0) {
            ailogger.warn(`Missing required headers in ${file.name}: ${missingRequired.join(', ')}`);
            ailogger.info(`Available headers: ${csvHeaders.join(', ')}`);
            // Don't fail here - let the processing continue and handle missing fields during validation
          } else {
            ailogger.info(`All required headers found in ${file.name} - proceeding with enhanced parsing`);
          }
        }
      } catch (error) {
        ailogger.error(`Error validating delimiter for file ${file.name}:`, error instanceof Error ? error : new Error(String(error)));
      }

      // Non-measurements forms and revision uploads only. The measurements flow resolves headers
      // through lib/column-mapping/resolution (seeded mapping when the user confirmed none). The
      // legacy fallback (makeLegacyCsvHeaderKey) scopes the CSV_ALIASES source of truth to the form:
      // measurements (incl. revisions) alias; other forms identity-normalize so a taxonomy `species`
      // column is not hijacked into `spcode`.
      const mappingFlowActive = mappingRequired && csvHeaders !== null && csvHeaders.length > 0;
      // When the mapping flow is active the server is the single authority over how columns are
      // keyed: the client ships raw rows and the server resolves/keys/validates them. Legacy
      // (non-measurements / revisions) uploads keep keying locally below.
      const serverResolves = mappingFlowActive;
      const headerPlan = mappingFlowActive
        ? (() => {
            const chosen = chooseEffectiveCsvMapping(columnMappings?.[file.name], csvHeaders!);
            const clause = chosen.reasonCode ? CSV_MAPPING_REJECTION_SENTENCE[chosen.reasonCode] : undefined;
            if (clause) {
              parsingDiagnostics.mappingFallbackReason = clause;
              const userWarning = `${file.name}: ${clause}, so its columns were matched automatically from the file's headers instead.`;
              if (isMountedRef.current) {
                // Deduplicate so a restarted upload attempt does not repeat the same notice.
                setMappingWarnings(prev => (prev.includes(userWarning) ? prev : [...prev, userWarning]));
              }
            }
            return resolveHeaders(csvHeaders!, chosen.mapping, aliasesFor(SourceFormat.csv), CSV_RESOLVE_OPTIONS);
          })()
        : null;
      // On the server-resolved path we send raw headers + raw string values so the server is
      // authoritative over keying; Papa treats `undefined` transforms as identity.
      const transformHeader = serverResolves ? undefined : headerPlan ? transformHeaderFromPlan(headerPlan) : makeLegacyCsvHeaderKey(uploadForm as FormType);

      // Per-cell transform delegates to the shared pure function. The shared function returns the
      // original string when a measurement date fails to parse; detect that here to preserve the
      // invalid-date diagnostics the inline transform used to record.
      const transform = serverResolves
        ? undefined
        : (value: string, field: string) => {
            const transformed = transformMeasurementValue(value, field, uploadForm as FormType) as string;
            if (uploadForm === FormType.measurements && field === 'date' && transformed === value && value !== 'NA' && value !== 'NULL' && value !== '') {
              parsingDiagnostics.invalidDateCount += 1;
              if (parsingDiagnostics.invalidDateSamples.size < 3) {
                parsingDiagnostics.invalidDateSamples.add(value);
              }
            }
            return transformed;
          };

      let totalRows = 0;
      let actualChunkCount = 0;
      // Server-resolved path bookkeeping: the server returns the rows it rejected, so the client
      // tracks that count for row-reconciliation instead of computing invalid rows locally.
      let serverFailingRowsCount = 0;
      let serverCsvHeaders: string[] = csvHeaders ?? [];
      let firstChunkUploadError: Error | null = null;
      let chunkProcessingError: Error | null = null;
      const chunkTasks = new Set<Promise<void>>();
      const queuePauseThreshold = Math.max(connectionLimit * 2, 1);
      const queueWaitTimeoutMs = 300000; // Match fetch timeout so slow chunk uploads do not abort parsing prematurely.

      await new Promise<void>((resolve, reject) => {
        Papa.parse<FileRow>(file, {
          delimiter: delimiter,
          header: true,
          // 'greedy' also drops rows that are blank only after trimming -- delimiter-only
          // padding (",,,"), whitespace-only lines, or quoted-empty cells ('""',"") -- which
          // Papa's boolean `true` mode does not. Measurement padding must be skipped here, before
          // staging, so a blank chunk never trips the staging guard (issue #504). Other form types
          // keep the original boolean behavior, unchanged.
          skipEmptyLines: uploadForm === FormType.measurements ? 'greedy' : true,
          // Reference files commit together, including duplicate-code validation and quadrat
          // overlap acknowledgment. Session-scoped replacement preserves earlier files.
          // A chunk size past the file size makes Papa emit exactly one chunk.
          chunkSize: uploadsWholeFileInOneRequest(uploadForm) ? Math.max(file.size + 1, chunkSize) : chunkSize,
          transformHeader,
          transform,
          chunk(results: ParseResult<FileRow>, parser) {
            actualChunkCount += 1;
            // Counts data rows as Papa delivers them (header excluded, empty lines skipped); chunks arrive in file order.
            const chunkFirstRowOrdinal = uploadForm === FormType.measurements ? totalRows : null;
            // Captured synchronously, at this chunk's own callback invocation,
            // so the async work queued below (which runs later, interleaved
            // with other chunks) still reports THIS chunk's own 1-based
            // position rather than whatever actualChunkCount has climbed to
            // by the time the queued task runs (#507).
            const chunkSequence = actualChunkCount;
            totalRows += results.data.length;
            const rowLimitError = uploadsWholeFileInOneRequest(uploadForm) ? referenceUploadRowLimitError(totalRows) : null;
            if (rowLimitError) {
              chunkProcessingError = new Error(`${file.name}: ${rowLimitError}`);
              markFatalUploadError(chunkProcessingError);
              parser.abort();
              return;
            }
            if (serverResolves && actualChunkCount === 1) {
              // Capture the parsed header row once so every chunk ships the same authoritative
              // header list to the server. Fall back to the up-front extracted headers.
              serverCsvHeaders = Array.isArray(results.meta.fields) ? results.meta.fields : (csvHeaders ?? []);
            }
            // The mapping plan + signature were validated against the up-front extracted header basis
            // (csvHeaders, read with Papa header:false). The server keys rows against THIS chunk's
            // header:true fields (serverCsvHeaders), which RENAMES duplicate headers (dbh,dbh ->
            // dbh,dbh_1). If the two bases diverge at any position the client validated a mapping the
            // server cannot reproduce, so duplicate/renamed columns would be keyed differently than the
            // user reviewed. Abort rather than upload a misaligned file.
            if (serverResolves && actualChunkCount === 1 && csvHeaders && !headerBasisMatches(csvHeaders, serverCsvHeaders)) {
              const divergence = new Error(
                `Header basis mismatch for ${file.name}: the column mapping was validated against [${csvHeaders.join(', ')}] ` +
                  `but the upload parser produced [${serverCsvHeaders.join(', ')}]. Duplicate or renamed column headers make the ` +
                  `mapping ambiguous — give each column a unique header and re-review the mapping before uploading.`
              );
              // Mirror the file's fatal-error pattern: record the error, then abort. Papa's
              // parser.abort() synchronously invokes the `complete` callback below, which
              // rejects this upload's Promise with chunkProcessingError — so the error must
              // be recorded BEFORE abort() and no chunk task may be queued for this data.
              markFatalUploadError(divergence);
              if (!chunkProcessingError) {
                chunkProcessingError = divergence;
              }
              parser.abort();
              return;
            }
            const unclosedQuote = unclosedQuoteMessage(results.errors, results.data[results.data.length - 1]);
            if (unclosedQuote) {
              chunkProcessingError = new Error(`${file.name}: ${unclosedQuote}`);
              markFatalUploadError(chunkProcessingError);
              parser.abort();
              return;
            }
            const chunkTask = (async () => {
              try {
                if (!isMountedRef.current) {
                  parser.abort();
                  throw createAbortError(`Parsing cancelled for ${file.name}`);
                }

                if (fatalUploadErrorRef.current) {
                  parser.abort();
                  throw fatalUploadErrorRef.current;
                }

                if (queue.size >= queuePauseThreshold) {
                  ailogger.info(`Queue size ${queue.size} exceeded threshold (${queuePauseThreshold}). Pausing parser.`);
                  parser.pause();
                  // Wait until the queue has room before resuming (with timeout protection)
                  const startTime = Date.now();
                  while (queue.size >= queuePauseThreshold) {
                    if (fatalUploadErrorRef.current) {
                      parser.abort();
                      throw fatalUploadErrorRef.current;
                    }
                    if (shouldTimeoutPausedParser(queue.size, queuePauseThreshold, activeOperations.current.size, Date.now() - startTime, queueWaitTimeoutMs)) {
                      ailogger.error(`Queue wait timeout: queue size ${queue.size} did not drop below ${queuePauseThreshold} within ${queueWaitTimeoutMs}ms`);
                      throw new Error(`Queue processing stalled - timeout after ${queueWaitTimeoutMs}ms`);
                    }
                    await new Promise(resolve => setTimeout(resolve, 100));
                  }
                  parser.resume();
                }

                // Server-resolved (measurements mapping) path: ship the chunk's raw rows untouched
                // and let the server key + validate them. Legacy path keys + validates locally.
                let fileCollectionRowSet: FileCollectionRowSet | null = null;
                if (!serverResolves) {
                  const validRows: FileRow[] = [];
                  results.data.forEach(rawRow => {
                    const row = headerPlan ? collapseRowWithPlan(rawRow, headerPlan) : rawRow;
                    const verdict = validateMeasurementRow(row, requiredHeaders, delimiter, uploadForm as FormType);
                    if (verdict.hasExtraColumns) {
                      // Extra columns are common when re-uploading exported data with reference
                      // columns like stemID, treeID, or errors. Track once per file, not per row.
                      parsingDiagnostics.extraColumnRows += 1;
                      if (!parsingDiagnostics.extraColumnSample) {
                        parsingDiagnostics.extraColumnSample = JSON.stringify(row['__parsed_extra']);
                      }
                    }
                    if (verdict.valid) {
                      validRows.push(row);
                    } else {
                      parsingInvalidRows.push({
                        ...row,
                        failureReason: verdict.failureReason ?? null,
                        ...(verdict.hasExtraColumns ? { excessData: row['__parsed_extra'] } : {})
                      });
                    }
                  });

                  if (validRows.length === 0) {
                    // Increment completedChunks even if there is nothing to upload.
                    setCompletedChunks(prev => prev + 1);
                    parser.resume();
                    return;
                  }

                  const fileRowSet: FileRowSet = {};
                  validRows.forEach(row => {
                    const rowId = `row-${v4()}`;
                    fileRowSet[rowId] = row;
                  });

                  fileCollectionRowSet = {
                    [file.name]: fileRowSet
                  };
                } else if (results.data.length === 0) {
                  // Nothing parsed in this chunk; mirror the legacy empty-chunk short-circuit.
                  setCompletedChunks(prev => prev + 1);
                  parser.resume();
                  return;
                }

                const rawChunkRows = results.data;

                queue.add(async () => {
                  if (!isMountedRef.current) {
                    return;
                  }

                  if (fatalUploadErrorRef.current) {
                    return;
                  }

                  try {
                    if (serverResolves) {
                      const data = await uploadToSql(
                        null,
                        file.name,
                        fileBatchID,
                        chunkFirstRowOrdinal,
                        {
                          rawRows: rawChunkRows,
                          csvHeaders: serverCsvHeaders,
                          mapping: columnMappings?.[file.name] ?? null,
                          delimiter
                        },
                        chunkSequence
                      );
                      if (data?.failingRows?.length) {
                        serverFailingRowsCount += data.failingRows.length;
                        heldRejectedRows.current.push({ fileName: file.name, rejectedRows: data.failingRows, stagedInCensusID: currentCensusID });
                      }
                      const ignoredColumnCount = Number(data?.mappingDiagnostics?.ignoredColumnCount ?? 0);
                      if (ignoredColumnCount > 0 && isMountedRef.current) {
                        const warning = `${file.name}: ${ignoredColumnCount} unmatched column(s) were ignored by the active column mapping and were not ingested.`;
                        setMappingWarnings(prev => (prev.includes(warning) ? prev : [...prev, warning]));
                      }
                    } else {
                      const data = await uploadToSql(fileCollectionRowSet, file.name, fileBatchID, chunkFirstRowOrdinal, undefined, chunkSequence);
                      if (uploadsWholeFileInOneRequest(uploadForm) && data.transactionCompleted && (data.insertedCount !== 0 || data.updatedCount !== 0)) {
                        onCommitted();
                      }
                    }
                  } catch (error: unknown) {
                    const errorObj = error instanceof Error ? error : new Error(String(error));
                    if (errorObj.name === 'AbortError') {
                      return;
                    }
                    const fatalError = abortChunkProcessingAfterPermanentUploadFailure(errorObj, {
                      clearQueue: () => queue.clear(),
                      abortParser: () => parser.abort(),
                      markFatalUploadError
                    });
                    ailogger.error(`Chunk upload failed for ${file.name}:`, errorObj);
                    if (!firstChunkUploadError) {
                      firstChunkUploadError = fatalError;
                    }
                  } finally {
                    // Always increment completed chunks to ensure progress updates
                    // Check isMountedRef to prevent state updates after unmount
                    if (isMountedRef.current) {
                      setCompletedChunks(prev => prev + 1);
                    }
                  }
                });
              } catch (err: unknown) {
                const errObj = err instanceof Error ? err : new Error(String(err));
                if (errObj.name === 'AbortError') {
                  return;
                }
                if (isUploadSessionRestartRequiredError(errObj)) {
                  markFatalUploadError(errObj);
                }
                ailogger.error('Error processing chunk:', errObj);
                if (!chunkProcessingError) {
                  chunkProcessingError = fatalUploadErrorRef.current ?? errObj;
                }
                parser.abort();
                throw errObj;
              }
            })();

            chunkTasks.add(chunkTask);
            void chunkTask.finally(() => {
              chunkTasks.delete(chunkTask);
            });
          },
          complete: async () => {
            await Promise.allSettled(Array.from(chunkTasks));
            await queue.onEmpty();
            // Wait for all database operations to complete
            await waitForAllOperationsToComplete();

            if (!isMountedRef.current) {
              resolve();
              return;
            }

            if (chunkProcessingError) {
              reject(chunkProcessingError);
              return;
            }

            if (fatalUploadErrorRef.current) {
              reject(fatalUploadErrorRef.current);
              return;
            }

            if (firstChunkUploadError) {
              reject(firstChunkUploadError);
              return;
            }

            if (actualChunkCount !== estimatedChunkCount && isMountedRef.current) {
              const delta = actualChunkCount - estimatedChunkCount;
              setTotalChunks(prev => Math.max(actualChunkCount, prev + delta));
              ailogger.info(`Adjusted chunk estimate for ${file.name}: estimated ${estimatedChunkCount}, actual ${actualChunkCount}`);
            }

            ailogger.info(`All database operations completed for ${file.name}`);
            if (parsingInvalidRows.length > 0 && uploadForm === FormType.measurements) {
              heldRejectedRows.current.push({ fileName: file.name, rejectedRows: parsingInvalidRows, stagedInCensusID: currentCensusID });
            } else if (parsingInvalidRows.length > 0) {
              ailogger.warn(`Found ${parsingInvalidRows.length} invalid rows from ${file.name}, pushing directly to failedmeasurements table`);
              // Push error rows directly to failedmeasurements table instead of storing in component state.
              // Papa discards this async callback's promise, so a throw here would leave the wrapping
              // Promise unsettled and hang the upload forever — route the failure into reject instead.
              try {
                await pushErrorRowsToFailedMeasurements(parsingInvalidRows, file.name);
              } catch (persistError: unknown) {
                const persistErrObj = persistError instanceof Error ? persistError : new Error(String(persistError));
                ailogger.error(`Rejected-row persistence failed for ${file.name}:`, persistErrObj);
                reject(persistErrObj);
                return;
              }
            }

            if (parsingDiagnostics.extraColumnRows > 0) {
              ailogger.warn(
                `Ignored extra columns in ${parsingDiagnostics.extraColumnRows} row(s) from ${file.name}` +
                  (parsingDiagnostics.extraColumnSample ? `. Example payload: ${parsingDiagnostics.extraColumnSample}` : '')
              );
            }

            if (parsingDiagnostics.invalidDateCount > 0) {
              ailogger.warn(
                `Encountered ${parsingDiagnostics.invalidDateCount} unrecognized date value(s) in ${file.name}` +
                  (parsingDiagnostics.invalidDateSamples.size > 0 ? `. Sample values: ${Array.from(parsingDiagnostics.invalidDateSamples).join(', ')}` : '')
              );
            }

            if (parsingDiagnostics.mappingFallbackReason) {
              ailogger.warn(
                `Saved column mapping for ${file.name} was not used: ${parsingDiagnostics.mappingFallbackReason}; columns were seeded from the file's headers instead.`
              );
            }

            // Store expected row count for end-to-end verification
            expectedRowCounts.current.set(file.name, totalRows);

            // Enhanced processing summary. On the server-resolved path invalid rows are the ones
            // the server rejected (returned in failingRows); on the legacy path they are the rows
            // the client itself rejected during validation.
            const invalidCount = serverResolves ? serverFailingRowsCount : parsingInvalidRows.length;
            const validRowsCount = totalRows - invalidCount;
            expectedTemporaryRowCounts.current.set(file.name, validRowsCount);
            const processingEfficiency = totalRows > 0 ? ((validRowsCount / totalRows) * 100).toFixed(1) : '0';

            ailogger.info(`Enhanced CSV processing completed for ${file.name}:`);
            ailogger.info(`  • Total rows processed: ${totalRows} (stored for verification)`);
            ailogger.info(`  • Valid rows: ${validRowsCount}`);
            ailogger.info(`  • Invalid/rejected rows: ${invalidCount}`);
            ailogger.info(`  • Processing efficiency: ${processingEfficiency}%`);
            ailogger.info(`  • Header mapping: Enhanced (order-independent)`);
            ailogger.info(`  • Date format support: Multi-format enabled`);
            ailogger.info(`  • Coordinate precision: Auto-normalized`);

            resolve();
          },
          error: (err: Error) => {
            ailogger.error('Error parsing file:', err);
            reject(err);
          }
        });
      });
    },
    [
      uploadForm,
      sourceFormat,
      currentPlot?.usesSubquadrats,
      setReviewState,
      queue,
      connectionLimit,
      chunkSize,
      isMountedRef,
      uploadToSql,
      setCompletedChunks,
      setTotalChunks,
      setMappingWarnings,
      pushErrorRowsToFailedMeasurements,
      waitForAllOperationsToComplete,
      markFatalUploadError,
      submitArcgisImportSession,
      columnMappings,
      uploadMode,
      currentCensusID
    ]
  );

  useEffect(() => {
    const hasFiles = acceptedFiles.length > 0;
    const isFreshAttempt = lastPreparedUploadAttemptRef.current !== uploadAttemptKey;
    const isStaleZeroProgress =
      hasFiles &&
      uploadStartedRef.current &&
      !uploaded &&
      !processed &&
      !batchProcessingStartedRef.current &&
      totalChunks === 0 &&
      completedChunks === 0 &&
      processedChunks === 0;

    if (!hasFiles) {
      setUploadOutcome(undefined);
      if (lastPreparedUploadAttemptRef.current || uploadStartedRef.current || batchProcessingStartedRef.current) {
        ailogger.info('Upload queue cleared; resetting upload lifecycle guards');
      }
      lastPreparedUploadAttemptRef.current = '';
      uploadStartedRef.current = false;
      batchProcessingStartedRef.current = false;
      fatalUploadErrorRef.current = null;
      persistedRejectedRowCounts.current.clear();
      heldRejectedRows.current = [];
      filesWithUnconfirmedIngestion.current.clear();
      serverAccountedRejectedRowCounts.current.clear();
      measurementBatchIDs.current.clear();
      return;
    }

    if (isFreshAttempt) {
      setUploadOutcome(undefined);
      lastPreparedUploadAttemptRef.current = uploadAttemptKey;
      uploadStartedRef.current = false;
      batchProcessingStartedRef.current = false;
      fatalUploadErrorRef.current = null;
      expectedRowCounts.current.clear();
      expectedTemporaryRowCounts.current.clear();
      persistedRejectedRowCounts.current.clear();
      heldRejectedRows.current = [];
      filesWithUnconfirmedIngestion.current.clear();
      serverAccountedRejectedRowCounts.current.clear();
      measurementBatchIDs.current.clear();
      setTotalOperations(0);
      setCompletedOperations(0);
      setTotalChunks(0);
      setTotalBatches(0);
      setCompletedChunks(0);
      setProcessedChunks(0);
      setUploaded(false);
      setProcessed(false);
      setIsVerifying(false);
      setVerificationStatus('');
      setVerificationStep(0);
      setTotalVerificationSteps(0);
      // Clear stale mapping notices from a prior attempt so corrected re-uploads do not show
      // warnings that no longer apply to this run.
      setMappingWarnings([]);
      ailogger.info(`Prepared fresh upload attempt: ${uploadAttemptKey}`);
      return;
    }

    if (isStaleZeroProgress && !uploadRunningRef.current) {
      ailogger.warn(`Detected stale upload start guard for ${uploadAttemptKey}; resetting client upload state`);
      uploadStartedRef.current = false;
      batchProcessingStartedRef.current = false;
    }
  }, [acceptedFiles.length, completedChunks, processed, processedChunks, setUploadOutcome, totalChunks, uploadAttemptKey, uploaded]);

  useEffect(() => {
    // Use ref-based mount tracking to survive Fast Refresh during development
    // This ensures async operations can safely check mount state even after HMR
    isMountedRef.current = true;

    let committed = false;
    let uploadFinished = false;
    const scope = { siteSchema: schema, plotID: currentPlot?.plotID, censusID: currentCensus?.dateRanges?.[0]?.censusID };
    function flushUploadChoices() {
      if (!committed) return;
      committed = false;
      let lists: ChoiceList[];
      if (uploadForm === FormType.attributes || uploadForm === FormType.quadrats || uploadForm === FormType.species) lists = [uploadForm];
      else if (uploadForm === FormType.measurements) lists = ['trees', 'stems'];
      else return;
      void invalidateChoices(scope, lists).catch(error => ailogger.error('Upload choices refresh failed:', toError(error)));
    }

    async function runUploads() {
      try {
        // Clear expected row counts from any previous upload
        expectedRowCounts.current.clear();
        expectedTemporaryRowCounts.current.clear();
        persistedRejectedRowCounts.current.clear();
        heldRejectedRows.current = [];
        filesWithUnconfirmedIngestion.current.clear();
        serverAccountedRejectedRowCounts.current.clear();
        if (fatalUploadErrorRef.current) {
          throw fatalUploadErrorRef.current;
        }

        if (acceptedFiles.length === 0) {
          ailogger.error('UploadFireSQL mounted with no accepted files to process');
          setUploadError(new Error('No files are queued for upload. Please reselect the file and try again.'));
          setReviewState(ReviewStates.ERRORS);
          return;
        }

        // Validate required data before proceeding
        if (!currentPlotID || !currentCensusID || !schema || !session?.user?.name) {
          const contextStatus = `plotID: ${currentPlotID ?? 'missing'}, censusID: ${currentCensusID ?? 'missing'}, schema: ${!!schema}, session: ${!!session?.user?.name}`;
          ailogger.error(`Missing required context for upload: ${contextStatus}`);
          setUploadError(new Error('Missing required context. Please ensure a plot and census are selected.'));
          setReviewState(ReviewStates.ERRORS);
          return;
        }

        ailogger.info(`Starting upload bootstrap for ${acceptedFiles.length} file(s) on plot ${currentPlotID}, census ${currentCensusID}`);

        // Create upload session before any chunks are uploaded so every write path can prove scope ownership.
        uploadChoiceScopeRef.current = scope;
        const primaryFileName = acceptedFiles[0]?.name || 'unknown';
        ailogger.info(`Attempting upload session creation for ${primaryFileName}`);
        const createdSessionId = await createSession(primaryFileName, acceptedFiles.length, uploadAttemptKey, uploadMode, uploadForm);
        if (!createdSessionId) {
          throw new Error(`Failed to create upload session for ${primaryFileName}`);
        }
        ailogger.info(`Upload session ${createdSessionId} created for ${acceptedFiles.length} file(s), primary: ${primaryFileName}`);
        await updateState('uploading');

        // Calculate total operations for the UI.
        const totalOps = acceptedFiles.length;
        setTotalOperations(uploadForm === FormType.measurements ? totalOps * 2 : totalOps);

        // Detect delimiters first so the real parser uses the expected format.
        const fileDelimiters: Map<string, string> = new Map();
        const estimatedChunkCounts: Map<string, number> = new Map();

        // Step 1: Detect delimiters for all files
        for (const file of acceptedFiles) {
          let delimiter: string;

          if (sourceFormat === SourceFormat.arcgis_xlsx) {
            delimiter = '';
            ailogger.info(`File ${file.name}: Skipping delimiter detection for ArcGIS workbook upload`);
          } else if (selectedDelimiters[file.name]) {
            delimiter = selectedDelimiters[file.name];
            ailogger.info(`File ${file.name}: Using user-selected delimiter "${delimiter}"`);
          } else {
            // Enhanced delimiter detection for files without user selection
            try {
              const detectionResult = await detectDelimiter(file as File);
              delimiter = detectionResult.delimiter;

              ailogger.info(
                `File ${file.name}: Auto-detected delimiter "${delimiter}" with ${detectionResult.confidence.toFixed(1)}% confidence (${detectionResult.sampleRows} sample rows, avg ${detectionResult.avgColumnsPerRow.toFixed(1)} columns per row)`
              );

              // Fall back to extension-based detection if confidence is very low
              if (detectionResult.confidence < 30) {
                const extensionDelimiter = file.name.endsWith('.csv') ? ',' : '\t';
                ailogger.warn(`Low confidence delimiter detection for ${file.name}. Falling back to extension-based delimiter: "${extensionDelimiter}"`);
                delimiter = extensionDelimiter;
              }
            } catch (error) {
              // Fallback to original logic if detection fails
              ailogger.error(`Delimiter detection failed for ${file.name}:`, error instanceof Error ? error : new Error(String(error)));
              delimiter = file.name.endsWith('.csv') ? ',' : '\t';
            }
          }

          fileDelimiters.set(file.name, delimiter);
        }

        // Step 2: Estimate chunk counts from file size. The real parser adjusts
        // the total if PapaParse produces a different number of chunks.
        for (const file of acceptedFiles) {
          let estimatedCount: number;
          if (sourceFormat === SourceFormat.arcgis_xlsx) {
            if (!arcgisImportSession || arcgisImportSession.fileName !== file.name || arcgisImportSession.rowCount <= 0) {
              throw new Error(`ArcGIS upload is missing a valid pre-flight import session for ${file.name}`);
            }
            estimatedCount = 1;
            ailogger.info(`File ${file.name}: Estimated ${estimatedCount} commit step from ${arcgisImportSession.rowCount} staged ArcGIS row(s)`);
          } else {
            estimatedCount = estimateChunkCount(file as File);
            ailogger.info(`File ${file.name}: Estimated ${estimatedCount} chunk(s) from ${file.size} bytes`);
          }
          estimatedChunkCounts.set(file.name, estimatedCount);
          setTotalChunks(prev => prev + estimatedCount);
        }

        // Step 3: Parse files using the detected delimiters
        // For measurement uploads, generate one BatchID per file so all chunks share
        // the same batch. This lets bulkingestionprocess run once per file instead of
        // once per chunk, eliminating redundant setup/teardown overhead.
        for (const file of acceptedFiles) {
          const delimiter = fileDelimiters.get(file.name)!;
          const estimatedCount = estimatedChunkCounts.get(file.name) ?? 1;
          const fileBatchID = uploadForm === FormType.measurements ? generateShortBatchID() : undefined;
          if (fileBatchID) {
            measurementBatchIDs.current.set(file.name, fileBatchID);
            ailogger.info(`File ${file.name}: Using consolidated BatchID ${fileBatchID} for all chunks`);
          }
          await parseFileInChunks(file as File, delimiter, estimatedCount, fileBatchID, () => {
            committed = true;
            if (uploadFinished) flushUploadChoices();
          });
          setCompletedOperations(prev => prev + 1);
        }
        flushUploadChoices();
        await queue.onEmpty();
        // Critical: Wait for all database operations to complete before marking as uploaded
        await waitForAllOperationsToComplete();

        if (fatalUploadErrorRef.current) {
          throw fatalUploadErrorRef.current;
        }

        // Start upload verification process with UI feedback
        if (isMountedRef.current) {
          setIsVerifying(true);
          setTotalVerificationSteps(acceptedFiles.length + 1); // Files + final sync check
          setVerificationStep(0);
          setVerificationStatus('Preparing upload verification...');
        }

        // Additional verification: Check that data was actually inserted into the database
        // Only applies to measurements — fixed-data uploads (attributes, quadrats, species, personnel)
        // go directly to their target tables, not through temporarymeasurements.
        try {
          if (uploadForm === 'measurements') {
            if (isMountedRef.current) {
              setVerificationStatus('Verifying uploaded data integrity...');
            }

            for (let i = 0; i < acceptedFiles.length; i++) {
              const file = acceptedFiles[i];
              const expectedUploadedRows = expectedTemporaryRowCounts.current.get(file.name) || 0;
              const fileBatchID = measurementBatchIDs.current.get(file.name) || null;
              if (isMountedRef.current) {
                setVerificationStep(i + 1);
                setVerificationStatus(`Verifying file ${i + 1} of ${acceptedFiles.length}: ${file.name}...`);
              }

              if (expectedUploadedRows === 0) {
                ailogger.info(`Skipping temporary row verification for ${file.name}: no valid rows were expected to reach temporarymeasurements`);
                continue;
              }

              const verifyUploadUrl = `/api/verifyupload?schema=${schema}&fileName=${encodeURIComponent(file.name)}${fileBatchID ? `&batchID=${encodeURIComponent(fileBatchID)}` : ''}&plotID=${currentPlotID}&censusID=${currentCensusID}`;
              const verificationResponse = await sendWithTransientRetry(
                async () => {
                  const response = await fetch(verifyUploadUrl);
                  if (response.ok) await response.clone().arrayBuffer();
                  return response;
                },
                { canContinue: () => isMountedRef.current, connectionLostMessage: uploadConnectionLostMessage(`checking the stored rows of ${file.name}`) }
              );
              if (!verificationResponse.ok) {
                throw new Error(`Upload verification failed for ${file.name}: ${verificationResponse.status}`);
              }
              const verificationData = await verificationResponse.json();
              if (verificationData.count !== expectedUploadedRows) {
                throw new Error(
                  `Upload verification failed for ${file.name}${fileBatchID ? ` (${fileBatchID})` : ''}: expected ${expectedUploadedRows} row(s) in temporarymeasurements, found ${verificationData.count}`
                );
              }
              ailogger.info(
                `Verified ${verificationData.count}/${expectedUploadedRows} row(s) uploaded for ${file.name}${fileBatchID ? ` (${fileBatchID})` : ''}`
              );
            }
          } else {
            ailogger.info(`Skipping temporarymeasurements verification for fixed-data upload (${uploadForm})`);
          }

          if (isMountedRef.current) {
            setVerificationStep(acceptedFiles.length + 1);
            setVerificationStatus('Upload verification completed successfully');
          }
          ailogger.info('All upload operations and database transactions verified successfully');
        } catch (verificationError: unknown) {
          const message = verificationError instanceof Error ? verificationError.message : String(verificationError);
          if (isMountedRef.current) {
            setVerificationStatus(`Upload verification failed: ${message}`);
          }
          ailogger.error(`Upload verification failed: ${message}`);
          throw verificationError instanceof Error ? verificationError : new Error(message);
        }

        if (isMountedRef.current) {
          setIsVerifying(false);
        }

        if (isMountedRef.current) {
          ailogger.info('Setting uploaded to true - processing should begin');
          await updateState('uploaded');
          setUploaded(true);
        } else {
          ailogger.warn('Component unmounted before upload could complete');
        }
      } catch (error: unknown) {
        const errorObj = error instanceof Error ? error : new Error(String(error));
        if (errorObj.name === 'AbortError') {
          ailogger.info(`Upload bootstrap aborted for ${uploadAttemptKey}`);
          return;
        }
        if (!isUploadSessionRestartRequiredError(errorObj)) {
          ailogger.error('Upload error:', errorObj);
        }
        throw errorObj;
      }
    }

    // Only run uploads once using ref.  Start synchronously (not via setTimeout)
    // so the cleanup function cannot cancel the upload before it begins.  The
    // guard useEffect resets several state variables on fresh attempts, and each
    // setState triggers a re-render that runs this cleanup.  A setTimeout(fn, 0)
    // is always cleared before it fires in that scenario, leaving the upload
    // permanently stuck at 0%.
    if (acceptedFiles.length > 0 && !uploadStartedRef.current && !uploadRunningRef.current && !uploaded && !processed) {
      ailogger.info(`Starting runUploads for attempt ${uploadAttemptKey}`);
      uploadStartedRef.current = true;
      uploadRunningRef.current = true;
      runUploads()
        .finally(() => {
          uploadFinished = true;
          flushUploadChoices();
        })
        .then(() => {
          uploadRunningRef.current = false;
        })
        .catch(error => {
          uploadRunningRef.current = false;
          if (error instanceof Error && error.name === 'AbortError') {
            ailogger.info(`runUploads aborted for attempt ${uploadAttemptKey}`);
            return;
          }

          // Filter out Application Insights monitoring errors
          if (isApplicationInsightsError(error)) {
            ailogger.warn('Application Insights monitoring error detected (not a data processing error):', error);
            ailogger.info('Upload process continuing despite monitoring system limitation');
            // Don't set error state or change review state for monitoring errors
            return;
          }

          if (error instanceof QuadratOverlapAcknowledgmentRequiredClientError) {
            ailogger.info('Quadrat upload paused for overlap acknowledgment; returning to the file review step.');
            cancelSession(true).catch(cancelErr => {
              ailogger.warn(`Failed to cancel paused quadrat upload session: ${cancelErr.message}`);
            });
            if (isMountedRef.current) {
              onQuadratOverlapAcknowledgmentRequired(error.overlapSummaries);
            }
            return;
          }

          ailogger.error('runUploads failed:', error);
          if (!isUploadSessionRestartRequiredError(error)) {
            // Cancel the session and clean up staged temp data on error.
            cancelSession(true).catch(cancelErr => {
              ailogger.warn(`Failed to cancel upload session: ${cancelErr.message}`);
            });
          }

          // CRITICAL: Only update state if component is still mounted
          // Updating state after unmount can cause React error #310
          if (isMountedRef.current) {
            setUploadError(error);
            setReviewState(ReviewStates.ERRORS);
          } else {
            ailogger.warn('Component unmounted during error handling - skipping state updates to prevent React error #310');
          }
        });
    }
    return () => {
      abortRecoveryVerification();
      // Set isMountedRef to false on cleanup to prevent state updates after unmount
      // Note: The uploadStartedRef guard above ensures upload only starts once,
      // and async operations check isMountedRef.current before updating state
      // Using a ref instead of local variable survives Fast Refresh during development
      isMountedRef.current = false;
    };
  }, [
    acceptedFiles,
    abortRecoveryVerification,
    cancelSession,
    createSession,
    currentCensus,
    currentCensusID,
    currentPlot,
    currentPlotID,
    estimateChunkCount,
    isApplicationInsightsError,
    isMountedRef,
    onQuadratOverlapAcknowledgmentRequired,
    parseFileInChunks,
    arcgisImportSession,
    processed,
    queue,
    schema,
    selectedDelimiters,
    session?.user?.name,
    setReviewState,
    setUploadError,
    updateState,
    uploadAttemptKey,
    uploaded,
    uploadForm,
    sourceFormat,
    waitForAllOperationsToComplete
  ]);

  useEffect(() => {
    // The processing condition now relies on 'uploaded' being true, which is only set
    // after all upload verification is complete. The totalChunks > 0 check ensures
    // we had actual data to upload (prevents false triggers on initial mount).
    // The completedChunks === totalChunks check is maintained as a safety measure.
    const shouldProcess =
      uploadForm === FormType.measurements &&
      uploaded &&
      !processed &&
      totalChunks > 0 &&
      completedChunks === totalChunks &&
      !batchProcessingStartedRef.current;

    ailogger.info('Processing useEffect triggered', {
      uploadForm,
      uploaded,
      processed,
      completedChunks,
      totalChunks,
      batchProcessingStarted: batchProcessingStartedRef.current,
      willProcess: shouldProcess
    });

    // Guard to prevent batch processing from running multiple times
    if (shouldProcess) {
      batchProcessingStartedRef.current = true;
      queue.clear();
      ailogger.info('Starting batch processing phase (guarded by ref)');
      let tagsChanged = false;
      const scope = uploadChoiceScopeRef.current;
      function flushTagChoices() {
        if (!tagsChanged || !scope) return;
        tagsChanged = false;
        void invalidateChoices(scope, ['trees', 'stems']).catch(error => ailogger.error('Ingested tag choices eviction failed:', toError(error)));
      }

      async function runProcessBatches() {
        if (fatalUploadErrorRef.current) {
          throw fatalUploadErrorRef.current;
        }

        setProcessedChunks(0);

        const attemptSessionId = getRequiredUploadSessionId();
        if (uploadMode === UploadMode.CLEAN_REUPLOAD && sourceFormat !== SourceFormat.arcgis_xlsx) {
          onCensusReplacementStartingRef.current?.();
          setIsReplacingCensus(true);
          try {
            await replaceCensusBeforeProcessing(attemptSessionId, () => {
              tagsChanged = true;
            });
          } finally {
            setIsReplacingCensus(false);
          }
        }
        // Update session state to processing
        await updateState('processing');

        ailogger.info(
          `Setting up bulk processor for schema: ${schema}, plotID: ${currentPlot?.plotID ?? -1}, censusID: ${currentCensus?.dateRanges?.[0]?.censusID}`
        );
        const exactBatchTargets = acceptedFiles
          .map(file => {
            const batchID = measurementBatchIDs.current.get(file.name);
            return batchID ? { fileID: file.name, batchID } : null;
          })
          .filter((target): target is { fileID: string; batchID: string } => target !== null);

        let output: { fileID: string; batchID: string }[];
        if (exactBatchTargets.length === acceptedFiles.length && exactBatchTargets.length > 0) {
          output = exactBatchTargets;
          ailogger.info(`Using ${output.length} client-tracked measurement batch(es) for processing`, output);
        } else {
          const response = await fetch(`/api/setupbulkprocessor/${schema}/${currentPlot?.plotID ?? -1}/${currentCensus?.dateRanges?.[0]?.censusID}`, {
            headers: {
              'x-upload-session-id': getRequiredUploadSessionId()
            }
          });
          if (!response.ok) {
            throw await buildClientResponseError(response, 'discovering staged batches for processing');
          }
          output = await response.json();
          ailogger.warn(
            `Fell back to server batch discovery for processing because only ${exactBatchTargets.length}/${acceptedFiles.length} client batch IDs were available`
          );
        }
        ailogger.info(`Received ${output.length} batches to process:`, output);

        // If there are no batches to process, skip batch processing entirely
        if (output.length === 0) {
          flushTagChoices();
          ailogger.info('No batches to process - all data was processed directly or moved to failedmeasurements');

          await persistHeldRejectedRows(attemptSessionId);

          // Check if component is still mounted
          if (!isMountedRef.current) {
            ailogger.warn('Component unmounted - skipping no-batches processing');
            return;
          }

          setTotalBatches(0);
          setProcessedChunks(0);
          setCompletedOperations(prev => prev + 1);

          // Skip to collapser
          try {
            setIsVerifying(true);
            setTotalVerificationSteps(2); // Collapser + Final sync
            setVerificationStep(0);
            setVerificationStatus('Starting data consolidation (no batches to process)...');
            ailogger.info('Starting collapser procedure (no batches)...');

            // Update session state to collapsing
            await updateState('collapsing');

            const collapserResponse = await fetch(`/api/setupbulkcollapser/${currentCensus?.dateRanges?.[0]?.censusID}?schema=${schema}`, {
              method: 'GET',
              headers: {
                'Content-Type': 'application/json',
                'x-upload-session-id': getRequiredUploadSessionId()
              }
            });
            if (!collapserResponse.ok) {
              throw await buildClientResponseError(collapserResponse, 'running data consolidation');
            }
            const collapserData = await collapserResponse.json();

            // Check mount status after async operation
            if (!isMountedRef.current) {
              ailogger.warn('Component unmounted during collapser (no batches) - skipping completion');
              return;
            }

            setVerificationStatus('Data consolidation completed successfully');
            ailogger.info('Collapser completed successfully (no batches):', collapserData);

            setVerificationStep(1);
            setVerificationStatus('Finalizing database operations...');

            // Final mount check
            if (!isMountedRef.current) {
              ailogger.warn('Component unmounted during final sync (no batches) - skipping completion');
              return;
            }

            setVerificationStatus('All processing verification completed');
            setVerificationStep(2);
          } catch (collapserError: unknown) {
            const message = collapserError instanceof Error ? collapserError.message : String(collapserError);
            if (isMountedRef.current) {
              setVerificationStatus(`Data consolidation error: ${message}`);
            }
            ailogger.error(`Collapser error (no batches): ${message}`);
            throw collapserError instanceof Error ? collapserError : new Error(message);
          }

          setIsVerifying(false);

          // Note: completeSession() is called in the final useEffect when processed becomes true
          setProcessed(true);
          return; // Exit early - no batches to process
        }

        const grouped: Record<string, string[]> = output.reduce(
          (acc, { fileID, batchID }) => {
            if (!acc[fileID]) {
              acc[fileID] = [];
            }
            acc[fileID].push(batchID);
            return acc;
          },
          {} as Record<string, string[]>
        );
        const totalBatchCount = Object.values(grouped).reduce((acc, arr) => acc + arr.length, 0);
        setTotalBatches(totalBatchCount);
        ailogger.info(`Total batches to process: ${totalBatchCount}`);

        for (const fileID in grouped) {
          ailogger.info(`Processing FileID: ${fileID}`);

          // Create batch tasks for transaction-aware processing
          const batchTasks = grouped[fileID].map(
            batchID => () =>
              fetchWithTimeout(
                `/api/setupbulkprocedure/${encodeURIComponent(fileID)}/${encodeURIComponent(batchID)}?schema=${schema}`,
                {
                  method: 'GET',
                  headers: {
                    'x-upload-session-id': getRequiredUploadSessionId()
                  }
                },
                900000 // 15 minute timeout to match backend for consolidated single-batch-per-file processing
              )
                .then(async response => {
                  if (!response.ok) {
                    throw await buildClientResponseError(response, `processing batch ${fileID}-${batchID}`);
                  }
                  const result = await response.json();
                  if (result.attemptsNeeded > 0) tagsChanged = true;

                  // Check if batch was handled internally (moved to failedmeasurements by the procedure)
                  if (result.batchFailedButHandled) {
                    ailogger.info(`Batch ${fileID}-${batchID} was handled internally: ${result.message}`);
                  }

                  ailogger.info(`Successfully processed batch ${fileID}-${batchID}`);
                  // Check isMountedRef to prevent state updates after unmount
                  if (isMountedRef.current) {
                    setProcessedChunks(prev => {
                      const newValue = prev + 1;
                      ailogger.info(`Batch progress: ${newValue}/${totalBatchCount} batches completed`);
                      return newValue;
                    });
                  }
                })
                .catch(async (e: any) => {
                  const errorMessage = e?.message || e?.toString() || 'Unknown error';
                  let handledAfterRecovery = false;
                  let recoveryAborted = false;

                  // Check if this is an Application Insights monitoring error, not a data processing error
                  const isMonitoringError =
                    errorMessage.includes('Maximum ajax per page view limit') ||
                    errorMessage.includes('AI (Internal)') ||
                    errorMessage.includes('Failed to calculate the duration of the fetch call');

                  if (isMonitoringError) {
                    ailogger.warn(`Batch ${fileID}-${batchID} encountered monitoring system error (not data error): ${errorMessage}`);
                    // Don't try to move to failedmeasurements for monitoring errors
                    filesWithUnconfirmedIngestion.current.add(fileID);
                  } else if (isUploadSessionRestartRequiredError(e)) {
                    markFatalUploadError(e);
                    queue.clear();
                    ailogger.warn(`Stopping batch processing for ${fileID}-${batchID}: ${errorMessage}`);
                  } else {
                    ailogger.error(`Error processing batch ${fileID}-${batchID}:`, e);
                    // A dropped HTTP response does not necessarily mean the server-side batch failed.
                    // Verify batch accounting first because setupbulkprocedure may have already
                    // split and finished sub-batches after the client lost the connection.
                    const expectedBatchRows = expectedTemporaryRowCounts.current.get(fileID) || 0;
                    const recoveryResult = await verifyBatchOutcomeAfterRequestFailure(fileID, batchID, expectedBatchRows);
                    if (Number(recoveryResult.status?.processedCount) > 0) tagsChanged = true;

                    if (recoveryResult.handled) {
                      handledAfterRecovery = true;
                      ailogger.warn(
                        `Batch ${fileID}-${batchID} lost its request response, but server-side accounting completed: ` +
                          `${recoveryResult.status?.processedCount || 0} processed, ` +
                          `${recoveryResult.status?.failedCount || 0} unresolved, ` +
                          `${recoveryResult.status?.remainingCount || 0} remaining`
                      );
                    } else if (recoveryResult.aborted || !isMountedRef.current) {
                      recoveryAborted = true;
                      filesWithUnconfirmedIngestion.current.add(fileID);
                      ailogger.info(`Stopped post-failure recovery work for ${fileID}-${batchID} after component unmount/cancel`);
                    } else if (!errorMessage.includes('handled internally')) {
                      try {
                        ailogger.warn(`Moving ${fileID}-${batchID} to failedmeasurements due to unhandled error: ${errorMessage}`);
                        const failureResponse = await fetch(
                          `/api/setupbulkfailure/${encodeURIComponent(fileID)}/${encodeURIComponent(batchID)}?schema=${schema}&reason=${encodeURIComponent(errorMessage.slice(0, 255))}`,
                          {
                            headers: {
                              'x-upload-session-id': getRequiredUploadSessionId()
                            }
                          }
                        );
                        if (!failureResponse.ok) {
                          throw new Error(`Failed to move batch to failed measurements: ${failureResponse.status}`);
                        }
                      } catch (failureError: unknown) {
                        const failErrObj = failureError instanceof Error ? failureError : new Error(String(failureError));
                        ailogger.error(`Failed to move ${fileID}-${batchID} to failedmeasurements:`, failErrObj);
                        filesWithUnconfirmedIngestion.current.add(fileID);
                      }
                    } else {
                      filesWithUnconfirmedIngestion.current.add(fileID);
                    }
                  }

                  // Still increment progress even for failed batches so UI doesn't hang
                  // Check isMountedRef to prevent state updates after unmount
                  if (isMountedRef.current && !isUploadSessionRestartRequiredError(e)) {
                    setProcessedChunks(prev => {
                      const newValue = prev + 1;
                      ailogger.info(
                        `Batch progress (with ${isMonitoringError ? 'monitoring issue' : 'failure'}): ${newValue}/${totalBatchCount} batches completed`
                      );
                      return newValue;
                    });
                  }

                  // Don't re-throw for monitoring errors or internally handled batches
                  if (!isMonitoringError && !errorMessage.includes('handled internally') && !handledAfterRecovery && !recoveryAborted) {
                    // Log but don't re-throw to prevent stopping other batches
                    ailogger.error(`Batch ${fileID}-${batchID} failed but continuing with other batches`);
                  }
                })
          );

          // Process batches for this file sequentially to maintain data integrity
          try {
            ailogger.info(`Starting batch processing for ${fileID} with ${batchTasks.length} batches`);
            for (const batchTask of batchTasks) {
              queue.add(async () => {
                if (fatalUploadErrorRef.current) {
                  return;
                }
                await batchTask();
              });
            }
            // Don't increment here - wait for all batches to complete
          } catch (fileError: unknown) {
            const fileErrObj = fileError instanceof Error ? fileError : new Error(String(fileError));
            ailogger.error(`File processing failed for ${fileID}:`, fileErrObj);
            // Continue with other files even if one fails
          }
        }

        // Wait for all batch processing to complete, then increment completedOperations once
        await queue.onEmpty();
        flushTagChoices();

        if (fatalUploadErrorRef.current) {
          throw fatalUploadErrorRef.current;
        }

        await persistHeldRejectedRows(attemptSessionId);

        // Check if component is still mounted before continuing with verification
        if (!isMountedRef.current) {
          ailogger.warn('Component unmounted during batch processing - skipping verification');
          return;
        }

        // Start processing verification with UI feedback
        setIsVerifying(true);
        setTotalVerificationSteps(3); // Processing verification + Collapser + Final sync
        setVerificationStep(0);
        setVerificationStatus('Preparing processing verification...');

        // Verify that all batches were processed successfully
        try {
          setVerificationStep(1);
          setVerificationStatus('Verifying batch processing completion...');

          const verifyProcessingResponse = await fetch(
            `/api/verifyprocessing?schema=${schema}&plotID=${currentPlot?.plotID}&censusID=${currentCensus?.dateRanges?.[0]?.censusID}`
          );
          if (verifyProcessingResponse.ok) {
            const verifyData = await verifyProcessingResponse.json();
            const totalAccountedFor = verifyData.processedCount + verifyData.failedCount;
            setVerificationStatus(
              `Verification: ${verifyData.processedCount} total in coremeasurements, ${verifyData.failedCount} total in failedmeasurements (${totalAccountedFor} cumulative for this census), ${verifyData.remainingCount} remaining to process`
            );
            ailogger.info(
              `Processing verification: ${verifyData.processedCount} cumulative rows in coremeasurements, ${verifyData.failedCount} cumulative rows in failedmeasurements, ${verifyData.remainingCount} remaining in temporarymeasurements. Note: Counts are cumulative for this plot/census combination.`
            );
          } else {
            setVerificationStatus('Processing verification failed, continuing with data consolidation...');
            ailogger.warn('Processing verification failed, but continuing with collapser');
          }

          // Note: Session-based verification moved to AFTER collapser completes
          // This ensures data has been moved from temporarymeasurements to coremeasurements
          ailogger.info('Pre-collapser verification complete. Data integrity check will run after collapser.');
        } catch (verifyError: unknown) {
          const message = verifyError instanceof Error ? verifyError.message : String(verifyError);
          setVerificationStatus(`Processing verification error: ${message}`);
          ailogger.warn(`Processing verification error: ${message}`);
        }

        // Check if component is still mounted before collapser
        if (!isMountedRef.current) {
          ailogger.warn('Component unmounted during verification - skipping collapser');
          return;
        }

        setCompletedOperations(prev => prev + 1);

        // trigger collapser ONCE and wait for it to complete
        try {
          setVerificationStep(2);
          setVerificationStatus('Starting data consolidation (collapser procedure)...');
          ailogger.info('Starting collapser procedure...');

          // Update session state to collapsing
          await updateState('collapsing');

          const collapserResponse = await fetch(`/api/setupbulkcollapser/${currentCensus?.dateRanges?.[0]?.censusID}?schema=${schema}`, {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
              'x-upload-session-id': getRequiredUploadSessionId()
            }
          });
          if (!collapserResponse.ok) {
            throw await buildClientResponseError(collapserResponse, 'running data consolidation');
          }
          const collapserData = await collapserResponse.json();

          // Check mount status after collapser
          if (!isMountedRef.current) {
            ailogger.warn('Component unmounted after collapser - skipping completion');
            return;
          }

          setVerificationStatus('Data consolidation completed successfully');
          ailogger.info('Collapser completed successfully:', collapserData);

          setVerificationStep(3);

          // Session-Based Verification: Verify each uploaded file AFTER collapser has moved data to coremeasurements
          if (isMountedRef.current) {
            setVerificationStatus('Performing final data integrity verification...');
            let totalSessionProcessed = 0;
            let totalSessionFailed = 0;
            let totalExpectedRows = 0;
            // Reconciliation extends bulkingestionprocess's batch check to the original
            // source file: staged successes + staged failures + durably persisted
            // pre-stage rejections must equal the parsed source-row total.
            const reconciliationMismatches: { fileID: string; verdict: UploadReconciliationVerdict }[] = [];
            const unverifiableFiles: string[] = [];

            for (let fileIndex = 0; fileIndex < acceptedFiles.length; fileIndex++) {
              const file = acceptedFiles[fileIndex];
              const fileID = file.name;

              // Reconcile the original source total. Rows rejected before staging count only
              // when their persistence is confirmed: client-persisted rejections via
              // /api/batchedupload's durable row count, server-persisted rejections (ArcGIS
              // dropped duplicates) via the commit transaction that wrote them.
              const stagedRowsForFile = expectedTemporaryRowCounts.current.get(fileID) || 0;
              const sourceRowsForFile = expectedRowCounts.current.get(fileID) || 0;
              const persistedRejectedRows = persistedRejectedRowCounts.current.get(fileID) || 0;
              const serverAccountedRejectedRows = serverAccountedRejectedRowCounts.current.get(fileID) || 0;
              const expectedRejectedRows = sourceRowsForFile - stagedRowsForFile;
              const fileBatchID = measurementBatchIDs.current.get(fileID) || null;
              totalExpectedRows += sourceRowsForFile;

              if (expectedRejectedRows < 0 || persistedRejectedRows + serverAccountedRejectedRows !== expectedRejectedRows) {
                unverifiableFiles.push(fileID);
                ailogger.error(
                  `Rejected-row reconciliation mismatch for ${fileID}: ${sourceRowsForFile} source - ${stagedRowsForFile} staged = ` +
                    `${expectedRejectedRows} expected rejected, but ${persistedRejectedRows} client-persisted + ` +
                    `${serverAccountedRejectedRows} server-persisted were confirmed.`
                );
              }

              try {
                // Batch-scoped verification: pass batchID so the counts are for THIS upload's
                // batch, not a cumulative plot/census total.
                const batchScopeParam = fileBatchID ? `&batchID=${encodeURIComponent(fileBatchID)}` : '';
                const sessionVerifyUrl = `/api/verifysession?schema=${schema}&plotID=${currentPlot?.plotID}&censusID=${currentCensus?.dateRanges?.[0]?.censusID}&fileID=${encodeURIComponent(fileID)}${batchScopeParam}`;

                // The verify GET is read-only, so retrying cannot double-apply anything.
                // Without a retry, one transient blip here fails an upload whose ingestion
                // has already committed — and re-uploading the same file would then surface
                // every row as a DUPLICATE_TAG_CONFLICT_EXISTING failure.
                const maxVerifyRetries = 2;
                const verifyRetryDelayMs = 2000;
                let sessionVerifyResponse: Response | null = null;
                for (let verifyAttempt = 0; verifyAttempt <= maxVerifyRetries; verifyAttempt++) {
                  const attemptResponse = await fetch(sessionVerifyUrl).catch((fetchError: unknown) => {
                    const message = fetchError instanceof Error ? fetchError.message : String(fetchError);
                    ailogger.warn(`Session verification attempt ${verifyAttempt + 1}/${maxVerifyRetries + 1} threw for ${fileID}: ${message}`);
                    return null;
                  });
                  if (attemptResponse?.ok) {
                    sessionVerifyResponse = attemptResponse;
                    break;
                  }
                  if (attemptResponse) {
                    ailogger.warn(`Session verification attempt ${verifyAttempt + 1}/${maxVerifyRetries + 1} for ${fileID}: HTTP ${attemptResponse.status}`);
                  }
                  if (verifyAttempt < maxVerifyRetries) {
                    await new Promise(resolveDelay => setTimeout(resolveDelay, verifyRetryDelayMs));
                  }
                }

                if (sessionVerifyResponse) {
                  const sessionData = await sessionVerifyResponse.json();
                  const processedCount = Number(sessionData.processedCount || 0);
                  if (processedCount > 0 && filesWithUnconfirmedIngestion.current.has(fileID)) tagsChanged = true;
                  const failedCount = Number(sessionData.failedCount || 0);
                  totalSessionProcessed += processedCount;
                  totalSessionFailed += failedCount + persistedRejectedRows;

                  const verdict = evaluateUploadReconciliation({
                    sourceRecords: sourceRowsForFile,
                    successfulRecords: processedCount,
                    failedRecords: failedCount + persistedRejectedRows
                  });

                  if (!verdict.reconciled) {
                    reconciliationMismatches.push({ fileID, verdict });
                    ailogger.error(`Reconciliation mismatch for ${fileID}${fileBatchID ? ` (batch ${fileBatchID})` : ''}: ${verdict.detail}`);
                  } else {
                    ailogger.info(
                      `File ${fileIndex + 1}/${acceptedFiles.length} (${fileID}): reconciled — ${processedCount} succeeded + ${failedCount} staged failures + ` +
                        `${persistedRejectedRows} pre-stage rejections = ${verdict.accountedRecords} of ${sourceRowsForFile} source rows ✓`
                    );
                  }
                } else {
                  // A verification we could not complete is not proof of a clean upload; record
                  // it so completion is blocked rather than optimistically reported as success.
                  unverifiableFiles.push(fileID);
                  ailogger.error(`Session verification failed for file ${fileID} after ${maxVerifyRetries + 1} attempts`);
                }
              } catch (sessionError: unknown) {
                const message = sessionError instanceof Error ? sessionError.message : String(sessionError);
                unverifiableFiles.push(fileID);
                ailogger.error(`Error during session verification for ${fileID}: ${message}`);
              }
            }

            flushTagChoices();
            const totalSessionAccounted = totalSessionProcessed + totalSessionFailed;

            if (reconciliationMismatches.length > 0 || unverifiableFiles.length > 0) {
              const mismatchSummary = reconciliationMismatches.map(m => `${m.fileID}: ${m.verdict.detail}`).join(' | ');
              const unverifiableSummary = unverifiableFiles.length > 0 ? ` Could not verify: ${unverifiableFiles.join(', ')}.` : '';
              setVerificationStatus(`Upload blocked — data integrity check failed. ${mismatchSummary}${unverifiableSummary}`.trim());
              // Throwing here routes into the collapser catch below, which rethrows to
              // runProcessBatches().catch → ERRORS state, so the upload can NEVER be reported
              // as a clean completion while rows are unaccounted for.
              throw new UploadReconciliationError(
                `Upload reconciliation failed: ${reconciliationMismatches.length} file(s) with unaccounted rows` +
                  `${unverifiableFiles.length > 0 ? ` and ${unverifiableFiles.length} unverifiable file(s)` : ''}. ` +
                  `${mismatchSummary}${unverifiableSummary}`.trim()
              );
            }

            setUploadOutcome({ kind: 'ingestion', sourceRows: totalExpectedRows, insertedRows: totalSessionProcessed, failedRows: totalSessionFailed });

            setVerificationStatus(
              `✓ Verification complete: ${totalSessionProcessed} rows succeeded, ${totalSessionFailed} rows failed (${totalSessionAccounted} total - matches ${totalExpectedRows} source rows)`
            );
            ailogger.info(
              `Upload verification summary: ${totalSessionProcessed} succeeded, ${totalSessionFailed} failed, ${totalSessionAccounted} accounted of ${totalExpectedRows} source rows. ✓ Every source row accounted for.`
            );
          }

          if (isMountedRef.current) {
            setVerificationStatus('All processing verification completed');
          }
        } catch (collapserError: unknown) {
          const message = collapserError instanceof Error ? collapserError.message : String(collapserError);
          if (collapserError instanceof UploadReconciliationError) {
            ailogger.error(`Upload reconciliation error: ${message}`);
            throw collapserError;
          }
          if (isMountedRef.current) {
            setVerificationStatus(`Data consolidation error: ${message}`);
          }
          ailogger.error(`Collapser error: ${message}`);
          throw collapserError instanceof Error ? collapserError : new Error(message);
        }

        // Final mount check before completing
        if (!isMountedRef.current) {
          ailogger.warn('Component unmounted during final sync - skipping completion');
          return;
        }

        setIsVerifying(false);

        // Note: completeSession() is called in the final useEffect when processed becomes true
        setProcessed(true);
      }

      runProcessBatches().catch(error => {
        flushTagChoices();
        if (error instanceof Error && error.name === 'AbortError') {
          ailogger.info('Batch processing aborted before completion');
          return;
        }

        // Filter out Application Insights monitoring errors
        if (isApplicationInsightsError(error)) {
          ailogger.warn('Application Insights monitoring error detected during batch processing (not a data processing error):', error);
          ailogger.info('Batch processing continuing despite monitoring system limitation');
          // Don't set error state or change review state for monitoring errors
          return;
        }

        // Cancel the session and clean up staged temp data on processing error.
        if (!isUploadSessionRestartRequiredError(error)) {
          cancelSession(true).catch(cancelErr => {
            ailogger.warn(`Failed to cancel upload session after processing error: ${cancelErr.message}`);
          });
        }

        // CRITICAL: Only update state if component is still mounted
        // Updating state after unmount can cause React error #310
        if (isMountedRef.current) {
          setUploadError(error);
          setReviewState(ReviewStates.ERRORS);
        } else {
          ailogger.warn('Component unmounted during batch processing error handling - skipping state updates to prevent React error #310');
        }
      });
    }
  }, [
    acceptedFiles,
    cancelSession,
    uploaded,
    uploadForm,
    completedChunks,
    totalChunks,
    schema,
    currentPlot,
    currentCensus,
    processed,
    queue,
    setReviewState,
    setUploadError,
    setUploadOutcome,
    fetchWithTimeout,
    buildClientResponseError,
    getRequiredUploadSessionId,
    markFatalUploadError,
    updateState,
    verifyBatchOutcomeAfterRequestFailure,
    persistHeldRejectedRows,
    replaceCensusBeforeProcessing,
    uploadMode,
    sourceFormat,
    isApplicationInsightsError
  ]);

  useEffect(() => {
    // Use async IIFE to properly await completeSession before state transition
    // This prevents race condition where unmount cleanup fires before session is marked complete
    const handleUploadComplete = async () => {
      if (uploadForm === FormType.measurements) {
        if (uploaded && processed) {
          // Check mount state before proceeding
          if (!isMountedRef.current) {
            ailogger.warn('Component unmounted before upload completion - skipping state transition');
            return;
          }

          // Final synchronization checkpoint: Ensure all verification states are clean
          setIsVerifying(false);
          setVerificationStatus('All operations completed successfully');
          setVerificationStep(0);
          setTotalVerificationSteps(0);

          // Complete the upload session to stop heartbeat and mark as done
          // MUST await to ensure sessionIdRef is cleared before state transition triggers unmount
          try {
            await completeSession();
          } catch (err: unknown) {
            ailogger.warn(`Failed to complete upload session: ${err instanceof Error ? err.message : String(err)}`);
          }

          // Check mount state again after async operation
          if (!isMountedRef.current) {
            ailogger.warn('Component unmounted after session completion - skipping state transition');
            return;
          }

          hasUploaded.current = true;
          // Trigger background validation instead of blocking on VALIDATE state
          if (schema && currentPlotID && currentCensusID) {
            setValidationRequested(true);
            startValidation({ schema, plotID: currentPlotID, censusID: currentCensusID });
          }
          setReviewState(ReviewStates.UPLOAD_AZURE);
          setIsDataUnsaved(false);
        }
      } else {
        if (uploaded) {
          // Check mount state before proceeding
          if (!isMountedRef.current) {
            ailogger.warn('Component unmounted before upload completion - skipping state transition');
            return;
          }

          // Final synchronization checkpoint for non-measurements uploads
          setIsVerifying(false);
          setVerificationStatus('Upload completed successfully');
          setVerificationStep(0);
          setTotalVerificationSteps(0);

          // Complete the upload session to stop heartbeat and mark as done
          // MUST await to ensure sessionIdRef is cleared before state transition triggers unmount
          try {
            await completeSession();
          } catch (err: unknown) {
            ailogger.warn(`Failed to complete upload session: ${err instanceof Error ? err.message : String(err)}`);
          }

          // Check mount state again after async operation
          if (!isMountedRef.current) {
            ailogger.warn('Component unmounted after session completion - skipping state transition');
            return;
          }

          hasUploaded.current = true;
          setReviewState(ReviewStates.UPLOAD_AZURE);
          setIsDataUnsaved(false);
        }
      }
    };

    handleUploadComplete();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uploaded, processed, uploadForm]);

  const { palette: _palette } = useTheme();

  // Get cached animation URLs for reliable loading in production
  const { getAnimationUrl } = useAnimationCacheContext();

  // Get current phase description for user
  const getCurrentPhaseDescription = (): string => {
    if (isVerifying) return 'Finalizing upload...';
    if (uploaded && !processed) return 'Processing data...';
    if (!uploaded) return 'Uploading data...';
    return 'Complete';
  };

  // Determine which animation to show based on current stage
  // Uses cached blob URLs from IndexedDB for reliable loading in production
  const getStageAnimation = (): string => {
    if (!uploaded) return getAnimationUrl('growing-plant.lottie');
    if (uploaded && !processed && !isVerifying) return getAnimationUrl('data-processing.lottie');
    if (isVerifying) return getAnimationUrl('startup.lottie');
    return getAnimationUrl('growing-plant.lottie'); // fallback
  };

  const mappingWarningsAlert =
    mappingWarnings.length > 0 ? (
      <Alert color="warning" variant="soft" sx={{ width: '100%', maxWidth: '600px', textAlign: 'left' }}>
        <Box>
          <Typography level="title-sm" color="warning">
            Column mapping warnings
          </Typography>
          {mappingWarnings.map((warning, idx) => (
            <Typography key={idx} level="body-sm" sx={{ mt: 0.5 }}>
              {warning}
            </Typography>
          ))}
        </Box>
      </Alert>
    ) : null;

  return (
    <>
      {!hasUploaded.current ? (
        <Box
          sx={{
            display: 'flex',
            flex: 1,
            width: '100%',
            alignItems: 'center',
            justifyContent: 'center',
            mt: 4,
            px: 3,
            position: 'relative',
            minHeight: { xs: '400px', sm: '500px', md: '600px' },
            overflow: 'hidden'
          }}
        >
          {/* Background Animation Layer - Behind Everything */}
          <Box
            sx={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              display: 'flex',
              justifyContent: 'center',
              alignItems: 'center',
              bgcolor: '#000000',
              opacity: 0.3,
              zIndex: 0
            }}
          >
            <DotLottieReact
              key={getStageAnimation()} // Force re-render when animation changes
              src={getStageAnimation()}
              loop
              autoplay
              style={{
                width: '100%',
                height: '100%',
                maxWidth: '800px',
                maxHeight: '800px'
              }}
            />
          </Box>

          {/* Foreground Content - On Top of Animation */}
          <Stack
            direction="column"
            spacing={4}
            sx={{
              width: '100%',
              alignItems: 'center',
              position: 'relative',
              zIndex: 1
            }}
            role="status"
            aria-live="polite"
          >
            {/* Header */}
            <Box sx={{ textAlign: 'center' }}>
              <Typography level="h3" sx={{ mb: 1 }}>
                {getCurrentPhaseDescription()}
              </Typography>
              <Typography level="body-lg" color="primary" sx={{ fontWeight: 600 }}>
                {calculateOverallProgressValue().toFixed(0)}% Complete
              </Typography>
            </Box>

            {/* Main Progress Bar - Full Width */}
            <Box sx={{ width: '100%', maxWidth: '600px' }}>
              <LinearProgress
                determinate
                size="lg"
                variant="soft"
                color="primary"
                value={calculateOverallProgressValue()}
                sx={{
                  width: '100%',
                  '--LinearProgress-thickness': '12px',
                  '--LinearProgress-radius': '8px'
                }}
                aria-label="Overall upload progress"
                aria-valuenow={calculateOverallProgressValue()}
                aria-valuemin={0}
                aria-valuemax={100}
              />
            </Box>

            {/* Unified Time Estimate */}
            {!processed && (
              <Typography level="body-md" color="neutral" sx={{ textAlign: 'center' }}>
                {unifiedETA === 'Calculating...' || unifiedETA === 'Complete'
                  ? unifiedETA === 'Complete'
                    ? 'Finalizing...'
                    : 'Calculating time remaining...'
                  : `Estimated time remaining: ${unifiedETA}`}
              </Typography>
            )}

            {/* Status Description */}
            <Box sx={{ textAlign: 'center' }}>
              <Typography level="body-sm" color="neutral">
                {processed
                  ? 'Processing complete!'
                  : isReplacingCensus
                    ? 'Replacing existing census data...'
                    : isVerifying
                      ? 'Verifying data integrity...'
                      : uploaded
                        ? 'Processing data batches...'
                        : 'Uploading to cloud storage...'}
              </Typography>
              <Typography level="body-xs" color="neutral" sx={{ mt: 1, opacity: 0.7 }}>
                Please do not close this window
              </Typography>
            </Box>

            {mappingWarningsAlert}
          </Stack>
        </Box>
      ) : (
        <Box
          sx={{
            display: 'flex',
            flex: 1,
            width: '100%',
            alignItems: 'center',
            justifyContent: 'center',
            mt: 4
          }}
        >
          <Stack direction="column" spacing={2} sx={{ alignItems: 'center', textAlign: 'center' }}>
            <Typography level="title-md">Upload Complete</Typography>
            {mappingWarningsAlert}
          </Stack>
        </Box>
      )}
    </>
  );
};

export default UploadFireSQL;
