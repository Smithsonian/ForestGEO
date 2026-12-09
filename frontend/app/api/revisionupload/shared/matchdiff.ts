import type ConnectionManager from '@/lib/db/connectionmanager';
import { safeFormatQuery } from '@/lib/db/sqlsecurity';
import { FileRow } from '@/config/macros/formdetails';
import { canonicalizeRowForHash, RowMode } from '@/config/editplan/canonicalrow';
import { parseFiniteBase10Number } from '@/config/editplan/fieldpolicy';
import { normalizeExactDecimalText, roundDecimalTextToStoredScale } from '@/config/editplan/storedfieldcomparison';
import { toCalendarDayString } from '@/config/dateformats';

export const UPDATABLE_FIELDS = ['dbh', 'hom', 'date', 'codes', 'comments', 'spcode', 'quadrat', 'lx', 'ly', 'px', 'py', 'tag', 'stemtag'] as const;

export type UpdatableField = (typeof UPDATABLE_FIELDS)[number];
export type MatchStrategy = 'stemid' | 'tag_stemtag';

/**
 * Kind of DB value we're comparing against — controls how we normalize both
 * sides before the equality check.
 *
 * `numeric` parses both sides as floats and compares numerically (used for
 * `dbh`, `hom`, `lx`, `ly`).
 *
 * `numeric-or-string-ci` normalizes purely digit strings by stripping leading
 * zeros before comparing them; otherwise falls back to case-insensitive string
 * equality. Tolerates leading-zero stripping when a researcher opens the CSV
 * in Numbers or Excel — those apps coerce `'0101'` to `'101'` on save,
 * producing fake change warnings on otherwise unchanged rows without risking
 * numeric precision loss on long identifiers (used for `tag`, `stemtag`,
 * `quadrat`).
 *
 * `string-ci` is case-insensitive string equality (used for `spcode`).
 *
 * `string-exact` is exact string equality after trimming (used for `codes`
 * and `comments`).
 *
 * `date` normalizes the DB value to a YYYY-MM-DD string before comparing
 * (used for `date`).
 */
export type FieldCompareKind = 'numeric' | 'string-ci' | 'numeric-or-string-ci' | 'string-exact' | 'date';

export interface FieldDescriptor {
  dbProperty: keyof ExistingMeasurementRow;
  compareKind: FieldCompareKind;
  canonicalProperty?: string;
}

export const FIELD_DESCRIPTORS: Record<UpdatableField, FieldDescriptor> = {
  dbh: { dbProperty: 'MeasuredDBH', compareKind: 'numeric', canonicalProperty: 'MeasuredDBH' },
  hom: { dbProperty: 'MeasuredHOM', compareKind: 'numeric', canonicalProperty: 'MeasuredHOM' },
  date: { dbProperty: 'MeasurementDate', compareKind: 'date' },
  codes: { dbProperty: 'RawCodes', compareKind: 'string-exact' },
  comments: { dbProperty: 'Description', compareKind: 'string-exact' },
  spcode: { dbProperty: 'SpeciesCode', compareKind: 'string-ci' },
  quadrat: { dbProperty: 'QuadratName', compareKind: 'numeric-or-string-ci' },
  lx: { dbProperty: 'LocalX', compareKind: 'numeric', canonicalProperty: 'StemLocalX' },
  ly: { dbProperty: 'LocalY', compareKind: 'numeric', canonicalProperty: 'StemLocalY' },
  px: { dbProperty: 'StemPlotX', compareKind: 'numeric', canonicalProperty: 'StemPlotX' },
  py: { dbProperty: 'StemPlotY', compareKind: 'numeric', canonicalProperty: 'StemPlotY' },
  tag: { dbProperty: 'TreeTag', compareKind: 'numeric-or-string-ci' },
  stemtag: { dbProperty: 'StemTag', compareKind: 'numeric-or-string-ci' }
};

export interface ExistingMeasurementRow {
  CoreMeasurementID: number;
  StemGUID: number | null;
  IsActive: number;
  MeasuredDBH: number | null;
  MeasuredHOM: number | null;
  MeasurementDate: Date | string | null;
  RawCodes: string | null;
  Description: string | null;
  RawTreeTag: string | null;
  RawStemTag: string | null;
  StemIsActive: number | null;
  TreeIsActive: number | null;
  QuadratIsActive: number | null;
  PlotID: number | null;
  TreeTag: string | null;
  StemTag: string | null;
  SpeciesCode: string | null;
  QuadratName: string | null;
  LocalX: number | string | null;
  LocalY: number | string | null;
  StemPlotX: number | string | null;
  StemPlotY: number | string | null;
}

export interface ExistingFailedMeasurementRow {
  CoreMeasurementID: number;
  MeasuredDBH: number | string | null;
  MeasuredHOM: number | string | null;
  MeasurementDate: Date | string | null;
  Description: string | null;
  RawTreeTag: string | null;
  RawStemTag: string | null;
  RawSpCode: string | null;
  RawQuadrat: string | null;
  RawX: number | string | null;
  RawY: number | string | null;
  RawPlotX: number | string | null;
  RawPlotY: number | string | null;
  RawCodes: string | null;
}

export const LOOKUP_CHUNK_SIZE = 1000;
export const TAG_STEMTAG_LOOKUP_CHUNK_SIZE = 250;

export type SourceRowComparison = 'identical' | 'precision-equivalent' | 'different';

const MEASUREMENT_SELECT = `cm.CoreMeasurementID, cm.StemGUID, cm.IsActive, cm.MeasuredDBH, cm.MeasuredHOM,
              cm.MeasurementDate, cm.RawCodes, cm.Description, cm.RawTreeTag, cm.RawStemTag,
              st.IsActive AS StemIsActive, t.IsActive AS TreeIsActive, q.IsActive AS QuadratIsActive,
              q.PlotID, t.TreeTag, st.StemTag,
              sp.SpeciesCode, q.QuadratName, st.LocalX, st.LocalY,
              COALESCE(cm.RawPlotX, st.PlotX) AS StemPlotX, COALESCE(cm.RawPlotY, st.PlotY) AS StemPlotY`;

const MEASUREMENT_JOINS = `??.coremeasurements cm
       LEFT JOIN ??.stems st ON st.StemGUID = cm.StemGUID
       LEFT JOIN ??.trees t ON t.TreeID = st.TreeID
       LEFT JOIN ??.quadrats q ON q.QuadratID = st.QuadratID
       LEFT JOIN ??.species sp ON sp.SpeciesID = t.SpeciesID`;

export function isBlankOrNullPlaceholder(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  const trimmed = String(value).trim();
  return trimmed === '' || trimmed.toUpperCase() === 'NULL';
}

function areEquivalentNumericValues(csvValue: unknown, dbValue: unknown): boolean {
  const parsedCsvValue = parseFiniteBase10Number(csvValue);
  const parsedDbValue = parseFiniteBase10Number(dbValue);
  return parsedCsvValue !== null && parsedDbValue !== null && parsedCsvValue === parsedDbValue;
}

/**
 * Tag/stemtag/quadrat values are tolerant of leading-zero stripping (Excel
 * coerces `'0101'` to `'101'` on round-trip). When both sides are pure digits,
 * we compare them after stripping leading zeros so spreadsheet round-trips
 * don't surface phantom changes. Returns null when either side isn't a pure
 * digit string, signaling the caller to fall back to case-insensitive string
 * equality.
 */
function normalizeDigitString(value: string): string | null {
  if (!/^\d+$/.test(value)) return null;
  const normalized = value.replace(/^0+/, '');
  return normalized === '' ? '0' : normalized;
}

function areEquivalentAsDigitStrings(csvNormalized: string, dbNormalized: string): boolean {
  const normalizedCsv = normalizeDigitString(csvNormalized);
  const normalizedDb = normalizeDigitString(dbNormalized);
  return normalizedCsv !== null && normalizedDb !== null && normalizedCsv === normalizedDb;
}

export function fieldValuesAreEquivalent(compareKind: FieldCompareKind, csvValue: unknown, dbValue: unknown): boolean {
  const csvNormalized = String(csvValue).trim();
  const dbNormalized = String(dbValue ?? '').trim();

  switch (compareKind) {
    case 'numeric':
      return areEquivalentNumericValues(csvValue, dbValue);
    case 'date':
      return csvNormalized === dbNormalized;
    case 'string-exact':
      return csvNormalized === dbNormalized;
    case 'string-ci':
      return csvNormalized.toLowerCase() === dbNormalized.toLowerCase();
    case 'numeric-or-string-ci':
      return areEquivalentAsDigitStrings(csvNormalized, dbNormalized) || csvNormalized.toLowerCase() === dbNormalized.toLowerCase();
  }
}

/**
 * Compares two CSV source rows (not a CSV row against the DB) field-by-field
 * using the same tolerances as `fieldValuesAreEquivalent`, plus a numeric
 * precision tolerance matched to coremeasurements' DECIMAL(12,6) storage.
 *
 * Used by revision-upload classification to decide what a same-match-key
 * duplicate row actually is:
 *  - `'identical'` / `'different'` rows are genuine duplicates — the later
 *    row is rejected as invalid (and, at apply time, parked as a failed
 *    measurement) while the first occurrence proceeds to matching.
 *    `'identical'` covers an exact copy and rows that differ only in a
 *    tolerated way (letter case, a tag's leading zeros).
 *  - `'precision-equivalent'` rows hold the same stored values: every
 *    numeric field is either the same number written differently
 *    (`11.50` and `11.5`) or differs only beyond the 6th decimal, and no other
 *    field differs. The later row collapses into the first occurrence
 *    instead of being treated as either a duplicate or a change. An exact
 *    text copy never collapses, so a pair needs at least one numeric field
 *    whose text differs.
 */
export function compareSourceRows(a: FileRow, b: FileRow): SourceRowComparison {
  let sawCollapsibleNumericDifference = false;

  for (const field of UPDATABLE_FIELDS) {
    const rawA = a[field];
    const rawB = b[field];
    const blankA = isBlankOrNullPlaceholder(rawA);
    const blankB = isBlankOrNullPlaceholder(rawB);

    if (blankA && blankB) continue;
    if (blankA !== blankB) return 'different';

    const trimmedA = String(rawA).trim();
    const trimmedB = String(rawB).trim();
    if (trimmedA === trimmedB) continue;

    const descriptor = FIELD_DESCRIPTORS[field];

    if (descriptor.compareKind === 'numeric') {
      const parsedA = parseFiniteBase10Number(rawA);
      const parsedB = parseFiniteBase10Number(rawB);
      if (parsedA === null || parsedB === null) return 'different';

      // Exact-text equality (not double-parse equality: two decimal texts
      // differing only past a double's precision can parse equal yet round
      // to DIFFERENT stored values — see normalizeExactDecimalText) means
      // the same number written two ways ('11.50' and '11.5').
      const exactA = normalizeExactDecimalText(trimmedA);
      const exactB = normalizeExactDecimalText(trimmedB);
      if (exactA !== null && exactB !== null && exactA === exactB) {
        sawCollapsibleNumericDifference = true;
        continue;
      }

      const roundedA = roundDecimalTextToStoredScale(trimmedA);
      const roundedB = roundDecimalTextToStoredScale(trimmedB);
      if (roundedA !== null && roundedB !== null && roundedA === roundedB) {
        sawCollapsibleNumericDifference = true;
        continue;
      }
      return 'different';
    }

    if (!fieldValuesAreEquivalent(descriptor.compareKind, trimmedA, trimmedB)) {
      return 'different';
    }
  }

  return sawCollapsibleNumericDifference ? 'precision-equivalent' : 'identical';
}

export function readDbValueForDisplay(field: UpdatableField, dbRow: ExistingMeasurementRow): unknown {
  const descriptor = FIELD_DESCRIPTORS[field];
  if (descriptor.compareKind === 'date') {
    return toCalendarDayString(dbRow.MeasurementDate);
  }
  const raw = dbRow[descriptor.dbProperty];
  // Stringify numeric DB values for the `from` slot so consumers (UI,
  // BulkEditPlan effects) see a stable shape across row-local and identity
  // edits. The actual equality check still happens via fieldValuesAreEquivalent.
  if (typeof raw === 'number') return String(raw);
  return raw;
}

/**
 * Per-field diff of CSV vs current DB values, applying the revision-upload
 * tolerances: NULL/blank cells count as "no change", spcode is case-insensitive,
 * and tag/stemtag/quadrat tolerate leading-zero stripping. Output keys are the
 * lowercase aliases used in `UPDATABLE_FIELDS` so the analyzer/apply path can
 * feed them back through `canonicalizeRowForHash` for canonical-name mapping.
 */
export function computeDiff(csvRow: FileRow, dbRow: ExistingMeasurementRow): Record<string, { from: unknown; to: unknown }> {
  const changes: Record<string, { from: unknown; to: unknown }> = {};

  for (const field of UPDATABLE_FIELDS) {
    const csvValue = csvRow[field];
    if (isBlankOrNullPlaceholder(csvValue)) continue;

    const descriptor = FIELD_DESCRIPTORS[field];
    const dbValue = readDbValueForDisplay(field, dbRow);
    // Canonicalize BOTH sides at the stored DECIMAL(12,6) scale. Rounding only
    // the CSV value and comparing it against the raw DECIMAL(12,6) column made
    // a stored 12.345 differ from a CSV 12.345, surfacing a change whose `from`
    // and `to` render identically and whose apply silently truncated the row.
    // Comparing canonical-to-canonical asks the question that actually matters:
    // would applying this cell change what we store?
    const canonicalize = (value: unknown) => canonicalizeRowForHash({ [field]: value }, 'revision-update')[descriptor.canonicalProperty as string];
    const isCanonicalNumeric = descriptor.compareKind === 'numeric' && descriptor.canonicalProperty !== undefined;
    const comparisonCsvValue = isCanonicalNumeric ? canonicalize(csvValue) : csvValue;
    const comparisonDbValue = isCanonicalNumeric ? canonicalize(dbValue) : dbValue;

    if (fieldValuesAreEquivalent(descriptor.compareKind, comparisonCsvValue, comparisonDbValue)) continue;

    changes[field] = { from: dbValue, to: csvValue };
  }

  return changes;
}

/**
 * `computeDiff` drops a `spcode` cell whenever it is blank/NULL or equal
 * (case-insensitively) to the stored species code — the cell carries "no
 * change", so it never reaches `buildAnalyzerRowFromChanges`'s `newRow`. That
 * makes an explicit-but-unchanged species request on one batch row invisible
 * to anything comparing it against a sibling row's tree-wide species
 * correction (#427 batch grouping). This reads the CSV cell directly,
 * bypassing the diff, so that comparison has something to look at. The
 * returned spelling is NOT canonicalized (not upper/lowercased): the caller
 * compares case-insensitively, and the original spelling is what the user
 * typed.
 */
export function readExplicitSpeciesCode(csvRow: FileRow): string | null {
  const requested = csvRow.spcode;
  if (isBlankOrNullPlaceholder(requested)) return null;
  return String(requested).trim();
}

/**
 * Builds an analyzer-side `newRow` from the diff output rather than the raw
 * CSV row. This keeps revision-upload semantics single-sourced: the analyzer
 * and apply paths only see fields that `computeDiff` flagged as genuine
 * changes — NULL placeholders, leading-zero round-trips, and case-insensitive
 * spcode no-ops are filtered out before they reach `canonicalizeEditPayload`,
 * which would otherwise reject them as `invalid clear` (identity fields) or
 * surface them as fake bulk-plan changes.
 */
export function buildAnalyzerRowFromChanges(
  changes: Record<string, { from: unknown; to: unknown }>,
  mode: RowMode = 'revision-update'
): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [field, change] of Object.entries(changes)) {
    row[field] = change.to;
  }
  return canonicalizeRowForHash(row, mode);
}

/**
 * A measurement row is "resolvable" when the coremeasurement, its stem, its
 * tree, its quadrat are all active and the quadrat lives in the supplied
 * plot. Both the classify-time match filter and the apply-time TOCTOU check
 * use the same predicate so divergence between the two paths is impossible.
 */
export function isResolvableMeasurement(row: ExistingMeasurementRow, plotID: number): boolean {
  return row.IsActive === 1 && row.StemGUID !== null && row.StemIsActive === 1 && row.TreeIsActive === 1 && row.QuadratIsActive === 1 && row.PlotID === plotID;
}

export function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function groupRowsByStemID(rows: ExistingMeasurementRow[]): Map<string, ExistingMeasurementRow[]> {
  const grouped = new Map<string, ExistingMeasurementRow[]>();
  for (const row of rows) {
    if (row.StemGUID === null) continue;
    const key = String(row.StemGUID);
    const existing = grouped.get(key) ?? [];
    existing.push(row);
    grouped.set(key, existing);
  }
  return grouped;
}

function buildTagStemKeyForDbRow(row: ExistingMeasurementRow): string | null {
  const tag = row.TreeTag ?? row.RawTreeTag;
  const stemTag = row.StemTag ?? row.RawStemTag;
  if (tag === null || tag === undefined || stemTag === null || stemTag === undefined) return null;
  const tagPart = String(tag).trim().toLowerCase();
  const stemPart = String(stemTag).trim().toLowerCase();
  if (!tagPart || !stemPart) return null;
  return `${tagPart}::${stemPart}`;
}

function groupRowsByTagStemKey(rows: ExistingMeasurementRow[]): Map<string, ExistingMeasurementRow[]> {
  const grouped = new Map<string, ExistingMeasurementRow[]>();
  for (const row of rows) {
    const key = buildTagStemKeyForDbRow(row);
    if (!key) continue;
    const existing = grouped.get(key) ?? [];
    existing.push(row);
    grouped.set(key, existing);
  }
  return grouped;
}

export async function loadMeasurementsByStemID(
  connectionManager: ConnectionManager,
  schema: string,
  censusID: number,
  stemIDs: number[],
  transactionID?: string
): Promise<Map<string, ExistingMeasurementRow[]>> {
  const grouped = new Map<string, ExistingMeasurementRow[]>();

  for (const chunk of chunkArray(stemIDs, LOOKUP_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const query = safeFormatQuery(
      schema,
      `SELECT ${MEASUREMENT_SELECT}
       FROM ${MEASUREMENT_JOINS}
       WHERE cm.CensusID = ?
         AND cm.StemGUID IN (${placeholders})`
    );

    const rows = (await connectionManager.executeQuery(query, [censusID, ...chunk], transactionID)) as ExistingMeasurementRow[];
    const chunkGrouped = groupRowsByStemID(rows);
    chunkGrouped.forEach((value, key) => {
      const existing = grouped.get(key) ?? [];
      grouped.set(key, [...existing, ...value]);
    });
  }

  return grouped;
}

export async function loadMeasurementsByTagStemTag(
  connectionManager: ConnectionManager,
  schema: string,
  censusID: number,
  keys: Array<{ tag: string; stemtag: string }>,
  transactionID?: string
): Promise<Map<string, ExistingMeasurementRow[]>> {
  const grouped = new Map<string, ExistingMeasurementRow[]>();

  for (const chunk of chunkArray(keys, TAG_STEMTAG_LOOKUP_CHUNK_SIZE)) {
    const conditions = chunk
      .map(() => `(LOWER(TRIM(COALESCE(t.TreeTag, cm.RawTreeTag, ''))) = ? AND LOWER(TRIM(COALESCE(st.StemTag, cm.RawStemTag, ''))) = ?)`)
      .join(' OR ');

    const params = [censusID, ...chunk.flatMap(key => [key.tag, key.stemtag])];
    const query = safeFormatQuery(
      schema,
      `SELECT ${MEASUREMENT_SELECT}
       FROM ${MEASUREMENT_JOINS}
       WHERE cm.CensusID = ?
         AND (${conditions})`
    );

    const rows = (await connectionManager.executeQuery(query, params, transactionID)) as ExistingMeasurementRow[];
    const chunkGrouped = groupRowsByTagStemKey(rows);
    chunkGrouped.forEach((value, key) => {
      const existing = grouped.get(key) ?? [];
      grouped.set(key, [...existing, ...value]);
    });
  }

  return grouped;
}

/**
 * Apply-time lookup: load ExistingMeasurementRow shape keyed by
 * CoreMeasurementID for matched rows. Used to recompute the diff against live
 * DB state inside the apply transaction so plan-hash drift is detected and
 * the analyzer/writer payloads stay in lockstep with `computeDiff` semantics.
 */
export async function loadMeasurementsByCoreID(
  connectionManager: ConnectionManager,
  schema: string,
  censusID: number,
  coreMeasurementIDs: number[],
  transactionID?: string
): Promise<Map<number, ExistingMeasurementRow>> {
  const result = new Map<number, ExistingMeasurementRow>();
  if (coreMeasurementIDs.length === 0) return result;

  for (const chunk of chunkArray(coreMeasurementIDs, LOOKUP_CHUNK_SIZE)) {
    const placeholders = chunk.map(() => '?').join(', ');
    const query = safeFormatQuery(
      schema,
      `SELECT ${MEASUREMENT_SELECT}
       FROM ${MEASUREMENT_JOINS}
       WHERE cm.CensusID = ?
         AND cm.CoreMeasurementID IN (${placeholders})`
    );

    const rows = (await connectionManager.executeQuery(query, [censusID, ...chunk], transactionID)) as ExistingMeasurementRow[];
    for (const row of rows) {
      result.set(row.CoreMeasurementID, row);
    }
  }

  return result;
}

const FAILED_ROW_DB_PROPERTY: Record<UpdatableField, keyof ExistingFailedMeasurementRow> = {
  tag: 'RawTreeTag',
  stemtag: 'RawStemTag',
  spcode: 'RawSpCode',
  quadrat: 'RawQuadrat',
  lx: 'RawX',
  ly: 'RawY',
  px: 'RawPlotX',
  py: 'RawPlotY',
  codes: 'RawCodes',
  dbh: 'MeasuredDBH',
  hom: 'MeasuredHOM',
  date: 'MeasurementDate',
  comments: 'Description'
};

/**
 * px and py are compared only when the file has a column for them. The Table CSV names those columns
 * StemPlotX/StemPlotY, which the upload parser leaves as `stemplotx`/`stemploty` instead of aliasing to
 * px/py, so the failed-row comparison reads either spelling and does not rename them for anything else.
 */
const OPTIONAL_FAILED_ROW_FIELDS: readonly UpdatableField[] = ['px', 'py'];
const FAILED_ROW_FILE_HEADER_FALLBACK: Partial<Record<UpdatableField, string>> = { px: 'stemplotx', py: 'stemploty' };
const MEASUREMENT_ID_FIELD = 'measurementid';
const UNMATCHABLE_MEASUREMENT_ID = -1;

/** Same rows `measurementssummary` shows for the census: no IsActive filter, failed means StemGUID NULL. */
export async function loadFailedMeasurements(
  connectionManager: ConnectionManager,
  schema: string,
  censusID: number,
  plotID: number,
  transactionID?: string
): Promise<ExistingFailedMeasurementRow[]> {
  const query = safeFormatQuery(
    schema,
    `SELECT cm.CoreMeasurementID, cm.MeasuredDBH, cm.MeasuredHOM, cm.MeasurementDate, cm.Description,
            cm.RawTreeTag, cm.RawStemTag, cm.RawSpCode, cm.RawQuadrat, cm.RawX, cm.RawY, cm.RawPlotX, cm.RawPlotY, cm.RawCodes
     FROM ??.coremeasurements cm
       JOIN ??.census c ON c.CensusID = cm.CensusID
     WHERE cm.CensusID = ?
       AND c.PlotID = ?
       AND cm.StemGUID IS NULL
     ORDER BY cm.CoreMeasurementID`
  );
  return (await connectionManager.executeQuery(query, [censusID, plotID], transactionID)) as ExistingFailedMeasurementRow[];
}

/**
 * Text that is equal for two values exactly when `fieldValuesAreEquivalent` calls them equivalent, so a
 * failed row can be found through a Map instead of by comparing every pair. Numbers are NOT rounded to the
 * edit precision: 13.501 and 13.500000 stay different. A blank and a literal NULL are the same thing.
 */
function failedRowComparisonText(compareKind: FieldCompareKind, value: unknown): string {
  if (isBlankOrNullPlaceholder(value)) return '';
  const text = String(value).trim();
  switch (compareKind) {
    case 'numeric': {
      const parsed = parseFiniteBase10Number(value);
      return parsed === null ? `text:${text}` : `number:${parsed}`;
    }
    case 'string-ci':
      return text.toLowerCase();
    case 'numeric-or-string-ci':
      return normalizeDigitString(text) ?? text.toLowerCase();
    case 'date':
    case 'string-exact':
      return text;
  }
}

function failedRowKey(fields: readonly UpdatableField[], readValue: (field: UpdatableField) => unknown): string {
  return JSON.stringify(fields.map(field => failedRowComparisonText(FIELD_DESCRIPTORS[field].compareKind, readValue(field))));
}

function fileHasColumnFor(field: UpdatableField, suppliedHeaders: ReadonlySet<string>): boolean {
  const fallbackHeader = FAILED_ROW_FILE_HEADER_FALLBACK[field];
  return suppliedHeaders.has(field) || (fallbackHeader !== undefined && suppliedHeaders.has(fallbackHeader));
}

function failedRowFieldsToCompare(suppliedHeaders: ReadonlySet<string>): UpdatableField[] {
  return UPDATABLE_FIELDS.filter(field => !OPTIONAL_FAILED_ROW_FIELDS.includes(field) || fileHasColumnFor(field, suppliedHeaders));
}

function readFileRowValue(csvRow: FileRow, field: UpdatableField): unknown {
  const fallbackHeader = FAILED_ROW_FILE_HEADER_FALLBACK[field];
  const value = csvRow[field];
  return value === undefined && fallbackHeader !== undefined ? csvRow[fallbackHeader] : value;
}

/** The measurement ID a file row names, or null when it names none; a name that is not a whole number matches no failed row. */
function namedMeasurementID(csvRow: FileRow): number | null {
  const named = csvRow[MEASUREMENT_ID_FIELD];
  if (isBlankOrNullPlaceholder(named)) return null;
  const text = String(named).trim();
  return /^\d+$/.test(text) ? Number(text) : UNMATCHABLE_MEASUREMENT_ID;
}

function readFailedRowValue(failedRow: ExistingFailedMeasurementRow, field: UpdatableField): unknown {
  return field === 'date' ? toCalendarDayString(failedRow.MeasurementDate) : failedRow[FAILED_ROW_DB_PROPERTY[field]];
}

/**
 * Splits off the rows that are the unchanged export of a failed measurement. A row equals a failed row only
 * when EVERY compared field is equivalent; a column the file does not have counts as blank, and blank equals
 * only NULL or blank. A row that names a measurement ID (the Form CSV does) can only be that failed row.
 * Each failed row accounts for one file row across the whole request: `claimedFailedRowIDs` is shared by every
 * file, so two identical failed rows need two identical file rows and one failed row cannot vouch for a copy
 * in each of two files. The caller decides which rows are candidates.
 */
export function partitionUnchangedFailedRows<Row extends { csvRow: FileRow }>(
  rows: Row[],
  isCandidate: (row: Row) => boolean,
  failedRows: ExistingFailedMeasurementRow[],
  suppliedHeaders: ReadonlySet<string>,
  claimedFailedRowIDs: Set<number>
): { unchanged: Array<Row & { coreMeasurementID: number }>; remaining: Row[] } {
  const fields = failedRowFieldsToCompare(suppliedHeaders);
  const failedRowKeyByID = new Map<number, string>();
  const failedRowIDsByKey = new Map<string, number[]>();
  for (const failedRow of failedRows) {
    const key = failedRowKey(fields, field => readFailedRowValue(failedRow, field));
    failedRowKeyByID.set(failedRow.CoreMeasurementID, key);
    const ids = failedRowIDsByKey.get(key) ?? [];
    ids.push(failedRow.CoreMeasurementID);
    failedRowIDsByKey.set(key, ids);
  }

  const claimNamedFailedRow = (namedID: number, rowKey: string): number | undefined => {
    if (claimedFailedRowIDs.has(namedID) || failedRowKeyByID.get(namedID) !== rowKey) return undefined;
    claimedFailedRowIDs.add(namedID);
    return namedID;
  };
  const claimUnclaimedFailedRowWithKey = (rowKey: string): number | undefined => {
    const ids = failedRowIDsByKey.get(rowKey);
    while (ids && ids.length > 0) {
      const id = ids.shift() as number;
      if (!claimedFailedRowIDs.has(id)) {
        claimedFailedRowIDs.add(id);
        return id;
      }
    }
    return undefined;
  };

  const candidateIndexes = rows.flatMap((row, index) => (isCandidate(row) ? [index] : []));
  const rowKeys = new Map(candidateIndexes.map(index => [index, failedRowKey(fields, field => readFileRowValue(rows[index].csvRow, field))]));
  const namedIDs = new Map(candidateIndexes.map(index => [index, namedMeasurementID(rows[index].csvRow)]));
  const failedRowIDByRowIndex = new Map<number, number>();
  for (const index of candidateIndexes) {
    const namedID = namedIDs.get(index);
    if (namedID === null || namedID === undefined) continue;
    const claimedID = claimNamedFailedRow(namedID, rowKeys.get(index) as string);
    if (claimedID !== undefined) failedRowIDByRowIndex.set(index, claimedID);
  }
  for (const index of candidateIndexes) {
    if (namedIDs.get(index) !== null) continue;
    const claimedID = claimUnclaimedFailedRowWithKey(rowKeys.get(index) as string);
    if (claimedID !== undefined) failedRowIDByRowIndex.set(index, claimedID);
  }

  const unchanged: Array<Row & { coreMeasurementID: number }> = [];
  const remaining: Row[] = [];
  rows.forEach((row, index) => {
    const failedRowID = failedRowIDByRowIndex.get(index);
    if (failedRowID === undefined) {
      remaining.push(row);
    } else {
      unchanged.push({ ...row, coreMeasurementID: failedRowID });
    }
  });
  return { unchanged, remaining };
}
