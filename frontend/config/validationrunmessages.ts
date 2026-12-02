/** Every sentence the user reads about a validation that is waiting, was not started, or runs elsewhere (#611). */
export const VALIDATION_RUN_MESSAGES = {
  waitingChip: 'Validation waiting',
  notStartedChip: 'Validation not started',
  runValidationButton: 'Run validation',
  watching: 'Validation is running in another tab or session. This page shows its progress.',
  waiting:
    'Validation of this upload has not started. Another validation of this census is running, or stopped in the last few minutes. It will start when that one finishes.',
  notStartedScopeLocked: 'Validation could not start because another change to this census was being saved.',
  notStartedCreationFailed: 'Validation could not be started.',
  notStartedChecksIncomplete: 'The checks for this upload have not completed.'
} as const;
