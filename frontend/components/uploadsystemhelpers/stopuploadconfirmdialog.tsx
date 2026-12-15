'use client';

import React, { useCallback } from 'react';
import { Button, DialogActions, DialogContent, DialogTitle, Modal, ModalDialog, Typography } from '@mui/joy';
import { UploadCloseConsequence } from '@/config/macros/uploadsystemmacros';

export const STOP_UPLOAD_DIALOG_TITLE = 'Stop this upload?';
export const KEEP_UPLOADING_LABEL = 'Keep uploading';
export const STOP_UPLOAD_LABEL = 'Stop upload';

/** Said by the upload job badge for a Clean Re-Upload. It promises nothing about data that is still in place. */
export const REPLACED_DATA_NOT_RESTORED_TEXT = 'The upload has not finished. Stopping it will not bring back any data that has already been replaced.';

export const STOP_UPLOAD_CONSEQUENCE_TEXT: Record<UploadCloseConsequence, string> = {
  [UploadCloseConsequence.EXISTING_DATA_UNCHANGED]:
    'The upload has not finished. Your existing data has not been changed, and it will stay as it is if you stop now.',
  [UploadCloseConsequence.CENSUS_MAY_BE_INCOMPLETE]:
    'The upload has not finished and the old data may already have been removed. If you stop now this census may be incomplete, and you will need to upload the file again.',
  [UploadCloseConsequence.CHANGES_MAY_BE_PARTLY_SAVED]: 'The upload has not finished. Changes already saved will be kept, and the rest may not be saved.',
  [UploadCloseConsequence.REPLACED_DATA_NOT_RESTORED]: REPLACED_DATA_NOT_RESTORED_TEXT
};

interface StopUploadConfirmDialogProps {
  /** What stopping now would leave behind; null closes the dialog because the upload is no longer running. */
  consequence: UploadCloseConsequence | null;
  onKeepUploading: () => void;
  onStopUpload: () => void;
}

export default function StopUploadConfirmDialog(props: Readonly<StopUploadConfirmDialogProps>) {
  const { consequence, onKeepUploading, onStopUpload } = props;
  const focusWhenShown = useCallback((button: HTMLButtonElement | null) => button?.focus(), []);

  return (
    <Modal open={consequence !== null} onClose={onKeepUploading}>
      <ModalDialog
        role="alertdialog"
        aria-labelledby="stop-upload-title"
        aria-describedby="stop-upload-description"
        sx={{ width: 'min(480px, calc(100vw - 32px))', maxWidth: 'calc(100vw - 32px)' }}
      >
        <DialogTitle id="stop-upload-title">{STOP_UPLOAD_DIALOG_TITLE}</DialogTitle>
        <DialogContent id="stop-upload-description">
          <Typography level="body-md">{consequence ? STOP_UPLOAD_CONSEQUENCE_TEXT[consequence] : ''}</Typography>
        </DialogContent>
        <DialogActions>
          <Button ref={focusWhenShown} variant="solid" color="primary" onClick={onKeepUploading}>
            {KEEP_UPLOADING_LABEL}
          </Button>
          <Button variant="outlined" color="danger" onClick={onStopUpload}>
            {STOP_UPLOAD_LABEL}
          </Button>
        </DialogActions>
      </ModalDialog>
    </Modal>
  );
}
