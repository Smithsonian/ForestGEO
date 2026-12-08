import { FormType, SourceFormat } from '@/config/macros/formdetails';
import { ReviewStates, UploadCloseConsequence } from '@/config/macros/uploadsystemmacros';
import { UploadMode } from '@/config/uploadmodes';

export interface UploadCloseConsequenceInputs {
  reviewState: ReviewStates;
  isReingestionMode: boolean;
  asyncUploadEnabled: boolean;
  uploadForm: FormType | undefined;
  uploadMode: UploadMode | undefined;
  sourceFormat: SourceFormat | undefined;
  censusReplacementStarted: boolean;
  revisionApplyRunning: boolean;
}

/**
 * What closing the upload dialog right now would leave behind, or null when closing loses nothing.
 * Only the screens that are storing or processing rows have one; the background-job step does not,
 * because its submission carries on after the dialog closes.
 */
export function deriveUploadCloseConsequence(inputs: UploadCloseConsequenceInputs): UploadCloseConsequence | null {
  if (inputs.reviewState === ReviewStates.REVISION_APPLY) {
    return inputs.revisionApplyRunning ? UploadCloseConsequence.CHANGES_MAY_BE_PARTLY_SAVED : null;
  }
  if (inputs.reviewState !== ReviewStates.UPLOAD_SQL) return null;
  if (inputs.isReingestionMode) return UploadCloseConsequence.CHANGES_MAY_BE_PARTLY_SAVED;
  if (inputs.asyncUploadEnabled) return null;
  if (inputs.sourceFormat === SourceFormat.arcgis_xlsx) return UploadCloseConsequence.CENSUS_MAY_BE_INCOMPLETE;

  const replacesCensus = inputs.uploadForm === FormType.measurements && inputs.uploadMode === UploadMode.CLEAN_REUPLOAD;
  if (!replacesCensus) return UploadCloseConsequence.CHANGES_MAY_BE_PARTLY_SAVED;
  return inputs.censusReplacementStarted ? UploadCloseConsequence.CENSUS_MAY_BE_INCOMPLETE : UploadCloseConsequence.EXISTING_DATA_UNCHANGED;
}
