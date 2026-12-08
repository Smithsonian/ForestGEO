/**
 * Export -> Revisions round trip (real routes, real database).
 *
 * Builds the CSV with the real Table CSV builder from the rows the real View Data export query returns,
 * parses it with the real Revisions parser and posts it to the real match handler. An unchanged file must
 * come back with nothing to change, nothing new and nothing invalid.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Papa from 'papaparse';
import type { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { cleanupTestMeasurements, insertDirectMeasurements, setupTestDatabase, teardownTestDatabase, type TestData } from '../setup/local-db-setup';
import type { RevisionUploadResponse } from '@/config/revisionuploadtypes';
import type { FileRow } from '@/config/macros/formdetails';
import { HTTPResponses } from '@/config/macros';
import { canonicalizeRevisionRow, normalizeRevisionHeader } from '@/components/uploadsystemhelpers/revisionfileparse';
import { buildMeasurementsFormCsv, buildMeasurementsTableCsv, writeCsv } from '@/components/datagrids/measurementsexportutils';
import { toUnpaginatedExportQuery } from '@/components/datagrids/measurementscommonsutils';
import { buildMeasurementsSummaryPageQueries } from '@/lib/viewdata/measurementssummaryquery';
import { refreshMeasurementsSummaryForScope } from '@/lib/measurementviewrefresh';

process.env.AUTH_SECRET ??= 'test_secret';

const AUTH_USER_EMAIL = 'export-roundtrip-test@example.com';
const TRANSACTION_ID_PREFIX = 'exportrt-tx-';

const sharedState = vi.hoisted(() => ({
  connection: null as Connection | null,
  activeTransactionID: null as string | null,
  transactionCounter: 0
}));

vi.mock('@/auth', () => ({
  auth: vi.fn(async () => ({
    user: {
      email: AUTH_USER_EMAIL,
      userStatus: 'global',
      sites: []
    }
  }))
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
      if (transactionID !== sharedState.activeTransactionID) {
        throw new Error('ConnectionManager mock: commit transactionID mismatch');
      }
      await sharedState.connection.commit();
      sharedState.activeTransactionID = null;
    },
    rollbackTransaction: async (transactionID: string) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (transactionID !== sharedState.activeTransactionID) {
        throw new Error('ConnectionManager mock: rollback transactionID mismatch');
      }
      await sharedState.connection.rollback();
      sharedState.activeTransactionID = null;
    },
    withTransaction: async <T>(fn: (tx: { query: <R = unknown>(sql: string, params?: unknown[]) => Promise<R>; id: string }) => Promise<T>) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      await sharedState.connection.beginTransaction();
      sharedState.transactionCounter += 1;
      const txID = `${TRANSACTION_ID_PREFIX}${sharedState.transactionCounter}`;
      sharedState.activeTransactionID = txID;
      const tx = {
        query: async <R = unknown>(sql: string, params?: unknown[]): Promise<R> => {
          const [rows] = await sharedState.connection!.query(sql, (params as unknown[]) ?? []);
          return rows as R;
        },
        id: txID
      };
      try {
        const result = await fn(tx);
        await sharedState.connection.commit();
        sharedState.activeTransactionID = null;
        return result;
      } catch (err) {
        await sharedState.connection.rollback();
        sharedState.activeTransactionID = null;
        throw err;
      }
    },
    acquireApplicationLock: async (lockName: string, _transactionID: string, timeoutMs: number) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      const timeoutSeconds = Math.ceil(timeoutMs / 1000);
      const [rows] = (await sharedState.connection.query('SELECT GET_LOCK(?, ?) AS acquired', [lockName, timeoutSeconds])) as unknown as [
        RowDataPacket[],
        unknown
      ];
      return rows?.[0]?.acquired === 1;
    },
    releaseApplicationLock: async (lockName: string) => {
      if (!sharedState.connection) return;
      await sharedState.connection.query('SELECT RELEASE_LOCK(?) AS released', [lockName]);
    },
    cleanupStaleTransactions: async () => undefined,
    closeConnection: async () => undefined
  };
  return { default: { getInstance: () => manager } };
});

vi.mock('@/ailogger', () => ({
  default: {
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined
  }
}));

// Route handlers — imported after vi.mock so the mocked modules are wired in.
import { POST as matchPOST } from '@/app/api/revisionupload/route';
import ConnectionManager from '@/lib/db/connectionmanager';

const ALL_VISIBLE = ['errors', 'valid', 'pending'] as const;
const ALL_TREE_STEM_STATES = ['old tree', 'multi stem', 'new recruit'] as const;
const EXPORT_PAGE_SIZE = 1000;
const FIRST_PAGE = 0;
const BLANK_STEM_ID_REASON = 'missing stemid';
const ONLY_FAILED_MEASUREMENTS_REASON = 'stem exists but all measurements are inactive/failed';

const LINKED_ROWS = [
  { treeTag: 'LNK1', stemTag: '1', dbh: 10.5, hom: 1.3, date: '2024-01-15', x: 1.5, y: 2.5 },
  { treeTag: 'LNK2', stemTag: '1', dbh: 22.25, hom: 1.3, date: '2024-01-16', x: 3.5, y: 4.5 }
];

interface FailedRowSeed {
  tag: string | null;
  stemTag: string | null;
  speciesCode: string | null;
  quadrat: string | null;
  x: number | null;
  y: number | null;
  dbh: number | null;
  hom: number | null;
  date: string | null;
  description: string | null;
  plotX?: number | null;
  plotY?: number | null;
}

const FAILED_WITH_EVERYTHING: FailedRowSeed = {
  tag: 'FAIL1',
  stemTag: '1',
  speciesCode: 'ACERRU',
  quadrat: 'Q01',
  x: 1.5,
  y: 2.5,
  dbh: 13.5,
  hom: 1.3,
  date: '2024-02-01',
  description: 'failed, with "quotes"'
};
const FAILED_WITHOUT_TAG: FailedRowSeed = { ...FAILED_WITH_EVERYTHING, tag: null, stemTag: '2', description: null };
const FAILED_SHARING_LINKED_TAG: FailedRowSeed = { ...FAILED_WITH_EVERYTHING, tag: 'LNK1', stemTag: '1', dbh: 99, description: null };
const FAILED_WITH_PLOT_COORDINATES: FailedRowSeed = { ...FAILED_WITH_EVERYTHING, plotX: 10, plotY: 20 };
const FAILED_TAG_STEM_DBH_ONLY: FailedRowSeed = {
  tag: 'PART1',
  stemTag: '1',
  speciesCode: null,
  quadrat: null,
  x: null,
  y: null,
  dbh: 7.5,
  hom: null,
  date: null,
  description: null
};

describe('Table CSV round trip through Revisions (integration, real routes)', () => {
  let connection: Connection;
  let testData: TestData;
  let config: { database: string };

  beforeAll(async () => {
    const setup = await setupTestDatabase();
    connection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    sharedState.connection = connection;
  }, 90000);

  afterAll(async () => {
    sharedState.connection = null;
    sharedState.activeTransactionID = null;
    await teardownTestDatabase(connection, config);
  });

  beforeEach(async () => {
    sharedState.activeTransactionID = null;
    await connection.query('ROLLBACK');
    await connection.query('SELECT RELEASE_ALL_LOCKS()');
    await cleanupTestMeasurements(connection, testData);
    await connection.query('DELETE FROM measurementssummary');
  });

  const plotID = () => testData.plots[0].plotID;
  const censusID = () => testData.census[0].censusID;
  const plotCensusNumber = () => testData.census[0].plotCensusNumber;

  async function seedLinkedRows(): Promise<number[]> {
    const { coreMeasurementIDs } = await insertDirectMeasurements(
      connection,
      testData,
      censusID(),
      LINKED_ROWS.map(row => ({ ...row, speciesCode: 'ACERRU', quadratName: 'Q01' }))
    );
    return coreMeasurementIDs;
  }

  async function seedFailedRow(seed: FailedRowSeed): Promise<number> {
    const [result] = await connection.query<ResultSetHeader>(
      `INSERT INTO coremeasurements
         (StemGUID, CensusID, MeasuredDBH, MeasuredHOM, MeasurementDate, Description,
          RawTreeTag, RawStemTag, RawSpCode, RawQuadrat, RawX, RawY, RawPlotX, RawPlotY, IsActive)
       VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [
        censusID(),
        seed.dbh,
        seed.hom,
        seed.date,
        seed.description,
        seed.tag,
        seed.stemTag,
        seed.speciesCode,
        seed.quadrat,
        seed.x,
        seed.y,
        seed.plotX ?? null,
        seed.plotY ?? null
      ]
    );
    return result.insertId;
  }

  async function exportedSummaryRows(): Promise<Record<string, unknown>[]> {
    await refreshMeasurementsSummaryForScope(ConnectionManager.getInstance(), config.database, plotID(), censusID());
    const { exportQuery } = buildMeasurementsSummaryPageQueries({
      schema: config.database,
      columns: [],
      filterModel: { items: [], quickFilterValues: [], visible: [...ALL_VISIBLE], tss: [...ALL_TREE_STEM_STATES] },
      sortModel: [],
      plotID: plotID(),
      plotCensusNumber: plotCensusNumber(),
      page: FIRST_PAGE,
      pageSize: EXPORT_PAGE_SIZE
    });
    const [rows] = await connection.query<RowDataPacket[]>(toUnpaginatedExportQuery(exportQuery));
    return JSON.parse(JSON.stringify(rows)) as Record<string, unknown>[];
  }

  function parseLikeRevisionsUpload(csv: string): FileRow[] {
    const parsed = Papa.parse<FileRow>(csv, { header: true, skipEmptyLines: true, transformHeader: normalizeRevisionHeader });
    expect(parsed.errors, 'the exported CSV must parse without errors').toEqual([]);
    return parsed.data.map(canonicalizeRevisionRow);
  }

  async function matchFiles(files: { fileName: string; rows: FileRow[] }[]): Promise<RevisionUploadResponse> {
    const response = await matchPOST(
      new Request('http://localhost/api/revisionupload', {
        method: 'POST',
        body: JSON.stringify({ files, plotID: plotID(), censusID: censusID(), schema: config.database })
      }) as never
    );
    const body = await response.json();
    expect(response.status, `match route answered ${JSON.stringify(body).slice(0, 400)}`).toBe(HTTPResponses.OK);
    return body as RevisionUploadResponse;
  }

  const matchRows = (rows: FileRow[]) => matchFiles([{ fileName: 'revision-upload.csv', rows }]);

  type ExportFormat = 'table' | 'form';
  const buildCsv = (format: ExportFormat, rows: Record<string, unknown>[]) =>
    format === 'form' ? buildMeasurementsFormCsv(rows, {}) : buildMeasurementsTableCsv(rows, {});

  async function roundTripCsv(format: ExportFormat, keepRow: (row: Record<string, unknown>) => boolean = () => true) {
    const exported = (await exportedSummaryRows()).filter(keepRow);
    const csv = buildCsv(format, exported);
    const rows = parseLikeRevisionsUpload(csv);
    const body = await matchRows(rows);
    console.log(
      '[round trip]',
      JSON.stringify({ csvLines: csv.split('\n').length - 1, counts: body.counts, invalid: body.invalidRows.map(row => [row.csvIndex, row.reason]) })
    );
    return { csv, rows, body };
  }

  const roundTripTableCsv = (keepRow?: (row: Record<string, unknown>) => boolean) => roundTripCsv('table', keepRow);

  const changedRows = (body: RevisionUploadResponse) => body.matchedRows.filter(row => Object.keys(row.changes).length > 0);

  it('returns an unchanged export of linked and failed rows as nothing changed, nothing new and nothing invalid', async () => {
    await seedLinkedRows();
    await seedFailedRow(FAILED_WITH_EVERYTHING);
    await seedFailedRow(FAILED_WITHOUT_TAG);
    const { body, rows } = await roundTripTableCsv();

    expect(rows).toHaveLength(LINKED_ROWS.length + 2);
    expect(body.invalidRows.map(row => row.reason)).toEqual([]);
    expect(changedRows(body)).toEqual([]);
    expect(body.newRows).toEqual([]);
    expect(body.matchedRows).toHaveLength(LINKED_ROWS.length);
    expect(body.unchangedFailedRows).toHaveLength(2);
    expect(body.counts).toMatchObject({ matched: LINKED_ROWS.length, matchedWithChanges: 0, new: 0, invalid: 0, unchangedFailed: 2, total: rows.length });
  });

  it('does not propose changes to a linked measurement when a failed-only export shares its tag and stem tag', async () => {
    await seedLinkedRows();
    const failedCoreMeasurementID = await seedFailedRow(FAILED_SHARING_LINKED_TAG);
    const { body } = await roundTripTableCsv(row => row.StemGUID === null);

    expect(body.invalidRows.map(row => row.reason)).toEqual([]);
    expect(body.matchedRows).toEqual([]);
    expect(body.unchangedFailedRows.map(row => row.coreMeasurementID)).toEqual([failedCoreMeasurementID]);
    expect(body.counts).toMatchObject({ matched: 0, matchedWithChanges: 0, new: 0, invalid: 0, unchangedFailed: 1, total: 1 });
  });

  it('keeps a failed row that was edited by a thousandth of DBH out of the unchanged list', async () => {
    await seedLinkedRows();
    await seedFailedRow(FAILED_WITH_EVERYTHING);
    const exported = await exportedSummaryRows();
    const editedExport = exported.map(row => (row.TreeTag === FAILED_WITH_EVERYTHING.tag ? { ...row, MeasuredDBH: '13.501' } : row));
    const body = await matchRows(parseLikeRevisionsUpload(buildMeasurementsTableCsv(editedExport, {})));

    expect(body.unchangedFailedRows).toEqual([]);
    expect(body.invalidRows.map(row => row.reason)).toEqual([BLANK_STEM_ID_REASON]);
    expect(body.counts).toMatchObject({ matched: LINKED_ROWS.length, invalid: 1, unchangedFailed: 0 });
  });

  it('keeps a failed row whose StemPlotY was corrected out of the unchanged list, and still counts it unchanged when it was not', async () => {
    const CORRECTED_PLOT_Y = 21;
    await seedLinkedRows();
    const failedID = await seedFailedRow(FAILED_WITH_PLOT_COORDINATES);
    const exported = await exportedSummaryRows();
    const failedExport = exported.find(row => row.StemGUID === null);
    expect(Number(failedExport?.StemPlotY), 'the export must carry the stored plot Y for this test to mean anything').toBe(FAILED_WITH_PLOT_COORDINATES.plotY);

    const untouched = await matchRows(parseLikeRevisionsUpload(buildMeasurementsTableCsv(exported, {})));
    expect(untouched.unchangedFailedRows.map(row => row.coreMeasurementID)).toEqual([failedID]);

    const corrected = exported.map(row => (row.StemGUID === null ? { ...row, StemPlotY: CORRECTED_PLOT_Y } : row));
    const body = await matchRows(parseLikeRevisionsUpload(buildMeasurementsTableCsv(corrected, {})));
    expect(body.unchangedFailedRows).toEqual([]);
    expect(body.invalidRows.map(row => row.reason)).toEqual([BLANK_STEM_ID_REASON]);
  });

  it('lets a Form CSV row that names a measurementID be accounted for only by that failed row', async () => {
    const DBH_OF_OTHER_FAILED_ROW = 14.5;
    await seedLinkedRows();
    const firstID = await seedFailedRow(FAILED_WITH_EVERYTHING);
    const otherID = await seedFailedRow({ ...FAILED_WITH_EVERYTHING, dbh: DBH_OF_OTHER_FAILED_ROW });
    const exported = await exportedSummaryRows();
    const onlyFirst = exported.filter(row => row.CoreMeasurementID === firstID).map(row => ({ ...row, MeasuredDBH: DBH_OF_OTHER_FAILED_ROW }));
    expect(onlyFirst).toHaveLength(1);

    const body = await matchRows(parseLikeRevisionsUpload(buildMeasurementsFormCsv(onlyFirst, {})));
    console.log('[measurementid scope]', JSON.stringify({ firstID, otherID, unchanged: body.unchangedFailedRows.map(row => row.coreMeasurementID) }));
    expect(body.unchangedFailedRows).toEqual([]);
    expect(body.invalidRows.map(row => row.reason)).toEqual([ONLY_FAILED_MEASUREMENTS_REASON]);
  });

  it('lets one stored failed row account for only one copy even when the two files carry different coordinate headers', async () => {
    await seedLinkedRows();
    const failedID = await seedFailedRow(FAILED_WITH_PLOT_COORDINATES);
    const failedOnly = (await exportedSummaryRows()).filter(row => row.StemGUID === null);
    const tableCopy = parseLikeRevisionsUpload(buildMeasurementsTableCsv(failedOnly, {}));
    const formCopy = parseLikeRevisionsUpload(buildMeasurementsFormCsv(failedOnly, {}));
    expect(Object.keys(tableCopy[0])).toContain('stemplotx');
    expect(Object.keys(formCopy[0])).toContain('px');

    const body = await matchFiles([
      { fileName: 'table.csv', rows: tableCopy },
      { fileName: 'form.csv', rows: formCopy }
    ]);
    expect(body.unchangedFailedRows.map(row => row.coreMeasurementID)).toEqual([failedID]);
    expect(body.invalidRows.map(row => row.reason)).toEqual([ONLY_FAILED_MEASUREMENTS_REASON]);
    expect(body.counts).toMatchObject({ unchangedFailed: 1, invalid: 1 });
  });

  it('still rejects a genuinely new row that has a blank stem id', async () => {
    await seedLinkedRows();
    await seedFailedRow(FAILED_WITH_EVERYTHING);
    const exported = await exportedSummaryRows();
    const newRow = { ...exported.find(row => row.TreeTag === FAILED_WITH_EVERYTHING.tag)!, TreeTag: 'BRANDNEW', StemTag: '1' };
    const body = await matchRows(parseLikeRevisionsUpload(buildMeasurementsTableCsv([...exported, newRow], {})));

    expect(body.invalidRows.map(row => row.reason)).toEqual([BLANK_STEM_ID_REASON]);
    expect(body.unchangedFailedRows).toHaveLength(1);
    expect(body.counts).toMatchObject({ invalid: 1, unchangedFailed: 1, total: LINKED_ROWS.length + 2 });
  });

  it('does not treat a literal 0 stem id as a blank one', async () => {
    await seedLinkedRows();
    await seedFailedRow(FAILED_WITH_EVERYTHING);
    const zeroStemRows = parseLikeRevisionsUpload(buildMeasurementsTableCsv(await exportedSummaryRows(), {})).map(row =>
      row.tag === FAILED_WITH_EVERYTHING.tag ? { ...row, stemid: '0' } : row
    );
    const body = await matchRows(zeroStemRows);

    expect(body.unchangedFailedRows).toEqual([]);
    expect(body.invalidRows.map(row => row.reason)).toEqual(['invalid stemid "0"']);
  });

  it('never matches a partial file to a failed row that has values the file leaves out', async () => {
    await seedLinkedRows();
    await seedFailedRow(FAILED_WITH_EVERYTHING);
    await seedFailedRow(FAILED_TAG_STEM_DBH_ONLY);
    const partialCsv = writeCsv(
      ['StemGUID', 'TreeTag', 'StemTag', 'MeasuredDBH'],
      [
        ['NULL', FAILED_WITH_EVERYTHING.tag, FAILED_WITH_EVERYTHING.stemTag, FAILED_WITH_EVERYTHING.dbh],
        ['NULL', FAILED_TAG_STEM_DBH_ONLY.tag, FAILED_TAG_STEM_DBH_ONLY.stemTag, FAILED_TAG_STEM_DBH_ONLY.dbh]
      ]
    );
    const body = await matchRows(parseLikeRevisionsUpload(partialCsv));

    expect(body.invalidRows.map(row => [row.csvRow.tag, row.reason])).toContainEqual([FAILED_WITH_EVERYTHING.tag, ONLY_FAILED_MEASUREMENTS_REASON]);
    expect(body.unchangedFailedRows.map(row => row.csvRow.tag)).toEqual([FAILED_TAG_STEM_DBH_ONLY.tag]);
  });

  it('counts two identical failed rows as two unchanged rows and a third identical row as invalid', async () => {
    await seedLinkedRows();
    const firstID = await seedFailedRow(FAILED_WITH_EVERYTHING);
    const secondID = await seedFailedRow(FAILED_WITH_EVERYTHING);
    const exported = await exportedSummaryRows();
    const failedExport = exported.filter(row => row.StemGUID === null);
    expect(failedExport).toHaveLength(2);

    const twoRows = await matchRows(parseLikeRevisionsUpload(buildMeasurementsTableCsv(exported, {})));
    expect(twoRows.unchangedFailedRows.map(row => row.coreMeasurementID).sort()).toEqual([firstID, secondID].sort());
    expect(twoRows.invalidRows).toEqual([]);

    const threeRows = await matchRows(parseLikeRevisionsUpload(buildMeasurementsTableCsv([...exported, failedExport[0]], {})));
    expect(threeRows.unchangedFailedRows).toHaveLength(2);
    expect(threeRows.invalidRows.map(row => row.reason)).toEqual([BLANK_STEM_ID_REASON]);
  });

  it('leaves a file without a stem id column exactly as it was: a failed row is not reported as unchanged', async () => {
    await seedLinkedRows();
    await seedFailedRow(FAILED_WITH_EVERYTHING);
    const rows = parseLikeRevisionsUpload(buildMeasurementsTableCsv(await exportedSummaryRows(), {})).map(({ stemid: _stemid, ...rest }) => rest as FileRow);
    const body = await matchRows(rows);

    expect(body.unchangedFailedRows).toEqual([]);
    expect(body.invalidRows.map(row => row.csvRow.tag)).toEqual([FAILED_WITH_EVERYTHING.tag]);
  });

  describe.each<ExportFormat>(['table', 'form'])('%s export of every row View Data holds', format => {
    const MULTI_CODE_TREE_TAG = 'MULTI1';
    const AWKWARD_COMMENT = 'She said "hello", then\nleft';
    const EDITED_TREE_TAG = 'LNK1';
    const DBH_INCREASE = 1;

    async function seedRealisticCensus() {
      const linkedIDs = await seedLinkedRows();
      await connection.query('UPDATE coremeasurements SET Description = ? WHERE CoreMeasurementID = ?', [AWKWARD_COMMENT, linkedIDs[1]]);
      const { coreMeasurementIDs } = await insertDirectMeasurements(connection, testData, censusID(), [
        {
          treeTag: MULTI_CODE_TREE_TAG,
          stemTag: '1',
          speciesCode: 'ACERRU',
          quadratName: 'Q02',
          x: 25.5,
          y: 5.5,
          dbh: 31.75,
          hom: 1.3,
          date: '2024-03-03',
          codes: 'A;B'
        }
      ]);
      await connection.query('UPDATE coremeasurements SET RawCodes = ? WHERE CoreMeasurementID = ?', ['A; B', coreMeasurementIDs[0]]);
      await seedFailedRow(FAILED_WITH_EVERYTHING);
      await seedFailedRow(FAILED_WITH_EVERYTHING);
      await seedFailedRow(FAILED_WITHOUT_TAG);
      return { linkedIDs, multiCodeID: coreMeasurementIDs[0] };
    }

    const SEEDED_ROW_COUNT = LINKED_ROWS.length + 1 + 3;

    it('exports every row the grid query matches, including the failed ones and rows without tree-stem state', async () => {
      await seedRealisticCensus();
      const { rows } = await roundTripCsv(format);

      expect(rows).toHaveLength(SEEDED_ROW_COUNT);
    });

    it('re-uploads unchanged as 0 changed, 0 new and 0 invalid', async () => {
      await seedRealisticCensus();
      const { body, rows } = await roundTripCsv(format);

      expect(body.invalidRows.map(row => row.reason)).toEqual([]);
      expect(changedRows(body)).toEqual([]);
      expect(body.newRows).toEqual([]);
      expect(body.counts).toMatchObject({ matchedWithChanges: 0, new: 0, invalid: 0, unchangedFailed: 3, total: rows.length });
      expect(body.matchedRows).toHaveLength(LINKED_ROWS.length + 1);
    });

    it('keeps the comment with quotes, a comma and a line break exactly', async () => {
      await seedRealisticCensus();
      const { rows } = await roundTripCsv(format);

      expect(rows.map(row => row.comments)).toContain(AWKWARD_COMMENT);
    });

    it('proposes exactly one change after one DBH is raised by 1.0', async () => {
      await seedRealisticCensus();
      const { rows } = await roundTripCsv(format);
      const editedRow = rows.find(row => row.tag === EDITED_TREE_TAG)!;
      const originalDBH = Number(editedRow.dbh);
      const editedRows = rows.map(row => (row === editedRow ? { ...row, dbh: String(originalDBH + DBH_INCREASE) } : row));
      const body = await matchRows(editedRows);

      console.log('[edited round trip]', JSON.stringify({ format, counts: body.counts, changes: changedRows(body).map(row => row.changes) }));
      expect(changedRows(body)).toHaveLength(1);
      const dbhChange = changedRows(body)[0].changes;
      expect(Object.keys(dbhChange)).toEqual(['dbh']);
      expect(Number(dbhChange.dbh.from)).toBe(originalDBH);
      expect(Number(dbhChange.dbh.to)).toBe(originalDBH + DBH_INCREASE);
      expect(body.counts).toMatchObject({ matchedWithChanges: 1, new: 0, invalid: 0, unchangedFailed: 3 });
    });
  });
});
