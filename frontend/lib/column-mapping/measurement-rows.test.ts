import { describe, expect, it } from 'vitest';
import { FileRow, FormType, RequiredTableHeadersByFormType, SourceFormat } from '@/config/macros/formdetails';
import { ColumnMapping } from './types';
import { headerSignature } from './mapping';
import { inferAllIngestionErrorCodes } from '@/config/measurementerrors';
import { resolveMeasurementChunk, toRejectedRowDate, transformMeasurementValue, validateMeasurementRow } from './measurement-rows';

const MEASUREMENTS_REQUIRED = [{ label: 'tag' }, { label: 'spcode' }, { label: 'quadrat' }];
const DEFAULT_DELIMITER = ',';

/**
 * A complete, valid scope-aware CSV mapping that sources canonical `lx` from a renamed source
 * column `MyX` (every required field is named, so chooseEffectiveCsvMapping trusts it). The literal
 * `lx` header in the file therefore has no field to claim and must be diverted to an inert ignored
 * key — never reaching validation as a real `lx` value.
 */
function lxRenamedMapping(csvHeaders: string[]): ColumnMapping {
  const field = (canonicalField: string, sourceColumns: string[]): ColumnMapping['fields'][number] => ({ canonicalField, sourceColumns, scope: 'file' });
  return {
    version: 1,
    format: SourceFormat.csv,
    fields: [
      field('tag', ['tag']),
      field('spcode', ['spcode']),
      field('quadrat', ['quadrat']),
      // The renamed source column carries lx; the literal 'lx' header is intentionally left unclaimed.
      field('lx', ['MyX']),
      field('ly', ['ly']),
      field('date', ['date'])
    ],
    // The mapping is trusted only when its signature matches these exact headers.
    headerSignature: headerSignature(csvHeaders)
  };
}

describe('transformMeasurementValue', () => {
  it('collapses the three nullish tokens to null', () => {
    expect(transformMeasurementValue('NA', 'dbh', FormType.measurements)).toBeNull();
    expect(transformMeasurementValue('NULL', 'dbh', FormType.measurements)).toBeNull();
    expect(transformMeasurementValue('', 'dbh', FormType.measurements)).toBeNull();
  });

  it.each(['tag', 'stemtag', 'spcode', 'quadrat'])('trims the spaces around a %s but keeps those inside it', field => {
    expect(transformMeasurementValue(' A 1\t', field, FormType.measurements)).toBe('A 1');
  });

  it.each(['comments', 'codes'])('leaves %s exactly as written', field => {
    expect(transformMeasurementValue(' A 1 ', field, FormType.measurements)).toBe(' A 1 ');
  });

  it('parses a recognized measurement date string into a Date', () => {
    const result = transformMeasurementValue('2023-05-17', 'date', FormType.measurements);
    expect(result).toBeInstanceOf(Date);
    const asDate = result as Date;
    expect(asDate.getFullYear()).toBe(2023);
    expect(asDate.getMonth()).toBe(4); // May is month index 4
    expect(asDate.getDate()).toBe(17);
  });

  it('parses an alternate-format measurement date (MM/DD/YYYY) into a Date', () => {
    const result = transformMeasurementValue('05/17/2023', 'date', FormType.measurements);
    expect(result).toBeInstanceOf(Date);
    expect((result as Date).getFullYear()).toBe(2023);
  });

  it('returns the original string when a measurement date cannot be parsed', () => {
    const garbage = 'not-a-date-at-all';
    expect(transformMeasurementValue(garbage, 'date', FormType.measurements)).toBe(garbage);
  });

  it.each(['0001-1-1', '1/1/0001', '0024-6-15', 'Jan 1, 0001'])('refuses %s instead of moving its year into this century', text => {
    expect(transformMeasurementValue(text, 'date', FormType.measurements)).toBe(text);
  });

  it.each([
    '2024-06-15T00:30:00.000+14:00',
    '2024-06-15T23:30:00-11:00',
    '2024-06-15 00:30:00+0800',
    '2024-06-15T23:30-0800',
    '2024-06-15T00:30:00.000Z',
    '2024-06-15T23:30:00Z'
  ])('keeps the day written in %s, whatever zone the server runs in', text => {
    const parsed = transformMeasurementValue(text, 'date', FormType.measurements);
    expect(parsed, `parsed from ${text}`).toBeInstanceOf(Date);
    expect(toRejectedRowDate(parsed), `day of ${String(parsed)}`).toBe('2024-06-15');
  });

  describe('measurement dates the flexible fallback must not invent', () => {
    const transformDate = (text: string) => transformMeasurementValue(text, 'date', FormType.measurements);

    it.each([
      ['45366', 'an Excel serial date'],
      ['45366.5', 'an Excel serial date with a time of day'],
      ['2024', 'a bare year'],
      ['202406', 'a year and month with no separator'],
      ['2024166', 'a year and day of year with no separator'],
      ['-45366', 'a negative serial'],
      ['4.5e4', 'a number in exponent form']
    ])('returns %s (%s) as the original text, so the row is reported as an unparseable date', (text, description) => {
      expect(transformDate(text), `${description} must not become a date`).toBe(text);
    });

    it('still parses compact YYYYMMDD when it is a real calendar date', () => {
      const parsed = transformDate('20240615') as Date;
      expect(parsed, 'a Date for 20240615').toBeInstanceOf(Date);
      expect([parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate()]).toEqual([2024, 6, 15]);
    });

    it('returns compact YYYYMMDD as text when it is not a calendar date', () => {
      expect(transformDate('20241345')).toBe('20241345');
    });

    it.each([
      ['0001-01-01', 'a year MySQL DATE cannot hold'],
      ['01/01/0999', 'a three-digit year from the format list'],
      ['10000-01-01', 'a five-digit year']
    ])('returns %s (%s) as the original text', (text, description) => {
      expect(transformDate(text), description).toBe(text);
    });

    it('keeps accepting the day-first and two-digit-year text the fallback parsed before', () => {
      const parsed = transformDate('6/5/24') as Date;
      expect(parsed, 'a Date for 6/5/24').toBeInstanceOf(Date);
      expect(parsed.getFullYear()).toBe(2024);
    });

    it('reports a rejected serial date through the server staging resolver', () => {
      const csvHeaders = ['tag', 'spcode', 'quadrat', 'dbh', 'date'];
      const result = resolveMeasurementChunk(
        [
          { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '12.5', date: '45366' },
          { tag: 'T2', spcode: 'abc', quadrat: 'q1', dbh: '12.5', date: '2024-06-15' }
        ],
        csvHeaders.length,
        { formType: FormType.measurements, uploadMode: 'other', delimiter: DEFAULT_DELIMITER, requiredHeaders: MEASUREMENTS_REQUIRED, csvHeaders }
      );
      expect(
        result.validRows.map(row => row.tag),
        'only the good row is staged'
      ).toEqual(['T2']);
      expect(result.invalidRows.map(row => [row.tag, row.failureReason])).toEqual([['T1', 'Unparseable date value: 45366']]);
    });
  });

  it('rounds lx coordinates to six decimal places', () => {
    expect(transformMeasurementValue('12.12345678', 'lx', FormType.measurements)).toBe(12.123457);
    expect(transformMeasurementValue('12.12345678', 'ly', FormType.measurements)).toBe(12.123457);
  });

  it('leaves numeric values untouched (as strings) for a non-measurements form', () => {
    // The coordinate/dbh/date special-casing is gated on FormType.measurements; other forms pass through.
    expect(transformMeasurementValue('12.12345678', 'lx', FormType.species)).toBe('12.12345678');
    expect(transformMeasurementValue('2023-05-17', 'date', FormType.species)).toBe('2023-05-17');
    expect(transformMeasurementValue('15.678', 'dbh', FormType.quadrats)).toBe('15.678');
  });

  it('passes through an unrecognized measurement field unchanged', () => {
    expect(transformMeasurementValue('abc', 'spcode', FormType.measurements)).toBe('abc');
  });

  it('does NOT coerce a partially-numeric measurement value (strict parse)', () => {
    // Number.parseFloat('12.5abc') is 12.5 (lenient); strict parsing must NOT silently accept it.
    // The raw string is returned unchanged so validation can reject the row.
    expect(transformMeasurementValue('12.5abc', 'dbh', FormType.measurements)).toBe('12.5abc');
    expect(transformMeasurementValue('12.5abc', 'lx', FormType.measurements)).toBe('12.5abc');
  });

  it('treats whitespace-only numeric cells as blank, not zero', () => {
    expect(transformMeasurementValue('   ', 'dbh', FormType.measurements)).toBeNull();
    expect(transformMeasurementValue('   ', 'lx', FormType.measurements)).toBeNull();
  });
});

describe('validateMeasurementRow', () => {
  it('accepts a complete in-range row', () => {
    const row = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '12.5' };
    const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
    expect(result.valid).toBe(true);
    expect(result.failureReason).toBeUndefined();
    expect(result.hasExtraColumns).toBe(false);
  });

  it('flags a missing required field', () => {
    const row = { tag: 'T1', spcode: null, quadrat: 'q1' };
    const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
    expect(result.valid).toBe(false);
    expect(result.failureReason).toContain('Missing required fields');
    expect(result.failureReason).toContain('spcode');
  });

  it('treats NA / NULL / empty / undefined as missing for required fields', () => {
    for (const sentinel of ['NA', 'NULL', '', null, undefined] as (string | null | undefined)[]) {
      const row: Record<string, string | null> = { tag: 'T1', quadrat: 'q1' };
      if (sentinel !== undefined) row.spcode = sentinel;
      const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
      expect(result.valid).toBe(false);
      expect(result.failureReason).toContain('spcode');
    }
  });

  it('flags an out-of-range decimal on a real column', () => {
    const negative = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '-5' };
    const negResult = validateMeasurementRow(negative, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
    expect(negResult.valid).toBe(false);
    expect(negResult.failureReason).toContain('Decimal value for dbh is out of range');

    const tooBig = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '1000000' };
    const bigResult = validateMeasurementRow(tooBig, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
    expect(bigResult.valid).toBe(false);
    expect(bigResult.failureReason).toContain('Decimal value for dbh is out of range');
  });

  it('never range-rejects tag or stemtag even when numeric', () => {
    const row = { tag: '-5', stemtag: '1000000', spcode: 'abc', quadrat: 'q1' };
    const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
    // tag/stemtag are excluded from the decimal-range check; both present and short with no delimiter.
    expect(result.failureReason ?? '').not.toContain('out of range');
  });

  it('does NOT call a long tag mis-parsed (concatenated fields) unless BOTH tag and stemtag are present', () => {
    const longTag = 'X'.repeat(80);
    const onlyTag = { tag: longTag, spcode: 'abc', quadrat: 'q1' };
    const result = validateMeasurementRow(onlyTag, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
    // stemtag absent -> the tag/stemtag sanity block is skipped entirely.
    expect(result.failureReason ?? '').not.toContain('long tag');
    expect(result.failureReason ?? '').not.toContain('Unusually long');
  });

  it('calls a tag over 50 characters mis-parsed only when both tag AND stemtag are present', () => {
    const longTag = 'X'.repeat(80);
    const row = { tag: longTag, stemtag: 'S1', spcode: 'abc', quadrat: 'q1' };
    const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
    expect(result.valid).toBe(false);
    expect(result.failureReason).toContain('Unusually long tag values');
  });

  describe('tags longer than the temporarymeasurements columns (TreeTag 20, StemTag 10)', () => {
    const TREE_TAG_LIMIT = 20;
    const STEM_TAG_LIMIT = 10;
    const validateTags = (tags: { tag?: string; stemtag?: string }) =>
      validateMeasurementRow(
        { spcode: 'abc', quadrat: 'q1', ...tags },
        MEASUREMENTS_REQUIRED.filter(h => h.label !== 'tag'),
        DEFAULT_DELIMITER,
        FormType.measurements
      );

    it('rejects a 25-character tag on its own, naming the full value', () => {
      const tag = 'T'.repeat(25);
      const result = validateTags({ tag });
      expect(result.valid, result.failureReason).toBe(false);
      expect(result.failureReason).toBe(`TreeTag exceeds maximum length of ${TREE_TAG_LIMIT} characters: "${tag}"`);
    });

    it('rejects an 11-character stem tag on its own, naming the full value', () => {
      const stemtag = 'S'.repeat(11);
      const result = validateTags({ tag: 'T1', stemtag });
      expect(result.valid, result.failureReason).toBe(false);
      expect(result.failureReason).toBe(`StemTag exceeds maximum length of ${STEM_TAG_LIMIT} characters: "${stemtag}"`);
    });

    it('rejects a long tag and a long stem tag in the same row, each with its own reason', () => {
      const result = validateTags({ tag: 'T'.repeat(21), stemtag: 'S'.repeat(11) });
      expect(result.failureReason).toBe(
        `TreeTag exceeds maximum length of ${TREE_TAG_LIMIT} characters: "${'T'.repeat(21)}"|StemTag exceeds maximum length of ${STEM_TAG_LIMIT} characters: "${'S'.repeat(11)}"`
      );
    });

    it('accepts a 20-character tag and a 10-character stem tag whole', () => {
      const result = validateTags({ tag: 'T'.repeat(TREE_TAG_LIMIT), stemtag: 'S'.repeat(STEM_TAG_LIMIT) });
      expect(result.valid, result.failureReason).toBe(true);
    });

    it('ignores trailing spaces, which MySQL drops without losing data (fixed-width exports pad their cells)', () => {
      const result = validateTags({ tag: `${'T'.repeat(TREE_TAG_LIMIT)}     `, stemtag: `${'S'.repeat(STEM_TAG_LIMIT)}   ` });
      expect(result.valid, result.failureReason).toBe(true);
    });

    it('counts characters the way MySQL does, so 20 supplementary-plane characters fit and 21 do not', () => {
      const emoji = '\u{1F333}';
      expect(validateTags({ tag: emoji.repeat(TREE_TAG_LIMIT) }).valid, '20 emoji are 40 UTF-16 units but 20 characters').toBe(true);
      expect(validateTags({ tag: emoji.repeat(TREE_TAG_LIMIT + 1) }).valid, '21 emoji').toBe(false);
    });

    it('reports a pair over 50 characters only as the mis-parsed row it is, without the length message on top', () => {
      const result = validateTags({ tag: 'T'.repeat(80), stemtag: 'S1' });
      expect(result.failureReason).toContain('Unusually long tag values');
      expect(result.failureReason).not.toContain('exceeds maximum length');
    });

    it('classifies the reason as FIELD_TOO_LONG', () => {
      const result = validateTags({ tag: 'T'.repeat(25) });
      expect(inferAllIngestionErrorCodes(result.failureReason)).toEqual(['FIELD_TOO_LONG']);
    });
  });

  it('flags delimiter contamination only when both tag and stemtag are present', () => {
    const row = { tag: 'A,B', stemtag: 'S1', spcode: 'abc', quadrat: 'q1' };
    const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, ',', FormType.measurements);
    expect(result.valid).toBe(false);
    expect(result.failureReason).toContain('contain delimiter character');
  });

  it('reports __parsed_extra via hasExtraColumns without treating it as a decimal', () => {
    const row = { tag: 'T1', spcode: 'abc', quadrat: 'q1', __parsed_extra: 'leftover' as unknown as string };
    const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
    expect(result.hasExtraColumns).toBe(true);
    expect(result.valid).toBe(true);
  });

  it('does NOT range-reject a __parsed_extra array even when its leading cell looks like an out-of-range number', () => {
    // papaparse stores leftover cells as an array under __parsed_extra. The legacy inline validateRow
    // did NOT exclude __parsed_extra from its catch-all decimal-range loop: Number.parseFloat(String(['-5','junk']))
    // is -5 -> out of range -> the whole row was rejected. That was the bug this task fixes: range/sign
    // checks now apply ONLY to NUMERIC_MEASUREMENT_FIELDS, and __parsed_extra is never an ingested field,
    // so it can no longer trigger a range-based rejection here. It still surfaces via hasExtraColumns.
    const row = { tag: 'T1', stemtag: 'S1', spcode: 'abc', quadrat: 'q1', __parsed_extra: ['-5', 'junk'] } as unknown as FileRow;
    const verdict = validateMeasurementRow(row, [{ label: 'tag' }, { label: 'spcode' }, { label: 'quadrat' }], ',', FormType.measurements);
    expect(verdict.valid).toBe(true);
    expect(verdict.failureReason ?? '').not.toContain('out of range');
    expect(verdict.hasExtraColumns).toBe(true);
  });

  it('does NOT range-reject a non-numeric __parsed_extra array (parseFloat of a non-numeric leading cell is NaN)', () => {
    // Same code path as above, but the leading cell parses to NaN, so no range error is produced.
    const row = { tag: 'T1', stemtag: 'S1', spcode: 'abc', quadrat: 'q1', __parsed_extra: ['foo', 'bar'] } as unknown as FileRow;
    const verdict = validateMeasurementRow(row, [{ label: 'tag' }, { label: 'spcode' }, { label: 'quadrat' }], ',', FormType.measurements);
    expect(verdict.valid).toBe(true);
    expect(verdict.failureReason ?? '').not.toContain('out of range');
    expect(verdict.hasExtraColumns).toBe(true);
  });

  it('does not range-reject a key that is simply absent from the row', () => {
    // Only keys actually present are inspected; an absent dbh cannot cause a range error.
    const row = { tag: 'T1', spcode: 'abc', quadrat: 'q1' };
    const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
    expect(result.valid).toBe(true);
  });

  describe('numeric and date field rejection (M1/M2)', () => {
    // dbh/hom are OPTIONAL, so nulling a bad value would silently accept it. A non-numeric value
    // present in any measurement numeric field must REJECT the row, not coerce or drop it.
    it('rejects a non-numeric value in the optional dbh field', () => {
      const row = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: 'oops' };
      const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
      expect(result.valid).toBe(false);
      expect(result.failureReason).toContain('Non-numeric value for dbh');
    });

    it('rejects a partially-numeric value like "12.5abc" in a numeric field (strict)', () => {
      const row = { tag: 'T1', spcode: 'abc', quadrat: 'q1', lx: '12.5abc' };
      const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
      expect(result.valid).toBe(false);
      expect(result.failureReason).toContain('Non-numeric value for lx');
    });

    it('accepts clean numeric values whether passed as a string or a number', () => {
      const asString = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '12.5', hom: '1.3' };
      expect(validateMeasurementRow(asString, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements).valid).toBe(true);
      const asNumber = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: 12.5 as unknown as string };
      expect(validateMeasurementRow(asNumber, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements).valid).toBe(true);
    });

    it('treats a null/NA numeric value as absent, not as a non-numeric error', () => {
      const row = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: null };
      expect(validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements).valid).toBe(true);
    });

    it('rejects a date field that stayed an unparseable string after transform', () => {
      // After transformMeasurementValue, a valid date is a Date and an unparseable one stays a string.
      const row = { tag: 'T1', spcode: 'abc', quadrat: 'q1', date: 'not-a-date' as unknown as string };
      const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
      expect(result.valid).toBe(false);
      expect(result.failureReason).toContain('Unparseable date');
    });

    it('accepts a Date-valued date field', () => {
      const row = { tag: 'T1', spcode: 'abc', quadrat: 'q1', date: new Date('2023-05-17') as unknown as string };
      expect(validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements).valid).toBe(true);
    });
  });
});

describe('resolveMeasurementChunk', () => {
  it('#5 end-to-end pin: a diverted out-of-range literal column never reaches validation', () => {
    // 'lx' is sourced from 'MyX'; the literal 'lx' header is unclaimed and must be diverted to an
    // inert ignored key. ly/date columns satisfy the remaining required CSV fields so the mapping is
    // trusted (chooseEffectiveCsvMapping rejects any incomplete mapping).
    const csvHeaders = ['lx', 'MyX', 'tag', 'spcode', 'quadrat', 'ly', 'date'];
    const rawRow = { lx: '-5', MyX: '12.5', tag: 'T1', spcode: 'abc', quadrat: 'q1', ly: '3.0', date: '2023-05-17' };

    const result = resolveMeasurementChunk([rawRow], csvHeaders.length, {
      formType: FormType.measurements,
      uploadMode: 'other',
      delimiter: DEFAULT_DELIMITER,
      requiredHeaders: MEASUREMENTS_REQUIRED,
      csvHeaders,
      storedMapping: lxRenamedMapping(csvHeaders)
    });

    expect(result.columnCountMismatch).toBe(false);
    expect(result.invalidRows).toHaveLength(0);
    expect(result.validRows).toHaveLength(1);

    const validRow = result.validRows[0];
    // The renamed source column carries the real lx value, rounded by the transform.
    expect(validRow.lx).toBe(12.5);
    // The literal 'lx' header had no field to claim and must be diverted to an inert ignored key,
    // then stripped on collapse -> no surviving key may contain the ignored suffix.
    for (const key of Object.keys(validRow)) {
      expect(key).not.toContain('__ignored');
    }
    // And the diverted '-5' must NOT have produced a range error.
    expect(validRow.failureReason).toBeUndefined();
  });

  it('rejects the whole chunk when parsedFieldCount does not match the plan width', () => {
    const csvHeaders = ['tag', 'spcode', 'quadrat', 'dbh'];
    const rawRow = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '12.5' };

    const result = resolveMeasurementChunk([rawRow], csvHeaders.length + 1, {
      formType: FormType.measurements,
      uploadMode: 'other',
      delimiter: DEFAULT_DELIMITER,
      requiredHeaders: MEASUREMENTS_REQUIRED,
      csvHeaders
    });

    expect(result.columnCountMismatch).toBe(true);
    expect(result.validRows).toHaveLength(0);
    expect(result.invalidRows).toHaveLength(0);
    expect(result.plan).not.toBeNull();
  });

  it('builds a non-null plan and validates rows when the column count matches', () => {
    const csvHeaders = ['tag', 'spcode', 'quadrat', 'dbh'];
    const rawRow = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '12.5' };

    const result = resolveMeasurementChunk([rawRow], csvHeaders.length, {
      formType: FormType.measurements,
      uploadMode: 'other',
      delimiter: DEFAULT_DELIMITER,
      requiredHeaders: MEASUREMENTS_REQUIRED,
      csvHeaders
    });

    expect(result.columnCountMismatch).toBe(false);
    expect(result.plan).not.toBeNull();
    expect(result.validRows).toHaveLength(1);
    expect(result.validRows[0].dbh).toBe(12.5);
  });

  it('passes rows through with raw keys and a null plan in revisions mode', () => {
    const csvHeaders = ['tag', 'spcode', 'quadrat', 'dbh'];
    const rawRow = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '12.5' };

    const result = resolveMeasurementChunk([rawRow], csvHeaders.length, {
      formType: FormType.measurements,
      uploadMode: 'revisions',
      delimiter: DEFAULT_DELIMITER,
      requiredHeaders: MEASUREMENTS_REQUIRED,
      csvHeaders
    });

    // No mapping flow in revisions mode: no plan, no column-count gate.
    expect(result.plan).toBeNull();
    expect(result.columnCountMismatch).toBe(false);
    expect(result.validRows).toHaveLength(1);
    // Raw keys survive; the transform still applies dbh rounding.
    expect(result.validRows[0].dbh).toBe(12.5);
  });

  it('captures invalid-date values in diagnostics', () => {
    const csvHeaders = ['tag', 'spcode', 'quadrat', 'date'];
    const rawRow = { tag: 'T1', spcode: 'abc', quadrat: 'q1', date: 'definitely-not-a-date' };

    const result = resolveMeasurementChunk([rawRow], csvHeaders.length, {
      formType: FormType.measurements,
      uploadMode: 'other',
      delimiter: DEFAULT_DELIMITER,
      requiredHeaders: MEASUREMENTS_REQUIRED,
      csvHeaders
    });

    expect(result.diagnostics.invalidDateValues).toContain('definitely-not-a-date');
  });

  it('counts rows carrying extra columns in diagnostics', () => {
    const csvHeaders = ['tag', 'spcode', 'quadrat'];
    const rawRow = { tag: 'T1', spcode: 'abc', quadrat: 'q1', __parsed_extra: 'leftover' };

    const result = resolveMeasurementChunk([rawRow as Record<string, string>], csvHeaders.length, {
      formType: FormType.measurements,
      uploadMode: 'revisions', // plan-less path keeps __parsed_extra intact for the count
      delimiter: DEFAULT_DELIMITER,
      requiredHeaders: MEASUREMENTS_REQUIRED,
      csvHeaders
    });

    expect(result.diagnostics.extraColumnRows).toBe(1);
  });

  describe('ragged-row rejection on the server mapping path (C1/C3)', () => {
    // On the server-authoritative rawRows path the plan keys parsed rows BY POSITION. papaparse
    // (header:true) breaks positional alignment two ways that the old chunk resolver let through:
    //   - too-many fields  -> a trailing `__parsed_extra` array the plan has no slot for;
    //   - too-few fields   -> the row object simply omits the missing trailing header keys.
    // Both indicate a malformed line and MUST be rejected, never silently keyed/ingested.
    const MAPPING_HEADERS = ['tag', 'spcode', 'quadrat', 'dbh'];

    function resolveOnMappingPath(rawRows: Record<string, unknown>[]) {
      return resolveMeasurementChunk(rawRows as Record<string, string>[], MAPPING_HEADERS.length, {
        formType: FormType.measurements,
        uploadMode: 'other',
        delimiter: DEFAULT_DELIMITER,
        requiredHeaders: MEASUREMENTS_REQUIRED,
        csvHeaders: MAPPING_HEADERS
      });
    }

    it('rejects a too-many-fields row carrying __parsed_extra instead of ingesting a phantom column', () => {
      // papaparse emits the leftover cell as `__parsed_extra: ['leftover']`. The plan has 4 slots;
      // the 5th entry has no output key and previously fell through to normalizeHeader('__parsed_extra')
      // === 'parsedextra', silently injecting an unmapped column into the upload.
      const ragged = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '12.5', __parsed_extra: ['leftover'] };

      const result = resolveOnMappingPath([ragged]);

      expect(result.validRows).toHaveLength(0);
      expect(result.invalidRows).toHaveLength(1);
      expect(result.invalidRows[0].failureReason).toMatch(/extra|too many columns/i);
      // The phantom column must never survive under ANY key (literal or normalized).
      for (const row of [...result.validRows, ...result.invalidRows]) {
        expect(Object.keys(row)).not.toContain('__parsed_extra');
        expect(Object.keys(row)).not.toContain('parsedextra');
      }
    });

    it('rejects a too-few-fields row whose trailing header keys papaparse omitted', () => {
      // A line with fewer delimited values than headers yields an object missing the trailing keys
      // (a trailing EMPTY value still produces the key, so absent keys reliably mean a malformed line).
      // The omitted column here is the OPTIONAL `dbh`: all required fields are present, so this row
      // would pass validation today — it can only be rejected by genuine too-few-column detection,
      // not by the pre-existing missing-required-field check.
      const tooFew = { tag: 'T1', spcode: 'abc', quadrat: 'q1' };

      const result = resolveOnMappingPath([tooFew]);

      expect(result.validRows).toHaveLength(0);
      expect(result.invalidRows).toHaveLength(1);
      expect(result.invalidRows[0].failureReason).toMatch(/too few columns/i);
    });

    it('rejects only the ragged rows in a mixed chunk and keeps the well-formed one', () => {
      const good = { tag: 'T2', spcode: 'def', quadrat: 'q2', dbh: '8.25' };
      const tooMany = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '12.5', __parsed_extra: ['junk'] };
      const tooFew = { tag: 'T3', spcode: 'ghi' };

      const result = resolveOnMappingPath([good, tooMany, tooFew]);

      expect(result.validRows).toHaveLength(1);
      expect(result.validRows[0].tag).toBe('T2');
      expect(result.validRows[0].dbh).toBe(8.25);
      expect(result.invalidRows).toHaveLength(2);
      // The well-formed row must not carry any extra-column residue.
      expect(Object.keys(result.validRows[0])).not.toContain('parsedextra');
    });
  });

  describe('source indexes of accepted rows (staging ordinals)', () => {
    const SOURCE_INDEX_HEADERS = ['tag', 'spcode', 'quadrat', 'dbh'];
    const validRawRow = (tag: string) => ({ tag, spcode: 'abc', quadrat: 'q1', dbh: '12.5' });
    const rowMissingTag = () => ({ tag: '', spcode: 'abc', quadrat: 'q1', dbh: '12.5' });
    const rowWithTooFewColumns = (tag: string) => ({ tag, spcode: 'abc' });

    function resolveWithMode(rawRows: Record<string, string>[], uploadMode: 'revisions' | 'other', parsedFieldCount = SOURCE_INDEX_HEADERS.length) {
      return resolveMeasurementChunk(rawRows, parsedFieldCount, {
        formType: FormType.measurements,
        uploadMode,
        delimiter: DEFAULT_DELIMITER,
        requiredHeaders: MEASUREMENTS_REQUIRED,
        csvHeaders: SOURCE_INDEX_HEADERS
      });
    }

    it('reports the chunk-relative source index of every accepted row so staging can keep file ordinals', () => {
      const rows = [validRawRow('T1'), rowMissingTag(), validRawRow('T3')];
      const result = resolveWithMode(rows, 'other');
      console.log(
        '[source-index] plan path',
        result.validRowSourceIndexes,
        result.invalidRows.map(row => row.failureReason)
      );
      expect(result.plan).not.toBeNull();
      expect(result.validRows.map(row => row.tag)).toEqual(['T1', 'T3']);
      expect(result.validRowSourceIndexes).toEqual([0, 2]);
    });

    it('skips a ragged row the plan rejects before validation without shifting later indexes', () => {
      const rows = [rowWithTooFewColumns('T0'), validRawRow('T1'), rowMissingTag(), rowWithTooFewColumns('T3'), validRawRow('T4')];
      const result = resolveWithMode(rows, 'other');
      console.log(
        '[source-index] ragged rows',
        result.validRowSourceIndexes,
        result.invalidRows.map(row => row.failureReason)
      );
      expect(result.validRows.map(row => row.tag)).toEqual(['T1', 'T4']);
      expect(result.validRowSourceIndexes).toEqual([1, 4]);
    });

    it('reports source indexes on the plan-less revisions path too', () => {
      const rows = [rowMissingTag(), validRawRow('T1'), validRawRow('T2')];
      const result = resolveWithMode(rows, 'revisions');
      console.log(
        '[source-index] plan-less path',
        result.validRowSourceIndexes,
        result.invalidRows.map(row => row.failureReason)
      );
      expect(result.plan).toBeNull();
      expect(result.validRows.map(row => row.tag)).toEqual(['T1', 'T2']);
      expect(result.validRowSourceIndexes).toEqual([1, 2]);
    });

    it('reports no source indexes when the whole chunk is rejected for a column-count mismatch', () => {
      const result = resolveWithMode([validRawRow('T1')], 'other', SOURCE_INDEX_HEADERS.length + 1);
      console.log('[source-index] column-count mismatch', result.columnCountMismatch, result.validRowSourceIndexes);
      expect(result.columnCountMismatch).toBe(true);
      expect(result.validRowSourceIndexes).toEqual([]);
    });
  });

  describe('ignored/dropped-column diagnostics (M4)', () => {
    it('reports the count of columns the plan dropped (so a mis-mapped column is not silent)', () => {
      // 'lx' is sourced from 'MyX'; the literal 'lx' header is unclaimed and diverted to an inert
      // ignored key, then stripped on collapse. That dropped column must be surfaced as a count.
      const csvHeaders = ['lx', 'MyX', 'tag', 'spcode', 'quadrat', 'ly', 'date'];
      const rawRow = { lx: '9.9', MyX: '12.5', tag: 'T1', spcode: 'abc', quadrat: 'q1', ly: '3.0', date: '2023-05-17' };

      const result = resolveMeasurementChunk([rawRow], csvHeaders.length, {
        formType: FormType.measurements,
        uploadMode: 'other',
        delimiter: DEFAULT_DELIMITER,
        requiredHeaders: MEASUREMENTS_REQUIRED,
        csvHeaders,
        storedMapping: lxRenamedMapping(csvHeaders)
      });

      expect(result.diagnostics.ignoredColumnCount).toBe(1);
    });

    it('reports zero ignored columns when every header resolves cleanly', () => {
      const csvHeaders = ['tag', 'spcode', 'quadrat', 'dbh'];
      const rawRow = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '12.5' };

      const result = resolveMeasurementChunk([rawRow], csvHeaders.length, {
        formType: FormType.measurements,
        uploadMode: 'other',
        delimiter: DEFAULT_DELIMITER,
        requiredHeaders: MEASUREMENTS_REQUIRED,
        csvHeaders
      });

      expect(result.diagnostics.ignoredColumnCount).toBe(0);
    });
  });

  describe('bad-input rejection through the server path (M1/M2)', () => {
    const HEADERS = ['tag', 'spcode', 'quadrat', 'dbh', 'date'];

    function resolveOnMappingPath(rawRow: Record<string, string>) {
      return resolveMeasurementChunk([rawRow], HEADERS.length, {
        formType: FormType.measurements,
        uploadMode: 'other',
        delimiter: DEFAULT_DELIMITER,
        requiredHeaders: MEASUREMENTS_REQUIRED,
        csvHeaders: HEADERS
      });
    }

    it('rejects a non-numeric dbh instead of ingesting it verbatim', () => {
      const result = resolveOnMappingPath({ tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: 'oops', date: '2023-05-17' });
      expect(result.validRows).toHaveLength(0);
      expect(result.invalidRows).toHaveLength(1);
      expect(result.invalidRows[0].failureReason).toContain('Non-numeric value for dbh');
    });

    it('rejects an unparseable date instead of inserting the raw string', () => {
      const result = resolveOnMappingPath({ tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '12.5', date: 'definitely-not-a-date' });
      expect(result.validRows).toHaveLength(0);
      expect(result.invalidRows).toHaveLength(1);
      expect(result.invalidRows[0].failureReason).toContain('Unparseable date');
      // The diagnostic is still recorded for logging.
      expect(result.diagnostics.invalidDateValues).toContain('definitely-not-a-date');
    });

    it('still accepts a clean row through the same path', () => {
      const result = resolveOnMappingPath({ tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '12.5', date: '2023-05-17' });
      expect(result.invalidRows).toHaveLength(0);
      expect(result.validRows).toHaveLength(1);
      expect(result.validRows[0].dbh).toBe(12.5);
      expect(result.validRows[0].date).toBeInstanceOf(Date);
    });
  });

  it('uses RequiredTableHeadersByFormType[measurements] to drive validation', () => {
    const required = RequiredTableHeadersByFormType[FormType.measurements];
    expect(required.length).toBeGreaterThan(0);
    const csvHeaders = required.map(h => h.label);
    const rawRow: Record<string, string> = {};
    // Give each required field a type-valid value: numeric fields need a number, date a real date,
    // everything else a plain token. (A complete, VALID row must be accepted.)
    const valueForField = (label: string): string => (['dbh', 'hom', 'lx', 'ly'].includes(label) ? '1' : label === 'date' ? '2023-05-17' : 'x');
    csvHeaders.forEach(label => (rawRow[label] = valueForField(label)));

    const result = resolveMeasurementChunk([rawRow], csvHeaders.length, {
      formType: FormType.measurements,
      uploadMode: 'revisions',
      delimiter: DEFAULT_DELIMITER,
      requiredHeaders: required,
      csvHeaders
    });

    expect(result.validRows).toHaveLength(1);
  });
});

describe('coordinate sign handling', () => {
  const HEADERS = ['quadrat', 'tag', 'stemtag', 'spcode', 'dbh', 'hom', 'DTN', 'codes', 'notes', 'date', 'px', 'py', 'lx', 'ly'];

  function chunk(overrides: Record<string, string>) {
    const base: Record<string, string> = {
      quadrat: 'A01',
      tag: '1',
      stemtag: '1',
      spcode: 'ULMALA',
      dbh: '20',
      hom: '1.3',
      DTN: '10',
      codes: '',
      notes: '',
      date: '2026-01-20',
      px: '5',
      py: '5',
      lx: '5',
      ly: '5'
    };
    return resolveMeasurementChunk([{ ...base, ...overrides }], HEADERS.length, {
      formType: FormType.measurements,
      uploadMode: 'other',
      delimiter: ',',
      requiredHeaders: [{ label: 'tag' }, { label: 'spcode' }, { label: 'quadrat' }, { label: 'lx' }, { label: 'ly' }, { label: 'date' }],
      csvHeaders: HEADERS
    });
  }

  it.each([
    ['lx', '-0.5'],
    ['ly', '-6.35'],
    ['px', '-0.271'],
    ['py', '-2.5']
  ])('accepts negative %s', (field, value) => {
    const r = chunk({ [field]: value });
    expect(r.invalidRows, `negative ${field} must not reject: ${JSON.stringify(r.invalidRows[0]?.failureReason)}`).toHaveLength(0);
    expect(r.validRows).toHaveLength(1);
  });

  it.each([
    ['dbh', '-1'],
    ['hom', '-0.2']
  ])('still rejects negative %s', (field, value) => {
    const r = chunk({ [field]: value });
    expect(r.invalidRows).toHaveLength(1);
    expect(r.invalidRows[0].failureReason).toContain(field);
  });

  it('ignores a negative passthrough column', () => {
    const r = chunk({ DTN: '-20' });
    expect(r.invalidRows, 'DTN is not an ingested field and must not reject the row').toHaveLength(0);
  });

  it.each(['lx', 'px', 'dbh'])('still rejects non-numeric %s', field => {
    const r = chunk({ [field]: '12.5abc' });
    expect(r.invalidRows).toHaveLength(1);
    expect(r.invalidRows[0].failureReason).toContain('Non-numeric');
  });

  it.each(['lx', 'px', 'dbh'])('still rejects %s above MAX_DECIMAL', field => {
    const r = chunk({ [field]: '1000000.5' });
    expect(r.invalidRows).toHaveLength(1);
    expect(r.invalidRows[0].failureReason).toContain('out of range');
  });

  it.each(['lx', 'ly', 'px', 'py'])('rejects signed %s below -MAX_DECIMAL', field => {
    const r = chunk({ [field]: '-1000000.5' });
    expect(r.invalidRows).toHaveLength(1);
    expect(r.invalidRows[0].failureReason).toContain('out of range');
  });

  it('rounds px/py to six decimals', () => {
    expect(transformMeasurementValue('1.23456789', 'px', FormType.measurements)).toBe(1.234568);
    expect(transformMeasurementValue('-1.23456789', 'py', FormType.measurements)).toBe(-1.234568);
  });
});

describe('stored-scale rounding of uploaded measurements (#612, contract 7)', () => {
  const STORED_DECIMAL_FIELDS = ['dbh', 'hom', 'lx', 'ly', 'px', 'py'] as const;

  // Expected values are what MySQL 8 stores for CAST('<uploaded text>' AS DECIMAL(12,6)), the type of all
  // six staging columns. The rounding matrix itself lives in storedfieldcomparison.test.ts.
  it.each(STORED_DECIMAL_FIELDS)('%s: uploaded text is rounded to the six decimals its column stores', field => {
    const transform = (uploadedText: string) => transformMeasurementValue(uploadedText, field, FormType.measurements);
    expect(transform('12.3456789'), `${field}: the value reported in #612`).toBe(12.345679);
    expect(transform('1.0000025'), `${field}: a 7th-decimal tie rounds away from zero`).toBe(1.000003);
    expect(transform('-1.0000025'), `${field}: a negative tie rounds away from zero`).toBe(-1.000003);
    expect(transform('15.678'), `${field}: fewer than six decimals are kept as uploaded`).toBe(15.678);
  });

  it.each([
    ['1.234566499999999999', 1.234566, 'just under a tie'],
    ['1.234566500000000001', 1.234567, 'just over a tie']
  ])('dbh: rounds %s from its text, not from the double it parses to (%s)', (uploadedText, storedValue) => {
    expect(Number('1.234566499999999999'), 'both fixtures must parse to the same double').toBe(Number('1.234566500000000001'));
    expect(transformMeasurementValue(uploadedText, 'dbh', FormType.measurements)).toBe(storedValue);
  });

  describe('numeric text that is not a base-10 decimal', () => {
    const NON_DECIMAL_TEXT = [
      ['0x1A', 'hexadecimal'],
      ['0b101', 'binary'],
      ['0o17', 'octal']
    ];

    it.each(STORED_DECIMAL_FIELDS.flatMap(field => NON_DECIMAL_TEXT.map(([text, base]) => [field, text, base])))(
      '%s: %s (%s) is returned as text, not as the number JavaScript reads it as',
      (field, text) => {
        expect(transformMeasurementValue(text, field, FormType.measurements)).toBe(text);
      }
    );

    it.each(NON_DECIMAL_TEXT)('validateMeasurementRow rejects %s (%s) as a non-numeric dbh', text => {
      const row = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: text };
      const result = validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements);
      expect(result.valid, result.failureReason).toBe(false);
      expect(result.failureReason).toBe(`Non-numeric value for dbh: ${text}`);
    });

    it.each([
      ['1e2', 100],
      [' 12.5 ', 12.5],
      ['.5', 0.5],
      ['5.', 5],
      ['+5', 5]
    ])('still reads %j as the base-10 number %s', (text, expected) => {
      expect(transformMeasurementValue(text, 'dbh', FormType.measurements)).toBe(expected);
    });

    it('still accepts a numeric dbh passed as a number', () => {
      const row = { tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: 12.5 as unknown as string };
      expect(validateMeasurementRow(row, MEASUREMENTS_REQUIRED, DEFAULT_DELIMITER, FormType.measurements).valid).toBe(true);
    });

    it('the server staging resolver rejects a hexadecimal dbh instead of staging 26', () => {
      const csvHeaders = ['tag', 'spcode', 'quadrat', 'dbh', 'date'];
      const result = resolveMeasurementChunk([{ tag: 'T1', spcode: 'abc', quadrat: 'q1', dbh: '0x1A', date: '2024-06-15' }], csvHeaders.length, {
        formType: FormType.measurements,
        uploadMode: 'other',
        delimiter: DEFAULT_DELIMITER,
        requiredHeaders: MEASUREMENTS_REQUIRED,
        csvHeaders
      });
      expect(result.validRows.map(row => row.dbh)).toEqual([]);
      expect(result.invalidRows.map(row => [row.dbh, row.failureReason])).toEqual([['0x1A', 'Non-numeric value for dbh: 0x1A']]);
    });
  });

  it.each([
    ['1e400', Infinity],
    ['-1e400', -Infinity]
  ])('dbh: %s overflows to %s for validateMeasurementRow to reject', (uploadedText, parsedValue) => {
    expect(transformMeasurementValue(uploadedText, 'dbh', FormType.measurements)).toBe(parsedValue);
  });

  it('the server staging resolver keeps six decimals of dbh and hom on an accepted row', () => {
    const csvHeaders = ['tag', 'stemtag', 'spcode', 'quadrat', 'lx', 'ly', 'dbh', 'hom', 'date', 'codes'];
    const rawRow = {
      tag: 'T612',
      stemtag: '1',
      spcode: 'ACERRU',
      quadrat: 'Q01',
      lx: '1.5',
      ly: '2.5',
      dbh: '12.3456789',
      hom: '1.3456789',
      date: '2026-01-20',
      codes: 'A'
    };

    const result = resolveMeasurementChunk([rawRow], csvHeaders.length, {
      formType: FormType.measurements,
      uploadMode: 'other',
      delimiter: DEFAULT_DELIMITER,
      requiredHeaders: MEASUREMENTS_REQUIRED,
      csvHeaders
    });
    expect(result.invalidRows, JSON.stringify(result.invalidRows)).toHaveLength(0);
    expect(result.validRows).toHaveLength(1);
    expect(result.validRows[0].dbh).toBe(12.345679);
    expect(result.validRows[0].hom).toBe(1.345679);
  });
});
