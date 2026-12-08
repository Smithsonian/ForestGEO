'use client';

import { Box, Button, Card, CardActions, CardContent, Chip, IconButton, Modal, ModalDialog, Stack, Typography } from '@mui/joy';
import CloseIcon from '@mui/icons-material/Close';
import { useEffect, useState } from 'react';

import UploadParent from '../uploadsystem/uploadparent';
import { FormType, SourceFormat, getDataGridForForm } from '@/config/macros/formdetails';
import { UploadMode, UploadModeLabels } from '@/config/uploadmodes';
import RenderGridFormExplanations from '@/components/client/rendergridformexplanations';
import { UploadCloseConsequence } from '@/config/macros/uploadsystemmacros';
import StopUploadConfirmDialog from './stopuploadconfirmdialog';

interface UPMProps {
  isUploadModalOpen: boolean;
  handleCloseUploadModal: () => void;
  formType: FormType;
  sourceFormat?: SourceFormat;
  skipToProcessing?: boolean;
  onUploadComplete?: () => void;
}

const MEASUREMENTS_REVISION_DESCRIPTION =
  'Updates measurements matched by the Stem ID column from a ForestGEO export (or, if the file has no Stem IDs, by Tree Tag + Stem Tag, case-insensitive) and adds any new rows from the file.';

function describeKeyedRevision(matchLabel: string): string {
  return `Updates existing records matched by ${matchLabel} (case-insensitive) and adds any new rows from the file.`;
}

function getRevisionModeDescription(formType: FormType): string {
  switch (formType) {
    case FormType.attributes:
      return describeKeyedRevision('Code');
    case FormType.species:
      return describeKeyedRevision('SpeciesCode');
    case FormType.personnel:
      return describeKeyedRevision('FirstName + LastName');
    case FormType.quadrats:
      return describeKeyedRevision('QuadratName');
    case FormType.measurements:
      return MEASUREMENTS_REVISION_DESCRIPTION;
    default:
      return describeKeyedRevision('matching key');
  }
}

export default function UploadParentModal(props: UPMProps) {
  const { formType, sourceFormat = SourceFormat.csv, handleCloseUploadModal, isUploadModalOpen, skipToProcessing, onUploadComplete } = props;
  const isArcgisMode = sourceFormat === SourceFormat.arcgis_xlsx;
  const overrideUploadForm = isArcgisMode ? FormType.measurements : formType;
  const requiresModeSelection = !skipToProcessing;
  const revisionModeDescription = getRevisionModeDescription(formType);
  const referenceGridType = getDataGridForForm(overrideUploadForm);
  const [uploadMode, setUploadMode] = useState<UploadMode | undefined>(requiresModeSelection ? undefined : UploadMode.CLEAN_REUPLOAD);
  const [closeConsequence, setCloseConsequence] = useState<UploadCloseConsequence | null>(null);
  const [stopUploadQuestionRequested, setStopUploadQuestionRequested] = useState(false);
  const isUploadRunning = closeConsequence !== null;

  useEffect(() => {
    if (!isUploadModalOpen) {
      setUploadMode(requiresModeSelection ? undefined : UploadMode.CLEAN_REUPLOAD);
      setCloseConsequence(null);
    }
  }, [isUploadModalOpen, requiresModeSelection]);

  useEffect(() => {
    if (!isUploadRunning) setStopUploadQuestionRequested(false);
  }, [isUploadRunning]);

  const requestClose = () => {
    if (isUploadRunning) {
      setStopUploadQuestionRequested(true);
      return;
    }
    handleCloseUploadModal();
  };

  return (
    <>
      <Modal
        open={isUploadModalOpen}
        onClose={requestClose}
        aria-labelledby="upload-dialog-title"
        aria-describedby="upload-dialog-description"
        sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center' }}
      >
        <ModalDialog
          size="lg"
          sx={{
            width: 'min(880px, calc(100vw - 32px))',
            maxWidth: 'calc(100vw - 32px)',
            maxHeight: 'min(760px, calc(100vh - 32px))',
            overflow: 'auto',
            p: { xs: 2, sm: 3 }
          }}
          role="dialog"
          aria-labelledby="upload-dialog-title"
          aria-describedby="upload-dialog-description"
        >
          <IconButton
            aria-label={isArcgisMode ? 'Close ArcGIS workbook upload dialog' : `Close ${formType} upload dialog`}
            onClick={requestClose}
            sx={{ position: 'absolute', top: 8, right: 8 }}
            onKeyDown={event => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                requestClose();
              }
            }}
          >
            <CloseIcon />
          </IconButton>
          <div id="upload-dialog-title" className="sr-only">
            {isArcgisMode ? 'Upload an ArcGIS workbook (.xlsx)' : `${formType.charAt(0).toUpperCase() + formType.slice(1)} File Upload Dialog`}
          </div>
          <div id="upload-dialog-description" className="sr-only">
            {isArcgisMode
              ? 'Upload an ArcGIS Field Maps .xlsx workbook to the ForestGEO database system. Navigate using Tab key, activate buttons with Enter or Space.'
              : `Upload ${formType} data files to the ForestGEO database system. Navigate using Tab key, activate buttons with Enter or Space.`}
          </div>
          {!isArcgisMode && referenceGridType && <RenderGridFormExplanations datagridType={referenceGridType} />}
          {isArcgisMode && (
            <Typography level="body-sm" sx={{ pr: 5 }}>
              Select one ArcGIS Field Maps <strong>.xlsx</strong> workbook. The workbook preflight will inspect its sheets and map ArcGIS columns before any
              data is changed.
            </Typography>
          )}
          {uploadMode ? (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              {requiresModeSelection && (
                <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 2, pr: 5 }}>
                  <Stack spacing={0.5}>
                    <Typography level="title-sm">Upload Mode</Typography>
                    <Typography level="body-sm">
                      {UploadModeLabels[uploadMode]} selected for this {formType} upload.
                    </Typography>
                  </Stack>
                  <Button size="sm" variant="outlined" disabled={isUploadRunning} onClick={() => setUploadMode(undefined)}>
                    Change
                  </Button>
                </Box>
              )}
              <UploadParent
                onReset={handleCloseUploadModal}
                overrideUploadForm={overrideUploadForm}
                overrideUploadMode={uploadMode}
                overrideSourceFormat={sourceFormat}
                skipToProcessing={skipToProcessing}
                onUploadComplete={onUploadComplete}
                onCloseConsequenceChange={setCloseConsequence}
              />
            </Box>
          ) : (
            <Stack spacing={2} sx={{ py: 3, px: 1 }}>
              <Typography level="h3">{isArcgisMode ? 'Confirm Import Mode' : 'Choose Upload Mode'}</Typography>
              <Typography level="body-sm">
                {isArcgisMode ? 'ArcGIS workbooks are imported as a clean re-upload.' : `Select how this ${formType} CSV should be applied.`}
              </Typography>
              {/* Revisions is listed first (issue #504): it's the non-destructive,
                  recommended path -- Clean Re-Upload is reinforced instead by the
                  type-to-confirm dialog UploadParent shows before it runs. */}
              {!isArcgisMode && (
                <Card variant="outlined">
                  <CardContent>
                    <Stack spacing={1}>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <Typography level="title-md">{UploadModeLabels[UploadMode.REVISIONS]}</Typography>
                        <Chip color="success" size="sm">
                          Recommended
                        </Chip>
                      </Box>
                      <Typography level="body-sm">{revisionModeDescription}</Typography>
                    </Stack>
                  </CardContent>
                  <CardActions sx={{ justifyContent: 'flex-start' }}>
                    <Button variant="outlined" onClick={() => setUploadMode(UploadMode.REVISIONS)}>
                      Use Revisions Upload
                    </Button>
                  </CardActions>
                </Card>
              )}
              <Card variant="outlined">
                <CardContent>
                  <Stack spacing={1}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                      <Typography level="title-md">{UploadModeLabels[UploadMode.CLEAN_REUPLOAD]}</Typography>
                      <Chip color="danger" size="sm">
                        Destructive
                      </Chip>
                    </Box>
                    <Typography level="body-sm">
                      {isArcgisMode
                        ? 'Deletes all existing measurements for the selected census, then inserts the uploaded workbook as the new source of truth.'
                        : `Deletes all existing ${formType} data, then inserts the uploaded file as the new source of truth.`}
                    </Typography>
                  </Stack>
                </CardContent>
                <CardActions sx={{ justifyContent: 'flex-start' }}>
                  <Button color="danger" variant="outlined" onClick={() => setUploadMode(UploadMode.CLEAN_REUPLOAD)}>
                    Use Clean Re-Upload
                  </Button>
                </CardActions>
              </Card>
            </Stack>
          )}
        </ModalDialog>
      </Modal>
      <StopUploadConfirmDialog
        consequence={stopUploadQuestionRequested ? closeConsequence : null}
        onKeepUploading={() => setStopUploadQuestionRequested(false)}
        onStopUpload={handleCloseUploadModal}
      />
    </>
  );
}
