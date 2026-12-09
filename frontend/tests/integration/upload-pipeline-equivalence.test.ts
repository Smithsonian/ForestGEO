/**
 * Sync-vs-worker pipeline equivalence — drift guard (async-upload Task 13).
 *
 * ONE fixture CSV is pushed through BOTH measurement upload pipelines inside a
 * single provisioned schema, against two separate plot/census scopes:
 *
 *   SYNC (scope A)   — the interactive pipeline's exact calls:
 *                      stageMeasurementChunk invoked the way
 *                      app/api/sqlpacketload/route.ts invokes it on the
 *                      server-resolution path (rawRows + csvHeaders + delimiter,
 *                      storedMapping undefined, preKeyedRows undefined), parse
 *                      rejects pushed the way the client + batchedupload route
 *                      record them, then ingestBatch and collapseCensus.
 *   WORKER (scope B) — the full background worker via runJobIfClaimable with an
 *                      injected fetchFileText returning the same CSV text.
 *
 * The resulting coremeasurements (resolved rows joined out to
 * TreeTag/StemTag/SpeciesCode/Quadrat/coords/DBH/HOM/Date/Codes, plus
 * unresolved reject rows) are compared FIELD-LEVEL after normalizing only
 * scope-dependent values (IDs, batch ids, SourceRowIndex sign — the worker
 * deliberately records rejects in the negative index namespace). Ordering is
 * by logical row content, never by auto-increment IDs. Any divergence prints
 * full row diffs via toEqual.
 *
 * Both pipelines record a file's parse rejects only AFTER that file has been ingested (#610);
 * rejects recorded before ingestion are deleted by ingestBatch's failed-initial-census recovery
 * on a first upload and by its same-file cleanup otherwise. The worker records a file that has
 * valid rows right after that file's ingestion and defers only a file with no valid rows
 * (lib/background-jobs/worker.ts, "ORDER IS LOAD-BEARING" and "DEFERRED RECORDING"); the wizard
 * additionally holds every file's rejects until all files are ingested. This test uses one
 * file, so it proves the two pipelines persist the same rejects when the sync calls run in
 * that order; components/uploadsystem/segments/uploadfiresql.test.tsx pins that the wizard
 * holds its rejects until every file is ingested.
 *
 * Prerequisites: docker compose up -d mysql
 *
 * Run in isolation:
 *   npx vitest run --config vitest.integration.config.mts tests/integration/upload-pipeline-equivalence.test.ts
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import mysql, { type Connection, type Pool, type RowDataPacket } from 'mysql2/promise';
import Papa from 'papaparse';
import { setupTestDatabase, teardownTestDatabase, type TestData } from '../setup/local-db-setup';

// ---------------------------------------------------------------------------
// Safety guard — setupTestDatabase DROPs/CREATEs its schema and this suite
// DELETEs from the shared catalog schema; never run remote.
// ---------------------------------------------------------------------------

const TEST_DB_HOST = process.env.TEST_DB_HOST || 'localhost';

if (!['localhost', '127.0.0.1', '::1'].includes(TEST_DB_HOST)) {
  throw new Error(
    `[upload-pipeline-equivalence] Refusing to run: TEST_DB_HOST="${TEST_DB_HOST}" is not a local address. ` +
      `This suite drops/recreates its test schema and clears catalog.background_jobs; it must only run locally.`
  );
}

// ---------------------------------------------------------------------------
// Shared state bridge — identical pattern to upload-worker.test.ts: route every
// schema-side query through one real MySQL connection, and the catalog through
// a local pool.
// ---------------------------------------------------------------------------

const TRANSACTION_ID_PREFIX = 'equivalence-tx-';

const sharedState = vi.hoisted(() => ({
  connection: null as import('mysql2/promise').Connection | null,
  activeTransactionID: null as string | null,
  transactionCounter: 0,
  catalogPool: null as import('mysql2/promise').Pool | null
}));

vi.mock('@/lib/db/connectionmanager', () => {
  const manager = {
    executeQuery: async (query: string, params?: unknown[], transactionID?: string) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (transactionID && transactionID !== sharedState.activeTransactionID) {
        throw new Error(`ConnectionManager mock: transactionID mismatch (got "${transactionID}", active "${sharedState.activeTransactionID}")`);
      }
      const [rows] = await sharedState.connection.query(query, (params as unknown[]) ?? []);
      return rows;
    },
    beginTransaction: async () => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (sharedState.activeTransactionID) throw new Error('ConnectionManager mock: transaction already active');
      await sharedState.connection.beginTransaction();
      sharedState.transactionCounter += 1;
      const id = `${TRANSACTION_ID_PREFIX}${sharedState.transactionCounter}`;
      sharedState.activeTransactionID = id;
      return id;
    },
    commitTransaction: async (transactionID: string) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (transactionID !== sharedState.activeTransactionID) throw new Error('ConnectionManager mock: commit transactionID mismatch');
      await sharedState.connection.commit();
      sharedState.activeTransactionID = null;
    },
    rollbackTransaction: async (transactionID: string) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (transactionID !== sharedState.activeTransactionID) throw new Error('ConnectionManager mock: rollback transactionID mismatch');
      await sharedState.connection.rollback();
      sharedState.activeTransactionID = null;
    },
    withTransaction: async <T>(fn: (tx: { query: (sql: string, params?: unknown[]) => Promise<any>; readonly id: string }) => Promise<T>): Promise<T> => {
      const id = await manager.beginTransaction();
      try {
        const tx = {
          id,
          query: (sql: string, params?: unknown[]) => manager.executeQuery(sql, params, id)
        };
        const result = await fn(tx);
        await manager.commitTransaction(id);
        return result;
      } catch (error) {
        await manager.rollbackTransaction(id);
        throw error;
      }
    },
    acquireApplicationLock: async (lockName: string, _transactionID: string, timeoutMs: number) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      const [rows] = await sharedState.connection.query<import('mysql2/promise').RowDataPacket[]>('SELECT GET_LOCK(?, ?) as acquired', [
        lockName,
        Math.ceil(timeoutMs / 1000)
      ]);
      return (rows as import('mysql2/promise').RowDataPacket[])[0]?.acquired === 1;
    },
    cleanupStaleTransactions: async () => undefined,
    closeConnection: async () => undefined
  };
  return { default: { getInstance: () => manager } };
});

vi.mock('@/lib/db/poolmonitorsingleton', () => ({
  getPoolMonitorInstance: () => {
    if (!sharedState.catalogPool) throw new Error('Test catalog pool not initialized');
    const pool = sharedState.catalogPool;
    return {
      pool,
      getUsablePool: async () => pool,
      getConnection: () => pool.getConnection(),
      signalActivity: () => undefined
    };
  }
}));

vi.mock('@/ailogger', () => ({
  default: {
    info: (msg: string) => console.log(`[ailogger.info] ${msg}`),
    warn: (msg: string) => console.log(`[ailogger.warn] ${msg}`),
    error: (msg: string, ...rest: unknown[]) => console.log(`[ailogger.error] ${msg}`, ...rest)
  }
}));

import { applyCatalogMigrationsForTests } from '../setup/catalog-migrations';
import { seedCatalogTables } from './admin-provision/_shared';
import { createUploadBackgroundJob, getBackgroundJob } from '@/lib/background-jobs/repository';
import { runJobIfClaimable, type WorkerDeps } from '@/lib/background-jobs/worker';
import { ensureUploadSessionsTable } from '@/config/uploadsessiontracker';
import { FormType, SourceFormat, type FileRow } from '@/config/macros/formdetails';
import { UploadMode } from '@/config/uploadmodes';
import { generateShortBatchID } from '@/config/utils';
import ConnectionManager from '@/lib/db/connectionmanager';
import { detectDelimiter } from '@/lib/uploads/detect-delimiter';
import type { StageChunkInput } from '@/lib/uploads/stage-measurements';
import { ingestBatch } from '@/lib/uploads/ingest-batch';
import { collapseCensus } from '@/lib/uploads/collapse-census';
import { recordFailedMeasurementRows } from '@/lib/uploads/record-invalid-rows';
import type { FailedMeasurementsRDS } from '@/lib/db/definitions/core';
import { toFailedMeasurementRequestRows } from '@/components/uploadsystemhelpers/failedmeasurementrequestrows';
import { testDbServerOptions } from '../setup/test-db-connection';
import { stageThenReplaceCensus, startFreshUploadSession } from '../setup/upload-session-fixtures';

// ---------------------------------------------------------------------------
// Fixture — ONE CSV through both pipelines.
//   - alias headers: treetag (alias of tag), SpeciesCode (alias of spcode)
//   - row E1006 is invalid (missing required quadrat) → parse reject
//   - rows E1001/E1003 exercise decimal precision (3+ decimal DBH/coords);
//     E1001 and the E1006 reject carry 7-decimal DBH and HOM (contract 7, #612)
// ---------------------------------------------------------------------------

const FILE_NAME = 'equivalence-fixture.csv';
const TEST_USER = 'equivalence-test@forestgeo.test';
const SYNC_UPLOAD_SESSION_ID = 'equivalence-sync-upload-session';
const BLOB_CONTAINER = 'equivalence-test-container';
const MEASUREMENT_DATE = '2024-03-15';

const VALID_ROW_COUNT = 5;
const REJECT_ROW_COUNT = 1;

// What MySQL gives for CAST('<fixture text>' AS DECIMAL(12,6)): E1001 uploads DBH 10.4567891 and
// HOM 1.3456789, the E1006 reject uploads DBH 11.1234567 and HOM 1.3456789.
const INGESTED_ROW_STORED_PRECISION = { dbh: 10.456789, hom: 1.345679 };
const REJECT_ROW_STORED_PRECISION = { dbh: 11.123457, hom: 1.345679 };

interface UploadFixture {
  csv: string;
  validRowCount: number;
  rejectRowCount: number;
}

const FIXTURE_CSV = [
  'treetag,stemtag,SpeciesCode,quadrat,lx,ly,px,py,dbh,hom,date,codes',
  `E1001,1,ACERRU,Q01,1.4567,2.5,0,-0.271,10.4567891,1.3456789,${MEASUREMENT_DATE},A`,
  `E1002,1,QUERCO,Q01,3.25,4.75,3.25,,20.4,1.3,${MEASUREMENT_DATE},A`,
  `E1003,1,PINUST,Q02,5.5,6.5,,267.5,30.125,1.35,${MEASUREMENT_DATE},A`,
  `E1004,1,FAGUGR,Q02,7.5,8.5,-10,0,15.2,1.3,${MEASUREMENT_DATE},A`,
  `E1005,1,BETUAL,Q03,9.5,0.5,123.123456,456.654321,25.8,1.3,${MEASUREMENT_DATE},A`,
  `E1006,1,ACERRU,,2.5,3.5,abc,0,11.1234567,1.3456789,${MEASUREMENT_DATE},A`
].join('\n');

const STANDARD_FIXTURE: UploadFixture = { csv: FIXTURE_CSV, validRowCount: VALID_ROW_COUNT, rejectRowCount: REJECT_ROW_COUNT };

const EXCEL_SERIAL_DATE = '45366';
const HEXADECIMAL_DBH = '0x1A';
const TOO_LONG_TREE_TAG = 'L'.repeat(25);
const LONGEST_STORABLE_TREE_TAG = 'M'.repeat(20);
const LONGEST_STORABLE_STEM_TAG = 'S'.repeat(10);
const REJECTED_VALUES_SYNC_SESSION_ID = 'equivalence-rejected-values-sync-upload-session';
const REJECTED_VALUES_FIXTURE: UploadFixture = {
  csv: [
    'treetag,stemtag,SpeciesCode,quadrat,lx,ly,px,py,dbh,hom,date,codes',
    `V1001,1,ACERRU,Q01,1.5,2.5,,,10.5,1.3,${MEASUREMENT_DATE},A`,
    `V1002,1,QUERCO,Q01,3.5,4.5,,,20.5,1.3,${EXCEL_SERIAL_DATE},A`,
    `V1003,1,PINUST,Q02,5.5,6.5,,,30.5,1.3,${MEASUREMENT_DATE},A`,
    `V1004,1,FAGUGR,Q02,7.5,8.5,,,${HEXADECIMAL_DBH},1.3,${MEASUREMENT_DATE},A`,
    `${TOO_LONG_TREE_TAG},1,BETUAL,Q03,9.5,0.5,,,40.5,1.3,${MEASUREMENT_DATE},A`,
    `${LONGEST_STORABLE_TREE_TAG},${LONGEST_STORABLE_STEM_TAG},ACERRU,Q03,9.5,1.5,,,50.5,1.3,${MEASUREMENT_DATE},A`
  ].join('\n'),
  validRowCount: 3,
  rejectRowCount: 3
};

const PADDED_IDENTIFIERS_SYNC_SESSION_ID = 'equivalence-padded-identifiers-sync-upload-session';
const PADDED_IDENTIFIERS_FIXTURE: UploadFixture = {
  csv: ['treetag,stemtag,SpeciesCode,quadrat,lx,ly,dbh,hom,date,codes', `W1001 , 1,ACERRU , Q01,1.5,2.5,10.5,1.3,${MEASUREMENT_DATE},A`].join('\n'),
  validRowCount: 1,
  rejectRowCount: 0
};

// ---------------------------------------------------------------------------
// Normalized row shapes — every scope-dependent field (auto-increment IDs,
// PlotID/CensusID, batch ids, timestamps) is excluded; SourceRowIndex is
// compared by magnitude because the worker intentionally records rejects in
// the negative index namespace.
// ---------------------------------------------------------------------------

interface ResolvedRowSnapshot {
  treeTag: string;
  stemTag: string;
  speciesCode: string;
  quadratName: string;
  localX: number | null;
  localY: number | null;
  stemPlotX: number | null;
  stemPlotY: number | null;
  rawPlotX: number | null;
  rawPlotY: number | null;
  dbh: number | null;
  hom: number | null;
  measurementDate: string | null;
  codes: string | null;
}

interface RejectRowSnapshot {
  rawTreeTag: string | null;
  rawStemTag: string | null;
  rawSpCode: string | null;
  rawQuadrat: string | null;
  rawX: number | null;
  rawY: number | null;
  rawPlotX: number | null;
  rawPlotY: number | null;
  dbh: number | null;
  hom: number | null;
  measurementDate: string | null;
  rawCodes: string | null;
  rawComments: string | null;
  description: string | null;
  sourceRowIndexMagnitude: number | null;
}

function toNumberOrNull(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function toStringOrNull(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  return String(value);
}

describe('upload pipeline equivalence — sync route vs background worker', () => {
  let connection: Connection;
  let testData: TestData;
  let config: { database: string };
  let schema: string;
  let catalogPool: Pool;

  // Scope A — the seeded plot/census, used by the SYNC pipeline.
  let plotA: number;
  let censusA: number;
  // Scope B — a second plot/census in the SAME schema, used by the WORKER.
  let plotB: number;
  let censusB: number;

  beforeAll(async () => {
    const setup = await setupTestDatabase();
    connection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    schema = setup.config.database;
    plotA = testData.plots[0].plotID;
    censusA = testData.census[0].censusID;
    sharedState.connection = connection;

    catalogPool = mysql.createPool({
      ...testDbServerOptions(),
      connectionLimit: 5
    });
    sharedState.catalogPool = catalogPool;
    await seedCatalogTables(catalogPool);
    await applyCatalogMigrationsForTests();
    await catalogPool.query(`DELETE FROM catalog.sites WHERE SchemaName = ?`, [schema]);
    await catalogPool.query(
      `INSERT INTO catalog.sites
         (SiteName, SchemaName, SQDimX, SQDimY, DefaultUOMDBH, DefaultUOMHOM, DoubleDataEntry)
       VALUES ('Upload Equivalence Test Site', ?, 20, 20, 'cm', 'm', 0)`,
      [schema]
    );

    // Scope B: second plot with the same quadrat names and an own census so the
    // worker run is fully independent of scope A inside the same schema.
    await connection.query(
      `INSERT INTO plots (PlotName, LocationName, CountryName, DimensionX, DimensionY, Area, GlobalX, GlobalY, GlobalZ, PlotShape, PlotDescription)
       VALUES ('Equivalence Plot B', 'Test Location', 'Panama', 500, 500, 250000, 0, 0, 0, 'square', 'Worker-path scope for the equivalence drift guard')`
    );
    const [plotRows] = await connection.query<RowDataPacket[]>(`SELECT PlotID FROM plots WHERE PlotName = 'Equivalence Plot B'`);
    plotB = Number(plotRows[0].PlotID);

    // Distinct StartX/StartY per plot-B quadrat: uq_quadrats_full does not
    // include PlotID, so re-using plot A's (name, 0, 0, ...) tuple collides.
    const PLOT_B_QUADRAT_OFFSET = 100;
    const quadratNames = ['Q01', 'Q02', 'Q03'];
    for (let i = 0; i < quadratNames.length; i++) {
      await connection.query(
        `INSERT INTO quadrats (PlotID, QuadratName, StartX, StartY, DimensionX, DimensionY, Area, QuadratShape)
         VALUES (?, ?, ?, ?, 20, 20, 400, 'square')`,
        [plotB, quadratNames[i], PLOT_B_QUADRAT_OFFSET + i * 20, PLOT_B_QUADRAT_OFFSET]
      );
    }

    await connection.query(`INSERT INTO census (PlotID, PlotCensusNumber, StartDate, EndDate) VALUES (?, 1, '2024-01-01', '2024-12-31')`, [plotB]);
    const [censusRows] = await connection.query<RowDataPacket[]>(`SELECT CensusID FROM census WHERE PlotID = ? AND PlotCensusNumber = 1`, [plotB]);
    censusB = Number(censusRows[0].CensusID);

    // upload_sessions must exist before the worker run below; create it via
    // the production bootstrap (same as upload-worker.test.ts).
    await ensureUploadSessionsTable(schema);

    // Catalog rows in FK-safe order: events → files → jobs.
    await catalogPool.query(`DELETE FROM catalog.background_job_events`);
    await catalogPool.query(`DELETE FROM catalog.background_job_files`);
    await catalogPool.query(`DELETE FROM catalog.background_jobs`);

    console.log(`[setup] schema=${schema} scopeA(plot=${plotA},census=${censusA}) scopeB(plot=${plotB},census=${censusB})`);
  }, 120000);

  afterAll(async () => {
    sharedState.catalogPool = null;
    if (catalogPool) {
      await catalogPool.query(`DELETE FROM catalog.sites WHERE SchemaName = ?`, [schema]);
      await catalogPool.end();
    }
    sharedState.connection = null;
    await teardownTestDatabase(connection, config);
  });

  // -------------------------------------------------------------------------
  // Snapshot helpers — ordered by logical row content, never by IDs.
  // -------------------------------------------------------------------------

  async function fetchResolvedRows(censusID: number): Promise<ResolvedRowSnapshot[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT t.TreeTag, s.StemTag, sp.SpeciesCode, q.QuadratName,
              s.LocalX, s.LocalY, s.PlotX, s.PlotY, cm.RawPlotX, cm.RawPlotY,
              cm.MeasuredDBH, cm.MeasuredHOM,
              DATE_FORMAT(cm.MeasurementDate, '%Y-%m-%d') AS MeasurementDate,
              (SELECT GROUP_CONCAT(ca.Code ORDER BY ca.Code SEPARATOR ';')
                 FROM cmattributes ca
                WHERE ca.CoreMeasurementID = cm.CoreMeasurementID) AS Codes
       FROM coremeasurements cm
       JOIN stems s ON s.StemGUID = cm.StemGUID
       JOIN trees t ON t.TreeID = s.TreeID
       JOIN quadrats q ON q.QuadratID = s.QuadratID
       JOIN species sp ON sp.SpeciesID = t.SpeciesID
       WHERE cm.CensusID = ? AND cm.StemGUID IS NOT NULL
       ORDER BY t.TreeTag, s.StemTag, sp.SpeciesCode, q.QuadratName, cm.MeasuredDBH, cm.MeasurementDate`,
      [censusID]
    );
    return rows.map(row => ({
      treeTag: String(row.TreeTag),
      stemTag: String(row.StemTag),
      speciesCode: String(row.SpeciesCode),
      quadratName: String(row.QuadratName),
      localX: toNumberOrNull(row.LocalX),
      localY: toNumberOrNull(row.LocalY),
      stemPlotX: toNumberOrNull(row.PlotX),
      stemPlotY: toNumberOrNull(row.PlotY),
      rawPlotX: toNumberOrNull(row.RawPlotX),
      rawPlotY: toNumberOrNull(row.RawPlotY),
      dbh: toNumberOrNull(row.MeasuredDBH),
      hom: toNumberOrNull(row.MeasuredHOM),
      measurementDate: toStringOrNull(row.MeasurementDate),
      codes: toStringOrNull(row.Codes)
    }));
  }

  async function fetchRejectRows(censusID: number): Promise<RejectRowSnapshot[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT RawTreeTag, RawStemTag, RawSpCode, RawQuadrat, RawX, RawY, RawPlotX, RawPlotY,
              MeasuredDBH, MeasuredHOM,
              DATE_FORMAT(MeasurementDate, '%Y-%m-%d') AS MeasurementDate,
              RawCodes, RawComments, Description, SourceRowIndex
       FROM coremeasurements
       WHERE CensusID = ? AND StemGUID IS NULL
       ORDER BY RawTreeTag, RawStemTag, RawSpCode, RawQuadrat, MeasuredDBH`,
      [censusID]
    );
    return rows.map(row => ({
      rawTreeTag: toStringOrNull(row.RawTreeTag),
      rawStemTag: toStringOrNull(row.RawStemTag),
      rawSpCode: toStringOrNull(row.RawSpCode),
      rawQuadrat: toStringOrNull(row.RawQuadrat),
      rawX: toNumberOrNull(row.RawX),
      rawY: toNumberOrNull(row.RawY),
      rawPlotX: toNumberOrNull(row.RawPlotX),
      rawPlotY: toNumberOrNull(row.RawPlotY),
      dbh: toNumberOrNull(row.MeasuredDBH),
      hom: toNumberOrNull(row.MeasuredHOM),
      measurementDate: toStringOrNull(row.MeasurementDate),
      rawCodes: toStringOrNull(row.RawCodes),
      rawComments: toStringOrNull(row.RawComments),
      description: toStringOrNull(row.Description),
      // The worker records parse rejects with NEGATIVE indices (collision-free
      // namespace under UNIQUE (UploadBatchID, SourceRowIndex)); the sync
      // batchedupload route records them positive. Compare by magnitude.
      sourceRowIndexMagnitude: row.SourceRowIndex === null ? null : Math.abs(Number(row.SourceRowIndex))
    }));
  }

  // -------------------------------------------------------------------------
  // SYNC pipeline (scope A) — the interactive pipeline's exact calls.
  // -------------------------------------------------------------------------

  async function runSyncPipeline(fixture: UploadFixture, uploadSessionID: string): Promise<{ stagedCount: number; invalidRows: FileRow[] }> {
    const connectionManager = ConnectionManager.getInstance();
    const batchID = generateShortBatchID();

    // Parse exactly like the worker does (and like the client's raw-rows path):
    // raw Papa parse with header row, no transforms.
    const delimiter = detectDelimiter(fixture.csv, FILE_NAME, undefined);
    const parsed = Papa.parse<Record<string, string>>(fixture.csv, { delimiter, header: true, skipEmptyLines: true });
    const csvHeaders = (parsed.meta.fields ?? []).map(String);
    const rawRows = parsed.data;
    expect(rawRows).toHaveLength(fixture.validRowCount + fixture.rejectRowCount);

    // stageMeasurementChunk invoked the way app/api/sqlpacketload/route.ts
    // invokes it on the server-resolution path: rawRows + csvHeaders +
    // delimiter, storedMapping undefined (no client mapping), preKeyedRows
    // undefined, caller-owned transaction.
    let invalidRows: FileRow[] = [];
    const chunk: StageChunkInput = {
      schema,
      fileName: FILE_NAME,
      batchID,
      plotID: plotA,
      censusID: censusA,
      uploadMode: UploadMode.CLEAN_REUPLOAD,
      sourceFormat: SourceFormat.csv,
      rawRows,
      csvHeaders,
      delimiter,
      storedMapping: undefined,
      uploadSessionID,
      firstRowOrdinal: null,
      changedBy: TEST_USER,
      onInvalidRows: rows => {
        invalidRows = rows;
      }
    };
    await startFreshUploadSession(connection, { schema, sessionID: uploadSessionID, plotID: plotA, censusID: censusA });
    const { stageResult, replacement } = await stageThenReplaceCensus(connectionManager, connection, chunk);
    console.log(`[sync] replacement outcome=${replacement.outcome} deletedRows=${replacement.deletedRows} windowCount=${replacement.windowCount}`);
    console.log(
      `[sync] staged=${stageResult.insertedCount} expected=${stageResult.expectedCount} dropped=${stageResult.droppedCount} invalid=${invalidRows.length}`
    );

    // The interactive pipeline's processing phase comes first: ingest.
    const ingestResult = await ingestBatch(connectionManager, { schema, fileID: FILE_NAME, batchID, expectedScope: { plotID: plotA, censusID: censusA } });
    console.log(
      `[sync] ingest: subBatches=${ingestResult.processedSubBatches} totalRows=${ingestResult.totalRows} recovered=${ingestResult.recovered} ` +
        `failedSubBatches=${ingestResult.subBatchResults.filter(r => r.batchFailedButHandled).length}`
    );

    // Only then does the client push the server's failingRows to the batchedupload route, with the
    // client's own row mapping, recorded by the route's recordFailedMeasurementRows call (fresh batch ID,
    // fileID from the query param).
    if (invalidRows.length > 0) {
      const clientMappedRows = toFailedMeasurementRequestRows(invalidRows, plotA, censusA) as unknown as FailedMeasurementsRDS[];

      const rejectBatchID = generateShortBatchID();
      const rejectTxn = await connectionManager.beginTransaction();
      try {
        await recordFailedMeasurementRows(connectionManager, schema, clientMappedRows, FILE_NAME, rejectBatchID, plotA, censusA, rejectTxn);
        await connectionManager.commitTransaction(rejectTxn);
      } catch (error) {
        await connectionManager.rollbackTransaction(rejectTxn);
        throw error;
      }
    }

    await collapseCensus(connectionManager, { schema, censusID: censusA });

    return { stagedCount: stageResult.insertedCount, invalidRows };
  }

  // -------------------------------------------------------------------------
  // WORKER pipeline (scope B) — full runJobIfClaimable with injected blob text.
  // -------------------------------------------------------------------------

  async function runWorkerPipeline(fixture: UploadFixture): Promise<void> {
    const job = await createUploadBackgroundJob(
      catalogPool,
      {
        schema,
        plotID: plotB,
        censusID: censusB,
        uploadMode: UploadMode.CLEAN_REUPLOAD,
        sourceFormat: SourceFormat.csv,
        formType: FormType.measurements,
        payload: { selectedDelimiters: { [FILE_NAME]: ',' } },
        files: [
          {
            fileName: FILE_NAME,
            blobContainer: BLOB_CONTAINER,
            blobName: `uploads/${FILE_NAME}`,
            expectedRows: fixture.validRowCount + fixture.rejectRowCount
          }
        ]
      },
      TEST_USER
    );

    const deps: WorkerDeps = { fetchFileText: async () => fixture.csv };
    await runJobIfClaimable(job.jobID, deps);

    const finished = await getBackgroundJob(catalogPool, job.jobID);
    console.log(
      `[worker] job ${job.jobID}: status=${finished?.status} phase=${finished?.phase} processed=${finished?.processedRows} failed=${finished?.failedRows} lastError=${finished?.lastError}`
    );
    expect(finished!.status).toBe('completed');
    expect(finished!.processedRows).toBe(fixture.validRowCount);
    expect(finished!.failedRows).toBe(fixture.rejectRowCount);
  }

  // -------------------------------------------------------------------------
  // The drift guard
  // -------------------------------------------------------------------------

  it('produces field-identical resolved measurements through the sync route calls and the background worker', async () => {
    const syncRun = await runSyncPipeline(STANDARD_FIXTURE, SYNC_UPLOAD_SESSION_ID);
    await runWorkerPipeline(STANDARD_FIXTURE);

    // --- Resolved (ingested) rows: strict field-level equality. ---
    const syncResolved = await fetchResolvedRows(censusA);
    const workerResolved = await fetchResolvedRows(censusB);
    console.log(`[compare] sync resolved rows (${syncResolved.length}):\n${JSON.stringify(syncResolved, null, 2)}`);
    console.log(`[compare] worker resolved rows (${workerResolved.length}):\n${JSON.stringify(workerResolved, null, 2)}`);

    expect(syncResolved).toHaveLength(VALID_ROW_COUNT);
    expect(workerResolved).toHaveLength(VALID_ROW_COUNT);
    // Field-level equality of the two result sets — a failure here prints the
    // full row diff.
    expect(syncResolved).toEqual(workerResolved);

    // Pin the stored precision so a divergence can't hide behind both sides
    // changing together unnoticed: a 7-decimal DBH and HOM are stored at the
    // six decimals the DECIMAL(12,6) columns hold (contract 7, #612), and stem
    // coordinates keep their full precision (1.4567 survives into stems.LocalX).
    const precisionRow = workerResolved.find(row => row.treeTag === 'E1001');
    expect(precisionRow).toBeDefined();
    expect(precisionRow, 'E1001 MeasuredDBH/MeasuredHOM in coremeasurements').toMatchObject(INGESTED_ROW_STORED_PRECISION);
    expect(precisionRow!.localX).toBeCloseTo(1.4567, 4);
    expect(precisionRow).toMatchObject({ stemPlotX: 0, rawPlotX: 0, stemPlotY: -0.271, rawPlotY: -0.271 });
    expect(workerResolved.find(row => row.treeTag === 'E1002')).toMatchObject({ stemPlotX: 3.25, rawPlotX: 3.25, stemPlotY: null, rawPlotY: null });
    expect(workerResolved.find(row => row.treeTag === 'E1003')).toMatchObject({ stemPlotX: null, rawPlotX: null, stemPlotY: 267.5, rawPlotY: 267.5 });

    // --- Parse rejects: the SAME resolution mechanism rejected the SAME row. ---
    expect(syncRun.invalidRows).toHaveLength(REJECT_ROW_COUNT);
    expect(syncRun.invalidRows[0].tag).toBe('E1006');

    const workerRejects = await fetchRejectRows(censusB);
    const syncRejects = await fetchRejectRows(censusA);
    console.log(`[compare] sync rejects:\n${JSON.stringify(syncRejects, null, 2)}`);
    console.log(`[compare] worker rejects:\n${JSON.stringify(workerRejects, null, 2)}`);

    // Worker rejects persist with full Raw* content.
    expect(workerRejects).toHaveLength(REJECT_ROW_COUNT);
    expect(workerRejects[0]).toMatchObject({
      rawTreeTag: 'E1006',
      rawSpCode: 'ACERRU',
      rawQuadrat: null,
      rawPlotX: null,
      rawPlotY: 0,
      ...REJECT_ROW_STORED_PRECISION,
      rawCodes: 'A',
      measurementDate: MEASUREMENT_DATE,
      sourceRowIndexMagnitude: 1
    });

    // Both pipelines persist the same rejects with the same Raw* content.
    expect(syncRejects).toEqual(workerRejects);
  }, 240000);

  it('trims the spaces around tag, stem tag, species code and quadrat through both pipelines', async () => {
    await runSyncPipeline(PADDED_IDENTIFIERS_FIXTURE, PADDED_IDENTIFIERS_SYNC_SESSION_ID);
    await runWorkerPipeline(PADDED_IDENTIFIERS_FIXTURE);

    for (const [pipeline, censusID] of [
      ['sync', censusA],
      ['worker', censusB]
    ] as const) {
      const resolved = await fetchResolvedRows(censusID);
      console.log(`[${pipeline}] resolved=${JSON.stringify(resolved)}`);
      expect(
        resolved.map(row => [row.treeTag, row.stemTag, row.speciesCode, row.quadratName]),
        pipeline
      ).toEqual([['W1001', '1', 'ACERRU', 'Q01']]);
    }
  }, 240000);

  it('records rejected rows without the date, number or tag that failed, and ingests the rest, through both pipelines', async () => {
    const syncRun = await runSyncPipeline(REJECTED_VALUES_FIXTURE, REJECTED_VALUES_SYNC_SESSION_ID);
    await runWorkerPipeline(REJECTED_VALUES_FIXTURE);

    const tooLongTreeTagReason = `TreeTag exceeds maximum length of 20 characters: "${TOO_LONG_TREE_TAG}"`;
    expect(syncRun.invalidRows.map(row => [row.tag, row.failureReason])).toEqual([
      ['V1002', `Unparseable date value: ${EXCEL_SERIAL_DATE}`],
      ['V1004', `Non-numeric value for dbh: ${HEXADECIMAL_DBH}`],
      [TOO_LONG_TREE_TAG, tooLongTreeTagReason]
    ]);

    for (const [pipeline, censusID] of [
      ['sync', censusA],
      ['worker', censusB]
    ] as const) {
      const resolved = await fetchResolvedRows(censusID);
      const rejects = await fetchRejectRows(censusID);
      console.log(`[${pipeline}] resolved=${JSON.stringify(resolved.map(row => [row.treeTag, row.stemTag]))} rejects=${JSON.stringify(rejects)}`);
      expect(
        resolved.map(row => [row.treeTag, row.stemTag]),
        `${pipeline}: the good rows are ingested, the longest tag and stem tag the columns hold whole`
      ).toEqual([
        [LONGEST_STORABLE_TREE_TAG, LONGEST_STORABLE_STEM_TAG],
        ['V1001', '1'],
        ['V1003', '1']
      ]);

      const rejectBySpeciesCode = (spCode: string) => rejects.find(row => row.rawSpCode === spCode);
      expect(rejects, `${pipeline}: exactly the three bad rows are rejected`).toHaveLength(3);
      expect(rejectBySpeciesCode('QUERCO'), `${pipeline}: the Excel serial date row`).toMatchObject({ rawTreeTag: 'V1002', measurementDate: null, dbh: 20.5 });
      expect(rejectBySpeciesCode('FAGUGR'), `${pipeline}: the hexadecimal dbh row`).toMatchObject({
        rawTreeTag: 'V1004',
        measurementDate: MEASUREMENT_DATE,
        dbh: null
      });
      const tooLongTagRow = rejectBySpeciesCode('BETUAL');
      expect(tooLongTagRow?.rawTreeTag, `${pipeline}: RawTreeTag of the 25-character tag, never cut to 20`).toBeNull();
      expect(tooLongTagRow?.description, `${pipeline}: the reason keeps the full tag`).toBe(tooLongTreeTagReason);
    }

    const withoutRowIndex = ({ sourceRowIndexMagnitude, ...stored }: RejectRowSnapshot) => stored;
    expect((await fetchRejectRows(censusA)).map(withoutRowIndex), 'sync and worker store the same rejected rows').toEqual(
      (await fetchRejectRows(censusB)).map(withoutRowIndex)
    );
  }, 240000);
});
