'use client';

import { IngestionUploadOutcome, UploadCompleteProps } from '@/config/macros/uploadsystemmacros';
import Typography from '@mui/joy/Typography';
import { Alert, Box, Button, LinearProgress, Stack } from '@mui/joy';
import WarningIcon from '@mui/icons-material/Warning';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useDataValidityContext } from '@/app/contexts/datavalidityprovider';
import { useOrgCensusListDispatch, usePlotListDispatch, useQuadratListDispatch } from '@/app/contexts/listselectionprovider';
import { useOrgCensusContext, useOrgCensusDispatch, usePlotContext, useSiteContext } from '@/app/contexts/compat-hooks';
import { createAndUpdateCensusList, reconcileCurrentCensusSelection } from '@/lib/db/definitions/timekeeping';
import { FormType } from '@/config/macros/formdetails';
import { useAppStore } from '@/config/store/appstore';
import { withTimeout } from '@/components/uploadsystemhelpers/withtimeout';
import ailogger from '@/ailogger';
import RevisionApplyCounts from '@/components/uploadsystem/segments/revisionapplycounts';
import ValidationRunNotice from '@/components/client/validationrunnotice';
import SourceFileStorageNotice from '@/components/uploadsystem/segments/sourcefilestoragenotice';

type LoadStatus = 'pending' | 'success' | 'warning' | 'error' | 'skipped';
const CLEANUP_TIMEOUT_MS = 5000;
const REFRESH_TIMEOUT_MS = 15000;
const GENERIC_UPLOAD_SUCCESS_TEXT = 'Your data has been processed and uploaded successfully.';
const UPLOAD_SUCCESS_WITH_REFRESH_ISSUES_TEXT = 'Your data has been uploaded, but some background refreshes encountered issues.';

const SINGLE_ROW = 1;

function pluralizeRows(rowCount: number): string {
  return rowCount === SINGLE_ROW ? 'row' : 'rows';
}

function IngestionOutcomeSummary({ outcome }: Readonly<{ outcome: IngestionUploadOutcome }>) {
  if (outcome.sourceRows === 0) {
    return <Typography level="body-md">The file contained no rows to insert.</Typography>;
  }
  if (outcome.failedRows === 0) {
    const insertedSentence = outcome.sourceRows === SINGLE_ROW ? 'The row was inserted.' : `All ${outcome.sourceRows} rows were inserted.`;
    return <Typography level="body-md">{insertedSentence}</Typography>;
  }
  const failedVerb = outcome.failedRows === SINGLE_ROW ? 'was' : 'were';
  return (
    <>
      <Typography level="body-md">{`${outcome.insertedRows} of ${outcome.sourceRows} ${pluralizeRows(outcome.sourceRows)} inserted.`}</Typography>
      <Typography
        level="body-md"
        color="warning"
      >{`${outcome.failedRows} ${pluralizeRows(outcome.failedRows)} ${failedVerb} sent to Failed Measurements for review.`}</Typography>
    </>
  );
}

export default function UploadComplete(props: Readonly<UploadCompleteProps>) {
  const { handleCloseUploadModal, uploadForm, uploadOutcome, validationRequested, sourceFilesNotStored } = props;
  const [progress, setProgress] = useState({ census: 0, plots: 0, quadrats: 0 });
  const [progressText, setProgressText] = useState({ census: '', plots: '', quadrats: '' });
  const [loadStatus, setLoadStatus] = useState<{ census: LoadStatus; plots: LoadStatus; quadrats: LoadStatus }>({
    census: 'pending',
    plots: 'pending',
    quadrats: 'pending'
  });
  const [allLoadsCompleted, setAllLoadsCompleted] = useState(false);

  const { triggerRefresh } = useDataValidityContext();

  const currentPlot = usePlotContext();
  const currentSite = useSiteContext();
  const currentCensus = useOrgCensusContext();

  const schemaName = currentSite?.schemaName;
  const plotID = currentPlot?.plotID;
  const censusID = currentCensus?.dateRanges?.[0]?.censusID;
  const validationNotice =
    validationRequested && schemaName && plotID && censusID ? (
      <ValidationRunNotice scope={{ schema: schemaName, plotID, censusID }} surface="completion-dialog" />
    ) : null;

  const censusListDispatch = useOrgCensusListDispatch();
  const censusDispatch = useOrgCensusDispatch();
  const plotListDispatch = usePlotListDispatch();
  const quadratListDispatch = useQuadratListDispatch();

  // Zustand store setters to keep store in sync with context
  const setCensusListStore = useAppStore(state => state.setCensusList);
  const setCensusStore = useAppStore(state => state.setCensus);

  const cleanupTemporaryMeasurements = useCallback(
    async (signal: AbortSignal) => {
      if (uploadForm !== FormType.measurements || !currentSite?.schemaName || !currentPlot?.plotID || !currentCensus?.dateRanges?.[0]?.censusID) {
        return;
      }

      setProgressText(prev => ({ ...prev, census: 'Cleaning up temporary staging data...' }));

      const cleanupAbortController = new AbortController();
      const abortCleanup = () => cleanupAbortController.abort();

      signal.addEventListener('abort', abortCleanup, { once: true });

      try {
        const cleanupRequest = fetch(`/api/query`, {
          body: JSON.stringify({
            query: `delete from ${currentSite.schemaName}.temporarymeasurements where PlotID = ? and CensusID = ?;`,
            params: [currentPlot.plotID, currentCensus.dateRanges[0].censusID],
            format: true
          }),
          method: 'POST',
          signal: cleanupAbortController.signal
        });

        const cleanupResponse = await withTimeout(cleanupRequest, CLEANUP_TIMEOUT_MS, () => cleanupAbortController.abort());

        if (!cleanupResponse.ok) {
          const errorBody = await cleanupResponse.json().catch(() => ({}));
          ailogger.warn('Temporary measurements cleanup returned a non-OK response:', errorBody);
        }
      } catch (error: unknown) {
        const isAbortError = error instanceof Error && error.name === 'AbortError';
        if (!signal.aborted) {
          ailogger.warn(
            isAbortError
              ? `[UploadComplete] Temporary measurements cleanup timed out after ${CLEANUP_TIMEOUT_MS}ms; continuing with application refresh.`
              : '[UploadComplete] Temporary measurements cleanup failed; continuing with application refresh.',
            error instanceof Error ? error : new Error(String(error))
          );
        }
      } finally {
        signal.removeEventListener('abort', abortCleanup);
      }
    },
    [currentCensus?.dateRanges, currentPlot?.plotID, currentSite?.schemaName, uploadForm]
  );

  const loadCensusData = useCallback(async () => {
    // Only refresh census data for measurements uploads
    // Personnel, species, attributes, and quadrats don't affect census data
    if (uploadForm !== FormType.measurements) {
      setProgress(prev => ({ ...prev, census: 100 }));
      setProgressText(prev => ({ ...prev, census: 'Census refresh skipped (not applicable for this upload type).' }));
      setLoadStatus(prev => ({ ...prev, census: 'skipped' }));
      return;
    }

    if (!currentPlot || !censusDispatch) {
      // Skip census load but mark as complete to prevent hanging
      setProgress(prev => ({ ...prev, census: 100 }));
      setProgressText(prev => ({ ...prev, census: 'Census refresh skipped (no active plot).' }));
      setLoadStatus(prev => ({ ...prev, census: 'skipped' }));
      return;
    }

    try {
      setProgress(prev => ({ ...prev, census: 10 }));
      setProgressText(prev => ({ ...prev, census: 'Loading raw census data...' }));
      const response = await withTimeout(
        fetch(`/api/fetchall/census/${currentPlot?.plotID ?? 0}/${currentCensus?.plotCensusNumber ?? 0}?schema=${currentSite?.schemaName || ''}`),
        REFRESH_TIMEOUT_MS
      );

      if (!response.ok) {
        const errorBody = await response.json().catch(() => ({}));
        ailogger.warn(`Census fetch returned ${response.status}:`, errorBody);
        setProgress(prev => ({ ...prev, census: 100 }));
        setProgressText(prev => ({ ...prev, census: `Census refresh failed (server returned ${response.status}).` }));
        setLoadStatus(prev => ({ ...prev, census: 'warning' }));
        return;
      }

      const censusRDSLoad = await response.json();

      // Validate that we received an array before processing
      if (!Array.isArray(censusRDSLoad)) {
        ailogger.warn('Census data response is not an array:', censusRDSLoad);
        setProgress(prev => ({ ...prev, census: 100 }));
        setProgressText(prev => ({ ...prev, census: 'Census refresh failed (unexpected response format).' }));
        setLoadStatus(prev => ({ ...prev, census: 'warning' }));
        return;
      }

      setProgress(prev => ({ ...prev, census: 60 }));
      setProgressText(prev => ({ ...prev, census: 'Converting raw census data...' }));
      const censusList = await createAndUpdateCensusList(censusRDSLoad);

      // Update both context provider AND Zustand store to keep them in sync
      if (censusListDispatch) {
        await censusListDispatch({ censusList });
      }
      setCensusListStore(censusList); // Also update Zustand store

      setProgress(prev => ({ ...prev, census: 85 }));
      if (currentCensus) {
        const reconciledCensus = reconcileCurrentCensusSelection(currentCensus, censusList);
        if (reconciledCensus) {
          await censusDispatch({ census: reconciledCensus });
          setCensusStore(reconciledCensus); // Also update Zustand store
        } else {
          await censusDispatch({ census: undefined });
          setCensusStore(undefined);
        }
      }
      setProgress(prev => ({ ...prev, census: 100 }));
      setProgressText(prev => ({ ...prev, census: 'Census data refreshed.' }));
      setLoadStatus(prev => ({ ...prev, census: 'success' }));
    } catch (error: unknown) {
      ailogger.error('Error loading census data:', error instanceof Error ? error : new Error(String(error)));
      // Mark as complete even on error to prevent hanging
      setProgress(prev => ({ ...prev, census: 100 }));
      const isTimeout = error instanceof Error && error.name === 'AbortError';
      setProgressText(prev => ({ ...prev, census: isTimeout ? 'Census refresh timed out.' : 'Census refresh failed (error).' }));
      setLoadStatus(prev => ({ ...prev, census: isTimeout ? 'warning' : 'error' }));
    }
  }, [
    uploadForm,
    currentPlot,
    censusDispatch,
    currentCensus?.plotCensusNumber,
    currentCensus?.dateRanges,
    currentSite?.schemaName,
    censusListDispatch,
    setCensusListStore,
    setCensusStore
  ]);

  const loadPlotsData = useCallback(async () => {
    if (!currentSite) {
      setProgress(prev => ({ ...prev, plots: 100 }));
      setProgressText(prev => ({ ...prev, plots: 'Plots refresh skipped (no active site).' }));
      setLoadStatus(prev => ({ ...prev, plots: 'skipped' }));
      return;
    }

    try {
      setProgress(prev => ({ ...prev, plots: 10 }));
      setProgressText(prev => ({ ...prev, plots: 'Loading plot list information...' }));
      const plotsResponse = await withTimeout(fetch(`/api/fetchall/plots?schema=${currentSite?.schemaName || ''}`), REFRESH_TIMEOUT_MS);

      if (!plotsResponse.ok) {
        const errorBody = await plotsResponse.json().catch(() => ({}));
        ailogger.warn(`Plots fetch returned ${plotsResponse.status}:`, errorBody);
        setProgress(prev => ({ ...prev, plots: 100 }));
        setProgressText(prev => ({ ...prev, plots: `Plots refresh failed (server returned ${plotsResponse.status}).` }));
        setLoadStatus(prev => ({ ...prev, plots: 'warning' }));
        return;
      }

      const plotsData = await plotsResponse.json();

      if (!plotsData || !Array.isArray(plotsData)) {
        ailogger.warn('Plots data response is not valid:', plotsData);
        setProgress(prev => ({ ...prev, plots: 100 }));
        setProgressText(prev => ({ ...prev, plots: 'Plots refresh failed (invalid server response).' }));
        setLoadStatus(prev => ({ ...prev, plots: 'warning' }));
        return;
      }

      setProgress(prev => ({ ...prev, plots: 70 }));
      setProgressText(prev => ({ ...prev, plots: 'Dispatching plot list information...' }));
      if (plotListDispatch) {
        await plotListDispatch({ plotList: plotsData });
      }
      setProgress(prev => ({ ...prev, plots: 100 }));
      setProgressText(prev => ({ ...prev, plots: 'Plot data refreshed.' }));
      setLoadStatus(prev => ({ ...prev, plots: 'success' }));
    } catch (error: unknown) {
      ailogger.error('Error loading plots data:', error instanceof Error ? error : new Error(String(error)));
      setProgress(prev => ({ ...prev, plots: 100 }));
      const isTimeout = error instanceof Error && error.name === 'AbortError';
      setProgressText(prev => ({ ...prev, plots: isTimeout ? 'Plots refresh timed out.' : 'Plots refresh failed (error).' }));
      setLoadStatus(prev => ({ ...prev, plots: isTimeout ? 'warning' : 'error' }));
    }
  }, [currentSite, plotListDispatch]);

  const loadQuadratsData = useCallback(async () => {
    if (!currentPlot || !currentCensus) {
      setProgress(prev => ({ ...prev, quadrats: 100 }));
      setProgressText(prev => ({ ...prev, quadrats: 'Quadrats refresh skipped (no active plot/census).' }));
      setLoadStatus(prev => ({ ...prev, quadrats: 'skipped' }));
      return;
    }

    try {
      setProgress(prev => ({ ...prev, quadrats: 10 }));
      setProgressText(prev => ({ ...prev, quadrats: 'Loading quadrat list information...' }));
      const quadratsResponse = await withTimeout(
        fetch(`/api/fetchall/quadrats/${currentPlot.plotID}/${currentCensus.plotCensusNumber}?schema=${currentSite?.schemaName || ''}`),
        REFRESH_TIMEOUT_MS
      );

      if (!quadratsResponse.ok) {
        const errorBody = await quadratsResponse.json().catch(() => ({}));
        ailogger.warn(`Quadrats fetch returned ${quadratsResponse.status}:`, errorBody);
        setProgress(prev => ({ ...prev, quadrats: 100 }));
        setProgressText(prev => ({ ...prev, quadrats: `Quadrats refresh failed (server returned ${quadratsResponse.status}).` }));
        setLoadStatus(prev => ({ ...prev, quadrats: 'warning' }));
        return;
      }

      const quadratsData = await quadratsResponse.json();

      if (!quadratsData || !Array.isArray(quadratsData)) {
        ailogger.warn('Quadrats data response is not valid:', quadratsData);
        setProgress(prev => ({ ...prev, quadrats: 100 }));
        setProgressText(prev => ({ ...prev, quadrats: 'Quadrats refresh failed (invalid server response).' }));
        setLoadStatus(prev => ({ ...prev, quadrats: 'warning' }));
        return;
      }

      setProgress(prev => ({ ...prev, quadrats: 70 }));
      setProgressText(prev => ({ ...prev, quadrats: 'Dispatching quadrat list information...' }));
      if (quadratListDispatch) {
        await quadratListDispatch({ quadratList: quadratsData });
      }
      setProgress(prev => ({ ...prev, quadrats: 100 }));
      setProgressText(prev => ({ ...prev, quadrats: 'Quadrat data refreshed.' }));
      setLoadStatus(prev => ({ ...prev, quadrats: 'success' }));
    } catch (error: unknown) {
      ailogger.error('Error loading quadrats data:', error instanceof Error ? error : new Error(String(error)));
      setProgress(prev => ({ ...prev, quadrats: 100 }));
      const isTimeout = error instanceof Error && error.name === 'AbortError';
      setProgressText(prev => ({ ...prev, quadrats: isTimeout ? 'Quadrats refresh timed out.' : 'Quadrats refresh failed (error).' }));
      setLoadStatus(prev => ({ ...prev, quadrats: isTimeout ? 'warning' : 'error' }));
    }
  }, [currentPlot, currentCensus, currentSite?.schemaName, quadratListDispatch]);

  // Run post-upload refresh exactly once on mount.
  // loadCensusData mutates currentCensus (via censusDispatch), so including
  // currentCensus?.dateRanges in deps caused an infinite loop: effect runs →
  // census dispatch updates context → dateRanges changes → effect re-runs.
  const hasRunRef = useRef(false);
  useEffect(() => {
    if (hasRunRef.current) return;
    hasRunRef.current = true;

    const abortController = new AbortController();

    setProgress({ census: 0, plots: 0, quadrats: 0 });
    setAllLoadsCompleted(false);

    const runAsyncTasks = async () => {
      try {
        setProgress(prev => ({ ...prev, census: 5 }));
        void cleanupTemporaryMeasurements(abortController.signal).catch((error: unknown) => {
          if (!abortController.signal.aborted) {
            ailogger.error('[UploadComplete] Unexpected cleanup error:', error instanceof Error ? error : new Error(String(error)));
          }
        });
        if (abortController.signal.aborted) return;
        try {
          triggerRefresh();
        } catch (error: unknown) {
          ailogger.error('[UploadComplete] Failed to trigger validity refresh:', error instanceof Error ? error : new Error(String(error)));
        }
        await Promise.allSettled([loadCensusData(), loadPlotsData(), loadQuadratsData()]);
        if (!abortController.signal.aborted) {
          setAllLoadsCompleted(true);
        }
      } catch (error: any) {
        if (error?.name !== 'AbortError') {
          ailogger.error(error);
        }
      }
    };
    runAsyncTasks().catch(ailogger.error);

    return () => abortController.abort();

    // loadCensusData updates currentCensus context which would re-trigger this effect
  }, []);

  // Calculate overall progress as average of the three data loads
  const overallProgress = (progress.census + progress.plots + progress.quadrats) / 3;

  // Check if any loads had issues
  const hasErrors = Object.values(loadStatus).some(status => status === 'error');
  const hasWarnings = Object.values(loadStatus).some(status => status === 'warning');
  const hasIssues = hasErrors || hasWarnings;

  // Get list of failed/warning refreshes for display
  const issueMessages: string[] = [];
  if (loadStatus.census === 'error' || loadStatus.census === 'warning') {
    issueMessages.push(progressText.census);
  }
  if (loadStatus.plots === 'error' || loadStatus.plots === 'warning') {
    issueMessages.push(progressText.plots);
  }
  if (loadStatus.quadrats === 'error' || loadStatus.quadrats === 'warning') {
    issueMessages.push(progressText.quadrats);
  }

  return (
    <Box
      sx={{
        display: 'flex',
        flex: 1,
        flexDirection: 'column',
        alignItems: 'center',
        width: '100%',
        px: 3
      }}
    >
      {!allLoadsCompleted ? (
        <Stack spacing={4} sx={{ width: '100%', alignItems: 'center', mt: 4 }} role="status" aria-live="polite">
          {/* Header */}
          <Box sx={{ textAlign: 'center' }}>
            <Typography level="h3" color="success" sx={{ mb: 1 }}>
              Upload Complete!
            </Typography>
            <Typography level="body-lg" sx={{ mb: 1 }}>
              Refreshing application data...
            </Typography>
            <Typography level="body-lg" color="primary" sx={{ fontWeight: 600 }}>
              {overallProgress.toFixed(0)}% Complete
            </Typography>
          </Box>

          {/* Main Progress Bar - Full Width */}
          <Box sx={{ width: '100%' }}>
            <LinearProgress
              determinate
              size="lg"
              variant="soft"
              color="success"
              value={overallProgress}
              sx={{
                width: '100%',
                height: 12,
                borderRadius: 'md'
              }}
              aria-label="Data refresh progress"
              aria-valuenow={overallProgress}
              aria-valuemin={0}
              aria-valuemax={100}
            />
          </Box>

          {/* Current task being run */}
          <Typography level="body-sm" color="neutral" sx={{ textAlign: 'center' }}>
            {progress.census < 100
              ? progressText.census || 'Loading census data...'
              : progress.plots < 100
                ? progressText.plots || 'Loading plot data...'
                : progressText.quadrats || 'Loading quadrat data...'}
          </Typography>
          {validationNotice}
        </Stack>
      ) : (
        <Stack spacing={3} sx={{ alignItems: 'center', textAlign: 'center', mt: 4, width: '100%' }}>
          <Typography level="h2" color={hasIssues ? 'warning' : 'success'}>
            {hasIssues ? 'Upload Complete (with warnings)' : 'Upload Complete!'}
          </Typography>
          {hasIssues ? (
            <Typography level="body-lg">{UPLOAD_SUCCESS_WITH_REFRESH_ISSUES_TEXT}</Typography>
          ) : !uploadOutcome ? (
            <Typography level="body-lg">{GENERIC_UPLOAD_SUCCESS_TEXT}</Typography>
          ) : null}
          {uploadOutcome?.kind === 'ingestion' && <IngestionOutcomeSummary outcome={uploadOutcome} />}
          {uploadOutcome?.kind === 'revisions' && <RevisionApplyCounts {...uploadOutcome} />}

          {/* Show warning alert if any refreshes failed */}
          {hasIssues && (
            <Alert color="warning" variant="soft" startDecorator={<WarningIcon />} sx={{ width: '100%', textAlign: 'left' }}>
              <Box>
                <Typography level="title-sm" color="warning">
                  Data Refresh Issues
                </Typography>
                <Typography level="body-sm" sx={{ mt: 0.5 }}>
                  Some application data could not be refreshed. You may need to refresh the page to see all updates.
                </Typography>
                {issueMessages.length > 0 && (
                  <Box sx={{ mt: 1 }}>
                    {issueMessages.map((msg, idx) => (
                      <Typography key={idx} level="body-xs" sx={{ ml: 1 }}>
                        • {msg}
                      </Typography>
                    ))}
                  </Box>
                )}
              </Box>
            </Alert>
          )}

          <SourceFileStorageNotice sourceFilesNotStored={sourceFilesNotStored} />

          {validationNotice}

          <Button variant="solid" color={hasIssues ? 'warning' : 'success'} size="lg" onClick={() => handleCloseUploadModal()} sx={{ mt: 2 }}>
            Close
          </Button>
        </Stack>
      )}
    </Box>
  );
}
