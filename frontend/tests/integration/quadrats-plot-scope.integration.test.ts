/**
 * Quadrats belong to a plot — Integration Tests
 *
 * Two plots on one site may hold identical quadrats: the same names, positions and
 * sizes. The December 2026 demo needed this (one census file used in two plots), and
 * the second plot's quadrat upload failed with a bare 503 because the site-wide
 * uq_quadrats_full index on quadrats.unique_sig did not include PlotID. The per-plot
 * keys uq_quadrats_active_name (PlotID, QuadratName, IsActive) and unique_full_quadrat
 * already enforce what a plot's quadrats must not repeat.
 *
 * Prerequisites: docker compose up -d mysql
 *
 * Run in isolation:
 *   npx vitest run --config vitest.integration.config.mts tests/integration/quadrats-plot-scope.integration.test.ts
 */
import fs from 'fs';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { setupTestDatabase, teardownTestDatabase, type TestDatabaseConfig } from '../setup/local-db-setup';
import { UploadMode } from '@/config/uploadmodes';
import type { FileRow } from '@/config/macros/formdetails';
import { splitSqlFile } from '@/lib/provisioning/sql-runner';
import { SCHEMA_MIGRATION_MANIFEST } from '@/db/migrations/manifest';

// setupTestDatabase DROPs/CREATEs its schema; never run remote.
const TEST_DB_HOST = process.env.TEST_DB_HOST || 'localhost';
if (!['localhost', '127.0.0.1', '::1'].includes(TEST_DB_HOST)) {
  throw new Error(`[quadrats-plot-scope] Refusing to run: TEST_DB_HOST="${TEST_DB_HOST}" is not a local address.`);
}

const TRANSACTION_ID_PREFIX = 'quadrats-plot-scope-tx-';

const sharedState = vi.hoisted(() => ({
  connection: null as Connection | null,
  activeTransactionID: null as string | null,
  transactionCounter: 0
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
      if (sharedState.activeTransactionID) throw new Error('ConnectionManager mock: transaction already active');
      await sharedState.connection!.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await sharedState.connection!.beginTransaction();
      sharedState.transactionCounter += 1;
      sharedState.activeTransactionID = `${TRANSACTION_ID_PREFIX}${sharedState.transactionCounter}`;
      return sharedState.activeTransactionID;
    },
    commitTransaction: async (transactionID: string) => {
      if (transactionID !== sharedState.activeTransactionID) throw new Error('ConnectionManager mock: commit transactionID mismatch');
      await sharedState.connection!.commit();
      sharedState.activeTransactionID = null;
    },
    rollbackTransaction: async (transactionID: string) => {
      if (transactionID !== sharedState.activeTransactionID) throw new Error('ConnectionManager mock: rollback transactionID mismatch');
      await sharedState.connection!.rollback();
      sharedState.activeTransactionID = null;
    }
  };
  return { default: { getInstance: () => manager } };
});

vi.mock('@/ailogger', () => ({
  default: {
    info: (msg: string) => console.log(`[ailogger.info] ${msg}`),
    warn: (msg: string) => console.log(`[ailogger.warn] ${msg}`),
    error: (msg: string) => console.log(`[ailogger.error] ${msg}`)
  }
}));

import ConnectionManager from '@/lib/db/connectionmanager';
import { writeQuadratUpload } from '@/lib/ingestion/quadrat-write-boundary';

const QUADRAT_SIDE_METRES = 20;
const QUADRAT_AREA = String(QUADRAT_SIDE_METRES * QUADRAT_SIDE_METRES);
const DEMO_QUADRAT_NAMES = ['Q01', 'Q02', 'Q03', 'Q04', 'Q05', 'Q06', 'Q07', 'Q08', 'Q09', 'Q10'];
const PLOT_SIDE_METRES = 500;
const NO_OVERLAP_ACKNOWLEDGMENT = undefined;
const SOUTH_WEST_REFERENCE_CORNER = undefined;
const NO_UPLOAD_SESSION = null;

const SITE_WIDE_SIGNATURE_INDEX = 'uq_quadrats_full';
const PER_PLOT_NAME_INDEX = 'uq_quadrats_active_name';
const PER_PLOT_GEOMETRY_INDEX = 'unique_full_quadrat';
const DROP_SIGNATURE_INDEX_MIGRATION_ID = '2026-12-11-01-drop-quadrats-site-wide-signature-index';

/** The demo file: ten quadrats in one row, with Area filled and QuadratShape left blank, as the dev upload was. */
function demoQuadratRows(): FileRow[] {
  return DEMO_QUADRAT_NAMES.map((quadrat, index) => ({
    quadrat,
    startx: String(index * QUADRAT_SIDE_METRES),
    starty: '0',
    dimx: String(QUADRAT_SIDE_METRES),
    dimy: String(QUADRAT_SIDE_METRES),
    area: QUADRAT_AREA,
    quadratshape: null
  }));
}

describe('quadrats are scoped to their plot', () => {
  let connection: Connection;
  let config: TestDatabaseConfig;
  let schema: string;
  let plotAID: number;
  let plotBID: number;

  const connectionManager = ConnectionManager.getInstance();

  async function insertPlot(plotName: string): Promise<number> {
    const [result] = await connection.query<ResultSetHeader>(
      `INSERT INTO plots (PlotName, LocationName, CountryName, DimensionX, DimensionY, Area, GlobalX, GlobalY, GlobalZ, PlotShape, PlotDescription)
       VALUES (?, 'Test Location', 'Panama', ?, ?, ?, 0, 0, 0, 'square', 'quadrat plot-scope test plot')`,
      [plotName, PLOT_SIDE_METRES, PLOT_SIDE_METRES, PLOT_SIDE_METRES * PLOT_SIDE_METRES]
    );
    return result.insertId;
  }

  /** One Revisions request, committed or rolled back as sqlpacketload does. */
  async function uploadRevisions(plotID: number, rows: FileRow[]) {
    const transactionID = await connectionManager.beginTransaction();
    try {
      const result = await writeQuadratUpload(
        connectionManager,
        schema,
        plotID,
        rows,
        UploadMode.REVISIONS,
        NO_OVERLAP_ACKNOWLEDGMENT,
        SOUTH_WEST_REFERENCE_CORNER,
        NO_UPLOAD_SESSION,
        transactionID
      );
      await connectionManager.commitTransaction(transactionID);
      return result;
    } catch (error) {
      await connectionManager.rollbackTransaction(transactionID);
      throw error;
    }
  }

  async function activeQuadrats(plotID: number) {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT QuadratName, StartX, StartY, DimensionX, DimensionY, Area, QuadratShape
       FROM quadrats WHERE PlotID = ? AND IsActive = 1 ORDER BY QuadratName`,
      [plotID]
    );
    return rows.map(row => ({ ...row }));
  }

  async function quadratIndexNames(): Promise<string[]> {
    const [rows] = await connection.query<RowDataPacket[]>(
      `SELECT DISTINCT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'quadrats'`,
      [schema]
    );
    return rows.map(row => String(row.INDEX_NAME));
  }

  beforeAll(async () => {
    const setup = await setupTestDatabase();
    connection = setup.connection;
    config = setup.config;
    schema = setup.config.database;
    sharedState.connection = connection;
    plotAID = await insertPlot('Demo December');
    plotBID = await insertPlot('Rehearsal December');
  }, 120000);

  afterAll(async () => {
    sharedState.connection = null;
    await teardownTestDatabase(connection, config);
  });

  it('accepts a Revisions upload into a second plot whose quadrats are identical to another plot’s', async () => {
    const plotAResult = await uploadRevisions(plotAID, demoQuadratRows());
    expect(plotAResult.insertedCount, 'the first plot starts empty, so every row is new').toBe(DEMO_QUADRAT_NAMES.length);
    const plotAQuadratsBefore = await activeQuadrats(plotAID);

    // On dev this request failed on Duplicate entry ... for key 'quadrats.uq_quadrats_full' and nothing was written.
    const plotBResult = await uploadRevisions(plotBID, demoQuadratRows());

    expect(plotBResult.insertedCount, 'the second plot is a different plot, so the same rows are new quadrats there').toBe(DEMO_QUADRAT_NAMES.length);
    const plotBQuadrats = await activeQuadrats(plotBID);
    expect(plotBQuadrats, 'the second plot holds the same ten quadrats as the first').toEqual(plotAQuadratsBefore);
    expect(await activeQuadrats(plotAID), 'the second upload must not change the first plot').toEqual(plotAQuadratsBefore);
  });

  it('still refuses a second active quadrat with the same name in the same plot', async () => {
    const [firstRow] = demoQuadratRows();
    await expect(
      connection.query(
        `INSERT INTO quadrats (PlotID, QuadratName, StartX, StartY, DimensionX, DimensionY, Area, QuadratShape, IsActive)
         VALUES (?, ?, 400, 400, 20, 20, 400, NULL, 1)`,
        [plotAID, firstRow.quadrat]
      ),
      'uq_quadrats_active_name keeps one active quadrat per name in a plot'
    ).rejects.toThrow(new RegExp(PER_PLOT_NAME_INDEX));
  });

  it('a schema built from tablestructures.sql keeps the per-plot keys and has no site-wide signature key', async () => {
    const indexNames = await quadratIndexNames();
    expect(indexNames, 'per-plot name key').toContain(PER_PLOT_NAME_INDEX);
    expect(indexNames, 'per-plot geometry key').toContain(PER_PLOT_GEOMETRY_INDEX);
    expect(indexNames, 'the site-wide signature key blocks identical quadrats in two plots').not.toContain(SITE_WIDE_SIGNATURE_INDEX);
  });

  it('the migration drops the site-wide signature key from a schema that has it, and a second run changes nothing', async () => {
    const migration = SCHEMA_MIGRATION_MANIFEST.find(entry => entry.id === DROP_SIGNATURE_INDEX_MIGRATION_ID);
    expect(migration, `manifest entry ${DROP_SIGNATURE_INDEX_MIGRATION_ID}`).toBeDefined();
    const migrationSQL = fs.readFileSync(path.join(process.cwd(), 'db', 'migrations', migration!.file), 'utf8');

    // A live schema still carries the index; recreate it here as provisioning used to.
    const [plotBQuadrats] = await connection.query<RowDataPacket[]>(`SELECT COUNT(*) AS count FROM quadrats WHERE PlotID = ?`, [plotBID]);
    await connection.query(`DELETE FROM quadrats WHERE PlotID = ?`, [plotBID]);
    await connection.query(`ALTER TABLE quadrats ADD CONSTRAINT ${SITE_WIDE_SIGNATURE_INDEX} UNIQUE (unique_sig)`);
    expect(await quadratIndexNames()).toContain(SITE_WIDE_SIGNATURE_INDEX);
    expect(Number(plotBQuadrats[0].count)).toBe(DEMO_QUADRAT_NAMES.length);

    for (const statement of splitSqlFile(migrationSQL)) await connection.query(statement.sql);
    const afterFirstRun = await quadratIndexNames();
    expect(afterFirstRun).not.toContain(SITE_WIDE_SIGNATURE_INDEX);
    expect(afterFirstRun).toContain(PER_PLOT_NAME_INDEX);
    expect(afterFirstRun).toContain(PER_PLOT_GEOMETRY_INDEX);

    for (const statement of splitSqlFile(migrationSQL)) await connection.query(statement.sql);
    expect((await quadratIndexNames()).sort()).toEqual([...afterFirstRun].sort());

    // With the index gone, the demo plot's identical upload goes through again.
    const result = await uploadRevisions(plotBID, demoQuadratRows());
    expect(result.insertedCount).toBe(DEMO_QUADRAT_NAMES.length);
  });
});
