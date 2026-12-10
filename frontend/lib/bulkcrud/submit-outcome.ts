import type { QuadratOverlapSummary } from '@/lib/provisioning/quadrat-collection-validation';

export const BULKCRUD_SUCCESS_MESSAGE = 'Insert to SQL successful';
export const BULKCRUD_REFUSAL_CODES = {
  allRowsAlreadyExist: 'ALL_ROWS_ALREADY_EXIST',
  invalidQuadratGeometry: 'INVALID_QUADRAT_GEOMETRY',
  plotNotFound: 'PLOT_NOT_FOUND'
} as const;
export const EDIT_EXISTING_ENTRIES_SENTENCE = 'Existing entries are changed by editing them in the grid.';
export const BULKCRUD_SAVE_UNCONFIRMED_MESSAGE = 'The save could not be confirmed. Check the grid before finalizing again.';
/** The cell that names an entry, for the grid types whose manual entry skips an entry that already exists. */
export const BULKCRUD_ENTRY_NAME_FIELD: Readonly<Record<string, string>> = { attributes: 'code', quadrats: 'quadrat' };

export interface BulkcrudSkippedRow {
  rowID: string;
  name: string;
}
export interface BulkcrudSubmitOutcome {
  savedRowCount: number;
  skippedRows: BulkcrudSkippedRow[];
  overlapSummary: QuadratOverlapSummary | null;
}

export function reportsSkippedRows(gridType: string): boolean {
  return Object.hasOwn(BULKCRUD_ENTRY_NAME_FIELD, gridType);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isSkippedRow(value: unknown): value is BulkcrudSkippedRow {
  return isPlainObject(value) && typeof value.rowID === 'string' && typeof value.name === 'string';
}
function isOverlapSummary(value: unknown): value is QuadratOverlapSummary {
  if (!isPlainObject(value) || !Array.isArray(value.pairs)) return false;
  if (!value.pairs.every(pair => isPlainObject(pair) && typeof pair.message === 'string')) return false;
  if (typeof value.truncated !== 'boolean') return false;
  return !value.truncated || (Number.isInteger(value.minimumPairCount) && (value.minimumPairCount as number) >= value.pairs.length);
}

/** Returns null when a 200 reply is not a complete outcome for the rows submitted: the save could not be confirmed. */
export function readBulkcrudSubmitOutcome(payload: unknown, submittedRowIDs: string[]): BulkcrudSubmitOutcome | null {
  if (!isPlainObject(payload)) return null;
  const { savedRowCount, skippedRows, overlapSummary } = payload;
  if (typeof savedRowCount !== 'number') return null;
  if (!Array.isArray(skippedRows) || !skippedRows.every(isSkippedRow)) return null;
  if (overlapSummary !== null && !isOverlapSummary(overlapSummary)) return null;
  const submitted = new Set(submittedRowIDs);
  const skippedRowIDs = new Set(skippedRows.map(skipped => skipped.rowID));
  if (skippedRowIDs.size !== skippedRows.length) return null;
  if (skippedRows.some(skipped => !submitted.has(skipped.rowID))) return null;
  if (savedRowCount + skippedRows.length !== submittedRowIDs.length) return null;
  return { savedRowCount, skippedRows, overlapSummary };
}

const ENTRY_WORDING: Readonly<Record<string, { skipped: string; allExist: string }>> = {
  attributes: { skipped: 'these stem codes already exist', allExist: 'every stem code entered already exists' },
  quadrats: { skipped: 'these quadrat names already exist in this plot', allExist: 'every quadrat name entered already exists in this plot' }
};

function listNames(skippedRows: BulkcrudSkippedRow[]): string {
  return skippedRows.map(skipped => skipped.name).join(', ');
}

export function describeSkippedRows(gridType: string, skippedRows: BulkcrudSkippedRow[]): string {
  return `Not saved, because ${ENTRY_WORDING[gridType].skipped}: ${listNames(skippedRows)}.`;
}

export function describeAllRowsAlreadyExist(gridType: string, skippedRows: BulkcrudSkippedRow[]): string {
  return `Nothing was saved: ${ENTRY_WORDING[gridType].allExist} (${listNames(skippedRows)}). ${EDIT_EXISTING_ENTRIES_SENTENCE}`;
}
