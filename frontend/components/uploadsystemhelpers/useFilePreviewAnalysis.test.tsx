import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { DelimiterDetectionResult, DelimiterValidationResult } from './delimiterdetection';
import { useFilePreviewAnalysis } from './useFilePreviewAnalysis';

const SEMICOLON = ';';
const COMMA = ',';
const CONFIDENT_DETECTION = 90;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(resolver => {
    resolve = resolver;
  });
  return { promise, resolve };
}

const pendingDetections = vi.hoisted(() => new Map<string, Deferred<unknown>>());

vi.mock('./delimiterdetection', () => ({
  detectDelimiter: (file: File) => pendingDetections.get(file.name)!.promise,
  validateDelimiter: async (_file: File, delimiter: string): Promise<DelimiterValidationResult> => ({ isValid: true, delimiter, issues: [], preview: [] })
}));

vi.mock('@/lib/column-mapping/csv-headers', () => ({
  extractCsvHeaderRow: async () => []
}));

function detectionOf(delimiter: string): DelimiterDetectionResult {
  return { delimiter, confidence: CONFIDENT_DETECTION, sampleRows: 2, avgColumnsPerRow: 8 };
}

function startDetectionFor(fileName: string): Deferred<DelimiterDetectionResult> {
  const detection = defer<DelimiterDetectionResult>();
  pendingDetections.set(fileName, detection as Deferred<unknown>);
  return detection;
}

describe('useFilePreviewAnalysis when the analysed file goes away before its answer arrives', () => {
  beforeEach(() => {
    pendingDetections.clear();
  });

  it('does not report a delimiter for a file that was removed while it was being detected', async () => {
    const onDelimiterChange = vi.fn();
    const removedFileDetection = startDetectionFor('census.csv');
    const removedFile = new File(['a;b\n1;2\n'], 'census.csv');
    const { unmount } = renderHook(() => useFilePreviewAnalysis({ file: removedFile, onDelimiterChange }));

    unmount();
    removedFileDetection.resolve(detectionOf(SEMICOLON));
    await removedFileDetection.promise;
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(onDelimiterChange, `delimiters reported: ${JSON.stringify(onDelimiterChange.mock.calls)}`).not.toHaveBeenCalled();
  });

  it('keeps the delimiter of the replacement file when the replaced file answers last', async () => {
    const onDelimiterChange = vi.fn();
    const replacedFileDetection = startDetectionFor('old.csv');
    const replacementFileDetection = startDetectionFor('new.csv');
    const oldFile = new File(['a;b\n1;2\n'], 'old.csv');
    const newFile = new File(['a,b\n1,2\n'], 'new.csv');
    const { result, rerender } = renderHook(({ file }) => useFilePreviewAnalysis({ file, onDelimiterChange }), { initialProps: { file: oldFile } });

    rerender({ file: newFile });
    replacementFileDetection.resolve(detectionOf(COMMA));
    await waitFor(() => expect(result.current.selectedDelimiter).toBe(COMMA));
    replacedFileDetection.resolve(detectionOf(SEMICOLON));
    await replacedFileDetection.promise;
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(result.current.selectedDelimiter).toBe(COMMA);
    expect(onDelimiterChange.mock.calls.map(([delimiter]) => delimiter)).not.toContain(SEMICOLON);
  });
});
