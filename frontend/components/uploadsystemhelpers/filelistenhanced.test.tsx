import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import type { FileWithPath } from 'react-dropzone';
import { FileListEnhanced } from './filelistenhanced';
import { clearAllCaches } from './delimiterdetection';

const PERMITTED_HEADERS = ['tag', 'stemtag', 'spcode', 'quadrat'];
const REQUIRED_HEADERS = ['tag', 'spcode'];
const FIRST_FILE_VIEW = 1;
const VALID_FILE_NAMES = ['plot-a.csv', 'plot-b.csv', 'plot-c.csv'];
const INVALID_FILE_NAME = 'missing-spcode.csv';
const SELECTED_TAB_PANEL_COUNT = 1;

function csv(text: string, name: string): FileWithPath {
  return new File([text], name, { type: 'text/csv' });
}

describe('FileListEnhanced analyses every file without tab clicks (#513)', () => {
  beforeEach(() => {
    clearAllCaches();
  });

  it('reports a validation status for each of four files while only the first tab has ever been selected', async () => {
    const onValidationStatusChange = vi.fn();
    const files = [...VALID_FILE_NAMES.map(name => csv('tag,spcode\n1,ACAL\n', name)), csv('tag,family\n1,Euph\n', INVALID_FILE_NAME)];

    render(
      <FileListEnhanced
        acceptedFiles={files}
        dataViewActive={FIRST_FILE_VIEW}
        setDataViewActive={vi.fn()}
        expectedHeaders={PERMITTED_HEADERS}
        validationHeaders={REQUIRED_HEADERS}
        onDelimiterChange={vi.fn()}
        selectedDelimiters={{}}
        onRemoveFile={vi.fn()}
        onValidationStatusChange={onValidationStatusChange}
      />
    );

    const reportedValidity = () => Object.fromEntries(onValidationStatusChange.mock.calls.map(([fileName, isValid]) => [fileName, isValid]));
    await waitFor(() =>
      expect(Object.keys(reportedValidity()).sort(), `files analysed so far: ${JSON.stringify(reportedValidity())}`).toEqual(
        [...VALID_FILE_NAMES, INVALID_FILE_NAME].sort()
      )
    );
    console.log('[#513] validity reported per file:', JSON.stringify(reportedValidity()));
    expect(reportedValidity()).toEqual({ 'plot-a.csv': true, 'plot-b.csv': true, 'plot-c.csv': true, [INVALID_FILE_NAME]: false });
    expect(screen.getAllByRole('tabpanel'), 'the unselected files stay hidden').toHaveLength(SELECTED_TAB_PANEL_COUNT);
  });
});
