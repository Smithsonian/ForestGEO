// bulk data CRUD flow API endpoint -- intended to allow multiline interactions and bulk updates via datagrid
import { NextRequest, NextResponse } from 'next/server';
import { FileRow, FileRowSet } from '@/config/macros/formdetails';
import { insertOrUpdate, ReferenceRowWriteOutcome } from '@/components/processors/processorhelperfunctions';
import { HTTPResponses } from '@/config/macros';
import ConnectionManager from '@/lib/db/connectionmanager';
import { Plot } from '@/lib/db/definitions/zones';
import { OrgCensus } from '@/lib/db/definitions/timekeeping';
import ailogger from '@/ailogger';
import { safeFormatQuery } from '@/lib/db/sqlsecurity';
import { generateShortBatchID } from '@/config/utils';
import { auth } from '@/auth';
import { assertSchemaAccess } from '@/lib/authz';
import { callBulkIngestionInCallerTransaction, transactionExecutorFor } from '@/lib/ingestion/bulk-ingestion-call';
import { recordCommittedCoreMeasurementsAudit } from '@/lib/changelog/ingestion-audit';
import { authenticatedSessionIdentity } from '@/lib/changelog/identity';
import { BULK_CRUD_FILE_ID } from '@/lib/uploads/file-names';
import { BULKCRUD_REJECTION_MESSAGES, findMissingBulkcrudContext, isMeasurementGridType } from '@/lib/bulkcrud/required-context';
import { INTERNAL_SERVER_ERROR_MESSAGE, toError } from '@/lib/errorhelpers';
import { MAX_GENERATED_QUADRATS } from '@/lib/provisioning/grid-generator';
import {
  BULKCRUD_ENTRY_NAME_FIELD,
  BULKCRUD_REFUSAL_CODES,
  BULKCRUD_SUCCESS_MESSAGE,
  describeAllRowsAlreadyExist,
  type BulkcrudSkippedRow,
  type BulkcrudSubmitOutcome
} from '@/lib/bulkcrud/submit-outcome';
import {
  describeQuadratsOutsidePlot,
  describeTooManyManualQuadratRows,
  describeUnusableManualQuadratRows,
  lockPlotForManualQuadratEntry,
  parseManualQuadratRows,
  PlotNotFoundError,
  QuadratGeometryValidationError,
  recordManualQuadratOverlapWarning,
  summarizeOverlapsIntroducedByQuadrats,
  toManualQuadratFileRow,
  type ParsedManualQuadratRows
} from '@/lib/ingestion/quadrat-write-boundary';
import { dataTooLongMessage } from '@/lib/db/datatoolong';
import { UploadRefusedError } from '@/lib/uploads/upload-refused-error';

/** Measurement uploads store these identifiers trimmed, and stored ones are compared with spaces counted. */
function withoutOuterSpaces(identifier: string | null): string | null {
  return typeof identifier === 'string' ? identifier.trim() : identifier;
}

interface ManualQuadratEntry {
  parsedRows: ParsedManualQuadratRows;
  plotID: number;
}

interface ReferenceRowsWrite {
  connectionManager: ConnectionManager;
  schema: string;
  dataType: string;
  rows: FileRowSet;
  manualQuadratEntry: ManualQuadratEntry | undefined;
  plot: Plot | undefined;
  census: OrgCensus | undefined;
  transactionID: string;
  changedBy: string;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function refuseQuadratRows(sentence: string): NextResponse {
  return NextResponse.json({ error: sentence, code: BULKCRUD_REFUSAL_CODES.invalidQuadratGeometry }, { status: HTTPResponses.INVALID_REQUEST });
}

function enteredName(dataType: string, rowData: FileRow): string {
  return String(rowData[BULKCRUD_ENTRY_NAME_FIELD[dataType]] ?? '').trim();
}

/** Writes the rows of a non-measurement grid in the caller's transaction and says which were skipped as existing. */
async function writeReferenceRows(write: ReferenceRowsWrite): Promise<BulkcrudSubmitOutcome> {
  const { connectionManager, schema, dataType, rows, manualQuadratEntry, plot, census, transactionID, changedBy } = write;
  let rowsToWrite: [string, FileRow][] = Object.entries(rows);
  if (manualQuadratEntry) {
    const { parsedRows, plotID } = manualQuadratEntry;
    const plotBounds = await lockPlotForManualQuadratEntry(connectionManager, schema, plotID, transactionID);
    const unusableRowMessages = [...parsedRows.unusableRowMessages, ...describeQuadratsOutsidePlot(parsedRows.usableRows, plotBounds)];
    if (unusableRowMessages.length > 0) throw new QuadratGeometryValidationError(describeUnusableManualQuadratRows(unusableRowMessages));
    rowsToWrite = parsedRows.usableRows.map(row => [row.rowID, toManualQuadratFileRow(row)]);
  }

  const skippedRows: BulkcrudSkippedRow[] = [];
  const insertedQuadratNames: string[] = [];
  let savedRowCount = 0;
  for (const [rowID, rowData] of rowsToWrite) {
    const outcome = await insertOrUpdate({
      schema,
      connectionManager,
      formType: dataType,
      rowData,
      plot,
      census,
      quadratID: undefined,
      transactionID,
      fullName: changedBy
    });
    if (outcome === ReferenceRowWriteOutcome.SKIPPED_EXISTING) {
      skippedRows.push({ rowID, name: enteredName(dataType, rowData) });
      continue;
    }
    savedRowCount += 1;
    if (manualQuadratEntry) insertedQuadratNames.push(enteredName(dataType, rowData));
  }

  if (!manualQuadratEntry || savedRowCount === 0) return { savedRowCount, skippedRows, overlapSummary: null };
  const overlapSummary = await summarizeOverlapsIntroducedByQuadrats(connectionManager, schema, manualQuadratEntry.plotID, insertedQuadratNames, transactionID);
  if (overlapSummary) {
    await recordManualQuadratOverlapWarning(
      transactionExecutorFor(connectionManager, transactionID),
      schema,
      manualQuadratEntry.plotID,
      changedBy,
      overlapSummary
    );
  }
  return { savedRowCount, skippedRows, overlapSummary };
}

// Force Node.js runtime for database and Azure SDK compatibility
// mysql2 and @azure/storage-* are not compatible with Edge Runtime
export const runtime = 'nodejs';

export async function POST(request: NextRequest) {
  const body = await request.json();
  const dataType: string = body.gridType;
  const schema: string = body.schema;
  const plot: Plot | undefined = body.plot;
  const census: OrgCensus | undefined = body.census;
  const rows: FileRowSet = body.fileRowSet;
  const missingContext = findMissingBulkcrudContext(dataType, plot, census);
  if (missingContext) {
    return NextResponse.json({ error: missingContext }, { status: HTTPResponses.BAD_REQUEST });
  }
  if (!rows || Object.keys(rows).length === 0) {
    return NextResponse.json({ error: BULKCRUD_REJECTION_MESSAGES.missingRows }, { status: HTTPResponses.BAD_REQUEST });
  }

  // Scope required by recordCommittedCoreMeasurementsAudit (#507) — validated here, BEFORE
  // beginTransaction, so a missing plotID/censusID returns 400 without ever opening a
  // transaction that this early return would then leave uncommitted and un-rolled-back.
  const isMeasurementUpload = isMeasurementGridType(dataType);
  const measurementPlotID = plot?.plotID;
  const measurementCensusID = census?.dateRanges?.[0]?.censusID;
  if (isMeasurementUpload && (measurementPlotID === undefined || measurementCensusID === undefined)) {
    return NextResponse.json(
      { error: 'plot.plotID and census.dateRanges[0].censusID are required for measurement bulk inserts', code: 'MEASUREMENT_SCOPE_REQUIRED' },
      { status: HTTPResponses.INVALID_REQUEST }
    );
  }

  // Per-site authorization enforced INLINE rather than via `withRouteAuthz` +
  // `fromBody('schema')`. This route accepts a potentially large `fileRowSet`
  // bulk payload; `fromBody` clones and fully re-parses the whole body to read
  // one field, doubling parse cost on the hot bulk path. The handler already
  // parsed the body above, so we reuse the resolved `schema` directly. The
  // meta-test (app/api/route-policy.test.ts) recognises the
  // `assertSchemaAccess` + `if (denied) return denied` pair as a valid signal.
  const session = await auth();
  if (!session?.user) {
    return NextResponse.json({ error: 'Unauthenticated', code: 'UNAUTHENTICATED' }, { status: HTTPResponses.UNAUTHORIZED });
  }
  const denied = assertSchemaAccess(session, schema);
  if (denied) return denied;

  // Server-resolved identity for every audit row this request writes (#507).
  // MUST come from the authenticated session, never from a client-supplied
  // field — this route accepts no `user` field precisely so there is nothing
  // to forge.
  const changedBy = authenticatedSessionIdentity(session.user);

  // Validate schema to prevent SQL injection
  let insertSQL: string;
  try {
    insertSQL = safeFormatQuery(
      schema,
      `INSERT INTO ??.temporarymeasurements (FileID, BatchID, PlotID, CensusID, TreeTag, StemTag, SpeciesCode, QuadratName, LocalX, LocalY, DBH, HOM, MeasurementDate, Codes, Comments)
      VALUES ?`
    );
  } catch (error: any) {
    ailogger.error(`Invalid schema in bulkcrud: ${schema}`);
    return NextResponse.json({ error: error.message }, { status: HTTPResponses.BAD_REQUEST });
  }

  let manualQuadratEntry: ManualQuadratEntry | undefined;
  if (dataType === 'quadrats') {
    const plotID = plot?.plotID;
    if (!isPositiveInteger(plotID)) return NextResponse.json({ error: BULKCRUD_REJECTION_MESSAGES.missingPlot }, { status: HTTPResponses.BAD_REQUEST });
    const rowCount = Object.keys(rows).length;
    if (rowCount > MAX_GENERATED_QUADRATS) return refuseQuadratRows(describeTooManyManualQuadratRows(rowCount));
    const parsedRows = parseManualQuadratRows(rows);
    if (parsedRows.usableRows.length === 0) return refuseQuadratRows(describeUnusableManualQuadratRows(parsedRows.unusableRowMessages));
    manualQuadratEntry = { parsedRows, plotID };
  }

  const connectionManager = ConnectionManager.getInstance();
  let transactionID: string | undefined = undefined;
  let referenceOutcome: BulkcrudSubmitOutcome | undefined;
  try {
    const activeTransactionID = await connectionManager.beginTransaction();
    transactionID = activeTransactionID;
    if (isMeasurementUpload) {
      const batchID = generateShortBatchID();
      // Narrowed by the isMeasurementUpload guard above, which ran before beginTransaction.
      const plotID = measurementPlotID as number;
      const censusID = measurementCensusID as number;
      const values = Object.values(rows).map(row => [
        BULK_CRUD_FILE_ID,
        batchID,
        plotID,
        censusID,
        withoutOuterSpaces(row.tag),
        withoutOuterSpaces(row.stemtag),
        withoutOuterSpaces(row.spcode),
        withoutOuterSpaces(row.quadrat),
        row.lx,
        row.ly,
        row.dbh,
        row.hom,
        row.date,
        row.codes,
        row.description
      ]);
      await connectionManager.executeQuery(insertSQL, [values], transactionID);
      const tx = transactionExecutorFor(connectionManager, activeTransactionID);
      await callBulkIngestionInCallerTransaction(tx, schema, BULK_CRUD_FILE_ID, batchID);
      // Audits every coremeasurements row the CALL just committed, in the SAME
      // transaction (#507) — a thrown error here (e.g. the audit INSERT itself
      // fails) rolls this request's rows AND the audit back together via the
      // outer catch's rollbackTransaction, exactly like ingest-batch.ts's
      // caller-owned-transaction sub-batches.
      await recordCommittedCoreMeasurementsAudit({
        tx,
        schema,
        fileID: BULK_CRUD_FILE_ID,
        batchID,
        changedBy,
        plotID,
        censusID
      });
    } else {
      referenceOutcome = await writeReferenceRows({
        connectionManager,
        schema,
        dataType,
        rows,
        manualQuadratEntry,
        plot,
        census,
        transactionID: activeTransactionID,
        changedBy
      });
      if (referenceOutcome.savedRowCount === 0) {
        await connectionManager.rollbackTransaction(activeTransactionID);
        return NextResponse.json(
          {
            error: describeAllRowsAlreadyExist(dataType, referenceOutcome.skippedRows),
            code: BULKCRUD_REFUSAL_CODES.allRowsAlreadyExist,
            skippedRows: referenceOutcome.skippedRows
          },
          { status: HTTPResponses.CONFLICT }
        );
      }
    }
    await connectionManager.commitTransaction(transactionID ?? '');
    return new NextResponse(JSON.stringify({ message: BULKCRUD_SUCCESS_MESSAGE, ...referenceOutcome }), { status: HTTPResponses.OK });
  } catch (e: unknown) {
    ailogger.error(`bulkcrud ${dataType} write failed:`, toError(e));
    await connectionManager.rollbackTransaction(transactionID ?? '');
    if (e instanceof QuadratGeometryValidationError) return refuseQuadratRows(e.message);
    if (e instanceof PlotNotFoundError) {
      return NextResponse.json({ error: e.message, code: BULKCRUD_REFUSAL_CODES.plotNotFound }, { status: HTTPResponses.INVALID_REQUEST });
    }
    const tooLongMessage = isMeasurementUpload ? undefined : dataTooLongMessage(e);
    if (tooLongMessage) return NextResponse.json({ error: tooLongMessage }, { status: HTTPResponses.INVALID_REQUEST });
    return new NextResponse(
      JSON.stringify({
        error: e instanceof UploadRefusedError ? e.message : INTERNAL_SERVER_ERROR_MESSAGE
      }),
      { status: HTTPResponses.INTERNAL_SERVER_ERROR }
    );
  } finally {
    await connectionManager.closeConnection();
  }
}
