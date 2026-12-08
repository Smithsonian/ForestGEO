/**
 * A stem that one census missed is still the same stem when a later census records it again.
 * Mpala census 2 stopped part-way through the plot, so 137,435 census 3 stems were labelled
 * "new recruit" although census 1 had them. Run it alone:
 *   cd frontend && npm run test:integration -- stem-identity-lookback
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import {
  createAdditionalCensus,
  insertTestMeasurements,
  runBulkIngestion,
  setupTestDatabase,
  teardownTestDatabase,
  type TestData
} from '@/tests/setup/local-db-setup';
import { computeTreeStemState, resolveMeasurementSummaryStem } from '@/config/editplan/writers/resolvers-mutating';
import type ConnectionManager from '@/lib/db/connectionmanager';

const OLD_TREE = 'old tree';
const MULTI_STEM = 'multi stem';
const NEW_RECRUIT = 'new recruit';
const SETUP_TIMEOUT_MS = 120000;

interface StemRow extends RowDataPacket {
  StemGUID: number;
  StemCrossID: number | null;
  PublishedStemID: number | null;
  state: string | null;
}

interface SeedRow {
  treeTag: string;
  stemTag: string;
  species?: number;
  quadrat?: number;
  publishedStemID?: number;
}

describe('stem identity looks back past a census that missed the stem', () => {
  let connection: Connection;
  let testData: TestData;
  let config: Awaited<ReturnType<typeof setupTestDatabase>>['config'];
  let firstCensusID: number;
  let secondCensusID: number;
  let thirdCensusID: number;
  let uploadCount = 0;

  async function upload(censusID: number, date: string, rows: SeedRow[]) {
    uploadCount += 1;
    const fileID = `lookback_${uploadCount}.csv`;
    const batchID = `lookback_${uploadCount}`;
    await insertTestMeasurements(
      connection,
      testData,
      rows.map((row, index) => ({
        treeTag: row.treeTag,
        stemTag: row.stemTag,
        speciesCode: testData.species[row.species ?? 0].SpeciesCode,
        quadratName: testData.quadrats[row.quadrat ?? 0].QuadratName,
        x: index + 1,
        y: index + 1,
        dbh: 50,
        hom: 1.3,
        date,
        publishedStemID: row.publishedStemID
      })),
      { fileID, batchID, censusID }
    );
    await runBulkIngestion(connection, fileID, batchID);
  }

  async function readStem(censusID: number, treeTag: string, stemTag: string): Promise<StemRow> {
    const [rows] = await connection.query<StemRow[]>(
      `SELECT s.StemGUID, s.StemCrossID, s.PublishedStemID, JSON_UNQUOTE(JSON_EXTRACT(cm.UserDefinedFields, '$.treestemstate')) AS state
       FROM stems s
       JOIN trees t ON t.TreeID = s.TreeID
       JOIN coremeasurements cm ON cm.StemGUID = s.StemGUID
       WHERE s.CensusID = ? AND t.TreeTag = ? AND s.StemTag = ?`,
      [censusID, treeTag, stemTag]
    );
    expect(rows, `census ${censusID} should hold exactly one measured stem ${treeTag}/${stemTag}`).toHaveLength(1);
    return rows[0];
  }

  beforeAll(async () => {
    const setup = await setupTestDatabase();
    connection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    firstCensusID = testData.census[0].censusID;
    secondCensusID = (await createAdditionalCensus(connection, testData, { plotCensusNumber: 2, startDate: '2027-01-01', endDate: '2027-12-31' })).censusID;
    thirdCensusID = (await createAdditionalCensus(connection, testData, { plotCensusNumber: 3, startDate: '2028-01-01', endDate: '2028-12-31' })).censusID;

    await upload(firstCensusID, '2026-06-01', [
      { treeTag: 'LB_MISSED', stemTag: '1', publishedStemID: 7001 },
      { treeTag: 'LB_MOVED', stemTag: '1' },
      { treeTag: 'LB_REUSED', stemTag: '1' },
      { treeTag: 'LB_OTHER_PUBLISHED', stemTag: '1', publishedStemID: 7002 },
      { treeTag: 'LB_SEEN', stemTag: '1' },
      { treeTag: 'LB_SEEN', stemTag: '2' },
      { treeTag: 'LB_EDITED', stemTag: '1', publishedStemID: 7004 }
    ]);
    await upload(secondCensusID, '2027-06-01', [{ treeTag: 'LB_SEEN', stemTag: '1' }]);
    await upload(thirdCensusID, '2028-06-01', [
      { treeTag: 'LB_MISSED', stemTag: '1' },
      { treeTag: 'LB_MISSED', stemTag: '2' },
      { treeTag: 'LB_MOVED', stemTag: '1', quadrat: 1 },
      { treeTag: 'LB_REUSED', stemTag: '1', species: 1, quadrat: 1 },
      { treeTag: 'LB_SEEN', stemTag: '1' },
      { treeTag: 'LB_SEEN', stemTag: '2' },
      { treeTag: 'LB_NEW', stemTag: '1' },
      { treeTag: 'LB_OTHER_PUBLISHED', stemTag: '1', publishedStemID: 7003 }
    ]);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await teardownTestDatabase(connection, config);
  });

  it('labels a stem the previous census missed as an old tree and keeps its identity', async () => {
    const original = await readStem(firstCensusID, 'LB_MISSED', '1');
    const returned = await readStem(thirdCensusID, 'LB_MISSED', '1');
    expect(returned.state).toBe(OLD_TREE);
    expect(returned.StemCrossID, 'the census 3 stem should carry the census 1 ID').toBe(original.StemCrossID);
    expect(returned.PublishedStemID).toBe(7001);
  });

  it('labels a new stem on a tree the previous census missed as a multi stem with its own ID', async () => {
    const added = await readStem(thirdCensusID, 'LB_MISSED', '2');
    expect(added.state).toBe(MULTI_STEM);
    expect(added.StemCrossID).toBe(added.StemGUID);
  });

  it('keeps the identity of a stem whose tree was in the previous census but the stem was not', async () => {
    const original = await readStem(firstCensusID, 'LB_SEEN', '2');
    const returned = await readStem(thirdCensusID, 'LB_SEEN', '2');
    expect(returned.state).toBe(OLD_TREE);
    expect(returned.StemCrossID).toBe(original.StemCrossID);
  });

  it('accepts and links a missed stem recorded in another quadrat, instead of rejecting it as a quadrat mismatch', async () => {
    const original = await readStem(firstCensusID, 'LB_MOVED', '1');
    const returned = await readStem(thirdCensusID, 'LB_MOVED', '1');
    expect(returned.state).toBe(OLD_TREE);
    expect(returned.StemCrossID).toBe(original.StemCrossID);
  });

  it('does not join identities when both the species and the quadrat differ, because the tag was probably reused', async () => {
    const reused = await readStem(thirdCensusID, 'LB_REUSED', '1');
    expect(reused.StemCrossID).toBe(reused.StemGUID);
  });

  it('accepts a row whose uploaded PublishedStemID differs from the older census, as a separate stem', async () => {
    const separate = await readStem(thirdCensusID, 'LB_OTHER_PUBLISHED', '1');
    expect(separate.PublishedStemID).toBe(7003);
    expect(separate.StemCrossID).toBe(separate.StemGUID);
  });

  it('still links through the previous census, and still calls an unknown tag a new recruit', async () => {
    const original = await readStem(firstCensusID, 'LB_SEEN', '1');
    const seen = await readStem(thirdCensusID, 'LB_SEEN', '1');
    expect(seen.state).toBe(OLD_TREE);
    expect(seen.StemCrossID).toBe(original.StemCrossID);

    const recruit = await readStem(thirdCensusID, 'LB_NEW', '1');
    expect(recruit.state).toBe(NEW_RECRUIT);
    expect(recruit.StemCrossID).toBe(recruit.StemGUID);
  });

  describe('when an edit in the app creates the stem', () => {
    const editConnection = {
      executeQuery: async (sql: string, params: unknown[] = []) => (await connection.query(sql, params))[0]
    } as unknown as ConnectionManager;

    async function createStemByEdit(
      treeTag: string,
      stemTag: string,
      { speciesIndex = 0, quadratIndex = 0, rawPublishedStemID = null as number | null } = {}
    ): Promise<RowDataPacket> {
      const [tree] = await connection.query<ResultSetHeader>(
        'INSERT INTO trees (TreeTag, SpeciesID, CensusID, IsActive) SELECT ?, SpeciesID, ?, 1 FROM species WHERE SpeciesCode = ?',
        [treeTag, thirdCensusID, testData.species[speciesIndex].SpeciesCode]
      );
      const [quadrats] = await connection.query<RowDataPacket[]>('SELECT QuadratID FROM quadrats WHERE QuadratName = ?', [
        testData.quadrats[quadratIndex].QuadratName
      ]);
      const stemGUID = await resolveMeasurementSummaryStem(editConnection, config.database, {
        TreeID: tree.insertId,
        TreeTag: treeTag,
        CensusID: thirdCensusID,
        StemTag: stemTag,
        QuadratID: quadrats[0].QuadratID,
        StemLocalX: 1,
        StemLocalY: 1,
        RawPublishedStemID: rawPublishedStemID
      });
      const [stems] = await connection.query<RowDataPacket[]>('SELECT StemGUID, StemCrossID, PublishedStemID FROM stems WHERE StemGUID = ?', [stemGUID]);
      await connection.query('DELETE FROM stems WHERE StemGUID = ?', [stemGUID]);
      await connection.query('DELETE FROM trees WHERE TreeID = ?', [tree.insertId]);
      return stems[0];
    }

    it('gives it the identity of the same tags in an older census', async () => {
      const original = await readStem(firstCensusID, 'LB_EDITED', '1');
      const created = await createStemByEdit('LB_EDITED', '1');
      expect(created.StemCrossID).toBe(original.StemCrossID);
      expect(created.PublishedStemID).toBe(7004);
    });

    it('gives it its own ID when no earlier census has the tags, or when the tag was probably reused', async () => {
      const unknownTag = await createStemByEdit('LB_EDIT_NEW', '1');
      expect(unknownTag.StemCrossID).toBe(unknownTag.StemGUID);

      const reusedTag = await createStemByEdit('LB_EDITED', '1', { speciesIndex: 1, quadratIndex: 1 });
      expect(reusedTag.StemCrossID).toBe(reusedTag.StemGUID);
    });

    it('gives it its own ID when the uploaded row named another PublishedStemID, or another stem of this census has the identity', async () => {
      const otherPublished = await createStemByEdit('LB_EDITED', '1', { rawPublishedStemID: 7005 });
      expect(otherPublished.StemCrossID).toBe(otherPublished.StemGUID);
      expect(otherPublished.PublishedStemID).toBeNull();

      const alreadyTaken = await createStemByEdit('LB_SEEN', '1', { speciesIndex: 1 });
      expect(alreadyTaken.StemCrossID).toBe(alreadyTaken.StemGUID);
    });

    it.each([
      ['LB_EDITED', '1', OLD_TREE],
      ['LB_EDITED', '2', MULTI_STEM],
      ['LB_SEEN', '1', OLD_TREE],
      ['LB_EDIT_NEW', '1', NEW_RECRUIT]
    ])('labels %s/%s as "%s", like an upload would', async (treeTag, stemTag, expected) => {
      const plotID = testData.plots[0].plotID;
      expect(await computeTreeStemState(editConnection, config.database, treeTag, stemTag, thirdCensusID, plotID)).toBe(expected);
    });
  });
});
