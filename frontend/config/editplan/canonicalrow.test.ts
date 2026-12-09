import { describe, it, expect } from 'vitest';
import { canonicalizeRowForHash } from './canonicalrow';
import { InvalidFieldValueError } from './fieldpolicy';

describe('canonicalizeRowForHash', () => {
  describe('revision-update mode', () => {
    it('keeps row-local and identity fields together (Phase 2)', () => {
      const out = canonicalizeRowForHash({ dbh: '10', tag: 'T1', spcode: 'ABC', codes: 'M' }, 'revision-update');
      expect(out).toEqual({ MeasuredDBH: 10, TreeTag: 'T1', SpeciesCode: 'ABC', Attributes: 'M' });
    });

    it('accepts canonical keys as input', () => {
      const out = canonicalizeRowForHash({ MeasuredDBH: 10, Attributes: 'M' }, 'revision-update');
      expect(out).toEqual({ MeasuredDBH: 10, Attributes: 'M' });
    });

    it('keeps coordinate edits in revision-update mode', () => {
      const out = canonicalizeRowForHash({ lx: '3.14159', ly: '2.71828' }, 'revision-update');
      expect(out.StemLocalX).toBe(3.14159);
      expect(out.StemLocalY).toBe(2.71828);
    });

    it('maps px/py to plot coordinates at DECIMAL(12,6) precision, preserving sign', () => {
      const out = canonicalizeRowForHash({ px: '-2.5312449', py: '487.125' }, 'revision-update');
      expect(out.StemPlotX).toBe(-2.531245); // precision-6 rounds the 7th decimal
      expect(out.StemPlotY).toBe(487.125);
    });
  });

  describe('revision-insert mode', () => {
    it('keeps updatable + identity fields', () => {
      const out = canonicalizeRowForHash(
        { tag: 'T1', stemtag: 'S1', spcode: 'abc', quadrat: 'Q1', lx: '1.23456', ly: '2', dbh: '10', date: '2026-04-22' },
        'revision-insert'
      );
      expect(out.TreeTag).toBe('T1');
      expect(out.StemTag).toBe('S1');
      expect(out.SpeciesCode).toBe('abc');
      expect(out.QuadratName).toBe('Q1');
      expect(out.StemLocalX).toBe(1.23456);
      expect(out.StemLocalY).toBe(2);
      expect(out.MeasuredDBH).toBe(10);
      expect(out.MeasurementDate).toBe('2026-04-22');
    });

    it('omits identity keys that are not supplied in the input', () => {
      const out = canonicalizeRowForHash({ dbh: '5', hom: '1.3' }, 'revision-insert');
      expect(out).toEqual({ MeasuredDBH: 5, MeasuredHOM: 1.3 });
      expect(out).not.toHaveProperty('TreeTag');
    });
  });

  describe('normalization', () => {
    it('trims strings', () => {
      const out = canonicalizeRowForHash({ comments: '  hello  ' }, 'revision-update');
      expect(out.Description).toBe('hello');
    });

    it('collapses empty string to null', () => {
      const out = canonicalizeRowForHash({ comments: '' }, 'revision-update');
      expect(out.Description).toBeNull();
    });

    it("collapses 'NULL' placeholder (case-insensitive) to null", () => {
      const upper = canonicalizeRowForHash({ comments: 'NULL' }, 'revision-update');
      const lower = canonicalizeRowForHash({ comments: 'null' }, 'revision-update');
      const mixed = canonicalizeRowForHash({ comments: 'Null' }, 'revision-update');
      expect(upper.Description).toBeNull();
      expect(lower.Description).toBeNull();
      expect(mixed.Description).toBeNull();
    });

    it('coerces ISO datetime strings to YYYY-MM-DD', () => {
      const out = canonicalizeRowForHash({ date: '2026-04-22T00:00:00.000Z' }, 'revision-update');
      expect(out.MeasurementDate).toBe('2026-04-22');
    });

    it('passes through already-normalized YYYY-MM-DD dates unchanged', () => {
      const out = canonicalizeRowForHash({ date: '2026-04-22' }, 'revision-update');
      expect(out.MeasurementDate).toBe('2026-04-22');
    });

    it('rounds decimals to the stored DECIMAL(12,6) scale, not the 2-decimal grid precision', () => {
      const out = canonicalizeRowForHash({ dbh: '1.23456789' }, 'revision-update');
      expect(typeof out.MeasuredDBH).toBe('number');
      expect(out.MeasuredDBH).toBe(1.234568);
    });

    it('rounds StemLocalX and StemLocalY to the stored scale', () => {
      const out = canonicalizeRowForHash({ lx: '3.14159265', ly: '2.71828182' }, 'revision-insert');
      expect(out.StemLocalX).toBe(3.141593);
      expect(out.StemLocalY).toBe(2.718282);
    });

    it.each([
      ['dbh', 'MeasuredDBH'],
      ['hom', 'MeasuredHOM'],
      ['lx', 'StemLocalX'],
      ['ly', 'StemLocalY']
    ])('keeps a sub-0.01 difference in %s (%s) instead of rounding it away', (alias, canonicalField) => {
      expect(canonicalizeRowForHash({ [alias]: '14.004' }, 'revision-update')[canonicalField]).toBe(14.004);
      expect(canonicalizeRowForHash({ [alias]: '13.5004' }, 'revision-update')[canonicalField]).toBe(13.5004);
    });

    it.each([
      ['12.3456785', 12.345679, 'a half-up tie at the 7th decimal rounds away from zero, as MySQL does'],
      ['12.3456784', 12.345678, 'just below the tie rounds down'],
      ['-12.3456785', -12.345679, 'negative ties also round away from zero'],
      ['0.0000004', 0, 'a value that rounds to zero is a plain 0'],
      ['-0.0000004', 0, 'a negative value that rounds to zero is 0, not -0 (Object.is would see a change)'],
      ['1.2345665e0', 1.234567, 'exponent notation is rounded exactly, not through a double']
    ])('rounds %s to %s: %s', (text, expected) => {
      const rounded = canonicalizeRowForHash({ dbh: text }, 'revision-update').MeasuredDBH as number;
      expect(Object.is(rounded, expected)).toBe(true);
    });

    it('rounds a number input the same way as its text', () => {
      expect(canonicalizeRowForHash({ dbh: 12.3456789 }, 'revision-update').MeasuredDBH).toBe(12.345679);
    });

    it('is idempotent at six decimals', () => {
      const first = canonicalizeRowForHash({ dbh: '12.3456789', hom: '0.0000004', lx: '3.1415926' }, 'revision-update');
      expect(canonicalizeRowForHash(first, 'revision-update')).toEqual(first);
    });

    it('drops unknown keys', () => {
      const out = canonicalizeRowForHash({ dbh: '10', bogus: 'x', RowNumber: '99' }, 'revision-update');
      expect(out).not.toHaveProperty('bogus');
      expect(out).not.toHaveProperty('RowNumber');
    });

    it('is idempotent', () => {
      const first = canonicalizeRowForHash({ dbh: '10', comments: '  note ' }, 'revision-update');
      const second = canonicalizeRowForHash(first, 'revision-update');
      expect(second).toEqual(first);
    });

    it('is idempotent for revision-insert mode', () => {
      const first = canonicalizeRowForHash(
        { tag: 'T1', stemtag: 'S1', spcode: 'abc', lx: '1.23456', dbh: '9.9999', date: '2026-04-22T00:00:00Z' },
        'revision-insert'
      );
      const second = canonicalizeRowForHash(first, 'revision-insert');
      expect(second).toEqual(first);
    });

    it('produces null for date that is NULL placeholder', () => {
      const out = canonicalizeRowForHash({ date: 'NULL' }, 'revision-update');
      expect(out.MeasurementDate).toBeNull();
    });

    it('rejects unparseable and impossible dates', () => {
      expect(() => canonicalizeRowForHash({ date: 'not-a-date' }, 'revision-update')).toThrow(InvalidFieldValueError);
      expect(() => canonicalizeRowForHash({ date: '2026-02-30' }, 'revision-update')).toThrow(InvalidFieldValueError);
    });

    it('rejects malformed numeric strings instead of converting them to null', () => {
      expect(() => canonicalizeRowForHash({ dbh: '12abc' }, 'revision-update')).toThrow(InvalidFieldValueError);
      expect(() => canonicalizeRowForHash({ px: '0x10' }, 'revision-update')).toThrow(InvalidFieldValueError);
      expect(() => canonicalizeRowForHash({ hom: Number.NaN }, 'revision-update')).toThrow(InvalidFieldValueError);
    });

    it('rejects plot coordinates outside DECIMAL(12,6) while accepting the boundary', () => {
      expect(canonicalizeRowForHash({ px: '999999.999999' }, 'revision-update')).toMatchObject({ StemPlotX: 999999.999999 });
      expect(() => canonicalizeRowForHash({ px: '1000000' }, 'revision-update')).toThrow(InvalidFieldValueError);
      expect(() => canonicalizeRowForHash({ py: '-1000000' }, 'revision-insert')).toThrow(InvalidFieldValueError);
    });

    it('accepts numeric values directly without string conversion', () => {
      const out = canonicalizeRowForHash({ MeasuredDBH: 12.5 }, 'revision-update');
      expect(out.MeasuredDBH).toBe(12.5);
    });
  });
});
