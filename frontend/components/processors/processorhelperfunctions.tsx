import MapperFactory from '@/config/datamapper';
import { handleUpsert, toTxExecutor } from '@/config/utils';
import { AllTaxonomiesViewRDS, AllTaxonomiesViewResult } from '@/lib/db/definitions/views';
import ConnectionManager from '@/lib/db/connectionmanager';
import { safeFormatQuery, safeEscapeId } from '@/lib/db/sqlsecurity';
import { fileMappings, InsertUpdateProcessingProps } from '@/config/macros';
import ailogger from '@/ailogger';
import { TransactionCommitOutcomeUnknownError } from '@/lib/db/transactionerrors';
import { ensureMeasurementErrorDefinition, VALIDATION_ERROR_SOURCE } from '@/config/measurementerrors';
import type { UpsertOperation } from '@/config/utils';
import { recordMutation, ChangelogOperation, type ChangelogRowState } from '@/lib/changelog/record-mutation';
import { CHANGED_BY_MAX_LENGTH } from '@/lib/changelog/identity';
import { trimReferenceTextFields } from '@/lib/reference-text';
import { INTERNAL_SERVER_ERROR_MESSAGE, toError } from '@/lib/errorhelpers';

// need to try integrating this into validation system:

interface GenericUpsertIdentity {
  /** The table actually mutated. Lowercase, matching db/sql/tablestructures.sql — never `mapping.tableName`'s casing, which is cosmetic. */
  realTableName: string;
  recordIDColumn: string;
  /** Mirrors the table's real UNIQUE constraint so an UPDATE is matched by the same key MySQL itself uses, not by guessing from whichever columns happen to be non-null. */
  matchColumns: string[];
  fixedMatch?: Record<string, number>;
}

/**
 * Natural-key lookup for the generic (no specialProcessing) upsert path (#507).
 * `attributes` has no auto-increment column, so `handleUpsert`'s insertId trick
 * can't classify INSERT vs UPDATE here; a pre-upsert SELECT on each table's real
 * unique key does, and also captures the honest prior row for the changelog —
 * no oldRowState:null is needed on this path.
 *
 * Add an entry here before giving a new fileMapping entry a generic (no
 * specialProcessing) upsert: insertOrUpdate refuses to run rather than silently
 * writing a row with no audit coverage.
 */
const GENERIC_UPSERT_IDENTITY: Record<string, GenericUpsertIdentity> = {
  attributes: { realTableName: 'attributes', recordIDColumn: 'Code', matchColumns: ['Code'], fixedMatch: { IsActive: 1 } },
  quadrats: { realTableName: 'quadrats', recordIDColumn: 'QuadratID', matchColumns: ['PlotID', 'QuadratName'], fixedMatch: { IsActive: 1 } }
};

export async function insertOrUpdate(props: InsertUpdateProcessingProps): Promise<void> {
  const { formType, schema, ...subProps } = props;
  const { connectionManager, rowData, transactionID } = subProps;
  const mapping = fileMappings[formType];
  if (!mapping) {
    throw new Error(`Mapping not found for file type: ${formType}`);
  }
  if (formType === 'measurements') {
    throw new Error('Individual measurements processing is no longer supported. Use bulk processing instead.');
  }

  if (mapping.specialProcessing) {
    // specialProcessing implementations (processPersonnel, processSpecies) read
    // subProps.transactionID themselves; passed through untouched here.
    await mapping.specialProcessing({ ...subProps, schema });
    return;
  }

  const identity = GENERIC_UPSERT_IDENTITY[formType];
  if (!identity) {
    throw new Error(
      `insertOrUpdate has no audit identity for file type "${formType}". Add an entry to GENERIC_UPSERT_IDENTITY ` +
        `in components/processors/processorhelperfunctions.tsx describing its real unique key before routing it through the generic upsert path.`
    );
  }
  if (!transactionID) {
    throw new Error(`insertOrUpdate requires a transactionID for file type "${formType}" so the row write and its changelog audit share one transaction.`);
  }
  if (!subProps.fullName) {
    throw new Error(`insertOrUpdate requires fullName (the resolved session identity) for file type "${formType}" to attribute the changelog entry honestly.`);
  }
  // unifiedchangelog.ChangedBy is varchar(64) (see identity.ts) — truncate here
  // rather than let a long Smithsonian address roll back this row's own write.
  const changedBy = subProps.fullName.slice(0, CHANGED_BY_MAX_LENGTH);

  const columns = Object.keys(mapping.columnMappings);
  if (columns.includes('plotID')) rowData['plotID'] = subProps.plot?.plotID?.toString() ?? null;
  if (columns.includes('censusID')) rowData['censusID'] = subProps.census?.dateRanges?.[0]?.censusID?.toString() ?? null;

  const dbColumns = columns.map(fileColumn => mapping.columnMappings[fileColumn]);
  const valueByColumn: Record<string, unknown> = {};
  columns.forEach((fileColumn, index) => {
    const raw = rowData[fileColumn];
    valueByColumn[dbColumns[index]] = typeof raw === 'string' && raw === '' ? null : raw;
  });
  // Outer whitespace on reference code/description text is not data (#521); a value that was only whitespace is blank, i.e. null.
  const trimmedValues = trimReferenceTextFields(formType, valueByColumn);
  for (const column of Object.keys(valueByColumn)) {
    valueByColumn[column] = trimmedValues[column] === '' ? null : trimmedValues[column];
  }

  const tx = toTxExecutor(connectionManager, transactionID);
  const fixedMatchColumns = Object.keys(identity.fixedMatch ?? {});
  const matchColumns = [...identity.matchColumns, ...fixedMatchColumns];
  const matchWhere = matchColumns.map(column => `${safeEscapeId(column)} = ?`).join(' AND ');
  const matchParams = [...identity.matchColumns.map(column => valueByColumn[column]), ...fixedMatchColumns.map(column => identity.fixedMatch![column])];
  // FOR UPDATE: holds a row lock on the matched natural key from the moment the
  // prior state is captured until this transaction commits, so a concurrent
  // writer cannot change or delete the same row between this SELECT and the
  // INSERT ... ON DUPLICATE KEY UPDATE below (#507 — a TOCTOU gap here would let
  // the captured oldRowState silently stop matching what was actually
  // overwritten).
  const selectSQL = safeFormatQuery(schema, `SELECT * FROM ??.${safeEscapeId(identity.realTableName)} WHERE ${matchWhere} FOR UPDATE`);

  const existingRows = await tx.query<ChangelogRowState[]>(selectSQL, matchParams);
  let existingRow = existingRows[0] ?? null;

  const tableColumns = dbColumns.map(column => safeEscapeId(column)).join(', ');
  const placeholders = dbColumns.map(() => '?').join(', ');
  const values = dbColumns.map(column => valueByColumn[column]);
  const updateAssignments = dbColumns.map(column => `${safeEscapeId(column)} = VALUES(${safeEscapeId(column)})`).join(', ');
  const insertQuery = `INSERT INTO ${safeEscapeId(schema)}.${safeEscapeId(identity.realTableName)} (${tableColumns}) VALUES (${placeholders})`;
  const upsertQuery = `${insertQuery} ON DUPLICATE KEY UPDATE ${updateAssignments}`;

  try {
    if (existingRow) {
      await tx.query(upsertQuery, values);
    } else {
      try {
        // READ COMMITTED does not lock an absent natural key. A plain INSERT
        // detects a peer's first insert without overwriting its uncaptured row.
        await tx.query(insertQuery, values);
      } catch (error) {
        if (!(error instanceof Error) || (error as Error & { code?: string }).code !== 'ER_DUP_ENTRY') throw error;
        const peerRows = await tx.query<ChangelogRowState[]>(selectSQL, matchParams);
        existingRow = peerRows[0] ?? null;
        if (!existingRow) throw error;
        await tx.query(upsertQuery, values);
      }
    }
  } catch (error: any) {
    ailogger.error(`INSERT OR UPDATE: error in query execution: ${error}. Returning error breaking row to user... `);
    throw error;
  }

  const newRows = await tx.query<ChangelogRowState[]>(selectSQL, matchParams);
  const newRow = newRows[0];
  if (!newRow) {
    throw new Error(`insertOrUpdate: ${identity.realTableName} row vanished immediately after its own upsert (formType "${formType}").`);
  }
  const recordID = newRow[identity.recordIDColumn] as string | number;
  const plotIDForAudit = newRow.PlotID !== undefined && newRow.PlotID !== null ? Number(newRow.PlotID) : null;

  if (!existingRow) {
    await recordMutation({
      tx,
      schema,
      tableName: identity.realTableName,
      recordID,
      operation: ChangelogOperation.INSERT,
      newRowState: newRow,
      changedBy,
      plotID: plotIDForAudit,
      censusID: null
    });
    return;
  }

  if (JSON.stringify(existingRow) === JSON.stringify(newRow)) {
    // True no-op: every value this upsert would write already matched. Logging
    // this would put a changelog row in front of a change that never happened.
    return;
  }

  await recordMutation({
    tx,
    schema,
    tableName: identity.realTableName,
    recordID,
    operation: ChangelogOperation.UPDATE,
    oldRowState: existingRow,
    newRowState: newRow,
    changedBy,
    plotID: plotIDForAudit,
    censusID: null
  });
}

type FieldList = string[];

interface UpdateQueryConfig {
  slices: Record<
    string,
    {
      range: [number, number];
      primaryKey: string;
    }
  >;
  fieldList: FieldList;
}

/**
 * Reports one slice's upsert to the caller. `operation` distinguishes a created
 * row from an overwritten one, which the changelog must record faithfully — a
 * hardcoded INSERT would claim a taxon was created every time one was edited.
 */
export type SliceUpsertObserver<Result> = (slice: {
  sliceKey: string;
  id: number;
  operation: UpsertOperation;
  rowData: Partial<Result>;
}) => Promise<void> | void;

export async function handleUpsertForSlices<Result>(
  connectionManager: ConnectionManager,
  schema: string,
  newRow: Partial<Result>,
  config: UpdateQueryConfig,
  transactionID?: string,
  onSliceUpsert?: SliceUpsertObserver<Result>
): Promise<Record<string, number>> {
  const insertedIds: Record<string, number> = {};

  // Get the correct mapper for the view you're working with
  const mapper = MapperFactory.getMapper<AllTaxonomiesViewRDS, AllTaxonomiesViewResult>('alltaxonomiesview');

  // Convert newRow from RDS to Result upfront
  const mappedNewRow = trimReferenceTextFields('alltaxonomiesview', mapper.demapData([newRow as any])[0]);

  for (const sliceKey in config.slices) {
    const { range, primaryKey } = config.slices[sliceKey];

    // Extract fields relevant to the current slice from the already transformed newRow
    const rowData: Partial<Result> = {};
    const fieldsInSlice = config.fieldList.slice(range[0], range[1]);

    fieldsInSlice.forEach(field => {
      // Explicitly cast field as keyof Result and check if the field exists in mappedNewRow
      if (field in mappedNewRow) {
        rowData[field as keyof Result] = mappedNewRow[field as keyof typeof mappedNewRow];
      }
    });
    ailogger.info('after fields in slice rowData: ', rowData);

    // Check if we need to propagate a foreign key from a prior slice
    const prevSlice = getPreviousSlice(sliceKey, config.slices);
    if (prevSlice && insertedIds[prevSlice]) {
      const prevPrimaryKey = config.slices[prevSlice].primaryKey; // Use the primary key from the config
      (rowData as any)[prevPrimaryKey] = insertedIds[prevSlice]; // Set the foreign key in the current row
    }

    if ((mappedNewRow as any)[primaryKey] !== undefined) (rowData as any)[primaryKey] = (mappedNewRow as any)[primaryKey];
    ailogger.info('inserting rowData: ', rowData);

    // Perform the upsert and store the resulting ID
    const { id, operation } = await handleUpsert<Result>(connectionManager, schema, sliceKey, rowData, primaryKey as keyof Result, transactionID);
    insertedIds[sliceKey] = id;
    await onSliceUpsert?.({ sliceKey, id, operation, rowData });
  }

  return insertedIds;
}

// Helper function to get the immediate previous slice based on dependencies
function getPreviousSlice(currentSlice: string, _slices: Record<string, any>): string | null {
  const dependencyOrder = ['family', 'genus', 'species', 'trees', 'stems']; // Order based on dependencies
  const currentIndex = dependencyOrder.indexOf(currentSlice);

  if (currentIndex > 0) {
    return dependencyOrder[currentIndex - 1]; // Return the slice that comes immediately before the current one
  }

  return null; // No previous slice if it's the first one
}

// Helper function to get the immediate previous slice based on dependencies
export async function handleDeleteForSlices<Result>(
  connectionManager: ConnectionManager,
  schema: string,
  rowData: Partial<Result>,
  config: UpdateQueryConfig
): Promise<void> {
  // Iterate over the slices in reverse order to handle foreign key constraints
  const sliceKeys = Object.keys(config.slices).reverse();

  for (const sliceKey of sliceKeys) {
    const { range, primaryKey } = config.slices[sliceKey];

    const fieldsInSlice = config.fieldList.slice(range[0], range[1]);

    // Build the row data for this slice
    const deleteConditions: Partial<Result> = {};
    fieldsInSlice.forEach(field => {
      deleteConditions[field as keyof Result] = rowData[field as keyof Result];
    });

    // Ensure that a primary key is present for deletion
    const primaryKeyValue = rowData[primaryKey as keyof Result];
    if (!primaryKeyValue) {
      ailogger.error(`Primary key ${primaryKey} is missing in rowData for slice: ${sliceKey}`);
      throw new Error(`Primary key ${primaryKey} is required for deletion in ${sliceKey}.`);
    }

    // If the slice is 'species', check for foreign key constraints in related tables (e.g., 'trees')
    if (sliceKey === 'species') {
      const deleteFromRelatedTableQuery = `
        DELETE FROM \`${schema}\`.trees
        WHERE \`SpeciesID\` = ?;
      `;
      try {
        await connectionManager.executeQuery(deleteFromRelatedTableQuery, [primaryKeyValue]);
      } catch (error: any) {
        ailogger.error(`Error deleting related rows from trees for SpeciesID ${primaryKeyValue}:`, error);
        throw new Error(`Failed to delete related rows from trees for SpeciesID ${primaryKeyValue}.`);
      }
    }

    // Perform the deletion based on the primary key
    const deleteQuery = `
      DELETE FROM \`${schema}\`.\`${sliceKey}\`
      WHERE \`${primaryKey}\` = ?;
    `;

    try {
      // Use runQuery helper for executing the delete query
      await connectionManager.executeQuery(deleteQuery, [primaryKeyValue]);
    } catch (error: any) {
      ailogger.error(`Error during deletion in ${sliceKey}:`, error);
      throw new Error(`Failed to delete from ${sliceKey}. Please check the logs for details.`);
    }
  }
  ailogger.info('Deletion completed successfully.');
}

// Field definitions and configurations
export const allTaxonomiesFields = [
  'Family',
  'Genus',
  'GenusAuthority',
  'SpeciesCode',
  'SpeciesName',
  'SubspeciesName',
  'IDLevel',
  'SpeciesAuthority',
  'ValidCode',
  'SubspeciesAuthority',
  'FieldFamily',
  'Description'
];

const _stemTaxonomiesViewFields = [
  'StemTag',
  'TreeTag',
  'SpeciesCode',
  'Family',
  'Genus',
  'SpeciesName',
  'SubspeciesName',
  'ValidCode',
  'GenusAuthority',
  'SpeciesAuthority',
  'SubspeciesAuthority',
  'IDLevel',
  'FieldFamily'
];

const _measurementSummaryViewFields = [
  'PlotID',
  'CensusID',
  'QuadratName', // needs custom handling -- context values plot/census needed
  'SpeciesName',
  'SubspeciesName',
  'SpeciesCode',
  'TreeTag',
  'StemTag',
  'LocalX',
  'LocalY',
  'MeasurementDate',
  'MeasuredDBH',
  'MeasuredHOM',
  'Description',
  'Attributes'
];

// UNUSED: MeasurementsSummaryViewQueryConfig - removed to reduce bundle size
// export const MeasurementsSummaryViewQueryConfig: UpdateQueryConfig = {
//   fieldList: measurementSummaryViewFields,
//   slices: {
//     quadrats: { range: [0, 1], primaryKey: 'QuadratID' },
//     species: { range: [1, 4], primaryKey: 'SpeciesID' },
//     trees: { range: [4, 5], primaryKey: 'TreeID' },
//     stems: { range: [5, 9], primaryKey: 'StemGUID' },
//     coremeasurements: { range: [9, measurementSummaryViewFields.length - 1], primaryKey: 'CoreMeasurementID' },
//     cmattributes: { range: [measurementSummaryViewFields.length - 1, measurementSummaryViewFields.length], primaryKey: 'CMAID' }
//   }
// };

export const AllTaxonomiesViewQueryConfig: UpdateQueryConfig = {
  fieldList: allTaxonomiesFields,
  slices: {
    family: { range: [0, 1], primaryKey: 'FamilyID' },
    genus: { range: [1, 3], primaryKey: 'GenusID' },
    species: { range: [3, allTaxonomiesFields.length], primaryKey: 'SpeciesID' }
  }
};

// UNUSED: StemTaxonomiesViewQueryConfig - removed to reduce bundle size
// export const StemTaxonomiesViewQueryConfig: UpdateQueryConfig = {
//   fieldList: stemTaxonomiesViewFields,
//   slices: {
//     family: { range: [2, 3], primaryKey: 'FamilyID' },
//     genus: { range: [3, 5], primaryKey: 'GenusID' },
//     species: {
//       range: [5, stemTaxonomiesViewFields.length],
//       primaryKey: 'SpeciesID'
//     },
//     trees: { range: [0, 1], primaryKey: 'TreeID' },
//     stems: { range: [1, 2], primaryKey: 'StemGUID' }
//   }
// };

function isRetryableValidationLockError(error: any) {
  return error?.code === 'ER_LOCK_DEADLOCK' || error?.errno === 1213 || error?.code === 'ER_LOCK_WAIT_TIMEOUT' || error?.errno === 1205;
}

function isRetryableValidationConnectionError(error: any) {
  // A rerun converges: prepareValidationRun resets this validation's flags and links under locking statements
  // before re-inserting with ON DUPLICATE KEY UPDATE, so replaying after an unknown COMMIT outcome is safe (#563).
  if (error instanceof TransactionCommitOutcomeUnknownError) return true;

  const message = String(error?.message ?? '');

  return (
    error?.code === 'ECONNRESET' ||
    error?.code === 'PROTOCOL_CONNECTION_LOST' ||
    error?.code === 'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR' ||
    error?.code === 'ER_CONNECTION_KILLED' ||
    error?.errno === 1927 ||
    error?.errno === 2013 ||
    message.includes('Connection lost') ||
    message.includes('server has gone away') ||
    message.includes('server closed the connection') ||
    message.includes('Connection was killed')
  );
}

function isRetryableValidationExecutionError(error: any) {
  return isRetryableValidationLockError(error) || isRetryableValidationConnectionError(error);
}

type ValidationExecutionParams = {
  p_CensusID?: number | null;
  p_PlotID?: number | null;
};

type CombinedDBHValidationResult = {
  success: boolean;
  ranGrowth: boolean;
  ranShrinkage: boolean;
  error?: string;
};

type CombinedCrossCensusLocationValidationResult = {
  success: boolean;
  ranQuadratMismatch: boolean;
  ranCoordinateDrift: boolean;
  error?: string;
};

export interface ValidationProcedureDefinition {
  procedureName: string;
  definition: string;
}

function mysqlBoolToBoolean(value: any): boolean {
  if (Buffer.isBuffer(value)) return value[0] === 1;
  return Boolean(value);
}

async function prepareValidationRun(
  connectionManager: ConnectionManager,
  schema: string,
  validationProcedureID: number,
  validationProcedureName: string,
  transactionID: string,
  params: ValidationExecutionParams
): Promise<void> {
  // Ensure error definition exists OUTSIDE the transaction (auto-commit) so
  // the INSERT ON DUPLICATE KEY UPDATE lock is released immediately rather
  // than being held for the duration of the potentially long-running
  // validation stored procedure.  This prevents lock-wait timeouts when
  // multiple validations run in parallel.
  await ensureMeasurementErrorDefinition(
    connectionManager,
    schema,
    VALIDATION_ERROR_SOURCE,
    String(validationProcedureID),
    `Validation ${validationProcedureName}`
  );

  const censusID = params.p_CensusID ?? null;
  const plotID = params.p_PlotID ?? null;

  // Rows this validation previously failed must be re-examined on a rerun, or
  // a correction elsewhere (e.g. renaming one half of a duplicate-tag pair)
  // can never clear the partner row's stale error: validation definitions only
  // process IsValidated IS NULL rows, so a row stuck at FALSE would keep its
  // unresolved error forever. Reset only THIS validation's unresolved-error
  // carriers — other validations' verdicts stay untouched, and rows overridden
  // to TRUE or failed at ingestion (StemGUID IS NULL) are excluded.
  const resetStaleFailuresQuery = `
    UPDATE ${schema}.coremeasurements cm
    JOIN ${schema}.census c ON cm.CensusID = c.CensusID
    JOIN ${schema}.measurement_error_log mel ON mel.MeasurementID = cm.CoreMeasurementID
    JOIN ${schema}.measurement_errors me ON me.ErrorID = mel.ErrorID
    SET cm.IsValidated = NULL
    WHERE me.ErrorSource = ?
      AND me.ErrorCode = ?
      AND mel.IsResolved = FALSE
      AND cm.IsValidated = FALSE
      AND cm.StemGUID IS NOT NULL
      AND cm.IsActive = TRUE
      AND (? IS NULL OR cm.CensusID = ?)
      AND (? IS NULL OR c.PlotID = ?)
  `;
  const resetResult: any = await connectionManager.executeQuery(
    resetStaleFailuresQuery,
    [VALIDATION_ERROR_SOURCE, String(validationProcedureID), censusID, censusID, plotID, plotID],
    transactionID
  );
  const resetRowCount = Number(resetResult?.affectedRows ?? 0);

  const cleanupQuery = `
    DELETE cme FROM ${schema}.measurement_error_log cme
    JOIN ${schema}.measurement_errors me ON me.ErrorID = cme.ErrorID
    JOIN ${schema}.coremeasurements cm ON cme.MeasurementID = cm.CoreMeasurementID
    JOIN ${schema}.census c ON cm.CensusID = c.CensusID
    WHERE me.ErrorSource = ?
      AND me.ErrorCode = ?
      AND cm.IsValidated IS NULL
      AND cm.IsActive = TRUE
      AND (? IS NULL OR cm.CensusID = ?)
      AND (? IS NULL OR c.PlotID = ?)
  `;
  await connectionManager.executeQuery(
    cleanupQuery,
    [VALIDATION_ERROR_SOURCE, String(validationProcedureID), censusID, censusID, plotID, plotID],
    transactionID
  );

  ailogger.info(`[${validationProcedureName}] Reset ${resetRowCount} previously-failed row(s) and cleared stale errors before re-validation`);
}

function formatValidationQuery(schema: string, cursorQuery: string, validationProcedureID: number, params: ValidationExecutionParams): string {
  return cursorQuery
    .replace(/@p_CensusID/g, params.p_CensusID !== null && params.p_CensusID !== undefined ? params.p_CensusID.toString() : 'NULL')
    .replace(/@p_PlotID/g, params.p_PlotID !== null && params.p_PlotID !== undefined ? params.p_PlotID.toString() : 'NULL')
    .replace(/@validationProcedureID/g, validationProcedureID.toString())
    .replace(/\bCALL\s+(?![\w]*\.)(\w+)\s*\(/gi, `CALL ${schema}.$1(`)
    .replace(/(?<!\w\.)cmattributes\b/g, 'TEMP_CMATTRIBUTES_PLACEHOLDER')
    .replace(/(?<!\w\.)specieslimits\b/g, `${schema}.specieslimits`)
    .replace(/(?<!\w\.)coremeasurements\b/g, `${schema}.coremeasurements`)
    .replace(/(?<!\w\.)stems\b/g, `${schema}.stems`)
    .replace(/(?<!\w\.)trees\b/g, `${schema}.trees`)
    .replace(/(?<!\w\.)quadrats\b/g, `${schema}.quadrats`)
    .replace(
      /insert\s+into\s+cmverrors\s*\(\s*CoreMeasurementID\s*,\s*ValidationErrorID\s*\)/gi,
      `INSERT INTO ${schema}.measurement_error_log (MeasurementID, ErrorID)`
    )
    .replace(/(?<!\w\.)cmverrors\b/gi, `${schema}.measurement_error_log`)
    .replace(/\be\.CoreMeasurementID\b/gi, 'e.MeasurementID')
    .replace(/\be\.ValidationErrorID\b/gi, 'e.ErrorID')
    .replace(/(?<!\w\.)species\b/g, `${schema}.species`)
    .replace(/(?<!\w\.)genus\b/g, `${schema}.genus`)
    .replace(/(?<!\w\.)family\b/g, `${schema}.family`)
    .replace(/(?<!\w\.)plots\b/g, `${schema}.plots`)
    .replace(/(?<!\w\.)census\b/g, `${schema}.census`)
    .replace(/(?<!\w\.)personnel\b/g, `${schema}.personnel`)
    .replace(/(?<!\w\.)attributes\b/g, `${schema}.attributes`)
    .replace(/TEMP_CMATTRIBUTES_PLACEHOLDER/g, `${schema}.cmattributes`);
}

/**
 * Loads the server-owned validation procedure row for a validation by its
 * ValidationID. Replaces trusting a client-supplied cursorQuery.
 * Returns null when no enabled validation matches.
 */
export async function loadValidationDefinition(schema: string, validationProcedureID: number): Promise<ValidationProcedureDefinition | null> {
  const connectionManager = ConnectionManager.getInstance();
  const sql = safeFormatQuery(schema, 'SELECT ProcedureName, Definition FROM ??.sitespecificvalidations WHERE ValidationID = ? AND IsEnabled = 1 LIMIT 1;');
  const rows: Array<{ ProcedureName: string; Definition: string }> = await connectionManager.executeQuery(sql, [validationProcedureID]);
  return rows.length > 0 ? { procedureName: rows[0].ProcedureName, definition: rows[0].Definition } : null;
}

// Generalized runValidation function
export async function runValidation(
  validationProcedureID: number,
  validationProcedureName: string,
  schema: string,
  definition: string,
  params: ValidationExecutionParams = {}
): Promise<boolean> {
  const connectionManager = ConnectionManager.getInstance();
  let attempt = 0;
  let delay = 100;
  const MAX_ATTEMPTS = 10; // CRITICAL FIX: Prevent infinite retry loop

  while (attempt < MAX_ATTEMPTS) {
    let transactionID: string = '';

    try {
      attempt++;
      transactionID = await connectionManager.beginTransaction();

      await prepareValidationRun(connectionManager, schema, validationProcedureID, validationProcedureName, transactionID, params);

      // STEP 2: Dynamically replace SQL variables with actual TypeScript input values
      const formattedCursorQuery = formatValidationQuery(schema, definition, validationProcedureID, params);

      // STEP 3: Execute the validation query to insert new errors
      const finalCursorQuery =
        /insert\s+into\s+.*measurement_error_log/gi.test(formattedCursorQuery) && !/on\s+duplicate\s+key/gi.test(formattedCursorQuery)
          ? formattedCursorQuery.replace(/;?\s*$/, ' ON DUPLICATE KEY UPDATE IsResolved = FALSE, ResolvedAt = NULL;')
          : formattedCursorQuery;

      await connectionManager.executeQuery(finalCursorQuery, [], transactionID);
      await connectionManager.commitTransaction(transactionID ?? '');
      return true;
    } catch (e: any) {
      if (isRetryableValidationExecutionError(e)) {
        const retryReason = isRetryableValidationConnectionError(e) ? 'retryable connection error' : 'retryable lock error';
        if (attempt >= MAX_ATTEMPTS) {
          ailogger.error(`Validation failed after ${MAX_ATTEMPTS} attempts due to persistent ${retryReason.replace('retryable ', '')}s`);
          try {
            await connectionManager.rollbackTransaction(transactionID);
          } catch (rollbackError: any) {
            ailogger.error('Rollback error:', rollbackError);
          }
          return false;
        }

        ailogger.info(`Validation attempt ${attempt}: ${retryReason} encountered (error code: ${e.code || e.errno || 'n/a'}). Retrying after ${delay}ms...`);
        try {
          await connectionManager.rollbackTransaction(transactionID);
        } catch (rollbackError: any) {
          ailogger.error('Rollback error:', rollbackError);
        }
        // Wait for an exponentially increasing delay before retrying
        await new Promise(resolve => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 5000); // Exponential backoff capped at 5 seconds
      } else {
        ailogger.error(`Validation ${validationProcedureName} (ID ${validationProcedureID}) failed with non-deadlock error:`, e.message, e.code);
        try {
          await connectionManager.rollbackTransaction(transactionID);
        } catch (rollbackError: any) {
          ailogger.error('Rollback error:', rollbackError);
        }
        return false;
      }
    }
  }

  // If we exit the loop without success, max retries exceeded
  ailogger.error(`Validation failed: max retry limit (${MAX_ATTEMPTS}) exceeded`);
  return false;
}

export async function runCombinedDBHValidations(schema: string, params: ValidationExecutionParams = {}): Promise<CombinedDBHValidationResult> {
  const connectionManager = ConnectionManager.getInstance();
  let attempt = 0;
  let delay = 100;
  const MAX_ATTEMPTS = 10;

  while (attempt < MAX_ATTEMPTS) {
    let transactionID = '';

    try {
      attempt++;
      transactionID = await connectionManager.beginTransaction();

      const validationRows = await connectionManager.executeQuery(
        `
          SELECT ValidationID, ProcedureName, IsEnabled
          FROM ${schema}.sitespecificvalidations
          WHERE ValidationID IN (1, 2)
        `,
        [],
        transactionID
      );

      const growthValidation = validationRows.find((row: any) => Number(row.ValidationID) === 1);
      const shrinkageValidation = validationRows.find((row: any) => Number(row.ValidationID) === 2);

      const ranGrowth = mysqlBoolToBoolean(growthValidation?.IsEnabled);
      const ranShrinkage = mysqlBoolToBoolean(shrinkageValidation?.IsEnabled);

      if (ranGrowth) {
        await prepareValidationRun(connectionManager, schema, 1, growthValidation?.ProcedureName ?? 'ValidateDBHGrowthExceedsMax', transactionID, params);
      }

      if (ranShrinkage) {
        await prepareValidationRun(connectionManager, schema, 2, shrinkageValidation?.ProcedureName ?? 'ValidateDBHShrinkageExceedsMax', transactionID, params);
      }

      if (ranGrowth || ranShrinkage) {
        await connectionManager.executeQuery(
          `CALL ${schema}.RunSharedDBHChangeValidations(?, ?, ?, ?)`,
          [params.p_CensusID ?? null, params.p_PlotID ?? null, ranGrowth ? 1 : 0, ranShrinkage ? 1 : 0],
          transactionID
        );
      }

      await connectionManager.commitTransaction(transactionID);
      return { success: true, ranGrowth, ranShrinkage };
    } catch (e: any) {
      if (isRetryableValidationExecutionError(e)) {
        const retryReason = isRetryableValidationConnectionError(e) ? 'retryable connection error' : 'retryable lock error';
        if (attempt >= MAX_ATTEMPTS) {
          ailogger.error(`Combined DBH validations failed after ${MAX_ATTEMPTS} attempts due to persistent ${retryReason.replace('retryable ', '')}s`);
          const finalError = `Combined DBH validations failed after ${MAX_ATTEMPTS} attempts due to persistent ${retryReason.replace('retryable ', '')}s`;
          try {
            await connectionManager.rollbackTransaction(transactionID);
          } catch (rollbackError: any) {
            ailogger.error('Rollback error:', rollbackError);
          }
          return {
            success: false,
            ranGrowth: false,
            ranShrinkage: false,
            error: finalError
          };
        }

        ailogger.info(`Combined DBH validation attempt ${attempt}: ${retryReason} encountered. Retrying after ${delay}ms...`);
        try {
          await connectionManager.rollbackTransaction(transactionID);
        } catch (rollbackError: any) {
          ailogger.error('Rollback error:', rollbackError);
        }
        await new Promise(resolve => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 5000);
      } else {
        ailogger.error(`Combined DBH validations failed with non-deadlock error:`, toError(e), { code: e.code });
        try {
          await connectionManager.rollbackTransaction(transactionID);
        } catch (rollbackError: any) {
          ailogger.error('Rollback error:', rollbackError);
        }
        return { success: false, ranGrowth: false, ranShrinkage: false, error: INTERNAL_SERVER_ERROR_MESSAGE };
      }
    }
  }

  ailogger.error(`Combined DBH validations failed: max retry limit (${MAX_ATTEMPTS}) exceeded`);
  return {
    success: false,
    ranGrowth: false,
    ranShrinkage: false,
    error: `Combined DBH validations failed: max retry limit (${MAX_ATTEMPTS}) exceeded`
  };
}

export async function runCombinedCrossCensusLocationValidations(
  schema: string,
  params: ValidationExecutionParams = {}
): Promise<CombinedCrossCensusLocationValidationResult> {
  const connectionManager = ConnectionManager.getInstance();
  let attempt = 0;
  let delay = 100;
  const MAX_ATTEMPTS = 10;

  while (attempt < MAX_ATTEMPTS) {
    let transactionID = '';

    try {
      attempt++;
      transactionID = await connectionManager.beginTransaction();

      const validationRows = await connectionManager.executeQuery(
        `
          SELECT ValidationID, ProcedureName, IsEnabled
          FROM ${schema}.sitespecificvalidations
          WHERE ValidationID IN (17, 18)
        `,
        [],
        transactionID
      );

      const quadratMismatchValidation = validationRows.find((row: any) => Number(row.ValidationID) === 17);
      const coordinateDriftValidation = validationRows.find((row: any) => Number(row.ValidationID) === 18);

      const ranQuadratMismatch = mysqlBoolToBoolean(quadratMismatchValidation?.IsEnabled);
      const ranCoordinateDrift = mysqlBoolToBoolean(coordinateDriftValidation?.IsEnabled);

      if (ranQuadratMismatch) {
        await prepareValidationRun(
          connectionManager,
          schema,
          17,
          quadratMismatchValidation?.ProcedureName ?? 'ValidateQuadratMismatchAcrossCensuses',
          transactionID,
          params
        );
      }

      if (ranCoordinateDrift) {
        await prepareValidationRun(
          connectionManager,
          schema,
          18,
          coordinateDriftValidation?.ProcedureName ?? 'ValidateCoordinateDriftAcrossCensuses',
          transactionID,
          params
        );
      }

      if (ranQuadratMismatch || ranCoordinateDrift) {
        // Keep the database-side timeout below the route/client timeouts so
        // long-running comparisons fail cleanly with a SQL error rather than
        // a dropped HTTP request. Large cross-census comparisons can exceed
        // 10 minutes on 200K+ row datasets.
        const CROSS_CENSUS_TIMEOUT_MS = 24 * 60 * 1000;
        await connectionManager.executeQuery(`SET SESSION MAX_EXECUTION_TIME = ${CROSS_CENSUS_TIMEOUT_MS}`, [], transactionID);

        try {
          await connectionManager.executeQuery(
            `CALL ${schema}.RunSharedCrossCensusLocationValidations(?, ?, ?, ?)`,
            [params.p_CensusID ?? null, params.p_PlotID ?? null, ranQuadratMismatch ? 1 : 0, ranCoordinateDrift ? 1 : 0],
            transactionID
          );
        } finally {
          // Always reset MAX_EXECUTION_TIME so it doesn't leak to other queries
          // that reuse this pooled connection after rollback.
          try {
            await connectionManager.executeQuery('SET SESSION MAX_EXECUTION_TIME = 0', [], transactionID);
          } catch {
            // Connection may already be dead after a timeout — swallow safely.
          }
        }
      }

      await connectionManager.commitTransaction(transactionID);
      return { success: true, ranQuadratMismatch, ranCoordinateDrift };
    } catch (e: any) {
      if (isRetryableValidationExecutionError(e)) {
        const retryReason = isRetryableValidationConnectionError(e) ? 'retryable connection error' : 'retryable lock error';
        if (attempt >= MAX_ATTEMPTS) {
          ailogger.error(
            `Combined cross-census location validations failed after ${MAX_ATTEMPTS} attempts due to persistent ${retryReason.replace('retryable ', '')}s`
          );
          const finalError = `Combined cross-census location validations failed after ${MAX_ATTEMPTS} attempts due to persistent ${retryReason.replace('retryable ', '')}s`;
          try {
            await connectionManager.rollbackTransaction(transactionID);
          } catch (rollbackError: any) {
            ailogger.error('Rollback error:', rollbackError);
          }
          return {
            success: false,
            ranQuadratMismatch: false,
            ranCoordinateDrift: false,
            error: finalError
          };
        }

        ailogger.info(`Combined cross-census location validation attempt ${attempt}: ${retryReason} encountered. Retrying after ${delay}ms...`);
        try {
          await connectionManager.rollbackTransaction(transactionID);
        } catch (rollbackError: any) {
          ailogger.error('Rollback error:', rollbackError);
        }
        await new Promise(resolve => setTimeout(resolve, delay));
        delay = Math.min(delay * 2, 5000);
      } else {
        ailogger.error(`Combined cross-census location validations failed with non-deadlock error:`, toError(e), { code: e.code });
        try {
          await connectionManager.rollbackTransaction(transactionID);
        } catch (rollbackError: any) {
          ailogger.error('Rollback error:', rollbackError);
        }
        return {
          success: false,
          ranQuadratMismatch: false,
          ranCoordinateDrift: false,
          error: INTERNAL_SERVER_ERROR_MESSAGE
        };
      }
    }
  }

  ailogger.error(`Combined cross-census location validations failed: max retry limit (${MAX_ATTEMPTS}) exceeded`);
  return {
    success: false,
    ranQuadratMismatch: false,
    ranCoordinateDrift: false,
    error: `Combined cross-census location validations failed: max retry limit (${MAX_ATTEMPTS}) exceeded`
  };
}

export async function updateValidatedRows(schema: string, params: { p_CensusID?: number | null; p_PlotID?: number | null }) {
  const connectionManager = ConnectionManager.getInstance();
  let transactionID: string | undefined = undefined;

  // Use parameterized query to prevent SQL injection
  const censusID = params.p_CensusID ?? null;
  const plotID = params.p_PlotID ?? null;

  const updateQuery = `
  UPDATE ${schema}.coremeasurements cm
  JOIN ${schema}.census c ON cm.CensusID = c.CensusID
  SET cm.IsValidated = CASE
    WHEN NOT EXISTS (
      SELECT 1
      FROM ${schema}.measurement_error_log cme
      JOIN ${schema}.measurement_errors me ON me.ErrorID = cme.ErrorID
      WHERE cme.MeasurementID = cm.CoreMeasurementID
        AND cme.IsResolved = FALSE
        AND me.ErrorSource = 'validation'
    ) THEN TRUE
    ELSE FALSE
  END
  WHERE cm.IsValidated IS NULL
    AND cm.IsActive = TRUE
    AND cm.StemGUID IS NOT NULL
    AND (? IS NULL OR c.CensusID = ?)
    AND (? IS NULL OR c.PlotID = ?);
    `;

  try {
    // Begin transaction
    transactionID = await connectionManager.beginTransaction();

    await connectionManager.executeQuery(updateQuery, [censusID, censusID, plotID, plotID]);

    await connectionManager.commitTransaction(transactionID ?? '');
  } catch (error: any) {
    // Roll back on error
    await connectionManager.rollbackTransaction(transactionID ?? '');
    ailogger.error(`Error during updateValidatedRows:`, error.message);
    throw new Error(`updateValidatedRows failed for validation: Please check the logs for more details.`);
  } finally {
    // Close the connection
    await connectionManager.closeConnection();
  }
}
