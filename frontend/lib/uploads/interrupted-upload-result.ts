export const INTERRUPTED_UPLOAD_STATUS = {
  none: 'none',
  inProgress: 'in_progress',
  interrupted: 'interrupted'
} as const;

export type InterruptedUploadResult =
  | { status: typeof INTERRUPTED_UPLOAD_STATUS.none }
  | { status: typeof INTERRUPTED_UPLOAD_STATUS.inProgress }
  | { status: typeof INTERRUPTED_UPLOAD_STATUS.interrupted; sessionID: string; censusMayBeIncomplete: boolean };

export const INTERRUPTED_UPLOAD_ENDPOINT = '/api/uploadsession/interrupted';
