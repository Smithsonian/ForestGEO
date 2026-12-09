/**
 * A browser that lost its connection resends the chunk it was not sure about (retry of a dropped upload request).
 * temporarymeasurements has no unique key, so the server must recognise the resend from the upload's file_upload
 * ledger row (unifiedchangelog), which stageMeasurementChunk writes in the same transaction as the rows.
 *
 * Drives the REAL POST /api/sqlpacketload against local MySQL through the real ConnectionManager, in both upload
 * modes the browser uses (Clean Re-Upload sends raw rows, Revisions sends pre-keyed rows). Only the signed-in user
 * and the cookie reader are replaced.
 *
 * Run in isolation:
 *   /Users/mason/dev/ForestGEO/docs/relay-integration.sh <worktree> -- tests/integration/sqlpacketload-resend.integration.test.ts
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
import { ensureUploadSessionsTable } from '@/config/uploadsessiontracker';
import { generateShortBatchID } from '@/config/utils';
import { UploadMode } from '@/config/uploadmodes';
import { FormType, SourceFormat, type FileRow } from '@/config/macros/formdetails';
import { HTTPResponses } from '@/config/macros';
import { buildFileUploadChangelogRecordID } from '@/lib/uploads/file-names';
import { stageMeasurementChunk } from '@/lib/uploads/stage-measurements';

const TEST_USER_EMAIL = 'sqlpacketload-resend-tester@forestgeo.test';

vi.mock('@/auth', () => ({ auth: async () => ({ user: { email: TEST_USER_EMAIL, name: 'Resend Tester', userStatus: 'global', sites: [] } }) }));
vi.mock('@/app/actions/cookiemanager', () => ({ getCookie: async () => undefined }));
vi.mock('@/ailogger', () => ({ default: { info: () => undefined, warn: () => undefined, error: () => undefined } }));

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'];
const ORIGIN = 'http://localhost';
const UPLOAD_SESSION_HEADER = 'x-upload-session-id';
const SETUP_TIMEOUT_MS = 120000;
const FILE_UPLOAD_TABLE = 'file_upload';
const CSV_HEADERS = ['tag', 'stemtag', 'spcode', 'quadrat', 'lx', 'ly', 'dbh', 'hom', 'date', 'codes', 'comments'];
const CSV_DELIMITER = ',';
const MEASUREMENT_DATE = '2024-03-15';
const FILE_NAME = 'resend-census.csv';
const FIRST_CHUNK_SEQUENCE = 1;
const SECOND_CHUNK_SEQUENCE = 2;
const FIRST_CHUNK_ORDINAL = 0;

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

interface ChunkSend {
  rows: RawRow[];
  chunkSequence: number;
  firstRowOrdinal: number;
  batchID: string;
  sessionID: string | null;
  sendBatchID?: boolean;
  sendChunkSequence?: boolean;
}

interface ChunkAnswer {
  status: number;
  payload: any;
}

const MODES = [
  { mode: UploadMode.CLEAN_REUPLOAD, label: 'Clean Re-Upload (raw rows)' },
  { mode: UploadMode.REVISIONS, label: 'Revisions (pre-keyed rows)' }
] as const;

describe('a resent chunk is stored once (dropped-connection retry)', () => {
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

  async function startUploadSession(mode: UploadMode): Promise<string> {
    sessionCounter += 1;
    const sessionID = `sqlpacketload-resend-${sessionCounter}`;
    await startFreshUploadSession(connection, { schema, sessionID, plotID, censusID, userID: TEST_USER_EMAIL, mode });
    return sessionID;
  }

  /** POST /api/sqlpacketload with the body the browser sends for one chunk, optionally without the identity a resend needs. */
  async function sendChunk(mode: UploadMode, chunk: ChunkSend): Promise<ChunkAnswer> {
    const { POST } = await import('@/app/api/sqlpacketload/route');
    const rowPayload =
      mode === UploadMode.REVISIONS
        ? { fileRowSet: Object.fromEntries(chunk.rows.map((row, index) => [`row-${index}`, row])) }
        : { rawRows: chunk.rows, csvHeaders: CSV_HEADERS, mapping: null, delimiter: CSV_DELIMITER };
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (chunk.sessionID !== null) headers[UPLOAD_SESSION_HEADER] = chunk.sessionID;
    const response = (await POST(
      new NextRequest(`${ORIGIN}/api/sqlpacketload`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          schema,
          formType: FormType.measurements,
          sourceFormat: SourceFormat.csv,
          uploadMode: mode,
          fileName: FILE_NAME,
          plot: { plotID },
          census: { dateRanges: [{ censusID }] },
          user: 'Resend Tester',
          ...rowPayload,
          ...(chunk.sendBatchID === false ? {} : { batchID: chunk.batchID }),
          firstRowOrdinal: chunk.firstRowOrdinal,
          ...(chunk.sendChunkSequence === false ? {} : { chunkSequence: chunk.chunkSequence })
        })
      })
    ))!;
    const payload = await response.json();
    console.log(
      `[sqlpacketload ${mode}] chunk ${chunk.chunkSequence}: HTTP ${response.status} inserted=${payload.insertedCount} dropped=${payload.droppedCount} ` +
        `failingRows=${JSON.stringify((payload.failingRows ?? []).map((row: FileRow) => row.tag))}`
    );
    return { status: response.status, payload };
  }

  async function stagedRowCount(): Promise<number> {
    const [rows] = await connection.query<RowDataPacket[]>('SELECT COUNT(*) AS total FROM temporarymeasurements WHERE FileID = ?', [FILE_NAME]);
    return Number(rows[0].total);
  }

  async function stagedTags(): Promise<string[]> {
    const [rows] = await connection.query<RowDataPacket[]>('SELECT TreeTag FROM temporarymeasurements WHERE FileID = ? ORDER BY TreeTag', [FILE_NAME]);
    return rows.map(row => String(row.TreeTag));
  }

  async function ledgerTotals(sessionID: string): Promise<{ rowCount: number; droppedCount: number; chunkIdentities: string[] }> {
    const [rows] = await connection.query<RowDataPacket[]>('SELECT NewRowState FROM unifiedchangelog WHERE TableName = ? AND RecordID = ? AND CensusID = ?', [
      FILE_UPLOAD_TABLE,
      buildFileUploadChangelogRecordID(FILE_NAME, sessionID),
      censusID
    ]);
    expect(rows.length, 'exactly one file_upload ledger row per upload attempt').toBe(1);
    const state = typeof rows[0].NewRowState === 'string' ? JSON.parse(rows[0].NewRowState) : rows[0].NewRowState;
    return { rowCount: state.rowCount, droppedCount: state.droppedCount, chunkIdentities: Object.keys(state.chunksByIdentity).sort() };
  }

  const chunkOf = (sessionID: string, batchID: string, rows: RawRow[], chunkSequence: number, firstRowOrdinal: number): ChunkSend => ({
    rows,
    chunkSequence,
    firstRowOrdinal,
    batchID,
    sessionID
  });

  describe.each(MODES)('$label', ({ mode }) => {
    it('(a) response lost after commit: the same chunk sent again changes nothing and returns the answer that was lost', async () => {
      const sessionID = await startUploadSession(mode);
      const batchID = generateShortBatchID();
      const rows = mode === UploadMode.REVISIONS ? [rawRow('A1'), rawRow('A2'), rawRow('A3')] : [rawRow('A1'), rawRow('A2'), rejectedForBlankCoordinates('A3')];
      const chunk = chunkOf(sessionID, batchID, rows, FIRST_CHUNK_SEQUENCE, FIRST_CHUNK_ORDINAL);

      const original = await sendChunk(mode, chunk);
      const stagedAfterFirstSend = await stagedRowCount();
      const ledgerAfterFirstSend = await ledgerTotals(sessionID);
      const resent = await sendChunk(mode, chunk);

      expect(original.status, JSON.stringify(original.payload)).toBe(HTTPResponses.OK);
      expect(resent.status, JSON.stringify(resent.payload)).toBe(HTTPResponses.OK);
      expect(await stagedRowCount(), 'staged rows after the resend').toBe(stagedAfterFirstSend);
      expect(await ledgerTotals(sessionID), 'file_upload totals after the resend').toEqual(ledgerAfterFirstSend);
      expect(resent.payload.insertedCount).toBe(original.payload.insertedCount);
      expect(resent.payload.droppedCount).toBe(original.payload.droppedCount);
      expect(resent.payload.expectedCount).toBe(original.payload.expectedCount);
      expect(resent.payload.failingRows).toEqual(original.payload.failingRows);
      expect(resent.payload.dataIntegrityWarning).toBe(original.payload.dataIntegrityWarning);
      expect(resent.payload.transactionCompleted).toBe(true);
    });

    it('(b) request lost before arriving: the resend stores the chunk once and the ledger records it', async () => {
      const sessionID = await startUploadSession(mode);
      const batchID = generateShortBatchID();
      const firstChunkRows = [rawRow('B1'), rawRow('B2')];
      const lostChunkRows = [rawRow('B3'), rawRow('B4'), rawRow('B5')];
      await sendChunk(mode, chunkOf(sessionID, batchID, firstChunkRows, FIRST_CHUNK_SEQUENCE, FIRST_CHUNK_ORDINAL));

      const resend = await sendChunk(mode, chunkOf(sessionID, batchID, lostChunkRows, SECOND_CHUNK_SEQUENCE, firstChunkRows.length));

      expect(resend.status, JSON.stringify(resend.payload)).toBe(HTTPResponses.OK);
      expect(resend.payload.insertedCount).toBe(lostChunkRows.length);
      expect(await stagedTags()).toEqual(['B1', 'B2', 'B3', 'B4', 'B5']);
      expect((await ledgerTotals(sessionID)).rowCount).toBe(firstChunkRows.length + lostChunkRows.length);
    });

    it('(c) two copies of the same chunk at the same time: stored once, and both callers get the same answer', async () => {
      const sessionID = await startUploadSession(mode);
      const batchID = generateShortBatchID();
      const chunk = chunkOf(sessionID, batchID, [rawRow('C1'), rawRow('C2'), rawRow('C3')], FIRST_CHUNK_SEQUENCE, FIRST_CHUNK_ORDINAL);

      const [firstCopy, secondCopy] = await Promise.all([sendChunk(mode, chunk), sendChunk(mode, chunk)]);

      expect(firstCopy.status, JSON.stringify(firstCopy.payload)).toBe(HTTPResponses.OK);
      expect(secondCopy.status, JSON.stringify(secondCopy.payload)).toBe(HTTPResponses.OK);
      expect(await stagedTags()).toEqual(['C1', 'C2', 'C3']);
      expect((await ledgerTotals(sessionID)).rowCount).toBe(3);
      expect(secondCopy.payload.insertedCount).toBe(firstCopy.payload.insertedCount);
    });

    it('(d) two different chunks with byte-identical rows are both stored', async () => {
      const sessionID = await startUploadSession(mode);
      const batchID = generateShortBatchID();
      const identicalRows = [rawRow('D1'), rawRow('D2')];

      const first = await sendChunk(mode, chunkOf(sessionID, batchID, identicalRows, FIRST_CHUNK_SEQUENCE, FIRST_CHUNK_ORDINAL));
      const second = await sendChunk(mode, chunkOf(sessionID, batchID, identicalRows, SECOND_CHUNK_SEQUENCE, identicalRows.length));

      expect(first.status, JSON.stringify(first.payload)).toBe(HTTPResponses.OK);
      expect(second.status, JSON.stringify(second.payload)).toBe(HTTPResponses.OK);
      expect(await stagedTags()).toEqual(['D1', 'D1', 'D2', 'D2']);
      const ledger = await ledgerTotals(sessionID);
      expect(ledger.rowCount).toBe(4);
      expect(ledger.chunkIdentities).toEqual([`${batchID}:chunk${FIRST_CHUNK_SEQUENCE}`, `${batchID}:chunk${SECOND_CHUNK_SEQUENCE}`]);
    });

    it('a client that does not name its chunk position or batch keeps the old behaviour: the chunk is stored again', async () => {
      const sessionID = await startUploadSession(mode);
      const batchID = generateShortBatchID();
      const rows = [rawRow('E1'), rawRow('E2')];
      const withoutSequence: ChunkSend = { ...chunkOf(sessionID, batchID, rows, FIRST_CHUNK_SEQUENCE, FIRST_CHUNK_ORDINAL), sendChunkSequence: false };

      await sendChunk(mode, withoutSequence);
      await sendChunk(mode, withoutSequence);

      expect(await stagedRowCount()).toBe(rows.length * 2);
    });
  });

  it('(e) a worker-style restage after its batch was cleared stores the rows again', async () => {
    const sessionID = await startUploadSession(UploadMode.CLEAN_REUPLOAD);
    const batchID = generateShortBatchID();
    const rows = [rawRow('W1'), rawRow('W2'), rawRow('W3')];
    const stage = async () => {
      const transactionID = await connectionManager.beginTransaction();
      try {
        const result = await stageMeasurementChunk(connectionManager, {
          schema,
          fileName: FILE_NAME,
          batchID,
          plotID,
          censusID,
          uploadMode: UploadMode.CLEAN_REUPLOAD,
          sourceFormat: SourceFormat.csv,
          rawRows: rows,
          csvHeaders: CSV_HEADERS,
          delimiter: CSV_DELIMITER,
          uploadSessionID: sessionID,
          firstRowOrdinal: FIRST_CHUNK_ORDINAL,
          chunkIdentity: `${batchID}:chunk${FIRST_CHUNK_SEQUENCE}`,
          transactionID
        });
        await connectionManager.commitTransaction(transactionID);
        return result;
      } catch (error) {
        await connectionManager.rollbackTransaction(transactionID);
        throw error;
      }
    };

    await stage();
    await connection.query('DELETE FROM temporarymeasurements WHERE FileID = ?', [FILE_NAME]);
    const restaged = await stage();

    expect(restaged.insertedCount).toBe(rows.length);
    expect(await stagedTags()).toEqual(['W1', 'W2', 'W3']);
  });
});
