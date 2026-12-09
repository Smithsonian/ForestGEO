import { describe, expect, it } from 'vitest';
import { analyzeDelimiters, SUPPORTED_DELIMITERS } from './detect-delimiter';

const WIZARD_CONFIDENCE_THRESHOLD = 50;
const HEADER_CELLS = ['tag', 'stemtag', 'spcode', 'quadrat', 'comments', 'dbh', 'hom', 'date'];
const DATA_ROW_COUNT = 2;
const OTHER_DELIMITERS_INSIDE_COMMENT = 'seen, near; the\tstream | north bank';

function buildFile(delimiter: string, lineEnding: string): string {
  const rows = [HEADER_CELLS];
  for (let rowNumber = 1; rowNumber <= DATA_ROW_COUNT; rowNumber++) {
    const comment = rowNumber === 1 ? `"${OTHER_DELIMITERS_INSIDE_COMMENT}${lineEnding}second line of the comment"` : 'plain';
    rows.push([`${rowNumber}`, '1', 'ACAL', 'Q01', comment, '12.5', '1.3', '2024-01-02']);
  }
  return rows.map(cells => cells.join(delimiter)).join(lineEnding) + lineEnding;
}

describe('analyzeDelimiters with a quoted line break in a middle column', () => {
  const delimiterNames: Record<string, string> = { ',': 'comma', '\t': 'tab', ';': 'semicolon', '|': 'pipe' };

  it.each(SUPPORTED_DELIMITERS.flatMap(delimiter => [[delimiter, '\n'] as const, [delimiter, '\r\n'] as const]))(
    'detects %j with line ending %j above the wizard confidence threshold',
    (delimiter, lineEnding) => {
      const result = analyzeDelimiters(buildFile(delimiter, lineEnding));

      expect(delimiterNames[result.delimiter], `detected ${JSON.stringify(result)}`).toBe(delimiterNames[delimiter]);
      expect(result.confidence, `confidence of ${JSON.stringify(result)}`).toBeGreaterThan(WIZARD_CONFIDENCE_THRESHOLD);
    }
  );
});

describe('analyzeDelimiters with commas only inside the comments of a tab-separated file', () => {
  it('detects tab, because a comma does not split the header', () => {
    const comment = "O'Brien, north, sunny, oak, fir, ash, elm, pine, birch, beech";
    const content = `tag\tspcode\tquadrat\tdbh\tcomments\nT1\tACAL\tQ01\t12.5\t${comment}\nT2\tACAL\tQ01\t13.5\t${comment}\n`;
    const result = analyzeDelimiters(content);

    expect(result.delimiter, `detected ${JSON.stringify(result)}`).toBe('\t');
  });
});

describe('analyzeDelimiters with a blank padding line among the records', () => {
  it.each(SUPPORTED_DELIMITERS)('keeps detecting %j above the wizard confidence threshold', delimiter => {
    const [header, ...dataLines] = buildFile(delimiter, '\n').split('\n');
    const result = analyzeDelimiters([header, delimiter, ...dataLines].join('\n'));

    expect(result.delimiter, `detected ${JSON.stringify(result)}`).toBe(delimiter);
    expect(result.confidence, `confidence of ${JSON.stringify(result)}`).toBeGreaterThan(WIZARD_CONFIDENCE_THRESHOLD);
  });
});
