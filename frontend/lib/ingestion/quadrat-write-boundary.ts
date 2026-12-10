import ailogger from '@/ailogger';
import type ConnectionManager from '@/lib/db/connectionmanager';
import { safeFormatQuery } from '@/lib/db/sqlsecurity';
import type { FileRow, FileRowSet } from '@/config/macros/formdetails';
import { UploadMode } from '@/config/uploadmodes';
import { FORM_DIMENSION_LABELS, fractionalQuadratDimensionError, toEchoPreview } from './quadrat-dimension-validation';
import { buildDivergentQuadratUploadError, quadratRevisionAppendsDivergentSet } from './quadrat-upload-guards';
import {
  acknowledgmentCoversLayout,
  isBlankQuadratPaddingRow,
  parseRequiredNumber,
  summarizeQuadratOverlaps,
  toQuadratGeometry,
  validateQuadratCollectionDetailed,
  type QuadratCollectionIssue,
  type QuadratOverlapSummary
} from '@/lib/provisioning/quadrat-collection-validation';
import type { QuadratCsvRow } from '@/lib/provisioning/types';
import { collectQuadratBoundsIssues } from '@/lib/provisioning/geometry';
import { MAX_GENERATED_QUADRATS } from '@/lib/provisioning/grid-generator';
import { BULKCRUD_REJECTION_MESSAGES } from '@/lib/bulkcrud/required-context';
import { QUADRAT_OVERLAP_WARNING_CHANGELOG_TABLE } from '@/config/changelogdecode';
import { ChangelogOperation, recordMutation } from '@/lib/changelog/record-mutation';
import type { TxExecutor } from '@/lib/db/connectionmanager';
import { claimReferenceTableReplacement, recordReferenceTableReplacement } from '@/lib/uploads/upload-session-replacement-marker';
import { UploadRefusedError } from '@/lib/uploads/upload-refused-error';

const MAX_LISTED_ISSUES = 20;

/** Characters of a quadrat name or a fractional size that a manual-entry refusal repeats. */
export const MANUAL_QUADRAT_ECHO_PREVIEW_LENGTH = 40;
const MANUAL_QUADRAT_CELLS = ['quadrat', 'startx', 'starty', 'dimx', 'dimy', 'area', 'quadratshape'] as const;
const MANUAL_ENTRY_OVERLAP_SOURCE = 'manual-entry';

export interface QuadratWriteResult {
  insertedCount: number;
  updatedCount: number;
  skippedCount: number;
  acknowledgedOverlapSummaries?: QuadratOverlapSummary[];
}

export class QuadratGeometryValidationError extends Error {}

export class QuadratOverlapAcknowledgmentRequiredError extends Error {
  constructor(
    message: string,
    readonly overlapSummary: QuadratOverlapSummary
  ) {
    super(message);
    this.name = 'QuadratOverlapAcknowledgmentRequiredError';
  }
}

function toNullableNumber(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function coerceGeometryField(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return String(value);
}

function normalizeOptionalString(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const normalized = String(value).trim();
  return normalized === '' ? null : normalized;
}

function normalizeRequiredString(value: unknown): string {
  return String(value ?? '').trim();
}

function truncateAndJoin(items: string[], separator: string, maxItems: number = MAX_LISTED_ISSUES): string {
  const truncatedItems = items.slice(0, maxItems);
  const remainingCount = items.length - truncatedItems.length;
  return truncatedItems.join(separator) + (remainingCount > 0 ? `${separator}...and ${remainingCount} more` : '');
}

function formatBlockedValues(values: string[], maxValues: number = MAX_LISTED_ISSUES): string {
  const uniqueValues = Array.from(new Set(values.map(value => String(value ?? '').trim()).filter(Boolean))).sort((left, right) => left.localeCompare(right));
  return truncateAndJoin(uniqueValues, ', ', maxValues);
}

function formatGeometryMessages(messages: string[]): string {
  return `Quadrat geometry validation failed: ${truncateAndJoin(messages, ' ')}`;
}

function formatGeometryIssues(issues: QuadratCollectionIssue[]): string {
  return formatGeometryMessages(issues.map(issue => issue.message));
}

export interface PlotBounds {
  dimensionX: number;
  dimensionY: number;
}

export interface ManualQuadratRow {
  rowID: string;
  /** Position in the submission, counted from 1. */
  rowNumber: number;
  quadratName: string;
  startX: number;
  startY: number;
  dimensionX: number;
  dimensionY: number;
  area: number | null;
  quadratShape: string | null;
}

export interface ParsedManualQuadratRows {
  usableRows: ManualQuadratRow[];
  unusableRowMessages: string[];
}

export class PlotNotFoundError extends Error {}

interface StoredQuadratRow {
  QuadratID: unknown;
  QuadratName: unknown;
  StartX: unknown;
  StartY: unknown;
  DimensionX: unknown;
  DimensionY: unknown;
}

function isManualQuadratCellValue(value: unknown): boolean {
  return value === undefined || value === null || typeof value === 'string' || typeof value === 'number';
}

function toNamePreview(quadratName: string): string {
  return toEchoPreview(quadratName, MANUAL_QUADRAT_ECHO_PREVIEW_LENGTH);
}

/** One verdict per row: the parsed row, or the sentence that says why it cannot be saved. */
function parseManualQuadratRow(rowID: string, rowNumber: number, candidate: unknown): ManualQuadratRow | string {
  if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) return `Row ${rowNumber} is not a set of cells.`;
  const cells = candidate as Record<string, unknown>;
  if (MANUAL_QUADRAT_CELLS.some(cell => !isManualQuadratCellValue(cells[cell]))) {
    return `Row ${rowNumber}: a cell holds a value that is neither text nor a number.`;
  }
  const quadratName = normalizeRequiredString(cells.quadrat);
  if (!quadratName) return `Row ${rowNumber} has no quadrat name.`;

  const namePreview = toNamePreview(quadratName);
  const fractionalSizeError = fractionalQuadratDimensionError(
    namePreview,
    { dimx: cells.dimx, dimy: cells.dimy },
    FORM_DIMENSION_LABELS,
    MANUAL_QUADRAT_ECHO_PREVIEW_LENGTH
  );
  if (fractionalSizeError) return `Row ${rowNumber}: ${fractionalSizeError}`;

  const geometry = toQuadratGeometry({ quadrat: quadratName, startx: cells.startx, starty: cells.starty, dimx: cells.dimx, dimy: cells.dimy });
  if (!geometry) return `Row ${rowNumber}: Quadrat "${namePreview}": Start X, Start Y, Dimension X and Dimension Y must each be a number.`;
  if (geometry.dimensionX <= 0 || geometry.dimensionY <= 0) {
    return `Row ${rowNumber}: Quadrat "${namePreview}": Dimension X and Dimension Y must be greater than zero.`;
  }

  const areaIsBlank = normalizeOptionalString(cells.area) === null;
  const area = areaIsBlank ? null : parseRequiredNumber(cells.area);
  if (!areaIsBlank && area === null) return `Row ${rowNumber}: Quadrat "${namePreview}": Area must be a number.`;

  return {
    rowID,
    rowNumber,
    quadratName,
    startX: geometry.startX,
    startY: geometry.startY,
    dimensionX: geometry.dimensionX,
    dimensionY: geometry.dimensionY,
    area,
    quadratShape: normalizeOptionalString(cells.quadratshape)
  };
}

/** Parses manual-entry quadrat rows once, in the order sent. Reads no database. */
export function parseManualQuadratRows(rows: FileRowSet): ParsedManualQuadratRows {
  const parsed: ParsedManualQuadratRows = { usableRows: [], unusableRowMessages: [] };
  Object.entries(rows as Record<string, unknown>).forEach(([rowID, candidate], index) => {
    const verdict = parseManualQuadratRow(rowID, index + 1, candidate);
    if (typeof verdict === 'string') parsed.unusableRowMessages.push(verdict);
    else parsed.usableRows.push(verdict);
  });
  return parsed;
}

/** The cells handed to the row writer: exactly the values that were checked. */
export function toManualQuadratFileRow(row: ManualQuadratRow): FileRow {
  return {
    quadrat: row.quadratName,
    startx: String(row.startX),
    starty: String(row.startY),
    dimx: String(row.dimensionX),
    dimy: String(row.dimensionY),
    area: row.area === null ? null : String(row.area),
    quadratshape: row.quadratShape
  };
}

export function describeQuadratsOutsidePlot(rows: ManualQuadratRow[], plotBounds: PlotBounds | null): string[] {
  if (!plotBounds) return [];
  return collectQuadratBoundsIssues(rows, plotBounds).map(issue => {
    const row = rows[issue.rowIndex];
    return `Row ${row.rowNumber}: Quadrat "${toNamePreview(row.quadratName)}" does not fit inside the plot (${plotBounds.dimensionX} by ${plotBounds.dimensionY}, measured from its south-west corner).`;
  });
}

export function describeUnusableManualQuadratRows(messages: string[]): string {
  return `Nothing was saved. ${messages.join(' ')}`;
}

export function describeTooManyManualQuadratRows(rowCount: number): string {
  return `This submission has ${rowCount} quadrat rows; the most allowed in one Finalize is ${MAX_GENERATED_QUADRATS}. Nothing was saved.`;
}

/** A plot's recorded size, or null when either dimension is missing, zero or negative: bounds checks are then skipped. */
export function toUsablePlotBounds(plotRow: { DimensionX?: unknown; DimensionY?: unknown } | undefined): PlotBounds | null {
  const dimensionX = toNullableNumber(plotRow?.DimensionX);
  const dimensionY = toNullableNumber(plotRow?.DimensionY);
  const isUsable = !!plotRow && dimensionX !== null && dimensionY !== null && dimensionX > 0 && dimensionY > 0;
  return isUsable ? { dimensionX, dimensionY } : null;
}

export async function writeQuadratUpload(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number | undefined,
  rows: FileRow[],
  uploadMode: UploadMode,
  overlapAcknowledgment: unknown,
  coordinateReferenceCorner: unknown,
  uploadSessionID: string | null,
  transactionID: string
): Promise<QuadratWriteResult> {
  if (!plotID) {
    throw new Error('PlotID is required for quadrat uploads');
  }
  const declaredCorner = normalizeOptionalString(coordinateReferenceCorner);
  if (declaredCorner !== null && declaredCorner.toUpperCase() !== 'SW') {
    // A stale client declaring a non-SW corner expects the server to shift coordinates.
    // Silently stripping the declaration would store every quadrat at the wrong location,
    // and bounds validation cannot catch it when the shifted coordinates still fit the plot.
    throw new QuadratGeometryValidationError(
      `coordinateReferenceCorner "${declaredCorner}" is not supported: quadrat start coordinates must be the south-west (SW) corner. ` +
        `Convert the coordinates to south-west origin and re-upload without a reference corner.`
    );
  }
  if (rows.length === 0) {
    throw new QuadratGeometryValidationError('Quadrat upload must contain at least one row.');
  }
  let insertedCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;

  const rowConversionFailures: string[] = [];
  const incomingGeometry: QuadratCsvRow[] = [];
  rows.forEach((row, index) => {
    const quadratName = normalizeRequiredString(row.quadrat);
    if (!quadratName) {
      if (isBlankQuadratPaddingRow(row)) {
        skippedCount += 1;
        return;
      }
      rowConversionFailures.push(`Quadrat upload row ${index + 1} has a missing or blank QuadratName.`);
      return;
    }

    const fractionalDimensionError = fractionalQuadratDimensionError(quadratName, { dimx: row.dimx, dimy: row.dimy });
    if (fractionalDimensionError) {
      rowConversionFailures.push(`Quadrat upload row ${index + 1}: ${fractionalDimensionError}`);
      return;
    }

    const geometry = toQuadratGeometry({
      quadrat: quadratName,
      startx: coerceGeometryField(row.startx),
      starty: coerceGeometryField(row.starty),
      dimx: coerceGeometryField(row.dimx),
      dimy: coerceGeometryField(row.dimy)
    });
    if (!geometry) {
      rowConversionFailures.push(
        `Quadrat upload row ${index + 1} (QuadratName "${quadratName}") has missing, blank, or non-numeric ` +
          `geometry (startx/starty/dimx/dimy). Fix the file and re-upload.`
      );
      return;
    }
    incomingGeometry.push(geometry);
  });

  if (rowConversionFailures.length > 0) {
    throw new QuadratGeometryValidationError(`Quadrat upload has unusable rows: ${truncateAndJoin(rowConversionFailures, ' ')}`);
  }
  if (incomingGeometry.length > MAX_GENERATED_QUADRATS) {
    throw new QuadratGeometryValidationError(
      `Quadrat upload contains ${incomingGeometry.length} usable rows; maximum allowed per request is ${MAX_GENERATED_QUADRATS}.`
    );
  }
  if (incomingGeometry.length === 0) {
    throw new QuadratGeometryValidationError(`Quadrat upload contains no usable rows (${skippedCount} blank row(s) skipped).`);
  }

  const plotBoundsSQL = safeFormatQuery(schema, `SELECT DimensionX, DimensionY FROM ??.plots WHERE PlotID = ? LIMIT 1`);
  const plotBoundsResult = await connectionManager.executeQuery(plotBoundsSQL, [plotID], transactionID);
  const plotBoundsRow = Array.isArray(plotBoundsResult) ? plotBoundsResult[0] : undefined;
  const plotBounds = toUsablePlotBounds(plotBoundsRow);
  if (!plotBounds) {
    ailogger.warn(
      `Plot ${plotID} has no valid DimensionX/DimensionY on record; quadrat plot-bounds checks are skipped for this upload. ` +
        `Overlap and duplicate-name validation still applies. Record the plot dimensions to restore full validation.`
    );
  }

  const acknowledgedOverlapSummaries: QuadratOverlapSummary[] = [];
  const requireOverlapAcknowledgment = (overlapSummary: QuadratOverlapSummary | null) => {
    if (!overlapSummary) return;
    if (!acknowledgmentCoversLayout(overlapAcknowledgment, overlapSummary.layoutSignature)) {
      const pairMessages = overlapSummary.pairs.map(pair => pair.message);
      const truncationNotice = overlapSummary.truncated
        ? ` At least ${overlapSummary.minimumPairCount} pairs overlap; the response includes a ${overlapSummary.reportedPairCount}-pair sample.`
        : '';
      throw new QuadratOverlapAcknowledgmentRequiredError(
        `Quadrat footprints overlap: ${truncateAndJoin(pairMessages, ' ')}${truncationNotice} ` +
          `If these overlaps reflect field measurements, review and confirm the overlap acknowledgment, then re-submit.`,
        overlapSummary
      );
    }
    acknowledgedOverlapSummaries.push(overlapSummary);
  };

  // A clean re-upload replaces the plot's quadrats once per upload session (#472). A later
  // file of that session, like a revisions upload, lands on a layout that already has rows:
  // it is validated against the combined layout and matched by name.
  const replacesExistingRows = await claimReferenceTableReplacement(connectionManager, schema, uploadMode, uploadSessionID, transactionID);
  const rowsMayAlreadyExist = !replacesExistingRows;

  if (replacesExistingRows) {
    const cleanValidation = validateQuadratCollectionDetailed(incomingGeometry, plotBounds);
    if (cleanValidation.fatalIssues.length > 0) {
      throw new QuadratGeometryValidationError(formatGeometryIssues(cleanValidation.fatalIssues));
    }
    requireOverlapAcknowledgment(cleanValidation.overlapSummary);

    const blockingQuadratSQL = safeFormatQuery(
      schema,
      `SELECT q.QuadratID, q.QuadratName
       FROM ??.quadrats q
       WHERE q.PlotID = ?
         AND q.IsActive = 1
         AND EXISTS (
           SELECT 1
           FROM ??.stems s
           WHERE s.QuadratID = q.QuadratID
             AND s.IsActive = 1
         )
       ORDER BY q.QuadratName`
    );
    const blockingQuadratRows = await connectionManager.executeQuery(blockingQuadratSQL, [plotID], transactionID);
    const blockingQuadrats = Array.isArray(blockingQuadratRows) ? blockingQuadratRows : [];
    const blockingQuadratNames = blockingQuadrats.map((row: any) => {
      const quadratName = String(row.QuadratName ?? '').trim();
      return quadratName || `(unnamed QuadratID ${row.QuadratID})`;
    });

    if (blockingQuadrats.length > 0) {
      throw new UploadRefusedError(
        `Clean re-upload refused: active quadrat rows in plot ${plotID} are already referenced ` +
          `by stems for the following QuadratName value(s): ${formatBlockedValues(blockingQuadratNames)}. ` +
          `Deleting quadrats would cascade-delete stems and downstream measurements even if the same names appear in the upload. ` +
          `Use Revisions Upload instead.`
      );
    }

    const deleteSQL = safeFormatQuery(schema, `DELETE FROM ??.quadrats WHERE PlotID = ? AND IsActive = 1`);
    await connectionManager.executeQuery(deleteSQL, [plotID], transactionID);
  }

  if (rowsMayAlreadyExist) {
    const existingQuadratsSQL = safeFormatQuery(
      schema,
      `SELECT QuadratID, QuadratName, StartX, StartY, DimensionX, DimensionY FROM ??.quadrats WHERE PlotID = ? AND IsActive = 1`
    );
    const existingQuadratRows = await connectionManager.executeQuery(existingQuadratsSQL, [plotID], transactionID);
    const existingQuadratList: any[] = Array.isArray(existingQuadratRows) ? existingQuadratRows : [];

    const existingActiveNames = existingQuadratList.map(row => String(row.QuadratName ?? ''));
    const incomingNames = rows.map(row => normalizeRequiredString(row.quadrat)).filter(Boolean);
    // The placeholder-grid guard protects revisions only: in a clean session the existing rows
    // were written by this session's earlier files, not by grid provisioning.
    if (uploadMode === UploadMode.REVISIONS && quadratRevisionAppendsDivergentSet(existingActiveNames, incomingNames)) {
      throw new UploadRefusedError(buildDivergentQuadratUploadError(plotID, existingActiveNames, incomingNames.length));
    }

    const incomingNamesLower = new Set(incomingGeometry.map(row => row.quadratName.toLowerCase()));
    const carryOverExisting: QuadratCsvRow[] = [];
    const unvalidatableExistingNames: string[] = [];
    for (const existingRow of existingQuadratList) {
      const storedName = String(existingRow.QuadratName ?? '').trim();
      if (storedName && incomingNamesLower.has(storedName.toLowerCase())) continue;

      const displayName = storedName || `(unnamed QuadratID ${existingRow.QuadratID})`;
      const geometry = toQuadratGeometry({
        quadrat: displayName,
        startx: coerceGeometryField(existingRow.StartX),
        starty: coerceGeometryField(existingRow.StartY),
        dimx: coerceGeometryField(existingRow.DimensionX),
        dimy: coerceGeometryField(existingRow.DimensionY)
      });
      if (!geometry) {
        unvalidatableExistingNames.push(displayName);
        continue;
      }
      carryOverExisting.push(geometry);
    }
    if (unvalidatableExistingNames.length > 0) {
      ailogger.warn(
        `Plot ${plotID} has ${unvalidatableExistingNames.length} existing active quadrat(s) with malformed stored geometry; ` +
          `they were excluded from revision geometry validation: ${truncateAndJoin(unvalidatableExistingNames, ', ')}. ` +
          `Re-upload those quadrats with valid geometry to restore full validation.`
      );
    }

    const prospectiveLayout = [...carryOverExisting, ...incomingGeometry];
    if (prospectiveLayout.length > MAX_GENERATED_QUADRATS) {
      throw new QuadratGeometryValidationError(
        `Prospective quadrat layout contains ${prospectiveLayout.length} rows; maximum allowed per plot is ${MAX_GENERATED_QUADRATS}.`
      );
    }

    const incomingStartIndex = carryOverExisting.length;
    const revisionFatalIssues = validateQuadratCollectionDetailed(prospectiveLayout, plotBounds).fatalIssues;
    const preExistingIssues = revisionFatalIssues.filter(issue => issue.rowIndex < incomingStartIndex);
    const introducedIssues = revisionFatalIssues.filter(issue => issue.rowIndex >= incomingStartIndex);
    if (preExistingIssues.length > 0) {
      ailogger.warn(
        `Plot ${plotID} has pre-existing quadrat layout defects not caused by this upload: ` +
          `${truncateAndJoin(
            preExistingIssues.map(issue => issue.message),
            ' '
          )}`
      );
    }
    const preExistingOverlapSummary = summarizeQuadratOverlaps(carryOverExisting);
    if (preExistingOverlapSummary) {
      ailogger.warn(
        `Plot ${plotID} has pre-existing quadrat layout defects not caused by this upload: ` +
          `${truncateAndJoin(
            preExistingOverlapSummary.pairs.map(pair => pair.message),
            ' '
          )}`
      );
    }

    const incomingRowSet = new Set<QuadratCsvRow>(incomingGeometry);
    const sweepableLayout = prospectiveLayout.filter(row => row.dimensionX > 0 && row.dimensionY > 0);
    const introducedOverlapSummary = summarizeQuadratOverlaps(sweepableLayout, (a, b) => incomingRowSet.has(a) || incomingRowSet.has(b));

    const fatalIntroducedMessages = new Set<string>(introducedIssues.map(issue => issue.message));
    if (fatalIntroducedMessages.size > 0) {
      throw new QuadratGeometryValidationError(formatGeometryMessages([...fatalIntroducedMessages]));
    }
    requireOverlapAcknowledgment(introducedOverlapSummary);
  }

  const geometryByName = new Map<string, QuadratCsvRow>();
  for (const row of incomingGeometry) {
    geometryByName.set(row.quadratName.toLowerCase(), row);
  }

  for (const row of rows) {
    const quadratName = normalizeRequiredString(row.quadrat);
    if (!quadratName) continue;
    const geometry = geometryByName.get(quadratName.toLowerCase());
    if (!geometry) {
      throw new QuadratGeometryValidationError(`Internal error: no validated geometry resolved for quadrat "${quadratName}".`);
    }

    const payload = {
      StartX: geometry.startX,
      StartY: geometry.startY,
      DimensionX: geometry.dimensionX,
      DimensionY: geometry.dimensionY,
      Area: row.area,
      QuadratShape: normalizeOptionalString(row.quadratshape)
    };

    if (rowsMayAlreadyExist) {
      const existingSQL = safeFormatQuery(
        schema,
        `SELECT QuadratID FROM ??.quadrats WHERE PlotID = ? AND LOWER(QuadratName) = LOWER(?) AND IsActive = 1 LIMIT 1`
      );
      const existingRows = await connectionManager.executeQuery(existingSQL, [plotID, quadratName], transactionID);
      if (existingRows.length > 0) {
        const updateSQL = safeFormatQuery(
          schema,
          `UPDATE ??.quadrats
           SET QuadratName = ?, StartX = ?, StartY = ?, DimensionX = ?, DimensionY = ?, Area = ?, QuadratShape = ?, DeletedAt = NULL
           WHERE QuadratID = ?`
        );
        await connectionManager.executeQuery(
          updateSQL,
          [quadratName, payload.StartX, payload.StartY, payload.DimensionX, payload.DimensionY, payload.Area, payload.QuadratShape, existingRows[0].QuadratID],
          transactionID
        );
        updatedCount += 1;
        continue;
      }
    }

    const insertSQL = safeFormatQuery(
      schema,
      `INSERT INTO ??.quadrats
       (PlotID, QuadratName, StartX, StartY, DimensionX, DimensionY, Area, QuadratShape, IsActive, DeletedAt)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, NULL)`
    );
    await connectionManager.executeQuery(
      insertSQL,
      [plotID, quadratName, payload.StartX, payload.StartY, payload.DimensionX, payload.DimensionY, payload.Area, payload.QuadratShape],
      transactionID
    );
    insertedCount += 1;
  }

  if (replacesExistingRows) {
    await recordReferenceTableReplacement(connectionManager, schema, uploadSessionID, transactionID);
  }

  return {
    insertedCount,
    updatedCount,
    skippedCount,
    ...(acknowledgedOverlapSummaries.length > 0 ? { acknowledgedOverlapSummaries } : {})
  };
}

/**
 * First statement of a manual quadrat Finalize. The row lock makes a second manual Finalize for the plot wait,
 * so its later layout read sees this one's quadrats. InnoDB releases it with the transaction.
 */
export async function lockPlotForManualQuadratEntry(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  transactionID: string
): Promise<PlotBounds | null> {
  const lockPlotSQL = safeFormatQuery(schema, `SELECT DimensionX, DimensionY FROM ??.plots WHERE PlotID = ? FOR UPDATE`);
  const plotRows = await connectionManager.executeQuery(lockPlotSQL, [plotID], transactionID);
  const plotRow = Array.isArray(plotRows) ? plotRows[0] : undefined;
  if (!plotRow) throw new PlotNotFoundError(BULKCRUD_REJECTION_MESSAGES.plotNotFound);

  const plotBounds = toUsablePlotBounds(plotRow);
  if (!plotBounds) {
    ailogger.warn(
      `Plot ${plotID} has no valid DimensionX/DimensionY on record; quadrat plot-bounds checks are skipped for this manual entry. ` +
        `Record the plot dimensions to restore full validation.`
    );
  }
  return plotBounds;
}

export async function summarizeOverlapsIntroducedByQuadrats(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  insertedQuadratNames: string[],
  transactionID: string
): Promise<QuadratOverlapSummary | null> {
  const activeQuadratsSQL = safeFormatQuery(
    schema,
    `SELECT QuadratID, QuadratName, StartX, StartY, DimensionX, DimensionY FROM ??.quadrats WHERE PlotID = ? AND IsActive = 1`
  );
  const activeQuadratRows = await connectionManager.executeQuery(activeQuadratsSQL, [plotID], transactionID);
  const storedQuadrats: StoredQuadratRow[] = Array.isArray(activeQuadratRows) ? activeQuadratRows : [];
  if (storedQuadrats.length > MAX_GENERATED_QUADRATS) {
    throw new QuadratGeometryValidationError(
      `The plot would hold ${storedQuadrats.length} quadrats; the most allowed in one plot is ${MAX_GENERATED_QUADRATS}. Nothing was saved.`
    );
  }

  const insertedNamesLower = new Set(insertedQuadratNames.map(name => name.toLowerCase()));
  const layout: QuadratCsvRow[] = [];
  const insertedGeometry = new Set<QuadratCsvRow>();
  const unvalidatableNames: string[] = [];
  for (const storedQuadrat of storedQuadrats) {
    const storedName = String(storedQuadrat.QuadratName ?? '').trim();
    const displayName = storedName || `(unnamed QuadratID ${storedQuadrat.QuadratID})`;
    const geometry = toQuadratGeometry({
      quadrat: displayName,
      startx: coerceGeometryField(storedQuadrat.StartX),
      starty: coerceGeometryField(storedQuadrat.StartY),
      dimx: coerceGeometryField(storedQuadrat.DimensionX),
      dimy: coerceGeometryField(storedQuadrat.DimensionY)
    });
    if (!geometry) {
      unvalidatableNames.push(displayName);
      continue;
    }
    if (geometry.dimensionX <= 0 || geometry.dimensionY <= 0) continue;
    layout.push(geometry);
    if (storedName && insertedNamesLower.has(storedName.toLowerCase())) insertedGeometry.add(geometry);
  }
  if (unvalidatableNames.length > 0) {
    ailogger.warn(
      `Plot ${plotID} has ${unvalidatableNames.length} existing active quadrat(s) with malformed stored geometry; ` +
        `they were excluded from manual entry overlap checks: ${truncateAndJoin(unvalidatableNames, ', ')}. ` +
        `Re-upload those quadrats with valid geometry to restore full validation.`
    );
  }

  return summarizeQuadratOverlaps(layout, (first, second) => insertedGeometry.has(first) || insertedGeometry.has(second));
}

/** One audit row for the overlaps a manual Finalize saved. Throws ChangelogWriteError, which must roll the Finalize back. */
export async function recordManualQuadratOverlapWarning(
  tx: Pick<TxExecutor, 'query'>,
  schema: string,
  plotID: number,
  changedBy: string,
  overlapSummary: QuadratOverlapSummary
): Promise<void> {
  await recordMutation({
    tx,
    schema,
    tableName: QUADRAT_OVERLAP_WARNING_CHANGELOG_TABLE,
    recordID: overlapSummary.layoutSignature,
    operation: ChangelogOperation.INSERT,
    newRowState: { source: MANUAL_ENTRY_OVERLAP_SOURCE, enteredBy: changedBy, summaries: [overlapSummary] },
    changedBy,
    plotID,
    censusID: null
  });
}
