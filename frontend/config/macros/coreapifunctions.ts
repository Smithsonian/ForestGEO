import { NextRequest, NextResponse } from 'next/server';
import ConnectionManager from '@/lib/db/connectionmanager';
import { AllTaxonomiesViewQueryConfig, handleUpsertForSlices } from '@/components/processors/processorhelperfunctions';
import MapperFactory from '@/config/datamapper';
import { handleUpsert, type UpsertOperation } from '@/config/utils';
import { format, type ResultSetHeader } from 'mysql2/promise';
import { HTTPResponses } from '@/config/macros';
import { handleError } from '@/lib/errorhandler';
import { FamilyResult, GenusResult, SpeciesResult } from '@/lib/db/definitions/taxonomies';
import { getCookie } from '@/app/actions/cookiemanager';
import { insertIngestionFailureRows } from '@/config/measurementerrors';
import { auth } from '@/auth';
import { authenticatedSessionIdentity } from '@/lib/changelog/identity';
import { assertSessionMayEdit, PendingUserEditForbiddenError } from '@/config/editplan/authorization';
import type { Session } from 'next-auth';
import { ChangelogOperation, recordMutation } from '@/lib/changelog/record-mutation';
import { safeEscapeId, safeFormatQuery } from '@/lib/db/sqlsecurity';
import { trimReferenceTextFields } from '@/lib/reference-text';
import type { TxExecutor } from '@/lib/db/connectionmanager';
import { getCensusDatesError, getCensusOverlapError, getNewCensusOverlapError } from '@/config/censuswindow';
import { loadNeighbourCensusWindows, reopenValidationOutsideCensusWindow } from '@/lib/census/censusdateedit';
import { validateChangedPlotColumns, validateNewPlotColumns, type PlotFieldErrors } from '@/lib/plots/plot-validation';
import { dataTooLongMessage } from '@/lib/db/datatoolong';
import { FORM_DIMENSION_LABELS, fractionalQuadratDimensionError } from '@/lib/ingestion/quadrat-dimension-validation';
import { copyActivePersonnelFromPreviousCensus } from '@/lib/census/censuspersonnelrollover';
import { countMeasurementsLinkedTo, describeLinkedMeasurements, MeasurementOwnerKind } from '@/lib/census/linkedmeasurements';
import { toCalendarDayString, type CalendarDayInput } from '@/config/dateformats';
import { FOREIGN_KEY_CONFLICT_MESSAGE, hasErrorCode } from '@/lib/errorhelpers';

// Mapping from dataType to primary key column name
const PRIMARY_KEY_MAP: Record<string, string> = {
  failedmeasurements: 'FailedMeasurementID',
  coremeasurements: 'CoreMeasurementID',
  attributes: 'Code',
  census: 'CensusID',
  cmattributes: 'CMAID',
  family: 'FamilyID',
  genus: 'GenusID',
  personnel: 'PersonnelID',
  plots: 'PlotID',
  quadrats: 'QuadratID',
  species: 'SpeciesID',
  stems: 'StemGUID',
  stemtaxonomiesview: 'StemGUID',
  trees: 'TreeID',
  rolemapping: 'RoleMappingID',
  roles: 'RoleID',
  sites: 'SiteID'
};

const MEASUREMENT_PATCH_BLOCKED_DATATYPES = new Set(['measurementssummary', 'failedmeasurements']);

/**
 * dataTypes a grid may mutate through this handler. The set is an allowlist, so
 * a name absent here is a 405 rather than an attempt to write a table the app
 * does not intend to expose.
 *
 * Membership tracks what the client can actually reach (the grids in
 * components/datagrids/applications) intersected with what exists as a writable
 * base table. Deliberately absent:
 *   - `stemtaxonomiesview` — a VIEW, and its grid is `locked`.
 *   - `unifiedchangelog` — its grid is `locked`; the audit log is append-only
 *     and must never be editable through a grid.
 *   - `measurementssummary_staging` — a read-only alias in the fixeddatafilter
 *     query; no such table exists in any schema, so a mutation could only 500.
 *   - `sites` / `users` — the admin grids rewrite every mutation to
 *     /api/administrative/fetch/*, and they live in `catalog`, not a site schema.
 */
const MUTABLE_METADATA_DATA_TYPES = new Set([
  'alltaxonomiesview',
  'attributes',
  'census',
  'personnel',
  'plots',
  'quadratpersonnel',
  'quadrats',
  'roles',
  'sitespecificvalidations',
  'species',
  'specieslimits',
  // Materialized base table, not a view, and its grid is not `locked`.
  'viewfulltable'
]);
// measurementssummary is a base table whose grid creates new rows via POST
// (measurementscommons::createNewRowPost). PATCH stays blocked for it by
// MEASUREMENT_PATCH_BLOCKED_DATATYPES, which routes edits through /api/edits/*.
const POST_DATA_TYPES = new Set([...MUTABLE_METADATA_DATA_TYPES, 'failedmeasurements', 'measurementssummary']);
const DELETE_DATA_TYPES = new Set([...MUTABLE_METADATA_DATA_TYPES, 'failedmeasurements', 'measurementssummary']);
const MYSQL_SIGNED_INT_MAX = 2_147_483_647;
const QUADRAT_IDENTITY_COLUMNS = ['PlotID', PRIMARY_KEY_MAP.quadrats, 'QuadratName'];

// Rows whose delete would remove, or leave dangling, the measurements that use them.
const MEASUREMENT_OWNER_KIND_BY_DATA_TYPE: Record<string, MeasurementOwnerKind> = {
  species: MeasurementOwnerKind.Species,
  quadrats: MeasurementOwnerKind.Quadrat,
  attributes: MeasurementOwnerKind.StemCode
};

// A census being created has no CensusID yet, so no existing census is excluded from its neighbours.
const NO_CENSUS_ID = 0;

// demapData runs the grid's boolean `censusActive` through booleanToBit, so the
// demapped flag is 1/0 rather than true/false.
const CENSUS_ACTIVE_ENABLED = 1;
const CENSUS_ACTIVE_DISABLED = 0;
const INACTIVE_CENSUS_MESSAGE = 'This census is no longer active. Reload the page and try again.';
const CENSUS_OF_ANOTHER_PLOT_MESSAGE = 'This census belongs to a different plot than the one being edited. Reload the page and try again.';

type MutationMethod = 'PATCH' | 'POST' | 'DELETE';
type RowLookup = { column: string; value: unknown };

class MutationRequestError extends Error {
  readonly status: HTTPResponses;

  constructor(message: string, status: HTTPResponses = HTTPResponses.INVALID_REQUEST) {
    super(message);
    this.name = 'MutationRequestError';
    this.status = status;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function readMutationBody(request: NextRequest, method: MutationMethod): Promise<{ newRow: Record<string, unknown>; oldRow?: Record<string, unknown> }> {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    throw new MutationRequestError('Request body must be valid JSON');
  }

  if (!isRecord(body) || !isRecord(body.newRow)) {
    throw new MutationRequestError('Request body must contain a newRow object');
  }
  if (method === 'PATCH' && !isRecord(body.oldRow)) {
    throw new MutationRequestError('PATCH request body must contain an oldRow object');
  }
  return { newRow: body.newRow, oldRow: isRecord(body.oldRow) ? body.oldRow : undefined };
}

function assertMutableDataType(method: MutationMethod, dataType: string): void {
  const allowed = method === 'POST' ? POST_DATA_TYPES : method === 'DELETE' ? DELETE_DATA_TYPES : MUTABLE_METADATA_DATA_TYPES;
  if (!allowed.has(dataType)) {
    throw new MutationRequestError(`${method} is not supported for data type ${dataType}`, HTTPResponses.METHOD_NOT_ALLOWED);
  }
}

function parseOptionalPositiveInt(value: string | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!/^[1-9]\d*$/.test(value)) throw new MutationRequestError(`${label} must be a positive integer`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > MYSQL_SIGNED_INT_MAX) {
    throw new MutationRequestError(`${label} is outside the supported integer range`);
  }
  return parsed;
}

// The grids read `message` on a failed delete and `error` elsewhere, so a refusal carries both.
function mutationErrorResponse(error: MutationRequestError): NextResponse {
  return NextResponse.json({ error: error.message, message: error.message }, { status: error.status });
}

function refuseFractionalQuadratDimensions(quadrat: Record<string, unknown>): void {
  const message = fractionalQuadratDimensionError(
    String(quadrat.QuadratName ?? ''),
    { dimx: quadrat.DimensionX, dimy: quadrat.DimensionY },
    FORM_DIMENSION_LABELS
  );
  if (message) throw new MutationRequestError(message);
}

function refuseBooleanQuadratPlotID(row: Record<string, unknown>): void {
  if (Object.entries(row).some(([key, value]) => key.toLowerCase() === 'plotid' && typeof value === 'boolean')) {
    throw new MutationRequestError('Quadrat plot ID must be a positive integer');
  }
}

function validateQuadratWrite(quadrat: Record<string, unknown>): void {
  const invalidFields = Object.keys(quadrat).some(
    key => !/^[A-Za-z0-9_]+$/.test(key) || QUADRAT_IDENTITY_COLUMNS.some(column => key !== column && key.toLowerCase() === column.toLowerCase())
  );
  if (invalidFields) throw new MutationRequestError('Invalid quadrat fields');

  const { PlotID, QuadratName } = quadrat;
  if (typeof PlotID !== 'number' && typeof PlotID !== 'string') {
    throw new MutationRequestError('Quadrat plot ID must be a positive integer');
  }
  parseOptionalPositiveInt(String(PlotID), 'Quadrat plot ID');
  if (typeof QuadratName !== 'string' || !QuadratName.trim()) throw new MutationRequestError('Quadrat name cannot be blank');
  refuseFractionalQuadratDimensions(quadrat);
}

async function executeQuadratWrite(tx: TxExecutor, sql: string): Promise<ResultSetHeader> {
  try {
    return await tx.query<ResultSetHeader>(sql);
  } catch (error) {
    if (hasErrorCode(error, 'ER_NO_REFERENCED_ROW_2')) throw new MutationRequestError('Quadrat plot does not exist');
    throw error;
  }
}

function mutationRefusalFrom(error: unknown): MutationRequestError | undefined {
  if (error instanceof MutationRequestError) return error;
  const tooLongMessage = dataTooLongMessage(error);
  return tooLongMessage ? new MutationRequestError(tooLongMessage) : undefined;
}

const SPECIES_LIMIT_SCOPE_COLUMNS = ['PlotID', 'CensusID'] as const;
const SPECIES_LIMIT_SCOPE_CHANGED_MESSAGE =
  'This species limit belongs to a different census or plot than the one being edited. Reload the page and try again.';

function refuseSpeciesLimitScopeChange(requestedChanges: Record<string, unknown>, storedRow: Record<string, unknown>): void {
  const wouldMove = SPECIES_LIMIT_SCOPE_COLUMNS.some(column => {
    const requested = requestedChanges[column];
    return requested !== undefined && requested !== null && Number(requested) !== Number(storedRow[column]);
  });
  if (wouldMove) throw new MutationRequestError(SPECIES_LIMIT_SCOPE_CHANGED_MESSAGE, HTTPResponses.CONFLICT);
}

function refuseInvalidPlot(fieldErrors: PlotFieldErrors): void {
  const messages = Object.values(fieldErrors);
  if (messages.length > 0) throw new MutationRequestError(messages.join(' '));
}

async function refuseCensusNotActiveInPlot(tx: TxExecutor, schema: string, plotID: number, censusID: number): Promise<void> {
  const [census] = await loadPersistedRows(tx, schema, 'census', [{ column: 'CensusID', value: censusID }]);
  if (!census) throw new MutationRequestError(`No census found for CensusID=${censusID}`, HTTPResponses.NOT_FOUND);
  if (Number(census.PlotID) !== plotID) throw new MutationRequestError(CENSUS_OF_ANOTHER_PLOT_MESSAGE, HTTPResponses.CONFLICT);
  if (!census.IsActive) throw new MutationRequestError(INACTIVE_CENSUS_MESSAGE, HTTPResponses.CONFLICT);
}

async function refuseInvalidNewCensusWindow(tx: TxExecutor, schema: string, censusRow: Record<string, unknown>): Promise<void> {
  const { StartDate, EndDate } = censusRow;
  const isAbsent = (date: unknown) => date === undefined || date === null;
  if (isAbsent(StartDate) && isAbsent(EndDate)) return;
  const dateError = getCensusDatesError(StartDate, EndDate);
  if (dateError) throw new MutationRequestError(dateError);
  const neighbours = await loadNeighbourCensusWindows(tx, schema, {
    censusID: NO_CENSUS_ID,
    plotID: Number(censusRow.PlotID),
    plotCensusNumber: Number(censusRow.PlotCensusNumber)
  });
  const overlapError = getNewCensusOverlapError(
    { startDate: StartDate as string, endDate: (EndDate ?? null) as string | null },
    Number(censusRow.PlotCensusNumber),
    neighbours
  );
  if (overlapError) throw new MutationRequestError(overlapError);
}

async function refuseDeleteWhileMeasurementsLinked(tx: TxExecutor, schema: string, kind: MeasurementOwnerKind, id: number | string): Promise<void> {
  const owner = { kind, id };
  const measurementCount = await countMeasurementsLinkedTo(tx, schema, owner);
  if (measurementCount > 0) throw new MutationRequestError(describeLinkedMeasurements(owner, measurementCount), HTTPResponses.CONFLICT);
}

/**
 * Resolves the changelog's PlotID scope from the row itself. Most tables the
 * grids mutate carry a PlotID column; for `plots` it is the record's own key.
 * Tables without one (attributes, personnel, family, genus, roles, sites) get
 * NULL — recordMutation normalizes a missing/zero id rather than inventing a
 * plot the change did not belong to.
 */
function changelogPlotID(rowData: Record<string, unknown> | undefined): number | null {
  const value = rowData?.PlotID;
  return value === undefined || value === null ? null : Number(value);
}

/**
 * One created row awaiting its changelog entry. A POST branch knows which table
 * it wrote, but only learns the RecordID after the insert returns, so the audit
 * write is deferred to the end of the same transaction.
 */
interface CreatedRowAudit {
  /** The table actually written — not the view or dataType the request named. */
  tableName: string;
  lookup: RowLookup[];
  recordIDColumns: string[];
}

/**
 * Records one slice of an `alltaxonomiesview` write against its real table.
 * The view spans family, genus and species; a family edit filed under the view's
 * name is the same invisibility this audit exists to remove.
 *
 * An upsert overwrites the row before anything can read it, so an UPDATE here
 * carries no prior state — see recordMutation's oldRowState contract.
 *
 * Returns whether it actually recorded a mutation (false for an 'unchanged'
 * slice), so a caller upserting multiple slices has one source of truth for
 * whether any of them changed, instead of re-deriving it from `operation`.
 */
async function recordTaxonomySliceUpsert(
  tx: TxExecutor,
  schema: string,
  slice: { sliceKey: string; id: number; operation: UpsertOperation; rowData: Record<string, unknown> },
  changedBy: string
): Promise<boolean> {
  if (slice.operation === 'unchanged') return false;
  const persistedRow = await loadSinglePersistedRow(tx, schema, slice.sliceKey, [
    { column: `${slice.sliceKey.charAt(0).toUpperCase()}${slice.sliceKey.slice(1)}ID`, value: slice.id }
  ]);
  const shared = { tx, schema, tableName: slice.sliceKey, recordID: slice.id, changedBy, plotID: null, censusID: null };
  await recordMutation(
    slice.operation === 'inserted'
      ? { ...shared, operation: ChangelogOperation.INSERT, newRowState: persistedRow }
      : { ...shared, operation: ChangelogOperation.UPDATE, oldRowState: null, newRowState: persistedRow }
  );
  return true;
}

/** One removed row awaiting its changelog entry. */
interface DeletedRowAudit {
  /** The table actually emptied — not the view or dataType the request named. */
  tableName: string;
  recordID: string;
  rowState: Record<string, unknown>;
}

const FAILED_MEASUREMENT_PREDICATE = 'StemGUID IS NULL';

function buildLookupPredicate(lookup: RowLookup[]): { sql: string; values: unknown[] } {
  if (lookup.length === 0) throw new Error('At least one row lookup column is required');
  return {
    sql: lookup.map(item => `${safeEscapeId(item.column)} = ?`).join(' AND '),
    values: lookup.map(item => item.value)
  };
}

async function loadSinglePersistedRow(
  tx: TxExecutor,
  schema: string,
  tableName: string,
  lookup: RowLookup[],
  options: { forUpdate?: boolean } = {}
): Promise<Record<string, unknown>> {
  const rows = await loadPersistedRows(tx, schema, tableName, lookup, options);
  if (rows.length === 0) {
    throw new RowNotFoundError(`No ${tableName} row found for ${lookup.map(item => `${item.column}=${String(item.value)}`).join(', ')}`);
  }
  return rows[0];
}

async function loadPersistedRows(
  tx: TxExecutor,
  schema: string,
  tableName: string,
  lookup: RowLookup[],
  options: { forUpdate?: boolean } = {}
): Promise<Record<string, unknown>[]> {
  const predicate = buildLookupPredicate(lookup);
  const selectSQL = safeFormatQuery(
    schema,
    `SELECT * FROM ??.${safeEscapeId(tableName)} WHERE ${predicate.sql} LIMIT 2${options.forUpdate ? ' FOR UPDATE' : ''}`
  );
  const rows: Record<string, unknown>[] = await tx.query(selectSQL, predicate.values);
  if (rows.length > 1) {
    throw new MutationRequestError(`Mutation target for ${tableName} is ambiguous`, HTTPResponses.CONFLICT);
  }
  return rows;
}

function recordIDFromRow(row: Record<string, unknown>, columns: string[]): string {
  return columns.map(column => String(row[column])).join('-');
}

function rowStatesDiffer(before: Record<string, unknown>, after: Record<string, unknown>): boolean {
  return JSON.stringify(before) !== JSON.stringify(after);
}

/**
 * Reads the rows a DELETE is about to remove, so the changelog records their
 * real prior state rather than the client's payload. The grid sends only the row
 * the user was looking at; for the dependent tables a measurement delete also
 * clears, it describes nothing at all. Selecting first also means a delete that
 * matches no row logs nothing, instead of asserting a removal that never
 * happened.
 *
 * Runs on the mutation's own connection, so it observes the transaction's view.
 */
async function captureRowsForDeletion(
  tx: TxExecutor,
  schema: string,
  tableName: string,
  keyColumn: string,
  keyValue: unknown,
  options: { recordIDColumns?: string[]; extraPredicate?: string } = {}
): Promise<DeletedRowAudit[]> {
  const { recordIDColumns = [keyColumn], extraPredicate } = options;
  const predicate = `${safeEscapeId(keyColumn)} = ?${extraPredicate ? ` AND ${extraPredicate}` : ''}`;
  const selectSQL = safeFormatQuery(schema, `SELECT * FROM ??.${safeEscapeId(tableName)} WHERE ${predicate} FOR UPDATE`);
  const rows: Record<string, unknown>[] = await tx.query(selectSQL, [keyValue]);

  return rows.map(row => ({
    tableName,
    // Composite keys (measurement_error_log is keyed on MeasurementID+ErrorID)
    // are joined so one changelog row still identifies exactly one table row.
    recordID: recordIDColumns.map(column => String(row[column])).join('-'),
    rowState: row
  }));
}

/**
 * A DELETE handler has no census in scope, so the changelog takes the census the
 * removed row itself belonged to. Tables without the column record NULL.
 */
function changelogCensusID(rowData: Record<string, unknown> | undefined): number | null {
  const value = rowData?.CensusID;
  return value === undefined || value === null ? null : Number(value);
}

/**
 * `withRouteAuthz` has already resolved and validated the session by the time a
 * handler runs, but its Handler type does not pass the session through. Reading
 * it again here costs one extra `auth()` per mutating request; widening the
 * Handler type would instead touch every wrapped route in the app.
 */
async function changelogChangedBy(): Promise<string> {
  return authenticatedSessionIdentity((await auth())?.user);
}

/**
 * Raised when a PATCH UPDATE matches/changes no row, so the mutation cannot be
 * reported as a success. Carries the HTTP status the route should surface,
 * mirroring the ArcgisImportSessionError pattern in lib/arcgis/import-session.ts.
 */
class RowNotFoundError extends Error {
  readonly status: HTTPResponses;

  constructor(message: string) {
    super(message);
    this.name = 'RowNotFoundError';
    this.status = HTTPResponses.NOT_FOUND;
  }
}

export async function PATCH(request: NextRequest, props: { params: Promise<{ dataType: string; slugs?: string[] }> }) {
  const { dataType, slugs } = await props.params;
  const [schema, gridID, plotIDSlug, censusIDSlug] = slugs ?? [];
  if (!schema || !gridID) throw new Error('no schema or gridID provided');

  // Measurement editing is handled exclusively by POST /api/edits/preview +
  // POST /api/edits/apply. The legacy PATCH path is rejected at the public
  // boundary so the preview/drift/ledger contract can't be bypassed by a
  // crafted request. If an internal call site ever needs to skip preview,
  // it must invoke config/editplan/apply::applyEditInTransaction directly —
  // never through this route.
  if (MEASUREMENT_PATCH_BLOCKED_DATATYPES.has(dataType)) {
    return NextResponse.json(
      {
        error: 'measurement edits must go through /api/edits/preview and /api/edits/apply'
      },
      { status: HTTPResponses.METHOD_NOT_ALLOWED }
    );
  }

  const connectionManager = ConnectionManager.getInstance();

  try {
    assertMutableDataType('PATCH', dataType);
    if (dataType === 'census') {
      try {
        assertSessionMayEdit((await auth()) as Session);
      } catch (error) {
        if (error instanceof PendingUserEditForbiddenError) {
          return NextResponse.json({ error: error.message }, { status: HTTPResponses.FORBIDDEN });
        }
        throw error;
      }
    }
    const { newRow, oldRow } = await readMutationBody(request, 'PATCH');
    const primaryKeyColumn = PRIMARY_KEY_MAP[dataType] || gridID.charAt(0).toUpperCase() + gridID.substring(1);
    const demappedGridID = primaryKeyColumn;

    // Resolved before the transaction opens so the auth round-trip never holds a
    // pooled connection.
    const changedBy = await changelogChangedBy();

    const { updateIDs, changed } = await connectionManager.withTransaction(async tx => {
      if (dataType === 'alltaxonomiesview') {
        let queryConfig;
        switch (dataType) {
          case 'alltaxonomiesview':
            queryConfig = AllTaxonomiesViewQueryConfig;
            break;
          default:
            throw new Error('Incorrect view call');
        }

        // recordTaxonomySliceUpsert's own return value is the one source of truth for
        // whether a slice changed; the view as a whole changed iff any slice did.
        let slicesChanged = false;
        const sliceIDs = await handleUpsertForSlices(connectionManager, schema, { ...oldRow, ...newRow }, queryConfig, tx.id, async slice => {
          const sliceChanged = await recordTaxonomySliceUpsert(tx, schema, slice as Parameters<typeof recordTaxonomySliceUpsert>[2], changedBy);
          slicesChanged = slicesChanged || sliceChanged;
        });
        return { updateIDs: sliceIDs, changed: slicesChanged };
      }

      const mapper = MapperFactory.getMapper<any, any>(dataType);
      const oldRowData = mapper.demapData([oldRow!])[0];
      const previousGridIDKey = oldRowData?.[demappedGridID];
      if (previousGridIDKey === undefined || previousGridIDKey === null || previousGridIDKey === '') {
        throw new MutationRequestError(`oldRow must contain ${demappedGridID}`);
      }

      const beforeLookup: RowLookup[] = [{ column: demappedGridID, value: previousGridIDKey }];
      if (dataType === 'attributes' && oldRowData.IsActive !== undefined && oldRowData.IsActive !== null) {
        beforeLookup.push({ column: 'IsActive', value: oldRowData.IsActive });
      }
      const persistedBefore = await loadSinglePersistedRow(tx, schema, dataType, beforeLookup, { forUpdate: true });
      if (dataType === 'quadrats') refuseBooleanQuadratPlotID(newRow);
      const rawRequestedChanges = mapper.demapData([newRow])[0];
      const requestedChanges = trimReferenceTextFields(dataType, rawRequestedChanges);
      if (dataType === 'attributes') {
        // An untouched code is the row's primary key and may be referenced elsewhere; only a code the
        // user actually edited is normalized, so re-saving a legacy row never silently renames its key.
        if (rawRequestedChanges.Code === previousGridIDKey) requestedChanges.Code = rawRequestedChanges.Code;
        else if (typeof requestedChanges.Code === 'string' && requestedChanges.Code === '') throw new MutationRequestError('Attribute code cannot be blank');
      }
      if (dataType === 'specieslimits') refuseSpeciesLimitScopeChange(requestedChanges, persistedBefore);
      const newRowData = { ...persistedBefore, ...requestedChanges };
      const censusDatesRequested = dataType === 'census' && ('StartDate' in requestedChanges || 'EndDate' in requestedChanges);
      if (censusDatesRequested) {
        const dateError = getCensusDatesError(newRowData.StartDate, newRowData.EndDate);
        if (dateError) throw new MutationRequestError(dateError);
        // A partial PATCH may leave one date as a mysql2 UTC-midnight Date. Serialize
        // both as calendar days so SQL formatting cannot shift the untouched date.
        newRowData.StartDate = toCalendarDayString(newRowData.StartDate as CalendarDayInput);
        newRowData.EndDate = toCalendarDayString(newRowData.EndDate as CalendarDayInput);
        const neighbours = await loadNeighbourCensusWindows(tx, schema, {
          censusID: Number(previousGridIDKey),
          plotID: Number(persistedBefore.PlotID),
          plotCensusNumber: Number(persistedBefore.PlotCensusNumber)
        });
        const overlapError = getCensusOverlapError({ startDate: newRowData.StartDate as string, endDate: newRowData.EndDate as string | null }, neighbours);
        if (overlapError) throw new MutationRequestError(overlapError);
      }
      const { [demappedGridID]: updatedGridIDKey, ...remainingProperties } = newRowData;

      let dataToUpdate;
      // Set when the personnel branch inserts or deletes a censusactivepersonnel
      // relation. The personnel row itself may be byte-for-byte unchanged (the
      // grid re-sends the whole row for any edit), so this has to be tracked
      // separately from the rowStatesDiffer check at the end.
      let relationChanged = false;
      const censusCookie = await getCookie('censusID');
      // The census cookie is CLEARED by writing an empty string rather than by
      // deleting it (components/sidebar/censusselector, useOrgCensusDispatch), so
      // a blank value means "no census selected" — not a malformed one. Rejecting
      // it would 400 every metadata edit made before a census is chosen.
      const censusID = parseOptionalPositiveInt(censusCookie?.trim() || undefined, 'Census context');

      if (dataType === 'plots') {
        refuseInvalidPlot(validateChangedPlotColumns(requestedChanges, persistedBefore));
        const { NumQuadrats, ...plotTrimmed } = newRowData;
        dataToUpdate = plotTrimmed;
      } else if (dataType === 'attributes') {
        dataToUpdate = {
          [demappedGridID]: updatedGridIDKey,
          ...remainingProperties
        };
      } else if (['quadrats', 'species'].includes(dataType)) {
        const { CensusID, ...specTrimmed } = newRowData;
        dataToUpdate = specTrimmed;
        if (dataType === 'quadrats') validateQuadratWrite(dataToUpdate);
      } else if (dataType === 'personnel') {
        const personnelTrimmed = { ...newRowData };
        delete personnelTrimmed.CensusActive;
        // Read the flag from the DEMAPPED row, not the raw body: the grid sends
        // RDS-shaped keys (`censusActive`), and every other field in this handler
        // goes through demapData. Matching the raw body against `CensusActive`
        // never fired, so the toggle silently persisted nothing and still
        // reported success.
        const hasCensusActiveFlag = Object.prototype.hasOwnProperty.call(requestedChanges, 'CensusActive');
        const desiredActive = requestedChanges.CensusActive;
        if (hasCensusActiveFlag && desiredActive !== CENSUS_ACTIVE_ENABLED && desiredActive !== CENSUS_ACTIVE_DISABLED) {
          throw new MutationRequestError('censusActive must be a boolean');
        }
        // Any edit re-sends the whole row, flag included. Only a flag that differs
        // from the row the user saw (an absent one differs) is a toggle; anything
        // else must not add or remove a census link.
        const isCensusActiveToggle = hasCensusActiveFlag && desiredActive !== oldRowData.CensusActive;
        if (isCensusActiveToggle) {
          // The toggle acts on the plot and census the request names, never on the
          // census cookie: that cookie is shared by every open tab.
          const toggledPlotID = parseOptionalPositiveInt(plotIDSlug, 'Plot ID');
          const toggledCensusID = parseOptionalPositiveInt(censusIDSlug, 'Census ID');
          if (!toggledCensusID) throw new MutationRequestError('Census context required to update personnel census activity');
          if (!toggledPlotID) throw new MutationRequestError('Plot context required to update personnel census activity');
          await refuseCensusNotActiveInPlot(tx, schema, toggledPlotID, toggledCensusID);

          const relationLookup = [
            { column: 'CensusID', value: toggledCensusID },
            { column: 'PersonnelID', value: previousGridIDKey }
          ];
          const existingRelation = (await loadPersistedRows(tx, schema, 'censusactivepersonnel', relationLookup, { forUpdate: true }))[0];

          if (desiredActive === CENSUS_ACTIVE_ENABLED && !existingRelation) {
            const insertResult = await tx.query(safeFormatQuery(schema, 'INSERT INTO ??.censusactivepersonnel (CensusID, PersonnelID) VALUES (?, ?)'), [
              toggledCensusID,
              previousGridIDKey
            ]);
            const persistedRelation = await loadSinglePersistedRow(tx, schema, 'censusactivepersonnel', [{ column: 'CAPID', value: insertResult.insertId }]);
            relationChanged = true;
            await recordMutation({
              tx,
              schema,
              tableName: 'censusactivepersonnel',
              recordID: persistedRelation.CAPID as string | number,
              operation: ChangelogOperation.INSERT,
              newRowState: persistedRelation,
              changedBy,
              censusID: toggledCensusID
            });
          } else if (desiredActive === CENSUS_ACTIVE_DISABLED && existingRelation) {
            const deleteSQL = safeFormatQuery(schema, 'DELETE FROM ??.censusactivepersonnel WHERE CAPID = ?');
            await tx.query(deleteSQL, [existingRelation.CAPID]);
            relationChanged = true;
            await recordMutation({
              tx,
              schema,
              tableName: 'censusactivepersonnel',
              recordID: existingRelation.CAPID as string | number,
              operation: ChangelogOperation.DELETE,
              oldRowState: existingRelation,
              changedBy,
              censusID: toggledCensusID
            });
          }
        }
        dataToUpdate = personnelTrimmed;
      } else dataToUpdate = remainingProperties;

      const updatePredicate = buildLookupPredicate(beforeLookup);
      const updateSQL = safeFormatQuery(schema, `UPDATE ??.${safeEscapeId(dataType)} SET ? WHERE ${updatePredicate.sql}`);
      const updateQuery = format(updateSQL, [dataToUpdate, ...updatePredicate.values]);
      const updateResult = dataType === 'quadrats' ? await executeQuadratWrite(tx, updateQuery) : await tx.query(updateQuery);

      // A zero-row UPDATE must never be reported as success. The pool uses mysql2's
      // default connection flags, which include FOUND_ROWS (connection_config.js
      // getDefaultFlags) and are not overridden in poolmonitorsingleton, so
      // affectedRows counts MATCHED rows: a matched-but-unchanged re-save reports
      // affectedRows >= 1, and affectedRows === 0 uniquely means the target row
      // does not exist. Throwing here rolls the transaction back (undoing any
      // earlier write in this handler, e.g. the personnel censusactivepersonnel
      // row) and surfaces NOT_FOUND, so a stale-key edit can never be reported as
      // a successful persist.
      const affectedRows = (updateResult as { affectedRows?: number })?.affectedRows ?? 0;
      if (affectedRows === 0) {
        throw new RowNotFoundError(`No ${dataType} row found for ${demappedGridID}=${previousGridIDKey}`);
      }

      const afterLookup: RowLookup[] = [{ column: demappedGridID, value: updatedGridIDKey ?? previousGridIDKey }];
      if (dataType === 'attributes' && newRowData.IsActive !== undefined && newRowData.IsActive !== null) {
        afterLookup.push({ column: 'IsActive', value: newRowData.IsActive });
      }
      const persistedAfter = await loadSinglePersistedRow(tx, schema, dataType, afterLookup);
      if (censusDatesRequested) {
        await reopenValidationOutsideCensusWindow(tx, schema, Number(previousGridIDKey), {
          startDate: newRowData.StartDate as string | null,
          endDate: newRowData.EndDate as string | null
        });
      }

      // A matched re-save is a successful request but not a mutation. Suppress a
      // false UPDATE event by comparing the database snapshots, not request data.
      const rowChanged = rowStatesDiffer(persistedBefore, persistedAfter);
      if (rowChanged) {
        await recordMutation({
          tx,
          schema,
          tableName: dataType,
          recordID: previousGridIDKey,
          operation: ChangelogOperation.UPDATE,
          oldRowState: persistedBefore,
          newRowState: persistedAfter,
          changedBy,
          plotID: changelogPlotID(persistedAfter),
          censusID: changelogCensusID(persistedAfter) ?? censusID ?? null
        });
      }

      return { updateIDs: { [dataType]: persistedAfter[demappedGridID] }, changed: rowChanged || relationChanged };
    });

    // `changed` tells the client whether this PATCH actually recorded a
    // mutation, distinct from `message`/`updatedIDs` above which describe a
    // successfully MATCHED row regardless of whether anything moved (#481: a
    // grid bug resent the persisted value unchanged, and the 200 body gave the
    // client no way to tell that apart from a real edit).
    return NextResponse.json({ message: 'Update successful', updatedIDs: updateIDs, changed }, { status: HTTPResponses.OK });
  } catch (error: any) {
    const refusal = mutationRefusalFrom(error);
    if (refusal) return mutationErrorResponse(refusal);
    // A zero-row UPDATE must not report success: surface the NOT_FOUND status the
    // error carries instead of the generic 500 handleError would produce. Use the
    // `message` key so the grid consumer (isolateddatagridcommons reads
    // responseJSON.message) shows the specific not-found reason, consistent with
    // this handler's success and handleError responses.
    if (error instanceof RowNotFoundError) {
      return NextResponse.json({ message: error.message }, { status: error.status });
    }
    // withTransaction has already rolled back on throw; pass no transactionID so
    // handleError only formats the response and does not attempt a second
    // rollback (which would log against an already-released connection).
    return handleError(error, connectionManager, undefined);
  }
}

export async function POST(request: NextRequest, props: { params: Promise<{ dataType: string; slugs?: string[] }> }) {
  const params = await props.params;
  if (!params.slugs) throw new Error('slugs not provided');
  const [schema, gridID, _plotIDParam, censusIDParam] = params.slugs;
  if (!schema || !gridID) throw new Error('no schema or gridID provided');

  const connectionManager = ConnectionManager.getInstance();
  try {
    assertMutableDataType('POST', params.dataType);
    const censusID = parseOptionalPositiveInt(censusIDParam, 'Census ID');
    const { newRow } = await readMutationBody(request, 'POST');
    const demappedGridID = gridID.charAt(0).toUpperCase() + gridID.substring(1);
    if (params.dataType === 'quadrats') {
      if (demappedGridID !== PRIMARY_KEY_MAP.quadrats) throw new MutationRequestError('Invalid quadrat fields');
      refuseBooleanQuadratPlotID(newRow);
    }
    const changedBy = await changelogChangedBy();

    const insertIDs = await connectionManager.withTransaction(async tx => {
      const createdIDs: Record<string, number> = {};
      // Collected per branch and written once below, because each branch knows a
      // different table and only learns the RecordID after its own insert.
      const createdRows: CreatedRowAudit[] = [];

      const submittedRow = { ...newRow };
      delete submittedRow.isNew;

      const newRowData = trimReferenceTextFields(params.dataType, MapperFactory.getMapper<any, any>(params.dataType).demapData([submittedRow])[0]);
      if (params.dataType === 'attributes' && typeof newRowData.Code === 'string' && newRowData.Code === '') {
        throw new MutationRequestError('Attribute code cannot be blank');
      }
      if (params.dataType === 'alltaxonomiesview') {
        const { Family } = newRowData;
        const { Genus, GenusAuthority } = newRowData;
        const { SpeciesCode, SpeciesName, SubspeciesName, IDLevel, SpeciesAuthority, SubspeciesAuthority, ValidCode, FieldFamily, Description } = newRowData;

        // handleUpsert still takes a string transactionID; threading tx.id keeps
        // these upserts on the same tx connection as the rest of this handler.
        const familyRow = { Family };
        const { id: newFamilyID, operation: familyOperation } = await handleUpsert<FamilyResult>(
          connectionManager,
          schema,
          'family',
          familyRow,
          'FamilyID',
          tx.id
        );

        const genusRow = { Genus, GenusAuthority, FamilyID: newFamilyID };
        const { id: newGenusID, operation: genusOperation } = await handleUpsert<GenusResult>(connectionManager, schema, 'genus', genusRow, 'GenusID', tx.id);

        const speciesRow = {
          GenusID: newGenusID,
          SpeciesCode,
          SpeciesName,
          SubspeciesName,
          IDLevel,
          SpeciesAuthority,
          SubspeciesAuthority,
          ValidCode,
          FieldFamily,
          Description
        };
        // The species upsert's result used to be discarded, leaving no id to log.
        const { id: newSpeciesID, operation: speciesOperation } = await handleUpsert<SpeciesResult>(
          connectionManager,
          schema,
          'species',
          speciesRow,
          'SpeciesID',
          tx.id
        );

        // Three rows, one per real table — see recordTaxonomySliceUpsert.
        for (const slice of [
          { sliceKey: 'family', id: newFamilyID, operation: familyOperation, rowData: familyRow },
          { sliceKey: 'genus', id: newGenusID, operation: genusOperation, rowData: genusRow },
          { sliceKey: 'species', id: newSpeciesID, operation: speciesOperation, rowData: speciesRow }
        ]) {
          await recordTaxonomySliceUpsert(tx, schema, slice, changedBy);
        }
      } else if (['attributes', 'quadrats', 'personnel', 'species'].includes(params.dataType)) {
        if (params.dataType === 'attributes') {
          await tx.query(format(`INSERT INTO ?? SET ?`, [`${schema}.${params.dataType}`, newRowData]));
          createdRows.push({
            tableName: params.dataType,
            lookup: [
              { column: 'Code', value: newRowData.Code },
              { column: 'IsActive', value: newRowData.IsActive ?? 1 }
            ],
            recordIDColumns: ['Code']
          });
        } else if (params.dataType === 'personnel') {
          if (!censusID) throw new MutationRequestError('Census ID is required to activate personnel');
          const insertResult = await tx.query(safeFormatQuery(schema, 'INSERT IGNORE INTO ??.censusactivepersonnel (CensusID, PersonnelID) VALUES (?, ?)'), [
            censusID,
            newRowData.PersonnelID
          ]);
          // INSERT IGNORE reports zero affected rows for an existing relation. A
          // retry/no-op is successful, but it must not invent a second INSERT.
          if (Number(insertResult.affectedRows ?? 0) > 0) {
            createdRows.push({
              tableName: 'censusactivepersonnel',
              lookup: [{ column: 'CAPID', value: insertResult.insertId }],
              recordIDColumns: ['CAPID']
            });
          }
        } else {
          const { [demappedGridID]: _demappedIDValue, ...remaining } = newRowData;
          if (params.dataType === 'quadrats') validateQuadratWrite(remaining);
          const insertQuery = format(`INSERT INTO ?? SET ?`, [`${schema}.${params.dataType}`, remaining]);
          const results = params.dataType === 'quadrats' ? await executeQuadratWrite(tx, insertQuery) : await tx.query(insertQuery);
          createdIDs[params.dataType] = results.insertId;
          createdRows.push({
            tableName: params.dataType,
            lookup: [{ column: demappedGridID, value: results.insertId }],
            recordIDColumns: [demappedGridID]
          });
        }
      } else {
        delete newRowData[demappedGridID];
        if (params.dataType === 'plots') {
          refuseInvalidPlot(validateNewPlotColumns(newRowData));
          delete newRowData.NumQuadrats;
        }
        if (params.dataType === 'personnel') delete newRowData.CensusActive;

        if (params.dataType === 'failedmeasurements') {
          const inserted = await insertIngestionFailureRows(
            connectionManager,
            schema,
            [
              {
                plotID: Number(newRowData.PlotID ?? 0),
                censusID: Number(newRowData.CensusID ?? censusID ?? 0),
                tag: newRowData.Tag ?? null,
                stemTag: newRowData.StemTag ?? null,
                spCode: newRowData.SpCode ?? null,
                quadrat: newRowData.Quadrat ?? null,
                x: newRowData.X ?? null,
                y: newRowData.Y ?? null,
                dbh: newRowData.DBH ?? null,
                hom: newRowData.HOM ?? null,
                date: newRowData.Date ?? null,
                codes: newRowData.Codes ?? null,
                comments: newRowData.Comments ?? null,
                failureReason: newRowData.FailureReasons ?? null,
                fileID: newRowData.FileID ?? null,
                batchID: newRowData.BatchID ?? null,
                sourceRowIndex: newRowData.SourceRowIndex ?? null
              }
            ],
            tx.id
          );
          createdIDs[params.dataType] = inserted[0] ?? 0;
          // insertIngestionFailureRows writes a coremeasurements row with a NULL
          // StemGUID; `failedmeasurements` is a view over those, not a table.
          createdRows.push({
            tableName: 'coremeasurements',
            lookup: [{ column: 'CoreMeasurementID', value: createdIDs[params.dataType] }],
            recordIDColumns: ['CoreMeasurementID']
          });
        } else {
          if (params.dataType === 'census') await refuseInvalidNewCensusWindow(tx, schema, newRowData);
          const insertQuery = format('INSERT INTO ?? SET ?', [`${schema}.${params.dataType}`, newRowData]);
          const results = await tx.query(insertQuery);
          createdIDs[params.dataType] = results.insertId;
          createdRows.push({
            tableName: params.dataType,
            lookup: [{ column: demappedGridID, value: results.insertId }],
            recordIDColumns: [demappedGridID]
          });
          const newCensusPlotID = Number(newRowData.PlotID);
          const newCensusNumber = Number(newRowData.PlotCensusNumber);
          if (params.dataType === 'census' && Number.isInteger(newCensusPlotID) && Number.isInteger(newCensusNumber)) {
            const copiedCAPIDs = await copyActivePersonnelFromPreviousCensus(tx, schema, {
              censusID: results.insertId,
              plotID: newCensusPlotID,
              plotCensusNumber: newCensusNumber
            });
            for (const capID of copiedCAPIDs) {
              createdRows.push({ tableName: 'censusactivepersonnel', lookup: [{ column: 'CAPID', value: capID }], recordIDColumns: ['CAPID'] });
            }
          }
        }
      }

      for (const created of createdRows) {
        const persistedRow = await loadSinglePersistedRow(tx, schema, created.tableName, created.lookup);
        await recordMutation({
          tx,
          schema,
          tableName: created.tableName,
          recordID: recordIDFromRow(persistedRow, created.recordIDColumns),
          operation: ChangelogOperation.INSERT,
          newRowState: persistedRow,
          changedBy,
          plotID: changelogPlotID(persistedRow),
          censusID: changelogCensusID(persistedRow) ?? censusID ?? null
        });
      }

      return createdIDs;
    });

    return NextResponse.json({ message: 'Insert successful', createdIDs: insertIDs }, { status: HTTPResponses.OK });
  } catch (error: any) {
    const refusal = mutationRefusalFrom(error);
    if (refusal) return mutationErrorResponse(refusal);
    // withTransaction has already rolled back on throw; pass no transactionID so
    // handleError only formats the response and does not attempt a second
    // rollback (same change Task 5 made for PATCH).
    return handleError(error, connectionManager, undefined);
  }
}

export async function DELETE(request: NextRequest, props: { params: Promise<{ dataType: string; slugs?: string[] }> }) {
  const params = await props.params;
  if (!params.slugs) throw new Error('slugs not provided');
  const [schema, gridID] = params.slugs;
  if (!schema || !gridID) throw new Error('no schema or gridID provided');
  const connectionManager = ConnectionManager.getInstance();
  const session = await auth();
  try {
    assertSessionMayEdit(session as Session);
  } catch (error) {
    if (error instanceof PendingUserEditForbiddenError) {
      return NextResponse.json({ error: error.message }, { status: HTTPResponses.FORBIDDEN });
    }
    throw error;
  }
  const changedBy = authenticatedSessionIdentity(session?.user);
  try {
    assertMutableDataType('DELETE', params.dataType);
    const { newRow } = await readMutationBody(request, 'DELETE');
    const primaryKeyColumn = PRIMARY_KEY_MAP[params.dataType] || gridID.charAt(0).toUpperCase() + gridID.substring(1);
    const demappedGridID = primaryKeyColumn;

    await connectionManager.withTransaction(async tx => {
      const deleteRowData = MapperFactory.getMapper<any, any>(params.dataType).demapData([newRow])[0];
      const { [demappedGridID]: gridIDKey } = deleteRowData;
      // Captured before each DELETE runs; a removed row cannot be read back.
      const removedRows: DeletedRowAudit[] = [];

      if (params.dataType === 'alltaxonomiesview') {
        const { SpeciesID } = deleteRowData;
        removedRows.push(...(await captureRowsForDeletion(tx, schema, 'species', 'SpeciesID', SpeciesID)));
        await refuseDeleteWhileMeasurementsLinked(tx, schema, MeasurementOwnerKind.Species, SpeciesID);
        await tx.query(safeFormatQuery(schema, 'DELETE FROM ??.species WHERE SpeciesID = ?'), [SpeciesID]);
      } else if (params.dataType === 'failedmeasurements') {
        // Measurement deletes bypass the edit_operations ledger: deletion is a
        // terminal operation, not a revertable edit, and the ledger's
        // single-row revert path cannot reconstruct a deleted coremeasurements
        // row from beforeState alone (stems/trees/cmattributes dependencies).
        // Because that makes them terminal AND unrecorded, they are logged to
        // unifiedchangelog here — against coremeasurements, the table this
        // actually empties.
        removedRows.push(
          ...(await captureRowsForDeletion(tx, schema, 'coremeasurements', 'CoreMeasurementID', gridIDKey, {
            extraPredicate: FAILED_MEASUREMENT_PREDICATE
          }))
        );
        const deleteFailedQuery = format('DELETE FROM ??.coremeasurements WHERE CoreMeasurementID = ? AND StemGUID IS NULL', [schema]);
        await tx.query(deleteFailedQuery, [gridIDKey]);
      } else if (params.dataType === 'measurementssummary') {
        // Three tables are emptied, so three sets of changelog rows: naming them
        // all `measurementssummary` would hide which table lost what.
        removedRows.push(
          ...(await captureRowsForDeletion(tx, schema, 'measurement_error_log', 'MeasurementID', gridIDKey, {
            recordIDColumns: ['MeasurementID', 'ErrorID']
          }))
        );
        await tx.query(format('DELETE FROM ?? WHERE MeasurementID = ?', [`${schema}.measurement_error_log`]), [gridIDKey]);

        removedRows.push(...(await captureRowsForDeletion(tx, schema, 'cmattributes', demappedGridID, gridIDKey, { recordIDColumns: ['CMAID'] })));
        await tx.query(format('DELETE FROM ?? WHERE ?? = ?', [`${schema}.cmattributes`, demappedGridID, gridIDKey]));

        removedRows.push(...(await captureRowsForDeletion(tx, schema, 'coremeasurements', demappedGridID, gridIDKey)));
        await tx.query(format('DELETE FROM ?? WHERE ?? = ?', [`${schema}.coremeasurements`, demappedGridID, gridIDKey]));
      } else {
        removedRows.push(...(await captureRowsForDeletion(tx, schema, params.dataType, demappedGridID, gridIDKey)));
        const measurementOwnerKind = MEASUREMENT_OWNER_KIND_BY_DATA_TYPE[params.dataType];
        if (measurementOwnerKind) await refuseDeleteWhileMeasurementsLinked(tx, schema, measurementOwnerKind, gridIDKey);
        const softDelete = format(`DELETE FROM ?? WHERE ?? = ?`, [`${schema}.${params.dataType}`, demappedGridID, gridIDKey]);
        await tx.query(softDelete);
      }

      for (const removed of removedRows) {
        await recordMutation({
          tx,
          schema,
          tableName: removed.tableName,
          recordID: removed.recordID,
          operation: ChangelogOperation.DELETE,
          // The request field is called `newRow`, but semantically it is the row
          // being removed — it belongs in OldRowState, with no new state at all.
          oldRowState: removed.rowState,
          changedBy,
          plotID: changelogPlotID(removed.rowState),
          censusID: changelogCensusID(removed.rowState)
        });
      }
    });
    return NextResponse.json({ message: 'Delete successful' }, { status: HTTPResponses.OK });
  } catch (error: any) {
    if (error instanceof MutationRequestError) return mutationErrorResponse(error);
    if (error.code === 'ER_ROW_IS_REFERENCED_2') {
      // withTransaction has already rolled back; no manual rollback here.
      return NextResponse.json({ message: FOREIGN_KEY_CONFLICT_MESSAGE }, { status: HTTPResponses.FOREIGN_KEY_CONFLICT });
    } else return handleError(error, connectionManager, undefined);
  }
}
