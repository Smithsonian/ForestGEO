/**
 * Regression: deleting a species or quadrat must not silently delete its measurements.
 *
 * species -> trees -> stems -> coremeasurements and quadrats -> stems -> coremeasurements are all
 * ON DELETE CASCADE, so the handler's ER_ROW_IS_REFERENCED_2 branch never fires for them: before the
 * guard, one confirmed grid delete removed every measurement ever recorded for the row.
 *
 * These tests drive the PRODUCTION fixeddata DELETE route (real authz wrapper, real mapper, real
 * coreapifunctions DELETE, real withTransaction) against local MySQL, for the three ways the grids
 * delete these rows: dataType `alltaxonomiesview` (species), `species`, and `quadrats`.
 *
 * The rule under test: refuse with 409 and a count when ANY measurement (any census, active or not)
 * hangs off the row; allow the delete when only measurement-less trees/stems are left behind by
 * Clean Re-Uploads.
 *
 * SAFETY: the suite HARD-FAILS before any write if the ConnectionManager pool host is not local.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectionManager from '@/lib/db/connectionmanager';
import { setupTestDatabase, teardownTestDatabase, DEFAULT_TEST_CONFIG, type TestDatabaseConfig } from '../setup/local-db-setup';
import { HTTPResponses } from '@/config/macros';
import type { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { countMeasurementsLinkedTo, MeasurementOwnerKind } from '@/lib/census/linkedmeasurements';

vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/app/actions/cookiemanager', () => ({
  getCookie: vi.fn(),
  getCookieOrDefault: vi.fn(),
  submitCookie: vi.fn(),
  deleteCookie: vi.fn()
}));

import { auth } from '@/auth';
import { getCookie } from '@/app/actions/cookiemanager';
import { DELETE } from '@/app/api/fixeddata/[dataType]/[[...slugs]]/route';
import { NextRequest } from 'next/server';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'] as const;
const LOG_PREFIX = '[reference-data-delete-linked-measurements]';

const TEST_USER_EMAIL = 'reference-data-delete@forestgeo.test';
const FIRST_CENSUS_NUMBER = 1;
const SECOND_CENSUS_NUMBER = 2;
const SECOND_CENSUS_START = '2025-01-01';
const SECOND_CENSUS_END = '2025-12-31';

const LOCK_WAIT_TIMEOUT_SECONDS = 1;
const LOCK_WAIT_TIMEOUT_ERROR_CODE = 'ER_LOCK_WAIT_TIMEOUT';
const MEASUREMENT_DATE_FOR_BLOCKED_INSERT = '2024-07-01';

const ACTIVE = 1;
const INACTIVE = 0;

const GRID_DELETE_TARGETS = {
  alltaxonomiesview: { dataType: 'alltaxonomiesview', gridID: 'speciesID', kind: 'species' },
  species: { dataType: 'species', gridID: 'speciesID', kind: 'species' },
  quadrats: { dataType: 'quadrats', gridID: 'quadratID', kind: 'quadrat' }
} as const;
type GridDeleteTarget = (typeof GRID_DELETE_TARGETS)[keyof typeof GRID_DELETE_TARGETS];

let setupConnection: Connection | null = null;
let config: TestDatabaseConfig;
let schema: string;
let plotID: number;
let firstCensusID: number;
let secondCensusID: number;
let uniqueSuffix = 0;

const connectionManager = ConnectionManager.getInstance();

interface StemSeed {
  treeActive?: number;
  stemActive?: number;
  measurementActive?: number | null;
  censusID?: number;
}

function memberSession() {
  return { user: { email: TEST_USER_EMAIL, userStatus: 'global', sites: [{ schemaName: schema }], allsites: [{ schemaName: schema }] } };
}

function nextLabel(prefix: string): string {
  uniqueSuffix += 1;
  return `${prefix}${uniqueSuffix}`;
}

async function insertAndReturnID(sql: string, params: unknown[]): Promise<number> {
  const [result] = await setupConnection!.query<ResultSetHeader>(sql, params);
  return result.insertId;
}

async function createSpecies(): Promise<number> {
  const code = nextLabel('DEL');
  return insertAndReturnID(`INSERT INTO \`${schema}\`.species (SpeciesCode, SpeciesName, IDLevel, IsActive) VALUES (?, ?, 'species', 1)`, [
    code,
    `Deletable ${code}`
  ]);
}

async function createQuadrat(): Promise<number> {
  const name = nextLabel('QDEL');
  return insertAndReturnID(
    `INSERT INTO \`${schema}\`.quadrats (PlotID, QuadratName, StartX, StartY, DimensionX, DimensionY, Area, QuadratShape)
     VALUES (?, ?, 0, 0, 20, 20, 400, 'square')`,
    [plotID, name]
  );
}

/** One tree + one stem, and (unless measurementActive is null) one measurement on that stem. Returns the stem and measurement ids. */
async function createTreeWithStem(
  speciesID: number,
  quadratID: number,
  seed: StemSeed = {}
): Promise<{ treeID: number; stemGUID: number; measurementID: number | null }> {
  const { treeActive = ACTIVE, stemActive = ACTIVE, measurementActive = ACTIVE, censusID = firstCensusID } = seed;
  const treeTag = nextLabel('T');
  const treeID = await insertAndReturnID(`INSERT INTO \`${schema}\`.trees (TreeTag, SpeciesID, CensusID, IsActive) VALUES (?, ?, ?, ?)`, [
    treeTag,
    speciesID,
    censusID,
    treeActive
  ]);
  const stemGUID = await insertAndReturnID(
    `INSERT INTO \`${schema}\`.stems (TreeID, QuadratID, CensusID, StemTag, LocalX, LocalY, IsActive) VALUES (?, ?, ?, '1', 1, 1, ?)`,
    [treeID, quadratID, censusID, stemActive]
  );
  if (measurementActive === null) return { treeID, stemGUID, measurementID: null };
  const measurementID = await insertAndReturnID(
    `INSERT INTO \`${schema}\`.coremeasurements (StemGUID, CensusID, MeasuredDBH, MeasuredHOM, MeasurementDate, IsValidated, IsActive)
     VALUES (?, ?, 12.5, 1.3, '2024-06-01', 1, ?)`,
    [stemGUID, censusID, measurementActive]
  );
  return { treeID, stemGUID, measurementID };
}

async function countRows(table: string, column: string, id: number): Promise<number> {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM \`${schema}\`.${table} WHERE ${column} = ?`, [id]);
  return Number(rows[0].total);
}

async function countMeasurementsForStems(stemGUIDs: number[]): Promise<number> {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM \`${schema}\`.coremeasurements WHERE StemGUID IN (?)`, [
    stemGUIDs
  ]);
  return Number(rows[0].total);
}

async function deleteViaGrid(target: GridDeleteTarget, rowID: number): Promise<{ status: number; body: Record<string, unknown> }> {
  const slugs = [schema, target.gridID, '0'];
  const request = new NextRequest(`http://localhost/api/fixeddata/${target.dataType}/${slugs.join('/')}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ newRow: { id: 1, [target.gridID]: rowID } })
  });
  const response = await DELETE(request, { params: Promise.resolve({ dataType: target.dataType, slugs }) });
  const body = (await response.json()) as Record<string, unknown>;
  console.log(`${LOG_PREFIX} DELETE ${target.dataType} ${rowID} -> ${response.status}`, body);
  return { status: response.status, body };
}

async function createOwner(kind: GridDeleteTarget['kind']): Promise<{ ownerID: number; otherOwnerID: number }> {
  return kind === 'species'
    ? { ownerID: await createSpecies(), otherOwnerID: await createQuadrat() }
    : { ownerID: await createQuadrat(), otherOwnerID: await createSpecies() };
}

/** Seeds one stem under the owner row, pairing it with a throwaway row of the other kind. */
async function seedStem(kind: GridDeleteTarget['kind'], ownerID: number, otherOwnerID: number, seed: StemSeed = {}) {
  return kind === 'species' ? createTreeWithStem(ownerID, otherOwnerID, seed) : createTreeWithStem(otherOwnerID, ownerID, seed);
}

async function ownerRowCount(target: GridDeleteTarget, ownerID: number): Promise<number> {
  return target.kind === 'species' ? countRows('species', 'SpeciesID', ownerID) : countRows('quadrats', 'QuadratID', ownerID);
}

function expectRefusalNamingCount(result: { status: number; body: Record<string, unknown> }, measurementCount: number): void {
  expect(result.status, 'a row that still has measurements must be refused with 409').toBe(HTTPResponses.CONFLICT);
  const countPhrase = `used by ${measurementCount} measurement${measurementCount === 1 ? '' : 's'},`;
  expect(result.body.message, 'the grid reads body.message on a failed delete').toEqual(expect.stringContaining(countPhrase));
  expect(result.body.error, 'existing consumers of body.error keep working').toEqual(expect.stringContaining(countPhrase));
}

beforeAll(async () => {
  const host = process.env.AZURE_SQL_SERVER;
  console.log(`${LOG_PREFIX} resolved ConnectionManager host = '${host}'`);
  if (!host || !LOCAL_HOSTS.includes(host as (typeof LOCAL_HOSTS)[number])) {
    throw new Error(`REFUSING TO RUN: ConnectionManager host is '${host}', not local. Aborting to avoid writing to a real database.`);
  }

  const setup = await setupTestDatabase(DEFAULT_TEST_CONFIG);
  setupConnection = setup.connection;
  config = setup.config;
  schema = config.database;

  const [plotRows] = await setupConnection.query<RowDataPacket[]>(`SELECT PlotID FROM \`${schema}\`.plots LIMIT 1`);
  plotID = plotRows[0].PlotID;
  const [censusRows] = await setupConnection.query<RowDataPacket[]>(`SELECT CensusID FROM \`${schema}\`.census WHERE PlotID = ? AND PlotCensusNumber = ?`, [
    plotID,
    FIRST_CENSUS_NUMBER
  ]);
  firstCensusID = censusRows[0].CensusID;
  secondCensusID = await insertAndReturnID(`INSERT INTO \`${schema}\`.census (PlotID, PlotCensusNumber, StartDate, EndDate, IsActive) VALUES (?, ?, ?, ?, 1)`, [
    plotID,
    SECOND_CENSUS_NUMBER,
    SECOND_CENSUS_START,
    SECOND_CENSUS_END
  ]);
}, 90000);

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue(memberSession() as never);
  vi.mocked(getCookie).mockResolvedValue(String(firstCensusID));
});

afterAll(async () => {
  await connectionManager.closeConnection();
  await teardownTestDatabase(setupConnection, config);
});

describe.each(Object.values(GRID_DELETE_TARGETS))('DELETE $dataType refuses to cascade into measurements', target => {
  it('refuses with 409 and counts measurements across censuses, deleting nothing', async () => {
    const { ownerID, otherOwnerID } = await createOwner(target.kind);
    const inFirstCensus = await seedStem(target.kind, ownerID, otherOwnerID, { censusID: firstCensusID });
    const inSecondCensus = await seedStem(target.kind, ownerID, otherOwnerID, { censusID: secondCensusID });
    const stemGUIDs = [inFirstCensus.stemGUID, inSecondCensus.stemGUID];

    const result = await deleteViaGrid(target, ownerID);

    expectRefusalNamingCount(result, 2);
    expect(await ownerRowCount(target, ownerID), 'the owner row must survive').toBe(1);
    expect(await countMeasurementsForStems(stemGUIDs), 'both measurements must survive').toBe(2);
    expect(await countRows('stems', 'StemGUID', inFirstCensus.stemGUID), 'the stem must survive').toBe(1);
  });

  it('counts a measurement that is only inactive on the measurement, the stem or the tree', async () => {
    const { ownerID, otherOwnerID } = await createOwner(target.kind);
    const inactiveMeasurement = await seedStem(target.kind, ownerID, otherOwnerID, { measurementActive: INACTIVE });
    const inactiveStem = await seedStem(target.kind, ownerID, otherOwnerID, { stemActive: INACTIVE });
    const inactiveTree = await seedStem(target.kind, ownerID, otherOwnerID, { treeActive: INACTIVE });
    const stemGUIDs = [inactiveMeasurement.stemGUID, inactiveStem.stemGUID, inactiveTree.stemGUID];

    const result = await deleteViaGrid(target, ownerID);

    expectRefusalNamingCount(result, 3);
    expect(await ownerRowCount(target, ownerID), 'the owner row must survive').toBe(1);
    expect(await countMeasurementsForStems(stemGUIDs), 'all three inactive measurements must survive').toBe(3);
  });

  it('refuses a single measurement with singular wording', async () => {
    const { ownerID, otherOwnerID } = await createOwner(target.kind);
    const only = await seedStem(target.kind, ownerID, otherOwnerID);

    const result = await deleteViaGrid(target, ownerID);

    expectRefusalNamingCount(result, 1);
    expect(await countMeasurementsForStems([only.stemGUID])).toBe(1);
  });

  it('deletes when only leftover trees and stems remain, with no measurements', async () => {
    const { ownerID, otherOwnerID } = await createOwner(target.kind);
    const leftoverFirst = await seedStem(target.kind, ownerID, otherOwnerID, { measurementActive: null });
    const leftoverSecond = await seedStem(target.kind, ownerID, otherOwnerID, { measurementActive: null, censusID: secondCensusID });

    const result = await deleteViaGrid(target, ownerID);

    expect(result.status, 'leftovers without measurements must not block the delete').toBe(HTTPResponses.OK);
    expect(await ownerRowCount(target, ownerID), 'the owner row must be gone').toBe(0);
    expect(await countRows('stems', 'StemGUID', leftoverFirst.stemGUID), 'the leftover stem cascades away with it').toBe(0);
    expect(await countRows('stems', 'StemGUID', leftoverSecond.stemGUID)).toBe(0);
  });

  it('deletes a row nothing references at all', async () => {
    const { ownerID } = await createOwner(target.kind);

    const result = await deleteViaGrid(target, ownerID);

    expect(result.status).toBe(HTTPResponses.OK);
    expect(await ownerRowCount(target, ownerID)).toBe(0);
  });
});

const OWNER_KIND_BY_TARGET_KIND = { species: MeasurementOwnerKind.Species, quadrat: MeasurementOwnerKind.Quadrat } as const;

async function insertMeasurementOnStem(stemGUID: number): Promise<void> {
  await setupConnection!.query(
    `INSERT INTO \`${schema}\`.coremeasurements (StemGUID, CensusID, MeasuredDBH, MeasuredHOM, MeasurementDate, IsValidated, IsActive)
     VALUES (?, ?, 20, 1.3, ?, 1, 1)`,
    [stemGUID, firstCensusID, MEASUREMENT_DATE_FOR_BLOCKED_INSERT]
  );
}

describe.each([GRID_DELETE_TARGETS.species, GRID_DELETE_TARGETS.quadrats])(
  'countMeasurementsLinkedTo guards the check-then-delete window for $kind',
  target => {
    const ownerKind = OWNER_KIND_BY_TARGET_KIND[target.kind];

    it('sees a measurement committed after the first read of the transaction', async () => {
      const { ownerID, otherOwnerID } = await createOwner(target.kind);
      const leftover = await seedStem(target.kind, ownerID, otherOwnerID, { measurementActive: null });

      const countSeen = await connectionManager.withTransaction(async tx => {
        await tx.query(`SELECT COUNT(*) AS total FROM \`${schema}\`.coremeasurements`);
        await insertMeasurementOnStem(leftover.stemGUID);
        return countMeasurementsLinkedTo(tx, schema, { kind: ownerKind, id: ownerID });
      });

      console.log(`${LOG_PREFIX} ${target.kind} count after a commit that followed the first read`, countSeen);
      expect(countSeen).toBe(1);
    });

    it('blocks a concurrent measurement insert on a leftover stem until the deleting transaction ends', async () => {
      const { ownerID, otherOwnerID } = await createOwner(target.kind);
      const leftover = await seedStem(target.kind, ownerID, otherOwnerID, { measurementActive: null });
      const unrelated = await createOwner(target.kind);
      const unrelatedStem = await seedStem(target.kind, unrelated.ownerID, unrelated.otherOwnerID, { measurementActive: null });

      let releaseDeletingTransaction: () => void = () => undefined;
      const deletingTransactionMayEnd = new Promise<void>(resolve => {
        releaseDeletingTransaction = resolve;
      });
      let signalCheckDone: () => void = () => undefined;
      const checkDone = new Promise<void>(resolve => {
        signalCheckDone = resolve;
      });

      const deletingTransaction = connectionManager.withTransaction(async tx => {
        const count = await countMeasurementsLinkedTo(tx, schema, { kind: ownerKind, id: ownerID });
        signalCheckDone();
        await deletingTransactionMayEnd;
        return count;
      });
      await checkDone;

      await setupConnection!.query(`SET SESSION innodb_lock_wait_timeout = ${LOCK_WAIT_TIMEOUT_SECONDS}`);
      try {
        await expect(insertMeasurementOnStem(leftover.stemGUID), 'the leftover stem is locked by the in-flight check').rejects.toMatchObject({
          code: LOCK_WAIT_TIMEOUT_ERROR_CODE
        });
        await expect(insertMeasurementOnStem(unrelatedStem.stemGUID), 'a stem of an unrelated row is not locked').resolves.toBeUndefined();
      } finally {
        releaseDeletingTransaction();
      }
      expect(await deletingTransaction).toBe(0);

      await expect(insertMeasurementOnStem(leftover.stemGUID), 'once the transaction ends the insert goes through').resolves.toBeUndefined();
    });
  }
);

const STEM_CODE_GRID_TARGET = { dataType: 'attributes', gridID: 'code', kind: 'stem code' } as const;

async function createStemCode(code: string): Promise<void> {
  await setupConnection!.query(`INSERT INTO \`${schema}\`.attributes (Code, Description, Status, IsActive) VALUES (?, 'delete probe', 'alive', 1)`, [code]);
}

async function attachCode(measurementID: number, code: string): Promise<void> {
  await setupConnection!.query(`INSERT INTO \`${schema}\`.cmattributes (CoreMeasurementID, Code) VALUES (?, ?)`, [measurementID, code]);
}

async function createFailedMeasurement(): Promise<number> {
  return insertAndReturnID(
    `INSERT INTO \`${schema}\`.coremeasurements (StemGUID, CensusID, MeasurementDate, IsValidated, IsActive, RawTreeTag)
     VALUES (NULL, ?, '2024-06-02', 0, 1, 'FAILED-ROW')`,
    [firstCensusID]
  );
}

async function createMeasurement(seed: StemSeed = {}): Promise<number> {
  const stem = await createTreeWithStem(await createSpecies(), await createQuadrat(), seed);
  return stem.measurementID!;
}

async function deleteStemCode(code: string) {
  const slugs = [schema, STEM_CODE_GRID_TARGET.gridID, '0'];
  const request = new NextRequest(`http://localhost/api/fixeddata/${STEM_CODE_GRID_TARGET.dataType}/${slugs.join('/')}`, {
    method: 'DELETE',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ newRow: { id: 1, code } })
  });
  const response = await DELETE(request, { params: Promise.resolve({ dataType: STEM_CODE_GRID_TARGET.dataType, slugs }) });
  const body = (await response.json()) as Record<string, unknown>;
  console.log(`${LOG_PREFIX} DELETE attributes ${code} -> ${response.status}`, body);
  return { status: response.status, body };
}

async function countStemCodeRows(table: 'attributes' | 'cmattributes', code: string): Promise<number> {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM \`${schema}\`.${table} WHERE Code = ?`, [code]);
  return Number(rows[0].total);
}

describe('DELETE attributes refuses to orphan the measurements that use the code', () => {
  it('refuses with 409 and counts every measurement using the code: active, inactive and failed', async () => {
    const code = nextLabel('ZQ');
    await createStemCode(code);
    const activeMeasurement = await createMeasurement();
    const inactiveMeasurement = await createMeasurement({ measurementActive: INACTIVE });
    const failedMeasurement = await createFailedMeasurement();
    for (const measurementID of [activeMeasurement, inactiveMeasurement, failedMeasurement]) await attachCode(measurementID, code);

    const result = await deleteStemCode(code);

    expectRefusalNamingCount(result, 3);
    expect(result.body.message).toEqual(expect.stringContaining('stem code'));
    expect(await countStemCodeRows('attributes', code), 'the code must survive').toBe(1);
    expect(await countStemCodeRows('cmattributes', code), 'the links must survive').toBe(3);
  });

  it('matches the code the way MySQL compares it, ignoring case', async () => {
    const code = nextLabel('ZQ');
    await createStemCode(code);
    await attachCode(await createMeasurement(), code.toLowerCase());

    const result = await deleteStemCode(code);

    expectRefusalNamingCount(result, 1);
    expect(await countStemCodeRows('attributes', code)).toBe(1);
  });

  it('deletes a code no measurement uses, even while other codes are in use', async () => {
    const unusedCode = nextLabel('ZQ');
    const usedCode = nextLabel('ZQ');
    await createStemCode(unusedCode);
    await createStemCode(usedCode);
    await attachCode(await createMeasurement(), usedCode);

    const result = await deleteStemCode(unusedCode);

    expect(result.status).toBe(HTTPResponses.OK);
    expect(await countStemCodeRows('attributes', unusedCode)).toBe(0);
    expect(await countStemCodeRows('attributes', usedCode), 'the code in use is untouched').toBe(1);
  });
});
