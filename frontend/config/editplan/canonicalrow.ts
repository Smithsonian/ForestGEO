import { InvalidFieldValueError, PER_COLUMN_DECIMAL_PRECISION, isDateField, normalizeNumericValue } from './fieldpolicy';
import { roundDecimalTextToStoredScale, STORED_DECIMAL_SCALE } from './storedfieldcomparison';

export type RowMode = 'revision-update' | 'revision-insert';

type CanonicalField =
  | 'TreeTag'
  | 'StemTag'
  | 'SpeciesCode'
  | 'QuadratName'
  | 'StemLocalX'
  | 'StemLocalY'
  | 'StemPlotX'
  | 'StemPlotY'
  | 'MeasuredDBH'
  | 'MeasuredHOM'
  | 'MeasurementDate'
  | 'Attributes'
  | 'Description';

const UPDATE_FIELDS: readonly CanonicalField[] = [
  'MeasuredDBH',
  'MeasuredHOM',
  'MeasurementDate',
  'Attributes',
  'Description',
  'TreeTag',
  'StemTag',
  'SpeciesCode',
  'QuadratName',
  'StemLocalX',
  'StemLocalY',
  'StemPlotX',
  'StemPlotY'
];

const INSERT_FIELDS: readonly CanonicalField[] = [...UPDATE_FIELDS];

// Maps CSV lowercase alias keys onto their canonical field names.
// These come from the `revision-row-local` and `revision-identity` surfaces
// defined in fieldpolicy.ts — kept here so canonicalrow has a single source
// of truth for the CSV alias taxonomy.
const CSV_ALIAS_TO_CANONICAL: Record<string, CanonicalField> = {
  tag: 'TreeTag',
  stemtag: 'StemTag',
  spcode: 'SpeciesCode',
  quadrat: 'QuadratName',
  lx: 'StemLocalX',
  ly: 'StemLocalY',
  px: 'StemPlotX',
  py: 'StemPlotY',
  dbh: 'MeasuredDBH',
  hom: 'MeasuredHOM',
  date: 'MeasurementDate',
  codes: 'Attributes',
  comments: 'Description'
};

const ALL_CANONICAL_FIELD_SET: ReadonlySet<string> = new Set<string>(INSERT_FIELDS);
const UPDATE_FIELD_SET: ReadonlySet<CanonicalField> = new Set(UPDATE_FIELDS);
const INSERT_FIELD_SET: ReadonlySet<CanonicalField> = new Set(INSERT_FIELDS);

function toCanonicalKey(key: string): CanonicalField | null {
  if (Object.prototype.hasOwnProperty.call(CSV_ALIAS_TO_CANONICAL, key)) return CSV_ALIAS_TO_CANONICAL[key];
  if (ALL_CANONICAL_FIELD_SET.has(key)) return key as CanonicalField;
  return null;
}

function normalizeString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (trimmed === '' || trimmed.toUpperCase() === 'NULL') return null;
  return trimmed;
}

function normalizeDate(value: unknown): string | null {
  const trimmed = normalizeString(value);
  if (trimmed === null) return null;
  const datePrefix = trimmed.match(/^(\d{4}-\d{2}-\d{2})(?:$|T)/)?.[1];
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new InvalidFieldValueError('MeasurementDate', value, 'Field "MeasurementDate" must be a valid date');
  }

  const normalized = parsed.toISOString().slice(0, 10);
  if (datePrefix && datePrefix !== normalized) {
    throw new InvalidFieldValueError('MeasurementDate', value, 'Field "MeasurementDate" must be a valid date');
  }

  return datePrefix ?? normalized;
}

/**
 * Rounds the way MySQL stores a DECIMAL(12,6): half away from zero on the decimal text, never through a
 * double, so `-0.0000004` becomes 0 (not -0) and `1.2345665` becomes 1.234567.
 */
function normalizeDecimal(field: string, value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && normalizeString(value) === null) return null;
  const parsed = normalizeNumericValue(field, value);
  const roundedText = roundDecimalTextToStoredScale(typeof value === 'string' ? value.trim() : String(value));
  return Number(roundedText ?? parsed.toFixed(STORED_DECIMAL_SCALE));
}

/**
 * Normalizes a CSV row into the stable, hashable shape the editplan analyzer
 * and apply path both consume.
 *
 * Both modes accept the full editable surface — row-local fields
 * (`MeasuredDBH`, `MeasuredHOM`, `MeasurementDate`, `Attributes`,
 * `Description`) plus identity/coordinate fields (`TreeTag`, `StemTag`,
 * `SpeciesCode`, `QuadratName`, `StemLocalX`, `StemLocalY`). Phase 2 of the
 * revision-upload work removed the row-local-only restriction on
 * `revision-update` so identity edits flow through the same analyzer + writer
 * as the single-row PATCH path.
 *
 * Numeric fields are rounded to the stored DECIMAL(12,6) scale (Revisions compare and store six decimals;
 * the 2-decimal grid precision applies to hand edits only).
 *
 * Keys absent in the input are absent in the output (no `undefined`
 * pollution). Unknown keys are silently dropped. The function is idempotent:
 * calling it twice with the same mode yields the same result.
 */
export function canonicalizeRowForHash(row: Record<string, unknown>, mode: RowMode): Record<string, unknown> {
  const allowedSet = mode === 'revision-insert' ? INSERT_FIELD_SET : UPDATE_FIELD_SET;
  const out: Record<string, unknown> = {};

  for (const [rawKey, rawValue] of Object.entries(row)) {
    const canonical = toCanonicalKey(rawKey);
    if (canonical === null || !allowedSet.has(canonical)) continue;

    if (isDateField(canonical)) {
      out[canonical] = normalizeDate(rawValue);
      continue;
    }

    if (PER_COLUMN_DECIMAL_PRECISION[canonical] !== undefined) {
      out[canonical] = normalizeDecimal(canonical, rawValue);
      continue;
    }

    out[canonical] = normalizeString(rawValue);
  }

  return out;
}
