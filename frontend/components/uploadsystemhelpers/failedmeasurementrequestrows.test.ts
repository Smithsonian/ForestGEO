import { describe, expect, it } from 'vitest';
import type { FileRow } from '@/config/macros/formdetails';
import { toFailedMeasurementRequestRows } from './failedmeasurementrequestrows';

const PLOT_ID = 7;
const CENSUS_ID = 11;

function requestDateOf(date: unknown): string | null {
  const rejectedRow = { tag: 'T1', date } as unknown as FileRow;
  return toFailedMeasurementRequestRows([rejectedRow], PLOT_ID, CENSUS_ID)[0].date;
}

describe('toFailedMeasurementRequestRows dates', () => {
  it('keeps the day a Date shows in the zone it was parsed in', () => {
    const lateEvening = new Date(2024, 5, 15, 23, 30);
    expect(requestDateOf(lateEvening), `local date of ${lateEvening.toString()}`).toBe('2024-06-15');
  });

  it('passes a YYYY-MM-DD date through as the day it names', () => {
    expect(requestDateOf('2024-06-15')).toBe('2024-06-15');
  });

  it.each([
    ['45366', 'an Excel serial left as text'],
    ['2024', 'a bare year left as text'],
    ['2024-02-30', 'text that is not a calendar date'],
    ['0999-01-01', 'a year MySQL DATE cannot hold'],
    ['not a date', 'free text']
  ])('sends %s (%s) as no date at all', text => {
    expect(requestDateOf(text)).toBeNull();
  });

  it('sends a row without a date as no date', () => {
    expect(requestDateOf(undefined)).toBeNull();
  });

  it('keeps a zero coordinate, DBH and HOM instead of sending them as blank', () => {
    const rejectedRow = { tag: 'T1', lx: 0, ly: 0, dbh: 0, hom: 0 } as unknown as FileRow;
    expect(toFailedMeasurementRequestRows([rejectedRow], PLOT_ID, CENSUS_ID)[0]).toMatchObject({ x: 0, y: 0, dbh: 0, hom: 0 });
  });
});
