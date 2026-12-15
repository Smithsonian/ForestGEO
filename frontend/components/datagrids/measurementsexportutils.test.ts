import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { buildMeasurementsFormCsv, buildMeasurementsTableCsv, ExportRequestFailedError, readExportResponse } from './measurementsexportutils';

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

  it('preserves failed, passed and pending states from the API alongside the measurement error', () => {
    const growthError = 'DBH growth exceeds maximum rate of 65 mm';
    const measurements = [
      { ...buildRow(0, '', '1012'), IsValidated: { type: 'Buffer', data: [0] }, Errors: growthError },
      { ...buildRow(1, ''), IsValidated: { type: 'Buffer', data: [1] } },
      { ...buildRow(2, ''), IsValidated: null }
    ];
    const [headers, ...exported] = parseCsv(buildMeasurementsTableCsv(measurements, {})).data;

    expect(exported.map(row => row[headers.indexOf('IsValidated')])).toEqual(['false', 'true', 'NULL']);
    expect(exported[0][headers.indexOf('Errors')]).toBe(growthError);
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

describe('buildMeasurementsFormCsv', () => {
  const FORM_HEADERS = [
    'measurementID',
    'tag',
    'stemtag',
    'spcode',
    'quadrat',
    'lx',
    'ly',
    'px',
    'py',
    'dbh',
    'hom',
    'date',
    'codes',
    'comments',
    'publishedstemid',
    'errors',
    'stemID',
    'treeID'
  ];

  const summaryRow = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    CoreMeasurementID: 4001,
    StemGUID: 501,
    TreeID: 601,
    SpeciesCode: 'ACRU',
    TreeTag: 'T1',
    StemTag: '1',
    StemLocalX: '1.500000',
    StemLocalY: '2.500000',
    StemPlotX: null,
    StemPlotY: null,
    QuadratName: 'Q01',
    MeasurementDate: '2024-03-05T00:00:00.000Z',
    MeasuredDBH: '12.300000',
    MeasuredHOM: '1.300000',
    Description: null,
    Attributes: null,
    RawCodes: null,
    Errors: null,
    ...overrides
  });

  const parseForm = (rows: Record<string, unknown>[]) => {
    const [headers, ...dataRows] = parseCsv(buildMeasurementsFormCsv(rows, {})).data;
    return { headers, dataRows, cell: (rowIndex: number, header: string) => dataRows[rowIndex][headers.indexOf(header)] };
  };

  it('writes the sixteen form headers followed by stemID and treeID, one data row per input row', () => {
    const { headers, dataRows } = parseForm([summaryRow(), summaryRow({ CoreMeasurementID: 4002 })]);

    console.log('[form csv] headers', JSON.stringify(headers));
    expect(headers).toEqual(FORM_HEADERS);
    expect(dataRows).toHaveLength(2);
    dataRows.forEach(row => expect(row).toHaveLength(FORM_HEADERS.length));
  });

  it('keeps every value as the text that was stored: leading zeros, exponent look-alikes, trailing decimals and dates inside comments', () => {
    const { cell } = parseForm([
      summaryRow({ TreeTag: '0123A', StemTag: '1e5', Description: 'see 2020-1-5 note', MeasuredDBH: '12.300000', StemLocalX: '007.50' })
    ]);

    expect(cell(0, 'tag')).toBe('0123A');
    expect(cell(0, 'stemtag')).toBe('1e5');
    expect(cell(0, 'comments')).toBe('see 2020-1-5 note');
    expect(cell(0, 'dbh')).toBe('12.300000');
    expect(cell(0, 'lx')).toBe('007.50');
  });

  it('formats only the date column, as YYYY-MM-DD, and leaves it blank when there is no date', () => {
    const { cell } = parseForm([summaryRow(), summaryRow({ MeasurementDate: null })]);

    expect(cell(0, 'date')).toBe('2024-03-05');
    expect(cell(1, 'date')).toBe('');
  });

  it('writes RawCodes as-is and falls back to Attributes only when RawCodes is empty', () => {
    const { cell } = parseForm([
      summaryRow({ RawCodes: 'A;B', Attributes: 'A; B' }),
      summaryRow({ RawCodes: null, Attributes: 'A; B' }),
      summaryRow({ RawCodes: '', Attributes: 'D' }),
      summaryRow({ RawCodes: null, Attributes: null })
    ]);

    expect([0, 1, 2, 3].map(index => cell(index, 'codes'))).toEqual(['A;B', 'A; B', 'D', '']);
  });

  it('leaves the stem and tree ids and the plot coordinates blank for a failed row and always leaves publishedstemid blank', () => {
    const { cell } = parseForm([summaryRow({ StemGUID: null, TreeID: null, StemPlotX: null })]);

    expect(cell(0, 'stemID')).toBe('');
    expect(cell(0, 'treeID')).toBe('');
    expect(cell(0, 'px')).toBe('');
    expect(cell(0, 'publishedstemid')).toBe('');
  });

  it('writes plot coordinates from StemPlotX/StemPlotY and the error text from the same helper as the Table CSV', () => {
    const { cell } = parseForm([summaryRow({ StemPlotX: '10.250000', StemPlotY: '20.500000', Errors: 'DBH too large' })]);

    expect(cell(0, 'px')).toBe('10.250000');
    expect(cell(0, 'py')).toBe('20.500000');
    expect(cell(0, 'errors')).toBe('DBH too large');
  });

  it('survives quotes, commas and line breaks in a comment', () => {
    const awkward = 'She said "hello", then\r\nleft\nagain';
    const { cell, dataRows, headers } = parseForm([summaryRow({ Description: awkward })]);

    expect(cell(0, 'comments')).toBe(awkward);
    expect(dataRows[0]).toHaveLength(headers.length);
  });
});
