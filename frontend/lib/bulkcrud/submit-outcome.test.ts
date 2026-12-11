import { describe, expect, it } from 'vitest';
import type { QuadratOverlapSummary } from '@/lib/provisioning/quadrat-collection-validation';
import { describeAllRowsAlreadyExist, describeSkippedRows, readBulkcrudSubmitOutcome, reportsSkippedRows, type BulkcrudSkippedRow } from './submit-outcome';

const SUCCESS_MESSAGE = 'Insert to SQL successful';
const SUBMITTED_ROW_IDS = ['r1', 'r2'];
const ATTRIBUTES_GRID = 'attributes';
const QUADRATS_GRID = 'quadrats';

const OVERLAP_SUMMARY: QuadratOverlapSummary = {
  layoutSignature: 'quadrat-layout-v1-abc',
  reportedPairCount: 1,
  minimumPairCount: 1,
  truncated: false,
  pairs: [{ key: 'Q01|Q02', message: 'Quadrat "Q01" overlaps quadrat "Q02".' }]
};

function reply(overrides: Record<string, unknown>) {
  return { message: SUCCESS_MESSAGE, savedRowCount: 1, skippedRows: [{ rowID: 'r1', name: 'A' }], overlapSummary: null, ...overrides };
}

function withoutKey(key: string) {
  const complete: Record<string, unknown> = reply({});
  delete complete[key];
  return complete;
}

describe('readBulkcrudSubmitOutcome treats anything that is not a complete, consistent reply as "not confirmed"', () => {
  it.each([
    { label: 'null', payload: null },
    { label: 'an html error page', payload: '<html>502</html>' },
    { label: 'an empty array', payload: [] },
    { label: 'a number', payload: 5 },
    { label: 'an empty object', payload: {} },
    { label: 'the old { success: true } reply', payload: { success: true } },
    { label: 'only the success message', payload: { message: SUCCESS_MESSAGE } },
    { label: 'a reply missing savedRowCount', payload: withoutKey('savedRowCount') },
    { label: 'a reply missing skippedRows', payload: withoutKey('skippedRows') },
    { label: 'a reply missing overlapSummary', payload: withoutKey('overlapSummary') },
    { label: 'savedRowCount sent as text', payload: reply({ savedRowCount: '1' }) },
    { label: 'skippedRows sent as text', payload: reply({ skippedRows: 'A' }) },
    { label: 'a skipped row without a name', payload: reply({ skippedRows: [{ rowID: 'r1' }] }) },
    { label: 'a skipped row that was never submitted', payload: reply({ skippedRows: [{ rowID: 'r9', name: 'A' }] }) },
    {
      label: 'one row skipped twice',
      payload: reply({
        savedRowCount: 0,
        skippedRows: [
          { rowID: 'r1', name: 'A' },
          { rowID: 'r1', name: 'A' }
        ]
      })
    },
    { label: 'overlapSummary as a number', payload: reply({ overlapSummary: 5 }) },
    { label: 'overlapSummary without pairs', payload: reply({ overlapSummary: {} }) },
    { label: 'an overlap pair without a message', payload: reply({ overlapSummary: { pairs: [{}] } }) },
    { label: 'an overlap summary with truncated sent as text', payload: reply({ overlapSummary: { ...OVERLAP_SUMMARY, truncated: 'false' } }) },
    { label: 'an overlap summary without truncated', payload: reply({ overlapSummary: { pairs: OVERLAP_SUMMARY.pairs } }) },
    { label: 'a truncated overlap summary without a pair count', payload: reply({ overlapSummary: { pairs: OVERLAP_SUMMARY.pairs, truncated: true } }) },
    {
      label: 'a truncated overlap summary with a fractional pair count',
      payload: reply({ overlapSummary: { ...OVERLAP_SUMMARY, truncated: true, minimumPairCount: 1.5 } })
    },
    {
      label: 'a truncated overlap summary with fewer pairs counted than shown',
      payload: reply({ overlapSummary: { ...OVERLAP_SUMMARY, truncated: true, minimumPairCount: 0 } })
    },
    { label: 'more rows saved and skipped than were submitted', payload: reply({ savedRowCount: 2 }) },
    { label: 'fewer rows saved and skipped than were submitted', payload: reply({ savedRowCount: 0 }) }
  ])('returns null for $label', ({ payload }) => {
    const outcome = readBulkcrudSubmitOutcome(payload, SUBMITTED_ROW_IDS);
    expect(outcome, `payload ${JSON.stringify(payload)} must not be read as a confirmed save`).toBeNull();
  });

  it.each([
    { label: 'one row saved and one skipped', payload: reply({}) },
    {
      label: 'both rows saved with a truncated overlap summary that gives its count',
      payload: reply({ savedRowCount: 2, skippedRows: [], overlapSummary: { ...OVERLAP_SUMMARY, truncated: true, minimumPairCount: 2 } })
    },
    { label: 'both rows saved with an overlap summary', payload: reply({ savedRowCount: 2, skippedRows: [], overlapSummary: OVERLAP_SUMMARY }) }
  ])('returns exactly savedRowCount, skippedRows and overlapSummary for $label', ({ payload }) => {
    const outcome = readBulkcrudSubmitOutcome(payload, SUBMITTED_ROW_IDS);
    expect(outcome, `payload ${JSON.stringify(payload)} is a complete reply and must be read`).toEqual({
      savedRowCount: payload.savedRowCount,
      skippedRows: payload.skippedRows,
      overlapSummary: payload.overlapSummary
    });
  });
});

describe('the sentences about rows that already exist', () => {
  const stemCodes: BulkcrudSkippedRow[] = [
    { rowID: 'r1', name: 'A' },
    { rowID: 'r2', name: 'd' }
  ];

  it('names the stem codes that were not saved', () => {
    expect(describeSkippedRows(ATTRIBUTES_GRID, stemCodes)).toBe('Not saved, because these stem codes already exist: A, d.');
  });

  it('names the quadrat names that were not saved', () => {
    expect(describeSkippedRows(QUADRATS_GRID, [{ rowID: 'r1', name: 'Q01' }])).toBe('Not saved, because these quadrat names already exist in this plot: Q01.');
  });

  it('says nothing was saved when every stem code exists, and where to change one', () => {
    expect(describeAllRowsAlreadyExist(ATTRIBUTES_GRID, stemCodes)).toBe(
      'Nothing was saved: every stem code entered already exists (A, d). Existing entries are changed by editing them in the grid.'
    );
  });

  it('says nothing was saved when every quadrat name exists, and where to change one', () => {
    expect(describeAllRowsAlreadyExist(QUADRATS_GRID, [{ rowID: 'r1', name: 'q01' }])).toBe(
      'Nothing was saved: every quadrat name entered already exists in this plot (q01). Existing entries are changed by editing them in the grid.'
    );
  });
});

describe('reportsSkippedRows', () => {
  it.each([
    { gridType: 'attributes', expected: true },
    { gridType: 'quadrats', expected: true },
    { gridType: 'species', expected: false },
    { gridType: 'personnel', expected: false },
    { gridType: 'measurementssummary', expected: false }
  ])('is $expected for the $gridType grid', ({ gridType, expected }) => {
    expect(reportsSkippedRows(gridType), `grid type ${gridType}`).toBe(expected);
  });
});
