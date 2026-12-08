import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { buildMeasurementsTableCsv, ExportRequestFailedError, readExportResponse } from './measurementsexportutils';

const COMMENT_COLUMN = 'Description';
const TAG_COLUMN = 'TreeTag';

const AWKWARD_COMMENTS: Record<string, string> = {
  quotesAndLineBreak: 'She said "hello"\nsecond line',
  commaOnly: 'one, two, three',
  lineFeed: 'first\nsecond',
  carriageReturnLineFeed: 'first\r\nsecond',
  leadingSpace: '  leading',
  trailingSpace: 'trailing  ',
  formula: '=HYPERLINK("x")',
  unicode: 'Dipterocarpus éè 林 \u{1F333}',
  onlyQuote: '"',
  quotedWord: '"quoted"'
};

function buildRow(index: number, comment: string, tag = `T${index}`): Record<string, unknown> {
  return {
    CoreMeasurementID: 1000 + index,
    SpeciesID: 1,
    QuadratID: 1,
    PlotID: 1,
    CensusID: 1,
    StemGUID: 500 + index,
    TreeID: 600 + index,
    TreeTag: tag,
    StemTag: '1',
    SpeciesCode: 'ACRU',
    MeasuredDBH: 12.5,
    MeasurementDate: '2024-03-05',
    IsValidated: 1,
    Description: comment,
    Errors: null
  };
}

function parseCsv(csv: string) {
  return Papa.parse<string[]>(csv, { skipEmptyLines: true });
}

describe('buildMeasurementsTableCsv', () => {
  const caseNames = Object.keys(AWKWARD_COMMENTS);
  const rows = caseNames.map((caseName, index) => buildRow(index, AWKWARD_COMMENTS[caseName]));
  rows.push(buildRow(caseNames.length, 'plain', '00123A'));
  const csv = buildMeasurementsTableCsv(rows, {});
  const parsed = parseCsv(csv);
  const [headerRow, ...dataRows] = parsed.data;

  it('parses without CSV errors and returns one row per input row', () => {
    console.log('[table csv]', JSON.stringify({ csv, errors: parsed.errors, rowCount: dataRows.length }));
    expect(parsed.errors).toEqual([]);
    expect(dataRows).toHaveLength(rows.length);
  });

  it('gives every row the header column count', () => {
    const widths = dataRows.map(row => row.length);
    console.log('[table csv] widths', JSON.stringify({ headerWidth: headerRow.length, widths }));
    widths.forEach(width => expect(width).toBe(headerRow.length));
  });

  it('keeps the column order of the query result without the internal id columns', () => {
    expect(headerRow).toEqual([
      'StemGUID',
      'TreeID',
      'TreeTag',
      'StemTag',
      'SpeciesCode',
      'MeasuredDBH',
      'MeasurementDate',
      'IsValidated',
      'Description',
      'Errors'
    ]);
  });

  caseNames.forEach((caseName, index) => {
    it(`re-parses the ${caseName} comment to exactly the original text`, () => {
      const parsedComment = dataRows[index][headerRow.indexOf(COMMENT_COLUMN)];
      expect(parsedComment).toBe(AWKWARD_COMMENTS[caseName]);
    });
  });

  it('keeps a tag with leading zeros as text', () => {
    expect(dataRows[caseNames.length][headerRow.indexOf(TAG_COLUMN)]).toBe('00123A');
  });

  it('writes NULL for empty values and formats validation, date and errors as before', () => {
    const row = dataRows[0];
    expect(row[headerRow.indexOf('Errors')]).toBe('NULL');
    expect(row[headerRow.indexOf('IsValidated')]).toBe('true');
    expect(row[headerRow.indexOf('MeasurementDate')]).toBe('2024-03-05');
  });

  it('writes NULL, not 0, for the stem and tree ids of a failed row that has none', () => {
    const failedCsv = buildMeasurementsTableCsv([{ ...buildRow(0, 'failed'), StemGUID: null, TreeID: null }], {});
    const [failedHeaders, failedRow] = parseCsv(failedCsv).data;

    expect(failedRow[failedHeaders.indexOf('StemGUID')]).toBe('NULL');
    expect(failedRow[failedHeaders.indexOf('TreeID')]).toBe('NULL');
  });

  it('ends with exactly one trailing newline and separates rows with a bare line feed', () => {
    expect(csv.endsWith('\n')).toBe(true);
    expect(csv.endsWith('\n\n')).toBe(false);
    expect(csv.split('\r\n').length - 1).toBe(1);
  });
});

describe('readExportResponse', () => {
  it('returns the parsed body of a successful response', async () => {
    const body = await readExportResponse<{ finishedQuery: string }>(
      new Response(JSON.stringify({ finishedQuery: 'SELECT 1' }), { status: 200 }),
      'Export query build'
    );
    expect(body).toEqual({ finishedQuery: 'SELECT 1' });
  });

  it('throws ExportRequestFailedError carrying the request label and status for a failed response', async () => {
    const failedResponse = new Response(JSON.stringify({ message: 'boom' }), { status: 500 });
    const rejection = readExportResponse(failedResponse, 'Export rows query');
    await expect(rejection).rejects.toBeInstanceOf(ExportRequestFailedError);
    await expect(rejection).rejects.toMatchObject({ status: 500, requestLabel: 'Export rows query' });
  });
});
