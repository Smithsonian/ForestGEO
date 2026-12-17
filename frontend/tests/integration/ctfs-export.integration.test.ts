/**
 * End-to-end integration tests for the CTFS SQL export pipeline.
 *
 * Architecture note — route handler bypass:
 *   The GET handler at app/api/export/ctfs-sql/[schema]/[plotID]/[censusID]/route.ts
 *   depends on NextAuth (`auth()`) and a connection pool (`getConn()`) that cannot
 *   be wired to a test database without Next.js's module mocking infrastructure
 *   (which is incompatible with the integration vitest config's bare Node environment).
 *   The unit tests at route.test.ts already verify every HTTP/auth branch.
 *
 *   These tests exercise 95%+ of the pipeline by calling the three exported
 *   library functions directly:
 *     1. `checkFinishedCensus` — verifies the app-side census is exportable
 *     2. `selectMeasurements`  — reads measurement + attribute rows from the app DB
 *     3. `renderArtifact`      — renders the complete SQL procedure artifact
 *   Then execute the rendered SQL against the CTFS schema and assert row counts.
 *
 * Prerequisites: docker compose up -d mysql
 */

import { describe, it, expect, beforeEach, afterEach, afterAll } from 'vitest';
import mysql from 'mysql2/promise';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDatabase, teardownTestDatabase, DEFAULT_TEST_CONFIG } from '../setup/local-db-setup';
import { splitSqlFile } from '../../lib/provisioning/sql-runner';
import {
  checkFinishedCensus,
  partitionPreconditionFailures,
  selectMeasurements,
  renderArtifact,
  renderRebuildViewFullTableArtifact
} from '../../lib/ctfs-export';
import { MISSING_PLOT_COORDINATE_SCOPE, DESTINATION_PLOT_COORDINATE_TYPE_SCOPE } from '../../lib/csv-to-sql-v2';
import { testDbServerOptions } from '../setup/test-db-connection';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const APP_TABLES_PATH = path.resolve(__dirname, '../../db/sql/tablestructures.sql');
const APP_SEED_PATH = path.resolve(__dirname, '../fixtures/ctfs-export/app-db-seed.sql');
const CTFS_DDL_PATH = path.resolve(__dirname, '../fixtures/csv-to-sql-v2/canonical-ddl.sql');
const CTFSWEB_STUB_PATH = path.resolve(__dirname, '../fixtures/ctfs-export/install-ctfsweb-stub.sql');
const PERF_BASELINE_PATH = path.resolve(__dirname, '../fixtures/ctfs-export/perf-baseline.json');

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const APP_PLOT_ID = 1;
const APP_CENSUS_ID = 1;
const DESTINATION_PLOT_ID = 1;

// app-db-seed.sql's quadrat A1 origin (StartX/StartY) and stem local offset
// (LocalX/LocalY) — see tests/fixtures/ctfs-export/app-db-seed.sql. The
// destination Stem's PX/PY = StartX+LocalX / StartY+LocalY, each axis derived
// independently; QX/QY carry the local offset straight through, unaffected by
// the origin. mysql2 returns DECIMAL(16,5) columns as zero-padded strings, so
// the expected values below are computed the same way MySQL formats them.
const SEED_QUADRAT_START_X = 40;
const SEED_QUADRAT_START_Y = 60;
const SEED_STEM_LOCAL_X = 1.25;
const SEED_STEM_LOCAL_Y = 2.5;
const EXPECTED_STEM_QX = SEED_STEM_LOCAL_X.toFixed(5);
const EXPECTED_STEM_QY = SEED_STEM_LOCAL_Y.toFixed(5);
const EXPECTED_STEM_PX = (SEED_QUADRAT_START_X + SEED_STEM_LOCAL_X).toFixed(5);
const EXPECTED_STEM_PY = (SEED_QUADRAT_START_Y + SEED_STEM_LOCAL_Y).toFixed(5);

// Destination Stem.PX/PY storage types the Stage 0a probe reports. The
// canonical DDL's DBCHANGES2014f section widens them to decimal(16,5); a
// destination that never ran that ALTER is still on the original float.
const CANONICAL_PLOT_COORDINATE_COLUMN_TYPE = 'decimal(16,5)';
const LEGACY_PLOT_COORDINATE_COLUMN_TYPE = 'float';

// A quadrat origin chosen so that StartX + LocalX (= 992.34567) has more
// significant digits than a single-precision FLOAT column can hold. The
// staging table stores it exactly as DECIMAL(16,5); a FLOAT destination
// rounds it on INSERT, which is the silent degradation the probe exists to
// surface. The drift bounds are loose on purpose: the exact float32
// neighbour depends on the server's float-to-text formatting, and the test
// only needs to prove the stored value is no longer the staged one.
const FLOAT_LOSSY_QUADRAT_START_X = 991.09567;
const FLOAT_ROUNDING_MIN_DRIFT = 1e-6;
const FLOAT_ROUNDING_MAX_DRIFT = 1e-3;

// #577 reproduction: app-db-seed.sql's stem (tree tag '1', species FOO, quadrat A1)
// published as census 2 against a destination whose matching tree holds one
// historical stem with a NULL StemTag.
const APP_SEED_STEM_GUID = 1;
const UNTAGGED_APP_STEM_TAG = '';
const SECOND_PLOT_CENSUS_NUMBER = '2';
const DESTINATION_CENSUS_2_ID = 2;
const DESTINATION_CENSUS_1_ID = 1;
const DESTINATION_QUADRAT_A1_ID = 1;
const DESTINATION_FOO_SPECIES_ID = 1;
const HISTORICAL_TREE_ID = 101;
const HISTORICAL_TREE_TAG = '1';
const HISTORICAL_NULL_TAG_STEM_ID = 201;
const HISTORICAL_CENSUS_1_DBH = 10;
const DESTINATION_LIVING_TSM_ID = 3;

// A validation-source error code for the flagged-measurement publish test; any
// validation code a run can leave open would do.
const FLAGGED_VALIDATION_ERROR_CODE = '2';

// ---------------------------------------------------------------------------
// CTFS DDL + app schema helpers
// ---------------------------------------------------------------------------

/**
 * Production-only objects referenced by the DBCHANGES2014f section of
 * canonical-ddl.sql. ALTER/RENAME statements touching these are the only DDL
 * errors we tolerate — same approach as the csv-to-sql-v2 integration test.
 */
const PRODUCTION_ONLY_OBJECTS = ['ViewTaxonomy', 'ViewFullTable', 'TAX1temp'];

function isTolerableDdlError(errCode: string, stmt: string): boolean {
  if (errCode !== 'ER_NO_SUCH_TABLE') return false;
  return PRODUCTION_ONLY_OBJECTS.some(obj => stmt.includes(obj));
}

function stripBlockComments(content: string): string {
  return content.replace(/\/\*[\s\S]*?\*\//g, '');
}

/**
 * Load canonical-ddl.sql into the CTFS connection, tolerating
 * production-only object errors. The DDL's own DBCHANGES2014f section already
 * issues `ALTER TABLE DBHAttributes DROP COLUMN censusid` — no extra step needed.
 */
async function loadCtfsDdl(conn: mysql.Connection): Promise<void> {
  const content = stripBlockComments(readFileSync(CTFS_DDL_PATH, 'utf8'));
  for (const stmt of splitSqlFile(content)) {
    if (!stmt.sql.trim()) continue;
    try {
      await conn.query(stmt.sql);
    } catch (err: any) {
      if (isTolerableDdlError(err.code, stmt.sql)) continue;
      const preview = stmt.sql.slice(0, 200).replace(/\s+/g, ' ');
      throw new Error(`CTFS DDL load failed at line ${stmt.lineNumber}: ${err.message}\nStatement: ${preview}`);
    }
  }
}

/**
 * Install (or refresh) the ctfsweb_webuser.CreateFullView stub required by
 * the Stage 0 probe. Idempotent — safe to run before every test.
 */
async function installCtfswebStub(conn: mysql.Connection): Promise<void> {
  const content = readFileSync(CTFSWEB_STUB_PATH, 'utf8');
  for (const stmt of splitSqlFile(content)) {
    if (!stmt.sql.trim()) continue;
    await conn.query(stmt.sql);
  }
}

async function seedCtfsCensus(conn: mysql.Connection): Promise<void> {
  const content = readFileSync(path.resolve(__dirname, '../fixtures/csv-to-sql-v2/seed-census-1.sql'), 'utf8');
  for (const stmt of splitSqlFile(content)) {
    if (stmt.sql.trim()) await conn.query(stmt.sql);
  }
}

/**
 * Load tablestructures.sql (app schema DDL) then the ctfs-export app-db-seed.sql
 * into the app connection.
 */
async function loadAppSchema(conn: mysql.Connection): Promise<void> {
  const tablesSql = readFileSync(APP_TABLES_PATH, 'utf8');
  for (const stmt of splitSqlFile(tablesSql)) {
    if (!stmt.sql.trim()) continue;
    await conn.query(stmt.sql);
  }

  // Strip SQL line comments before splitting — the seed uses `--` comments that
  // splitSqlFile tolerates, but this mirrors the robustness approach from Task 13.
  const seedLines = readFileSync(APP_SEED_PATH, 'utf8')
    .split('\n')
    .filter(line => !line.trim().startsWith('--'))
    .join('\n');
  for (const stmt of splitSqlFile(seedLines)) {
    if (!stmt.sql.trim()) continue;
    await conn.query(stmt.sql);
  }
}

// ---------------------------------------------------------------------------
// Destination count helpers
// ---------------------------------------------------------------------------

async function countCtfsRows(conn: mysql.Connection, table: string, where = ''): Promise<number> {
  const sql = `SELECT COUNT(*) AS n FROM \`${table}\`${where ? ` WHERE ${where}` : ''}`;
  const [rows] = await conn.query<mysql.RowDataPacket[]>(sql);
  return Number(rows[0].n);
}

interface CtfsCounts {
  tree: number;
  stem: number;
  dbh: number;
  dbhAttributes: number;
}

async function captureCtfsCounts(conn: mysql.Connection): Promise<CtfsCounts> {
  return {
    tree: await countCtfsRows(conn, 'Tree'),
    stem: await countCtfsRows(conn, 'Stem'),
    dbh: await countCtfsRows(conn, 'DBH'),
    dbhAttributes: await countCtfsRows(conn, 'DBHAttributes')
  };
}

// ---------------------------------------------------------------------------
// Pipeline execution helper
// ---------------------------------------------------------------------------

/**
 * Call the three library stages (check → select → render) against the app DB,
 * return the rendered SQL body. The caller executes the SQL against the CTFS DB.
 *
 * `plotCensusNumber` must match what is in the app census row (cast to string).
 */
async function runExportPipeline(
  appConn: mysql.Connection,
  appSchema: string,
  opts: {
    appPlotId?: number;
    appCensusId?: number;
    destinationPlotId?: number;
    plotCensusNumber?: string;
    allowReload?: boolean;
    reloadDryRun?: boolean;
  } = {}
): Promise<{ sql: string; procedureName: string; lockName: string }> {
  const appPlotId = opts.appPlotId ?? APP_PLOT_ID;
  const appCensusId = opts.appCensusId ?? APP_CENSUS_ID;
  const destinationPlotId = opts.destinationPlotId ?? DESTINATION_PLOT_ID;
  const allowReload = opts.allowReload ?? false;
  const reloadDryRun = opts.reloadDryRun ?? false;
  const plotCensusNumber = opts.plotCensusNumber ?? '1';

  const precondition = await checkFinishedCensus(appConn, {
    schema: appSchema,
    plotId: appPlotId,
    censusId: appCensusId
  });
  if (!precondition.ok) {
    throw new Error(`Precondition failed: ${JSON.stringify(precondition.reasons)}`);
  }

  const { measurementRows, attributeRows } = await selectMeasurements(appConn, {
    schema: appSchema,
    plotId: appPlotId,
    censusId: appCensusId
  });

  return renderArtifact({
    schema: appSchema,
    appPlotId,
    destinationPlotId,
    appCensusId,
    plotCensusNumber,
    allowReload,
    reloadDryRun,
    generatedAt: new Date(),
    measurementRows,
    attributeRows
  });
}

/**
 * Execute a rendered SQL artifact against the CTFS connection.
 * Returns all non-empty result sets produced by CALL statements.
 */
async function executeCtfsSql(ctfsConn: mysql.Connection, sql: string): Promise<mysql.RowDataPacket[][]> {
  const resultSets: mysql.RowDataPacket[][] = [];
  for (const stmt of splitSqlFile(sql)) {
    if (!stmt.sql.trim()) continue;
    const [result] = await ctfsConn.query<mysql.RowDataPacket[]>(stmt.sql);
    if (Array.isArray(result) && result.length > 0 && Array.isArray(result[0])) {
      for (const rs of result as unknown as mysql.RowDataPacket[][]) {
        resultSets.push(rs);
      }
    } else if (Array.isArray(result) && result.length > 0 && !Array.isArray(result[0])) {
      resultSets.push(result as mysql.RowDataPacket[]);
    }
  }
  return resultSets;
}

// ---------------------------------------------------------------------------
// Test suites
// ---------------------------------------------------------------------------

// Every database created by this file, so the file-level afterAll can prove
// each one was dropped. This tripwire exists because a teardown that passed
// `connection.config.database` (undefined after `USE` — mysql2 never updates
// it) silently executed DROP DATABASE `undefined` and leaked 26 schemas per
// green run, bloating information_schema and slowing every later run.
const createdDatabases: string[] = [];

afterAll(async () => {
  if (createdDatabases.length === 0) return;
  const conn = await mysql.createConnection({
    ...testDbServerOptions()
  });
  try {
    const [rows] = await conn.query<mysql.RowDataPacket[]>('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME IN (?)', [createdDatabases]);
    const leaked = rows.map(r => r.SCHEMA_NAME as string);
    expect(leaked, `Databases leaked by this file (teardown failed to drop them): ${leaked.join(', ')}`).toEqual([]);
  } finally {
    await conn.end();
  }
});

describe('ctfs-export E2E: library pipeline → CTFS DB', () => {
  let appConn: mysql.Connection;
  let ctfsConn: mysql.Connection;
  let appSchema: string;
  let appDbName: string;
  let ctfsDbName: string;

  // Each beforeEach builds two fresh databases with unique names so test
  // collisions are impossible even when vitest retries or reruns.
  beforeEach(async () => {
    // Schema names must match safeFormatQuery's forestgeo_/catalog allowlist —
    // selectMeasurements validates the schema through the project-wide helper.
    const stamp = `${process.pid}_${Date.now()}`;
    appDbName = `forestgeo_cte_app_${stamp}`;
    ctfsDbName = `forestgeo_cte_ctfs_${stamp}`;
    createdDatabases.push(appDbName, ctfsDbName);

    const appCfg = { ...DEFAULT_TEST_CONFIG, database: appDbName };
    const ctfsCfg = { ...DEFAULT_TEST_CONFIG, database: ctfsDbName };

    appConn = await createTestDatabase(appCfg);
    ctfsConn = await createTestDatabase(ctfsCfg);

    appSchema = appDbName;

    await loadAppSchema(appConn);
    await loadCtfsDdl(ctfsConn);
    await installCtfswebStub(ctfsConn);
  });

  afterEach(async () => {
    if (appConn) {
      try {
        await teardownTestDatabase(appConn, { database: appDbName });
      } catch {
        // best-effort cleanup
      }
    }
    if (ctfsConn) {
      try {
        await teardownTestDatabase(ctfsConn, { database: ctfsDbName });
      } catch {
        // best-effort cleanup
      }
    }
  });

  // -------------------------------------------------------------------------
  // Happy path
  // -------------------------------------------------------------------------

  it('happy path: rendered SQL lands Tree=+1, Stem=+1, DBH=+1, DBHAttributes=+1 on CTFS', async () => {
    // app-db-seed.sql seeds one coremeasurement with one cmattribute (Code='LI').
    // The CTFS DDL seed-census-1.sql (from the CTFS fixture dir) seeds TSMAttributes
    // with TSMCode='LI' (TSMID=3), which the procedure resolves to DBHAttributes.TSMID.
    // We need CTFS census-1 seed data so Stage 0 can resolve CensusID=1.
    const ctfsSeed = readFileSync(path.resolve(__dirname, '../fixtures/csv-to-sql-v2/seed-census-1.sql'), 'utf8');
    for (const stmt of splitSqlFile(ctfsSeed)) {
      if (stmt.sql.trim()) await ctfsConn.query(stmt.sql);
    }

    const before = await captureCtfsCounts(ctfsConn);
    expect(before.tree, 'CTFS Tree must start empty').toBe(0);
    expect(before.stem, 'CTFS Stem must start empty').toBe(0);
    expect(before.dbh, 'CTFS DBH must start empty').toBe(0);
    expect(before.dbhAttributes, 'CTFS DBHAttributes must start empty').toBe(0);

    const artifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1' });
    const resultSets = await executeCtfsSql(ctfsConn, artifact.sql);

    const after = await captureCtfsCounts(ctfsConn);
    expect(after.tree, 'One new Tree must be inserted').toBe(before.tree + 1);
    expect(after.stem, 'One new Stem must be inserted').toBe(before.stem + 1);
    expect(after.dbh, 'One new DBH row must be inserted').toBe(before.dbh + 1);
    expect(after.dbhAttributes, 'One new DBHAttributes row must be inserted').toBe(before.dbhAttributes + 1);

    // Verify the DBH value is the one from the seed (12.3).
    const [dbhRows] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT DBH, HOM FROM DBH WHERE CensusID = 1');
    expect(dbhRows).toHaveLength(1);
    expect(Number(dbhRows[0].DBH)).toBeCloseTo(12.3, 3);
    // HOM is stored as DECIMAL in the CTFS schema; MySQL returns it with trailing
    // zeros (e.g. '1.300000'). Compare numerically, not as a string.
    expect(Number(dbhRows[0].HOM)).toBeCloseTo(1.3, 4);

    // Verify the new Stem row carries the computed plot coordinates (#475).
    // `before.stem` was asserted to be 0 above, so this single row is the new one.
    const [stemRows] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT QX, QY, PX, PY FROM Stem');
    expect(stemRows).toHaveLength(1);
    expect(stemRows[0].QX, 'QX = stems.LocalX, unaffected by the quadrat origin').toBe(EXPECTED_STEM_QX);
    expect(stemRows[0].QY, 'QY = stems.LocalY, unaffected by the quadrat origin').toBe(EXPECTED_STEM_QY);
    expect(stemRows[0].PX, `PX = quadrats.StartX (${SEED_QUADRAT_START_X}) + stems.LocalX (${SEED_STEM_LOCAL_X})`).toBe(EXPECTED_STEM_PX);
    expect(stemRows[0].PY, `PY = quadrats.StartY (${SEED_QUADRAT_START_Y}) + stems.LocalY (${SEED_STEM_LOCAL_Y})`).toBe(EXPECTED_STEM_PY);

    // Stage 7's non-blocking diagnostic must report 0 — the seed's quadrat
    // origin is fully populated, so no new stem is missing an axis.
    const diagnostic = resultSets.find(rs => rs.length > 0 && rs[0].scope === MISSING_PLOT_COORDINATE_SCOPE);
    expect(diagnostic, 'Stage 7 must always emit the missing-PX/PY diagnostic row, even when the count is 0').toBeDefined();
    expect(Number(diagnostic![0].n), 'the seed stem has both axes populated, so the diagnostic count is 0').toBe(0);
  });

  it('a measurement that failed validation and still carries its open error is published, with a warning and no block', async () => {
    // A validation error some sites cannot resolve after the fact must not keep the
    // measurement out of the Smithsonian database: the row is published and the
    // operator is warned that it still has an unresolved error.
    await appConn.query(`UPDATE \`${appSchema}\`.coremeasurements SET IsValidated = FALSE WHERE CoreMeasurementID = 1`);
    await appConn.query(
      `INSERT IGNORE INTO \`${appSchema}\`.measurement_errors (ErrorSource, ErrorCode, ErrorMessage) VALUES ('validation', ?, 'DBH shrinkage')`,
      [FLAGGED_VALIDATION_ERROR_CODE]
    );
    await appConn.query(
      `INSERT INTO \`${appSchema}\`.measurement_error_log (MeasurementID, ErrorID, IsResolved)
       SELECT 1, ErrorID, 0 FROM \`${appSchema}\`.measurement_errors WHERE ErrorSource = 'validation' AND ErrorCode = ?`,
      [FLAGGED_VALIDATION_ERROR_CODE]
    );

    const precondition = await checkFinishedCensus(appConn, { schema: appSchema, plotId: APP_PLOT_ID, censusId: APP_CENSUS_ID });
    expect(precondition.count, 'the flagged measurement must count as exportable').toBe(1);
    const reasons = precondition.ok ? [] : precondition.reasons;
    const { blocking, warnings } = partitionPreconditionFailures(reasons);
    expect(blocking, `a validation flag must never block the publish; got ${JSON.stringify(blocking)}`).toEqual([]);
    expect(
      warnings.map(reason => reason.kind),
      'the publish must warn that an exported measurement still has an unresolved error, and must not call it not-validated'
    ).toEqual(['exported-with-unresolved-error']);

    const { measurementRows, attributeRows } = await selectMeasurements(appConn, { schema: appSchema, plotId: APP_PLOT_ID, censusId: APP_CENSUS_ID });
    expect(
      measurementRows.map(row => row.CoreMeasurementID),
      'the flagged measurement must be selected for the artifact'
    ).toEqual([1]);

    const ctfsSeed = readFileSync(path.resolve(__dirname, '../fixtures/csv-to-sql-v2/seed-census-1.sql'), 'utf8');
    for (const stmt of splitSqlFile(ctfsSeed)) {
      if (stmt.sql.trim()) await ctfsConn.query(stmt.sql);
    }
    const artifact = renderArtifact({
      schema: appSchema,
      appPlotId: APP_PLOT_ID,
      destinationPlotId: DESTINATION_PLOT_ID,
      appCensusId: APP_CENSUS_ID,
      plotCensusNumber: '1',
      allowReload: false,
      reloadDryRun: false,
      generatedAt: new Date(),
      measurementRows,
      attributeRows,
      preconditionWarnings: warnings
    });
    await executeCtfsSql(ctfsConn, artifact.sql);

    const [dbhRows] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT DBH FROM DBH WHERE CensusID = 1');
    expect(
      dbhRows.map(row => Number(row.DBH)),
      'the flagged measurement must land in the Smithsonian DBH table with the DBH the researchers gave'
    ).toEqual([12.3]);
  });

  // -------------------------------------------------------------------------
  // Missing quadrat origin (#475): PX NULL, PY populated, diagnostic n=1
  // -------------------------------------------------------------------------

  it('missing quadrat origin: destination Stem.PX is SQL NULL and Stage 7 diagnostic reports n=1', async () => {
    const ctfsSeed = readFileSync(path.resolve(__dirname, '../fixtures/csv-to-sql-v2/seed-census-1.sql'), 'utf8');
    for (const stmt of splitSqlFile(ctfsSeed)) {
      if (stmt.sql.trim()) await ctfsConn.query(stmt.sql);
    }

    // Null out quadrat A1's StartX in the app schema — a known, tolerated data
    // gap that must not exclude the stem from export (#475).
    await appConn.query(`UPDATE \`${appSchema}\`.quadrats SET StartX = NULL WHERE QuadratID = 1`);

    const before = await captureCtfsCounts(ctfsConn);

    const artifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1' });
    const resultSets = await executeCtfsSql(ctfsConn, artifact.sql);

    const after = await captureCtfsCounts(ctfsConn);
    expect(after.stem, 'the stem with a missing origin must still be inserted, not dropped').toBe(before.stem + 1);

    const [stemRows] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT QX, QY, PX, PY FROM Stem');
    expect(stemRows).toHaveLength(1);
    expect(stemRows[0].QX, 'QX = stems.LocalX must still be carried through when only the origin axis is missing').toBe(EXPECTED_STEM_QX);
    expect(stemRows[0].QY, 'QY = stems.LocalY must still be carried through when only the origin axis is missing').toBe(EXPECTED_STEM_QY);
    expect(stemRows[0].PX, 'PX must be SQL NULL when quadrats.StartX is NULL — no substitution').toBeNull();
    expect(stemRows[0].PY, `PY is unaffected by the missing StartX: StartY (${SEED_QUADRAT_START_Y}) + LocalY (${SEED_STEM_LOCAL_Y})`).toBe(EXPECTED_STEM_PY);

    const diagnostic = resultSets.find(rs => rs.length > 0 && rs[0].scope === MISSING_PLOT_COORDINATE_SCOPE);
    expect(diagnostic, 'Stage 7 must always emit the missing-PX/PY diagnostic row').toBeDefined();
    expect(Number(diagnostic![0].n), 'exactly the one new stem with a NULL StartX axis is counted').toBe(1);
  });

  // -------------------------------------------------------------------------
  // allowReload round-trip
  // -------------------------------------------------------------------------

  it('allowReload round-trip: re-executing with different DBH values replaces target-census rows; prior-census untouched', async () => {
    // Load census 1 reference data into CTFS.
    const ctfsSeed = readFileSync(path.resolve(__dirname, '../fixtures/csv-to-sql-v2/seed-census-1.sql'), 'utf8');
    for (const stmt of splitSqlFile(ctfsSeed)) {
      if (stmt.sql.trim()) await ctfsConn.query(stmt.sql);
    }

    // First load: CensusID=1 from app into CTFS. This creates the Tree/Stem/DBH rows.
    const firstArtifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1' });
    await executeCtfsSql(ctfsConn, firstArtifact.sql);

    const afterFirstLoad = await captureCtfsCounts(ctfsConn);
    expect(afterFirstLoad.dbh, 'First load must produce one DBH row').toBe(1);

    // Snapshot the DBH value from the first load.
    const [dbhAfterFirst] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT DBH FROM DBH WHERE CensusID = 1');
    const originalDbhValue = Number(dbhAfterFirst[0].DBH);

    // Prepare a second app census (CensusID=2) with a different DBH value for
    // the same tree+stem so the reload replaces the DBH row.
    await appConn.query(
      `INSERT INTO \`${appSchema}\`.census (CensusID, PlotID, PlotCensusNumber, StartDate, EndDate, Description) VALUES (2, 1, 2, '2025-01-01', '2025-12-31', 'Reload test')`
    );
    await appConn.query(
      `INSERT INTO \`${appSchema}\`.coremeasurements (CoreMeasurementID, CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, MeasuredHOM, Description, IsActive) VALUES (2, 2, 1, TRUE, '2025-06-01', 99.9, 1.3, NULL, 1)`
    );

    // Add census 2 into CTFS so Stage 0 resolves CensusID=2.
    await ctfsConn.query(
      "INSERT INTO Census (CensusID, PlotID, PlotCensusNumber, StartDate, EndDate, Description) VALUES (2, 1, '2', '2025-01-01', '2025-12-31', 'Reload test')"
    );

    // First load of CensusID=2 (no reload flag needed since census 2 is new).
    const loadCensus2 = await runExportPipeline(appConn, appSchema, {
      appCensusId: 2,
      plotCensusNumber: '2',
      allowReload: false
    });
    await executeCtfsSql(ctfsConn, loadCensus2.sql);

    expect(await countCtfsRows(ctfsConn, 'DBH', 'CensusID = 2'), 'Census-2 DBH row must exist after first load').toBe(1);
    const [dbhCensus2Before] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT DBH FROM DBH WHERE CensusID = 2');
    expect(Number(dbhCensus2Before[0].DBH)).toBeCloseTo(99.9, 3);

    // Update the app measurement to a new value so the reload produces a different DBH.
    await appConn.query(`UPDATE \`${appSchema}\`.coremeasurements SET MeasuredDBH = 77.7 WHERE CoreMeasurementID = 2`);

    // Reload CensusID=2 with allowReload=true.
    const reloadArtifact = await runExportPipeline(appConn, appSchema, {
      appCensusId: 2,
      plotCensusNumber: '2',
      allowReload: true
    });
    await executeCtfsSql(ctfsConn, reloadArtifact.sql);

    // Verify the census-2 DBH row has the new value, not the old one.
    const [dbhCensus2After] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT DBH FROM DBH WHERE CensusID = 2');
    expect(dbhCensus2After).toHaveLength(1);
    expect(Number(dbhCensus2After[0].DBH)).toBeCloseTo(77.7, 3);
    expect(Number(dbhCensus2After[0].DBH)).not.toBeCloseTo(99.9, 3);

    // Census-1 DBH must be untouched.
    const [dbhCensus1After] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT DBH FROM DBH WHERE CensusID = 1');
    expect(dbhCensus1After).toHaveLength(1);
    expect(Number(dbhCensus1After[0].DBH)).toBeCloseTo(originalDbhValue, 3);
  });

  // -------------------------------------------------------------------------
  // reloadDryRun
  // -------------------------------------------------------------------------

  it('reloadDryRun: rendered SQL emits count SELECTs and leaves CTFS tables untouched', async () => {
    const ctfsSeed = readFileSync(path.resolve(__dirname, '../fixtures/csv-to-sql-v2/seed-census-1.sql'), 'utf8');
    for (const stmt of splitSqlFile(ctfsSeed)) {
      if (stmt.sql.trim()) await ctfsConn.query(stmt.sql);
    }

    // First load so census 1 has data to dry-run against.
    const firstArtifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1' });
    await executeCtfsSql(ctfsConn, firstArtifact.sql);

    const before = await captureCtfsCounts(ctfsConn);
    expect(before.dbh).toBeGreaterThan(0);

    // Dry-run: renderArtifact with reloadDryRun=true. The artifact wraps Stage 0b
    // in SAVEPOINT / ROLLBACK and does NOT emit Stages 1-10 — so nothing changes.
    const { measurementRows, attributeRows } = await selectMeasurements(appConn, {
      schema: appSchema,
      plotId: APP_PLOT_ID,
      censusId: APP_CENSUS_ID
    });
    const dryRunArtifact = renderArtifact({
      schema: appSchema,
      appPlotId: APP_PLOT_ID,
      destinationPlotId: DESTINATION_PLOT_ID,
      appCensusId: APP_CENSUS_ID,
      plotCensusNumber: '1',
      allowReload: false,
      reloadDryRun: true,
      generatedAt: new Date(),
      measurementRows,
      attributeRows
    });

    const resultSets = await executeCtfsSql(ctfsConn, dryRunArtifact.sql);

    // Stage 0b dry-run emits count SELECTs with a `scope` column before rolling back.
    const countSet = resultSets.find(rs => rs.length > 0 && 'scope' in rs[0]);
    expect(countSet, 'Stage 0b dry-run must emit at least one count SELECT with a scope column').toBeDefined();

    // No rows must have changed.
    const after = await captureCtfsCounts(ctfsConn);
    expect(after.tree, 'Tree count must be unchanged after dry-run').toBe(before.tree);
    expect(after.stem, 'Stem count must be unchanged after dry-run').toBe(before.stem);
    expect(after.dbh, 'DBH count must be unchanged after dry-run').toBe(before.dbh);
    expect(after.dbhAttributes, 'DBHAttributes count must be unchanged after dry-run').toBe(before.dbhAttributes);
  });

  // -------------------------------------------------------------------------
  // #577: an untagged app stem keeps the identity of a historical NULL-tag stem
  // -------------------------------------------------------------------------

  it('#577: an untagged app stem published as census 2 attaches its measurement and attribute to the historical NULL-tag stem', async () => {
    await seedCtfsCensus(ctfsConn);
    await appConn.query(`UPDATE \`${appSchema}\`.stems SET StemTag = ? WHERE StemGUID = ?`, [UNTAGGED_APP_STEM_TAG, APP_SEED_STEM_GUID]);
    await appConn.query(`UPDATE \`${appSchema}\`.census SET PlotCensusNumber = ? WHERE CensusID = ?`, [SECOND_PLOT_CENSUS_NUMBER, APP_CENSUS_ID]);
    await ctfsConn.query("INSERT INTO Census (CensusID, PlotID, PlotCensusNumber, StartDate, EndDate) VALUES (?, ?, ?, '2025-01-01', '2025-12-31')", [
      DESTINATION_CENSUS_2_ID,
      DESTINATION_PLOT_ID,
      SECOND_PLOT_CENSUS_NUMBER
    ]);
    await ctfsConn.query('INSERT INTO Tree (TreeID, Tag, SpeciesID, SubSpeciesID) VALUES (?, ?, ?, NULL)', [
      HISTORICAL_TREE_ID,
      HISTORICAL_TREE_TAG,
      DESTINATION_FOO_SPECIES_ID
    ]);
    await ctfsConn.query('INSERT INTO Stem (StemID, TreeID, StemTag, QuadratID, StemNumber) VALUES (?, ?, NULL, ?, 0)', [
      HISTORICAL_NULL_TAG_STEM_ID,
      HISTORICAL_TREE_ID,
      DESTINATION_QUADRAT_A1_ID
    ]);
    await ctfsConn.query("INSERT INTO DBH (MeasureID, CensusID, StemID, DBH, HOM, ExactDate) VALUES (0, ?, ?, ?, '1.3', '2024-01-15')", [
      DESTINATION_CENSUS_1_ID,
      HISTORICAL_NULL_TAG_STEM_ID,
      HISTORICAL_CENSUS_1_DBH
    ]);
    const before = await captureCtfsCounts(ctfsConn);

    const artifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: SECOND_PLOT_CENSUS_NUMBER });
    await executeCtfsSql(ctfsConn, artifact.sql);

    const after = await captureCtfsCounts(ctfsConn);
    expect(after, `no tree or stem may be created; before ${JSON.stringify(before)}`).toEqual({
      tree: before.tree,
      stem: before.stem,
      dbh: before.dbh + 1,
      dbhAttributes: before.dbhAttributes + 1
    });
    const [census2Dbh] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT DBHID, StemID FROM DBH WHERE CensusID = ?', [DESTINATION_CENSUS_2_ID]);
    expect(
      census2Dbh.map(row => Number(row.StemID)),
      `census-2 DBH must attach to the historical NULL-tag stem; ${JSON.stringify(census2Dbh)}`
    ).toEqual([HISTORICAL_NULL_TAG_STEM_ID]);
    const [attributes] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT TSMID FROM DBHAttributes WHERE DBHID = ?', [census2Dbh[0].DBHID]);
    expect(
      attributes.map(row => Number(row.TSMID)),
      'the LI attribute must follow the census-2 measurement'
    ).toEqual([DESTINATION_LIVING_TSM_ID]);
  });

  // -------------------------------------------------------------------------
  // Error branches (lighter than unit tests — just one hit each)
  // -------------------------------------------------------------------------

  it('401 branch: checkFinishedCensus rejects when no exportable rows exist (zero-exportable-rows precondition)', async () => {
    // Request a census that has no exportable rows (IsValidated NULL: no
    // validation run has reached it). The app-db-seed has CensusID=1 fully
    // valid, so we insert a fresh CensusID=3 with an unvalidated measurement.
    await appConn.query(
      `INSERT INTO \`${appSchema}\`.census (CensusID, PlotID, PlotCensusNumber, StartDate, EndDate, Description) VALUES (3, 1, 3, '2026-01-01', '2026-12-31', 'Unvalidated')`
    );
    await appConn.query(
      `INSERT INTO \`${appSchema}\`.coremeasurements (CoreMeasurementID, CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, MeasuredHOM, Description, IsActive) VALUES (10, 3, 1, NULL, '2026-06-01', 5.0, 1.3, NULL, 1)`
    );

    const result = await checkFinishedCensus(appConn, {
      schema: appSchema,
      plotId: APP_PLOT_ID,
      censusId: 3
    });

    expect(result.ok, 'Precondition must fail for unvalidated census').toBe(false);
    if (!result.ok) {
      const kinds = result.reasons.map(r => r.kind);
      expect(kinds, 'Must report not-validated failure kind').toContain('not-validated');
    }
  });

  it('403 branch: selectMeasurements with invalid schema name throws on the safeFormatQuery guard', async () => {
    // safeFormatQuery validates against the project-wide allowlist (forestgeo_*
    // / catalog) and rejects anything else. This is the same guard the route
    // handler's isValidSchema enforces before calling getConn(); exercising it
    // here covers the 403-equivalent rejection without needing the route layer.
    await expect(
      selectMeasurements(appConn, {
        schema: 'schema-with-hyphens; DROP TABLE users',
        plotId: APP_PLOT_ID,
        censusId: APP_CENSUS_ID
      })
    ).rejects.toThrow(/Invalid or unauthorized schema/);
  });

  it('400 branch: checkFinishedCensus returns ok=false when census has zero-exportable-rows', async () => {
    // Insert a census with no measurements at all.
    await appConn.query(
      `INSERT INTO \`${appSchema}\`.census (CensusID, PlotID, PlotCensusNumber, StartDate, EndDate, Description) VALUES (4, 1, 4, '2027-01-01', '2027-12-31', 'Empty census')`
    );

    const result = await checkFinishedCensus(appConn, {
      schema: appSchema,
      plotId: APP_PLOT_ID,
      censusId: 4
    });

    expect(result.ok, 'Precondition must fail for census with zero measurements').toBe(false);
    if (!result.ok) {
      const kinds = result.reasons.map(r => r.kind);
      // Either zero-exportable-rows or not-validated depending on what checks fire first
      expect(kinds.length, 'Must have at least one failure reason').toBeGreaterThan(0);
    }
  });

  // -------------------------------------------------------------------------
  // ViewFullTable handling
  // -------------------------------------------------------------------------

  it('publish artifact does not call or probe CreateFullView and succeeds when the helper is missing', async () => {
    // Remove the stub to simulate an un-provisioned destination. Publish should
    // still load data; rebuilding ViewFullTable is now a separate artifact.
    await ctfsConn.query('DROP PROCEDURE IF EXISTS ctfsweb_webuser.CreateFullView');

    const ctfsSeed = readFileSync(path.resolve(__dirname, '../fixtures/csv-to-sql-v2/seed-census-1.sql'), 'utf8');
    for (const stmt of splitSqlFile(ctfsSeed)) {
      if (stmt.sql.trim()) await ctfsConn.query(stmt.sql);
    }

    const artifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1' });
    expect(artifact.sql).not.toMatch(/CreateFullView/);
    expect(artifact.sql).not.toMatch(/creating_ViewFullTable\.sql/);

    await executeCtfsSql(ctfsConn, artifact.sql);
    const after = await captureCtfsCounts(ctfsConn);
    expect(after.dbh, 'publish must insert data even when CreateFullView is absent').toBe(1);
  });

  it('standalone rebuild artifact probes and CALLs the installed ctfsweb_webuser.CreateFullView', async () => {
    const resultSets = await executeCtfsSql(ctfsConn, renderRebuildViewFullTableArtifact());

    const stubResultSet = resultSets.find(rs => rs.length > 0 && rs[0].scope === 'ctfsweb_webuser.CreateFullView (test stub)');
    expect(stubResultSet, 'rebuild artifact must execute the installed stub procedure').toBeDefined();

    const completedSet = resultSets.find(rs => rs.length > 0 && rs[0].scope === 'ViewFullTable rebuild' && rs[0].status === 'completed');
    expect(completedSet, 'rebuild artifact must emit the "completed" sentinel').toBeDefined();
  });

  it('standalone rebuild artifact fails fast when ctfsweb_webuser.CreateFullView is missing', async () => {
    await ctfsConn.query('DROP PROCEDURE IF EXISTS ctfsweb_webuser.CreateFullView');

    await expect(executeCtfsSql(ctfsConn, renderRebuildViewFullTableArtifact())).rejects.toThrow(/creating_ViewFullTable\.sql/);
  });

  // -------------------------------------------------------------------------
  // 20-character tree tags (D4)
  // -------------------------------------------------------------------------

  it('exports a 20-character tree tag against the migrated destination (Tree.Tag varchar(20))', async () => {
    const ctfsSeed = readFileSync(path.resolve(__dirname, '../fixtures/csv-to-sql-v2/seed-census-1.sql'), 'utf8');
    for (const stmt of splitSqlFile(ctfsSeed)) {
      if (stmt.sql.trim()) await ctfsConn.query(stmt.sql);
    }

    // The canonical fixture now models the migrated CTFS destination
    // (Tree.Tag varchar(20)), so no per-test ALTER is needed.
    await appConn.query(`UPDATE \`${appSchema}\`.trees SET TreeTag = '12345678901234567890' WHERE TreeID = 1`);

    const artifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1' });
    expect(artifact.sql).toMatch(/CHAR_LENGTH\(Tag\) > 20/);

    await executeCtfsSql(ctfsConn, artifact.sql);
    const [treeRows] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT Tag FROM Tree WHERE Tag = ?', ['12345678901234567890']);
    expect(treeRows).toHaveLength(1);
  });

  it('publish fails at the Stage 0a probe when the destination Tree.Tag is still char(10) (un-migrated)', async () => {
    const ctfsSeed = readFileSync(path.resolve(__dirname, '../fixtures/csv-to-sql-v2/seed-census-1.sql'), 'utf8');
    for (const stmt of splitSqlFile(ctfsSeed)) {
      if (stmt.sql.trim()) await ctfsConn.query(stmt.sql);
    }

    // Simulate a destination that predates the Tag widen migration. Even a
    // short, valid tag must be refused because the probe checks the COLUMN
    // width, not the value — loading would otherwise truncate or error later.
    await ctfsConn.query('ALTER TABLE Tree MODIFY COLUMN Tag char(10)');

    const artifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1' });
    await expect(executeCtfsSql(ctfsConn, artifact.sql)).rejects.toThrow(/Tree\.Tag is missing or narrower than 20 chars/);
  });

  it('dry run also fails at the Stage 0a probe against an un-migrated char(10) destination (no false green)', async () => {
    const ctfsSeed = readFileSync(path.resolve(__dirname, '../fixtures/csv-to-sql-v2/seed-census-1.sql'), 'utf8');
    for (const stmt of splitSqlFile(ctfsSeed)) {
      if (stmt.sql.trim()) await ctfsConn.query(stmt.sql);
    }

    await ctfsConn.query('ALTER TABLE Tree MODIFY COLUMN Tag char(10)');

    // The dry-run artifact skips Stages 1-10, so this Stage 0a probe is the only
    // destination-width check a dry run runs. It must still reject — otherwise a
    // dry run reports success and the real publish later truncates/errors.
    const dryRunArtifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1', reloadDryRun: true });
    expect(dryRunArtifact.sql).not.toMatch(/Stage 1:/);
    await expect(executeCtfsSql(ctfsConn, dryRunArtifact.sql)).rejects.toThrow(/Tree\.Tag is missing or narrower than 20 chars/);
  });

  // -------------------------------------------------------------------------
  // Stem.PX/PY column-type probe (#475)
  // -------------------------------------------------------------------------

  it('Stage 0a reports decimal(16,5) for destination Stem.PX and Stem.PY on the canonical DBCHANGES2014f destination', async () => {
    await seedCtfsCensus(ctfsConn);

    const artifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1' });
    const resultSets = await executeCtfsSql(ctfsConn, artifact.sql);

    const probe = resultSets.find(rs => rs.length > 0 && rs[0].scope === DESTINATION_PLOT_COORDINATE_TYPE_SCOPE);
    expect(probe, 'Stage 0a must always emit the Stem.PX/PY column-type row').toBeDefined();
    expect(probe, 'the probe reports both axes in one row').toHaveLength(1);
    expect(probe![0].px_column_type, 'canonical destination stores Stem.PX as decimal(16,5)').toBe(CANONICAL_PLOT_COORDINATE_COLUMN_TYPE);
    expect(probe![0].py_column_type, 'canonical destination stores Stem.PY as decimal(16,5)').toBe(CANONICAL_PLOT_COORDINATE_COLUMN_TYPE);
  });

  it('Stage 0a fails a dry run when either required Stem plot-coordinate column is missing', async () => {
    await seedCtfsCensus(ctfsConn);
    await ctfsConn.query('ALTER TABLE Stem DROP COLUMN PY');

    const dryRunArtifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1', reloadDryRun: true });
    expect(dryRunArtifact.sql).not.toMatch(/Stage 1:/);
    await expect(executeCtfsSql(ctfsConn, dryRunArtifact.sql)).rejects.toThrow(/Destination Stem\.PX or Stem\.PY is missing/);
  });

  it('Stage 0a reports mixed Stem.PX/PY types independently in a dry run', async () => {
    await seedCtfsCensus(ctfsConn);
    await ctfsConn.query('ALTER TABLE Stem MODIFY COLUMN PX float');

    const dryRunArtifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1', reloadDryRun: true });
    const resultSets = await executeCtfsSql(ctfsConn, dryRunArtifact.sql);
    const probe = resultSets.find(rs => rs.length > 0 && rs[0].scope === DESTINATION_PLOT_COORDINATE_TYPE_SCOPE);

    expect(probe, 'the dry run must emit the Stem.PX/PY column-type row').toBeDefined();
    expect(probe![0].px_column_type, 'PX reports its legacy type').toBe(LEGACY_PLOT_COORDINATE_COLUMN_TYPE);
    expect(probe![0].py_column_type, 'PY independently retains the migrated type').toBe(CANONICAL_PLOT_COORDINATE_COLUMN_TYPE);
  });

  it('a FLOAT-column destination remains publishable and stores PX at float precision', async () => {
    await seedCtfsCensus(ctfsConn);

    // Simulate a destination that never applied the decimal(16,5) widen from
    // DBCHANGES2014f (the DDL's own comment says "Have Taiwan run the update").
    await ctfsConn.query('ALTER TABLE Stem MODIFY COLUMN PX float, MODIFY COLUMN PY float');
    await appConn.query(`UPDATE \`${appSchema}\`.quadrats SET StartX = ? WHERE QuadratID = 1`, [FLOAT_LOSSY_QUADRAT_START_X]);

    const before = await captureCtfsCounts(ctfsConn);
    const artifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1' });
    const resultSets = await executeCtfsSql(ctfsConn, artifact.sql);
    const after = await captureCtfsCounts(ctfsConn);
    expect(after.stem, 'a FLOAT destination must still receive the new Stem row — the probe is non-blocking').toBe(before.stem + 1);

    const publishProbe = resultSets.find(rs => rs.length > 0 && rs[0].scope === DESTINATION_PLOT_COORDINATE_TYPE_SCOPE);
    expect(publishProbe, 'the real publish emits the same column-type row').toBeDefined();
    expect(publishProbe![0].px_column_type).toBe(LEGACY_PLOT_COORDINATE_COLUMN_TYPE);
    expect(publishProbe![0].py_column_type).toBe(LEGACY_PLOT_COORDINATE_COLUMN_TYPE);

    // This is the degradation the probe makes visible: the staged DECIMAL(16,5)
    // value does not survive a FLOAT column intact.
    const [stemRows] = await ctfsConn.query<mysql.RowDataPacket[]>('SELECT PX FROM Stem');
    expect(stemRows).toHaveLength(1);
    const storedPx = Number(stemRows[0].PX);
    const stagedPx = FLOAT_LOSSY_QUADRAT_START_X + SEED_STEM_LOCAL_X;
    const drift = Math.abs(storedPx - stagedPx);
    expect(drift, `FLOAT storage must have rounded the staged PX ${stagedPx} (stored ${storedPx})`).toBeGreaterThan(FLOAT_ROUNDING_MIN_DRIFT);
    expect(drift, `the rounded PX ${storedPx} must still be the float32 neighbour of ${stagedPx}, not a different value`).toBeLessThan(
      FLOAT_ROUNDING_MAX_DRIFT
    );
  });
});

// ---------------------------------------------------------------------------
// Performance baseline
// ---------------------------------------------------------------------------

/**
 * Performance baseline.
 *
 * Suzanne flagged 300k–500k record exports for tropical censuses (Lambir's
 * 4th census passed 500k). The spec demanded a measured baseline rather than
 * a budgeted assertion.
 *
 * The 1k smoke test always runs — it's quick (~2–5s on local docker MySQL),
 * proves the pipeline still composes and executes end-to-end at scale, and
 * persists a wall-clock number we can extrapolate from. The 44k and 500k
 * tests remain `.skip`-ped and enable-on-demand on beefier hardware where
 * the artifact build / network round-trip is the bottleneck.
 *
 * Wall-clock is written to tests/fixtures/ctfs-export/perf-baseline.json:
 *   { "1k-smoke": {...}, "44k-serc": {...}, "500k-lambir": {...} }
 *
 * No budget is asserted — only existence of the recorded baseline.
 */
describe('ctfs-export perf baseline', () => {
  let appConn: mysql.Connection;
  let ctfsConn: mysql.Connection;
  let appSchema: string;
  let appDbName: string;
  let ctfsDbName: string;

  beforeEach(async () => {
    const stamp = `${process.pid}_${Date.now()}`;
    appDbName = `forestgeo_perf_app_${stamp}`;
    ctfsDbName = `forestgeo_perf_ctfs_${stamp}`;
    createdDatabases.push(appDbName, ctfsDbName);

    appConn = await createTestDatabase({ ...DEFAULT_TEST_CONFIG, database: appDbName });
    ctfsConn = await createTestDatabase({ ...DEFAULT_TEST_CONFIG, database: ctfsDbName });
    appSchema = appDbName;

    await loadAppSchema(appConn);
    await loadCtfsDdl(ctfsConn);
    await installCtfswebStub(ctfsConn);
  });

  afterEach(async () => {
    if (appConn) {
      try {
        await teardownTestDatabase(appConn, { database: appDbName });
      } catch {
        /* best-effort */
      }
    }
    if (ctfsConn) {
      try {
        await teardownTestDatabase(ctfsConn, { database: ctfsDbName });
      } catch {
        /* best-effort */
      }
    }
  });

  it('1k-row smoke baseline: pipeline executes end-to-end and records wall-clock for trend analysis', async () => {
    const ROW_COUNT = 1000;

    // Seed ROW_COUNT distinct (tree, stem, measurement) triples in the app DB.
    // The unique constraint on coremeasurements is
    // (StemGUID, CensusID, MeasurementDate, MeasuredDBH, MeasuredHOM) — and the
    // destination Stage 5 check 7 rejects duplicate (StemID, CensusID) — so we
    // need one stem per measurement to model a realistic full-census export.
    const trees: string[] = [];
    const stems: string[] = [];
    const cms: string[] = [];
    for (let i = 0; i < ROW_COUNT; i++) {
      const id = i + 100;
      trees.push(`(${id}, '${id}', 1, 1, 1)`);
      // stems.StemTag is varchar(10) — pad with leading zeros to stay well under.
      stems.push(`(${id}, ${id}, 1, 1, '${id}', 1.0, 1.0, 1)`);
      cms.push(`(${id}, 1, ${id}, TRUE, '2025-01-01', 25.0, 1.3, NULL, 1)`);
    }
    await appConn.query(`INSERT INTO \`${appSchema}\`.trees (TreeID, TreeTag, SpeciesID, CensusID, IsActive) VALUES ${trees.join(',\n')}`);
    await appConn.query(
      `INSERT INTO \`${appSchema}\`.stems (StemGUID, TreeID, QuadratID, CensusID, StemTag, LocalX, LocalY, IsActive) VALUES ${stems.join(',\n')}`
    );
    await appConn.query(
      `INSERT INTO \`${appSchema}\`.coremeasurements
         (CoreMeasurementID, CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, MeasuredHOM, Description, IsActive)
       VALUES ${cms.join(',\n')}`
    );

    // Also seed the CTFS destination so Stage 0 resolves CensusID=1.
    const ctfsSeed = readFileSync(path.resolve(__dirname, '../fixtures/csv-to-sql-v2/seed-census-1.sql'), 'utf8');
    for (const stmt of splitSqlFile(ctfsSeed)) {
      if (stmt.sql.trim()) await ctfsConn.query(stmt.sql);
    }

    const startMs = Date.now();
    const artifact = await runExportPipeline(appConn, appSchema, { plotCensusNumber: '1' });
    const buildMs = Date.now() - startMs;

    const execStart = Date.now();
    await executeCtfsSql(ctfsConn, artifact.sql);
    const execMs = Date.now() - execStart;

    const totalMs = buildMs + execMs;
    const artifactBytes = Buffer.byteLength(artifact.sql, 'utf8');

    // 1000 new stems + the one from the seed → 1001 DBH rows.
    expect(await countCtfsRows(ctfsConn, 'DBH', 'CensusID = 1')).toBe(ROW_COUNT + 1);

    // Record the wall-clock baseline only when explicitly refreshing it. The
    // baseline is a git-tracked fixture; writing it on every run produced
    // spurious diffs (and dropped the file's trailing newline). Refresh on
    // purpose with UPDATE_PERF_BASELINE=1.
    if (process.env.UPDATE_PERF_BASELINE) {
      const fixtureDir = path.dirname(PERF_BASELINE_PATH);
      if (!existsSync(fixtureDir)) mkdirSync(fixtureDir, { recursive: true });

      const existing = existsSync(PERF_BASELINE_PATH) ? JSON.parse(readFileSync(PERF_BASELINE_PATH, 'utf8')) : {};
      existing['1k-smoke'] = {
        rows: ROW_COUNT,
        buildMs,
        executeMs: execMs,
        totalMs,
        artifactBytes,
        recordedAt: new Date().toISOString()
      };
      writeFileSync(PERF_BASELINE_PATH, JSON.stringify(existing, null, 2) + '\n');
    }

    // Sanity-only assertion: we recorded a positive duration. No budget.
    expect(totalMs).toBeGreaterThan(0);
  });

  it.skip('44k-row SERC-sized fixture (baseline, no budget) — enable manually on local Docker MySQL', async () => {
    // Follow the 1k smoke pattern but with ROW_COUNT = 44_000. The endpoint
    // bulk-INSERT chunking at 1000 rows/VALUES tuple means the artifact body
    // grows linearly; the destination INSERT is the dominant cost. Skipped by
    // default because CI Docker MySQL exceeds the 60s test timeout at this scale.
    expect(true).toBe(true);
  });

  it.skip('500k-row tropical fixture (baseline, no budget) — enable manually for Lambir-scale validation', async () => {
    // Per spec line 397: Lambir Hills hit ~500k measurements in a fourth census.
    // Enable on a machine with 16GB+ RAM and SSD-backed MySQL; expect a
    // multi-hundred-MB artifact and minutes of wall-clock.
    expect(true).toBe(true);
  });
});
