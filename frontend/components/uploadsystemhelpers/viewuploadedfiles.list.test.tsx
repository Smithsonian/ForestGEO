import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import ViewUploadedFiles from './viewuploadedfiles';

vi.mock('@/ailogger', () => ({ default: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }));
vi.mock('@/app/contexts/compat-hooks', () => ({ useSiteContext: () => ({ schemaName: 'forestgeo_testing' }) }));

function storedFile(name: string) {
  return { name, user: 'tester', formType: 'measurements', date: '2026-12-08T00:00:00.000Z' };
}

describe('ViewUploadedFiles list', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('lists every type of source file that storage accepts, .tsv included', async () => {
    const fileNames = ['census.csv', 'census.txt', 'CENSUS.TSV', 'workbook.xlsx'];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, json: async () => ({ blobData: fileNames.map(storedFile) }) }))
    );

    render(
      <ViewUploadedFiles
        currentPlot={{ plotID: 1, plotName: 'Test Plot' } as never}
        currentCensus={{ plotCensusNumber: 2 } as never}
        refreshFileList={false}
        setRefreshFileList={vi.fn()}
      />
    );

    await screen.findByText('census.csv');
    const listedNames = fileNames.filter(name => screen.queryByText(name) !== null);
    expect(listedNames).toEqual(fileNames);
  });
});
