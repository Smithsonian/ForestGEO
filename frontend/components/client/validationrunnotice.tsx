'use client';

import React from 'react';
import { Alert, Box, Button, Stack, Typography } from '@mui/joy';
import WarningIcon from '@mui/icons-material/Warning';
import { useBackgroundValidationState } from '@/config/store/appstore';
import { ValidationRunner } from '@/config/validation-runner';
import { VALIDATION_RUN_MESSAGES } from '@/config/validationrunmessages';
import type { ValidationRunScope } from '@/config/validation-runner-utils';
import { toError } from '@/lib/errorhelpers';
import ailogger from '@/ailogger';

export type ValidationRunNoticeSurface = 'badge' | 'completion-dialog';

interface ValidationRunNoticeContent {
  title: string | null;
  sentences: string[];
  offersRunValidation: boolean;
}

function sameScope(left: ValidationRunScope, right: ValidationRunScope): boolean {
  return left.schema === right.schema && left.plotID === right.plotID && left.censusID === right.censusID;
}

function runValidationNow(scope: ValidationRunScope): void {
  try {
    ValidationRunner.runNow(scope);
  } catch (error: unknown) {
    ailogger.error(`[ValidationRunNotice] Could not start the validation of census ${scope.censusID}:`, toError(error));
  }
}

/**
 * What the validation state of this census asks the user to know. The sidebar badge and the upload's completion
 * dialog both render it; neither holds logic of its own. Renders nothing for another census, for a run this tab
 * drives, and for a result.
 */
export default function ValidationRunNotice({ scope, surface }: Readonly<{ scope: ValidationRunScope; surface: ValidationRunNoticeSurface }>) {
  const { status, scope: shownScope, drivenByThisTab, notStartedReason, hasPendingRequest } = useBackgroundValidationState();
  if (shownScope === null || !sameScope(shownScope, scope)) return null;

  let content: ValidationRunNoticeContent | null = null;
  if (status === 'waiting') {
    content = { title: VALIDATION_RUN_MESSAGES.waitingChip, sentences: [VALIDATION_RUN_MESSAGES.waiting], offersRunValidation: true };
  } else if (status === 'not_started') {
    const reasonSentence =
      notStartedReason === 'scope-locked' ? VALIDATION_RUN_MESSAGES.notStartedScopeLocked : VALIDATION_RUN_MESSAGES.notStartedCreationFailed;
    const sentences =
      notStartedReason !== 'scope-locked' && hasPendingRequest ? [reasonSentence, VALIDATION_RUN_MESSAGES.notStartedChecksIncomplete] : [reasonSentence];
    content = { title: VALIDATION_RUN_MESSAGES.notStartedChip, sentences, offersRunValidation: true };
  } else if (status === 'running' && !drivenByThisTab && surface === 'badge') {
    content = { title: null, sentences: [VALIDATION_RUN_MESSAGES.watching], offersRunValidation: false };
  }
  if (content === null) return null;

  const body = (
    <Stack spacing={1} sx={{ alignItems: 'flex-start', textAlign: 'left' }}>
      {surface === 'completion-dialog' && content.title && (
        <Typography level="title-sm" color="warning">
          {content.title}
        </Typography>
      )}
      <Typography level={surface === 'badge' ? 'body-xs' : 'body-sm'}>{content.sentences.join(' ')}</Typography>
      {content.offersRunValidation && (
        <Button size="sm" variant="outlined" color="warning" onClick={() => runValidationNow(scope)}>
          {VALIDATION_RUN_MESSAGES.runValidationButton}
        </Button>
      )}
    </Stack>
  );

  if (surface === 'badge') return body;
  return (
    <Alert color="warning" variant="soft" startDecorator={<WarningIcon />} sx={{ width: '100%', textAlign: 'left' }}>
      <Box>{body}</Box>
    </Alert>
  );
}
