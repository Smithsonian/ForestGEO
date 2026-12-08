/**
 * The CTFS export route against a real database: a validated measurement whose species has no
 * genus is left out of the artifact, and the route must say so, with the exact count, while
 * still delivering the file.
 *
 * Prerequisites: docker compose up -d mysql
 * Run: npm run test:integration -- tests/integration/ctfs-export-route-missing-link-warning.integration.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Connection } from 'mysql2/promise';
import { createTestDatabase, DEFAULT_TEST_CONFIG, loadSchema, teardownTestDatabase } from '../setup/local-db-setup';
import { loadAppDbSeed } from '../fixtures/ctfs-export/load-app-db-seed';
import { HTTPResponses } from '@/config/macros';
import { SHORTFALL_ACKNOWLEDGED_PARAM, SHORTFALL_ACKNOWLEDGED_VALUE } from '@/config/publishcensus';

const PLOT_ID = 1;
const CENSUS_ID = 1;
const DESTINATION_PLOT_ID = 1;
const SCHEMA = `forestgeo_ctfsroute_${process.pid}_${Date.now()}`;
const WARNINGS_HEADER = 'X-CTFS-Precondition-Warnings';
const MISSING_LINK_KIND = 'missing-link';
const SHORTFALL_KIND = 'insufficient-exportable-rows';
const SEED_SPECIES_CODE = 'FOO';
const GENUS_LESS_SPECIES_ID = 54;
const GENUS_LESS_TREE_TAG = 'GENUSLESS-TREE';
const GENUS_LESS_STEM_GUID = 54;
const FIRST_LEFT_OUT_MEASUREMENT_ID = 5004;
const FIXTURE_MEASUREMENT_DATE = '2024-06-02';
const FIXTURE_HOM = 1.3;
const FIXTURE_FIRST_DBH = 10;
const ONE_LEFT_OUT_MESSAGE = 'measurement is left out because its tree, quadrat, species, genus or family link is missing';
const MANY_LEFT_OUT_MESSAGE = 'measurements are left out because their tree, quadrat, species, genus or family link is missing';

const mocks = vi.hoisted(() => ({ getConn: vi.fn() }));

vi.mock('@/auth', () => ({
  auth: vi.fn(async () => ({ user: { email: 'route-warning-runner@forestgeo.test', userStatus: 'global', sites: [] } }))
}));
vi.mock('@/lib/db/primitives', () => ({ getConn: mocks.getConn }));
vi.mock('@/ailogger', () => ({ default: { info: () => undefined, warn: () => undefined, error: () => undefined } }));

interface WarningHeaderEntry {
  kind: string;
  message: string;
  coreMeasurementIds: number[];
}

describe('GET /api/export/ctfs-sql: rows left out for a missing link', () => {
  let conn: Connection;
  const config = { ...DEFAULT_TEST_CONFIG, database: SCHEMA };

  beforeAll(async () => {
    conn = await createTestDatabase(config);
    await loadSchema(conn);
    await loadAppDbSeed(conn);
    await conn.query(
      `INSERT INTO species (SpeciesID, GenusID, SpeciesCode, SpeciesName, IDLevel, IsActive) VALUES (?, NULL, 'NOGEN', 'nogenus', 'species', 1)`,
      [GENUS_LESS_SPECIES_ID]
    );
    await conn.query(`INSERT INTO trees (TreeID, TreeTag, SpeciesID, CensusID, IsActive) VALUES (54, ?, ?, 1, 1)`, [
      GENUS_LESS_TREE_TAG,
      GENUS_LESS_SPECIES_ID
    ]);
    await conn.query(`INSERT INTO stems (StemGUID, TreeID, QuadratID, CensusID, StemTag, LocalX, LocalY, IsActive) VALUES (?, 54, 1, 1, '54', 1.0, 7.0, 1)`, [
      GENUS_LESS_STEM_GUID
    ]);
  });

  afterAll(async () => {
    await teardownTestDatabase(conn, config);
  });

  beforeEach(async () => {
    await conn.query('DELETE FROM coremeasurements WHERE CoreMeasurementID >= ?', [FIRST_LEFT_OUT_MEASUREMENT_ID]);
    mocks.getConn.mockReset();
    mocks.getConn.mockResolvedValue({
      query: conn.query.bind(conn),
      beginTransaction: conn.beginTransaction.bind(conn),
      commit: conn.commit.bind(conn),
      rollback: conn.rollback.bind(conn),
      destroy: () => undefined,
      release: () => undefined
    });
  });

  async function addValidatedMeasurementsOnGenusLessStem(count: number): Promise<number[]> {
    const ids = Array.from({ length: count }, (_, index) => FIRST_LEFT_OUT_MEASUREMENT_ID + index);
    for (const id of ids) {
      await conn.query(
        `INSERT INTO coremeasurements (CoreMeasurementID, CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, MeasuredHOM, IsActive)
         VALUES (?, ?, ?, TRUE, ?, ?, ?, 1)`,
        [id, CENSUS_ID, GENUS_LESS_STEM_GUID, FIXTURE_MEASUREMENT_DATE, FIXTURE_FIRST_DBH + id, FIXTURE_HOM]
      );
    }
    return ids;
  }

  async function publish(extraParams: Record<string, string> = {}): Promise<Response> {
    const url = new URL(`http://localhost/api/export/ctfs-sql/${SCHEMA}/${PLOT_ID}/${CENSUS_ID}`);
    url.searchParams.set('destinationPlotID', String(DESTINATION_PLOT_ID));
    for (const [key, value] of Object.entries(extraParams)) url.searchParams.set(key, value);
    const { GET } = await import('@/app/api/export/ctfs-sql/[schema]/[plotID]/[censusID]/route');
    return GET(new NextRequest(url), { params: Promise.resolve({ schema: SCHEMA, plotID: String(PLOT_ID), censusID: String(CENSUS_ID) }) } as any);
  }

  function warningsOf(response: Response): WarningHeaderEntry[] {
    return JSON.parse(response.headers.get(WARNINGS_HEADER) ?? '[]');
  }

  it('delivers the file and warns with the count when one validated row has a species without a genus', async () => {
    const [leftOutId] = await addValidatedMeasurementsOnGenusLessStem(1);

    const response = await publish();
    const artifact = await response.text();
    const warnings = warningsOf(response);
    console.log(`[route missing-link] status=${response.status} warnings=${JSON.stringify(warnings)}`);

    expect(response.status).toBe(HTTPResponses.OK);
    expect(warnings.map(warning => warning.kind)).toEqual([MISSING_LINK_KIND]);
    expect(warnings[0].message).toBe(`1 ${ONE_LEFT_OUT_MESSAGE}`);
    expect(warnings[0].coreMeasurementIds).toEqual([leftOutId]);
    expect(artifact, 'the control row is published').toContain(SEED_SPECIES_CODE);
    expect(artifact, 'the row with the broken link is really absent from the file').not.toContain(GENUS_LESS_TREE_TAG);
    expect(response.headers.get(WARNINGS_HEADER), 'HTTP headers must be ASCII').toMatch(/^[\x20-\x7e]*$/);
  });

  it('still asks for the shortfall acknowledgement, then publishes with both warnings', async () => {
    const leftOutRows = 4;
    await addValidatedMeasurementsOnGenusLessStem(leftOutRows);

    const unacknowledged = await publish();
    expect(unacknowledged.status, 'one exportable row of five is below half, so a real publish must be acknowledged first').toBe(HTTPResponses.CONFLICT);

    const acknowledged = await publish({ [SHORTFALL_ACKNOWLEDGED_PARAM]: SHORTFALL_ACKNOWLEDGED_VALUE });
    const warnings = warningsOf(acknowledged);
    console.log(`[route missing-link shortfall] status=${acknowledged.status} kinds=${warnings.map(warning => warning.kind)}`);

    expect(acknowledged.status).toBe(HTTPResponses.OK);
    expect(warnings.map(warning => warning.kind).sort()).toEqual([MISSING_LINK_KIND, SHORTFALL_KIND].sort());
    expect(warnings.find(warning => warning.kind === MISSING_LINK_KIND)?.message).toBe(`${leftOutRows} ${MANY_LEFT_OUT_MESSAGE}`);
  });
});
