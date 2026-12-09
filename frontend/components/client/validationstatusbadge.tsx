'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { Badge, Chip, CircularProgress, IconButton, Stack, Typography, Modal, ModalClose, Sheet } from '@mui/joy';
import CheckCircleOutlined from '@mui/icons-material/CheckCircleOutlined';
import ErrorOutline from '@mui/icons-material/ErrorOutline';
import ScienceOutlined from '@mui/icons-material/ScienceOutlined';
import { useBackgroundValidationState } from '@/config/store/appstore';
import { ValidationRunner } from '@/config/validation-runner';
import type { ReconcileTrigger } from '@/config/validation-run-decision';
import type { ValidationRunScope } from '@/config/validation-runner-utils';
import { VALIDATION_RUN_MESSAGES } from '@/config/validationrunmessages';
import ValidationRunNotice from '@/components/client/validationrunnotice';
import { toError } from '@/lib/errorhelpers';
import ailogger from '@/ailogger';

const DB_POLL_INTERVAL_MS = 10_000;
const VISIBILITY_CHANGE_EVENT = 'visibilitychange';
const STATUS_BUTTON_LABEL = 'Validation status';

async function reconcileAndLog(scope: ValidationRunScope, trigger: ReconcileTrigger): Promise<void> {
  try {
    await ValidationRunner.reconcile(scope, trigger);
  } catch (error: unknown) {
    ailogger.error(`[ValidationStatusBadge] Could not read the validation run (${trigger}):`, toError(error));
  }
}

/**
 * Persistent badge that shows the validation state of the selected census.
 *
 * Mount this in a long-lived component (sidebar).  It renders the store and asks the runner to reconcile with the
 * database on mount, when the tab becomes visible, and on a timer while this tab watches a run it does not drive or
 * owes one that has not started.
 */
export default function ValidationStatusBadge({ schema, plotID, censusID }: { schema?: string; plotID?: number; censusID?: number }) {
  const { status, progress, errors, scope: shownScope, drivenByThisTab, hasPendingRequest } = useBackgroundValidationState();
  const [detailOpen, setDetailOpen] = useState(false);
  const scope = useMemo<ValidationRunScope | null>(() => (schema && plotID && censusID ? { schema, plotID, censusID } : null), [schema, plotID, censusID]);

  const showsThisCensus =
    scope !== null && shownScope !== null && shownScope.schema === scope.schema && shownScope.plotID === scope.plotID && shownScope.censusID === scope.censusID;
  const watchesOrOwesARun = !drivenByThisTab && (status === 'running' || status === 'waiting' || status === 'not_started' || hasPendingRequest);
  const shouldPoll = showsThisCensus && watchesOrOwesARun;

  useEffect(() => {
    if (!scope) return;
    void reconcileAndLog(scope, 'page-load');
  }, [scope]);

  useEffect(() => {
    if (!scope || !shouldPoll) return;
    const pollTimer = setInterval(() => void reconcileAndLog(scope, 'poll'), DB_POLL_INTERVAL_MS);
    return () => clearInterval(pollTimer);
  }, [scope, shouldPoll]);

  useEffect(() => {
    if (!scope) return;
    const reconcileWhenVisible = () => {
      if (!document.hidden) void reconcileAndLog(scope, 'visible');
    };
    document.addEventListener(VISIBILITY_CHANGE_EVENT, reconcileWhenVisible);
    return () => document.removeEventListener(VISIBILITY_CHANGE_EVENT, reconcileWhenVisible);
  }, [scope]);

  if (!scope || !showsThisCensus || status === 'idle') return null;
  const awaitsStart = status === 'waiting' || status === 'not_started';

  return (
    <>
      {awaitsStart ? (
        // eslint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-static-element-interactions -- Joy Chip routes a top-level onClick to its internal action <button>, which supplies native keyboard activation.
        <Chip size="sm" variant="soft" color="warning" onClick={() => setDetailOpen(true)} sx={{ minWidth: 0, maxWidth: '100%' }}>
          {status === 'waiting' ? VALIDATION_RUN_MESSAGES.waitingChip : VALIDATION_RUN_MESSAGES.notStartedChip}
        </Chip>
      ) : (
        <IconButton size="sm" variant="plain" onClick={() => setDetailOpen(true)} aria-label={STATUS_BUTTON_LABEL} sx={{ position: 'relative' }}>
          {status === 'running' && (
            <Badge badgeContent={`${progress.completed}/${progress.total}`} size="sm" color="primary">
              <CircularProgress size="sm" />
            </Badge>
          )}
          {status === 'completed' && <CheckCircleOutlined color="success" />}
          {status === 'failed' && <ErrorOutline color="warning" />}
        </IconButton>
      )}

      <Modal open={detailOpen} onClose={() => setDetailOpen(false)}>
        <Sheet
          variant="outlined"
          sx={{
            position: 'absolute',
            top: '50%',
            left: '50%',
            transform: 'translate(-50%, -50%)',
            minWidth: 300,
            maxWidth: 400,
            borderRadius: 'md',
            p: 3,
            boxShadow: 'lg'
          }}
        >
          <ModalClose />
          <Stack spacing={1.5}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
              <ScienceOutlined fontSize="small" />
              <Typography level="title-sm">Background Validation</Typography>
            </Stack>

            {status === 'running' && (
              <>
                <Chip variant="soft" color="primary" size="sm">
                  {progress.completed} of {progress.total} steps complete
                </Chip>
                {drivenByThisTab && progress.current && (
                  <Typography level="body-xs" color="neutral">
                    Running: {progress.current}
                  </Typography>
                )}
              </>
            )}

            {status === 'completed' && (
              <Chip variant="soft" color="success" size="sm">
                All {progress.total} validations passed
              </Chip>
            )}

            {status === 'failed' && (
              <>
                <Chip variant="soft" color="danger" size="sm">
                  {errors.length} validation{errors.length !== 1 ? 's' : ''} failed
                </Chip>
                {errors.slice(0, 3).map((err, idx) => (
                  <Typography key={idx} level="body-xs" color="danger">
                    {err}
                  </Typography>
                ))}
                {errors.length > 3 && (
                  <Typography level="body-xs" color="neutral">
                    ...and {errors.length - 3} more
                  </Typography>
                )}
              </>
            )}

            <ValidationRunNotice scope={scope} surface="badge" />
          </Stack>
        </Sheet>
      </Modal>
    </>
  );
}
