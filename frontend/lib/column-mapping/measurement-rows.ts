import moment from 'moment';
import { BASE_10_NUMBER_PATTERN, parseFiniteBase10Number } from '@/config/editplan/fieldpolicy';
import { roundDecimalTextToStoredScale, STORED_DECIMAL_SCALE } from '@/config/editplan/storedfieldcomparison';
import { FileRow, FormType, SourceFormat } from '@/config/macros/formdetails';
import { aliasesFor } from './fields';
import { ColumnMapping } from './types';
import { chooseEffectiveCsvMapping } from './mapping';
import { CSV_RESOLVE_OPTIONS, collapseRowWithPlan, HeaderResolutionPlan, planColumnCountMatches, resolveHeaders, transformHeaderFromPlan } from './resolution';

/**
 * The exact date-format list the client's inline `transform` uses, in priority order.
 * Ported verbatim from components/uploadsystem/segments/uploadfiresql.tsx.
 */
const DATE_FORMATS = [
  'YYYY-MM-DD',
  'MM/DD/YYYY',
  'DD/MM/YYYY',
  'YYYY/MM/DD',
  'MM-DD-YYYY',
  'DD-MM-YYYY',
  'YYYY.MM.DD',
  'MM.DD.YYYY',
  'DD.MM.YYYY',
  'MMMM DD, YYYY',
  'MMM DD, YYYY',
  'DD MMM YYYY',
  'DD MMMM YYYY',
  'YYYY-MM-DD HH:mm:ss',
  'MM/DD/YYYY HH:mm:ss',
  'DD/MM/YYYY HH:mm:ss',
  'YYYY-MM-DDTHH:mm:ss',
  'YYYY-MM-DDTHH:mm:ss.SSS',
  'YYYY-MM-DDTHH:mm:ss.SSSZ'
] as const;

const COMPACT_DATE_FORMAT = 'YYYYMMDD';
const CALENDAR_DATE_FORMAT = 'YYYY-MM-DD';
// The flexible parser moves a year such as 0001 into this century.
const YEAR_WITH_LEADING_ZERO = /(^|[^\dT])0\d{3}(\D|$)/;
const TIME_WITH_UTC_OFFSET = /([T ]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?) ?(?:Z|[+-]\d{2}:?\d{2})$/i;
const MYSQL_DATE_FIRST_YEAR = 1000;
const MYSQL_DATE_LAST_YEAR = 9999;

export const TREE_TAG_MAX_LENGTH = 20;
export const STEM_TAG_MAX_LENGTH = 10;
const LONGEST_PLAUSIBLE_TAG_LENGTH = 50;
const TRAILING_SPACES = / +$/;

const NULLISH = new Set(['NA', 'NULL', '']);
const MAX_DECIMAL = 999999.999999;
// papaparse parks the leftover cells of an over-wide row under this synthetic key (an array value).
const PARSED_EXTRA_KEY = '__parsed_extra';
// Measurement fields that must hold a number; a non-numeric value here rejects the row rather than
// being coerced (transform) or nulled — dbh/hom are optional, so nulling would silently accept bad input.
const NUMERIC_MEASUREMENT_FIELDS = ['dbh', 'hom', 'lx', 'ly', 'px', 'py'] as const;
// Sign is a storage-safety question only for magnitudes. Coordinates are legitimately signed:
// a stem mapped just outside its quadrat, or west of the plot origin, has a negative offset.
// Coordinate sign is a data-quality question, handled post-ingest by validation 8.
const NON_NEGATIVE_MEASUREMENT_FIELDS = new Set<string>(['dbh', 'hom']);
// All six are DECIMAL(12,6) columns in temporarymeasurements and coremeasurements.
const STORED_DECIMAL_MEASUREMENT_FIELDS: ReadonlySet<string> = new Set(NUMERIC_MEASUREMENT_FIELDS);
const STORED_DECIMAL_ROUNDING_FACTOR = 10 ** STORED_DECIMAL_SCALE;

// Stored identifiers are compared with spaces counted, so a stray one would make a known species, quadrat or tree look new.
const TRIMMED_MEASUREMENT_FIELDS: ReadonlySet<string> = new Set(['tag', 'stemtag', 'spcode', 'quadrat']);

/** Whether MySQL would have to cut `text` to fit a varchar(maxLength): it counts code points and drops excess trailing spaces without loss. */
export function exceedsColumnLength(text: string, maxLength: number): boolean {
  return Array.from(text.replace(TRAILING_SPACES, '')).length > maxLength;
}

function isStorableDate(date: moment.Moment): boolean {
  return date.isValid() && date.year() >= MYSQL_DATE_FIRST_YEAR && date.year() <= MYSQL_DATE_LAST_YEAR;
}

/**
 * The date of a rejected row as the YYYY-MM-DD text its column stores, or null when the value is not a
 * storable calendar date: a Date keeps the day it shows in its own zone, text must already be YYYY-MM-DD.
 */
export function toRejectedRowDate(value: unknown): string | null {
  const date = value instanceof Date ? moment(value) : typeof value === 'string' ? moment(value.trim(), CALENDAR_DATE_FORMAT, true) : null;
  return date && isStorableDate(date) ? date.format(CALENDAR_DATE_FORMAT) : null;
}

/**
 * Rejected rows leave the server as JSON, which would turn a Date into a UTC timestamp that a browser west
 * or east of UTC reads as another day. The day the server parsed is sent as plain YYYY-MM-DD instead.
 */
export function withPlainRejectedRowDates(rejectedRows: FileRow[]): FileRow[] {
  return rejectedRows.map(row => {
    const date: unknown = row.date;
    return date instanceof Date ? { ...row, date: toRejectedRowDate(date) } : row;
  });
}

/**
 * Parses an uploaded date through the format list, then flexibly. A bare number (an Excel serial, a year)
 * is not a date to the flexible parser, only compact YYYYMMDD is. A date MySQL DATE cannot hold is refused.
 * The field day is the day as written, so a UTC offset is dropped rather than converted to the server's zone.
 */
function parseMeasurementDate(uploadedText: string): Date | null {
  const text = uploadedText.replace(TIME_WITH_UTC_OFFSET, '$1');
  for (const fmt of DATE_FORMATS) {
    const parsed = moment(text, fmt, true);
    if (parsed.isValid()) return isStorableDate(parsed) ? parsed.toDate() : null;
  }
  const [textBeforeTime] = text.split(':');
  if (YEAR_WITH_LEADING_ZERO.test(textBeforeTime)) return null;
  const flexible = BASE_10_NUMBER_PATTERN.test(text) ? moment(text, COMPACT_DATE_FORMAT, true) : moment(text);
  return isStorableDate(flexible) ? flexible.toDate() : null;
}

/** A value that is present (non-nullish) but does not strictly parse as a finite number. */
function isPresentNonNumeric(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  const text = String(value).trim();
  if (text === '' || NULLISH.has(text)) return false;
  return parseFiniteBase10Number(text) === null;
}

/**
 * Rounds a numeric cell to the stored DECIMAL(12,6) scale the way the column itself would: from the
 * decimal text, half away from zero. Arithmetic on the parsed double cannot do this (1.0000025 * 1e6
 * is 1000002.4999999999, and Math.round takes a negative half toward zero). A non-finite parse is
 * returned as it is for validateMeasurementRow to reject; text the helper does not round (an exponent
 * beyond its shift cap) keeps arithmetic rounding at the same scale.
 */
function roundToStoredScale(decimalText: string, parsed: number): number {
  if (!Number.isFinite(parsed)) return parsed;
  const roundedText = roundDecimalTextToStoredScale(decimalText);
  return roundedText === null ? Math.round(parsed * STORED_DECIMAL_ROUNDING_FACTOR) / STORED_DECIMAL_ROUNDING_FACTOR : Number(roundedText);
}

/**
 * Per-cell transform for a measurement upload: NA/NULL/'' collapse to null; measurement dates parse
 * through the format list then fall back to flexible parsing (returning the original string when
 * nothing parses); dbh, hom, lx, ly, px and py round to the six decimals their columns store;
 * tag, stemtag, spcode and quadrat lose the spaces around them;
 * everything else passes through unchanged.
 */
export function transformMeasurementValue(value: string, field: string, formType: FormType): unknown {
  const trimmed = value.trim();
  if (NULLISH.has(trimmed)) return null;

  if (formType === FormType.measurements && field === 'date') {
    return parseMeasurementDate(trimmed) ?? value;
  }

  // Only base-10 decimal text is a number: Number() would also read '0x1A' as 26 and '12.5abc' is not
  // one. Anything else is returned unchanged (as a string) so validateMeasurementRow can reject the row
  // instead of ingesting a coerced value.
  if (formType === FormType.measurements && STORED_DECIMAL_MEASUREMENT_FIELDS.has(field) && BASE_10_NUMBER_PATTERN.test(trimmed)) {
    return roundToStoredScale(trimmed, Number(trimmed));
  }

  if (formType === FormType.measurements && TRIMMED_MEASUREMENT_FIELDS.has(field)) return trimmed;

  return value;
}

export interface RowValidation {
  valid: boolean;
  failureReason?: string;
  hasExtraColumns: boolean;
}

/**
 * Row-level validation, ported from the client's inline `validateRow`. The row MUST already be
 * plan-collapsed (no `__ignored` keys) before this is called, so out-of-range values diverted to
 * ignored columns never reach the decimal-range check.
 */
export function validateMeasurementRow(row: FileRow, requiredHeaders: { label: string }[], delimiter: string, formType: FormType): RowValidation {
  const errors: string[] = [];

  const missing = requiredHeaders.filter(h => {
    const v = row[h.label];
    return v === null || v === '' || v === 'NA' || v === 'NULL' || v === undefined;
  });
  if (missing.length > 0) {
    errors.push(`Missing required fields: ${missing.map(f => f.label).join(', ')}`);
  }

  const hasExtraColumns = row['__parsed_extra'] !== undefined;

  if (formType === FormType.measurements) {
    const tagText = row.tag ? String(row.tag) : '';
    const stemTagText = row.stemtag ? String(row.stemtag) : '';
    let tagsLookConcatenated = false;
    if (tagText && stemTagText) {
      if (tagText.includes(delimiter) || stemTagText.includes(delimiter)) {
        errors.push(`Tag values contain delimiter character "${delimiter}": tag="${tagText}", stemtag="${stemTagText}". This suggests parsing error.`);
      }
      tagsLookConcatenated = tagText.length > LONGEST_PLAUSIBLE_TAG_LENGTH || stemTagText.length > LONGEST_PLAUSIBLE_TAG_LENGTH;
      if (tagsLookConcatenated) {
        errors.push(
          `Unusually long tag values detected: tag="${tagText.slice(0, 30)}...", stemtag="${stemTagText.slice(0, 30)}...". This may indicate concatenated fields due to parsing error.`
        );
      }
    }
    if (!tagsLookConcatenated && exceedsColumnLength(tagText, TREE_TAG_MAX_LENGTH)) {
      errors.push(`TreeTag exceeds maximum length of ${TREE_TAG_MAX_LENGTH} characters: "${tagText}"`);
    }
    if (!tagsLookConcatenated && exceedsColumnLength(stemTagText, STEM_TAG_MAX_LENGTH)) {
      errors.push(`StemTag exceeds maximum length of ${STEM_TAG_MAX_LENGTH} characters: "${stemTagText}"`);
    }

    // A numeric measurement field that is present but not strictly numeric must reject the row.
    for (const field of NUMERIC_MEASUREMENT_FIELDS) {
      if (isPresentNonNumeric(row[field])) {
        errors.push(`Non-numeric value for ${field}: ${String(row[field])}`);
      }
    }

    // After transform a valid date is a Date; an unparseable one survives as a non-empty string.
    // FileRow types values as string|null, but transformMeasurementValue stores a real Date here.
    const dateValue: unknown = row.date;
    if (dateValue !== null && dateValue !== undefined && !(dateValue instanceof Date)) {
      const dateText = String(dateValue).trim();
      if (dateText !== '' && !NULLISH.has(dateText)) {
        errors.push(`Unparseable date value: ${dateText}`);
      }
    }
  }

  // Range and sign checks apply ONLY to ingested numeric fields. The previous implementation
  // looped every key in the row, so a passthrough column the app never stores (a plot coordinate,
  // an elevation, a note with a leading minus) could reject an otherwise-valid measurement.
  for (const field of NUMERIC_MEASUREMENT_FIELDS) {
    const raw = row[field];
    if (raw === null || raw === undefined) continue;
    const text = String(raw).trim();
    if (text === '' || NULLISH.has(text)) continue;
    const num = parseFiniteBase10Number(text);
    if (num === null) continue; // already reported by the non-numeric check above
    // Coordinates are signed, but decimal(12,6) has symmetric storage bounds.
    // Reject both sides here rather than relying on INSERT IGNORE or MySQL coercion.
    if (Math.abs(num) > MAX_DECIMAL) {
      errors.push(`Decimal value for ${field} is out of range: ${text}`);
    }
    if (num < 0 && NON_NEGATIVE_MEASUREMENT_FIELDS.has(field)) {
      errors.push(`Decimal value for ${field} is out of range: ${text}`);
    }
  }

  return { valid: errors.length === 0, failureReason: errors.length ? errors.join('|') : undefined, hasExtraColumns };
}

export interface MeasurementChunkResult {
  validRows: FileRow[];
  /** Chunk-relative index in `rawRows` of each entry of `validRows`, in the same order. */
  validRowSourceIndexes: number[];
  invalidRows: FileRow[];
  plan: HeaderResolutionPlan | null;
  columnCountMismatch: boolean;
  diagnostics: { invalidDateValues: string[]; extraColumnRows: number; ignoredColumnCount: number };
}

export interface ResolveChunkOptions {
  formType: FormType;
  uploadMode: 'revisions' | 'other';
  delimiter: string;
  requiredHeaders: { label: string }[];
  csvHeaders: string[];
  storedMapping?: ColumnMapping;
}

/**
 * Resolve one chunk of raw parsed CSV rows into validated measurement rows. Owns the chunk-level
 * header resolution: it builds a single resolution plan, rejects the whole chunk on a column-count
 * mismatch, then per-row keys, transforms, collapses, and validates. Collapsing happens BEFORE
 * validation so ignored source columns never reach the range check.
 */
export function resolveMeasurementChunk(rawRows: Record<string, string>[], parsedFieldCount: number, options: ResolveChunkOptions): MeasurementChunkResult {
  const { formType, uploadMode, delimiter, requiredHeaders, csvHeaders, storedMapping } = options;

  const mappingFlow = formType === FormType.measurements && uploadMode !== 'revisions' && csvHeaders.length > 0;
  const plan = mappingFlow
    ? resolveHeaders(csvHeaders, chooseEffectiveCsvMapping(storedMapping, csvHeaders).mapping, aliasesFor(SourceFormat.csv), CSV_RESOLVE_OPTIONS)
    : null;

  const ignoredColumnCount = plan ? plan.ignoredKeys.size : 0;

  if (plan && !planColumnCountMatches(plan, parsedFieldCount)) {
    return {
      validRows: [],
      validRowSourceIndexes: [],
      invalidRows: [],
      plan,
      columnCountMismatch: true,
      diagnostics: { invalidDateValues: [], extraColumnRows: 0, ignoredColumnCount }
    };
  }

  const keyOf = plan ? transformHeaderFromPlan(plan) : (h: string) => h;
  const validRows: FileRow[] = [];
  const validRowSourceIndexes: number[] = [];
  const invalidRows: FileRow[] = [];
  const invalidDateValues: string[] = [];
  let extraColumnRows = 0;

  // Key one parsed row's entries positionally through the active plan (or identity when plan-less),
  // applying the per-cell measurement transform and recording unparseable dates as we go.
  const keyEntries = (entries: [string, string][]): FileRow => {
    const keyed: FileRow = {};
    entries.forEach(([rawKey, rawVal], index) => {
      const key = keyOf(rawKey, index);
      const transformed = transformMeasurementValue((rawVal ?? '').toString(), key, formType);
      if (formType === FormType.measurements && key === 'date' && typeof transformed === 'string' && (rawVal ?? '') !== '') {
        invalidDateValues.push(String(rawVal));
      }
      keyed[key] = transformed as string | null;
    });
    return keyed;
  };

  for (const [sourceIndex, rawRow] of rawRows.entries()) {
    const allEntries = Object.entries(rawRow) as [string, string][];

    if (plan) {
      // Server-authoritative mapping path: the plan keys parsed rows BY POSITION, so it is only valid
      // when the parsed row width matches the plan. papaparse signals an over-wide line with a trailing
      // `__parsed_extra` array and an under-wide line by omitting trailing header keys. Both are
      // malformed lines: reject them here rather than mis-key (which previously injected a normalized
      // `__parsed_extra` column straight into the upload).
      const hasExtraCells = Object.prototype.hasOwnProperty.call(rawRow, PARSED_EXTRA_KEY);
      const entries = allEntries.filter(([rawKey]) => rawKey !== PARSED_EXTRA_KEY);
      const collapsed = collapseRowWithPlan(keyEntries(entries), plan);

      if (hasExtraCells || entries.length < plan.outputKeys.length) {
        if (hasExtraCells) extraColumnRows += 1;
        const failureReason = hasExtraCells
          ? `Row has too many columns: expected ${plan.outputKeys.length} but the parsed line carried extra delimited values`
          : `Row has too few columns: expected ${plan.outputKeys.length}, found ${entries.length}`;
        invalidRows.push({ ...collapsed, failureReason });
        continue;
      }

      const result = validateMeasurementRow(collapsed, requiredHeaders, delimiter, formType);
      if (result.valid) {
        validRows.push(collapsed);
        validRowSourceIndexes.push(sourceIndex);
      } else invalidRows.push({ ...collapsed, failureReason: result.failureReason ?? 'Unknown error' });
      continue;
    }

    // Plan-less (revisions) path: unchanged — raw keys survive and __parsed_extra is counted, not rejected.
    const keyed = keyEntries(allEntries);
    const result = validateMeasurementRow(keyed, requiredHeaders, delimiter, formType);
    if (result.hasExtraColumns) extraColumnRows += 1;
    if (result.valid) {
      validRows.push(keyed);
      validRowSourceIndexes.push(sourceIndex);
    } else invalidRows.push({ ...keyed, failureReason: result.failureReason ?? 'Unknown error' });
  }

  return {
    validRows,
    validRowSourceIndexes,
    invalidRows,
    plan,
    columnCountMismatch: false,
    diagnostics: { invalidDateValues, extraColumnRows, ignoredColumnCount }
  };
}
