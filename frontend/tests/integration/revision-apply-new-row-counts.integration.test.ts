/**
 * Revision Apply: counts for new rows that fail ingestion (#616, real routes, real SQL)
 *
 * A confirmed new row is staged into temporarymeasurements and ingested by
 * bulkingestionprocess. A row the procedure rejects (unknown species here) is
 * still stored, as a coremeasurements row with StemGUID NULL, but the apply
 * response used to count every staged row as inserted. These tests drive the
 * REAL match and apply handlers and compare the reported counts, the stored
 * rows and the ledger summary against each other.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { cleanupTestMeasurements, setupTestDatabase, teardownTestDatabase, type TestData } from '../setup/local-db-setup';
import type { RevisionApplyResponse, RevisionUploadResponse } from '@/config/revisionuploadtypes';
import { HTTPResponses } from '@/config/macros';

process.env.AUTH_SECRET ??= 'test_secret';

const AUTH_USER_EMAIL = 'revision-new-row-counts-test@example.com';
const REVISION_UPLOAD_FILE_ID_VALUE = 'revision-upload';
const BULK_REVISION_OPERATION_TYPE = 'bulk-revision-row';
const UNKNOWN_SPECIES_CODE = 'NOSUCHSP';
const NEW_ROW_DATE = '2024-05-01';
const NEW_ROW_DBH = '12.5';
const NEW_ROW_LOCAL_X = '1';
const NEW_ROW_LOCAL_Y = '1';
const UNKNOWN_SPECIES_ERROR_CODE = 'INVALID_SPECIES';

vi.mock('@/auth', () => ({
  auth: vi.fn(async () => ({
    user: {
      email: AUTH_USER_EMAIL,
      userStatus: 'global',
      sites: []
    }
  }))
}));

vi.mock('@/ailogger', () => ({
  default: {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined
  }
}));

vi.mock('@/config/uploadsessiontracker', async () => {
  const actual = await vi.importActual<typeof import('@/config/uploadsessiontracker')>('@/config/uploadsessiontracker');
  return {
    ...actual,
    ensureUploadSessionsTable: async (_schema: string) => {
      /* no-op: upload_sessions already created by loadSchema */
    }
  };
});

vi.mock('@/config/editplan/authorization', async () => {
  const actual = await vi.importActual<typeof import('@/config/editplan/authorization')>('@/config/editplan/authorization');
  return {
    ...actual,
    createFreshAuthorizationCheck: () => async () => {
      /* always-fresh */
    }
  };
});

import { POST as matchPOST } from '@/app/api/revisionupload/route';
import { POST as applyPOST } from '@/app/api/revisionupload/apply/route';
import ConnectionManager from '@/lib/db/connectionmanager';
import { ensureEditOperationsTable } from '@/config/editoperations';

function buildMatchRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/revisionupload', {
    method: 'POST',
    body: JSON.stringify(body)
  }) as any;
}

function buildApplyRequest(body: Record<string, unknown>) {
  return new Request('http://localhost/api/revisionupload/apply', {
    method: 'POST',
    body: JSON.stringify(body)
  }) as any;
}

interface StoredNewRow {
  RawTreeTag: string;
  StemGUID: number | null;
  ErrorCodes: string | null;
}

function parseJsonArrayColumn(value: unknown): Array<Record<string, unknown>> {
  return typeof value === 'string' ? JSON.parse(value) : (value as Array<Record<string, unknown>>);
}

describe('revision apply: new rows that fail ingestion are counted as failed (#616)', () => {
  let connection: Connection;
  let testData: TestData;
  let config: { database: string };

  beforeAll(async () => {
    if (!['localhost', '127.0.0.1'].includes(process.env.AZURE_SQL_SERVER ?? '')) throw new Error('Real ConnectionManager requires a local database');
    const setup = await setupTestDatabase();
    connection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    await ensureEditOperationsTable(ConnectionManager.getInstance(), config.database);
  }, 90000);

  afterAll(async () => {
    await ConnectionManager.getInstance().closeConnection();
    await teardownTestDatabase(connection, config);
  });

  beforeEach(async () => {
    await cleanupTestMeasurements(connection, testData);
    await connection.query(`DELETE FROM \`${config.database}\`.unifiedchangelog`);
    await connection.query(`DELETE FROM \`${config.database}\`.edit_operations`);
  });

  function newRow(treeTag: string, stemTag: string, speciesCode: string): Record<string, string> {
    return {
      tag: treeTag,
      stemtag: stemTag,
      spcode: speciesCode,
      quadrat: testData.quadrats[0].QuadratName,
      lx: NEW_ROW_LOCAL_X,
      ly: NEW_ROW_LOCAL_Y,
      dbh: NEW_ROW_DBH,
      date: NEW_ROW_DATE
    };
  }

  function validNewRow(treeTag: string, stemTag: string): Record<string, string> {
    return newRow(treeTag, stemTag, testData.species[0].SpeciesCode);
  }

  function unknownSpeciesNewRow(treeTag: string, stemTag: string): Record<string, string> {
    return newRow(treeTag, stemTag, UNKNOWN_SPECIES_CODE);
  }

  function rowMissingRequiredFields(treeTag: string, stemTag: string): Record<string, string> {
    return { tag: treeTag, stemtag: stemTag, dbh: NEW_ROW_DBH };
  }

  async function matchThenApplyWithNewRows(rows: Array<Record<string, string>>, expected: { newRows: number; invalidRows: number }) {
    const plotID = testData.plots[0].plotID;
    const censusID = testData.census[0].censusID;

    const matchRes = await matchPOST(buildMatchRequest({ rows, plotID, censusID, schema: config.database }));
    expect(matchRes.status).toBe(HTTPResponses.OK);
    const matchBody = (await matchRes.json()) as RevisionUploadResponse;
    expect(matchBody.newRows, `match must classify ${expected.newRows} row(s) as new`).toHaveLength(expected.newRows);
    expect(matchBody.invalidRows, `match must reject ${expected.invalidRows} row(s) at review`).toHaveLength(expected.invalidRows);

    const applyRes = await applyPOST(
      buildApplyRequest({
        matchedRows: [],
        newRows: matchBody.newRows,
        invalidRows: matchBody.invalidRows,
        confirmNewRows: true,
        duplicateMeasurementIDsToDelete: [],
        schema: config.database,
        plotID,
        censusID,
        bulkPlanHash: matchBody.bulkPlan.planHash,
        uploadAttemptID: matchBody.uploadAttemptID,
        invalidRowsIntegrityHash: matchBody.invalidRowsIntegrityHash
      })
    );
    const applyBodyText = await applyRes.text();
    expect(applyRes.status, `apply must succeed; got ${applyRes.status}: ${applyBodyText}`).toBe(HTTPResponses.OK);
    return JSON.parse(applyBodyText) as RevisionApplyResponse;
  }

  async function readStoredRowsByTreeTag(treeTags: string[]): Promise<Map<string, StoredNewRow>> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT cm.RawTreeTag, cm.StemGUID, GROUP_CONCAT(me.ErrorCode ORDER BY me.ErrorCode) AS ErrorCodes
       FROM \`${config.database}\`.coremeasurements cm
       LEFT JOIN \`${config.database}\`.measurement_error_log mel ON mel.MeasurementID = cm.CoreMeasurementID
       LEFT JOIN \`${config.database}\`.measurement_errors me ON me.ErrorID = mel.ErrorID
       WHERE cm.UploadFileID = ? AND cm.RawTreeTag IN (?)
       GROUP BY cm.CoreMeasurementID, cm.RawTreeTag, cm.StemGUID`,
      [REVISION_UPLOAD_FILE_ID_VALUE, treeTags]
    );
    return new Map(rows.map(row => [row.RawTreeTag as string, row as StoredNewRow]));
  }

  async function readLatestBulkRevisionSummary(): Promise<Record<string, unknown> | null> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT BeforeState FROM \`${config.database}\`.edit_operations
       WHERE OperationType = ? ORDER BY EditOperationID DESC LIMIT 1`,
      [BULK_REVISION_OPERATION_TYPE]
    );
    if (rows.length === 0) return null;
    return (parseJsonArrayColumn(rows[0].BeforeState)[0]?.row as Record<string, unknown>) ?? null;
  }

  function expectStoredAsIngested(stored: Map<string, StoredNewRow>, treeTag: string) {
    const row = stored.get(treeTag);
    expect(row, `${treeTag} must be stored`).toBeDefined();
    expect(row!.StemGUID, `${treeTag} is a valid new row, so it must resolve to a stem`).not.toBeNull();
  }

  function expectStoredAsFailedForUnknownSpecies(stored: Map<string, StoredNewRow>, treeTag: string) {
    const row = stored.get(treeTag);
    expect(row, `${treeTag} must be stored as a failed measurement, not dropped`).toBeDefined();
    expect(row!.StemGUID, `${treeTag} has an unknown species, so it must have no stem`).toBeNull();
    expect(row!.ErrorCodes, `${treeTag} must be linked to the unknown-species error`).toContain(UNKNOWN_SPECIES_ERROR_CODE);
  }

  it('reports 1 inserted and 1 failed when one of two new rows has an unknown species, and the ledger summary agrees', async () => {
    const goodTag = 'NEWCNT_OK1';
    const badTag = 'NEWCNT_BAD1';

    const applyBody = await matchThenApplyWithNewRows([validNewRow(goodTag, 'NC1'), unknownSpeciesNewRow(badTag, 'NC2')], { newRows: 2, invalidRows: 0 });
    console.log(`[mixed new rows] apply response: ${JSON.stringify(applyBody)}`);

    const stored = await readStoredRowsByTreeTag([goodTag, badTag]);
    expectStoredAsIngested(stored, goodTag);
    expectStoredAsFailedForUnknownSpecies(stored, badTag);

    expect(applyBody.insertedCount, 'only the valid row was inserted').toBe(1);
    expect(applyBody.failedRowCount, 'the unknown-species row failed ingestion').toBe(1);
    expect(applyBody.validationPending, 'a row was inserted, so validation is pending').toBe(true);

    const summary = await readLatestBulkRevisionSummary();
    expect(summary, 'the apply must write a ledger summary').not.toBeNull();
    expect(summary).toMatchObject({ insertedCount: 1, failedRowCount: 1, updatedCount: 0 });
  });

  it('reports 0 inserted and 2 failed when every new row fails ingestion, and still writes the ledger summary and requests validation', async () => {
    const firstBadTag = 'NEWCNT_BAD2';
    const secondBadTag = 'NEWCNT_BAD3';

    const applyBody = await matchThenApplyWithNewRows([unknownSpeciesNewRow(firstBadTag, 'NC1'), unknownSpeciesNewRow(secondBadTag, 'NC2')], {
      newRows: 2,
      invalidRows: 0
    });
    console.log(`[all-failed new rows] apply response: ${JSON.stringify(applyBody)}`);

    const stored = await readStoredRowsByTreeTag([firstBadTag, secondBadTag]);
    expectStoredAsFailedForUnknownSpecies(stored, firstBadTag);
    expectStoredAsFailedForUnknownSpecies(stored, secondBadTag);

    expect(applyBody.insertedCount).toBe(0);
    expect(applyBody.failedRowCount).toBe(2);
    expect(applyBody.updatedCount).toBe(0);
    expect(applyBody.validationPending, 'validationPending keeps its pre-fix value for an all-failed insert').toBe(true);

    const summary = await readLatestBulkRevisionSummary();
    expect(summary, 'an all-failed insert still writes a ledger summary (it stored two failed rows)').not.toBeNull();
    expect(summary).toMatchObject({ insertedCount: 0, failedRowCount: 2 });
  });

  it('adds the ingestion failures to the rows rejected at review: 1 inserted, 2 failed', async () => {
    const goodTag = 'NEWCNT_OK4';
    const badTag = 'NEWCNT_BAD4';
    const rejectedTag = 'NEWCNT_REJ4';

    const applyBody = await matchThenApplyWithNewRows(
      [validNewRow(goodTag, 'NC1'), unknownSpeciesNewRow(badTag, 'NC2'), rowMissingRequiredFields(rejectedTag, 'NC3')],
      { newRows: 2, invalidRows: 1 }
    );
    console.log(`[rejected + failed new rows] apply response: ${JSON.stringify(applyBody)}`);

    const stored = await readStoredRowsByTreeTag([goodTag, badTag, rejectedTag]);
    expectStoredAsIngested(stored, goodTag);
    expectStoredAsFailedForUnknownSpecies(stored, badTag);
    expect(stored.get(rejectedTag)?.StemGUID, 'the row rejected at review is stored as a failed measurement').toBeNull();

    expect(applyBody.insertedCount).toBe(1);
    expect(applyBody.failedRowCount, 'one rejected at review plus one failed at ingestion').toBe(2);

    const summary = await readLatestBulkRevisionSummary();
    expect(summary).toMatchObject({ insertedCount: 1, failedRowCount: 2 });
  });
});
