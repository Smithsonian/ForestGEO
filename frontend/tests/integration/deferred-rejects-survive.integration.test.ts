/**
 * Rows the server rejects before staging survive the upload that rejected them when the wizard hands them
 * back only after every file of the upload has been ingested (#610, "defer" design).
 *
 * Drives the REAL route handlers against local MySQL through the real ConnectionManager, in the order the
 * fixed wizard calls them:
 *
 *   POST /api/sqlpacketload                          every chunk of every file: stages valid rows, returns the rejected ones
 *   GET  /api/setupbulkprocedure/<file>/<batch>      every file: ingestBatch (recovery, same-file and cross-file cleanup, procedure)
 *   POST /api/batchedupload/<schema>/<plot>/<census> one request per chunk that had rejected rows, as the wizard sends them
 *   GET  /api/setupbulkcollapser/<census>            the collapser
 *   GET  /api/verifysession                          the server's count for each file's batch
 *
 * The test's own code chooses that order. It therefore proves that nothing on the server deletes a rejected row
 * recorded after ingestion; it does NOT prove the wizard uses the order. The component test
 * components/uploadsystem/segments/uploadfiresql.test.tsx pins that.
 *
 * Replaced: the signed-in user, the cookie reader, and the cookie-based plot/census lookup (it returns the
 * test's plot and census, so /api/batchedupload takes the same branch it takes for the wizard). Upload-session
 * ownership, the census replacement, staging, both cleanups, the recovery and the stored procedures run for real.
 *
 * Run in isolation:
 *   npx vitest run --config vitest.integration.config.mts tests/integration/deferred-rejects-survive.integration.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import ConnectionManager from '@/lib/db/connectionmanager';
import {
  cleanupTestMeasurements,
  setupTestDatabase,
  teardownTestDatabase,
  DEFAULT_TEST_CONFIG,
  type TestData,
  type TestDatabaseConfig
} from '../setup/local-db-setup';
import { startFreshUploadSession } from '../setup/upload-session-fixtures';
import { abandonActiveSession, cleanupOrphanedData, ensureUploadSessionsTable, getSession, UploadSessionState } from '@/config/uploadsessiontracker';
import { evaluateUploadReconciliation } from '@/lib/ingestion/reconciliation';
import { generateShortBatchID } from '@/config/utils';
import { UploadMode } from '@/config/uploadmodes';
import { FormType, SourceFormat, type FileRow } from '@/config/macros/formdetails';
import { HTTPResponses } from '@/config/macros';
import { CensusReplacementBudgetSpentError, replaceCensusForCleanReupload } from '@/lib/uploads/stage-measurements';
import { deriveArcgisCommitBatchID, SUB_BATCH_SEPARATOR } from '@/lib/uploads/batch-family';
import { toFailedMeasurementRequestRows } from '@/components/uploadsystemhelpers/failedmeasurementrequestrows';

const TEST_USER_EMAIL = 'deferred-rejects-tester@forestgeo.test';
const requestScope = vi.hoisted(() => ({ schema: '', plotID: 0, censusID: 0 }));

vi.mock('@/auth', () => ({ auth: async () => ({ user: { email: TEST_USER_EMAIL, name: 'Deferred Rejects Tester', userStatus: 'global', sites: [] } }) }));
vi.mock('@/app/actions/cookiemanager', () => ({ getCookie: async () => undefined }));
vi.mock('@/lib/contextvalidation', () => ({
  validateContextualValues: async () => ({
    success: true,
    values: { schema: requestScope.schema, plotID: requestScope.plotID, censusID: requestScope.censusID }
  })
}));

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'];
const ORIGIN = 'http://localhost';
const UPLOAD_SESSION_HEADER = 'x-upload-session-id';
const UPLOADING_USER = 'Deferred Rejects Tester';
const MEASUREMENT_DATE = '2024-03-15';
const CSV_HEADERS = ['tag', 'stemtag', 'spcode', 'quadrat', 'lx', 'ly', 'dbh', 'hom', 'date', 'codes', 'comments'];
const CSV_DELIMITER = ',';
const SETUP_TIMEOUT_MS = 120000;

const CHANGELOG_INSERT = 'INSERT';
const CHANGELOG_DELETE = 'DELETE';
const METRIC_STATUS_COMPLETED = 'completed';
const NO_DATA_FOUND_MESSAGE = 'No data found';
const EXISTING_CENSUS_KEPT_MESSAGE = 'existing census data was kept';
const FIRST_SUB_BATCH_SUFFIX = `${SUB_BATCH_SEPARATOR}001`;
const CENSUS_REPLACEMENT_SUMMARY_TABLE = 'census_replacement';

const BLANK_COORDINATE_CODES = 'MISSING_FIELD_LOCALX,MISSING_FIELD_LOCALY';
const BLANK_COORDINATE_REASON = 'Missing required fields: lx, ly';
const NEGATIVE_DBH_VALUE = '-5';
const NEGATIVE_DBH_CODES = 'NEGATIVE_DBH';
const NEGATIVE_DBH_REASON = `Decimal value for dbh is out of range: ${NEGATIVE_DBH_VALUE}`;
const NON_NUMERIC_DBH_VALUE = 'abc';
const NON_NUMERIC_DBH_CODES = 'NON_NUMERIC_DBH';
const NON_NUMERIC_DBH_REASON = `Non-numeric value for dbh: ${NON_NUMERIC_DBH_VALUE}`;

type RawRow = Record<string, string>;

function rawRow(tag: string, overrides: Partial<RawRow> = {}): RawRow {
  return {
    tag,
    stemtag: '1',
    spcode: 'ACERRU',
    quadrat: 'Q01',
    lx: '2.5',
    ly: '3.5',
    dbh: '12.5',
    hom: '1.3',
    date: MEASUREMENT_DATE,
    codes: '',
    comments: '',
    ...overrides
  };
}

const rejectedForBlankCoordinates = (tag: string) => rawRow(tag, { lx: '', ly: '' });
const rejectedForNegativeDbh = (tag: string) => rawRow(tag, { dbh: NEGATIVE_DBH_VALUE });
const rejectedForNonNumericDbh = (tag: string) => rawRow(tag, { dbh: NON_NUMERIC_DBH_VALUE });

interface FileSpec {
  fileName: string;
  chunks: RawRow[][];
}

interface UploadedFile {
  fileName: string;
  batchID: string;
  sourceRows: number;
  /** Rows the route reported inserting into staging, summed over the file's chunks. */
  stagedRows: number;
  /** One entry per chunk that had rejected rows: what the wizard holds until ingestion has finished. */
  heldRejectedRowChunks: FileRow[][];
  ingestMessage: string;
  /** What /api/batchedupload echoed back in total: the wizard's persistedRejectedRowCounts entry. */
  echoedRejectedRows: number;
}

interface CensusRow {
  tag: string;
  state: 'resolved' | 'failed';
  file: string | null;
  batch: string | null;
  sourceRowIndex: number | null;
  errorCodes: string | null;
  reason: string | null;
}

describe('rows rejected before staging survive when they are recorded after every file is ingested (#610)', () => {
  let connection: Connection;
  let config: TestDatabaseConfig;
  let testData: TestData;
  let schema: string;
  let plotID: number;
  let censusID: number;
  let sessionCounter = 0;

  const connectionManager = ConnectionManager.getInstance();

  beforeAll(async () => {
    const host = process.env.AZURE_SQL_SERVER;
    if (!host || !LOCAL_HOSTS.includes(host)) {
      throw new Error(`REFUSING TO RUN: ConnectionManager host is '${host}', not local.`);
    }
    const setup = await setupTestDatabase(DEFAULT_TEST_CONFIG);
    connection = setup.connection;
    config = setup.config;
    testData = setup.testData;
    schema = config.database;
    plotID = testData.plots[0].plotID;
    censusID = testData.census[0].censusID;
    Object.assign(requestScope, { schema, plotID, censusID });
    await ensureUploadSessionsTable(schema);
    console.log(`[setup] schema=${schema} plotID=${plotID} censusID=${censusID}`);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await connectionManager.closeConnection();
    await teardownTestDatabase(connection, config);
  });

  beforeEach(async () => {
    await cleanupTestMeasurements(connection, testData, { additionalTables: ['unifiedchangelog'] });
  });

  async function startUploadSession(): Promise<string> {
    sessionCounter += 1;
    const sessionID = `deferred-rejects-upload-${sessionCounter}`;
    await startFreshUploadSession(connection, { schema, sessionID, plotID, censusID, userID: TEST_USER_EMAIL });
    return sessionID;
  }

  async function setSessionState(sessionID: string, state: UploadSessionState): Promise<void> {
    await connection.query('UPDATE upload_sessions SET state = ?, last_heartbeat = NOW() WHERE session_id = ?', [state, sessionID]);
  }

  /** POST /api/sqlpacketload with the body the wizard sends for one raw-rows chunk. */
  async function stageChunk(
    sessionID: string,
    file: UploadedFile,
    rawRows: RawRow[],
    chunkSequence: number
  ): Promise<{ rejectedRows: FileRow[]; insertedCount: number }> {
    const { POST } = await import('@/app/api/sqlpacketload/route');
    const response = await POST(
      new NextRequest(`${ORIGIN}/api/sqlpacketload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [UPLOAD_SESSION_HEADER]: sessionID },
        body: JSON.stringify({
          schema,
          formType: FormType.measurements,
          sourceFormat: SourceFormat.csv,
          uploadMode: UploadMode.CLEAN_REUPLOAD,
          fileName: file.fileName,
          plot: { plotID },
          census: { dateRanges: [{ censusID }] },
          user: UPLOADING_USER,
          rawRows,
          csvHeaders: CSV_HEADERS,
          mapping: null,
          delimiter: CSV_DELIMITER,
          batchID: file.batchID,
          firstRowOrdinal: file.sourceRows,
          chunkSequence
        })
      })
    );
    const payload = await response.json();
    console.log(
      `[sqlpacketload] ${file.fileName}-${file.batchID} chunk ${chunkSequence}: HTTP ${response.status} inserted=${payload.insertedCount} ` +
        `failingRows=${JSON.stringify((payload.failingRows ?? []).map((row: FileRow) => ({ tag: row.tag, reason: row.failureReason })))}`
    );
    expect(response.status, JSON.stringify(payload)).toBe(HTTPResponses.OK);
    return { rejectedRows: payload.failingRows as FileRow[], insertedCount: Number(payload.insertedCount) };
  }

  /**
   * POST /api/batchedupload with the URL and body uploadfiresql.tsx's pushErrorRowsToFailedMeasurements builds,
   * including the schema, plot and census the fixed wizard names in the query string. The cookie-based lookup is
   * replaced in this file, so those three are not what selects the scope here; that the route prefers them to
   * cookies is pinned by app/api/batchedupload/[schema]/[[...slugs]]/route.scope-source.test.ts.
   */
  async function postRejectedRowChunk(fileName: string, rejectedRows: FileRow[]): Promise<number> {
    const { POST } = await import('@/app/api/batchedupload/[schema]/[[...slugs]]/route');
    const body = toFailedMeasurementRequestRows(rejectedRows, plotID, censusID);
    const response = await POST(
      new NextRequest(
        `${ORIGIN}/api/batchedupload/${schema}/${plotID}/${censusID}?fileID=${encodeURIComponent(fileName)}&schema=${schema}&plotID=${plotID}&censusID=${censusID}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }
      ),
      { params: Promise.resolve({ schema, slugs: [String(plotID), String(censusID)] }) }
    );
    const payload = await response.json();
    console.log(`[batchedupload] ${fileName}: HTTP ${response.status} ${JSON.stringify(payload)} for tags ${JSON.stringify(rejectedRows.map(row => row.tag))}`);
    expect(response.status, JSON.stringify(payload)).toBe(HTTPResponses.OK);
    return Number(payload.rowCount);
  }

  /** GET /api/setupbulkprocedure/<file>/<batch>: the wizard's processing request for one file. */
  async function ingestFile(sessionID: string, file: UploadedFile): Promise<string> {
    const { GET } = await import('@/app/api/setupbulkprocedure/[fileID]/[batchID]/route');
    const response = await GET(
      new NextRequest(`${ORIGIN}/api/setupbulkprocedure/${encodeURIComponent(file.fileName)}/${file.batchID}?schema=${schema}`, {
        headers: { [UPLOAD_SESSION_HEADER]: sessionID }
      }),
      { params: Promise.resolve({ fileID: file.fileName, batchID: file.batchID }) }
    );
    const payload = await response.json();
    console.log(`[setupbulkprocedure] ${file.fileName}-${file.batchID}: HTTP ${response.status} ${JSON.stringify(payload)}`);
    expect(response.status, JSON.stringify(payload)).toBe(HTTPResponses.OK);
    return String(payload.message);
  }

  /** GET /api/setupbulkcollapser/<census>, with the session in the state the wizard puts it in first. */
  async function collapse(sessionID: string): Promise<void> {
    await setSessionState(sessionID, UploadSessionState.COLLAPSING);
    const { GET } = await import('@/app/api/setupbulkcollapser/[censusID]/route');
    const response = await GET(
      new NextRequest(`${ORIGIN}/api/setupbulkcollapser/${censusID}?schema=${schema}`, { headers: { [UPLOAD_SESSION_HEADER]: sessionID } }),
      {
        params: Promise.resolve({ censusID: String(censusID) })
      }
    );
    const payload = await response.json();
    console.log(`[setupbulkcollapser] census ${censusID}: HTTP ${response.status} ${JSON.stringify(payload)}`);
    expect(response.status, JSON.stringify(payload)).toBe(HTTPResponses.OK);
  }

  /** Upload phase: every chunk of every file is staged; rejected rows are held, not recorded. */
  async function stageFiles(sessionID: string, specs: FileSpec[]): Promise<UploadedFile[]> {
    await connection.query('UPDATE upload_sessions SET total_chunks = ? WHERE session_id = ?', [specs.length, sessionID]);
    const files: UploadedFile[] = [];
    for (const spec of specs) {
      const file: UploadedFile = {
        fileName: spec.fileName,
        batchID: generateShortBatchID(),
        sourceRows: 0,
        stagedRows: 0,
        heldRejectedRowChunks: [],
        ingestMessage: '',
        echoedRejectedRows: 0
      };
      for (const [chunkIndex, chunk] of spec.chunks.entries()) {
        const { rejectedRows, insertedCount } = await stageChunk(sessionID, file, chunk, chunkIndex + 1);
        file.sourceRows += chunk.length;
        file.stagedRows += insertedCount;
        if (rejectedRows.length > 0) file.heldRejectedRowChunks.push(rejectedRows);
      }
      files.push(file);
    }
    return files;
  }

  /** POST /api/uploadsession/censusreplacement with the declaration the wizard sends: every file, its batch and its staged row count. */
  async function requestCensusReplacement(sessionID: string, declaredFiles: Record<string, unknown>[]): Promise<{ status: number; payload: any }> {
    const { POST } = await import('@/app/api/uploadsession/censusreplacement/route');
    const response = await POST(
      new NextRequest(`${ORIGIN}/api/uploadsession/censusreplacement`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', [UPLOAD_SESSION_HEADER]: sessionID },
        body: JSON.stringify({ schema, files: declaredFiles })
      }),
      { params: Promise.resolve({}) }
    );
    const payload = await response.json();
    console.log(`[censusreplacement] HTTP ${response.status} ${JSON.stringify(payload)} for ${JSON.stringify(declaredFiles)}`);
    return { status: response.status, payload };
  }

  const declarationOf = (files: UploadedFile[]) => files.map(file => ({ fileName: file.fileName, batchID: file.batchID, expectedRows: file.stagedRows }));

  /** The census replacement that follows the last stored file, as the wizard requests it. */
  async function replaceCensus(sessionID: string, files: UploadedFile[]): Promise<void> {
    const { status, payload } = await requestCensusReplacement(sessionID, declarationOf(files));
    expect(status, JSON.stringify(payload)).toBe(HTTPResponses.OK);
    expect(payload.completed).toBe(true);
  }

  /** Processing phase in the fixed wizard's order: ingest every file, then record the held rows, then collapse. */
  async function processFiles(sessionID: string, files: UploadedFile[]): Promise<void> {
    await setSessionState(sessionID, UploadSessionState.UPLOADED);
    await replaceCensus(sessionID, files);
    await setSessionState(sessionID, UploadSessionState.PROCESSING);
    for (const file of files) file.ingestMessage = await ingestFile(sessionID, file);
    const failedRowsBeforeTheyAreRecorded = (await censusRows()).filter(row => row.state === 'failed').map(row => row.tag);
    console.log(
      `[deferred post] failed rows in the census after ingestion, before the held rows are recorded: ${JSON.stringify(failedRowsBeforeTheyAreRecorded)}`
    );
    for (const file of files) {
      for (const rejectedRowChunk of file.heldRejectedRowChunks) {
        file.echoedRejectedRows += await postRejectedRowChunk(file.fileName, rejectedRowChunk);
      }
    }
    await collapse(sessionID);
  }

  async function runWizardUpload(specs: FileSpec[]): Promise<UploadedFile[]> {
    const sessionID = await startUploadSession();
    const files = await stageFiles(sessionID, specs);
    await processFiles(sessionID, files);
    await setSessionState(sessionID, UploadSessionState.COMPLETED);
    return files;
  }

  async function censusRows(): Promise<CensusRow[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT cm.RawTreeTag AS rawTag, t.TreeTag AS treeTag, cm.StemGUID, cm.UploadFileID, cm.UploadBatchID, cm.SourceRowIndex, cm.Description,
              (SELECT GROUP_CONCAT(me.ErrorCode ORDER BY me.ErrorCode)
                 FROM measurement_error_log mel JOIN measurement_errors me ON me.ErrorID = mel.ErrorID
                WHERE mel.MeasurementID = cm.CoreMeasurementID AND mel.IsResolved = FALSE) AS errorCodes
       FROM coremeasurements cm
       LEFT JOIN stems s ON s.StemGUID = cm.StemGUID
       LEFT JOIN trees t ON t.TreeID = s.TreeID
       WHERE cm.CensusID = ?
       ORDER BY COALESCE(t.TreeTag, cm.RawTreeTag), cm.CoreMeasurementID`,
      [censusID]
    );
    return rows.map(row => ({
      tag: String(row.treeTag ?? row.rawTag),
      state: row.StemGUID === null ? 'failed' : 'resolved',
      file: row.UploadFileID,
      batch: row.UploadBatchID,
      sourceRowIndex: row.SourceRowIndex,
      errorCodes: row.errorCodes,
      reason: row.Description
    }));
  }

  /** Audit rows for FAILED measurement rows only, as "<operation> <tag>". */
  async function failedRowAudit(): Promise<string[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT Operation,
              JSON_UNQUOTE(JSON_EXTRACT(COALESCE(NewRowState, OldRowState), '$.RawTreeTag')) AS tag
       FROM unifiedchangelog
       WHERE TableName = 'coremeasurements'
         AND JSON_TYPE(JSON_EXTRACT(COALESCE(NewRowState, OldRowState), '$.StemGUID')) = 'NULL'
         AND Operation IN (?, ?)
       ORDER BY ChangeID`,
      [CHANGELOG_INSERT, CHANGELOG_DELETE]
    );
    return rows.map(row => `${row.Operation} ${row.tag}`);
  }

  /** A census replacement logs ONE summary row with the number of measurement rows it removed, not a row per delete. */
  async function measurementsRemovedByCensusReplacement(): Promise<number[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT JSON_EXTRACT(OldRowState, '$.deletedRowCounts.coremeasurements') AS deletedMeasurements
       FROM unifiedchangelog WHERE TableName = ? AND Operation = ? AND CensusID = ? ORDER BY ChangeID`,
      [CENSUS_REPLACEMENT_SUMMARY_TABLE, CHANGELOG_DELETE, censusID]
    );
    return rows.map(row => Number(row.deletedMeasurements));
  }

  async function uploadMetrics(): Promise<string[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      'SELECT fileID, batchID, sourceRecords, processedRecords, failedRecords, missingRecords, status FROM uploadmetrics WHERE censusID = ? ORDER BY id',
      [censusID]
    );
    return rows.map(
      row =>
        `${row.fileID}|${row.batchID}|source=${row.sourceRecords} processed=${row.processedRecords} failed=${row.failedRecords} missing=${row.missingRecords}|${row.status}`
    );
  }

  async function integrityAlerts(): Promise<string[]> {
    const [rows] = await connection.query<RowDataPacket[]>('SELECT type, batchID FROM uploadintegrityalerts WHERE censusID = ? ORDER BY id', [censusID]);
    return rows.map(row => `${row.type}@${row.batchID}`);
  }

  /** The census and its failed-row audit after an upload, logged under the scenario's label with the metrics and alerts. */
  async function readCensusAfterUpload(label: string): Promise<{ rows: CensusRow[]; audit: string[] }> {
    const rows = await censusRows();
    const audit = await failedRowAudit();
    console.log(`[${label}] census rows: ${JSON.stringify(rows, null, 2)}`);
    console.log(
      `[${label}] failed-row audit: ${JSON.stringify(audit)} metrics: ${JSON.stringify(await uploadMetrics())} alerts: ${JSON.stringify(await integrityAlerts())}`
    );
    return { rows, audit };
  }

  /** GET /api/verifysession for one file's batch: what the wizard's final check reads. */
  async function serverAccounting(file: UploadedFile): Promise<{ processedCount: number; failedCount: number; remainingCount: number }> {
    const { GET } = await import('@/app/api/verifysession/route');
    const response = await GET(
      new NextRequest(
        `${ORIGIN}/api/verifysession?schema=${schema}&plotID=${plotID}&censusID=${censusID}&fileID=${encodeURIComponent(file.fileName)}&batchID=${encodeURIComponent(file.batchID)}`
      ),
      { params: Promise.resolve({}) }
    );
    expect(response.status).toBe(HTTPResponses.OK);
    const payload = await response.json();
    return { processedCount: Number(payload.processedCount), failedCount: Number(payload.failedCount), remainingCount: Number(payload.remainingCount) };
  }

  /**
   * The wizard's final check, unchanged by the fix (uploadfiresql.tsx): source rows must equal
   * verifysession.processedCount + verifysession.failedCount + the rejected rows /api/batchedupload confirmed.
   */
  async function expectWizardReconciliationToPass(
    file: UploadedFile,
    expected: { processed: number; stagedFailures: number; rejected: number }
  ): Promise<void> {
    const accounting = await serverAccounting(file);
    const verdict = evaluateUploadReconciliation({
      sourceRecords: file.sourceRows,
      successfulRecords: accounting.processedCount,
      failedRecords: accounting.failedCount + file.echoedRejectedRows
    });
    console.log(
      `[verifysession] ${file.fileName}-${file.batchID}: ${JSON.stringify(accounting)} + ${file.echoedRejectedRows} confirmed by batchedupload → ${verdict.detail}`
    );
    expect(accounting, `${file.fileName}: server counts for the upload's own batch`).toEqual({
      processedCount: expected.processed,
      failedCount: expected.stagedFailures,
      remainingCount: 0
    });
    expect(file.echoedRejectedRows, `${file.fileName}: rejected rows confirmed by /api/batchedupload`).toBe(expected.rejected);
    expect(verdict.reconciled, `${file.fileName}: ${verdict.detail}`).toBe(true);
  }

  function tagsIn(rows: CensusRow[], state: CensusRow['state']): string[] {
    return rows.filter(row => row.state === state).map(row => row.tag);
  }

  function failedRow(rows: CensusRow[], tag: string): CensusRow {
    const matches = rows.filter(row => row.state === 'failed' && row.tag === tag);
    expect(matches, `exactly one failed row for ${tag}`).toHaveLength(1);
    return matches[0];
  }

  function expectRejectedRow(rows: CensusRow[], tag: string, file: UploadedFile, expected: { codes: string; reason: string }): void {
    const row = failedRow(rows, tag);
    expect(row.errorCodes, `${tag}: unresolved error codes`).toBe(expected.codes);
    expect(row.reason, `${tag}: recorded reason`).toContain(expected.reason);
    expect(row.file, `${tag}: file name`).toBe(file.fileName);
    expect(row.batch, `${tag}: recorded under the route's own batch, outside the upload's batch family`).not.toBe(file.batchID);
    expect(String(row.batch).startsWith(`${file.batchID}${SUB_BATCH_SEPARATOR}`), `${tag}: not a sub-batch of the upload`).toBe(false);
    expect(row.sourceRowIndex, `${tag}: the route numbers rows from 1 within one request`).toBeGreaterThan(0);
  }

  function completedMetric(file: UploadedFile, stagedRows: number): string {
    return `${file.fileName}|${file.batchID}${FIRST_SUB_BATCH_SUFFIX}|source=${stagedRows} processed=${stagedRows} failed=0 missing=0|${METRIC_STATUS_COMPLETED}`;
  }

  it('S1: keeps the rejected row of the first upload into an empty census, with its reason', async () => {
    const [file] = await runWizardUpload([
      { fileName: 'first-upload.csv', chunks: [[rawRow('FU0001'), rejectedForBlankCoordinates('FU0002'), rawRow('FU0003'), rawRow('FU0004')]] }
    ]);

    const { rows, audit } = await readCensusAfterUpload('S1');

    expect(tagsIn(rows, 'resolved')).toEqual(['FU0001', 'FU0003', 'FU0004']);
    expect(tagsIn(rows, 'failed')).toEqual(['FU0002']);
    expectRejectedRow(rows, 'FU0002', file, { codes: BLANK_COORDINATE_CODES, reason: BLANK_COORDINATE_REASON });
    expect(audit, 'the rejected row is inserted once and never deleted').toEqual([`${CHANGELOG_INSERT} FU0002`]);
    expect(await uploadMetrics()).toEqual([completedMetric(file, 3)]);
    expect(await integrityAlerts()).toEqual([]);
    expect(await measurementsRemovedByCensusReplacement(), 'nothing to replace in an empty census').toEqual([]);
    await expectWizardReconciliationToPass(file, { processed: 3, stagedFailures: 0, rejected: 1 });
  });

  it("S2: a Clean Re-Upload of the same file name keeps its own rejected row and removes the earlier upload's", async () => {
    const sameFileName = 'census-load.csv';
    await runWizardUpload([{ fileName: sameFileName, chunks: [[rawRow('OLD001'), rejectedForBlankCoordinates('OLDREJ'), rawRow('OLD002')]] }]);
    const afterFirstUpload = await censusRows();
    console.log(`[S2] after the first upload: ${JSON.stringify(afterFirstUpload.map(row => `${row.tag}:${row.state}@${row.batch}`))}`);
    expect(tagsIn(afterFirstUpload, 'failed')).toEqual(['OLDREJ']);

    const [file] = await runWizardUpload([{ fileName: sameFileName, chunks: [[rawRow('RP0001'), rejectedForNegativeDbh('RP0002'), rawRow('RP0003')]] }]);

    const { rows, audit } = await readCensusAfterUpload('S2');

    expect(tagsIn(rows, 'resolved')).toEqual(['RP0001', 'RP0003']);
    expect(tagsIn(rows, 'failed')).toEqual(['RP0002']);
    expectRejectedRow(rows, 'RP0002', file, { codes: NEGATIVE_DBH_CODES, reason: NEGATIVE_DBH_REASON });
    expect(audit, 'no per-row delete: the earlier rows go in the census replacement, which logs one summary row').toEqual([
      `${CHANGELOG_INSERT} OLDREJ`,
      `${CHANGELOG_INSERT} RP0002`
    ]);
    const replacedRowCounts = await measurementsRemovedByCensusReplacement();
    console.log(`[S2] measurement rows removed by census replacements: ${JSON.stringify(replacedRowCounts)}`);
    expect(replacedRowCounts, "OLD001, OLD002 and OLDREJ are removed by the second upload's census replacement").toEqual([3]);
    expect(await uploadMetrics()).toEqual([completedMetric(file, 2)]);
    expect(await integrityAlerts(), 'neither upload raises an integrity alert').toEqual([]);
    await expectWizardReconciliationToPass(file, { processed: 2, stagedFailures: 0, rejected: 1 });
  });

  it("S3: keeps every file's rejected rows when one upload carries several files, one of them with no valid row", async () => {
    const [fileA, fileB, fileC] = await runWizardUpload([
      { fileName: 'multi-a.csv', chunks: [[rawRow('MA0001'), rejectedForBlankCoordinates('MA0002')]] },
      { fileName: 'multi-b.csv', chunks: [[rejectedForNegativeDbh('MB0001'), rawRow('MB0002')]] },
      { fileName: 'multi-c-all-rejected.csv', chunks: [[rejectedForBlankCoordinates('MC0001'), rejectedForNegativeDbh('MC0002')]] }
    ]);

    const { rows, audit } = await readCensusAfterUpload('S3');

    expect(fileC.ingestMessage, 'a file with no valid row is never ingested').toBe(NO_DATA_FOUND_MESSAGE);
    expect(tagsIn(rows, 'resolved')).toEqual(['MA0001', 'MB0002']);
    expect(tagsIn(rows, 'failed')).toEqual(['MA0002', 'MB0001', 'MC0001', 'MC0002']);
    expectRejectedRow(rows, 'MA0002', fileA, { codes: BLANK_COORDINATE_CODES, reason: BLANK_COORDINATE_REASON });
    expectRejectedRow(rows, 'MB0001', fileB, { codes: NEGATIVE_DBH_CODES, reason: NEGATIVE_DBH_REASON });
    expectRejectedRow(rows, 'MC0001', fileC, { codes: BLANK_COORDINATE_CODES, reason: BLANK_COORDINATE_REASON });
    expectRejectedRow(rows, 'MC0002', fileC, { codes: NEGATIVE_DBH_CODES, reason: NEGATIVE_DBH_REASON });
    expect(audit).toEqual([`${CHANGELOG_INSERT} MA0002`, `${CHANGELOG_INSERT} MB0001`, `${CHANGELOG_INSERT} MC0001`, `${CHANGELOG_INSERT} MC0002`]);
    expect(await uploadMetrics()).toEqual([completedMetric(fileA, 1), completedMetric(fileB, 1)]);
    expect(await integrityAlerts()).toEqual([]);
    await expectWizardReconciliationToPass(fileA, { processed: 1, stagedFailures: 0, rejected: 1 });
    await expectWizardReconciliationToPass(fileB, { processed: 1, stagedFailures: 0, rejected: 1 });
    await expectWizardReconciliationToPass(fileC, { processed: 0, stagedFailures: 0, rejected: 2 });
  });

  it('S4: keeps the rejected rows of every chunk when a file is sent in more than one request', async () => {
    const [file] = await runWizardUpload([
      {
        fileName: 'two-chunks.csv',
        chunks: [
          [rawRow('TC0001'), rejectedForBlankCoordinates('TC0002')],
          [rejectedForNegativeDbh('TC0003'), rawRow('TC0004')]
        ]
      }
    ]);

    const { rows, audit } = await readCensusAfterUpload('S4');

    expect(file.heldRejectedRowChunks, 'one held entry per chunk that had a rejected row').toHaveLength(2);
    expect(tagsIn(rows, 'resolved')).toEqual(['TC0001', 'TC0004']);
    expect(tagsIn(rows, 'failed')).toEqual(['TC0002', 'TC0003']);
    expectRejectedRow(rows, 'TC0002', file, { codes: BLANK_COORDINATE_CODES, reason: BLANK_COORDINATE_REASON });
    expectRejectedRow(rows, 'TC0003', file, { codes: NEGATIVE_DBH_CODES, reason: NEGATIVE_DBH_REASON });
    expect(failedRow(rows, 'TC0002').batch, 'each request gets its own batch, so the two chunks cannot share a row key').not.toBe(
      failedRow(rows, 'TC0003').batch
    );
    expect(audit).toEqual([`${CHANGELOG_INSERT} TC0002`, `${CHANGELOG_INSERT} TC0003`]);
    expect(await uploadMetrics()).toEqual([completedMetric(file, 2)]);
    expect(await integrityAlerts()).toEqual([]);
    await expectWizardReconciliationToPass(file, { processed: 2, stagedFailures: 0, rejected: 2 });
  });

  it('S5: keeps a rejected non-numeric DBH row when another file of the upload stages the same row with a blank DBH', async () => {
    const [fileA, fileB] = await runWizardUpload([
      { fileName: 'file-a.csv', chunks: [[rejectedForNonNumericDbh('X1')]] },
      { fileName: 'file-b.csv', chunks: [[rawRow('X1', { dbh: '' }), rawRow('X2')]] }
    ]);

    const { rows, audit } = await readCensusAfterUpload('S5');

    expect(tagsIn(rows, 'resolved')).toEqual(['X1', 'X2']);
    expect(tagsIn(rows, 'failed')).toEqual(['X1']);
    expectRejectedRow(rows, 'X1', fileA, { codes: NON_NUMERIC_DBH_CODES, reason: NON_NUMERIC_DBH_REASON });
    expect(audit).toEqual([`${CHANGELOG_INSERT} X1`]);
    expect(fileA.ingestMessage, 'file A stages nothing, so it is never ingested and gets no metric row').toBe(NO_DATA_FOUND_MESSAGE);
    expect(await uploadMetrics()).toEqual([completedMetric(fileB, 2)]);
    expect(await integrityAlerts()).toEqual([]);
    await expectWizardReconciliationToPass(fileA, { processed: 0, stagedFailures: 0, rejected: 1 });
    await expectWizardReconciliationToPass(fileB, { processed: 2, stagedFailures: 0, rejected: 0 });
  });

  it('a Clean Re-Upload whose second chunk never arrives, then is cancelled, keeps the old census and leaves nothing staged', async () => {
    await runWizardUpload([{ fileName: 'old-census.csv', chunks: [[rawRow('OLD1'), rawRow('OLD2'), rawRow('OLD3')]] }]);
    const readMeasurements = async () =>
      (await connection.query<RowDataPacket[]>('SELECT * FROM coremeasurements WHERE CensusID = ? ORDER BY CoreMeasurementID', [censusID]))[0];
    const before = await readMeasurements();
    expect(tagsIn(await censusRows(), 'resolved')).toEqual(['OLD1', 'OLD2', 'OLD3']);

    const uploadSessionRoute = await import('@/app/api/uploadsession/route');
    const createdResponse = await uploadSessionRoute.POST(
      new NextRequest(`${ORIGIN}/api/uploadsession`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ schema, plotId: plotID, censusId: censusID, fileId: 'new-census.csv', totalChunks: 2, mode: UploadMode.CLEAN_REUPLOAD })
      })
    );
    const created = await createdResponse.json();
    expect(createdResponse.status, JSON.stringify(created)).toBe(HTTPResponses.CREATED);
    const sessionID: string = created.session.sessionId;
    await setSessionState(sessionID, UploadSessionState.UPLOADING);
    await stageFiles(sessionID, [{ fileName: 'new-census.csv', chunks: [[rawRow('NEW1'), rawRow('NEW2')]] }]);

    const cancelled = await uploadSessionRoute.DELETE(
      new NextRequest(`${ORIGIN}/api/uploadsession?schema=${schema}&sessionId=${sessionID}&cleanup=true`, { method: 'DELETE' })
    );
    expect(cancelled.status).toBe(HTTPResponses.OK);

    const after = await readMeasurements();
    const [staged] = await connection.query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM temporarymeasurements');
    console.log(`[cancelled clean re-upload] rows before=${before.length} after=${JSON.stringify(await censusRows())} staged=${staged[0].total}`);
    expect(Number(staged[0].total)).toBe(0);
    expect(after, 'every prior coremeasurements row must be unchanged and no row added').toEqual(before);
  });

  it('a Clean Re-Upload abandoned after its replacement began deleting keeps the staged rows as failed rows, because the old census is already gone', async () => {
    await runWizardUpload([{ fileName: 'old-census.csv', chunks: [[rawRow('OLD1'), rawRow('OLD2')]] }]);
    const sessionID = await startUploadSession();
    const files = await stageFiles(sessionID, [{ fileName: 'new-census.csv', chunks: [[rawRow('NEW1'), rawRow('NEW2')]] }]);
    await setSessionState(sessionID, UploadSessionState.UPLOADED);
    await replaceCensus(sessionID, files);
    await connection.query('UPDATE upload_sessions SET census_replacement_completed_at = NULL, file_id = ? WHERE session_id = ?', [
      files[0].fileName,
      sessionID
    ]);
    console.log(`[abandoned after deleting began] census after the replacement, marker cleared: ${JSON.stringify(await censusRows())}`);

    await abandonActiveSession(schema, sessionID, 'tab closed while replacing');
    const abandoned = await getSession(schema, sessionID);
    await cleanupOrphanedData(schema, abandoned!);

    const rows = await censusRows();
    const [staged] = await connection.query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM temporarymeasurements');
    console.log(`[abandoned after deleting began] census=${JSON.stringify(rows)} staged=${staged[0].total}`);
    expect(Number(staged[0].total)).toBe(0);
    expect(tagsIn(rows, 'resolved')).toEqual([]);
    expect(tagsIn(rows, 'failed')).toEqual(['NEW1', 'NEW2']);
    expect(rows.map(row => row.errorCodes)).toEqual(['INTERRUPTED_UPLOAD', 'INTERRUPTED_UPLOAD']);
  });

  describe('the census replacement request and the ingest refusal (Clean Re-Upload stores first, replaces second)', () => {
    const OLD_TAGS = ['OLD1', 'OLD2', 'OLD3'];
    const STALE_SESSION_REASON = 'stale_session';
    const ARCGIS_SHAPED_BATCH_ID = deriveArcgisCommitBatchID('6f1c2d3e-4a5b-4c6d-8e7f-901234567890');

    /** A healthy old census and a new upload session of the signed-in user that has stored `specs` and finished storing. */
    async function storeNewUploadOverOldCensus(specs: FileSpec[]): Promise<{ sessionID: string; files: UploadedFile[]; oldCensus: CensusRow[] }> {
      await runWizardUpload([{ fileName: 'old-census.csv', chunks: [OLD_TAGS.map(tag => rawRow(tag))] }]);
      const oldCensus = await censusRows();
      expect(tagsIn(oldCensus, 'resolved'), 'setup: the old census is in place').toEqual(OLD_TAGS);
      const sessionID = await startUploadSession();
      const files = await stageFiles(sessionID, specs);
      await setSessionState(sessionID, UploadSessionState.UPLOADED);
      return { sessionID, files, oldCensus };
    }

    async function stagedRowTotal(): Promise<number> {
      const [rows] = await connection.query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM temporarymeasurements');
      return Number(rows[0].total);
    }

    async function callIngestRoute(
      handler: 'setupbulkprocedure' | 'setupbulkfailure',
      sessionID: string,
      fileName: string,
      batchID: string
    ): Promise<{ status: number; payload: any }> {
      const route =
        handler === 'setupbulkprocedure'
          ? await import('@/app/api/setupbulkprocedure/[fileID]/[batchID]/route')
          : await import('@/app/api/setupbulkfailure/[fileID]/[batchID]/route');
      const response = await route.GET(
        new NextRequest(`${ORIGIN}/api/${handler}/${encodeURIComponent(fileName)}/${batchID}?schema=${schema}`, {
          headers: { [UPLOAD_SESSION_HEADER]: sessionID }
        }),
        { params: Promise.resolve({ fileID: fileName, batchID }) }
      );
      const payload = await response.json();
      console.log(`[${handler}] ${fileName}-${batchID}: HTTP ${response.status} ${JSON.stringify(payload)}`);
      return { status: response.status, payload };
    }

    it('replaces the old census with the stored file, then reports the replacement as already done', async () => {
      const { sessionID, files } = await storeNewUploadOverOldCensus([{ fileName: 'new-census.csv', chunks: [[rawRow('NEW1'), rawRow('NEW2')]] }]);

      const first = await requestCensusReplacement(sessionID, declarationOf(files));
      const again = await requestCensusReplacement(sessionID, declarationOf(files));

      expect(first).toEqual({ status: HTTPResponses.OK, payload: { completed: true, deletedRows: OLD_TAGS.length } });
      expect(again, 'a repeated request deletes nothing').toEqual({ status: HTTPResponses.OK, payload: { completed: true, deletedRows: 0 } });
      expect(await censusRows(), 'only the stored file is staged now; the old rows are gone').toEqual([]);
      expect(await stagedRowTotal()).toBe(2);
      expect(await measurementsRemovedByCensusReplacement(), 'one summary row with the exact count').toEqual([OLD_TAGS.length]);
    });

    it('resumes after the request budget was spent before any window: the old census is untouched, the next request finishes', async () => {
      const { sessionID, files } = await storeNewUploadOverOldCensus([{ fileName: 'new-census.csv', chunks: [[rawRow('NEW1')]] }]);

      await expect(
        replaceCensusForCleanReupload(connectionManager, {
          schema,
          plotID,
          censusID,
          uploadSessionID: sessionID,
          incomingBatches: declarationOf(files),
          deadlineAt: Date.now() - 1
        })
      ).rejects.toBeInstanceOf(CensusReplacementBudgetSpentError);
      expect(tagsIn(await censusRows(), 'resolved'), 'a spent budget stops before the first delete').toEqual(OLD_TAGS);

      expect(await requestCensusReplacement(sessionID, declarationOf(files))).toEqual({
        status: HTTPResponses.OK,
        payload: { completed: true, deletedRows: OLD_TAGS.length }
      });
    });

    it.each([
      [
        'a chunk never arrived (declared 2 rows, 1 staged)',
        (files: UploadedFile[]) => [{ ...declarationOf(files)[0], expectedRows: 2 }],
        HTTPResponses.CONFLICT
      ],
      [
        'a declared file stored nothing (declared 3 rows, none staged)',
        (files: UploadedFile[]) => [...declarationOf(files), { fileName: 'never-stored.csv', batchID: generateShortBatchID(), expectedRows: 3 }],
        HTTPResponses.CONFLICT
      ],
      ['a staged file is not declared', () => [{ fileName: 'other.csv', batchID: generateShortBatchID(), expectedRows: 0 }], HTTPResponses.CONFLICT],
      ['the declaration lists a file twice', (files: UploadedFile[]) => [...declarationOf(files), ...declarationOf(files)], HTTPResponses.BAD_REQUEST],
      [
        'the declaration names an ArcGIS commit batch',
        (files: UploadedFile[]) => [{ ...declarationOf(files)[0], batchID: ARCGIS_SHAPED_BATCH_ID }],
        HTTPResponses.BAD_REQUEST
      ]
    ])('refuses and keeps every old row when %s', async (_label, declare, expectedStatus) => {
      const { sessionID, files, oldCensus } = await storeNewUploadOverOldCensus([{ fileName: 'new-census.csv', chunks: [[rawRow('NEW1')]] }]);
      const stagedBefore = await stagedRowTotal();
      await connection.query('UPDATE upload_sessions SET total_chunks = ? WHERE session_id = ?', [declare(files).length, sessionID]);

      const { status } = await requestCensusReplacement(sessionID, declare(files));

      expect(status).toBe(expectedStatus);
      expect(await censusRows(), 'the census is exactly as it was').toEqual(oldCensus);
      expect(await stagedRowTotal(), 'the staged rows are exactly as they were').toBe(stagedBefore);
      expect(await measurementsRemovedByCensusReplacement()).toEqual([]);
    });

    it.each([
      [
        'the session belongs to another user',
        async (sessionID: string) =>
          connection.query('UPDATE upload_sessions SET user_id = ? WHERE session_id = ?', ['someone-else@forestgeo.test', sessionID]),
        HTTPResponses.FORBIDDEN
      ],
      ['the session is still uploading', async (sessionID: string) => setSessionState(sessionID, UploadSessionState.UPLOADING), HTTPResponses.CONFLICT],
      [
        'the session is not a Clean Re-Upload',
        async (sessionID: string) => connection.query('UPDATE upload_sessions SET mode = ? WHERE session_id = ?', [UploadMode.REVISIONS, sessionID]),
        HTTPResponses.CONFLICT
      ]
    ])('refuses to replace when %s, and keeps every old row', async (_label, breakSession, expectedStatus) => {
      const { sessionID, files, oldCensus } = await storeNewUploadOverOldCensus([{ fileName: 'new-census.csv', chunks: [[rawRow('NEW1')]] }]);
      await breakSession(sessionID);

      const { status } = await requestCensusReplacement(sessionID, declarationOf(files));

      expect(status).toBe(expectedStatus);
      expect(await censusRows()).toEqual(oldCensus);
      expect(await measurementsRemovedByCensusReplacement()).toEqual([]);
    });

    it.each([
      ['setupbulkprocedure', 'a file with staged rows', 'staged'],
      ['setupbulkfailure', 'a file with staged rows', 'staged'],
      ['setupbulkprocedure', 'a file whose rows were all rejected (nothing staged)', 'all-rejected'],
      ['setupbulkfailure', 'a file whose rows were all rejected (nothing staged)', 'all-rejected']
    ] as const)(
      '%s refuses %s before the census was replaced, as a tab running the old JavaScript reads it: stale_session',
      async (handler, _label, fileKind) => {
        const { sessionID, files, oldCensus } = await storeNewUploadOverOldCensus([
          { fileName: 'new-census.csv', chunks: [[rawRow('NEW1')]] },
          { fileName: 'all-rejected.csv', chunks: [[rejectedForBlankCoordinates('REJ1')]] }
        ]);
        const file = files[fileKind === 'staged' ? 0 : 1];
        const stagedBefore = await stagedRowTotal();

        const { status, payload } = await callIngestRoute(handler, sessionID, file.fileName, file.batchID);

        expect(status).toBe(HTTPResponses.CONFLICT);
        expect(payload.details.reason).toBe(STALE_SESSION_REASON);
        expect(String(payload.error).toLowerCase()).toContain('upload session');
        expect(await censusRows(), 'nothing was ingested or recorded').toEqual(oldCensus);
        expect(await stagedRowTotal()).toBe(stagedBefore);
      }
    );

    it('does not refuse the ingest of an ArcGIS commit batch, whose marker lives on the import session', async () => {
      const { sessionID } = await storeNewUploadOverOldCensus([{ fileName: 'new-census.csv', chunks: [[rawRow('NEW1')]] }]);

      const { status, payload } = await callIngestRoute('setupbulkprocedure', sessionID, 'arcgis.xlsx', ARCGIS_SHAPED_BATCH_ID);

      expect(status).toBe(HTTPResponses.OK);
      expect(payload.message).toBe(NO_DATA_FOUND_MESSAGE);
    });

    it('ingests once the census was replaced, with the old census gone and the new file in', async () => {
      const { sessionID, files } = await storeNewUploadOverOldCensus([{ fileName: 'new-census.csv', chunks: [[rawRow('NEW1'), rawRow('NEW2')]] }]);
      await replaceCensus(sessionID, files);
      await setSessionState(sessionID, UploadSessionState.PROCESSING);

      await ingestFile(sessionID, files[0]);

      expect(tagsIn(await censusRows(), 'resolved')).toEqual(['NEW1', 'NEW2']);
    });

    it('answers 422 and keeps the old census when no row of the upload could be stored', async () => {
      const { sessionID, files, oldCensus } = await storeNewUploadOverOldCensus([
        { fileName: 'only-rejects.csv', chunks: [[rejectedForBlankCoordinates('REJ1'), rejectedForNegativeDbh('REJ2')]] }
      ]);
      expect(await stagedRowTotal(), 'setup: every row of the upload was rejected, none staged').toBe(0);

      const { status, payload } = await requestCensusReplacement(sessionID, declarationOf(files));

      expect(status).toBe(HTTPResponses.UNPROCESSABLE_ENTITY);
      expect(payload.error).toContain(EXISTING_CENSUS_KEPT_MESSAGE);
      expect(await censusRows(), 'the census is exactly as it was').toEqual(oldCensus);
      expect(await measurementsRemovedByCensusReplacement()).toEqual([]);
    });

    it('an upload whose only file has no valid row still replaces the census and records its rejects', async () => {
      await runWizardUpload([{ fileName: 'only-rejects.csv', chunks: [[rejectedForBlankCoordinates('REJ1'), rejectedForNegativeDbh('REJ2')]] }]);

      expect(tagsIn(await censusRows(), 'failed')).toEqual(['REJ1', 'REJ2']);
    });
  });

  describe('a second attempt in the SAME upload session (no census replacement)', () => {
    /** A resumed session: same session row, replacement marker kept, the wizard has made new batch IDs. */
    async function resumeAndRunAgain(sessionID: string, specs: FileSpec[]): Promise<UploadedFile[]> {
      await setSessionState(sessionID, UploadSessionState.UPLOADING);
      const files = await stageFiles(sessionID, specs);
      await processFiles(sessionID, files);
      await setSessionState(sessionID, UploadSessionState.COMPLETED);
      return files;
    }

    it("L2: ingesting the same file name again removes the earlier attempt's rejected row (same-file cleanup) and keeps the new one", async () => {
      const sessionID = await startUploadSession();
      const sameFileName = 'resent.csv';
      const firstAttempt = await stageFiles(sessionID, [{ fileName: sameFileName, chunks: [[rawRow('A10001'), rejectedForBlankCoordinates('A1REJ')]] }]);
      await processFiles(sessionID, firstAttempt);
      expect(tagsIn(await censusRows(), 'failed')).toEqual(['A1REJ']);

      const [secondAttempt] = await resumeAndRunAgain(sessionID, [{ fileName: sameFileName, chunks: [[rawRow('A20001'), rejectedForNegativeDbh('A2REJ')]] }]);

      const { rows, audit } = await readCensusAfterUpload('L2');
      expect(tagsIn(rows, 'resolved'), "no census replacement ran: the first attempt's ingested row is still there").toEqual(['A10001', 'A20001']);
      expect(tagsIn(rows, 'failed')).toEqual(['A2REJ']);
      expectRejectedRow(rows, 'A2REJ', secondAttempt, { codes: NEGATIVE_DBH_CODES, reason: NEGATIVE_DBH_REASON });
      expect(audit).toEqual([`${CHANGELOG_INSERT} A1REJ`, `${CHANGELOG_DELETE} A1REJ`, `${CHANGELOG_INSERT} A2REJ`]);
    });
  });
});
