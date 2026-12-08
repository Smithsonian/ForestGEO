import { isDateField, PER_COLUMN_DECIMAL_PRECISION } from './fieldpolicy';

// MySQL2 returns DECIMAL columns as strings (e.g. '3.500000') and DATE/DATETIME
// columns as Date objects. The client sends numbers and 'YYYY-MM-DD' strings.
// Comparing those raw with Object.is produces spurious fieldChanges that fire
// cross-row rules (R4) on every revert and edit. Normalize both sides to the
// same JS shape before diffing. isDateField is sourced from fieldpolicy so the
// planhash uses the same classification.
function normalizeAtPrecision(field: string, value: unknown, resolvePrecision: (field: string) => number | undefined): unknown {
  if (value === null || value === undefined) return value;
  if (isDateField(field)) {
    if (value instanceof Date && !isNaN(value.getTime())) return value.toISOString().slice(0, 10);
    if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value)) return value.slice(0, 10);
    return value;
  }
  const precision = resolvePrecision(field);
  if (precision !== undefined) {
    const num = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
    if (Number.isFinite(num)) return Number(num.toFixed(precision));
  }
  return value;
}

/**
 * How many decimals a numeric edit-plan field is compared and hashed at:
 * `grid` is the 2-decimal PER_COLUMN_DECIMAL_PRECISION that hand edits use,
 * `stored` is the full DECIMAL(12,6) scale that Revisions use.
 */
export type DecimalPrecisionMode = 'grid' | 'stored';

function resolveDecimalPlaces(field: string, mode: DecimalPrecisionMode): number | undefined {
  const gridPlaces = PER_COLUMN_DECIMAL_PRECISION[field];
  if (gridPlaces === undefined) return undefined;
  return mode === 'stored' ? STORED_DECIMAL_SCALE : gridPlaces;
}

export function normalizeForDiff(field: string, value: unknown, mode: DecimalPrecisionMode = 'grid'): unknown {
  return normalizeAtPrecision(field, value, f => resolveDecimalPlaces(f, mode));
}

export function fieldChanged(field: string, from: unknown, to: unknown, mode: DecimalPrecisionMode = 'grid'): boolean {
  return !Object.is(normalizeForDiff(field, from, mode), normalizeForDiff(field, to, mode));
}

// Every PER_COLUMN_DECIMAL_PRECISION column is a DECIMAL(12,6) in the DB;
// the UI precision above rounds to fewer digits for display/diff purposes.
// A locked, freshly re-read DB value must be compared at this full stored
// scale so a sub-UI-precision concurrent change is never missed.
export const STORED_DECIMAL_SCALE = 6;

const EXPONENT_PATTERN = /[eE]/;

// Caps the zero-padding expandExponentNotation can ever allocate. DECIMAL(12,6)
// never needs a shift this large; without the cap, an exponent like
// '1e-999999999999999999999999' drives String.repeat to a RangeError or a
// multi-megabyte allocation.
const MAX_EXPONENT_SHIFT = 64;

/**
 * Expands exponent-notation decimal text (e.g. '1.2345665e0') to its exact
 * decimal string via digit manipulation (no float conversion, so precision
 * survives past a double's ~15-17 significant digits). Returns null when the
 * shift exceeds MAX_EXPONENT_SHIFT, instead of expanding.
 */
function expandExponentNotation(text: string): string | null {
  const [mantissa, exponentText] = text.split(/[eE]/);
  const negative = mantissa.startsWith('-');
  const unsignedMantissa = negative || mantissa.startsWith('+') ? mantissa.slice(1) : mantissa;
  const [integerDigits, fractionDigits = ''] = unsignedMantissa.split('.');
  const allDigits = `${integerDigits}${fractionDigits}` || '0';
  const exponent = Number.parseInt(exponentText, 10);
  if (!Number.isFinite(exponent) || Math.abs(exponent) > MAX_EXPONENT_SHIFT) return null;
  const pointIndex = integerDigits.length + exponent;

  let expanded: string;
  if (pointIndex <= 0) {
    expanded = `0.${'0'.repeat(-pointIndex)}${allDigits}`;
  } else if (pointIndex >= allDigits.length) {
    expanded = `${allDigits}${'0'.repeat(pointIndex - allDigits.length)}`;
  } else {
    expanded = `${allDigits.slice(0, pointIndex)}.${allDigits.slice(pointIndex)}`;
  }

  return negative ? `-${expanded}` : expanded;
}

/**
 * Strips leading zeros (e.g. '0003' -> '3') so a zero-padded export
 * ('003.1234561') and its unpadded equivalent ('3.1234564') round to the
 * same text instead of comparing as 'different'.
 */
function normalizeLeadingZeros(digits: string): string {
  const stripped = digits.replace(/^0+(?=\d)/, '');
  return stripped === '' ? '0' : stripped;
}

/**
 * Adds one to a string of decimal digits by carrying right to left, so an
 * arbitrarily long integer part still carries into a new leading digit
 * (e.g. '0999999' -> '1000000', '9999999' -> '10000000'). Digit arithmetic,
 * not a big-integer type: the upload wizard loads this module in the browser,
 * and the oldest browsers Next.js targets have no big-integer type.
 */
function incrementDecimalDigits(digits: string): string {
  let carryPosition = digits.length - 1;
  while (carryPosition >= 0 && digits[carryPosition] === '9') carryPosition--;
  const zeroedTail = '0'.repeat(digits.length - 1 - carryPosition);
  if (carryPosition < 0) return `1${zeroedTail}`;
  return `${digits.slice(0, carryPosition)}${Number(digits[carryPosition]) + 1}${zeroedTail}`;
}

/**
 * Normalizes decimal text to its exact unrounded value (leading/trailing
 * zeros stripped, exponent expanded) for TRUE equality — not equality after
 * double-parse. Two decimal strings differing only past a double's ~15-17
 * significant digits can parse to the same `Number` yet round to different
 * DECIMAL(12,6) values, so float equality alone cannot mean "identical".
 */
export function normalizeExactDecimalText(text: string): string | null {
  const exactText = EXPONENT_PATTERN.test(text) ? expandExponentNotation(text) : text;
  if (exactText === null) return null;

  const negative = exactText.startsWith('-');
  const unsigned = negative || exactText.startsWith('+') ? exactText.slice(1) : exactText;
  const [rawIntegerPart, rawFractionPart] = unsigned.split('.');
  const integerPart = normalizeLeadingZeros(rawIntegerPart || '0');
  const fractionPart = (rawFractionPart ?? '').replace(/0+$/, '');

  const magnitude = fractionPart ? `${integerPart}.${fractionPart}` : integerPart;
  return negative && Number(magnitude) !== 0 ? `-${magnitude}` : magnitude;
}

/**
 * Rounds exact decimal text to STORED_DECIMAL_SCALE digits via text-based
 * round-half-up, matching MySQL's `CAST(... AS DECIMAL(12,6))` exactly.
 * `toFixed` cannot substitute: a double has already lost precision beyond
 * ~15-17 significant digits, so e.g. '1.2345665' and '1.2345664' both round
 * through `toFixed(6)` to '1.234566' where MySQL gives '1.234567' for the
 * first. Returns null when expandExponentNotation can't safely expand.
 */
export function roundDecimalTextToStoredScale(text: string): string | null {
  const exactText = EXPONENT_PATTERN.test(text) ? expandExponentNotation(text) : text;
  if (exactText === null) return null;

  const negative = exactText.startsWith('-');
  const unsigned = negative || exactText.startsWith('+') ? exactText.slice(1) : exactText;
  const [rawIntegerPart, rawFractionPart] = unsigned.split('.');
  const integerPart = normalizeLeadingZeros(rawIntegerPart || '0');
  const fractionPart = rawFractionPart ?? '';

  const roundUp = fractionPart.length > STORED_DECIMAL_SCALE && fractionPart.charCodeAt(STORED_DECIMAL_SCALE) >= '5'.charCodeAt(0);
  const keptFraction = fractionPart.slice(0, STORED_DECIMAL_SCALE).padEnd(STORED_DECIMAL_SCALE, '0');

  let integerResult = integerPart;
  let fractionResult = keptFraction;
  if (roundUp) {
    const combinedDigits = `${integerPart}${keptFraction}`;
    const incrementedDigits = incrementDecimalDigits(combinedDigits);
    const newIntegerLength = incrementedDigits.length - keptFraction.length;
    integerResult = incrementedDigits.slice(0, newIntegerLength) || '0';
    fractionResult = incrementedDigits.slice(newIntegerLength);
  }

  const magnitude = `${integerResult}.${fractionResult}`;
  return negative && Number(magnitude) !== 0 ? `-${magnitude}` : magnitude;
}

/**
 * Like `fieldChanged`, but numeric fields are compared at the full stored
 * DECIMAL(12,6) scale (`STORED_DECIMAL_SCALE`) instead of each column's UI
 * rounding precision. For use ONLY when `to`/`from` represents a genuinely
 * current, locked DB read (never a UI-rounded preview value on both sides) —
 * e.g. a stale-preview drift guard. Date and non-numeric field handling is
 * identical to `fieldChanged`.
 */
export function fieldChangedAtStoredPrecision(field: string, from: unknown, to: unknown): boolean {
  return fieldChanged(field, from, to, 'stored');
}
