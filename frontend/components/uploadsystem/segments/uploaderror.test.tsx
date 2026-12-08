import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import UploadError from './uploaderror';

const ERROR_MESSAGE = 'The connection to the server was lost while uploading census.csv; check the connection and start the upload again.';
const RETURN_TO_START_LABEL = 'Return to Start';
const RETRY_LABEL = 'Retry';

function renderUploadError(component: string) {
  const resetError = vi.fn();
  const handleReturnToStart = vi.fn();
  render(
    <UploadError
      error={new Error(ERROR_MESSAGE)}
      component={component}
      acceptedFiles={[]}
      setAcceptedFiles={vi.fn()}
      setReviewState={vi.fn()}
      handleReturnToStart={handleReturnToStart}
      resetError={resetError}
    />
  );
  return { resetError, handleReturnToStart };
}

describe('UploadError', () => {
  it.each(['UploadFireSQL', 'UploadFire', 'UploadParseFiles', 'UploadReviewFiles'])(
    'offers no Retry button on the %s error screen: it could only clear the message, not retry anything',
    component => {
      renderUploadError(component);

      expect(screen.getByText(ERROR_MESSAGE)).toBeTruthy();
      expect(
        screen.queryByRole('button', { name: RETRY_LABEL }),
        `buttons shown: ${screen.getAllByRole('button').map(button => button.textContent)}`
      ).toBeNull();
    }
  );

  it('keeps Return to Start, which clears the error and returns the wizard to its first step', async () => {
    const { resetError, handleReturnToStart } = renderUploadError('UploadFireSQL');

    await userEvent.click(screen.getByRole('button', { name: RETURN_TO_START_LABEL }));

    expect(resetError).toHaveBeenCalledTimes(1);
    expect(handleReturnToStart).toHaveBeenCalledTimes(1);
  });
});
