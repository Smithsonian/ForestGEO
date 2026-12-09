import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { parseLineWithDelimiter } from './csvparserutils';

const TAB = '\t';
const COMMA = ',';

function papaCells(line: string, delimiter: string): string[] {
  return Papa.parse<string[]>(line, { delimiter, header: false }).data[0];
}

const DOUBLE_QUOTE_CASES = [
  { label: 'quoted header cells (tab)', line: '"Spcode"\t"Latin"\t"Species"', delimiter: TAB, expected: ['Spcode', 'Latin', 'Species'] },
  { label: 'quoted header cells (comma)', line: '"Spcode","Latin","Species"', delimiter: COMMA, expected: ['Spcode', 'Latin', 'Species'] },
  { label: 'escaped quote inside a quoted cell', line: '"a ""b"" c",d', delimiter: COMMA, expected: ['a "b" c', 'd'] },
  { label: 'empty quoted cell', line: '"",x', delimiter: COMMA, expected: ['', 'x'] },
  { label: 'quoted delimiter stays in the cell', line: '"x,y",z', delimiter: COMMA, expected: ['x,y', 'z'] },
  { label: 'apostrophe inside a double-quoted cell is literal', line: '"O\'Brien",x', delimiter: COMMA, expected: ["O'Brien", 'x'] },
  { label: 'quote in the middle of a cell is literal', line: 'ab"c,d', delimiter: COMMA, expected: ['ab"c', 'd'] },
  { label: 'mixed quoted and unquoted cells', line: '"acerru"\t1\tNA', delimiter: TAB, expected: ['acerru', '1', 'NA'] }
] as const;

describe('parseLineWithDelimiter', () => {
  it.each(DOUBLE_QUOTE_CASES)('$label', ({ line, delimiter, expected }) => {
    expect(parseLineWithDelimiter(line, delimiter), `line ${JSON.stringify(line)}`).toEqual(expected);
  });

  it.each(DOUBLE_QUOTE_CASES)('agrees with Papa Parse: $label', ({ line, delimiter }) => {
    expect(parseLineWithDelimiter(line, delimiter), `line ${JSON.stringify(line)}; Papa is the parser the upload actually uses`).toEqual(
      papaCells(line, delimiter)
    );
  });

  it('leaves unquoted cells unchanged and trims surrounding whitespace', () => {
    expect(parseLineWithDelimiter(' tag , spcode ,dbh', COMMA)).toEqual(['tag', 'spcode', 'dbh']);
  });

  it('keeps single-quoted cells as they were (quotes retained, delimiter inside protected)', () => {
    expect(parseLineWithDelimiter("'x,y',z", COMMA)).toEqual(["'x,y'", 'z']);
  });
});
