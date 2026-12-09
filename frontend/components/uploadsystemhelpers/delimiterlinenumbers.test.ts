import { beforeEach, describe, expect, it } from 'vitest';
import { clearAllCaches, DelimiterIssueCode, validateDelimiter } from './delimiterdetection';

function fileOf(text: string, name: string): File {
  return new File([text], name, { type: 'text/csv' });
}

describe('validateDelimiter ragged-row line numbering', () => {
  beforeEach(() => {
    clearAllCaches();
  });

  it('reports the physical source line, with the header as line 1', async () => {
    // Header = line 1, data rows = lines 2..4; the short row is source line 3.
    const content = 'Spcode,Species,Family\nACAL,diversifolia,Euph\nACBE,short\nACCE,full,Fam\n';
    const result = await validateDelimiter(fileOf(content, 'ragged.csv'), ',', ['spcode', 'species']);

    const mismatches = result.issues.filter(i => i.code === DelimiterIssueCode.ROW_COLUMN_COUNT_MISMATCH);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0].message).toBe('Line 3 has 2 columns, expected 3');
  });

  it('keeps physical line numbering after a blank line following the header', async () => {
    // Header = line 1, blank = line 2, first data row (short) = line 3.
    const content = 'Spcode,Species,Family\n\nACAL,diversifolia\nACBE,full,Fam\n';
    const result = await validateDelimiter(fileOf(content, 'blank.csv'), ',', ['spcode', 'species']);

    const mismatches = result.issues.filter(i => i.code === DelimiterIssueCode.ROW_COLUMN_COUNT_MISMATCH);
    expect(mismatches).toHaveLength(1);
    expect(mismatches[0].message).toBe('Line 3 has 2 columns, expected 3');
    expect(mismatches[0].message).not.toMatch(/data row/i);
  });

  it('numbers the first data row as line 2', async () => {
    const content = 'Spcode,Species,Family\nACAL,diversifolia\n';
    const result = await validateDelimiter(fileOf(content, 'first-row.csv'), ',', ['spcode', 'species']);

    const mismatch = result.issues.find(i => i.code === DelimiterIssueCode.ROW_COLUMN_COUNT_MISMATCH);
    expect(mismatch?.message).toBe('Line 2 has 2 columns, expected 3');
  });

  it('does not flag a well-formed file when the expected header list is larger than the required subset', async () => {
    const content = 'Spcode,Species\nACAL,diversifolia\n';
    const result = await validateDelimiter(fileOf(content, 'valid.csv'), ',', ['spcode', 'species']);

    expect(result.isValid).toBe(true);
    expect(result.issues).toEqual([]);
  });

  it('still flags a genuinely missing required header', async () => {
    const result = await validateDelimiter(fileOf('Spcode,Family\nACAL,Euph\n', 'missing.csv'), ',', ['spcode', 'species']);

    expect(result.isValid).toBe(false);
    expect(result.issues.some(i => i.code === DelimiterIssueCode.MISSING_REQUIRED_COLUMNS)).toBe(true);
  });
});

describe('validateDelimiter quoted line breaks and apostrophes', () => {
  const REQUIRED_HEADERS = ['spcode', 'species'];
  const SAMPLE_BYTES = 5 * 1024;

  beforeEach(() => {
    clearAllCaches();
  });

  const mismatchMessages = (result: Awaited<ReturnType<typeof validateDelimiter>>) =>
    result.issues.filter(i => i.code === DelimiterIssueCode.ROW_COLUMN_COUNT_MISMATCH).map(i => i.message);

  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n']
  ])('accepts a quoted line break inside a data record (%s)', async (_label, lineEnding) => {
    const comment = `seen near${lineEnding}the stream`;
    const content = ['Spcode,Species,Family', `ACAL,"${comment}",Euph`, 'ACBE,full,Fam', ''].join(lineEnding);
    const result = await validateDelimiter(fileOf(content, 'quoted-break.csv'), ',', REQUIRED_HEADERS);

    expect(mismatchMessages(result)).toEqual([]);
    expect(result.isValid).toBe(true);
    expect(result.preview[1]).toEqual(['ACAL', comment, 'Euph']);
  });

  it('numbers a ragged row after a record that spans lines by its physical source line', async () => {
    // Header = line 1, the quoted record = lines 2-3, the short row = line 4.
    const content = 'Spcode,Species,Family\nACAL,"seen near\nthe stream",Euph\nACBE,short\n';
    const result = await validateDelimiter(fileOf(content, 'ragged-after-multiline.csv'), ',', REQUIRED_HEADERS);

    expect(mismatchMessages(result)).toEqual(['Line 4 has 2 columns, expected 3']);
    expect(result.isValid).toBe(false);
  });

  it('still blocks a file whose quote is never closed and that is shorter than the sample', async () => {
    const content = 'Spcode,Species,Family\nACAL,"never closed\nACBE,full,Fam\n';
    const result = await validateDelimiter(fileOf(content, 'unterminated.csv'), ',', REQUIRED_HEADERS);

    expect(result.isValid).toBe(false);
    expect(mismatchMessages(result)).toEqual(['Line 2 has 2 columns, expected 3']);
  });

  it('does not judge a last record that the 5 KB sample cut off inside a quoted cell', async () => {
    const longComment = 'a line of the comment\n'.repeat(Math.ceil(SAMPLE_BYTES / 20));
    const content = `Spcode,Species,Family\nACAL,"${longComment}",Euph\nACBE,full,Fam\n`;
    expect(content.length).toBeGreaterThan(SAMPLE_BYTES);

    const result = await validateDelimiter(fileOf(content, 'cut-inside-quotes.csv'), ',', REQUIRED_HEADERS);

    expect(mismatchMessages(result)).toEqual([]);
    expect(result.isValid).toBe(true);
  });

  it('still blocks a ragged row that sits before the cut-off record of a long file', async () => {
    const padding = 'ACXX,filler,Fam\n'.repeat(Math.ceil(SAMPLE_BYTES / 10));
    const content = `Spcode,Species,Family\nACAL,short\n${padding}`;
    expect(content.length).toBeGreaterThan(SAMPLE_BYTES);

    const result = await validateDelimiter(fileOf(content, 'ragged-in-long-file.csv'), ',', REQUIRED_HEADERS);

    expect(result.isValid).toBe(false);
    expect(mismatchMessages(result)).toEqual(['Line 2 has 2 columns, expected 3']);
  });

  it('accepts apostrophes in unquoted text, which the real parse does not treat as quotes', async () => {
    const content = "Spcode,Species,Family\nACAL,O'Brien,Euph\nACBE,don't,Fam\n";
    const result = await validateDelimiter(fileOf(content, 'apostrophes.csv'), ',', REQUIRED_HEADERS);

    expect(mismatchMessages(result)).toEqual([]);
    expect(result.isValid).toBe(true);
  });

  it('still recognises headers wrapped in single quotes', async () => {
    const content = "'Spcode','Species'\nACAL,diversifolia\n";
    const result = await validateDelimiter(fileOf(content, 'single-quoted-headers.csv'), ',', REQUIRED_HEADERS);

    expect(result.issues.some(i => i.code === DelimiterIssueCode.MISSING_REQUIRED_COLUMNS)).toBe(false);
    expect(result.isValid).toBe(true);
  });

  const unclosedQuoteMessages = (result: Awaited<ReturnType<typeof validateDelimiter>>) =>
    result.issues.filter(i => i.code === DelimiterIssueCode.UNCLOSED_QUOTE).map(i => i.message);

  it.each([
    ['shorter than the sample', 1],
    ['longer than the sample', SAMPLE_BYTES]
  ])('blocks a file %s whose last column opens a quote that swallows every later row', async (_label, swallowedRowCount) => {
    const content = `Spcode,Species,Family\nACAL,full,"Euph\n${'ACBE,full,Fam\n'.repeat(swallowedRowCount)}`;
    const result = await validateDelimiter(fileOf(content, 'unclosed-last-column.csv'), ',', REQUIRED_HEADERS);

    expect(result.isValid).toBe(false);
    expect(unclosedQuoteMessages(result)).toEqual([expect.stringContaining('"ACAL, full"')]);
  });

  it('reports no unclosed quote when the sample ends inside a cell that closes later', async () => {
    const content = `Spcode,Species,Family\nACAL,full,"${'a line\n'.repeat(SAMPLE_BYTES)}"\nACBE,full,Fam\n`;
    const result = await validateDelimiter(fileOf(content, 'closes-later.csv'), ',', REQUIRED_HEADERS);

    expect(result.issues).toEqual([]);
  });

  it('blocks a row that already has too many cells where the sample cuts it off', async () => {
    const content = `Spcode,Species,Family\nACAL,full,Euph,${'x'.repeat(SAMPLE_BYTES)}\n`;
    const result = await validateDelimiter(fileOf(content, 'overwide-cut-off.csv'), ',', REQUIRED_HEADERS);

    expect(mismatchMessages(result)).toEqual(['Line 2 has 4 columns, expected 3']);
  });

  it('skips a tabs-only padding line between tab-separated records', async () => {
    const content = 'Spcode\tSpecies\tFamily\nACAL\tfull\tEuph\n\t\nACBE\tfull\tFam\n';
    const result = await validateDelimiter(fileOf(content, 'padded.tsv'), '\t', REQUIRED_HEADERS);

    expect(result.issues).toEqual([]);
    expect(result.preview).toHaveLength(3);
  });

  it('counts lines of a file that ends its lines with CR alone', async () => {
    const result = await validateDelimiter(fileOf('Spcode,Species,Family\rACAL,full,Euph\rACBE,short\r', 'cr-only.csv'), ',', REQUIRED_HEADERS);

    expect(mismatchMessages(result)).toEqual(['Line 3 has 2 columns, expected 3']);
  });
});
