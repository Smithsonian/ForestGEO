import type { UserAuthRoles } from '@/config/macros';

export type EditSurface = 'measurementssummary' | 'failedmeasurements' | 'revision-row-local' | 'revision-identity';

export const EDITABLE_FIELDS_BY_SURFACE: Record<EditSurface, ReadonlySet<string>> = {
  measurementssummary: new Set([
    'SpeciesCode',
    'TreeTag',
    'StemTag',
    'QuadratName',
    'StemLocalX',
    'StemLocalY',
    'StemPlotX',
    'StemPlotY',
    'MeasurementDate',
    'MeasuredDBH',
    'MeasuredHOM',
    'Description',
    'Attributes'
  ]),
  failedmeasurements: new Set(['Tag', 'StemTag', 'SpCode', 'Quadrat', 'X', 'Y', 'DBH', 'HOM', 'Date', 'Codes', 'Comments']),
  'revision-row-local': new Set(['dbh', 'hom', 'date', 'codes', 'comments']),
  'revision-identity': new Set(['spcode', 'tag', 'stemtag', 'quadrat', 'lx', 'ly', 'px', 'py', 'dbh', 'hom', 'date', 'codes', 'comments'])
};

export const FIELD_ALIASES_BY_SURFACE: Record<EditSurface, Record<string, string>> = {
  measurementssummary: {
    speciesCode: 'SpeciesCode',
    treeTag: 'TreeTag',
    stemTag: 'StemTag',
    quadratName: 'QuadratName',
    stemLocalX: 'StemLocalX',
    stemLocalY: 'StemLocalY',
    stemPlotX: 'StemPlotX',
    stemPlotY: 'StemPlotY',
    measurementDate: 'MeasurementDate',
    measuredDBH: 'MeasuredDBH',
    measuredHOM: 'MeasuredHOM',
    description: 'Description',
    attributes: 'Attributes'
  },
  failedmeasurements: {
    tag: 'Tag',
    treeTag: 'Tag',
    rawTreeTag: 'Tag',
    RawTreeTag: 'Tag',
    stemTag: 'StemTag',
    rawStemTag: 'StemTag',
    RawStemTag: 'StemTag',
    spCode: 'SpCode',
    speciesCode: 'SpCode',
    rawSpCode: 'SpCode',
    RawSpCode: 'SpCode',
    quadrat: 'Quadrat',
    quadratName: 'Quadrat',
    rawQuadrat: 'Quadrat',
    RawQuadrat: 'Quadrat',
    x: 'X',
    stemLocalX: 'X',
    rawX: 'X',
    RawX: 'X',
    y: 'Y',
    stemLocalY: 'Y',
    rawY: 'Y',
    RawY: 'Y',
    dbh: 'DBH',
    measuredDBH: 'DBH',
    rawDBH: 'DBH',
    RawDBH: 'DBH',
    hom: 'HOM',
    measuredHOM: 'HOM',
    rawHOM: 'HOM',
    RawHOM: 'HOM',
    date: 'Date',
    measurementDate: 'Date',
    rawDate: 'Date',
    RawDate: 'Date',
    codes: 'Codes',
    attributes: 'Codes',
    rawCodes: 'Codes',
    RawCodes: 'Codes',
    comments: 'Comments',
    description: 'Comments',
    rawComments: 'Comments',
    RawComments: 'Comments'
  },
  'revision-row-local': {},
  'revision-identity': {}
};

export type ClearSemantics = 'no-op-on-blank' | 'clear-on-blank' | 'clear-on-explicit-null' | 'invalid-clear';

export const CLEAR_POLICY: Record<string, ClearSemantics> = {
  SpeciesCode: 'invalid-clear',
  TreeTag: 'invalid-clear',
  StemTag: 'invalid-clear',
  QuadratName: 'invalid-clear',
  Tag: 'invalid-clear',
  SpCode: 'invalid-clear',
  Quadrat: 'invalid-clear',
  X: 'no-op-on-blank',
  Y: 'no-op-on-blank',
  DBH: 'no-op-on-blank',
  HOM: 'no-op-on-blank',
  Date: 'invalid-clear',
  Codes: 'clear-on-blank',
  Comments: 'clear-on-blank',
  MeasuredDBH: 'no-op-on-blank',
  MeasuredHOM: 'no-op-on-blank',
  StemLocalX: 'no-op-on-blank',
  StemLocalY: 'no-op-on-blank',
  StemPlotX: 'no-op-on-blank',
  StemPlotY: 'no-op-on-blank',
  MeasurementDate: 'invalid-clear',
  Description: 'clear-on-blank',
  Attributes: 'clear-on-blank'
};

// Decimals a hand edit (grid, preview, undo) compares and hashes at. Revisions use the full stored scale instead (DecimalPrecisionMode).
export const PER_COLUMN_DECIMAL_PRECISION: Record<string, number> = {
  MeasuredDBH: 2,
  MeasuredHOM: 2,
  StemLocalX: 2,
  StemLocalY: 2,
  // Plot coordinates persist in DECIMAL(12,6) columns; keep the full stored
  // scale so diff/hash normalization never flags an unchanged 6-decimal value.
  StemPlotX: 6,
  StemPlotY: 6,
  DBH: 2,
  HOM: 2,
  X: 2,
  Y: 2
};

// Date-shaped fields across both surfaces. Analyzer diff and planhash
// normalization both key off this set — keeping them in lockstep so
// `from`/`to` comparisons and hash inputs agree for any new date column.
export const DATE_FIELDS: ReadonlySet<string> = new Set(['MeasurementDate', 'Date']);

export function isDateField(field: string): boolean {
  return DATE_FIELDS.has(field);
}

export class InvalidClearError extends Error {
  constructor(public field: string) {
    super(`Field "${field}" cannot be cleared`);
    this.name = 'InvalidClearError';
  }
}

export class InvalidFieldValueError extends Error {
  constructor(
    public field: string,
    public value: unknown,
    message = `Field "${field}" has an invalid value`
  ) {
    super(message);
    this.name = 'InvalidFieldValueError';
  }
}

// Every numeric edit-plan field currently persists to a DECIMAL(12,6)
// column. Keep parsing and representable-range validation at the API boundary
// so MySQL never has to coerce an out-of-range value in a permissive staging
// or deployment environment.
export const MAX_STORED_DECIMAL = 999999.999999;
export const BASE_10_NUMBER_PATTERN = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

export function parseFiniteBase10Number(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '' || !BASE_10_NUMBER_PATTERN.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

const TAXONOMIC_IDENTITY_FIELDS = new Set(['SpeciesCode', 'SpCode', 'spcode']);
const SPECIES_EDIT_ROLES = new Set<UserAuthRoles>(['global', 'db admin']);

export function isFieldEditableByRole(fieldName: string, role: UserAuthRoles | null | undefined): boolean {
  if (role === 'pending') return false;
  if (!TAXONOMIC_IDENTITY_FIELDS.has(fieldName)) return true;
  return role !== null && role !== undefined && SPECIES_EDIT_ROLES.has(role);
}

export function normalizeNumericValue(field: string, value: unknown): number {
  const parsed = parseFiniteBase10Number(value);
  if (parsed === null) {
    throw new InvalidFieldValueError(field, value, `Field "${field}" must be a finite number`);
  }
  if (Math.abs(parsed) > MAX_STORED_DECIMAL) {
    throw new InvalidFieldValueError(field, value, `Field "${field}" must be between -${MAX_STORED_DECIMAL} and ${MAX_STORED_DECIMAL}`);
  }
  return parsed;
}

function normalizeDateValue(field: string, value: unknown): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new InvalidFieldValueError(field, value, `Field "${field}" must be a valid date`);
    }
    return value.toISOString().slice(0, 10);
  }

  if (typeof value !== 'string') {
    throw new InvalidFieldValueError(field, value, `Field "${field}" must be a valid date`);
  }

  const trimmed = value.trim();
  const datePrefix = trimmed.match(/^(\d{4}-\d{2}-\d{2})(?:$|T)/)?.[1];
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    throw new InvalidFieldValueError(field, value, `Field "${field}" must be a valid date`);
  }
  const normalized = parsed.toISOString().slice(0, 10);
  if (datePrefix && datePrefix !== normalized) {
    throw new InvalidFieldValueError(field, value, `Field "${field}" must be a valid date`);
  }
  return datePrefix ?? normalized;
}

export function normalizeFieldValue(field: string, value: unknown): unknown {
  const policy = CLEAR_POLICY[field] ?? 'no-op-on-blank';
  if (value === undefined) return undefined;
  if (value === null) {
    if (policy === 'invalid-clear') throw new InvalidClearError(field);
    if (policy === 'no-op-on-blank') return undefined;
    return null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    const isLiteralNull = trimmed.toUpperCase() === 'NULL';
    if (trimmed === '' || isLiteralNull) {
      if (policy === 'invalid-clear') throw new InvalidClearError(field);
      if (policy === 'no-op-on-blank') return undefined;
      if (policy === 'clear-on-explicit-null' && !isLiteralNull) return undefined;
      return null;
    }
    if (PER_COLUMN_DECIMAL_PRECISION[field] !== undefined) return normalizeNumericValue(field, trimmed);
    if (isDateField(field)) return normalizeDateValue(field, trimmed);
    return trimmed;
  }
  if (PER_COLUMN_DECIMAL_PRECISION[field] !== undefined) return normalizeNumericValue(field, value);
  if (isDateField(field)) return normalizeDateValue(field, value);
  return value;
}

export function canonicalizeEditPayload(surface: EditSurface, rawNewRow: Record<string, unknown>): Record<string, unknown> {
  const aliases = FIELD_ALIASES_BY_SURFACE[surface];
  const canonical: Record<string, unknown> = {};
  for (const [rawKey, value] of Object.entries(rawNewRow)) {
    const field = aliases[rawKey] ?? rawKey;
    const normalized = normalizeFieldValue(field, value);
    if (normalized !== undefined) canonical[field] = normalized;
  }
  return canonical;
}

// Canonical edit-plan fields that must never be negative. normalizeFieldValue
// deliberately passes numbers through unchanged (range handling is per field), so
// this is enforced as an explicit pass in analyzeEdit and shared with the grid
// editors, instead of letting a negative DBH be silently dropped or persisted.
export const NON_NEGATIVE_FIELDS: ReadonlySet<string> = new Set(['MeasuredDBH']);

export const NON_NEGATIVE_FIELD_MESSAGE: Record<string, string> = {
  MeasuredDBH: 'DBH must be non-negative'
};

export function isNegativeForNonNegativeField(field: string, value: unknown): boolean {
  if (!NON_NEGATIVE_FIELDS.has(field)) return false;
  const parsed = parseFiniteBase10Number(value);
  return parsed !== null && parsed < 0;
}

export function assertNonNegativeFields(canonicalRow: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(canonicalRow)) {
    if (isNegativeForNonNegativeField(field, value)) {
      throw new InvalidFieldValueError(field, value, NON_NEGATIVE_FIELD_MESSAGE[field] ?? `Field "${field}" must be non-negative`);
    }
  }
}

export function rejectDisallowedFields(surface: EditSurface, newRow: Record<string, unknown>): string[] | null {
  const allowed = EDITABLE_FIELDS_BY_SURFACE[surface];
  const disallowed: string[] = [];
  for (const key of Object.keys(newRow)) {
    if (!allowed.has(key)) disallowed.push(key);
  }
  return disallowed.length ? disallowed : null;
}

// Grid-side predicate: given a raw column field key (any case / alias form),
// does it resolve to a field that the server allowlist marks as editable?
// Importing this from `measurementscommons.tsx` keeps the client grid's
// readonly behavior synchronized with the server allowlist; no separate
// local read-only list to drift silently.
export function isFieldEditableOnSurface(surface: EditSurface, fieldName: string): boolean {
  const aliases = FIELD_ALIASES_BY_SURFACE[surface];
  const canonical = aliases[fieldName] ?? fieldName;
  return EDITABLE_FIELDS_BY_SURFACE[surface].has(canonical);
}
