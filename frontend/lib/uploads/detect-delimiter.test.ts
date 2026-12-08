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
