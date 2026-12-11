import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import React from 'react';
import { FormType, SourceFormat } from '@/config/macros/formdetails';
import { UploadMode } from '@/config/uploadmodes';
import { UploadCloseConsequence } from '@/config/macros/uploadsystemmacros';
import UploadParentModal from './uploadparentmodal';
import { REPLACED_DATA_NOT_RESTORED_TEXT } from './stopuploadconfirmdialog';

// UploadParent pulls in the full upload pipeline (contexts, segments, SQL writers); this test is
// only about the mode-chooser screen UploadParentModal renders BEFORE UploadParent ever mounts, so
// replace it with a stand-in that exposes the props UploadParentModal passed it. That lets a test
// assert the real side effect of picking a mode (which overrideUploadMode UploadParent received),
// not just which chooser copy was on screen.
interface UploadParentStubProps {
  overrideUploadMode?: UploadMode;
  overrideSourceFormat?: SourceFormat;
  onReset?: () => void;
  onCloseConsequenceChange?: (consequence: UploadCloseConsequence | null) => void;
}
const receivedProps: UploadParentStubProps[] = [];
const uploadParentMounts = vi.hoisted(() => ({ count: 0 }));
vi.mock('../uploadsystem/uploadparent', () => {
  function UploadParentStub(props: UploadParentStubProps) {
    React.useEffect(() => {
      uploadParentMounts.count += 1;
    }, []);
    receivedProps.push(props);
    return <div data-testid="upload-parent-stub">upload-parent:{props.overrideUploadMode}</div>;
  }
  return { default: UploadParentStub };
});

// RenderGridFormExplanations is unrelated to the mode chooser and pulls in a large static header
// table; stub it so this file only has to reason about UploadParentModal's own markup.
vi.mock('@/components/client/rendergridformexplanations', () => ({
  default: () => null
}));

function renderModal(overrides: Partial<Parameters<typeof UploadParentModal>[0]> = {}) {
  const handleCloseUploadModal = vi.fn();
  const onUploadComplete = vi.fn();
  render(
    <UploadParentModal
      isUploadModalOpen
      handleCloseUploadModal={handleCloseUploadModal}
      formType={FormType.measurements}
      sourceFormat={SourceFormat.csv}
      onUploadComplete={onUploadComplete}
      {...overrides}
    />
  );
  return { handleCloseUploadModal, onUploadComplete };
}

describe('UploadParentModal mode chooser ordering (issue #504)', () => {
  it('lists Revisions before Clean Re-Upload for the CSV measurements mode chooser', () => {
    receivedProps.length = 0;
    renderModal({ formType: FormType.measurements, sourceFormat: SourceFormat.csv });

    const buttonLabels = screen.getAllByRole('button').map(b => b.textContent);
    const revisionsIndex = buttonLabels.findIndex(label => label === 'Use Revisions Upload');
    const cleanReuploadIndex = buttonLabels.findIndex(label => label === 'Use Clean Re-Upload');

    expect(revisionsIndex).toBeGreaterThanOrEqual(0);
    expect(cleanReuploadIndex).toBeGreaterThanOrEqual(0);
    expect(revisionsIndex).toBeLessThan(cleanReuploadIndex);

    // UploadParent must not have mounted yet -- the user has not picked a mode.
    expect(screen.queryByTestId('upload-parent-stub')).toBeNull();
    expect(receivedProps).toHaveLength(0);
  });

  it('lists Revisions before Clean Re-Upload for non-measurement CSV forms too (e.g. species)', () => {
    receivedProps.length = 0;
    renderModal({ formType: FormType.species, sourceFormat: SourceFormat.csv });

    const buttonLabels = screen.getAllByRole('button').map(b => b.textContent);
    const revisionsIndex = buttonLabels.findIndex(label => label === 'Use Revisions Upload');
    const cleanReuploadIndex = buttonLabels.findIndex(label => label === 'Use Clean Re-Upload');

    expect(revisionsIndex).toBeGreaterThanOrEqual(0);
    expect(cleanReuploadIndex).toBeGreaterThanOrEqual(0);
    expect(revisionsIndex).toBeLessThan(cleanReuploadIndex);
  });

  it('selecting Revisions mounts UploadParent with UploadMode.REVISIONS (actual side effect, not just copy)', () => {
    receivedProps.length = 0;
    renderModal({ formType: FormType.measurements, sourceFormat: SourceFormat.csv });

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Use Revisions Upload' }));
    });

    expect(receivedProps).toHaveLength(1);
    expect(receivedProps[0].overrideUploadMode).toBe(UploadMode.REVISIONS);
    expect(screen.getByTestId('upload-parent-stub')).toHaveTextContent(`upload-parent:${UploadMode.REVISIONS}`);
  });

  it('selecting Clean Re-Upload mounts UploadParent with UploadMode.CLEAN_REUPLOAD', () => {
    receivedProps.length = 0;
    renderModal({ formType: FormType.measurements, sourceFormat: SourceFormat.csv });

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Use Clean Re-Upload' }));
    });

    expect(receivedProps).toHaveLength(1);
    expect(receivedProps[0].overrideUploadMode).toBe(UploadMode.CLEAN_REUPLOAD);
  });
});

describe('UploadParentModal ArcGIS mode (unchanged by the reorder)', () => {
  it('offers only Clean Re-Upload for ArcGIS workbooks -- no Revisions option at all', () => {
    receivedProps.length = 0;
    renderModal({ formType: FormType.measurements, sourceFormat: SourceFormat.arcgis_xlsx });

    expect(screen.getByText('Confirm Import Mode')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Use Revisions Upload' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Use Clean Re-Upload' })).toBeDefined();
  });

  it('ArcGIS Clean Re-Upload still mounts UploadParent with the arcgis_xlsx source format', () => {
    receivedProps.length = 0;
    renderModal({ formType: FormType.measurements, sourceFormat: SourceFormat.arcgis_xlsx });

    act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Use Clean Re-Upload' }));
    });

    expect(receivedProps).toHaveLength(1);
    expect(receivedProps[0].overrideUploadMode).toBe(UploadMode.CLEAN_REUPLOAD);
    expect(receivedProps[0].overrideSourceFormat).toBe(SourceFormat.arcgis_xlsx);
  });
});

describe('UploadParentModal Revisions description (#525 item 5)', () => {
  const MEASUREMENTS_REVISION_DESCRIPTION =
    'Updates measurements matched by the Stem ID column from a ForestGEO export (or, if the file has no Stem IDs, by Tree Tag + Stem Tag, case-insensitive) and adds any new rows from the file.';
  const SPECIES_REVISION_DESCRIPTION = 'Updates existing records matched by SpeciesCode (case-insensitive) and adds any new rows from the file.';

  it('describes measurement matching by the Stem ID column of an export or Tree Tag + Stem Tag, never by StemGUID', () => {
    renderModal({ formType: FormType.measurements, sourceFormat: SourceFormat.csv });
    const dialogText = document.body.textContent ?? '';
    console.log(`[#525 item 5] measurements chooser mentions StemGUID: ${dialogText.includes('StemGUID')}`);

    expect(screen.getByText(MEASUREMENTS_REVISION_DESCRIPTION)).toBeInTheDocument();
    expect(dialogText).not.toContain('StemGUID');
  });

  it('keeps the species sentence exactly as it was', () => {
    renderModal({ formType: FormType.species, sourceFormat: SourceFormat.csv });
    expect(screen.getByText(SPECIES_REVISION_DESCRIPTION)).toBeInTheDocument();
  });
});

describe('UploadParentModal closing while an upload is running', () => {
  const STOP_DIALOG_TITLE = 'Stop this upload?';
  const KEEP_UPLOADING_LABEL = 'Keep uploading';
  const STOP_UPLOAD_LABEL = 'Stop upload';
  const CONSEQUENCE_TEXT: Record<UploadCloseConsequence, string> = {
    [UploadCloseConsequence.EXISTING_DATA_UNCHANGED]:
      'The upload has not finished. Your existing data has not been changed, and it will stay as it is if you stop now.',
    [UploadCloseConsequence.CENSUS_MAY_BE_INCOMPLETE]:
      'The upload has not finished and the old data may already have been removed. If you stop now this census may be incomplete, and you will need to upload the file again.',
    [UploadCloseConsequence.CHANGES_MAY_BE_PARTLY_SAVED]: 'The upload has not finished. Changes already saved will be kept, and the rest may not be saved.',
    [UploadCloseConsequence.REPLACED_DATA_NOT_RESTORED]: REPLACED_DATA_NOT_RESTORED_TEXT
  };
  const CLOSE_BUTTON_LABEL = 'Close measurements upload dialog';

  const latestWizardProps = () => receivedProps[receivedProps.length - 1];
  const reportFromWizard = (consequence: UploadCloseConsequence | null) => {
    const report = latestWizardProps().onCloseConsequenceChange;
    expect(report, 'the modal must give the wizard a way to report what closing would leave behind').toBeInstanceOf(Function);
    act(() => report!(consequence));
  };
  const stopDialog = () => screen.queryByRole('alertdialog', { name: STOP_DIALOG_TITLE });

  function renderRunningUpload(consequence: UploadCloseConsequence | null = UploadCloseConsequence.CHANGES_MAY_BE_PARTLY_SAVED, overrides = {}) {
    const rendered = renderModal({ formType: FormType.measurements, sourceFormat: SourceFormat.csv, ...overrides });
    fireEvent.click(screen.getByRole('button', { name: 'Use Clean Re-Upload' }));
    if (consequence !== null) reportFromWizard(consequence);
    return rendered;
  }

  const clickBackdropOfUploadDialog = () => {
    const [uploadDialogBackdrop] = document.querySelectorAll('.MuiModal-backdrop');
    fireEvent.click(uploadDialogBackdrop);
  };

  beforeEach(() => {
    receivedProps.length = 0;
    uploadParentMounts.count = 0;
  });

  it('asks before closing on Escape, and neither closes nor unmounts the upload', async () => {
    const { handleCloseUploadModal } = renderRunningUpload();

    await userEvent.keyboard('{Escape}');

    expect(stopDialog(), document.body.innerHTML).not.toBeNull();
    expect(handleCloseUploadModal).not.toHaveBeenCalled();
    expect(screen.getByTestId('upload-parent-stub')).toBeInTheDocument();
  });

  it('asks before closing on a click outside the dialog', () => {
    const { handleCloseUploadModal } = renderRunningUpload();

    clickBackdropOfUploadDialog();

    expect(stopDialog()).not.toBeNull();
    expect(handleCloseUploadModal).not.toHaveBeenCalled();
  });

  it('asks before closing on the X button', async () => {
    const { handleCloseUploadModal } = renderRunningUpload();

    await userEvent.click(screen.getByRole('button', { name: CLOSE_BUTTON_LABEL }));

    expect(stopDialog()).not.toBeNull();
    expect(handleCloseUploadModal).not.toHaveBeenCalled();
  });

  it.each([
    ['Enter', '{Enter}'],
    ['Space', ' ']
  ])('asks before closing when the X button is activated with %s alone', async (_key, keystroke) => {
    const { handleCloseUploadModal } = renderRunningUpload();
    screen.getByRole('button', { name: CLOSE_BUTTON_LABEL }).focus();

    await userEvent.keyboard(keystroke);

    expect(stopDialog()).not.toBeNull();
    expect(handleCloseUploadModal).not.toHaveBeenCalled();
  });

  it.each(Object.values(UploadCloseConsequence))('says what closing would leave behind when the upload reports %s', consequence => {
    renderRunningUpload(consequence);

    fireEvent.click(screen.getByRole('button', { name: CLOSE_BUTTON_LABEL }));

    expect(within(stopDialog()!).getByText(CONSEQUENCE_TEXT[consequence])).toBeInTheDocument();
  });

  it('puts focus on Keep uploading and keeps the upload mounted when it is chosen', async () => {
    const { handleCloseUploadModal } = renderRunningUpload();
    fireEvent.click(screen.getByRole('button', { name: CLOSE_BUTTON_LABEL }));
    const keepUploading = within(stopDialog()!).getByRole('button', { name: KEEP_UPLOADING_LABEL });
    expect(document.activeElement, 'Keep uploading is the default action').toBe(keepUploading);

    await userEvent.keyboard('{Enter}');

    expect(stopDialog()).toBeNull();
    expect(handleCloseUploadModal).not.toHaveBeenCalled();
    expect(uploadParentMounts.count, 'the upload was never remounted').toBe(1);
    expect(screen.getByTestId('upload-parent-stub')).toBeInTheDocument();
  });

  it('closes the wizard once when Stop upload is chosen', async () => {
    const { handleCloseUploadModal } = renderRunningUpload();
    fireEvent.click(screen.getByRole('button', { name: CLOSE_BUTTON_LABEL }));

    await userEvent.click(within(stopDialog()!).getByRole('button', { name: STOP_UPLOAD_LABEL }));

    expect(handleCloseUploadModal).toHaveBeenCalledTimes(1);
  });

  it('takes Escape on the question as Keep uploading', async () => {
    const { handleCloseUploadModal } = renderRunningUpload();
    fireEvent.click(screen.getByRole('button', { name: CLOSE_BUTTON_LABEL }));

    await userEvent.keyboard('{Escape}');

    expect(stopDialog()).toBeNull();
    expect(handleCloseUploadModal).not.toHaveBeenCalled();
    expect(screen.getByTestId('upload-parent-stub')).toBeInTheDocument();
  });

  it('takes a click outside the question as Keep uploading', () => {
    const { handleCloseUploadModal } = renderRunningUpload();
    fireEvent.click(screen.getByRole('button', { name: CLOSE_BUTTON_LABEL }));
    const [, questionBackdrop] = document.querySelectorAll('.MuiModal-backdrop');

    fireEvent.click(questionBackdrop);

    expect(stopDialog()).toBeNull();
    expect(handleCloseUploadModal).not.toHaveBeenCalled();
  });

  it('changes the text when the upload moves on while the question is open', () => {
    renderRunningUpload(UploadCloseConsequence.EXISTING_DATA_UNCHANGED);
    fireEvent.click(screen.getByRole('button', { name: CLOSE_BUTTON_LABEL }));
    expect(within(stopDialog()!).getByText(CONSEQUENCE_TEXT[UploadCloseConsequence.EXISTING_DATA_UNCHANGED])).toBeInTheDocument();

    reportFromWizard(UploadCloseConsequence.CENSUS_MAY_BE_INCOMPLETE);

    expect(within(stopDialog()!).getByText(CONSEQUENCE_TEXT[UploadCloseConsequence.CENSUS_MAY_BE_INCOMPLETE])).toBeInTheDocument();
    expect(screen.queryByText(CONSEQUENCE_TEXT[UploadCloseConsequence.EXISTING_DATA_UNCHANGED])).toBeNull();
  });

  it('closes the question by itself when the upload ends, leaves the wizard open, and does not bring the question back for the next upload step that is not running', () => {
    const { handleCloseUploadModal } = renderRunningUpload();
    fireEvent.click(screen.getByRole('button', { name: CLOSE_BUTTON_LABEL }));
    expect(stopDialog()).not.toBeNull();

    reportFromWizard(null);

    expect(stopDialog()).toBeNull();
    expect(handleCloseUploadModal).not.toHaveBeenCalled();
    expect(screen.getByTestId('upload-parent-stub')).toBeInTheDocument();

    reportFromWizard(UploadCloseConsequence.CHANGES_MAY_BE_PARTLY_SAVED);
    expect(stopDialog(), 'a question answered by the upload ending must not reappear when another upload starts').toBeNull();
  });

  it.each([
    ['Escape', async () => userEvent.keyboard('{Escape}')],
    ['the X button', async () => userEvent.click(screen.getByRole('button', { name: CLOSE_BUTTON_LABEL }))],
    ['a click outside the dialog', async () => clickBackdropOfUploadDialog()]
  ])('closes at once, with no question, on %s when no upload is running', async (_how, close) => {
    const { handleCloseUploadModal } = renderRunningUpload(null);

    await close();

    expect(stopDialog()).toBeNull();
    expect(handleCloseUploadModal).toHaveBeenCalledTimes(1);
  });

  it('closes at once, with no question, on the mode-choice screen', async () => {
    const { handleCloseUploadModal } = renderModal({ formType: FormType.measurements, sourceFormat: SourceFormat.csv });

    await userEvent.click(screen.getByRole('button', { name: CLOSE_BUTTON_LABEL }));

    expect(stopDialog()).toBeNull();
    expect(handleCloseUploadModal).toHaveBeenCalledTimes(1);
  });

  it('lets the wizard close itself at the end without asking, even if the last report was not cleared', () => {
    const { handleCloseUploadModal } = renderRunningUpload();

    act(() => latestWizardProps().onReset?.());

    expect(stopDialog()).toBeNull();
    expect(handleCloseUploadModal).toHaveBeenCalledTimes(1);
  });

  it('disables Change while an upload is running, so it cannot unmount the upload', () => {
    renderRunningUpload();

    expect(screen.getByRole('button', { name: 'Change' })).toBeDisabled();

    reportFromWizard(null);

    expect(screen.getByRole('button', { name: 'Change' })).toBeEnabled();
  });
});
