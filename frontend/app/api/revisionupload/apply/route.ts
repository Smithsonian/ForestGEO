import { ChangelogWriteError } from '@/lib/changelog/record-mutation';
import { NextRequest, NextResponse } from 'next/server';
import { auth } from '@/auth';
import ConnectionManager from '@/lib/db/connectionmanager';
import { isValidSchema, safeFormatQuery } from '@/lib/db/sqlsecurity';
import { HTTPResponses } from '@/config/macros';
import { FileRow } from '@/config/macros/formdetails';
import { generateShortBatchID } from '@/config/utils';
import ailogger from '@/ailogger';
import { toError, INTERNAL_SERVER_ERROR_MESSAGE } from '@/lib/errorhelpers';
import { ACTIVE_UPLOAD_SESSION_STATES, ensureUploadSessionsTable } from '@/config/uploadsessiontracker';
import { buildMeasurementScopeLockName, MEASUREMENT_SCOPE_LOCK_TIMEOUT_MS } from '@/config/measurementscopelock';
import { ACTIVE_UPLOAD_SESSION_HEARTBEAT_TIMEOUT_SECONDS } from '@/config/measurementscopepolicy';
import { readNewestRunningValidationRun } from '@/lib/validations/run-records';
import { refreshMeasurementViewsForScope } from '@/lib/measurementviewrefresh';
import { applyEditInTransaction, ScopeLockHeldError, SessionExpiredError } from '@/config/editplan/apply';
import { analyzeBulk, assertBulkPlanCanApply, BulkInput, BulkPlanUnapplicableError, isGroupBlockingPreviewError } from '@/config/editplan/bulkanalyzer';
import {
  applyPreparedBulkSpeciesCorrections,
  BulkSpeciesCorrectionApplyScopeMismatchError,
  BulkSpeciesCorrectionInputError,
  BulkSpeciesCorrectionMemberInput,
  BulkSpeciesCorrectionUnresolvedMeasurementError,
  prepareBulkSpeciesCorrections
} from '@/config/editplan/bulk-species-correction-writer';
import {
  SPECIES_CORRECTION_CONFLICT_CODE,
  SPECIES_CORRECTION_CONFLICT_MESSAGE,
  SpeciesCorrectionTransactionMismatchError,
  SpeciesCorrectionWriteConflictError
} from '@/config/editplan/tree-species-correction-writer';
import type { AppliedSpeciesCorrectionBatchSummary } from '@/config/editplan/types';
import { MeasurementResolutionError } from '@/config/editplan/writers/resolvers-mutating';
import { SpeciesCorrectionGroupMemberContextError } from '@/config/editplan/writers/measurementssummary';
import { assertCanEditMeasurementScope, ScopeAccessError, ScopeBusyError } from '@/config/editplan/scopeguard';
import { RoleForbiddenFieldError } from '@/config/editplan/analyzer';
import { assertSessionMayEdit, createFreshAuthorizationCheck, PendingUserEditForbiddenError } from '@/config/editplan/authorization';
import { applyRevisionRolePolicy, RevisionRoleFieldCandidate } from '@/config/editplan/revisionrolepolicy';
import { ensureEditOperationsTable, writeEditOperation } from '@/config/editoperations';
import { canonicalizeRowForHash } from '@/config/editplan/canonicalrow';
import { InvalidClearError, InvalidFieldValueError } from '@/config/editplan/fieldpolicy';
import {
  buildAnalyzerRowFromChanges,
  computeDiff,
  isBlankOrNullPlaceholder as isBlankOrNullCell,
  isResolvableMeasurement,
  loadMeasurementsByCoreID,
  readExplicitSpeciesCode
} from '../shared/matchdiff';
import { requireSession } from '@/lib/auth-helpers';
import { callBulkIngestionInCallerTransaction, transactionExecutorFor } from '@/lib/ingestion/bulk-ingestion-call';
import {
  snapshotCoreMeasurementsScope,
  auditCoreMeasurementsScopeDiff,
  recordDeletedCoreMeasurementsAudit,
  type CoreMeasurementsScopeSnapshot
} from '@/lib/changelog/ingestion-audit';
import { CHANGED_BY_MAX_LENGTH } from '@/lib/changelog/identity';
import { recordAuditedIngestionFailureRows } from '@/lib/changelog/ingestion-failure-audit';
import { IngestionFailureRowInput } from '@/config/measurementerrors';
import {
  buildIngestionFailureRowContent,
  computeInvalidRowsIntegrityHash,
  deriveRevisionFailureBatchID,
  isValidInvalidRowCsvRow,
  isValidUploadAttemptID,
  REVISION_UPLOAD_FILE_ID
} from '../shared/invalidrowintegrity';
import { TransactionCommitOutcomeUnknownError } from '@/lib/db/transactionerrors';

export const runtime = 'nodejs';

// None of these messages may carry SQL fragments, locked-precondition data,
// internal helper prose, or transaction IDs back to the client.
const SPECIES_CORRECTION_MEMBER_UNRESOLVED_CODE = 'species-correction-member-unresolved';
const SPECIES_CORRECTION_MEMBER_UNRESOLVED_MESSAGE =
  'A measurement in this revision is no longer resolvable for a species correction. Refresh the upload and review the matches again before applying.';
const SPECIES_CORRECTION_SERVER_FAILURE_CODE = 'species-correction-server-failure';
const SPECIES_CORRECTION_SERVER_FAILURE_MESSAGE =
  'The species correction could not be applied because of a server error. No changes were saved. Contact an administrator if this persists.';

class RevisionApplyConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RevisionApplyConflictError';
  }
}

/** Carries the authoritative freshInvalidRows/freshInvalidRowsIntegrityHash pair for the 409 handler, so the UI never has to reconstruct an equivalent set from freshPlan.rowPlans. */
class RevisionApplyPlanHashMismatchError extends Error {
  constructor(
    public freshPlan: unknown,
    public freshInvalidRows: ApplyInvalidRow[],
    public freshInvalidRowsIntegrityHash: string
  ) {
    super('plan hash mismatch');
    this.name = 'RevisionApplyPlanHashMismatchError';
  }
}

class RevisionStagingIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RevisionStagingIntegrityError';
  }
}

/** recordAuditedIngestionFailureRows persisted a different number of rows than this apply rejected — a server-side invariant failure, never user-correctable. */
class RevisionFailureRowPersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RevisionFailureRowPersistenceError';
  }
}

/** The fresh plan's speciesCorrectionGroups and the submitted rows disagree about a group member — always a server assembly bug, never a user-correctable state. */
class RevisionSpeciesCorrectionAssemblyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RevisionSpeciesCorrectionAssemblyError';
  }
}

interface ApplyMatchedRow {
  csvIndex?: number;
  coreMeasurementID: number;
  csvRow: FileRow;
  duplicateMeasurementIDsToDelete?: number[];
}

interface ApplyNewRow {
  csvRow: FileRow;
  csvIndex: number;
}

interface ApplyInvalidRow {
  csvRow?: FileRow;
  csvIndex: number;
  reason: string;
}

interface DuplicateToDelete {
  coreMeasurementID: number;
  survivorCoreMeasurementID: number;
}

interface ApplyRequest {
  matchedRows: ApplyMatchedRow[];
  newRows: Array<ApplyNewRow | FileRow>;
  invalidRows?: ApplyInvalidRow[];
  confirmNewRows: boolean;
  duplicateMeasurementIDsToDelete?: DuplicateToDelete[];
  schema: string;
  plotID: number;
  censusID: number;
  bulkPlanHash: string;
  // Per-attempt identity minted by match, echoed back unchanged. Derives the
  // failed-row batchID (shared/invalidrowintegrity.ts) and scopes
  // invalidRowsIntegrityHash to one specific attempt.
  uploadAttemptID: string;
  // Authenticated HMAC (computeInvalidRowsIntegrityHash) over the reviewed
  // invalidRows. Recomputed server-side before any mutation; a mismatch
  // (tampered content, not just a stale value) 409s instead of writing.
  invalidRowsIntegrityHash: string;
}

interface NewRowIngestionOutcome {
  /** Rows written to temporarymeasurements. Any not counted below were stored nowhere (the procedure's RECONCILIATION_MISMATCH case). */
  stagedCount: number;
  insertedCount: number;
  failedCount: number;
}

interface ApplyError {
  coreMeasurementID: number;
  error: string;
}

interface ApplyResponse {
  updatedCount: number;
  skippedCount: number;
  insertedCount: number;
  deletedDuplicateCount: number;
  failedRowCount: number;
  applyErrors: ApplyError[];
  validationPending: boolean;
  speciesCorrections?: AppliedSpeciesCorrectionBatchSummary;
}

function parsePositiveInteger(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }

    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }

  return null;
}

function parseNonNegativeInteger(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!/^\d+$/.test(trimmed)) {
      return null;
    }

    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }

  return null;
}

function getAffectedRowCount(result: unknown): number {
  if (!result || typeof result !== 'object' || !('affectedRows' in result)) {
    return 0;
  }

  const affectedRows = (result as { affectedRows?: unknown }).affectedRows;
  return typeof affectedRows === 'number' && Number.isFinite(affectedRows) ? affectedRows : 0;
}

function getWarningCount(result: unknown): number {
  if (!result || typeof result !== 'object' || !('warningStatus' in result)) return 0;
  const warningStatus = (result as { warningStatus?: unknown }).warningStatus;
  return typeof warningStatus === 'number' && Number.isFinite(warningStatus) ? warningStatus : 0;
}

function describeSqlWarnings(warnings: unknown): string {
  if (!Array.isArray(warnings) || warnings.length === 0) return 'warning details unavailable';
  return warnings
    .slice(0, 5)
    .map(warning => {
      if (!warning || typeof warning !== 'object') return String(warning);
      const row = warning as { Code?: unknown; Message?: unknown; Level?: unknown };
      return [row.Level, row.Code, row.Message].filter(value => value !== undefined && value !== null && value !== '').join(' ');
    })
    .join('; ');
}

interface MatchedRowWithDiff {
  row: ApplyMatchedRow;
  changes: Record<string, { from: unknown; to: unknown }>;
}

function buildRevisionRoleFieldCandidates(matchedWithDiff: MatchedRowWithDiff[], newRows: ApplyNewRow[]): RevisionRoleFieldCandidate[] {
  const candidates: RevisionRoleFieldCandidate[] = [];
  matchedWithDiff.forEach(({ changes }, index) => {
    if (changes.spcode) {
      candidates.push({ rowIndex: index, field: 'spcode' });
    }
  });
  for (const row of newRows) {
    if (!isBlankOrNullCell(row.csvRow.spcode)) {
      candidates.push({ rowIndex: row.csvIndex, field: 'spcode' });
    }
  }
  return candidates;
}

function normalizeMatchedRows(rawRows: ApplyMatchedRow[]): { matchedRows: ApplyMatchedRow[]; applyErrors: ApplyError[] } {
  const matchedRows: ApplyMatchedRow[] = [];
  const applyErrors: ApplyError[] = [];

  rawRows.forEach((row, index) => {
    const coreMeasurementID = parsePositiveInteger(row?.coreMeasurementID);
    if (coreMeasurementID === null) {
      applyErrors.push({
        coreMeasurementID: 0,
        error: `Matched row ${index + 1} has an invalid coreMeasurementID`
      });
      return;
    }

    let duplicateMeasurementIDsToDelete: number[] | undefined;
    if (Array.isArray(row?.duplicateMeasurementIDsToDelete)) {
      duplicateMeasurementIDsToDelete = [];
      row.duplicateMeasurementIDsToDelete.forEach((rawDuplicateID, duplicateIndex) => {
        const duplicateID = parsePositiveInteger(rawDuplicateID);
        if (duplicateID === null) {
          applyErrors.push({
            coreMeasurementID,
            error: `Matched row ${index + 1} has an invalid duplicateMeasurementIDsToDelete value at position ${duplicateIndex + 1}`
          });
          return;
        }
        duplicateMeasurementIDsToDelete?.push(duplicateID);
      });
    }

    matchedRows.push({
      csvIndex: parseNonNegativeInteger(row?.csvIndex) ?? index,
      coreMeasurementID,
      csvRow: row?.csvRow ?? {},
      ...(duplicateMeasurementIDsToDelete ? { duplicateMeasurementIDsToDelete } : {})
    });
  });

  return { matchedRows, applyErrors };
}

function normalizeNewRows(rawRows: Array<ApplyNewRow | FileRow>): { newRows: ApplyNewRow[]; applyErrors: ApplyError[] } {
  const newRows: ApplyNewRow[] = [];
  const applyErrors: ApplyError[] = [];

  rawRows.forEach((row, index) => {
    const maybeWrapped = row as Partial<ApplyNewRow>;
    const hasWrappedShape = maybeWrapped.csvRow !== undefined || maybeWrapped.csvIndex !== undefined;
    const csvRow = hasWrappedShape ? maybeWrapped.csvRow : (row as FileRow);
    const parsedIndex = hasWrappedShape ? parseNonNegativeInteger(maybeWrapped.csvIndex) : index;

    if (parsedIndex === null) {
      applyErrors.push({
        coreMeasurementID: 0,
        error: `New row ${index + 1} has an invalid csvIndex`
      });
      return;
    }

    newRows.push({
      csvIndex: parsedIndex,
      csvRow: csvRow ?? {}
    });
  });

  return { newRows, applyErrors };
}

function normalizeInvalidRows(rawRows: ApplyInvalidRow[] | undefined): { invalidRows: ApplyInvalidRow[]; applyErrors: ApplyError[] } {
  const invalidRows: ApplyInvalidRow[] = [];
  const applyErrors: ApplyError[] = [];

  (rawRows ?? []).forEach((row, index) => {
    const csvIndex = parseNonNegativeInteger(row?.csvIndex);
    if (csvIndex === null || typeof row?.reason !== 'string' || row.reason.trim() === '') {
      applyErrors.push({
        coreMeasurementID: 0,
        error: `Invalid row ${index + 1} must include csvIndex and reason`
      });
      return;
    }

    const csvRow = row.csvRow ?? {};
    if (!isValidInvalidRowCsvRow(csvRow)) {
      applyErrors.push({
        coreMeasurementID: 0,
        error: `Invalid row ${index + 1} has a malformed csvRow — every cell must be a string, number, boolean, or null`
      });
      return;
    }

    invalidRows.push({
      csvIndex,
      csvRow,
      reason: row.reason
    });
  });

  return { invalidRows, applyErrors };
}

function normalizeDuplicates(rawDuplicates: DuplicateToDelete[]): { duplicates: DuplicateToDelete[]; applyErrors: ApplyError[] } {
  const duplicates: DuplicateToDelete[] = [];
  const applyErrors: ApplyError[] = [];

  rawDuplicates.forEach((duplicate, index) => {
    const coreMeasurementID = parsePositiveInteger(duplicate?.coreMeasurementID);
    const survivorCoreMeasurementID = parsePositiveInteger(duplicate?.survivorCoreMeasurementID);

    if (coreMeasurementID === null || survivorCoreMeasurementID === null) {
      applyErrors.push({
        coreMeasurementID: coreMeasurementID ?? 0,
        error: `Duplicate deletion request ${index + 1} must use positive integer measurement IDs`
      });
      return;
    }

    duplicates.push({
      coreMeasurementID,
      survivorCoreMeasurementID
    });
  });

  return { duplicates, applyErrors };
}

/**
 * csvIndex ties a row back to the integrity hash's sourceRowIndex and to
 * insertIngestionFailureRows' UNIQUE (UploadBatchID, SourceRowIndex). A
 * client that submits the same explicit csvIndex twice — whether both in
 * invalidRows, or split across matched/new/invalid — would let one source
 * row silently masquerade as another in that accounting. Rows that omit
 * csvIndex (matchedRows defaults it positionally; see normalizeMatchedRows)
 * are not checked here: they carry no explicit claim to collide over.
 */
function validateUniqueExplicitSourceIndexes(
  matchedRows: ApplyMatchedRow[],
  newRows: Array<ApplyNewRow | FileRow>,
  invalidRows: ApplyInvalidRow[] | undefined
): ApplyError[] {
  const seen = new Map<number, string>();
  const errors: ApplyError[] = [];

  function note(rawCsvIndex: unknown, category: string, position: number): void {
    const csvIndex = parseNonNegativeInteger(rawCsvIndex);
    if (csvIndex === null) return;
    const previousCategory = seen.get(csvIndex);
    if (previousCategory !== undefined) {
      errors.push({
        coreMeasurementID: 0,
        error: `csvIndex ${csvIndex} is claimed by both ${previousCategory} and ${category} (position ${position + 1}) — each source row may only be reported once`
      });
      return;
    }
    seen.set(csvIndex, category);
  }

  matchedRows.forEach((row, index) => note(row?.csvIndex, 'matchedRows', index));
  newRows.forEach((row, index) => note((row as Partial<ApplyNewRow>)?.csvIndex, 'newRows', index));
  (invalidRows ?? []).forEach((row, index) => note(row?.csvIndex, 'invalidRows', index));

  return errors;
}

function buildDuplicateDeletionHints(matchedRows: ApplyMatchedRow[]): DuplicateToDelete[] {
  const duplicates: DuplicateToDelete[] = [];
  for (const row of matchedRows) {
    for (const duplicateID of row.duplicateMeasurementIDsToDelete ?? []) {
      duplicates.push({
        coreMeasurementID: duplicateID,
        survivorCoreMeasurementID: row.coreMeasurementID
      });
    }
  }
  return duplicates;
}

/**
 * Maps the invalid rows this apply is about to reject into the shape
 * `insertIngestionFailureRows` persists as StemGUID=NULL coremeasurements
 * audit rows. This is the fix for source rows vanishing with no DB trace:
 * every row the revision-upload flow decides not to apply (genuine
 * duplicates, review-rejected rows with missing required fields, rows
 * demoted by a fresh TOCTOU re-check) is parked here instead of only living
 * in the HTTP response the client happened to receive.
 *
 * The per-row content mapping is shared with `computeInvalidRowsIntegrityHash`
 * (shared/invalidrowintegrity.ts) so what gets hashed for review-tamper
 * detection is byte-identical to what gets persisted here.
 */
function buildIngestionFailureRowsFromInvalid(
  invalidRows: ApplyInvalidRow[],
  plotID: number,
  censusID: number,
  fileID: string,
  batchID: string
): IngestionFailureRowInput[] {
  return invalidRows.map(row => ({
    ...buildIngestionFailureRowContent(row, plotID, censusID, fileID),
    batchID
  }));
}

function buildBulkInputForApply(
  matchedRowsWithDiff: MatchedRowWithDiff[],
  newRows: ApplyNewRow[],
  invalidRows: ApplyInvalidRow[],
  duplicateMeasurementIDsToDelete: DuplicateToDelete[]
): BulkInput {
  return {
    matched: matchedRowsWithDiff.map(({ row, changes }, index) => ({
      rowIndex: index,
      targetID: row.coreMeasurementID,
      newRow: buildAnalyzerRowFromChanges(changes, 'revision-update'),
      explicitSpeciesCode: readExplicitSpeciesCode(row.csvRow)
    })),
    newRows: newRows.map(row => ({
      rowIndex: row.csvIndex,
      newRow: canonicalizeRowForHash(row.csvRow, 'revision-insert')
    })),
    invalid: invalidRows.map(row => ({
      rowIndex: row.csvIndex,
      reason: row.reason
    })),
    duplicateMeasurementIDsToDelete
  };
}

function collectMatchedRowsDemotedByPlan(matchedRowsWithDiff: MatchedRowWithDiff[], plan: Awaited<ReturnType<typeof analyzeBulk>>): ApplyInvalidRow[] {
  const demotedRows: ApplyInvalidRow[] = [];
  for (const rowPlan of plan.rowPlans) {
    if (rowPlan.status !== 'invalid' || rowPlan.targetID === undefined) continue;
    const matched = matchedRowsWithDiff[rowPlan.rowIndex];
    if (!matched || matched.row.coreMeasurementID !== rowPlan.targetID) continue;
    demotedRows.push({
      csvRow: matched.row.csvRow,
      csvIndex: matched.row.csvIndex ?? rowPlan.rowIndex,
      reason: rowPlan.reason ?? 'Row failed validation'
    });
  }
  return demotedRows;
}

function duplicateKey(duplicate: DuplicateToDelete): string {
  return `${duplicate.survivorCoreMeasurementID}:${duplicate.coreMeasurementID}`;
}

function duplicatesMatch(left: DuplicateToDelete[], right: DuplicateToDelete[]): boolean {
  const leftKeys = left.map(duplicateKey).sort();
  const rightKeys = right.map(duplicateKey).sort();
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index]);
}

/**
 * Validates duplicate-deletion requests against the matched rows before any DB work.
 * Rejects if:
 *  - a duplicate ID equals a survivor ID (would delete the row we're about to update)
 *  - a duplicate ID appears more than once in the array
 *  - a duplicate ID is claimed by two different survivors
 *  - a survivor ID is not present in matchedRows
 */
function validateDuplicateRequests(duplicates: DuplicateToDelete[], matchedRows: ApplyMatchedRow[]): ApplyError[] {
  const errors: ApplyError[] = [];
  const survivorIDs = new Set(matchedRows.map(r => r.coreMeasurementID));
  const seenDuplicateIDs = new Map<number, number>(); // duplicateID -> survivorID

  for (const dup of duplicates) {
    if (survivorIDs.has(dup.coreMeasurementID)) {
      errors.push({
        coreMeasurementID: dup.coreMeasurementID,
        error: `Duplicate ID ${dup.coreMeasurementID} is also a survivor — refusing to delete a row being updated`
      });
      continue;
    }

    if (!survivorIDs.has(dup.survivorCoreMeasurementID)) {
      errors.push({
        coreMeasurementID: dup.coreMeasurementID,
        error: `Survivor ${dup.survivorCoreMeasurementID} is not in the matched rows`
      });
      continue;
    }

    const previousSurvivor = seenDuplicateIDs.get(dup.coreMeasurementID);
    if (previousSurvivor !== undefined) {
      if (previousSurvivor !== dup.survivorCoreMeasurementID) {
        errors.push({
          coreMeasurementID: dup.coreMeasurementID,
          error: `Duplicate ID ${dup.coreMeasurementID} claimed by two different survivors (${previousSurvivor} and ${dup.survivorCoreMeasurementID})`
        });
      } else {
        errors.push({
          coreMeasurementID: dup.coreMeasurementID,
          error: `Duplicate ID ${dup.coreMeasurementID} appears more than once in the request`
        });
      }
      continue;
    }

    seenDuplicateIDs.set(dup.coreMeasurementID, dup.survivorCoreMeasurementID);
  }

  return errors;
}

/**
 * Re-verifies a duplicate measurement inside the transaction, then deletes it.
 * Checks: active, same census, same plot, non-null StemGUID, same StemGUID as survivor.
 * Explicitly deletes cmattributes before the measurement row.
 *
 * Audits the row's last state via recordDeletedCoreMeasurementsAudit BEFORE
 * the DELETE below removes it, in the SAME transaction (#507) — a rollback of
 * the outer transaction (e.g. a later duplicate in this loop fails) discards
 * the DELETE and this audit row together; a commit keeps both together.
 *
 * Returns the number of actual coremeasurements rows deleted (0 or 1).
 */
async function verifyAndDeleteDuplicate(
  connectionManager: ConnectionManager,
  schema: string,
  duplicate: DuplicateToDelete,
  censusID: number,
  plotID: number,
  transactionID: string,
  changedBy: string
): Promise<{ deleted: number; applyError?: ApplyError }> {
  // Load both the duplicate and its survivor in one query to verify stem-group membership
  // FOR UPDATE locks every row this query reads — cm, st, and q — for the
  // rest of the transaction, closing the TOCTOU window between this read and
  // the audit+DELETE below (a concurrent apply touching the same duplicate
  // or survivor must wait, not race it).
  const verifyQuery = safeFormatQuery(
    schema,
    `SELECT cm.CoreMeasurementID, cm.StemGUID
     FROM ??.coremeasurements cm
     JOIN ??.stems st ON st.StemGUID = cm.StemGUID AND st.IsActive = 1
     JOIN ??.quadrats q ON q.QuadratID = st.QuadratID AND q.IsActive = 1
     WHERE cm.CoreMeasurementID IN (?, ?)
       AND cm.CensusID = ?
       AND cm.IsActive = 1
       AND cm.StemGUID IS NOT NULL
       AND q.PlotID = ?
     FOR UPDATE`
  );
  const verifiedRows = await connectionManager.executeQuery(
    verifyQuery,
    [duplicate.coreMeasurementID, duplicate.survivorCoreMeasurementID, censusID, plotID],
    transactionID
  );

  const duplicateRow = verifiedRows.find((r: any) => r.CoreMeasurementID === duplicate.coreMeasurementID);
  const survivorRow = verifiedRows.find((r: any) => r.CoreMeasurementID === duplicate.survivorCoreMeasurementID);

  if (!duplicateRow) {
    return {
      deleted: 0,
      applyError: {
        coreMeasurementID: duplicate.coreMeasurementID,
        error: `Duplicate ${duplicate.coreMeasurementID} is no longer active in this plot/census or has already been removed`
      }
    };
  }

  if (!survivorRow) {
    return {
      deleted: 0,
      applyError: {
        coreMeasurementID: duplicate.coreMeasurementID,
        error: `Survivor ${duplicate.survivorCoreMeasurementID} is no longer active in this plot/census — refusing to delete duplicate without a valid survivor`
      }
    };
  }

  if (duplicateRow.StemGUID !== survivorRow.StemGUID) {
    return {
      deleted: 0,
      applyError: {
        coreMeasurementID: duplicate.coreMeasurementID,
        error: `Duplicate ${duplicate.coreMeasurementID} (StemGUID=${duplicateRow.StemGUID}) is not on the same stem as survivor ${duplicate.survivorCoreMeasurementID} (StemGUID=${survivorRow.StemGUID})`
      }
    };
  }

  // Audit the row's live state BEFORE the DELETE below removes it (#507) —
  // reads OldRowState while the row still exists, exactly like
  // cleanupPreviousFileUploads' use of this same function. Must run before
  // either delete so a rollback discards the data and the audit together.
  const tx = transactionExecutorFor(connectionManager, transactionID);
  const auditedRowCount = await recordDeletedCoreMeasurementsAudit({
    tx,
    schema,
    coreMeasurementIDs: [duplicate.coreMeasurementID],
    changedBy: changedBy.slice(0, CHANGED_BY_MAX_LENGTH),
    plotID,
    censusID
  });

  // Explicitly delete cmattributes — don't rely on CASCADE
  const deleteAttrsSQL = safeFormatQuery(schema, 'DELETE FROM ??.cmattributes WHERE CoreMeasurementID = ?');
  await connectionManager.executeQuery(deleteAttrsSQL, [duplicate.coreMeasurementID], transactionID);

  // Delete the duplicate measurement row
  const deleteSQL = safeFormatQuery(schema, 'DELETE FROM ??.coremeasurements WHERE CoreMeasurementID = ? AND CensusID = ? AND IsActive = 1');
  const deleteResult = await connectionManager.executeQuery(deleteSQL, [duplicate.coreMeasurementID, censusID], transactionID);

  // Count actual rows deleted from the DB, not what the client requested
  const rowsDeleted = getAffectedRowCount(deleteResult);
  const EXPECTED_DUPLICATE_DELETE_COUNT = 1;

  if (auditedRowCount !== EXPECTED_DUPLICATE_DELETE_COUNT || rowsDeleted !== EXPECTED_DUPLICATE_DELETE_COUNT) {
    throw new Error(
      `Duplicate-deletion audit mismatch for CoreMeasurementID ${duplicate.coreMeasurementID}: expected to audit and delete exactly ` +
        `${EXPECTED_DUPLICATE_DELETE_COUNT} row but audited ${auditedRowCount} and deleted ${rowsDeleted}. Refusing to commit — the audit trail and the data would disagree.`
    );
  }

  if (rowsDeleted > 0) {
    // These are denormalized materialized tables, not FK-backed views.
    const deleteMeasurementsSummarySQL = safeFormatQuery(schema, 'DELETE FROM ??.measurementssummary WHERE CoreMeasurementID = ?');
    await connectionManager.executeQuery(deleteMeasurementsSummarySQL, [duplicate.coreMeasurementID], transactionID);

    const deleteViewFullTableSQL = safeFormatQuery(schema, 'DELETE FROM ??.viewfulltable WHERE CoreMeasurementID = ?');
    await connectionManager.executeQuery(deleteViewFullTableSQL, [duplicate.coreMeasurementID], transactionID);
  }

  return { deleted: rowsDeleted };
}

async function assertNoConflictingApplyActivity(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  censusID: number,
  transactionID: string
): Promise<void> {
  const lockAcquired = await connectionManager.acquireApplicationLock(
    buildMeasurementScopeLockName(schema, plotID, censusID),
    transactionID,
    MEASUREMENT_SCOPE_LOCK_TIMEOUT_MS
  );

  if (!lockAcquired) {
    throw new ScopeLockHeldError(`Another measurement operation is already in progress for plot ${plotID}, census ${censusID}`);
  }

  const activeUploadStatesPlaceholders = ACTIVE_UPLOAD_SESSION_STATES.map(() => '?').join(', ');
  const activeUploadSessionSQL = safeFormatQuery(
    schema,
    `SELECT session_id
     FROM ??.upload_sessions
     WHERE plot_id = ?
       AND census_id = ?
       AND state IN (${activeUploadStatesPlaceholders})
       AND last_heartbeat >= DATE_SUB(NOW(), INTERVAL ? SECOND)
     ORDER BY last_heartbeat DESC, updated_at DESC, created_at DESC
     LIMIT 1
     FOR UPDATE`
  );
  const activeUploadSessions = await connectionManager.executeQuery(
    activeUploadSessionSQL,
    [plotID, censusID, ...ACTIVE_UPLOAD_SESSION_STATES, ACTIVE_UPLOAD_SESSION_HEARTBEAT_TIMEOUT_SECONDS],
    transactionID
  );

  if (activeUploadSessions.length > 0) {
    throw new ScopeBusyError(
      `Cannot apply revisions while upload session ${activeUploadSessions[0].session_id} is active for plot ${plotID}, census ${censusID}`
    );
  }

  const runningValidation = await readNewestRunningValidationRun(connectionManager, schema, plotID, censusID, transactionID);
  if (runningValidation?.isAlive) {
    throw new ScopeBusyError(`Cannot apply revisions while validation run ${runningValidation.runID} is active for plot ${plotID}, census ${censusID}`);
  }
}

/**
 * Stages confirmed new rows into temporarymeasurements, then calls
 * bulkingestionprocess to ingest them through the standard pipeline.
 *
 * Audits the committed coremeasurements rows in the SAME transaction as the
 * CALL (#507): a rollback of the caller's transaction (e.g. a later step in
 * this request throws) discards the ingested rows and their audit trail
 * together, and a commit keeps both together.
 *
 * Counts the outcome from the coremeasurements rows the batch holds after the
 * CALL: the procedure stores every staged row exactly once, as a measurement
 * with a stem (inserted) or as a StemGUID NULL failed measurement. A staged
 * duplicate of another staged row is stored as a failed DUPLICATE_ENTRY row, so
 * it counts as failed. The bulkingestionprocess handles its own error logging
 * internally.
 */
async function insertNewRowsThroughPipeline(
  connectionManager: ConnectionManager,
  schema: string,
  plotID: number,
  censusID: number,
  newRows: FileRow[],
  transactionID: string,
  changedBy: string
): Promise<NewRowIngestionOutcome> {
  const batchID = generateShortBatchID();

  const rowValues = newRows.map(csvRow => {
    const canonical = canonicalizeRowForHash(csvRow, 'revision-insert');

    return [
      REVISION_UPLOAD_FILE_ID,
      batchID,
      plotID,
      censusID,
      canonical.TreeTag ?? null,
      canonical.StemTag ?? null,
      canonical.SpeciesCode ?? null,
      canonical.QuadratName ?? null,
      canonical.StemLocalX ?? null,
      canonical.StemLocalY ?? null,
      canonical.StemPlotX ?? null,
      canonical.StemPlotY ?? null,
      canonical.MeasuredDBH ?? null,
      canonical.MeasuredHOM ?? null,
      canonical.MeasurementDate ?? null,
      canonical.Attributes ?? null,
      canonical.Description ?? null
    ];
  });

  const insertTempSQL = safeFormatQuery(
    schema,
    `INSERT INTO ??.temporarymeasurements
      (FileID, BatchID, PlotID, CensusID, TreeTag, StemTag, SpeciesCode, QuadratName, LocalX, LocalY, PlotX, PlotY, DBH, HOM, MeasurementDate, Codes, Comments)
     VALUES ?`
  );
  const insertResult = await connectionManager.executeQuery(insertTempSQL, [rowValues], transactionID);
  const stagedCount = getAffectedRowCount(insertResult);
  const warningCount = getWarningCount(insertResult);

  if (warningCount > 0) {
    // SHOW WARNINGS is rejected by the prepared-statement protocol (ER_UNSUPPORTED_PS 1295).
    // Passing no params keeps runQuery on connection.query(), so the diagnostic this branch
    // exists to surface is actually readable instead of throwing over the real failure.
    const warnings = await connectionManager.executeQuery('SHOW WARNINGS', undefined, transactionID);
    const warningDetail = describeSqlWarnings(warnings);
    ailogger.error('[revisionupload/apply] temporarymeasurement staging produced SQL warnings', undefined, {
      schema,
      batchID,
      warningCount,
      warningDetail
    });
    throw new RevisionStagingIntegrityError(`Revision staging produced ${warningCount} SQL warning(s): ${warningDetail}`);
  }

  if (stagedCount !== newRows.length) {
    ailogger.error('[revisionupload/apply] temporarymeasurement staging row-count mismatch', undefined, {
      schema,
      batchID,
      expectedRows: newRows.length,
      stagedRows: stagedCount
    });
    throw new RevisionStagingIntegrityError(`Revision staging inserted ${stagedCount} of ${newRows.length} expected row(s)`);
  }

  const tx = transactionExecutorFor(connectionManager, transactionID);
  const before = await snapshotCoreMeasurementsScope(tx, schema, REVISION_UPLOAD_FILE_ID, batchID);
  await callBulkIngestionInCallerTransaction(tx, schema, REVISION_UPLOAD_FILE_ID, batchID);

  // Same transaction as the CALL above: rollback discards the ingested rows
  // and this audit trail together (#507). ChangedBy is varchar(64) — a
  // deliberate truncation, not a bug (see identity.ts CHANGED_BY_MAX_LENGTH).
  const { after } = await auditCoreMeasurementsScopeDiff({
    before,
    tx,
    schema,
    fileID: REVISION_UPLOAD_FILE_ID,
    batchID,
    changedBy: changedBy.slice(0, CHANGED_BY_MAX_LENGTH),
    plotID,
    censusID
  });

  const outcome = countNewRowIngestionOutcome(after);
  if (outcome.insertedCount + outcome.failedCount !== stagedCount) {
    ailogger.error('[revisionupload/apply] ingested batch does not hold one measurement per staged row', undefined, {
      schema,
      batchID,
      stagedRows: stagedCount,
      insertedRows: outcome.insertedCount,
      failedRows: outcome.failedCount
    });
  }
  return { stagedCount, ...outcome };
}

function countNewRowIngestionOutcome(batchSnapshot: CoreMeasurementsScopeSnapshot): { insertedCount: number; failedCount: number } {
  let insertedCount = 0;
  let failedCount = 0;
  for (const measurement of batchSnapshot.values()) {
    if (measurement.StemGUID === null) failedCount++;
    else insertedCount++;
  }
  return { insertedCount, failedCount };
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  const requestStartedAt = Date.now();
  const requestTraceID = requestStartedAt.toString(36);
  const logPrefix = `[revisionupload/apply][${requestTraceID}]`;

  ailogger.info(`${logPrefix} request received`);

  const authStartedAt = Date.now();
  ailogger.info(`${logPrefix} auth start`);
  const session = await auth();
  ailogger.info(`${logPrefix} auth complete in ${Date.now() - authStartedAt}ms`);
  const authError = requireSession(session);
  if (authError) {
    ailogger.warn(`${logPrefix} unauthorized after ${Date.now() - requestStartedAt}ms`);
    return authError;
  }

  let body: ApplyRequest;
  try {
    const parsedBody: unknown = await request.json();
    if (parsedBody === null || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      return NextResponse.json({ error: 'Request body must be a JSON object' }, { status: HTTPResponses.INVALID_REQUEST });
    }
    body = parsedBody as ApplyRequest;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: HTTPResponses.INVALID_REQUEST });
  }

  const {
    matchedRows,
    newRows,
    invalidRows,
    confirmNewRows,
    duplicateMeasurementIDsToDelete,
    schema,
    plotID,
    censusID,
    bulkPlanHash,
    uploadAttemptID,
    invalidRowsIntegrityHash
  } = body;

  ailogger.info(
    `${logPrefix} parsed request body in ${Date.now() - requestStartedAt}ms (matchedRows=${Array.isArray(matchedRows) ? matchedRows.length : 'invalid'}, newRows=${Array.isArray(newRows) ? newRows.length : 'invalid'}, confirmNewRows=${confirmNewRows === true})`
  );

  if (!Array.isArray(matchedRows) || !Array.isArray(newRows) || plotID === undefined || censusID === undefined || !schema) {
    return NextResponse.json(
      { error: 'Missing required parameters: matchedRows (array), newRows (array), plotID, censusID, schema' },
      { status: HTTPResponses.INVALID_REQUEST }
    );
  }

  if (typeof bulkPlanHash !== 'string' || bulkPlanHash.trim() === '') {
    return NextResponse.json(
      { error: 'Missing required parameter: bulkPlanHash (string produced by the match endpoint)' },
      { status: HTTPResponses.INVALID_REQUEST }
    );
  }

  if (!isValidUploadAttemptID(uploadAttemptID)) {
    return NextResponse.json(
      { error: 'Missing or malformed required parameter: uploadAttemptID (UUID produced by the match endpoint)' },
      { status: HTTPResponses.INVALID_REQUEST }
    );
  }

  if (typeof invalidRowsIntegrityHash !== 'string' || invalidRowsIntegrityHash.trim() === '') {
    return NextResponse.json(
      { error: 'Missing required parameter: invalidRowsIntegrityHash (string produced by the match endpoint)' },
      { status: HTTPResponses.INVALID_REQUEST }
    );
  }

  // normalizeInvalidRows treats `undefined` as "no invalid rows" but will
  // throw on any other non-array (e.g. a client sending an object) via its
  // internal .forEach. Reject that shape explicitly, before it reaches there.
  if (invalidRows !== undefined && !Array.isArray(invalidRows)) {
    return NextResponse.json({ error: 'invalidRows must be an array when present' }, { status: HTTPResponses.INVALID_REQUEST });
  }

  const normalizedPlotID = parsePositiveInteger(plotID);
  const normalizedCensusID = parsePositiveInteger(censusID);
  if (normalizedPlotID === null || normalizedCensusID === null) {
    return NextResponse.json({ error: 'plotID and censusID must be positive integers' }, { status: HTTPResponses.INVALID_REQUEST });
  }

  const normalizedMatchedRows = normalizeMatchedRows(matchedRows);
  const normalizedNewRows = normalizeNewRows(newRows);
  const normalizedInvalidRows = normalizeInvalidRows(invalidRows);
  const normalizationErrors = [...normalizedMatchedRows.applyErrors, ...normalizedNewRows.applyErrors, ...normalizedInvalidRows.applyErrors];
  if (normalizationErrors.length > 0) {
    return NextResponse.json({ error: 'Revision rows failed validation', applyErrors: normalizationErrors }, { status: HTTPResponses.INVALID_REQUEST });
  }

  const sourceIndexErrors = validateUniqueExplicitSourceIndexes(matchedRows, newRows, invalidRows);
  if (sourceIndexErrors.length > 0) {
    return NextResponse.json({ error: 'Revision rows failed validation', applyErrors: sourceIndexErrors }, { status: HTTPResponses.INVALID_REQUEST });
  }

  // Recompute the review screen's attestation from the submitted invalidRows
  // (not the client-submitted hash) and compare. This closes the gap where a
  // client could edit a rejected row's raw fields after reviewing it without
  // invalidating the reviewed plan — see shared/invalidrowintegrity.ts. Checked
  // before any mutation: a mismatch returns 409 here, never inside the transaction.
  const recomputedInvalidRowsIntegrityHash = computeInvalidRowsIntegrityHash(
    schema,
    normalizedPlotID,
    normalizedCensusID,
    uploadAttemptID,
    REVISION_UPLOAD_FILE_ID,
    normalizedInvalidRows.invalidRows
  );
  if (recomputedInvalidRowsIntegrityHash !== invalidRowsIntegrityHash) {
    return NextResponse.json(
      { error: 'invalidRows no longer match the reviewed plan — refresh the upload and review the rejected rows again before applying' },
      { status: HTTPResponses.CONFLICT }
    );
  }

  // Pre-flight validation of duplicate deletion requests (before opening a transaction)
  const rowDuplicateHints = buildDuplicateDeletionHints(normalizedMatchedRows.matchedRows);
  const normalizedDuplicateResults = normalizeDuplicates(Array.isArray(duplicateMeasurementIDsToDelete) ? duplicateMeasurementIDsToDelete : rowDuplicateHints);
  if (normalizedDuplicateResults.applyErrors.length > 0) {
    return NextResponse.json(
      { error: 'Duplicate deletion request failed validation', applyErrors: normalizedDuplicateResults.applyErrors },
      { status: HTTPResponses.INVALID_REQUEST }
    );
  }

  if (Array.isArray(duplicateMeasurementIDsToDelete) && !duplicatesMatch(rowDuplicateHints, normalizedDuplicateResults.duplicates)) {
    return NextResponse.json(
      {
        error: 'Duplicate deletion request failed validation',
        applyErrors: [
          {
            coreMeasurementID: 0,
            error: 'Duplicate deletion hints must match the matchedRows payload'
          }
        ]
      },
      { status: HTTPResponses.INVALID_REQUEST }
    );
  }

  const duplicates = rowDuplicateHints.length > 0 ? rowDuplicateHints : normalizedDuplicateResults.duplicates;
  if (duplicates.length > 0) {
    const preflightErrors = validateDuplicateRequests(duplicates, normalizedMatchedRows.matchedRows);
    if (preflightErrors.length > 0) {
      return NextResponse.json(
        { error: 'Duplicate deletion request failed validation', applyErrors: preflightErrors },
        { status: HTTPResponses.INVALID_REQUEST }
      );
    }
  }

  if (!isValidSchema(schema)) {
    return NextResponse.json({ error: 'Invalid schema' }, { status: HTTPResponses.INVALID_REQUEST });
  }
  try {
    assertSessionMayEdit(session!);
  } catch (error) {
    if (error instanceof PendingUserEditForbiddenError) {
      return NextResponse.json({ error: 'pending users cannot edit measurements' }, { status: HTTPResponses.FORBIDDEN });
    }
    throw error;
  }

  const connectionManager = ConnectionManager.getInstance();
  let operationError: unknown;

  try {
    await assertCanEditMeasurementScope(connectionManager, session!, {
      schema,
      plotID: normalizedPlotID,
      censusID: normalizedCensusID
    });

    const ensureSessionsStartedAt = Date.now();
    await ensureUploadSessionsTable(schema);
    ailogger.info(`${logPrefix} ensureUploadSessionsTable complete in ${Date.now() - ensureSessionsStartedAt}ms for schema=${schema}`);

    // Ensure the edit_operations table exists OUTSIDE the outer transaction.
    // applyEditInTransaction and writeEditOperation both require the table,
    // but their usual self-bootstrap (via ensureEditOperationsTable inside
    // applyEditInTransaction) runs CREATE TABLE IF NOT EXISTS each iteration,
    // which MySQL treats as a DDL implicit-commit — ending the outer
    // transaction and defeating mid-bulk rollback. Bootstrap once here, then
    // pass schemaEnsured: true to every applyEditInTransaction call below.
    await ensureEditOperationsTable(connectionManager, schema);

    const transactionStartedAt = Date.now();
    ailogger.info(`${logPrefix} transaction requested for schema=${schema} plot=${normalizedPlotID} census=${normalizedCensusID}`);
    const createdBy = session!.user.email ?? session!.user.name ?? 'revision-apply';
    const assertAuthorizationFresh = createFreshAuthorizationCheck(session!, {
      schema,
      plotID: normalizedPlotID,
      censusID: normalizedCensusID
    });
    const result = await connectionManager.withTransaction(async tx => {
      // Migration bridge: this callback drives legacy helpers still typed against
      // the transaction-id string. Bind it once here rather than touching every call.
      const transactionID = tx.id;
      ailogger.info(`${logPrefix} transaction callback entered in ${Date.now() - transactionStartedAt}ms (tx=${transactionID})`);
      await assertNoConflictingApplyActivity(connectionManager, schema, normalizedPlotID, normalizedCensusID, transactionID);

      // Load full ExistingMeasurementRow shape for every matched row up front,
      // inside the transaction (and under the scope lock acquired above), so
      // we can:
      //   1. Run the TOCTOU active/plot check via isResolvableMeasurement,
      //      replacing the per-row verifyMeasurementStillActive query.
      //   2. Recompute the diff against live DB state via computeDiff. The
      //      apply path must NOT trust client-supplied changes — drift is
      //      detected by re-running the same diff that classify ran, then
      //      comparing the resulting plan hash.
      //   3. Feed the diff into the analyzer/writer via
      //      buildAnalyzerRowFromChanges, so revision-upload tolerances
      //      (NULL = no-change, leading-zero round-trip, case-insensitive
      //      spcode) flow consistently into both the bulk plan and the
      //      per-row applyEditInTransaction call.
      const matchedCoreIDs = normalizedMatchedRows.matchedRows.map(row => row.coreMeasurementID);
      const dbRowsByID = await loadMeasurementsByCoreID(connectionManager, schema, normalizedCensusID, matchedCoreIDs, transactionID);

      const matchedRowsWithDiff: MatchedRowWithDiff[] = normalizedMatchedRows.matchedRows.map(row => {
        const dbRow = dbRowsByID.get(row.coreMeasurementID);
        if (!dbRow || !isResolvableMeasurement(dbRow, normalizedPlotID)) {
          throw new RevisionApplyConflictError(
            `Measurement ${row.coreMeasurementID} is no longer active in this plot/census — may have been deactivated since upload was matched`
          );
        }
        return { row, changes: computeDiff(row.csvRow, dbRow) };
      });

      // --- Bulk plan hash check: re-compute the plan inside the outer transaction
      //     (under the scope lock) and compare against the hash the client sent
      //     back. Mismatch means the match-time plan has drifted and the user
      //     must re-review — return 409 with the fresh plan so the UI can
      //     surface the delta.
      let effectiveMatchedRowsWithDiff = matchedRowsWithDiff;
      let effectiveInvalidRows = normalizedInvalidRows.invalidRows;
      let effectiveDuplicates = duplicates;
      let baseFreshPlan = await analyzeBulk(
        connectionManager,
        schema,
        'measurementssummary',
        normalizedPlotID,
        normalizedCensusID,
        buildBulkInputForApply(effectiveMatchedRowsWithDiff, normalizedNewRows.newRows, effectiveInvalidRows, effectiveDuplicates),
        transactionID,
        { role: session!.user.userStatus }
      );

      // Keep apply-time demotion in the same survivor-only shape as the match
      // route. That way the freshPlan returned on 409 is exactly the plan the
      // UI will submit after moving demoted matched rows into invalidRows.
      // Skipped entirely when baseFreshPlan already carries a batch-level
      // group blocker (#427): assertBulkPlanCanApply below will throw on it
      // regardless, and demoting without also dropping the row from
      // effectiveMatchedRowsWithDiff would double-count it in the response.
      const hasBatchLevelGroupBlocker = (baseFreshPlan.errors ?? []).some(isGroupBlockingPreviewError);
      const demotedRows = hasBatchLevelGroupBlocker ? [] : collectMatchedRowsDemotedByPlan(effectiveMatchedRowsWithDiff, baseFreshPlan);
      if (demotedRows.length > 0) {
        const demotedKeys = new Set(demotedRows.map(row => row.csvIndex));
        effectiveMatchedRowsWithDiff = effectiveMatchedRowsWithDiff.filter(({ row }) => !demotedKeys.has(row.csvIndex ?? -1));
        effectiveInvalidRows = [...effectiveInvalidRows, ...demotedRows];
        effectiveDuplicates = buildDuplicateDeletionHints(effectiveMatchedRowsWithDiff.map(({ row }) => row));
        baseFreshPlan = await analyzeBulk(
          connectionManager,
          schema,
          'measurementssummary',
          normalizedPlotID,
          normalizedCensusID,
          buildBulkInputForApply(effectiveMatchedRowsWithDiff, normalizedNewRows.newRows, effectiveInvalidRows, effectiveDuplicates),
          transactionID,
          { role: session!.user.userStatus }
        );
      }

      const freshPlan = applyRevisionRolePolicy(
        baseFreshPlan,
        session!.user.userStatus,
        buildRevisionRoleFieldCandidates(effectiveMatchedRowsWithDiff, normalizedNewRows.newRows)
      );
      assertBulkPlanCanApply(freshPlan);
      if (freshPlan.planHash !== bulkPlanHash) {
        ailogger.warn(`${logPrefix} bulk plan hash mismatch (expected=${bulkPlanHash}, fresh=${freshPlan.planHash}) — aborting apply so UI can re-review`);
        // effectiveInvalidRows already reflects any apply-time demotion above —
        // the exact set a re-submitted apply must match.
        const freshInvalidRowsIntegrityHash = computeInvalidRowsIntegrityHash(
          schema,
          normalizedPlotID,
          normalizedCensusID,
          uploadAttemptID,
          REVISION_UPLOAD_FILE_ID,
          effectiveInvalidRows
        );
        throw new RevisionApplyPlanHashMismatchError(freshPlan, effectiveInvalidRows, freshInvalidRowsIntegrityHash);
      }

      // `buildBulkInputForApply` assigns rowIndex: index over
      // effectiveMatchedRowsWithDiff, so a group member's rowIndex indexes
      // directly into that array. `freshPlan.rowPlans`, however, is NOT laid
      // out in rowIndex order (analyzeBulk pushes TargetNotFoundError /
      // SpeciesNotFoundError invalid-rowPlans in phase 1 and matched-status
      // rowPlans separately in phase 3), so its entry is found by `.rowIndex`,
      // never by array position. A mismatch between the fresh plan and the
      // submitted rows means the batch must abort rather than silently skip
      // the member.
      const speciesCorrectionGroups = freshPlan.speciesCorrectionGroups ?? [];
      // Group membership (bulkspeciesgroups.ts) attaches any non-requesting
      // sibling whose row status is merely `!== 'invalid'`, so a submitted
      // sibling with zero field changes lands here with status 'unchanged',
      // not 'matched'. Such a member is a legitimate group member — it
      // contributes no row-local write and is counted as skipped below — so
      // both statuses that carry a plan must be included or a real,
      // ordinary batch (a corrected tree plus an unchanged sibling row)
      // would trip the assembly guard and fail the whole batch.
      const groupMemberRowPlanByRowIndex = new Map(
        freshPlan.rowPlans
          .filter(rowPlan => rowPlan.status === 'matched' || rowPlan.status === 'unchanged')
          .map(rowPlan => [rowPlan.rowIndex, rowPlan] as const)
      );
      const groupMemberRowIndexes = new Set<number>();
      const speciesCorrectionMembers: BulkSpeciesCorrectionMemberInput[] = [];
      for (const group of speciesCorrectionGroups) {
        for (const groupMember of group.members) {
          groupMemberRowIndexes.add(groupMember.rowIndex);
          const matched = effectiveMatchedRowsWithDiff[groupMember.rowIndex];
          const rowPlan = groupMemberRowPlanByRowIndex.get(groupMember.rowIndex);
          if (
            !matched ||
            matched.row.coreMeasurementID !== groupMember.coreMeasurementID ||
            !rowPlan ||
            rowPlan.targetID !== groupMember.coreMeasurementID ||
            !rowPlan.plan
          ) {
            throw new RevisionSpeciesCorrectionAssemblyError(
              `Species-correction group member mismatch at rowIndex ${groupMember.rowIndex} (CoreMeasurementID ${groupMember.coreMeasurementID}): the fresh plan and the submitted rows disagree.`
            );
          }
          speciesCorrectionMembers.push({
            rowIndex: groupMember.rowIndex,
            coreMeasurementID: groupMember.coreMeasurementID,
            plan: rowPlan.plan,
            newRow: buildAnalyzerRowFromChanges(matched.changes, 'revision-update')
          });
        }
      }

      // Preflight ALL groups before any mutation: a locked guard failure
      // here means zero writes have happened yet.
      const preparedCorrections =
        speciesCorrectionGroups.length > 0
          ? await prepareBulkSpeciesCorrections(
              connectionManager,
              {
                schema,
                plotID: normalizedPlotID,
                censusID: normalizedCensusID,
                groups: speciesCorrectionGroups,
                members: speciesCorrectionMembers,
                createdBy,
                role: session!.user.userStatus
              },
              transactionID
            )
          : null;

      // Fresh authorization is deliberately the LAST check before the first
      // write: every read above (plan re-analysis, group partition, prepare)
      // runs under lock but does not mutate, so re-checking access here is
      // what actually guards against a mid-request role/access revocation.
      await assertAuthorizationFresh();

      // Every row this apply is about to reject (genuine duplicates,
      // review-rejected rows with missing required fields, rows demoted by
      // the fresh TOCTOU re-check above) is parked as a StemGUID=NULL
      // failed-measurement row here, before any surviving row is written.
      // This is the fix for source rows vanishing with no DB trace: the
      // client-visible invalidRows count must always be backed by a
      // persisted row, not just an HTTP response field.
      let failedRowCount = 0;
      // True only when recordAuditedIngestionFailureRows actually inserted or
      // updated a physical row this call — NOT when every rejected row was an
      // unchanged same-attempt retry. Gates the ledger summary write below
      // (#507): a pure retry that persists nothing new must produce neither a
      // new audit row nor a new summary entry.
      let failurePersistenceChanged = false;
      if (effectiveInvalidRows.length > 0) {
        // Derived from (schema, plotID, censusID, uploadAttemptID) — NOT the
        // bulk plan hash, which carries no schema/plotID/censusID and would
        // let two independent uploads (including different censuses) derive
        // the same batchID and collide on insertIngestionFailureRows' UNIQUE
        // (UploadBatchID, SourceRowIndex). See shared/invalidrowintegrity.ts.
        const failureBatchID = deriveRevisionFailureBatchID(schema, normalizedPlotID, normalizedCensusID, uploadAttemptID);
        const failureRows = buildIngestionFailureRowsFromInvalid(
          effectiveInvalidRows,
          normalizedPlotID,
          normalizedCensusID,
          REVISION_UPLOAD_FILE_ID,
          failureBatchID
        );
        const failureAudit = await recordAuditedIngestionFailureRows({
          connectionManager,
          schema,
          rows: failureRows,
          transactionID,
          changedBy: createdBy.slice(0, CHANGED_BY_MAX_LENGTH),
          plotID: normalizedPlotID,
          censusID: normalizedCensusID
        });
        if (failureAudit.measurementIDs.length !== effectiveInvalidRows.length) {
          throw new RevisionFailureRowPersistenceError(
            `Revision failure-row persistence recorded ${failureAudit.measurementIDs.length} of ${effectiveInvalidRows.length} expected rejected row(s)`
          );
        }
        failedRowCount = failureAudit.measurementIDs.length;
        failurePersistenceChanged = failureAudit.insertedCount + failureAudit.updatedCount > 0;
      }

      let updatedCount = 0;
      let skippedCount = 0;
      const applyErrors: ApplyError[] = [];
      const updatedCoreMeasurementIDs: number[] = [];

      for (const [rowIndex, { row, changes }] of effectiveMatchedRowsWithDiff.entries()) {
        if (groupMemberRowIndexes.has(rowIndex)) {
          // Group members are written by applyPreparedBulkSpeciesCorrections
          // below (row-local fields first, then the tree correction), and
          // accounted for in updatedCount/skippedCount there — never here.
          continue;
        }

        if (Object.keys(changes).length === 0) {
          skippedCount++;
          continue;
        }

        const canonicalNewRow = buildAnalyzerRowFromChanges(changes, 'revision-update');

        // Per-row ledger entries are suppressed: bulk rows are revertable:false,
        // so the full beforeState/afterState JSON would be pure audit cost.
        // A single summary entry is written once the batch completes.
        await applyEditInTransaction(connectionManager, {
          dataType: 'measurementssummary',
          schema,
          plotID: normalizedPlotID,
          censusID: normalizedCensusID,
          targetID: row.coreMeasurementID,
          newRow: canonicalNewRow,
          expectedPlanHash: null,
          operationType: 'bulk-revision-row',
          revertable: false,
          writeLedger: false,
          refreshViews: false,
          createdBy,
          role: session!.user.userStatus,
          transactionID,
          schemaEnsured: true
        });

        updatedCount++;
        updatedCoreMeasurementIDs.push(row.coreMeasurementID);
      }

      // Correction writes run immediately after the ordinary-row loop (and
      // before duplicate deletion) so they stay adjacent to the row writes
      // they belong with. Nothing here catches/downgrades errors: a failure
      // rolls the whole outer transaction back.
      const speciesCorrections = preparedCorrections
        ? await applyPreparedBulkSpeciesCorrections(
            connectionManager,
            preparedCorrections,
            { schema, plotID: normalizedPlotID, censusID: normalizedCensusID },
            transactionID
          )
        : null;

      if (speciesCorrections) {
        updatedCount += speciesCorrections.updatedMemberCoreMeasurementIDs.length;
        updatedCoreMeasurementIDs.push(...speciesCorrections.updatedMemberCoreMeasurementIDs);

        // A submitted member that neither requested the correction nor
        // received a row-local write (e.g. an 'unchanged' sibling pulled in
        // by tree membership) counts toward skippedCount, never updatedCount.
        const updatedMemberIDs = new Set(speciesCorrections.updatedMemberCoreMeasurementIDs);
        const submittedMemberIDs = new Set(speciesCorrectionMembers.map(member => member.coreMeasurementID));
        for (const submittedID of submittedMemberIDs) {
          if (!updatedMemberIDs.has(submittedID)) skippedCount++;
        }
      }

      // --- Delete verified duplicates ---
      let deletedDuplicateCount = 0;
      const deletedDuplicateIDs: number[] = [];
      for (const dup of effectiveDuplicates) {
        const dupResult = await verifyAndDeleteDuplicate(connectionManager, schema, dup, normalizedCensusID, normalizedPlotID, transactionID, createdBy);
        deletedDuplicateCount += dupResult.deleted;
        if (dupResult.deleted > 0) {
          deletedDuplicateIDs.push(dup.coreMeasurementID);
        }
        if (dupResult.applyError) {
          throw new RevisionApplyConflictError(dupResult.applyError.error);
        }
      }

      let newRowIngestion: NewRowIngestionOutcome = { stagedCount: 0, insertedCount: 0, failedCount: 0 };
      if (confirmNewRows && normalizedNewRows.newRows.length > 0) {
        newRowIngestion = await insertNewRowsThroughPipeline(
          connectionManager,
          schema,
          normalizedPlotID,
          normalizedCensusID,
          normalizedNewRows.newRows.map(row => row.csvRow),
          transactionID,
          createdBy
        );
      }
      const { insertedCount } = newRowIngestion;
      failedRowCount += newRowIngestion.failedCount;
      const newRowsWereStored = newRowIngestion.stagedCount > 0;
      const unaccountedNewRowCount = Math.max(0, newRowIngestion.stagedCount - insertedCount - newRowIngestion.failedCount);
      for (let missing = 0; missing < unaccountedNewRowCount; missing++) {
        applyErrors.push({ coreMeasurementID: 0, error: 'A new row was neither inserted nor recorded as failed. Compare the file with the census.' });
      }

      if (updatedCount > 0 || newRowsWereStored || deletedDuplicateCount > 0 || speciesCorrections !== null) {
        const viewRefreshStartedAt = Date.now();
        ailogger.info(
          `${logPrefix} derived view refresh start (tx=${transactionID}, updated=${updatedCount}, inserted=${insertedCount}, deletedDuplicate=${deletedDuplicateCount})`
        );
        await refreshMeasurementViewsForScope(connectionManager, schema, normalizedPlotID, normalizedCensusID, transactionID);
        ailogger.info(`${logPrefix} derived view refresh complete in ${Date.now() - viewRefreshStartedAt}ms (tx=${transactionID})`);
      }

      // One batch-level ledger entry summarizes the whole apply. Row-level
      // state is intentionally NOT captured since bulk rows are not
      // revertable through the single-row revert path.
      //
      // TargetID is null for bulk rows: the batch has no single "target"
      // measurement. The affected CoreMeasurementIDs are captured in
      // BeforeState JSON, which is where filters/audit should read them from.
      //
      // insertedCount and failurePersistenceChanged are included here (#507)
      // so an insert-only or invalid-only batch — previously silent — also
      // gets a summary. A same-attempt retry where every rejected row was
      // already persisted unchanged (failurePersistenceChanged === false) and
      // nothing else mutated must NOT reach this branch: it has nothing new
      // to summarize.
      if (updatedCount > 0 || newRowsWereStored || deletedDuplicateCount > 0 || speciesCorrections !== null || failurePersistenceChanged) {
        const dedupedUpdatedCoreMeasurementIDs = Array.from(new Set(updatedCoreMeasurementIDs)).sort((a, b) => a - b);
        await writeEditOperation(
          connectionManager,
          schema,
          {
            operationType: 'bulk-revision-row',
            revertable: false,
            dataType: 'measurementssummary',
            targetID: null,
            plotID: normalizedPlotID,
            censusID: normalizedCensusID,
            planHash: bulkPlanHash,
            beforeState: [
              {
                table: 'bulk-revision-apply',
                primaryKey: 'bulkPlanHash',
                primaryKeyValue: bulkPlanHash,
                row: {
                  updatedCoreMeasurementIDs: dedupedUpdatedCoreMeasurementIDs,
                  deletedDuplicateCoreMeasurementIDs: deletedDuplicateIDs,
                  updatedCount,
                  skippedCount,
                  insertedCount,
                  deletedDuplicateCount,
                  ...(speciesCorrections ? { speciesCorrections } : {}),
                  ...(unaccountedNewRowCount > 0 ? { unaccountedNewRowCount } : {}),
                  // Only rendered by recentchangesexplorer.tsx when present —
                  // never written as 0 for an apply that rejected nothing.
                  failedRowCount
                }
              }
            ],
            afterState: [],
            createdBy
          },
          transactionID
        );
      }

      return { updatedCount, skippedCount, insertedCount, deletedDuplicateCount, failedRowCount, applyErrors, speciesCorrections, newRowsWereStored };
    });
    ailogger.info(`${logPrefix} transaction complete in ${Date.now() - transactionStartedAt}ms`);

    const response: ApplyResponse = {
      updatedCount: result.updatedCount,
      skippedCount: result.skippedCount,
      insertedCount: result.insertedCount,
      deletedDuplicateCount: result.deletedDuplicateCount,
      failedRowCount: result.failedRowCount,
      applyErrors: result.applyErrors,
      validationPending: result.updatedCount > 0 || result.newRowsWereStored || result.deletedDuplicateCount > 0 || result.speciesCorrections !== null,
      ...(result.speciesCorrections ? { speciesCorrections: result.speciesCorrections } : {})
    };

    ailogger.info(
      `${logPrefix} response ready in ${Date.now() - requestStartedAt}ms (updated=${response.updatedCount}, inserted=${response.insertedCount}, deletedDuplicate=${response.deletedDuplicateCount}, skipped=${response.skippedCount}, failed=${response.failedRowCount}, validationPending=${response.validationPending})`
    );
    return NextResponse.json(response, { status: HTTPResponses.OK });
  } catch (error: unknown) {
    const errorObj = error instanceof Error ? error : new Error(String(error));
    operationError = errorObj;
    ailogger.error(`${logPrefix} request failed after ${Date.now() - requestStartedAt}ms:`, errorObj);
    if (errorObj instanceof SessionExpiredError) {
      return NextResponse.json({ error: 'session expired' }, { status: HTTPResponses.UNAUTHORIZED });
    }
    if (errorObj instanceof ScopeAccessError) {
      return NextResponse.json({ error: 'scope forbidden' }, { status: HTTPResponses.FORBIDDEN });
    }
    if (errorObj instanceof ScopeLockHeldError) {
      return NextResponse.json({ error: errorObj.message }, { status: HTTPResponses.LOCKED });
    }
    if (errorObj instanceof ScopeBusyError) {
      return NextResponse.json({ error: errorObj.message }, { status: HTTPResponses.LOCKED });
    }
    if (errorObj instanceof RoleForbiddenFieldError) {
      return NextResponse.json({ error: 'role forbidden field', fields: errorObj.fields, role: errorObj.role }, { status: HTTPResponses.FORBIDDEN });
    }
    if (errorObj instanceof RevisionApplyPlanHashMismatchError) {
      return NextResponse.json(
        {
          error: 'plan hash mismatch',
          freshPlan: errorObj.freshPlan,
          freshInvalidRows: errorObj.freshInvalidRows,
          freshInvalidRowsIntegrityHash: errorObj.freshInvalidRowsIntegrityHash
        },
        { status: HTTPResponses.CONFLICT }
      );
    }
    if (errorObj instanceof BulkPlanUnapplicableError) {
      return NextResponse.json({ error: 'plan not applicable', blockingErrors: errorObj.blockingErrors }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (errorObj instanceof MeasurementResolutionError) {
      return NextResponse.json({ error: errorObj.message, subject: errorObj.subject, reason: errorObj.reason }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (errorObj instanceof InvalidClearError) {
      return NextResponse.json({ error: 'invalid clear', field: errorObj.field }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (errorObj instanceof InvalidFieldValueError) {
      return NextResponse.json({ error: 'invalid field value', field: errorObj.field }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (errorObj instanceof RevisionStagingIntegrityError) {
      return NextResponse.json({ error: errorObj.message }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (errorObj instanceof RevisionFailureRowPersistenceError) {
      return NextResponse.json({ error: errorObj.message }, { status: HTTPResponses.UNPROCESSABLE_ENTITY });
    }
    if (errorObj instanceof BulkSpeciesCorrectionUnresolvedMeasurementError) {
      ailogger.error(`${logPrefix} species-correction member unresolved`, errorObj, {
        coreMeasurementID: errorObj.coreMeasurementID,
        reason: errorObj.reason
      });
      return NextResponse.json(
        { error: SPECIES_CORRECTION_MEMBER_UNRESOLVED_MESSAGE, code: SPECIES_CORRECTION_MEMBER_UNRESOLVED_CODE },
        { status: HTTPResponses.UNPROCESSABLE_ENTITY }
      );
    }
    if (errorObj instanceof SpeciesCorrectionWriteConflictError) {
      return NextResponse.json(
        { error: SPECIES_CORRECTION_CONFLICT_MESSAGE, code: SPECIES_CORRECTION_CONFLICT_CODE },
        { status: HTTPResponses.UNPROCESSABLE_ENTITY }
      );
    }
    // Server-assembly/transaction-internal failures below are always a
    // server-side bug, never user-correctable state: the client gets fixed
    // guidance, never raw message/reason/SQL/transaction-ID internals.
    if (errorObj instanceof BulkSpeciesCorrectionInputError) {
      ailogger.error(`${logPrefix} species-correction batch assembly failure`, errorObj, { reason: errorObj.reason });
      return NextResponse.json(
        { error: SPECIES_CORRECTION_SERVER_FAILURE_MESSAGE, code: SPECIES_CORRECTION_SERVER_FAILURE_CODE },
        { status: HTTPResponses.INTERNAL_SERVER_ERROR }
      );
    }
    if (errorObj instanceof BulkSpeciesCorrectionApplyScopeMismatchError) {
      ailogger.error(`${logPrefix} species-correction batch apply scope mismatch`, errorObj, { reason: errorObj.reason });
      return NextResponse.json(
        { error: SPECIES_CORRECTION_SERVER_FAILURE_MESSAGE, code: SPECIES_CORRECTION_SERVER_FAILURE_CODE },
        { status: HTTPResponses.INTERNAL_SERVER_ERROR }
      );
    }
    if (errorObj instanceof RevisionSpeciesCorrectionAssemblyError) {
      ailogger.error(`${logPrefix} species-correction batch assembly failure`, errorObj);
      return NextResponse.json(
        { error: SPECIES_CORRECTION_SERVER_FAILURE_MESSAGE, code: SPECIES_CORRECTION_SERVER_FAILURE_CODE },
        { status: HTTPResponses.INTERNAL_SERVER_ERROR }
      );
    }
    if (errorObj instanceof SpeciesCorrectionGroupMemberContextError) {
      ailogger.error(`${logPrefix} species-correction group-member write context rejected`, errorObj);
      return NextResponse.json(
        { error: SPECIES_CORRECTION_SERVER_FAILURE_MESSAGE, code: SPECIES_CORRECTION_SERVER_FAILURE_CODE },
        { status: HTTPResponses.INTERNAL_SERVER_ERROR }
      );
    }
    if (errorObj instanceof SpeciesCorrectionTransactionMismatchError) {
      ailogger.error(`${logPrefix} species-correction transaction mismatch`, errorObj, {
        preparedTransactionID: errorObj.preparedTransactionID,
        applyTransactionID: errorObj.applyTransactionID
      });
      return NextResponse.json(
        { error: SPECIES_CORRECTION_SERVER_FAILURE_MESSAGE, code: SPECIES_CORRECTION_SERVER_FAILURE_CODE },
        { status: HTTPResponses.INTERNAL_SERVER_ERROR }
      );
    }
    if (errorObj instanceof ChangelogWriteError) {
      return NextResponse.json({ error: 'Unable to record revision history. Please retry.' }, { status: HTTPResponses.INTERNAL_SERVER_ERROR });
    }
    if (errorObj instanceof RevisionApplyConflictError) {
      return NextResponse.json({ error: errorObj.message }, { status: HTTPResponses.CONFLICT });
    }
    if (errorObj instanceof TransactionCommitOutcomeUnknownError) {
      return NextResponse.json({ error: errorObj.message }, { status: HTTPResponses.INTERNAL_SERVER_ERROR });
    }
    return NextResponse.json({ error: INTERNAL_SERVER_ERROR_MESSAGE }, { status: HTTPResponses.INTERNAL_SERVER_ERROR });
  } finally {
    try {
      await connectionManager.closeConnection();
    } catch (closeError) {
      if (operationError === undefined) throw closeError;
      ailogger.error(`${logPrefix} failed to close connection after the primary error:`, toError(closeError));
    }
  }
}
