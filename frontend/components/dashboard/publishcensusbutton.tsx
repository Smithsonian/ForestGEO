'use client';

/**
 * "Publish census" — UI affordance for the Smithsonian SQL export pipeline.
 *
 * Emits a destination-loadable `.sql` artifact targeting the on-prem
 * Smithsonian MySQL. Rebuilding ViewFullTable is a separate operator-triggered
 * artifact.
 *
 * The `ctfs-*` names on the route path, the `X-CTFS-Precondition-Warnings`
 * header and the module directory are a historical misnomer: the destination is
 * the Smithsonian database, whose table shapes derive from the legacy CTFS
 * schema. Renaming them is a breaking change and has not been done.
 *
 * The button calls the export endpoint, streams the response into a Blob, and
 * triggers a browser download. Server-side preconditions ("Finished Census"
 * checks) surface here as a structured 400 with a `reasons` array; the modal
 * lists each disqualifying CoreMeasurementID so operators can fix the row in
 * the app and retry. A census where less than half the rows are exportable
 * answers 409 instead (#545): the modal shows the shortfall and the operator
 * must tick a confirmation before the publish is sent again.
 */

import { useCallback, useState } from 'react';
import { Alert, Box, Button, Checkbox, DialogActions, DialogContent, DialogTitle, Input, Modal, ModalDialog, Stack, Typography } from '@mui/joy';
import PublishIcon from '@mui/icons-material/Publish';
import WarningIcon from '@mui/icons-material/Warning';
import ailogger from '@/ailogger';
import { HTTPResponses } from '@/config/macros';
import {
  isShortfallConfirmationBody,
  orderShortfallFirst,
  SHORTFALL_ACKNOWLEDGED_PARAM,
  SHORTFALL_ACKNOWLEDGED_VALUE,
  shortfallConfirmationLabel,
  type ShortfallConfirmationBody
} from '@/config/publishcensus';
import type { PreconditionFailure, PublishWarningEntry } from '@/lib/ctfs-export/precondition';

const DEFAULT_DESTINATION_PLOT_ID = '1';
const MAX_VISIBLE_WARNING_IDS = 20;

interface PublishCensusButtonProps {
  schema: string;
  appPlotId: number;
  appCensusId: number;
  plotCensusNumber: string | number;
  /** Permits the elevated allowReload/reloadDryRun options. False for ordinary users. */
  canReload?: boolean;
  /** Disable the button when census/plot context is missing. */
  disabled?: boolean;
}

interface PreconditionErrorBody {
  error: string;
  reasons?: PreconditionFailure[];
}

type PublishStatus = 'idle' | 'pending' | 'success' | 'error' | 'awaiting-confirmation';

export default function PublishCensusButton(props: PublishCensusButtonProps) {
  const { schema, appPlotId, appCensusId, plotCensusNumber, canReload = false, disabled = false } = props;

  const [isOpen, setIsOpen] = useState(false);
  const [destinationPlotId, setDestinationPlotId] = useState(DEFAULT_DESTINATION_PLOT_ID);
  const [allowReload, setAllowReload] = useState(false);
  const [reloadDryRun, setReloadDryRun] = useState(false);
  const [status, setStatus] = useState<PublishStatus>('idle');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reasons, setReasons] = useState<PreconditionFailure[]>([]);
  const [downloadWarnings, setDownloadWarnings] = useState<{ entries: PublishWarningEntry[]; dryRun: boolean } | null>(null);
  const [shortfall, setShortfall] = useState<ShortfallConfirmationBody | null>(null);
  const [shortfallConfirmed, setShortfallConfirmed] = useState(false);

  const reset = useCallback(() => {
    setStatus('idle');
    setErrorMessage(null);
    setReasons([]);
    setDownloadWarnings(null);
    setShortfall(null);
    setShortfallConfirmed(false);
  }, []);

  const handleClose = useCallback(() => {
    if (status === 'pending') return;
    setIsOpen(false);
    reset();
  }, [status, reset]);

  const handlePublish = useCallback(async () => {
    setStatus('pending');
    setErrorMessage(null);
    setReasons([]);
    setDownloadWarnings(null);

    const parsed = Number.parseInt(destinationPlotId, 10);
    if (!Number.isInteger(parsed) || parsed < 0 || String(parsed) !== destinationPlotId) {
      setStatus('error');
      setErrorMessage('Destination Smithsonian Plot ID must be a non-negative integer.');
      return;
    }

    const submittedDryRun = canReload && reloadDryRun;
    const query = new URLSearchParams({ destinationPlotID: String(parsed) });
    if (canReload && allowReload) query.set('allowReload', 'true');
    if (submittedDryRun) query.set('reloadDryRun', 'true');
    if (shortfall && shortfallConfirmed) query.set(SHORTFALL_ACKNOWLEDGED_PARAM, SHORTFALL_ACKNOWLEDGED_VALUE);

    const url = `/api/export/ctfs-sql/${encodeURIComponent(schema)}/${appPlotId}/${appCensusId}?${query.toString()}`;

    try {
      const response = await fetch(url);
      if (!response.ok) {
        let body: PreconditionErrorBody | undefined;
        try {
          body = (await response.json()) as PreconditionErrorBody;
        } catch {
          body = undefined;
        }
        if (response.status === HTTPResponses.CONFLICT && isShortfallConfirmationBody(body)) {
          setShortfall(body);
          setShortfallConfirmed(false);
          setStatus('awaiting-confirmation');
          return;
        }
        setStatus('error');
        setErrorMessage(body?.error ?? `Export failed with HTTP ${response.status}`);
        setReasons(body?.reasons ?? []);
        return;
      }

      const warnHeader = response.headers.get('X-CTFS-Precondition-Warnings');
      if (warnHeader) {
        try {
          setDownloadWarnings({ entries: orderShortfallFirst(JSON.parse(warnHeader) as PublishWarningEntry[]), dryRun: submittedDryRun });
        } catch {
          // Malformed header — surface nothing rather than crash the download.
        }
      }

      // Successful artifact — pull filename from Content-Disposition, fall back
      // to a deterministic name. The endpoint always sets attachment;filename=
      // for downloads.
      const disposition = response.headers.get('Content-Disposition') ?? '';
      const match = /filename=([^;]+)/i.exec(disposition);
      const filename = match ? match[1].trim() : `smithsonian-export-${parsed}-${plotCensusNumber}.sql`;

      const blob = await response.blob();
      const objectUrl = URL.createObjectURL(blob);
      try {
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = filename;
        document.body.appendChild(anchor);
        anchor.click();
        document.body.removeChild(anchor);
      } finally {
        // Always revoke — even if click() throws.
        URL.revokeObjectURL(objectUrl);
      }

      setStatus('success');
    } catch (err: unknown) {
      const error = err instanceof Error ? err : new Error(String(err));
      ailogger.error('Publish census export failed', error, { schema, appPlotId, appCensusId });
      setStatus('error');
      setErrorMessage(error.message);
    }
  }, [destinationPlotId, allowReload, reloadDryRun, canReload, shortfall, shortfallConfirmed, schema, appPlotId, appCensusId, plotCensusNumber]);

  const awaitingShortfallConfirmation = status === 'awaiting-confirmation' && !shortfallConfirmed;
  const warningGroups = downloadWarnings
    ? [
        {
          heading: downloadWarnings.dryRun ? 'Dry run: warnings' : 'Published with these warnings',
          entries: downloadWarnings.entries.filter(warning => !downloadWarnings.dryRun || warning.blocking !== true)
        },
        {
          heading: 'Dry run: these would block a real publish',
          entries: downloadWarnings.entries.filter(warning => downloadWarnings.dryRun && warning.blocking === true)
        }
      ].filter(({ entries }) => entries.length > 0)
    : [];

  return (
    <>
      <Button
        variant="solid"
        color="primary"
        startDecorator={<PublishIcon />}
        onClick={() => setIsOpen(true)}
        disabled={disabled}
        sx={{ alignSelf: 'flex-start' }}
      >
        Publish census
      </Button>

      <Modal open={isOpen} onClose={handleClose}>
        <ModalDialog sx={{ minWidth: 480, maxWidth: 720 }}>
          <DialogTitle>Publish census to the Smithsonian database</DialogTitle>
          <DialogContent>
            <Stack spacing={2}>
              <Typography level="body-sm">
                Generates a <code>.sql</code> artifact you can run against the on-prem Smithsonian MySQL. Rebuild <code>ViewFullTable</code> separately after
                confirming the load succeeded.
              </Typography>

              <Box>
                <Typography level="body-xs" sx={{ mb: 0.5 }}>
                  Source app census
                </Typography>
                <Typography level="body-sm">
                  Schema <code>{schema}</code>, PlotID <code>{appPlotId}</code>, CensusID <code>{appCensusId}</code> (PlotCensusNumber{' '}
                  <code>{plotCensusNumber}</code>)
                </Typography>
              </Box>

              <Box>
                <Typography level="body-xs" sx={{ mb: 0.5 }}>
                  Destination Smithsonian Plot ID
                </Typography>
                <Input
                  aria-label="Destination Smithsonian Plot ID"
                  value={destinationPlotId}
                  onChange={e => setDestinationPlotId(e.target.value)}
                  placeholder="1"
                  slotProps={{ input: { inputMode: 'numeric', pattern: '[0-9]*' } }}
                />
                <Typography level="body-xs" sx={{ mt: 0.5, color: 'neutral.500' }}>
                  Must match an existing PlotID on the destination MySQL. Most sites use <code>1</code>.
                </Typography>
              </Box>

              {canReload && (
                <Stack spacing={1}>
                  {/* eslint-disable-next-line jsx-a11y/control-has-associated-label -- Joy UI Checkbox `label` prop renders an associated <label> at runtime; the linter just doesn't parse the component */}
                  <Checkbox
                    label="Allow reload (DELETE+reinsert DBH/DBHAttributes for this census)"
                    checked={allowReload}
                    onChange={e => setAllowReload(e.target.checked)}
                  />
                  {/* eslint-disable-next-line jsx-a11y/control-has-associated-label -- Joy UI Checkbox `label` prop renders an associated <label> at runtime */}
                  <Checkbox label="Dry run (preview reload impact without writing)" checked={reloadDryRun} onChange={e => setReloadDryRun(e.target.checked)} />
                  {allowReload && (
                    <Alert color="warning" variant="soft" startDecorator={<WarningIcon />}>
                      Reload will DELETE existing DBH and DBHAttributes rows for this census on the destination. Identity rows (Tree, Stem) are not deleted.
                    </Alert>
                  )}
                </Stack>
              )}

              {shortfall && status !== 'success' && (
                <Alert color="warning" variant="soft" startDecorator={<WarningIcon />}>
                  <Stack spacing={1}>
                    <Typography level="title-sm">
                      Only {shortfall.exportableCount} of {shortfall.totalActiveCount} measurements will be published
                    </Typography>
                    {shortfall.reasons.map(reason => (
                      <Typography key={reason.kind} level="body-sm">
                        {reason.message}
                      </Typography>
                    ))}
                    {/* eslint-disable-next-line jsx-a11y/control-has-associated-label -- Joy UI Checkbox `label` prop renders an associated <label> at runtime */}
                    <Checkbox
                      label={shortfallConfirmationLabel(shortfall.exportableCount, shortfall.totalActiveCount)}
                      checked={shortfallConfirmed}
                      onChange={e => setShortfallConfirmed(e.target.checked)}
                    />
                  </Stack>
                </Alert>
              )}

              {status === 'error' && (
                <Alert color="danger" variant="soft" startDecorator={<WarningIcon />}>
                  <Box>
                    <Typography level="title-sm">{errorMessage ?? 'Export failed'}</Typography>
                    {reasons.length > 0 && (
                      <Box sx={{ mt: 1 }}>
                        {reasons.map(reason => (
                          <Box key={reason.kind} sx={{ mt: 1 }}>
                            <Typography level="body-sm" sx={{ fontWeight: 600 }}>
                              {reason.kind}: {reason.message}
                            </Typography>
                            {reason.coreMeasurementIds.length > 0 && (
                              <Typography level="body-xs" sx={{ ml: 1, color: 'neutral.500' }}>
                                CoreMeasurementIDs: {reason.coreMeasurementIds.slice(0, 20).join(', ')}
                                {reason.coreMeasurementIds.length > 20 && ` (+${reason.coreMeasurementIds.length - 20} more)`}
                              </Typography>
                            )}
                          </Box>
                        ))}
                      </Box>
                    )}
                  </Box>
                </Alert>
              )}

              {status === 'success' && (
                <Alert color="success" variant="soft">
                  Artifact downloaded. Run it against the destination MySQL when ready.
                </Alert>
              )}

              {warningGroups.map(({ heading, entries }) => (
                <Alert key={heading} color="warning" variant="soft" startDecorator={<WarningIcon />}>
                  <Box>
                    <Typography level="title-sm">{heading}</Typography>
                    <Box sx={{ mt: 1 }}>
                      {entries.map(warning => {
                        const examplesOnly = warning.kind === 'omitted-stem-codes';
                        return (
                          <Box key={warning.kind} sx={{ mt: 1 }}>
                            <Typography level="body-sm" sx={{ fontWeight: 600 }}>
                              {warning.kind}: {warning.message}
                            </Typography>
                            {warning.coreMeasurementIds.length > 0 && (
                              <Typography level="body-xs" sx={{ ml: 1, color: 'neutral.500' }}>
                                {examplesOnly ? 'Example CoreMeasurementIDs' : 'CoreMeasurementIDs'}:{' '}
                                {warning.coreMeasurementIds.slice(0, MAX_VISIBLE_WARNING_IDS).join(', ')}
                                {!examplesOnly &&
                                  warning.coreMeasurementIds.length > MAX_VISIBLE_WARNING_IDS &&
                                  ` (+${warning.coreMeasurementIds.length - MAX_VISIBLE_WARNING_IDS} more)`}
                              </Typography>
                            )}
                          </Box>
                        );
                      })}
                    </Box>
                  </Box>
                </Alert>
              ))}
            </Stack>
          </DialogContent>
          <DialogActions>
            <Button
              variant="solid"
              color="primary"
              onClick={handlePublish}
              loading={status === 'pending'}
              disabled={status === 'success' || awaitingShortfallConfirmation}
            >
              {reloadDryRun ? 'Download dry-run artifact' : 'Download SQL artifact'}
            </Button>
            <Button variant="plain" color="neutral" onClick={handleClose} disabled={status === 'pending'}>
              Close
            </Button>
          </DialogActions>
        </ModalDialog>
      </Modal>
    </>
  );
}
