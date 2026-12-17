/**
 * Smithsonian export route warnings against a real database, including rows left out for
 * missing links and codes omitted from measurements that are still exported.
 *
 * Prerequisites: docker compose up -d mysql
 * Run: npm run test:integration -- tests/integration/ctfs-export-route-missing-link-warning.integration.test.ts
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import type { Connection, ResultSetHeader } from 'mysql2/promise';
import { createTestDatabase, DEFAULT_TEST_CONFIG, loadSchema, teardownTestDatabase } from '../setup/local-db-setup';
import { loadAppDbSeed } from '../fixtures/ctfs-export/load-app-db-seed';
import { HTTPResponses } from '@/config/macros';
import { SHORTFALL_ACKNOWLEDGED_PARAM, SHORTFALL_ACKNOWLEDGED_VALUE } from '@/config/publishcensus';

const PLOT_ID = 1;
const CENSUS_ID = 1;
const CODE_CENSUS_ID = 2;
const DESTINATION_PLOT_ID = 1;
const SCHEMA = `forestgeo_ctfsroute_${process.pid}_${Date.now()}`;
const WARNINGS_HEADER = 'X-CTFS-Precondition-Warnings';
const MISSING_LINK_KIND = 'missing-link';
const OMITTED_CODES_KIND = 'omitted-stem-codes';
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
const DOWNLOAD_MODES = [
  { label: 'real publish', dryRun: false },
  { label: 'dry run', dryRun: true }
];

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

describe('GET /api/export/ctfs-sql: publish warnings', () => {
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
    await conn.query("INSERT INTO attributes (Code, Description, IsActive) VALUES ('A', 'A code', 1), ('D', 'D code', 1)");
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

  async function publish(extraParams: Record<string, string> = {}, censusId = CENSUS_ID): Promise<Response> {
    const url = new URL(`http://localhost/api/export/ctfs-sql/${SCHEMA}/${PLOT_ID}/${censusId}`);
    url.searchParams.set('destinationPlotID', String(DESTINATION_PLOT_ID));
    for (const [key, value] of Object.entries(extraParams)) url.searchParams.set(key, value);
    const { GET } = await import('@/app/api/export/ctfs-sql/[schema]/[plotID]/[censusID]/route');
    return GET(new NextRequest(url), { params: Promise.resolve({ schema: SCHEMA, plotID: String(PLOT_ID), censusID: String(censusId) }) });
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

  describe('omitted stem codes', () => {
    afterEach(async () => {
      await conn.query('DELETE FROM census WHERE CensusID = ?', [CODE_CENSUS_ID]);
    });

    async function seedBadCodeCensus() {
      await conn.query(`INSERT INTO census (CensusID, PlotID, PlotCensusNumber, StartDate, EndDate) VALUES (?, ?, 2, '2024-01-01', '2024-12-31')`, [
        CODE_CENSUS_ID,
        PLOT_ID
      ]);
      const fixtures = [
        { tag: 'WB0001', raw: 'A,D', links: [], hasV14: true },
        { tag: 'WB0002', raw: 'A;D', links: ['A', 'D'], hasV14: false },
        { tag: 'WB0003', raw: 'QQ', links: [], hasV14: true },
        { tag: 'WB0004', raw: 'A', links: ['A'], hasV14: false },
        { tag: 'WB0005', raw: 'A', links: ['A'], hasV14: false }
      ];
      const measurements = [];
      for (const [index, fixture] of fixtures.entries()) {
        const [tree] = await conn.query<ResultSetHeader>('INSERT INTO trees (TreeTag, SpeciesID, CensusID) VALUES (?, 1, ?)', [fixture.tag, CODE_CENSUS_ID]);
        const [stem] = await conn.query<ResultSetHeader>(
          `INSERT INTO stems (TreeID, QuadratID, CensusID, StemTag, LocalX, LocalY) VALUES (?, 1, ?, '1', 1.0, 7.0)`,
          [tree.insertId, CODE_CENSUS_ID]
        );
        const [measurement] = await conn.query<ResultSetHeader>(
          `INSERT INTO coremeasurements (CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, MeasuredHOM, RawCodes, SourceRowIndex)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [CODE_CENSUS_ID, stem.insertId, !fixture.hasV14, FIXTURE_MEASUREMENT_DATE, FIXTURE_FIRST_DBH, FIXTURE_HOM, fixture.raw, index + 1]
        );
        measurements.push({ ...fixture, id: measurement.insertId });
      }
      await conn.query('INSERT INTO cmattributes (CoreMeasurementID, Code) VALUES ?', [measurements.flatMap(row => row.links.map(code => [row.id, code]))]);
      await conn.query(
        `INSERT INTO measurement_error_log (MeasurementID, ErrorID, IsResolved)
         SELECT cm.CoreMeasurementID, me.ErrorID, 0 FROM coremeasurements cm
         CROSS JOIN measurement_errors me WHERE cm.CoreMeasurementID IN (?) AND me.ErrorSource = 'validation' AND me.ErrorCode = '14'`,
        [measurements.filter(row => row.hasV14).map(row => row.id)]
      );
      return measurements;
    }

    it.each(DOWNLOAD_MODES)('$label exports all five rows and warns about the V14 rows before and after the override', async ({ dryRun }) => {
      // V14 rows failed validation and are exported anyway: an unresolved validation error never keeps a row out.
      const rows = await seedBadCodeCensus();
      const flaggedIds = rows.filter(row => row.hasV14).map(row => row.id);
      const expectedPairs = [
        [rows[1].id, 'A'],
        [rows[1].id, 'D'],
        [rows[3].id, 'A'],
        [rows[4].id, 'A']
      ];
      const params: Record<string, string> = dryRun ? { reloadDryRun: 'true' } : {};

      for (const beforeOverride of [true, false]) {
        if (!beforeOverride) {
          await conn.query('UPDATE coremeasurements SET IsValidated = TRUE WHERE CoreMeasurementID IN (?)', [flaggedIds]);
          await conn.query('UPDATE measurement_error_log SET IsResolved = 1 WHERE MeasurementID IN (?)', [flaggedIds]);
        }

        const response = await publish(params, CODE_CENSUS_ID);
        expect(response.status, 'the download needs no additional acknowledgment').toBe(HTTPResponses.OK);
        const artifact = await response.text();
        const warnings = warningsOf(response);
        const expectedRows = rows;
        expect(artifact).toContain(`-- Measurement rows: ${expectedRows.length}\n`);
        expect(artifact).toContain('-- Attribute rows: 4\n');
        expect(artifact).not.toMatch(/A,D|QQ/);
        expect(response.headers.get(WARNINGS_HEADER) ?? '').not.toMatch(/A,D|QQ/);
        if (dryRun) {
          const commentHeader = artifact.slice(0, artifact.indexOf('-- END HEADER'));
          expect(artifact).not.toMatch(/INSERT INTO `staging_(measurements|attributes)`/);
          expect.soft(commentHeader).toContain('-- DRY-RUN PRECONDITION WARNINGS:\n');
          expect.soft(commentHeader).not.toContain('would block a real publish');
          for (const warning of warnings) {
            expect(commentHeader).toContain(`--   ${warning.kind} - ${warning.message} - listed CoreMeasurementIDs: ${warning.coreMeasurementIds.join(', ')}`);
          }
        } else {
          const measurements = [...artifact.matchAll(/^  \((\d+),(?:\d+|NULL),'([^']+)'/gm)].map(([, id, tag]) => [Number(id), tag]);
          const attributes = [...artifact.matchAll(/^  \((\d+),'([^']+)'\)[,;]$/gm)].map(([, id, code]) => [Number(id), code]);
          expect(measurements.sort()).toEqual(expectedRows.map(row => [row.id, row.tag]).sort());
          expect(attributes.sort()).toEqual(expectedPairs.sort());
        }
        const kinds = beforeOverride ? ['exported-with-unresolved-error', OMITTED_CODES_KIND] : [OMITTED_CODES_KIND];
        expect(
          warnings.map(warning => warning.kind),
          'flagged rows are exported with a warning for the open error and for the typed codes the export leaves out'
        ).toEqual(kinds);
        for (const warning of warnings) {
          expect(warning).not.toHaveProperty('blocking');
          expect(warning.coreMeasurementIds.slice().sort((a, b) => a - b)).toEqual(flaggedIds);
        }
        if (!beforeOverride) {
          expect(warnings[0].message).toMatch(/\b2 measurements\b/);
          expect(warnings[0].message).toMatch(/omitted.*Valid linked codes are retained/i);
        }
      }
    });

    it.each(DOWNLOAD_MODES)('$label reports the full affected count and caps the warning header at 50 example IDs', async ({ dryRun }) => {
      const rawCode = 'OMISSION-PRIVATE-INPUT';
      const eligibleIds = Array.from({ length: 60 }, (_, index) => FIRST_LEFT_OUT_MEASUREMENT_ID + index);
      await conn.query(
        `INSERT INTO coremeasurements (CoreMeasurementID, CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, MeasuredHOM, RawCodes)
         VALUES ?`,
        [eligibleIds.map(id => [id, CENSUS_ID, 1, true, FIXTURE_MEASUREMENT_DATE, id, FIXTURE_HOM, rawCode])]
      );

      const response = await publish(dryRun ? { reloadDryRun: 'true' } : {});
      expect(response.status).toBe(HTTPResponses.OK);
      const artifact = await response.text();
      const header = response.headers.get(WARNINGS_HEADER) ?? '';
      expect(artifact).toContain('-- Measurement rows: 61\n');
      expect(artifact).not.toContain(rawCode);
      expect(header).not.toContain(rawCode);
      expect(Buffer.byteLength(header)).toBeLessThan(2048);
      const warnings = warningsOf(response);
      expect(warnings.map(warning => warning.kind)).toEqual([OMITTED_CODES_KIND]);
      const [warning] = warnings;
      expect(warning).not.toHaveProperty('blocking');
      expect(warning.message).toMatch(/\b60 measurements\b/);
      expect(warning.coreMeasurementIds).toHaveLength(50);
      expect(new Set(warning.coreMeasurementIds).size).toBe(50);
      expect(eligibleIds).toEqual(expect.arrayContaining(warning.coreMeasurementIds));
      if (dryRun) {
        const commentHeader = artifact.slice(0, artifact.indexOf('-- END HEADER'));
        expect(Buffer.byteLength(commentHeader)).toBeLessThan(2048);
        expect(commentHeader).toContain(
          `--   ${OMITTED_CODES_KIND} - ${warning.message} - listed CoreMeasurementIDs: ${warning.coreMeasurementIds.join(', ')}`
        );
      }
    });
  });
});
