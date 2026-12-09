// bulk data CRUD flow API endpoint -- intended to allow multiline interactions and bulk updates via datagrid
import { NextRequest, NextResponse } from 'next/server';
import { FileRowSet } from '@/config/macros/formdetails';
import { insertOrUpdate } from '@/components/processors/processorhelperfunctions';
import { HTTPResponses, InsertUpdateProcessingProps } from '@/config/macros';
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
import { FORM_DIMENSION_LABELS, fractionalQuadratDimensionError } from '@/lib/ingestion/quadrat-dimension-validation';
import { dataTooLongMessage } from '@/lib/db/datatoolong';
import { UploadRefusedError } from '@/lib/uploads/upload-refused-error';

/** Measurement uploads store these identifiers trimmed, and stored ones are compared with spaces counted. */
function withoutOuterSpaces(identifier: string | null): string | null {
  return typeof identifier === 'string' ? identifier.trim() : identifier;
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

  if (dataType === 'quadrats') {
    for (const row of Object.values(rows)) {
      const fractionalSizeError = fractionalQuadratDimensionError(String(row.quadrat ?? ''), { dimx: row.dimx, dimy: row.dimy }, FORM_DIMENSION_LABELS);
      if (fractionalSizeError) return NextResponse.json({ error: fractionalSizeError }, { status: HTTPResponses.INVALID_REQUEST });
    }
  }

  const connectionManager = ConnectionManager.getInstance();
  let transactionID: string | undefined = undefined;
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
      for (const rowID in rows) {
        const rowData = rows[rowID];
        const props: InsertUpdateProcessingProps = {
          schema,
          connectionManager: connectionManager,
          formType: dataType,
          rowData,
          plot: plot,
          census: census,
          quadratID: undefined,
          transactionID,
          fullName: changedBy
        };
        await insertOrUpdate(props);
      }
    }
    await connectionManager.commitTransaction(transactionID ?? '');
    return new NextResponse(JSON.stringify({ message: 'Insert to SQL successful' }), { status: HTTPResponses.OK });
  } catch (e: unknown) {
    ailogger.error(`bulkcrud ${dataType} write failed:`, toError(e));
    await connectionManager.rollbackTransaction(transactionID ?? '');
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
