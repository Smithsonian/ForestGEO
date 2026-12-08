import ConnectionManager from '@/lib/db/connectionmanager';
import { buildInPlaceholders, safeFormatQuery } from '@/lib/db/sqlsecurity';
import ailogger from '@/ailogger';
import { MAX_STORED_DECIMAL, parseFiniteBase10Number } from '@/config/editplan/fieldpolicy';
import { INGESTION_STAGE_ERROR_CODES } from '@/config/errorsexplorer';
import { toTxExecutor } from '@/config/utils';
import { exceedsColumnLength, STEM_TAG_MAX_LENGTH, TREE_TAG_MAX_LENGTH } from '@/lib/column-mapping/measurement-rows';
import { ChangelogOperation, recordMutation } from '@/lib/changelog/record-mutation';

export const INGESTION_ERROR_SOURCE = 'ingestion' as const;
export const VALIDATION_ERROR_SOURCE = 'validation' as const;

export { INGESTION_STAGE_ERROR_CODES };

export const FALLBACK_FAILURE_REASON = 'Unknown parse error';
// coremeasurements.Description is varchar(255); an over-length bind under strict
// sql_mode would fail the whole audit insert, so truncate rather than throw.
const FAILURE_DESCRIPTION_MAX_LENGTH = 255;

export function normalizeFailureDescription(failureReason?: unknown): string {
  const trimmed = failureReason == null ? '' : String(failureReason).trim();
  return (trimmed || FALLBACK_FAILURE_REASON).slice(0, FAILURE_DESCRIPTION_MAX_LENGTH);
}

export interface IngestionFailureRowInput {
  plotID: number;
  censusID: number;
  tag?: string | null;
  stemTag?: string | null;
  spCode?: string | null;
  quadrat?: string | null;
  x?: number | null;
  y?: number | null;
  plotX?: number | null;
  plotY?: number | null;
  dbh?: number | null;
  hom?: number | null;
  date?: string | Date | null;
  codes?: string | null;
  comments?: string | null;
  failureReason?: string | null;
  fileID?: string | null;
  batchID?: string | null;
  sourceRowIndex?: number | null;
  failureKind?: IngestionFailureKind;
}

/**
 * `parser_reject` covers per-row validation rejects, where the specific defect
 * (missing field, invalid reference, ...) is still unknown until the reason
 * text is classified. `sql_exception` and `interrupted_upload` are system
 * failures — the caller already knows which one happened and must say so
 * explicitly rather than have it guessed from prose.
 */
export type IngestionFailureKind = 'parser_reject' | 'sql_exception' | 'interrupted_upload';
export type SystemFailureKind = Exclude<IngestionFailureKind, 'parser_reject'>;

const SYSTEM_FAILURE_ERROR_CODES: Record<SystemFailureKind, string> = {
  sql_exception: 'SQL_EXCEPTION',
  interrupted_upload: 'INTERRUPTED_UPLOAD'
};

export function errorCodeForSystemFailure(kind: SystemFailureKind): string {
  return SYSTEM_FAILURE_ERROR_CODES[kind];
}

/**
 * Reason fragments that mean "the upload was cut off", not "this row is bad".
 * Rows carrying these were never judged by the ingestion procedure, so grouping
 * them under SQL_EXCEPTION misreports clean data as defective — the failure mode
 * behind the 2026-07-27 Harvard Forest incident, where an Azure front-end
 * timeout parked 106,227 rows as if each one had a data error.
 *
 * Every other caller knows its own failure kind and passes it explicitly.
 * setupbulkfailure is the one boundary that cannot: its reason is a free-text
 * string composed by the browser from whatever killed the request, so the kind
 * has to be recovered from that text here.
 */
const INTERRUPTION_REASON_FRAGMENTS = [
  'gatewaytimeout',
  'gateway timeout',
  'server error 504',
  'cleaned up after abandonment',
  'client disconnected',
  'batch cancelled before completion',
  // Shapes the upload client itself composes when the request never reached a
  // verdict: fetchWithTimeout's timeout message, an aborted batch, and the
  // browser's own network-failure text (Chrome/Firefox vs Safari).
  'request timeout after',
  'request aborted for',
  'failed to fetch',
  'networkerror',
  'network error',
  'load failed'
];

export function inferSystemFailureKind(reason?: unknown): SystemFailureKind {
  const text = normalizeFailureDescription(reason).toLowerCase();
  return INTERRUPTION_REASON_FRAGMENTS.some(fragment => text.includes(fragment)) ? 'interrupted_upload' : 'sql_exception';
}

const INGESTION_ERROR_MESSAGES: Record<string, string> = {
  MISSING_FIELD_TREETAG: 'Missing required field: TreeTag',
  MISSING_FIELD_STEMTAG: 'Missing required field: StemTag',
  MISSING_FIELD_SPECIESCODE: 'Missing required field: SpeciesCode',
  MISSING_FIELD_QUADRATNAME: 'Missing required field: QuadratName',
  MISSING_FIELD_DATE: 'Missing required field: MeasurementDate',
  MISSING_FIELD_LOCALX: 'Missing required field: LocalX',
  MISSING_FIELD_LOCALY: 'Missing required field: LocalY',
  AMBIGUOUS_QUADRAT: 'Quadrat name resolves to multiple active quadrats in the same plot',
  AMBIGUOUS_SPECIES: 'Species code resolves to multiple active species records',
  INVALID_QUADRAT: 'Invalid quadrat reference',
  INVALID_SPECIES: 'Invalid species reference',
  QUADRAT_MISMATCH: 'Quadrat mismatch across censuses',
  COORDINATE_DRIFT: 'Coordinate drift exceeds allowed threshold',
  DUPLICATE_ENTRY: 'Duplicate measurement row detected',
  NEGATIVE_DBH: 'DBH must be non-negative',
  NEGATIVE_HOM: 'HOM must be non-negative',
  // Retired: lx/ly rejects now classify per field as MISSING_FIELD_LOCALX /
  // MISSING_FIELD_LOCALY. Retained so rows persisted under the old grouped code
  // still resolve to a message and to affected fields in the errors explorer.
  MISSING_FIELD_COORDINATES: 'Missing required coordinate fields (lx, ly)',
  INVALID_COORDINATE: 'Coordinate value is outside the accepted or storable range',
  FIELD_TOO_LONG: 'One or more fields exceed column length limits',
  MISSING_MEASUREMENT_DATA: 'Missing measurement data',
  INTERRUPTED_UPLOAD: 'Upload was interrupted before this row was processed (server timeout or cancelled session) — the row itself was not rejected',
  NON_NUMERIC_DBH: 'DBH value is not numeric',
  NON_NUMERIC_HOM: 'HOM value is not numeric',
  NON_NUMERIC_COORDINATE: 'Coordinate value is not numeric',
  INVALID_DATE: 'Measurement date could not be parsed',
  MALFORMED_ROW: 'Row appears mis-parsed: tag fields contain the delimiter or are unusually long',
  UNCLASSIFIED_REJECT: 'Row was rejected before ingestion; the recorded reason does not match a known error category',
  SQL_EXCEPTION: 'Ingestion SQL exception'
};

// Parser reject reasons use the lowercase canonical field labels from
// lib/column-mapping (validateMeasurementRow joins them: "Missing required fields: tag, date").
const MISSING_FIELD_CODES_BY_LABEL: Record<string, string> = {
  tag: 'MISSING_FIELD_TREETAG',
  stemtag: 'MISSING_FIELD_STEMTAG',
  spcode: 'MISSING_FIELD_SPECIESCODE',
  quadrat: 'MISSING_FIELD_QUADRATNAME',
  date: 'MISSING_FIELD_DATE',
  lx: 'MISSING_FIELD_LOCALX',
  ly: 'MISSING_FIELD_LOCALY'
};
const MISSING_FIELDS_LIST_PATTERN = /missing required fields?:\s*([^|]+)/g;

export function inferAllIngestionErrorCodes(reason?: unknown): string[] {
  // This is called from an HTTP persistence boundary: TypeScript's string
  // type does not constrain values decoded from JSON. Normalize once so
  // classification and logging cannot throw or emit unbounded input.
  const normalizedReason = normalizeFailureDescription(reason);
  const text = normalizedReason.toLowerCase();
  const codes: string[] = [];

  if (text.includes('missing required field: treetag') || text.includes('missing treetag')) codes.push('MISSING_FIELD_TREETAG');
  if (text.includes('missing required field: stemtag') || text.includes('missing stemtag')) codes.push('MISSING_FIELD_STEMTAG');
  if (text.includes('missing required field: speciescode') || text.includes('missing speciescode')) codes.push('MISSING_FIELD_SPECIESCODE');
  if (text.includes('missing required field: quadratname') || text.includes('missing quadratname')) codes.push('MISSING_FIELD_QUADRATNAME');
  if (text.includes('missing required field: date') || text.includes('missing date') || text.includes('missing measurementdate')) {
    codes.push('MISSING_FIELD_DATE');
  }
  if (text.includes('ambiguous quadrat')) codes.push('AMBIGUOUS_QUADRAT');
  if (text.includes('ambiguous species')) codes.push('AMBIGUOUS_SPECIES');
  if ((text.includes('invalid quadrat') || text.includes('quadrat name')) && !text.includes('ambiguous quadrat')) codes.push('INVALID_QUADRAT');
  if ((text.includes('invalid species') || text.includes('species code')) && !text.includes('ambiguous species')) codes.push('INVALID_SPECIES');
  if (text.includes('quadrat mismatch')) codes.push('QUADRAT_MISMATCH');
  if (text.includes('coordinate drift')) codes.push('COORDINATE_DRIFT');
  if (text.includes('duplicate')) codes.push('DUPLICATE_ENTRY');
  if (text.includes('invalid dbh') || text.includes('negative dbh')) codes.push('NEGATIVE_DBH');
  if (text.includes('invalid hom') || text.includes('negative hom')) codes.push('NEGATIVE_HOM');
  if (text.includes('missing required field: localx')) codes.push('MISSING_FIELD_LOCALX');
  if (text.includes('missing required field: localy')) codes.push('MISSING_FIELD_LOCALY');
  if (text.includes('invalid localx') || text.includes('invalid localy') || text.includes('invalid local')) codes.push('INVALID_COORDINATE');
  if (text.includes('exceeds maximum length') || text.includes('field too long')) codes.push('FIELD_TOO_LONG');
  if (text.includes('missing measurement data')) codes.push('MISSING_MEASUREMENT_DATA');

  // Parser-emitted reject shapes (lib/column-mapping/measurement-rows.ts):
  // "Missing required fields: tag, stemtag, date" (plural, lowercase canonical labels)
  // and "Decimal value for <field> is out of range: <value>" for lx/ly/px/py/dbh/hom.
  // A positive (too-large) dbh/hom overflow has no distinguishing sign in that text, so
  // it deliberately falls through to UNCLASSIFIED_REJECT rather than guessing NEGATIVE_*.
  for (const match of text.matchAll(MISSING_FIELDS_LIST_PATTERN)) {
    for (const label of match[1].split(',').map(part => part.trim())) {
      const code = MISSING_FIELD_CODES_BY_LABEL[label];
      if (code) codes.push(code);
    }
  }
  if (/decimal value for (lx|ly|px|py) is out of range/.test(text)) codes.push('INVALID_COORDINATE');
  if (/decimal value for dbh is out of range: -/.test(text)) codes.push('NEGATIVE_DBH');
  if (/decimal value for hom is out of range: -/.test(text)) codes.push('NEGATIVE_HOM');

  // The remaining shapes validateMeasurementRow emits. "dbh=N/A" and an
  // unparseable date are the two most frequent real rejects, so leaving them on
  // UNCLASSIFIED_REJECT (whose field map is empty) told a researcher a row was
  // rejected without pointing at the cell to fix.
  if (/non-numeric value for dbh/.test(text)) codes.push('NON_NUMERIC_DBH');
  if (/non-numeric value for hom/.test(text)) codes.push('NON_NUMERIC_HOM');
  // Like INVALID_COORDINATE, one code covers the local/plot pairs: the explorer
  // highlights all four coordinate cells rather than mis-pinning the wrong pair.
  if (/non-numeric value for (lx|ly|px|py)/.test(text)) codes.push('NON_NUMERIC_COORDINATE');
  if (text.includes('unparseable date value')) codes.push('INVALID_DATE');
  if (text.includes('contain delimiter character') || text.includes('unusually long tag values')) codes.push('MALFORMED_ROW');

  if (codes.length === 0) {
    ailogger.warn(`inferAllIngestionErrorCodes: unrecognized parser-reject reason: "${normalizedReason}"`);
    codes.push('UNCLASSIFIED_REJECT');
  }

  return Array.from(new Set(codes));
}

export function getIngestionErrorMessage(code: string, fallback?: unknown): string {
  if (INGESTION_ERROR_MESSAGES[code]) return INGESTION_ERROR_MESSAGES[code];
  if (typeof fallback === 'string' && fallback.trim()) return normalizeFailureDescription(fallback);
  return 'Ingestion error';
}

interface MeasurementErrorInput {
  errorCode: string;
  errorMessage: string;
}

/**
 * Turns a failure into an error code. A `parser_reject` still needs the
 * reason text classified (the specific per-row defect isn't known up
 * front); every other kind is a system failure the caller has already
 * identified, so it maps straight to its code and never runs prose
 * inference over the reason text. Not the only caller of these
 * primitives — `lib/batchfailuretransfer.ts` composes code+message from
 * `errorCodeForSystemFailure`/`getIngestionErrorMessage` directly for the
 * same system-failure kinds.
 */
export function classifyIngestionFailure(kind: IngestionFailureKind, failureReason?: unknown): MeasurementErrorInput[] {
  if (kind !== 'parser_reject') {
    const errorCode = errorCodeForSystemFailure(kind);
    return [{ errorCode, errorMessage: getIngestionErrorMessage(errorCode, failureReason) }];
  }
  return inferAllIngestionErrorCodes(failureReason).map(code => ({
    errorCode: code,
    errorMessage: getIngestionErrorMessage(code, failureReason)
  }));
}

const INGESTION_FAILURE_BULK_INSERT_SIZE = 250;

interface PreparedIngestionFailureRow {
  resultIndex: number;
  row: IngestionFailureRowInput;
  normalizedDate: string | null;
  description: string;
  sourceRowIndex: number;
  errors: MeasurementErrorInput[];
}

export async function ensureMeasurementErrorDefinition(
  connectionManager: ConnectionManager,
  schema: string,
  source: 'ingestion' | 'validation',
  code: string,
  message: string,
  transactionID?: string
): Promise<number> {
  const upsertSQL = safeFormatQuery(
    schema,
    `INSERT INTO ??.measurement_errors (ErrorSource, ErrorCode, ErrorMessage)
     VALUES (?, ?, ?)
     ON DUPLICATE KEY UPDATE ErrorMessage = VALUES(ErrorMessage), ErrorID = LAST_INSERT_ID(ErrorID)`
  );
  const upsertResult: any = await connectionManager.executeQuery(upsertSQL, [source, code, message], transactionID);
  if (upsertResult?.insertId) {
    return upsertResult.insertId;
  }

  const selectSQL = safeFormatQuery(schema, 'SELECT ErrorID FROM ??.measurement_errors WHERE ErrorSource = ? AND ErrorCode = ? LIMIT 1');
  const rows = await connectionManager.executeQuery(selectSQL, [source, code], transactionID);
  const errorID = rows?.[0]?.ErrorID;
  if (!errorID) {
    throw new Error(`Unable to resolve measurement error definition for ${source}:${code}`);
  }
  return errorID;
}

function normalizeDate(date?: string | Date | null): string | null {
  if (!date) return null;
  if (typeof date === 'string') {
    // Accept already normalized YYYY-MM-DD.
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) return date;
    const parsed = new Date(date);
    if (!isNaN(parsed.getTime())) return parsed.toISOString().split('T')[0];
    return null;
  }
  if (date instanceof Date && !isNaN(date.getTime())) {
    return date.toISOString().split('T')[0];
  }
  return null;
}

export async function resolveMeasurementErrors(
  connectionManager: ConnectionManager,
  schema: string,
  measurementID: number,
  source: 'ingestion' | 'validation',
  transactionID?: string
): Promise<void> {
  const resolveSQL = safeFormatQuery(
    schema,
    `UPDATE ??.measurement_error_log mel
     JOIN ??.measurement_errors me ON me.ErrorID = mel.ErrorID
     SET mel.IsResolved = TRUE,
         mel.ResolvedAt = NOW()
     WHERE mel.MeasurementID = ?
       AND me.ErrorSource = ?
       AND mel.IsResolved = FALSE`
  );

  await connectionManager.executeQuery(resolveSQL, [measurementID, source], transactionID);
}

/**
 * Resolves only the named error codes for one measurement — the targeted
 * counterpart to `resolveMeasurementErrors` (which clears every unresolved
 * link for a source). An empty `errorCodes` list is a deliberate no-op, not
 * "resolve everything": `refreshIngestionErrorsForMeasurement` relies on
 * that to avoid resolving a code it never actually re-checked (issue #307).
 *
 * Binds each code as its own scalar placeholder — never a single `?` bound
 * to an array — because ConnectionManager.executeQuery calls mysql2's
 * `execute`, which does not expand array parameters inside `IN (?)`.
 */
export async function resolveCheckedMeasurementErrors(
  connectionManager: ConnectionManager,
  schema: string,
  measurementID: number,
  source: 'ingestion' | 'validation',
  errorCodes: string[],
  transactionID?: string
): Promise<void> {
  if (errorCodes.length === 0) return;

  const codePlaceholders = errorCodes.map(() => '?').join(', ');
  const resolveSQL = safeFormatQuery(
    schema,
    `UPDATE ??.measurement_error_log mel
     JOIN ??.measurement_errors me ON me.ErrorID = mel.ErrorID
     SET mel.IsResolved = TRUE,
         mel.ResolvedAt = NOW()
     WHERE mel.MeasurementID = ?
       AND me.ErrorSource = ?
       AND me.ErrorCode IN (${codePlaceholders})
       AND mel.IsResolved = FALSE`
  );

  await connectionManager.executeQuery(resolveSQL, [measurementID, source, ...errorCodes], transactionID);
}

/**
 * Reads back one measurement's current unresolved errors for a source — the
 * effective, deduplicated, deterministically-ordered set that survives a
 * revalidation pass (retained + freshly re-derived). A plain SELECT of
 * `IsResolved = FALSE` rows; reading it can never revive a row a prior pass
 * already resolved.
 */
export async function fetchUnresolvedMeasurementErrors(
  connectionManager: ConnectionManager,
  schema: string,
  measurementID: number,
  source: 'ingestion' | 'validation',
  transactionID?: string
): Promise<RevalidationResult[]> {
  const selectSQL = safeFormatQuery(
    schema,
    `SELECT me.ErrorCode AS errorCode, me.ErrorMessage AS errorMessage
     FROM ??.measurement_error_log mel
     JOIN ??.measurement_errors me ON me.ErrorID = mel.ErrorID
     WHERE mel.MeasurementID = ?
       AND me.ErrorSource = ?
       AND mel.IsResolved = FALSE
     ORDER BY me.ErrorCode ASC`
  );

  const rows: Array<{ errorCode: string; errorMessage: string }> = await connectionManager.executeQuery(selectSQL, [measurementID, source], transactionID);
  return rows.map(row => ({ errorCode: row.errorCode, errorMessage: row.errorMessage }));
}

export async function upsertMeasurementErrors(
  connectionManager: ConnectionManager,
  schema: string,
  measurementID: number,
  source: 'ingestion' | 'validation',
  errors: MeasurementErrorInput[],
  transactionID?: string,
  errorIDCache: Map<string, number> = new Map<string, number>()
): Promise<void> {
  if (errors.length === 0) return;

  const linkSQL = safeFormatQuery(
    schema,
    `INSERT INTO ??.measurement_error_log (MeasurementID, ErrorID, IsResolved, CreatedAt, ResolvedAt)
     VALUES (?, ?, FALSE, NOW(), NULL)
     ON DUPLICATE KEY UPDATE
       IsResolved = FALSE,
       CreatedAt = VALUES(CreatedAt),
       ResolvedAt = NULL`
  );

  for (const { errorCode, errorMessage } of errors) {
    const cacheKey = `${source}:${errorCode}`;
    let errorID = errorIDCache.get(cacheKey);
    if (!errorID) {
      errorID = await ensureMeasurementErrorDefinition(connectionManager, schema, source, errorCode, errorMessage, transactionID);
      errorIDCache.set(cacheKey, errorID);
    }

    await connectionManager.executeQuery(linkSQL, [measurementID, errorID], transactionID);
  }
}

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size));
  }
  return chunks;
}

function buildRepeatedRowPattern(rowCount: number, rowPattern: string): string {
  return new Array(rowCount).fill(rowPattern).join(', ');
}

export interface IngestionFailureRowKey {
  fileID: string | null;
  batchID: string | null;
  sourceRowIndex: number;
}

/**
 * The (UploadFileID, UploadBatchID, SourceRowIndex) identity one
 * IngestionFailureRowInput will land under — the same default this module
 * applies internally (`row.sourceRowIndex ?? index + 1`), exported so a
 * caller that must know the key BEFORE calling insertIngestionFailureRows
 * (e.g. a bounded before/after audit) computes the identical value rather
 * than duplicating this default.
 */
export function ingestionFailureRowKey(row: IngestionFailureRowInput, index: number): IngestionFailureRowKey {
  return {
    fileID: row.fileID ?? null,
    batchID: row.batchID ?? null,
    sourceRowIndex: row.sourceRowIndex ?? index + 1
  };
}

/**
 * Raw columns are narrower than what an upload can carry, and one value that does not fit would fail the
 * whole batch of rejected rows. A comment is cut, as it is for an accepted row. Any other value is stored as
 * NULL, because re-ingesting a cut tag would create a tree under the wrong tag, and the description keeps it.
 */
function fitRowToRawColumns(row: IngestionFailureRowInput): { row: IngestionFailureRowInput; description: string } {
  const reason = normalizeFailureDescription(row.failureReason);
  const notes: string[] = [];
  const valueThatFits = (value: string | null | undefined, label: string, maxLength: number): string | null => {
    if (value == null) return null;
    const text = String(value);
    if (!exceedsColumnLength(text, maxLength)) return value;
    if (!reason.includes(text)) notes.push(`Full ${label}: "${text}"`);
    return null;
  };
  const fittedRow = {
    ...row,
    tag: valueThatFits(row.tag, 'TreeTag', FIELD_LENGTH_LIMITS.TreeTag),
    stemTag: valueThatFits(row.stemTag, 'StemTag', FIELD_LENGTH_LIMITS.StemTag),
    spCode: valueThatFits(row.spCode, 'SpeciesCode', FIELD_LENGTH_LIMITS.SpeciesCode),
    quadrat: valueThatFits(row.quadrat, 'Quadrat', FIELD_LENGTH_LIMITS.Quadrat),
    codes: valueThatFits(row.codes, 'Codes', FIELD_LENGTH_LIMITS.Codes)
  };
  if (row.comments != null && exceedsColumnLength(String(row.comments), FIELD_LENGTH_LIMITS.Comments)) {
    fittedRow.comments = Array.from(String(row.comments)).slice(0, FIELD_LENGTH_LIMITS.Comments).join('');
    notes.push(`Comment cut to ${FIELD_LENGTH_LIMITS.Comments} characters`);
  }
  return { row: fittedRow, description: normalizeFailureDescription([reason, ...notes].join('|')) };
}

function prepareIngestionFailureRows(rows: IngestionFailureRowInput[]): PreparedIngestionFailureRow[] {
  return rows.map((row, index) => ({
    resultIndex: index,
    ...fitRowToRawColumns(row),
    normalizedDate: normalizeDate(row.date),
    // The canonical default — see ingestionFailureRowKey's doc comment. Reads
    // only .sourceRowIndex from the shared helper (not fileID/batchID) since
    // this is the one place that still needs fileID/batchID exactly as given
    // (possibly absent) rather than defaulted to null for a map key.
    sourceRowIndex: ingestionFailureRowKey(row, index).sourceRowIndex,
    errors: classifyIngestionFailure(row.failureKind ?? 'parser_reject', row.failureReason)
  }));
}

async function resolveIngestionErrorIDCache(
  connectionManager: ConnectionManager,
  schema: string,
  rows: PreparedIngestionFailureRow[],
  transactionID?: string
): Promise<Map<string, number>> {
  const errorIDCache = new Map<string, number>();
  const uniqueErrors = new Map<string, MeasurementErrorInput>();

  for (const row of rows) {
    for (const error of row.errors) {
      if (!uniqueErrors.has(error.errorCode)) {
        uniqueErrors.set(error.errorCode, error);
      }
    }
  }

  for (const [errorCode, error] of uniqueErrors.entries()) {
    const errorID = await ensureMeasurementErrorDefinition(connectionManager, schema, INGESTION_ERROR_SOURCE, errorCode, error.errorMessage, transactionID);
    errorIDCache.set(`${INGESTION_ERROR_SOURCE}:${errorCode}`, errorID);
  }

  return errorIDCache;
}

async function insertPreparedIngestionFailureRowsSequential(
  connectionManager: ConnectionManager,
  schema: string,
  rows: PreparedIngestionFailureRow[],
  transactionID: string | undefined,
  errorIDCache: Map<string, number>
): Promise<Map<number, number>> {
  if (rows.length === 0) return new Map<number, number>();

  const insertedIDs = new Map<number, number>();
  const insertSQL = safeFormatQuery(
    schema,
    `INSERT INTO ??.coremeasurements
      (CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, MeasuredHOM, Description,
       UploadFileID, UploadBatchID, RawTreeTag, RawStemTag, RawSpCode, RawQuadrat, RawX, RawY, RawPlotX, RawPlotY, RawCodes, RawComments, SourceRowIndex, IsActive)
     VALUES (?, NULL, FALSE, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
     ON DUPLICATE KEY UPDATE
       CoreMeasurementID = LAST_INSERT_ID(CoreMeasurementID),
       MeasurementDate = VALUES(MeasurementDate),
       MeasuredDBH = VALUES(MeasuredDBH),
       MeasuredHOM = VALUES(MeasuredHOM),
       Description = VALUES(Description),
       UploadFileID = VALUES(UploadFileID),
       UploadBatchID = VALUES(UploadBatchID),
       RawTreeTag = VALUES(RawTreeTag),
       RawStemTag = VALUES(RawStemTag),
       RawSpCode = VALUES(RawSpCode),
       RawQuadrat = VALUES(RawQuadrat),
       RawX = VALUES(RawX),
       RawY = VALUES(RawY),
       RawPlotX = VALUES(RawPlotX),
       RawPlotY = VALUES(RawPlotY),
       RawCodes = VALUES(RawCodes),
       RawComments = VALUES(RawComments),
       IsValidated = FALSE`
  );

  for (const preparedRow of rows) {
    const { row, normalizedDate, description, sourceRowIndex, errors } = preparedRow;
    const insertResult: any = await connectionManager.executeQuery(
      insertSQL,
      [
        row.censusID,
        normalizedDate,
        row.dbh ?? null,
        row.hom ?? null,
        description,
        row.fileID ?? null,
        row.batchID ?? null,
        row.tag ?? null,
        row.stemTag ?? null,
        row.spCode ?? null,
        row.quadrat ?? null,
        row.x ?? null,
        row.y ?? null,
        row.plotX ?? null,
        row.plotY ?? null,
        row.codes ?? null,
        row.comments ?? null,
        sourceRowIndex
      ],
      transactionID
    );
    const measurementID = insertResult?.insertId;
    if (!measurementID) {
      continue;
    }
    insertedIDs.set(preparedRow.resultIndex, measurementID);

    await upsertMeasurementErrors(connectionManager, schema, measurementID, INGESTION_ERROR_SOURCE, errors, transactionID, errorIDCache);
  }

  return insertedIDs;
}

async function insertPreparedIngestionFailureRowsBulk(
  connectionManager: ConnectionManager,
  schema: string,
  fileID: string | null,
  batchID: string,
  rows: PreparedIngestionFailureRow[],
  transactionID: string | undefined,
  errorIDCache: Map<string, number>
): Promise<Map<number, number>> {
  if (rows.length === 0) return new Map<number, number>();

  const insertedIDs = new Map<number, number>();

  for (const chunk of chunkArray(rows, INGESTION_FAILURE_BULK_INSERT_SIZE)) {
    const insertSQL = safeFormatQuery(
      schema,
      `INSERT INTO ??.coremeasurements
        (CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, MeasuredHOM, Description,
         UploadFileID, UploadBatchID, RawTreeTag, RawStemTag, RawSpCode, RawQuadrat, RawX, RawY, RawPlotX, RawPlotY, RawCodes, RawComments, SourceRowIndex, IsActive)
       VALUES ${buildRepeatedRowPattern(chunk.length, '(?, NULL, FALSE, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)')}
       ON DUPLICATE KEY UPDATE
         MeasurementDate = VALUES(MeasurementDate),
         MeasuredDBH = VALUES(MeasuredDBH),
         MeasuredHOM = VALUES(MeasuredHOM),
         Description = VALUES(Description),
         UploadFileID = VALUES(UploadFileID),
         UploadBatchID = VALUES(UploadBatchID),
         RawTreeTag = VALUES(RawTreeTag),
         RawStemTag = VALUES(RawStemTag),
         RawSpCode = VALUES(RawSpCode),
         RawQuadrat = VALUES(RawQuadrat),
         RawX = VALUES(RawX),
         RawY = VALUES(RawY),
         RawPlotX = VALUES(RawPlotX),
         RawPlotY = VALUES(RawPlotY),
         RawCodes = VALUES(RawCodes),
         RawComments = VALUES(RawComments),
         SourceRowIndex = VALUES(SourceRowIndex),
         IsValidated = FALSE`
    );

    const insertParams = chunk.flatMap(({ row, normalizedDate, description, sourceRowIndex }) => [
      row.censusID,
      normalizedDate,
      row.dbh ?? null,
      row.hom ?? null,
      description,
      row.fileID ?? null,
      row.batchID ?? null,
      row.tag ?? null,
      row.stemTag ?? null,
      row.spCode ?? null,
      row.quadrat ?? null,
      row.x ?? null,
      row.y ?? null,
      row.plotX ?? null,
      row.plotY ?? null,
      row.codes ?? null,
      row.comments ?? null,
      sourceRowIndex
    ]);

    await connectionManager.executeQuery(insertSQL, insertParams, transactionID);

    const rowIndexes = chunk.map(row => row.sourceRowIndex);
    const selectSQL = safeFormatQuery(
      schema,
      `SELECT CoreMeasurementID, SourceRowIndex
       FROM ??.coremeasurements
       WHERE UploadFileID <=> ?
         AND UploadBatchID <=> ?
         AND SourceRowIndex IN (${rowIndexes.map(() => '?').join(', ')})`
    );
    const measurementRows: Array<{ CoreMeasurementID: number; SourceRowIndex: number }> = await connectionManager.executeQuery(
      selectSQL,
      [fileID, batchID, ...rowIndexes],
      transactionID
    );
    const measurementIDBySourceRow = new Map(measurementRows.map(row => [row.SourceRowIndex, row.CoreMeasurementID]));
    const missingRows = chunk.filter(row => !measurementIDBySourceRow.has(row.sourceRowIndex));

    const errorLinkParams: number[] = [];
    const seenErrorLinks = new Set<string>();

    for (const row of chunk) {
      const measurementID = measurementIDBySourceRow.get(row.sourceRowIndex);
      if (!measurementID) {
        continue;
      }

      insertedIDs.set(row.resultIndex, measurementID);

      for (const error of row.errors) {
        const errorID = errorIDCache.get(`${INGESTION_ERROR_SOURCE}:${error.errorCode}`);
        if (!errorID) {
          continue;
        }

        const dedupeKey = `${measurementID}:${errorID}`;
        if (seenErrorLinks.has(dedupeKey)) {
          continue;
        }
        seenErrorLinks.add(dedupeKey);
        errorLinkParams.push(measurementID, errorID);
      }
    }

    if (missingRows.length > 0) {
      for (const [rowIndex, measurementID] of (
        await insertPreparedIngestionFailureRowsSequential(connectionManager, schema, missingRows, transactionID, errorIDCache)
      ).entries()) {
        insertedIDs.set(rowIndex, measurementID);
      }
    }

    if (errorLinkParams.length === 0) {
      continue;
    }

    const errorLinkSQL = safeFormatQuery(
      schema,
      `INSERT INTO ??.measurement_error_log (MeasurementID, ErrorID, IsResolved, CreatedAt, ResolvedAt)
       VALUES ${buildRepeatedRowPattern(errorLinkParams.length / 2, '(?, ?, FALSE, NOW(), NULL)')}
       ON DUPLICATE KEY UPDATE
         IsResolved = FALSE,
         CreatedAt = NOW(),
         ResolvedAt = NULL`
    );
    await connectionManager.executeQuery(errorLinkSQL, errorLinkParams, transactionID);
  }

  return insertedIDs;
}

export async function insertIngestionFailureRows(
  connectionManager: ConnectionManager,
  schema: string,
  rows: IngestionFailureRowInput[],
  transactionID?: string
): Promise<number[]> {
  if (rows.length === 0) return [];

  const preparedRows = prepareIngestionFailureRows(rows);
  const errorIDCache = await resolveIngestionErrorIDCache(connectionManager, schema, preparedRows, transactionID);

  const bulkEligibleRows = new Map<string, { fileID: string | null; batchID: string; rows: PreparedIngestionFailureRow[] }>();
  const sequentialRows: PreparedIngestionFailureRow[] = [];

  for (const preparedRow of preparedRows) {
    const batchID = preparedRow.row.batchID;
    if (!batchID?.trim()) {
      sequentialRows.push(preparedRow);
      continue;
    }

    const fileID = preparedRow.row.fileID ?? null;
    const groupKey = `${fileID ?? '<NULL>'}\u0000${batchID}`;
    const group = bulkEligibleRows.get(groupKey) ?? { fileID, batchID, rows: [] };
    group.rows.push(preparedRow);
    bulkEligibleRows.set(groupKey, group);
  }

  const insertedIDs: number[] = [];
  const insertedIDByRow = new Map<number, number>();

  for (const { fileID, batchID, rows: batchRows } of bulkEligibleRows.values()) {
    for (const [rowIndex, measurementID] of (
      await insertPreparedIngestionFailureRowsBulk(connectionManager, schema, fileID, batchID, batchRows, transactionID, errorIDCache)
    ).entries()) {
      insertedIDByRow.set(rowIndex, measurementID);
    }
  }

  for (const [rowIndex, measurementID] of (
    await insertPreparedIngestionFailureRowsSequential(connectionManager, schema, sequentialRows, transactionID, errorIDCache)
  ).entries()) {
    insertedIDByRow.set(rowIndex, measurementID);
  }

  for (const preparedRow of preparedRows) {
    const measurementID = insertedIDByRow.get(preparedRow.resultIndex);
    if (measurementID) {
      insertedIDs.push(measurementID);
    }
  }

  return insertedIDs;
}

export interface RevalidationResult {
  errorCode: string;
  errorMessage: string;
}

export interface RevalidationOutcome {
  errors: RevalidationResult[];
  checkedCodes: string[];
}

interface FailedRowFields {
  Tag?: string | null;
  StemTag?: string | null;
  SpCode?: string | null;
  Quadrat?: string | null;
  X?: number | null;
  Y?: number | null;
  DBH?: number | null;
  HOM?: number | null;
  Date?: string | null;
  Codes?: string | null;
  Comments?: string | null;
}

const FIELD_LENGTH_LIMITS = {
  TreeTag: TREE_TAG_MAX_LENGTH,
  StemTag: STEM_TAG_MAX_LENGTH,
  SpeciesCode: 25,
  Quadrat: 255,
  Comments: 255,
  Codes: 255
} as const;

/**
 * Error codes that `revalidateEditedFailedRow` evaluates unconditionally on
 * every call, regardless of which fields are populated — so a prior
 * occurrence of any of these can always be resolved once it stops firing.
 * Codes NOT in this list (DUPLICATE_ENTRY, SQL_EXCEPTION,
 * INTERRUPTED_UPLOAD, MISSING_FIELD_LOCALX/LOCALY, FIELD_TOO_LONG, every
 * reference/system code the row validator cannot re-derive, and any
 * future/unknown code) are never auto-resolved by this helper — see issue
 * #307: resolving a code the validator never actually re-checked is what let
 * `Check if Ready` silently clear duplicates and interrupted-upload rows
 * without re-validating them.
 *
 * FIELD_TOO_LONG is deliberately excluded even though it IS re-derived below
 * (see the `errors.push` calls for it): this row checker measures length
 * with JS `String.length`, which counts UTF-16 code units, while the
 * stored-procedure ingestion rule that originally produced the stored error
 * uses SQL `LENGTH()`, which counts bytes. Multi-byte characters (e.g. an
 * 11-character accented tag is 11 JS code units but 22 SQL bytes) make the
 * two disagree, so this checker could wrongly report "fits" for a value that
 * ingestion would still reject. A fresh FIELD_TOO_LONG finding is still
 * reported when this checker's (code-unit) measurement itself trips, but a
 * *stored* FIELD_TOO_LONG can only be resolved by an explicit full
 * reingestion, which re-runs the authoritative byte-length check.
 */
const UNCONDITIONALLY_REVALIDATED_CODES: readonly string[] = [
  'MISSING_FIELD_TREETAG',
  'MISSING_FIELD_STEMTAG',
  'MISSING_FIELD_SPECIESCODE',
  'MISSING_FIELD_QUADRATNAME',
  'MISSING_FIELD_DATE',
  'NEGATIVE_DBH',
  'NEGATIVE_HOM',
  'MISSING_MEASUREMENT_DATA'
];

// Raw failed-row measurements are persisted in DECIMAL(12,6) columns. Keep
// runtime values inside that representable range so malformed API payloads
// cannot turn a rejected-row audit insert into a second database failure.

export function toFiniteNumber(value: unknown): number | null {
  const parsed = parseFiniteBase10Number(value);
  return parsed !== null && Math.abs(parsed) <= MAX_STORED_DECIMAL ? parsed : null;
}

/**
 * Validates edited failed-row field values against all ingestion checks
 * (mirrors the stored procedure's early validation and reference validation).
 * Returns ALL applicable errors, not just the first match.
 */
export async function revalidateEditedFailedRow(
  connectionManager: ConnectionManager,
  schema: string,
  censusID: number,
  fields: FailedRowFields,
  transactionID?: string
): Promise<RevalidationOutcome> {
  const errors: RevalidationResult[] = [];
  const checkedCodes = new Set<string>(UNCONDITIONALLY_REVALIDATED_CODES);
  const isEmpty = (v: string | null | undefined) => !v || String(v).trim() === '';

  // Field-presence checks (mirrors stored procedure early validation)
  if (isEmpty(fields.Tag)) {
    errors.push({ errorCode: 'MISSING_FIELD_TREETAG', errorMessage: INGESTION_ERROR_MESSAGES['MISSING_FIELD_TREETAG'] });
  }
  if (isEmpty(fields.StemTag)) {
    errors.push({ errorCode: 'MISSING_FIELD_STEMTAG', errorMessage: INGESTION_ERROR_MESSAGES['MISSING_FIELD_STEMTAG'] });
  }
  if (isEmpty(fields.SpCode)) {
    errors.push({ errorCode: 'MISSING_FIELD_SPECIESCODE', errorMessage: INGESTION_ERROR_MESSAGES['MISSING_FIELD_SPECIESCODE'] });
  }
  if (isEmpty(fields.Quadrat)) {
    errors.push({ errorCode: 'MISSING_FIELD_QUADRATNAME', errorMessage: INGESTION_ERROR_MESSAGES['MISSING_FIELD_QUADRATNAME'] });
  }
  if (!fields.Date) {
    errors.push({ errorCode: 'MISSING_FIELD_DATE', errorMessage: INGESTION_ERROR_MESSAGES['MISSING_FIELD_DATE'] });
  }

  // Field length checks (mirrors SP column-width validations)
  if (fields.Tag && String(fields.Tag).length > FIELD_LENGTH_LIMITS.TreeTag) {
    errors.push({ errorCode: 'FIELD_TOO_LONG', errorMessage: `TreeTag exceeds maximum length of ${FIELD_LENGTH_LIMITS.TreeTag} characters` });
  }
  if (fields.StemTag && String(fields.StemTag).length > FIELD_LENGTH_LIMITS.StemTag) {
    errors.push({ errorCode: 'FIELD_TOO_LONG', errorMessage: `StemTag exceeds maximum length of ${FIELD_LENGTH_LIMITS.StemTag} characters` });
  }
  if (fields.SpCode && String(fields.SpCode).length > FIELD_LENGTH_LIMITS.SpeciesCode) {
    errors.push({ errorCode: 'FIELD_TOO_LONG', errorMessage: `SpeciesCode exceeds maximum length of ${FIELD_LENGTH_LIMITS.SpeciesCode} characters` });
  }
  if (fields.Comments && String(fields.Comments).length > FIELD_LENGTH_LIMITS.Comments) {
    errors.push({ errorCode: 'FIELD_TOO_LONG', errorMessage: `Comments exceed maximum length of ${FIELD_LENGTH_LIMITS.Comments} characters` });
  }
  if (fields.Codes && String(fields.Codes).length > FIELD_LENGTH_LIMITS.Codes) {
    errors.push({ errorCode: 'FIELD_TOO_LONG', errorMessage: `Codes exceed maximum length of ${FIELD_LENGTH_LIMITS.Codes} characters` });
  }

  // Numeric range checks
  if (fields.DBH != null && Number(fields.DBH) < 0) {
    errors.push({ errorCode: 'NEGATIVE_DBH', errorMessage: INGESTION_ERROR_MESSAGES['NEGATIVE_DBH'] });
  }
  if (fields.HOM != null && Number(fields.HOM) < 0) {
    errors.push({ errorCode: 'NEGATIVE_HOM', errorMessage: INGESTION_ERROR_MESSAGES['NEGATIVE_HOM'] });
  }

  // Coordinate sign is deliberately NOT checked here. Negative LocalX/LocalY are valid at ingest
  // (a stem mapped just outside its quadrat) and are surfaced post-ingest by validation 8,
  // ValidateFindStemsOutsidePlots. Retaining the check here would make a legacy failed row
  // impossible to reingest under the current contract.

  // Missing measurement data (mirrors SP: DBH=0 AND HOM=0 AND no codes)
  const dbhEmpty = fields.DBH == null || Number(fields.DBH) === 0;
  const homEmpty = fields.HOM == null || Number(fields.HOM) === 0;
  const codesEmpty = !fields.Codes || String(fields.Codes).trim() === '';
  if (dbhEmpty && homEmpty && codesEmpty) {
    errors.push({ errorCode: 'MISSING_MEASUREMENT_DATA', errorMessage: INGESTION_ERROR_MESSAGES['MISSING_MEASUREMENT_DATA'] });
  }

  // Reference checks (require DB lookups, skip if field is empty since missing-field error already covers it)
  if (!isEmpty(fields.Quadrat)) {
    const plotIDQuery = safeFormatQuery(schema, 'SELECT PlotID FROM ??.census WHERE CensusID = ? LIMIT 1');
    const plotRows: any[] = await connectionManager.executeQuery(plotIDQuery, [censusID], transactionID);
    const plotID = plotRows?.[0]?.PlotID;
    if (plotID) {
      const quadratCheckSQL = safeFormatQuery(
        schema,
        'SELECT COUNT(*) as cnt FROM ??.quadrats WHERE LOWER(QuadratName) = LOWER(?) AND PlotID = ? AND IsActive = 1'
      );
      const quadratResult: any[] = await connectionManager.executeQuery(quadratCheckSQL, [String(fields.Quadrat).trim(), plotID], transactionID);
      const quadratCount = Number(quadratResult?.[0]?.cnt ?? 0);
      checkedCodes.add('INVALID_QUADRAT');
      checkedCodes.add('AMBIGUOUS_QUADRAT');
      if (quadratCount === 0) {
        errors.push({ errorCode: 'INVALID_QUADRAT', errorMessage: INGESTION_ERROR_MESSAGES['INVALID_QUADRAT'] });
      } else if (quadratCount > 1) {
        errors.push({ errorCode: 'AMBIGUOUS_QUADRAT', errorMessage: INGESTION_ERROR_MESSAGES['AMBIGUOUS_QUADRAT'] });
      }
    }
  }

  if (!isEmpty(fields.SpCode)) {
    const speciesCheckSQL = safeFormatQuery(schema, 'SELECT COUNT(*) as cnt FROM ??.species WHERE LOWER(SpeciesCode) = LOWER(?) AND IsActive = 1');
    const speciesResult: any[] = await connectionManager.executeQuery(speciesCheckSQL, [String(fields.SpCode).trim()], transactionID);
    const speciesCount = Number(speciesResult?.[0]?.cnt ?? 0);
    checkedCodes.add('INVALID_SPECIES');
    checkedCodes.add('AMBIGUOUS_SPECIES');
    if (speciesCount === 0) {
      errors.push({ errorCode: 'INVALID_SPECIES', errorMessage: INGESTION_ERROR_MESSAGES['INVALID_SPECIES'] });
    } else if (speciesCount > 1) {
      errors.push({ errorCode: 'AMBIGUOUS_SPECIES', errorMessage: INGESTION_ERROR_MESSAGES['AMBIGUOUS_SPECIES'] });
    }
  }

  // Cross-census hard-failure FINDINGS (not authoritative checks — see the
  // `checkedCodes` note below). This lookup mirrors the stored procedure's
  // intent (compare against the stem's prior-census record) but NOT its
  // authoritative contract: the real ingestion path matches on the same
  // PlotID plus the immediately previous *active* PlotCensusNumber
  // (frontend/db/sql/storedprocedures.sql:1873, 2363, 2497), while this query
  // only filters by `t.CensusID < censusID` ordered DESC, with no PlotID
  // constraint at all. A TreeTag+StemTag that happens to match in a
  // DIFFERENT plot's census history would be picked up here and could
  // produce a false "no mismatch"/"no drift" finding. For that reason this
  // block may still REPORT a fresh QUADRAT_MISMATCH/COORDINATE_DRIFT when it
  // genuinely finds one, but it must NEVER add either code to `checkedCodes`
  // — see issue #307 F4: only `refreshIngestionErrorsForMeasurement` codes
  // that were authoritatively re-verified may resolve a stored error, and
  // this lookup cannot make that guarantee. A stored QUADRAT_MISMATCH or
  // COORDINATE_DRIFT can therefore only be cleared by an explicit full
  // reingestion, which re-runs the stored procedure's real contract.
  if (!isEmpty(fields.Tag) && !isEmpty(fields.StemTag)) {
    const priorStemSQL = safeFormatQuery(
      schema,
      `SELECT q.QuadratName AS PrevQuadratName,
              s.LocalX AS PrevX,
              s.LocalY AS PrevY
       FROM ??.stems s
       INNER JOIN ??.trees t ON s.TreeID = t.TreeID AND s.CensusID = t.CensusID
       INNER JOIN ??.quadrats q ON s.QuadratID = q.QuadratID
       WHERE t.TreeTag = ?
         AND s.StemTag = ?
         AND t.CensusID < ?
         AND t.IsActive = 1
         AND s.IsActive = 1
       ORDER BY t.CensusID DESC
       LIMIT 1`
    );
    const priorStemRows: any[] = await connectionManager.executeQuery(
      priorStemSQL,
      [String(fields.Tag).trim(), String(fields.StemTag).trim(), censusID],
      transactionID
    );

    const priorStem = priorStemRows?.[0];
    if (priorStem) {
      const currentQuadrat = isEmpty(fields.Quadrat) ? null : String(fields.Quadrat).trim();
      const previousQuadrat = priorStem.PrevQuadratName ? String(priorStem.PrevQuadratName).trim() : null;

      // Finite-input guards: these still correctly gate whether a fresh
      // finding is even derivable (a missing quadrat or non-finite
      // coordinate on either side makes the comparison meaningless), but —
      // per F4 above — satisfying them no longer adds anything to
      // `checkedCodes`.
      if (currentQuadrat && previousQuadrat) {
        if (currentQuadrat !== previousQuadrat) {
          errors.push({ errorCode: 'QUADRAT_MISMATCH', errorMessage: INGESTION_ERROR_MESSAGES['QUADRAT_MISMATCH'] });
        } else {
          const currentX = toFiniteNumber(fields.X);
          const currentY = toFiniteNumber(fields.Y);
          const previousX = toFiniteNumber(priorStem.PrevX);
          const previousY = toFiniteNumber(priorStem.PrevY);

          if (currentX !== null && currentY !== null && previousX !== null && previousY !== null) {
            if (Math.hypot(currentX - previousX, currentY - previousY) > 10) {
              errors.push({ errorCode: 'COORDINATE_DRIFT', errorMessage: INGESTION_ERROR_MESSAGES['COORDINATE_DRIFT'] });
            }
          }
        }
      }
    }
  }

  return { errors, checkedCodes: Array.from(checkedCodes) };
}

/**
 * Re-checks one failed measurement's row-level ingestion errors and returns
 * the *effective* current set — retained (unperformed-check or
 * un-re-derivable) errors plus whatever the revalidation pass freshly found.
 *
 * `revalidateEditedFailedRow` produces two different things that must not be
 * confused:
 *   - FRESH FINDINGS (`errors`): best-effort row-level re-derivations,
 *     including ones (FIELD_TOO_LONG, QUADRAT_MISMATCH, COORDINATE_DRIFT)
 *     whose underlying lookup is known to be non-authoritative (see the
 *     comments at their call sites). These are always reported/upserted when
 *     they fire, so a brand-new occurrence is still surfaced immediately.
 *   - AUTHORITATIVE RESOLVABLE CHECKS (`checkedCodes`): the subset of codes
 *     this helper is willing to RESOLVE when they stop firing. A code only
 *     belongs here if the row checker can reproduce the real ingestion
 *     contract closely enough that "didn't fire this call" reliably means
 *     "no longer true" — see `UNCONDITIONALLY_REVALIDATED_CODES` and the
 *     conditional quadrat/species `checkedCodes.add(...)` calls. FIELD_TOO_LONG
 *     and the cross-census QUADRAT_MISMATCH/COORDINATE_DRIFT codes are
 *     deliberately EXCLUDED from `checkedCodes` even though they can be
 *     freshly found, because their row-level check cannot match the stored
 *     procedure's authoritative contract (byte-length vs. code-unit length;
 *     same-PlotID + prior-active-PlotCensusNumber vs. a PlotID-less
 *     `CensusID <` scan) — see issue #307 F3/F4.
 *
 * Only resolves a code if it is in `checkedCodes` for this call AND it did
 * not reappear in `freshErrors`. Everything else — DUPLICATE_ENTRY,
 * SQL_EXCEPTION, INTERRUPTED_UPLOAD, FIELD_TOO_LONG, QUADRAT_MISMATCH,
 * COORDINATE_DRIFT, any reference/system/unknown code, or a supported code
 * whose check was skipped because its input field was empty — stays
 * unresolved until an explicit full reingestion. Reading
 * `fetchUnresolvedMeasurementErrors` afterward
 * cannot revive anything already resolved; it only reports what is still
 * `IsResolved = FALSE`.
 */
export async function refreshIngestionErrorsForMeasurement(
  connectionManager: ConnectionManager,
  schema: string,
  measurementID: number,
  censusID: number,
  fields: FailedRowFields,
  transactionID?: string
): Promise<RevalidationResult[]> {
  await reconcileIngestionErrorsForMeasurement(connectionManager, schema, measurementID, censusID, fields, transactionID);
  return fetchUnresolvedMeasurementErrors(connectionManager, schema, measurementID, INGESTION_ERROR_SOURCE, transactionID);
}

/** The write half of `refreshIngestionErrorsForMeasurement`, for callers that do not read the unresolved errors back. */
export async function reconcileIngestionErrorsForMeasurement(
  connectionManager: ConnectionManager,
  schema: string,
  measurementID: number,
  censusID: number,
  fields: FailedRowFields,
  transactionID?: string
): Promise<void> {
  const { errors: freshErrors, checkedCodes } = await revalidateEditedFailedRow(connectionManager, schema, censusID, fields, transactionID);

  const freshCodes = new Set(freshErrors.map(error => error.errorCode));
  const codesToResolve = checkedCodes.filter(code => !freshCodes.has(code));

  await resolveCheckedMeasurementErrors(connectionManager, schema, measurementID, INGESTION_ERROR_SOURCE, codesToResolve, transactionID);
  await upsertMeasurementErrors(connectionManager, schema, measurementID, INGESTION_ERROR_SOURCE, freshErrors, transactionID);
}

export function buildFailedMeasurementsBaseQuery(schema: string): string {
  return `
    FROM ${schema}.coremeasurements cm
    JOIN ${schema}.census c ON c.CensusID = cm.CensusID
    WHERE cm.StemGUID IS NULL
      AND EXISTS (
        SELECT 1
        FROM ${schema}.measurement_error_log mel_exists
        JOIN ${schema}.measurement_errors me_exists ON me_exists.ErrorID = mel_exists.ErrorID
        WHERE mel_exists.MeasurementID = cm.CoreMeasurementID
          AND me_exists.ErrorSource = 'ingestion'
      )
  `;
}

export function buildFailedMeasurementsSelectQuery(schema: string): string {
  return `
    SELECT
      fm.FailedMeasurementID,
      fm.PlotID,
      fm.CensusID,
      fm.Tag,
      fm.StemTag,
      fm.SpCode,
      fm.Quadrat,
      fm.X,
      fm.Y,
      fm.DBH,
      fm.HOM,
      fm.Date,
      fm.Codes,
      fm.Comments,
      fm.Description,
      fm.OriginalFailureReasons,
      fm.CurrentFailureReasons,
      fm.LastValidatedAt,
      COALESCE(fm.CurrentFailureReasons, 'Ready for reingestion') AS FailureReasons,
      fm.FileID,
      fm.BatchID
    FROM (
      SELECT
        cm.CoreMeasurementID AS FailedMeasurementID,
        c.PlotID AS PlotID,
        cm.CensusID AS CensusID,
        cm.RawTreeTag AS Tag,
        cm.RawStemTag AS StemTag,
        cm.RawSpCode AS SpCode,
        cm.RawQuadrat AS Quadrat,
        cm.RawX AS X,
        cm.RawY AS Y,
        cm.MeasuredDBH AS DBH,
        cm.MeasuredHOM AS HOM,
        cm.MeasurementDate AS Date,
        cm.RawCodes AS Codes,
        cm.RawComments AS Comments,
        cm.Description AS Description,
        GROUP_CONCAT(DISTINCT me.ErrorMessage ORDER BY me.ErrorCode SEPARATOR '; ') AS OriginalFailureReasons,
        GROUP_CONCAT(DISTINCT CASE WHEN mel.IsResolved = FALSE THEN me.ErrorMessage END ORDER BY me.ErrorCode SEPARATOR '; ') AS CurrentFailureReasons,
        MAX(COALESCE(mel.ResolvedAt, mel.CreatedAt)) AS LastValidatedAt,
        cm.UploadFileID AS FileID,
        cm.UploadBatchID AS BatchID
      FROM ${schema}.coremeasurements cm
      JOIN ${schema}.census c ON c.CensusID = cm.CensusID
      JOIN ${schema}.measurement_error_log mel ON mel.MeasurementID = cm.CoreMeasurementID
      JOIN ${schema}.measurement_errors me ON me.ErrorID = mel.ErrorID AND me.ErrorSource = 'ingestion'
      WHERE cm.StemGUID IS NULL
      GROUP BY cm.CoreMeasurementID, c.PlotID, cm.CensusID, cm.RawTreeTag, cm.RawStemTag,
        cm.RawSpCode, cm.RawQuadrat, cm.RawX, cm.RawY, cm.MeasuredDBH, cm.MeasuredHOM,
        cm.MeasurementDate, cm.RawCodes, cm.RawComments, cm.Description,
        cm.UploadFileID, cm.UploadBatchID
    ) fm
  `;
}

export class ClearMeasurementNotFoundError extends Error {
  constructor(measurementID: number) {
    super(`measurement ${measurementID} is not an active row of this plot/census`);
    this.name = 'ClearMeasurementNotFoundError';
  }
}

export class FailedMeasurementNotClearableError extends Error {
  constructor(measurementID: number) {
    super(`measurement ${measurementID} failed ingestion (StemGUID IS NULL); correct and re-ingest it instead`);
    this.name = 'FailedMeasurementNotClearableError';
  }
}

/**
 * r3 (View Data R2): no clearable validation entry, so a Clear would only reset a passed or pending row, or a row
 * whose only flags are ingestion-stage codes (20, 21) that no validation run can recreate or clear.
 */
export class NothingToClearError extends Error {
  constructor(measurementID: number) {
    super(`measurement ${measurementID} has no clearable validation error and is not a marked-invalid row without a logged error`);
    this.name = 'NothingToClearError';
  }
}

/** `IsValidated + 0` of the BIT column for a row validation marked invalid. */
const IS_VALIDATED_FAILED = 0;

export interface ClearValidationErrorsInput {
  schema: string;
  plotID: number;
  censusID: number;
  measurementID: number;
  /** `unifiedchangelog.ChangedBy` for the audit row; the signed-in user, never a cookie. */
  changedBy: string;
}

interface RemovedValidationError {
  ErrorCode: string;
  ErrorMessage: string;
}

const COREMEASUREMENTS_TABLE_NAME = 'coremeasurements';

function readAffectedRows(result: unknown): number {
  const affectedRows =
    result !== null && typeof result === 'object' && 'affectedRows' in result ? Number((result as { affectedRows: unknown }).affectedRows) : Number.NaN;
  if (!Number.isSafeInteger(affectedRows) || affectedRows < 0) throw new Error(`DELETE returned no affected-row count: ${JSON.stringify(result)}`);
  return affectedRows;
}

async function countUnresolvedIngestionStageEntries(cm: ConnectionManager, input: ClearValidationErrorsInput, transactionID: string): Promise<number> {
  const rows = await cm.executeQuery(
    safeFormatQuery(
      input.schema,
      `SELECT COUNT(*) AS retainedCount
         FROM ??.measurement_error_log mel
         JOIN ??.measurement_errors me ON me.ErrorID = mel.ErrorID
        WHERE mel.MeasurementID = ? AND me.ErrorSource = ? AND me.ErrorCode IN (${buildInPlaceholders(INGESTION_STAGE_ERROR_CODES.length)})
          AND mel.IsResolved = FALSE`
    ),
    [input.measurementID, VALIDATION_ERROR_SOURCE, ...INGESTION_STAGE_ERROR_CODES],
    transactionID
  );
  if (!Array.isArray(rows) || rows.length === 0) throw new Error(`ingestion-stage entry count returned no row for measurement ${input.measurementID}`);
  return Number(rows[0].retainedCount);
}

/** With nothing deleted, only a marked-invalid row that logs no unresolved error at all is still worth resetting. */
async function assertIsTrueFallbackRow(cm: ConnectionManager, input: ClearValidationErrorsInput, isValidated: unknown, transactionID: string): Promise<void> {
  const markedInvalid = isValidated !== null && Number(isValidated) === IS_VALIDATED_FAILED;
  if (!markedInvalid || (await countUnresolvedIngestionStageEntries(cm, input, transactionID)) > 0) throw new NothingToClearError(input.measurementID);
}

async function readClearableValidationErrors(
  cm: ConnectionManager,
  input: ClearValidationErrorsInput,
  transactionID: string
): Promise<RemovedValidationError[]> {
  const rows = await cm.executeQuery(
    safeFormatQuery(
      input.schema,
      `SELECT me.ErrorCode AS ErrorCode, me.ErrorMessage AS ErrorMessage
         FROM ??.measurement_error_log mel
         JOIN ??.measurement_errors me ON me.ErrorID = mel.ErrorID
        WHERE mel.MeasurementID = ? AND me.ErrorSource = ? AND me.ErrorCode NOT IN (${buildInPlaceholders(INGESTION_STAGE_ERROR_CODES.length)})
          AND mel.IsResolved = FALSE
        ORDER BY me.ErrorCode ASC`
    ),
    [input.measurementID, VALIDATION_ERROR_SOURCE, ...INGESTION_STAGE_ERROR_CODES],
    transactionID
  );
  if (!Array.isArray(rows)) throw new Error(`validation error read returned no row set for measurement ${input.measurementID}`);
  return rows.map(row => ({ ErrorCode: String(row.ErrorCode), ErrorMessage: String(row.ErrorMessage) }));
}

async function recordClearInChangelog(
  cm: ConnectionManager,
  input: ClearValidationErrorsInput,
  transactionID: string,
  previousIsValidated: unknown,
  removedErrors: RemovedValidationError[]
): Promise<void> {
  await recordMutation({
    tx: toTxExecutor(cm, transactionID),
    schema: input.schema,
    tableName: COREMEASUREMENTS_TABLE_NAME,
    recordID: input.measurementID,
    operation: ChangelogOperation.UPDATE,
    oldRowState: { IsValidated: previousIsValidated === null ? null : Number(previousIsValidated), ValidationErrors: removedErrors },
    newRowState: { IsValidated: null },
    changedBy: input.changedBy,
    plotID: input.plotID,
    censusID: input.censusID
  });
}

/**
 * Inside the caller's transaction: locks the row, refuses a failed or out-of-scope row, deletes its unresolved
 * validation-source log entries except the ingestion-stage codes (20, 21), which no validation run can recreate, and
 * sets IsValidated = NULL so the next validation run checks it again. A row with nothing deleted is reset only when it
 * is marked invalid and has no unresolved ingestion-stage entry either (the true fallback row); otherwise
 * NothingToClearError, and the caller rolls back. Last, it writes one unifiedchangelog row, scoped by the request and
 * attributed to input.changedBy, holding the previous IsValidated and the removed errors; the connection logger skips
 * the reset, so this row is the only record. The caller rebuilds the stored views on the same transaction before committing.
 */
export async function clearUnresolvedValidationErrors(
  cm: ConnectionManager,
  input: ClearValidationErrorsInput,
  transactionID: string
): Promise<{ clearedErrorCount: number }> {
  const rows = await cm.executeQuery(
    safeFormatQuery(
      input.schema,
      `SELECT cm.CoreMeasurementID, cm.StemGUID, cm.IsValidated + 0 AS isValidated
         FROM ??.coremeasurements cm
         JOIN ??.census c ON c.CensusID = cm.CensusID
        WHERE cm.CoreMeasurementID = ? AND cm.CensusID = ? AND c.PlotID = ? AND cm.IsActive = 1
        FOR UPDATE`
    ),
    [input.measurementID, input.censusID, input.plotID],
    transactionID
  );
  if (!Array.isArray(rows) || rows.length === 0) throw new ClearMeasurementNotFoundError(input.measurementID);
  if (rows[0].StemGUID === null) throw new FailedMeasurementNotClearableError(input.measurementID);

  const removedErrors = await readClearableValidationErrors(cm, input, transactionID);
  const deleted = await cm.executeQuery(
    safeFormatQuery(
      input.schema,
      `DELETE mel
         FROM ??.measurement_error_log mel
         JOIN ??.measurement_errors me ON me.ErrorID = mel.ErrorID
        WHERE mel.MeasurementID = ? AND me.ErrorSource = ? AND me.ErrorCode NOT IN (${buildInPlaceholders(INGESTION_STAGE_ERROR_CODES.length)})
          AND mel.IsResolved = FALSE`
    ),
    [input.measurementID, VALIDATION_ERROR_SOURCE, ...INGESTION_STAGE_ERROR_CODES],
    transactionID
  );
  const clearedErrorCount = readAffectedRows(deleted);
  if (clearedErrorCount === 0) await assertIsTrueFallbackRow(cm, input, rows[0].isValidated, transactionID);
  await cm.executeQuery(
    safeFormatQuery(input.schema, '/* skip_changelog */ UPDATE ??.coremeasurements SET IsValidated = NULL WHERE CoreMeasurementID = ?'),
    [input.measurementID],
    transactionID
  );
  await recordClearInChangelog(cm, input, transactionID, rows[0].isValidated, removedErrors);
  return { clearedErrorCount };
}
