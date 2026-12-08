/**
 * Revisions compare and store DBH, HOM and local X/Y at the stored DECIMAL(12,6) scale (#620, real routes, real SQL)
 *
 * Hand edits in the grid keep their 2-decimal precision (#612); only the Revisions upload moved to six decimals.
 * Every test here drives the REAL match and apply handlers and reads the stored rows back, so a value that is
 * rounded away in the preview, in the apply re-analysis or in the per-row write shows up as a stored value
 * that differs from the file.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { cleanupTestMeasurements, setupTestDatabase, teardownTestDatabase, type TestData } from '../setup/local-db-setup';
import type { RevisionApplyResponse, RevisionMatchedRow, RevisionUploadResponse } from '@/config/revisionuploadtypes';
import { HTTPResponses } from '@/config/macros';

process.env.AUTH_SECRET ??= 'test_secret';

const AUTH_USER_EMAIL = 'revision-six-decimals-test@example.com';
const BULK_REVISION_OPERATION_TYPE = 'bulk-revision-row';
const BULK_PLAN_HASH_MISMATCH_ERROR = 'plan hash mismatch';
const SEED_DATE = '2024-01-01';
const SEED_LOCAL_COORDINATE = '1.000000';
const NEW_ROW_DATE = '2024-05-01';
const EXPORT_DECIMALS = 6;
const GRID_DECIMALS = 2;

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
import { analyzeBulk } from '@/config/editplan/bulkanalyzer';
import { analyzeEdit } from '@/config/editplan/analyzer';
import { hashPlan } from '@/config/editplan/planhash';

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

interface SeededMeasurement {
  treeTag: string;
  stemTag: string;
  coreMeasurementID: number;
  stemGUID: number;
}

interface StoredMeasurement extends RowDataPacket {
  MeasuredDBH: string | null;
  MeasuredHOM: string | null;
  RawX: string | null;
  RawY: string | null;
  Description: string | null;
  LocalX: string | null;
  LocalY: string | null;
}

interface SeedValues {
  dbh: string;
  hom?: string;
  localX?: string;
  localY?: string;
}

type RevisionField = 'dbh' | 'hom' | 'lx' | 'ly';

describe('Revisions compare and store six decimals (#620)', () => {
  let connection: Connection;
  let testData: TestData;
  let config: { database: string };
  let seedCounter = 0;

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

  const plotID = () => testData.plots[0].plotID;
  const censusID = () => testData.census[0].censusID;
  const speciesCode = () => testData.species[0].SpeciesCode;
  const quadratName = () => testData.quadrats[0].QuadratName;

  async function seedMeasurement(values: SeedValues): Promise<SeededMeasurement> {
    seedCounter += 1;
    const treeTag = `SIXD${seedCounter}`;
    const stemTag = `S${seedCounter}`;
    const [speciesRows] = await connection.query<RowDataPacket[]>('SELECT SpeciesID FROM species WHERE SpeciesCode = ?', [speciesCode()]);
    const [quadratRows] = await connection.query<RowDataPacket[]>('SELECT QuadratID FROM quadrats WHERE PlotID = ? AND QuadratName = ?', [
      plotID(),
      quadratName()
    ]);
    const [treeRes] = await connection.query<any>('INSERT INTO trees (TreeTag, SpeciesID, CensusID, IsActive) VALUES (?, ?, ?, 1)', [
      treeTag,
      speciesRows[0].SpeciesID,
      censusID()
    ]);
    const localX = values.localX ?? SEED_LOCAL_COORDINATE;
    const localY = values.localY ?? SEED_LOCAL_COORDINATE;
    const [stemRes] = await connection.query<any>(
      'INSERT INTO stems (TreeID, QuadratID, CensusID, StemTag, LocalX, LocalY, IsActive) VALUES (?, ?, ?, ?, ?, ?, 1)',
      [treeRes.insertId, quadratRows[0].QuadratID, censusID(), stemTag, localX, localY]
    );
    const [coreRes] = await connection.query<any>(
      `INSERT INTO \`${config.database}\`.coremeasurements
         (StemGUID, CensusID, MeasuredDBH, MeasuredHOM, MeasurementDate, RawTreeTag, RawStemTag, RawSpCode, RawQuadrat, RawX, RawY, IsValidated, IsActive)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`,
      [stemRes.insertId, censusID(), values.dbh, values.hom ?? '1.300000', SEED_DATE, treeTag, stemTag, speciesCode(), quadratName(), localX, localY]
    );
    return { treeTag, stemTag, coreMeasurementID: coreRes.insertId, stemGUID: stemRes.insertId };
  }

  async function seedFailedMeasurement(values: { dbh: string; hom: string; rawX: string; rawY: string }): Promise<{ treeTag: string; stemTag: string }> {
    seedCounter += 1;
    const treeTag = `SIXDF${seedCounter}`;
    const stemTag = `F${seedCounter}`;
    await connection.query(
      `INSERT INTO \`${config.database}\`.coremeasurements
         (StemGUID, CensusID, MeasuredDBH, MeasuredHOM, MeasurementDate, RawTreeTag, RawStemTag, RawSpCode, RawQuadrat, RawX, RawY, IsValidated, IsActive)
       VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)`,
      [censusID(), values.dbh, values.hom, SEED_DATE, treeTag, stemTag, speciesCode(), quadratName(), values.rawX, values.rawY]
    );
    return { treeTag, stemTag };
  }

  async function readStored(coreMeasurementID: number): Promise<StoredMeasurement> {
    const [rows] = await connection.query<StoredMeasurement[]>(
      `SELECT cm.MeasuredDBH, cm.MeasuredHOM, cm.RawX, cm.RawY, cm.Description, st.LocalX, st.LocalY
       FROM \`${config.database}\`.coremeasurements cm
       LEFT JOIN \`${config.database}\`.stems st ON st.StemGUID = cm.StemGUID
       WHERE cm.CoreMeasurementID = ?`,
      [coreMeasurementID]
    );
    return rows[0];
  }

  async function countBulkRevisionOperations(): Promise<number> {
    const [rows] = await connection.query<RowDataPacket[]>(`SELECT COUNT(*) AS count FROM \`${config.database}\`.edit_operations WHERE OperationType = ?`, [
      BULK_REVISION_OPERATION_TYPE
    ]);
    return Number(rows[0].count);
  }

  function exportedRow(measurement: SeededMeasurement, cells: Record<string, string>): Record<string, string> {
    return { stemid: String(measurement.stemGUID), tag: measurement.treeTag, stemtag: measurement.stemTag, ...cells };
  }

  async function matchRows(rows: Array<Record<string, string>>): Promise<RevisionUploadResponse> {
    const matchRes = await matchPOST(buildMatchRequest({ rows, plotID: plotID(), censusID: censusID(), schema: config.database }));
    const matchText = await matchRes.text();
    expect(matchRes.status, `match must succeed; got ${matchRes.status}: ${matchText}`).toBe(HTTPResponses.OK);
    return JSON.parse(matchText) as RevisionUploadResponse;
  }

  function applyBodyFor(matchBody: RevisionUploadResponse, overrides: Record<string, unknown> = {}) {
    return {
      matchedRows: matchBody.matchedRows.map(row => ({ coreMeasurementID: row.coreMeasurementID, csvRow: row.csvRow, duplicateMeasurementIDsToDelete: [] })),
      newRows: matchBody.newRows,
      invalidRows: matchBody.invalidRows,
      confirmNewRows: matchBody.newRows.length > 0,
      duplicateMeasurementIDsToDelete: [],
      schema: config.database,
      plotID: plotID(),
      censusID: censusID(),
      bulkPlanHash: matchBody.bulkPlan.planHash,
      uploadAttemptID: matchBody.uploadAttemptID,
      invalidRowsIntegrityHash: matchBody.invalidRowsIntegrityHash,
      ...overrides
    };
  }

  async function applyMatched(matchBody: RevisionUploadResponse): Promise<RevisionApplyResponse> {
    const applyRes = await applyPOST(buildApplyRequest(applyBodyFor(matchBody)));
    const applyText = await applyRes.text();
    expect(applyRes.status, `apply must succeed; got ${applyRes.status}: ${applyText}`).toBe(HTTPResponses.OK);
    return JSON.parse(applyText) as RevisionApplyResponse;
  }

  function changedFieldsOf(row: RevisionMatchedRow): string[] {
    return Object.keys(row.changes);
  }

  const R5_CASES: Array<{ field: RevisionField; seed: (stored: string) => SeedValues; read: (row: StoredMeasurement) => string | null; label: string }> = [
    { field: 'dbh', seed: stored => ({ dbh: stored }), read: row => row.MeasuredDBH, label: 'coremeasurements.MeasuredDBH' },
    { field: 'hom', seed: stored => ({ dbh: '10.000000', hom: stored }), read: row => row.MeasuredHOM, label: 'coremeasurements.MeasuredHOM' },
    { field: 'lx', seed: stored => ({ dbh: '10.000000', localX: stored }), read: row => row.LocalX, label: 'stems.LocalX' },
    { field: 'ly', seed: stored => ({ dbh: '10.000000', localY: stored }), read: row => row.LocalY, label: 'stems.LocalY' }
  ];

  const R5_STORED_VALUES = ['13.500000', '14.000000', '14.500000'];
  const R5_FILE_VALUES = ['13.500400', '14.004000', '14.51'];
  const R5_EXPECTED_STORED = ['13.500400', '14.004000', '14.510000'];

  describe('R5: a change below 0.01 is a real change', () => {
    it.each(R5_CASES)('detects, previews and stores all three changes for $field exactly ($label)', async ({ field, seed, read }) => {
      const seeded: SeededMeasurement[] = [];
      for (const stored of R5_STORED_VALUES) seeded.push(await seedMeasurement(seed(stored)));

      const matchBody = await matchRows(seeded.map((measurement, index) => exportedRow(measurement, { [field]: R5_FILE_VALUES[index] })));
      console.log(`[R5 ${field}] match counts: ${JSON.stringify(matchBody.counts)}; changes: ${JSON.stringify(matchBody.matchedRows.map(row => row.changes))}`);

      expect(matchBody.matchedRows, 'every file row matches its stem').toHaveLength(3);
      for (const row of matchBody.matchedRows) {
        expect(changedFieldsOf(row), `row ${row.coreMeasurementID} must report ${field} as changed`).toEqual([field]);
      }
      expect(matchBody.counts.matchedWithChanges).toBe(3);
      const rowPlans = matchBody.bulkPlan.rowPlans;
      expect(rowPlans.map(plan => plan.status)).toEqual(['matched', 'matched', 'matched']);
      for (const plan of rowPlans) {
        expect(plan.plan?.fieldChanges, 'the previewed plan must carry the change the file asked for').toHaveLength(1);
      }

      const applyBody = await applyMatched(matchBody);
      expect(applyBody.updatedCount, 'all three rows must be written, not just counted').toBe(3);

      for (const [index, measurement] of seeded.entries()) {
        const stored = await readStored(measurement.coreMeasurementID);
        expect(read(stored), `${field} of row ${index} must be stored exactly`).toBe(R5_EXPECTED_STORED[index]);
      }
    });

    it('stores local X and Y on the stem and mirrors them into the measurement RawX/RawY', async () => {
      const measurement = await seedMeasurement({ dbh: '10.000000', localX: '2.000000', localY: '3.000000' });

      const matchBody = await matchRows([exportedRow(measurement, { lx: '2.004000', ly: '3.000400' })]);
      await applyMatched(matchBody);

      const stored = await readStored(measurement.coreMeasurementID);
      console.log(`[lx/ly] stored: ${JSON.stringify(stored)}`);
      expect({ stemLocalX: stored.LocalX, stemLocalY: stored.LocalY, rawX: stored.RawX, rawY: stored.RawY }).toEqual({
        stemLocalX: '2.004000',
        stemLocalY: '3.000400',
        rawX: '2.004000',
        rawY: '3.000400'
      });
    });
  });

  describe('new rows are stored at six decimals', () => {
    it('stores a new row with dbh 12.3456789 as 12.345679 and local X 1.2345678 as 1.234568', async () => {
      const newTreeTag = 'SIXDNEW1';
      const matchBody = await matchRows([
        {
          tag: newTreeTag,
          stemtag: 'N1',
          spcode: speciesCode(),
          quadrat: quadratName(),
          lx: '1.2345678',
          ly: '2.3456789',
          dbh: '12.3456789',
          hom: '1.3000004',
          date: NEW_ROW_DATE
        }
      ]);
      expect(matchBody.newRows).toHaveLength(1);

      const applyBody = await applyMatched(matchBody);
      expect(applyBody.insertedCount).toBe(1);
      expect(applyBody.failedRowCount).toBe(0);

      const [rows] = await connection.query<StoredMeasurement[]>(
        `SELECT cm.MeasuredDBH, cm.MeasuredHOM, cm.RawX, cm.RawY, st.LocalX, st.LocalY
         FROM \`${config.database}\`.coremeasurements cm
         JOIN \`${config.database}\`.stems st ON st.StemGUID = cm.StemGUID
         WHERE cm.RawTreeTag = ?`,
        [newTreeTag]
      );
      console.log(`[new row] stored: ${JSON.stringify(rows)}`);
      expect(rows).toHaveLength(1);
      expect({
        dbh: rows[0].MeasuredDBH,
        hom: rows[0].MeasuredHOM,
        rawX: rows[0].RawX,
        rawY: rows[0].RawY,
        stemX: rows[0].LocalX,
        stemY: rows[0].LocalY
      }).toEqual({
        dbh: '12.345679',
        hom: '1.300000',
        rawX: '1.234568',
        rawY: '2.345679',
        stemX: '1.234568',
        stemY: '2.345679'
      });
    });
  });

  describe('an unchanged six-decimal export (Table CSV) shows no changes', () => {
    const EXPORTED = { dbh: '13.123457', hom: '1.234567', lx: '2.345679', ly: '3.456789' };

    it('counts 0 changes for stored values re-uploaded unchanged at six decimals', async () => {
      const measurement = await seedMeasurement({ dbh: EXPORTED.dbh, hom: EXPORTED.hom, localX: EXPORTED.lx, localY: EXPORTED.ly });

      const matchBody = await matchRows([exportedRow(measurement, EXPORTED)]);
      console.log(`[unchanged export] counts: ${JSON.stringify(matchBody.counts)}`);

      expect(matchBody.matchedRows).toHaveLength(1);
      expect(changedFieldsOf(matchBody.matchedRows[0])).toEqual([]);
      expect(matchBody.counts.matchedWithChanges).toBe(0);
      expect(matchBody.bulkPlan.rowPlans.map(plan => plan.status)).toEqual(['unchanged']);
    });

    it('counts an unchanged failed row at six decimals as unchanged, not as a new or invalid row', async () => {
      const failed = await seedFailedMeasurement({ dbh: EXPORTED.dbh, hom: EXPORTED.hom, rawX: EXPORTED.lx, rawY: EXPORTED.ly });
      const failedFileRow = {
        stemid: '',
        tag: failed.treeTag,
        stemtag: failed.stemTag,
        spcode: speciesCode(),
        quadrat: quadratName(),
        date: SEED_DATE,
        ...EXPORTED
      };

      const matchBody = await matchRows([failedFileRow]);
      console.log(`[unchanged failed row] counts: ${JSON.stringify(matchBody.counts)}`);

      expect(matchBody.unchangedFailedRows, 'the failed row exported at six decimals is its own unchanged copy').toHaveLength(1);
      expect(matchBody.newRows).toHaveLength(0);
      expect(matchBody.invalidRows).toHaveLength(0);
    });
  });

  describe('the same stored values in a file rounded to two decimals', () => {
    it('counts the rounded values as real changes (accepted behaviour) and stores them', async () => {
      const measurement = await seedMeasurement({ dbh: '13.123457', hom: '1.234567', localX: '2.345679', localY: '3.456789' });

      const matchBody = await matchRows([exportedRow(measurement, { dbh: '13.12', hom: '1.23', lx: '2.35', ly: '3.46' })]);

      expect(changedFieldsOf(matchBody.matchedRows[0]).sort()).toEqual(['dbh', 'hom', 'lx', 'ly']);
      await applyMatched(matchBody);

      const stored = await readStored(measurement.coreMeasurementID);
      expect({ dbh: stored.MeasuredDBH, hom: stored.MeasuredHOM, lx: stored.LocalX, ly: stored.LocalY }).toEqual({
        dbh: '13.120000',
        hom: '1.230000',
        lx: '2.350000',
        ly: '3.460000'
      });
    });
  });

  describe('a change in another field', () => {
    it('leaves a six-decimal DBH untouched when only the comments change', async () => {
      const measurement = await seedMeasurement({ dbh: '13.123457' });

      const matchBody = await matchRows([exportedRow(measurement, { dbh: '13.123457', comments: 'remeasured at the buttress' })]);
      expect(changedFieldsOf(matchBody.matchedRows[0])).toEqual(['comments']);

      const applyBody = await applyMatched(matchBody);
      expect(applyBody.updatedCount).toBe(1);

      const stored = await readStored(measurement.coreMeasurementID);
      expect(stored.MeasuredDBH, 'the six-decimal DBH must not be rounded by an unrelated edit').toBe('13.123457');
      expect(stored.Description).toBe('remeasured at the buttress');
    });
  });

  describe('a preview made before the six-decimal change', () => {
    async function readAllMeasurementValues(measurements: SeededMeasurement[]): Promise<StoredMeasurement[]> {
      return Promise.all(measurements.map(measurement => readStored(measurement.coreMeasurementID)));
    }

    async function expectRefusedWithNothingWritten(matchBody: RevisionUploadResponse, oldPreviewHash: string, measurements: SeededMeasurement[]) {
      expect(oldPreviewHash, 'the old preview hash must differ from the one the new code computes, or this test proves nothing').not.toBe(
        matchBody.bulkPlan.planHash
      );
      const storedBefore = await readAllMeasurementValues(measurements);
      const [{ count: coreRowsBefore }] = (
        await connection.query<RowDataPacket[]>(`SELECT COUNT(*) AS count FROM \`${config.database}\`.coremeasurements`)
      )[0] as any;

      const applyRes = await applyPOST(buildApplyRequest(applyBodyFor(matchBody, { bulkPlanHash: oldPreviewHash })));
      const refusal = (await applyRes.json()) as { error?: string };

      expect(applyRes.status, `an old-code preview must be refused with the plan-hash conflict; got ${applyRes.status}: ${JSON.stringify(refusal)}`).toBe(
        HTTPResponses.CONFLICT
      );
      expect(refusal.error).toBe(BULK_PLAN_HASH_MISMATCH_ERROR);
      expect(await readAllMeasurementValues(measurements), 'a refused apply must not change any stored value').toEqual(storedBefore);
      const [[{ count: coreRowsAfter }]] = (await connection.query<RowDataPacket[]>(
        `SELECT COUNT(*) AS count FROM \`${config.database}\`.coremeasurements`
      )) as any;
      expect(coreRowsAfter, 'a refused apply must not insert a measurement').toBe(coreRowsBefore);
      expect(await countBulkRevisionOperations(), 'a refused apply must not write a ledger summary').toBe(0);
    }

    it('is refused when the old preview called a sub-0.01 difference unchanged (changes {})', async () => {
      const measurement = await seedMeasurement({ dbh: '14.500000' });
      const matchBody = await matchRows([exportedRow(measurement, { dbh: '14.504' })]);
      expect(changedFieldsOf(matchBody.matchedRows[0])).toEqual(['dbh']);

      const oldPreview = await analyzeBulk(ConnectionManager.getInstance(), config.database, 'measurementssummary', plotID(), censusID(), {
        matched: [{ rowIndex: 0, targetID: measurement.coreMeasurementID, newRow: {} }],
        newRows: [],
        invalid: [],
        duplicateMeasurementIDsToDelete: []
      });
      expect(
        oldPreview.rowPlans.map(plan => plan.status),
        'the old preview saw no change on this row'
      ).toEqual(['unchanged']);

      await expectRefusedWithNothingWritten(matchBody, oldPreview.planHash, [measurement]);
    });

    it('is refused when the old preview rounded a new row with more than two decimals', async () => {
      const newTreeTag = 'SIXDNEW2';
      const newRow = { tag: newTreeTag, stemtag: 'N2', spcode: speciesCode(), quadrat: quadratName(), lx: '1', ly: '1', dbh: '12.3456789', date: NEW_ROW_DATE };
      const matchBody = await matchRows([newRow]);
      expect(matchBody.newRows).toHaveLength(1);

      const oldCodeCanonicalNewRow = { ...newRow, dbh: '12.35' };
      const oldPreview = await analyzeBulk(ConnectionManager.getInstance(), config.database, 'measurementssummary', plotID(), censusID(), {
        matched: [],
        newRows: [{ rowIndex: 0, newRow: oldCodeCanonicalNewRow }],
        invalid: [],
        duplicateMeasurementIDsToDelete: []
      });

      await expectRefusedWithNothingWritten(matchBody, oldPreview.planHash, []);
    });

    it('still applies an old preview that only held two-decimal values, because its hash is unchanged', async () => {
      const measurement = await seedMeasurement({ dbh: '14.500000' });
      const matchBody = await matchRows([exportedRow(measurement, { dbh: '14.51' })]);
      const oldCodeHash = hashPlan(matchBody.bulkPlan, 'grid');
      expect(oldCodeHash, 'for two-decimal values the old and new hash are the same').toBe(matchBody.bulkPlan.planHash);

      const applyRes = await applyPOST(buildApplyRequest(applyBodyFor(matchBody, { bulkPlanHash: oldCodeHash })));
      expect(applyRes.status).toBe(HTTPResponses.OK);

      expect((await readStored(measurement.coreMeasurementID)).MeasuredDBH).toBe('14.510000');
    });
  });

  describe('grid edits keep their two-decimal precision', () => {
    it('treats typing 12.341 over a stored 12.34 as no change, and 12.346 as a change', async () => {
      const measurement = await seedMeasurement({ dbh: '12.340000' });
      const analyze = (dbh: number) =>
        analyzeEdit(ConnectionManager.getInstance(), config.database, 'measurementssummary', plotID(), censusID(), measurement.coreMeasurementID, {
          MeasuredDBH: dbh
        });

      expect((await analyze(12.341)).fieldChanges, `at ${GRID_DECIMALS} decimals 12.341 is the stored 12.34`).toEqual([]);
      expect((await analyze(12.346)).fieldChanges.map(change => change.field)).toEqual(['MeasuredDBH']);
      expect(EXPORT_DECIMALS).toBeGreaterThan(GRID_DECIMALS);
    });
  });
});
