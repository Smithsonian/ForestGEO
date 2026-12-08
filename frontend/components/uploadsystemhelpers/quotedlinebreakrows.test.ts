import Papa from 'papaparse';
import { describe, expect, it } from 'vitest';
import { FormType } from '@/config/macros/formdetails';
import { resolveMeasurementChunk } from '@/lib/column-mapping/measurement-rows';

const MEASUREMENT_HEADERS = ['tag', 'stemtag', 'spcode', 'quadrat', 'dbh', 'hom', 'date', 'comments'];
const REQUIRED_MEASUREMENT_FIELDS = [{ label: 'tag' }, { label: 'spcode' }, { label: 'quadrat' }];
const COMMENT_WITH_BREAK_PARTS = ['seen near the stream', 'second line, with a comma'];

describe('a quoted line break in a comment reaches the resolved measurement row unchanged', () => {
  it.each([
    ['LF', '\n'],
    ['CRLF', '\r\n']
  ])('with %s line endings', (_label, lineEnding) => {
    const comment = COMMENT_WITH_BREAK_PARTS.join(lineEnding);
    const csv = [MEASUREMENT_HEADERS.join(','), `1,1,ACAL,Q01,12.5,1.3,2024-01-02,"${comment}"`, '2,1,ACAL,Q01,13.5,1.3,2024-01-02,plain', ''].join(lineEnding);

    const parsed = Papa.parse<Record<string, string>>(csv, { delimiter: ',', header: true, skipEmptyLines: true });
    const resolved = resolveMeasurementChunk(parsed.data, MEASUREMENT_HEADERS.length, {
      formType: FormType.measurements,
      uploadMode: 'other',
      delimiter: ',',
      requiredHeaders: REQUIRED_MEASUREMENT_FIELDS,
      csvHeaders: parsed.meta.fields ?? []
    });

    expect(resolved.invalidRows, `invalid rows: ${JSON.stringify(resolved.invalidRows)}`).toEqual([]);
    expect(resolved.validRows.map(row => row.comments)).toEqual([comment, 'plain']);
  });
});
