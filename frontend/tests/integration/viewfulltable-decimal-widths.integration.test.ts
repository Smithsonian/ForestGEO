/**
 * viewfulltable stores copies of DECIMAL(12,6) source columns. A copy narrower than its source clips values >= 10000
 * through the INSERT IGNORE refresh (DBH 12000 read back as 9999.999999). On real MySQL: a schema built from
 * tablestructures.sql keeps the full values through both refresh paths, and the manifest migration widens old
 * DECIMAL(10,6) tables, never narrows a wider column, converges a partial state and is a no-op when run again.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import { insertDirectMeasurements, setupTestDatabase, teardownTestDatabase, type TestData, type TestDatabaseConfig } from '../setup/local-db-setup';
import {
  applyPendingMigrations,
  auditSchemaContract,
  LEDGER_TABLE,
  loadMigrationSources,
  type MigrationSource,
  type SqlExecutor
} from '@/scripts/apply-schema-migrations';
import { refreshViewFullTableForScope } from '@/lib/measurementviewrefresh';
import type ConnectionManager from '@/lib/db/connectionmanager';
import type { SchemaQueryRow } from '@/lib/db/schema-contract';

const MIGRATION_ID = '2026-12-08-01-widen-viewfulltable-decimals';
const VIEW_TABLE = 'viewfulltable';
const SETUP_TIMEOUT_MS = 120_000;
const CLIPPED_VALUE = 9999.999999;
const CREATE_TIME_RESOLUTION_MS = 1100;
const SPECIES_CODE_INDEX = 0;
const TREE_TAG = 'WIDTH1';
const STEM_TAG = 'S1';
const MEASUREMENT_DATE = '2024-06-15';

const CANONICAL_TYPE = 'decimal(12,6)';
const OLD_TYPE = 'decimal(10,6)';
const WIDER_TYPE = 'decimal(15,6)';

const STORED_VALUES = {
  MeasuredDBH: 12000,
  MeasuredHOM: 10500.5,
  StemLocalX: 10500.25,
  StemLocalY: 10750.75,
  QuadratStartX: 11000.125,
  QuadratStartY: 12000.5,
  QuadratArea: 15000,
  PlotArea: 250000
};
type WidenedColumn = keyof typeof STORED_VALUES;
const WIDENED_COLUMNS = Object.keys(STORED_VALUES) as WidenedColumn[];

let connection: Connection;
let config: TestDatabaseConfig;
let testData: TestData;
let schema: string;
let plotID: number;
let censusID: number;
let coreMeasurementID: number;
let migrationSource: MigrationSource;

function connectionExecutor(target: Connection): SqlExecutor {
  return async (sql: string, params?: unknown[]): Promise<SchemaQueryRow[]> => {
    const [rows] = await target.query(sql, params ?? []);
    return Array.isArray(rows) ? (rows as SchemaQueryRow[]) : [];
  };
}

const connectionManagerOverTestConnection = {
  executeQuery: async (query: string, params?: unknown[]) => (await connection.query(query, params ?? []))[0]
} as unknown as ConnectionManager;

async function columnTypes(): Promise<Record<string, string>> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT COLUMN_NAME AS columnName, COLUMN_TYPE AS columnType FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME IN (?)`,
    [schema, VIEW_TABLE, WIDENED_COLUMNS]
  );
  const types = Object.fromEntries(rows.map(row => [String(row.columnName), String(row.columnType)]));
  console.log(`[viewfulltable widths] ${JSON.stringify(types)}`);
  return types;
}

async function columnOrder(): Promise<string[]> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT COLUMN_NAME AS columnName FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
    [schema, VIEW_TABLE]
  );
  return rows.map(row => String(row.columnName));
}

async function tableCreateTime(): Promise<number> {
  const [rows] = await connection.query<RowDataPacket[]>(
    `SELECT CREATE_TIME AS createTime FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    [schema, VIEW_TABLE]
  );
  return new Date(rows[0].createTime).getTime();
}

async function storedRow(): Promise<Record<string, unknown>> {
  const [rows] = await connection.query<RowDataPacket[]>(`SELECT * FROM ${VIEW_TABLE} WHERE CoreMeasurementID = ?`, [coreMeasurementID]);
  expect(rows, `viewfulltable row for CoreMeasurementID ${coreMeasurementID}`).toHaveLength(1);
  console.log(`[viewfulltable widths] stored row ${JSON.stringify(Object.fromEntries(WIDENED_COLUMNS.map(column => [column, rows[0][column]])))}`);
  return rows[0];
}

function expectedWidenedValues(): Record<WidenedColumn, number> {
  return { ...STORED_VALUES };
}

function widenedValuesOf(row: Record<string, unknown>): Record<WidenedColumn, number> {
  return Object.fromEntries(WIDENED_COLUMNS.map(column => [column, Number(row[column])])) as Record<WidenedColumn, number>;
}

async function setColumnTypes(types: Partial<Record<WidenedColumn, string>>): Promise<void> {
  await connection.query(`TRUNCATE TABLE ${VIEW_TABLE}`);
  const clauses = Object.entries(types).map(([column, type]) => `MODIFY COLUMN \`${column}\` ${type} NULL`);
  await connection.query(`ALTER TABLE ${VIEW_TABLE} ${clauses.join(', ')}`);
}

function allColumns(type: string): Record<WidenedColumn, string> {
  return Object.fromEntries(WIDENED_COLUMNS.map(column => [column, type])) as Record<WidenedColumn, string>;
}

async function applyMigration(): Promise<void> {
  await connection.query(`DELETE FROM ${LEDGER_TABLE} WHERE MigrationID = ?`, [MIGRATION_ID]).catch(() => undefined);
  const result = await applyPendingMigrations(connectionExecutor(connection), schema, [migrationSource]);
  console.log(`[viewfulltable widths] apply ${JSON.stringify(result)}`);
  expect(result.failed, 'migration must apply without error').toBeNull();
}

async function refreshWithProcedure(): Promise<void> {
  await connection.query('CALL RefreshViewFullTable()');
}

async function refreshForScope(): Promise<void> {
  await connection.query(`DELETE FROM ${VIEW_TABLE}`);
  await refreshViewFullTableForScope(connectionManagerOverTestConnection, schema, plotID, censusID);
}

async function viewFullTableDrift(): Promise<string[]> {
  const audit = await auditSchemaContract(connectionExecutor(connection), schema, []);
  const drift = audit.contractFailures.filter(failure => failure.table.toLowerCase() === VIEW_TABLE);
  console.log(`[viewfulltable widths] contract drift ${JSON.stringify(drift)}`);
  return drift.map(failure => `${failure.object}: expected ${failure.expected}, actual ${failure.actual}`);
}

beforeAll(async () => {
  const setup = await setupTestDatabase();
  connection = setup.connection;
  config = setup.config;
  testData = setup.testData;
  schema = config.database;
  plotID = testData.plots[0].plotID;
  censusID = testData.census[0].censusID;

  const source = loadMigrationSources().find(candidate => candidate.id === MIGRATION_ID);
  if (!source) throw new Error(`Migration ${MIGRATION_ID} is not listed in db/migrations/manifest.ts (or its file is missing).`);
  migrationSource = source;

  const quadrat = testData.quadrats[0];
  await connection.query('UPDATE plots SET Area = ? WHERE PlotID = ?', [STORED_VALUES.PlotArea, plotID]);
  await connection.query('UPDATE quadrats SET StartX = ?, StartY = ?, Area = ? WHERE PlotID = ? AND QuadratName = ?', [
    STORED_VALUES.QuadratStartX,
    STORED_VALUES.QuadratStartY,
    STORED_VALUES.QuadratArea,
    plotID,
    quadrat.QuadratName
  ]);
  const { coreMeasurementIDs } = await insertDirectMeasurements(connection, testData, censusID, [
    {
      treeTag: TREE_TAG,
      stemTag: STEM_TAG,
      speciesCode: testData.species[SPECIES_CODE_INDEX].SpeciesCode,
      quadratName: quadrat.QuadratName,
      x: STORED_VALUES.StemLocalX,
      y: STORED_VALUES.StemLocalY,
      dbh: STORED_VALUES.MeasuredDBH,
      hom: STORED_VALUES.MeasuredHOM,
      date: MEASUREMENT_DATE
    }
  ]);
  coreMeasurementID = coreMeasurementIDs[0];
}, SETUP_TIMEOUT_MS);

afterAll(async () => {
  await teardownTestDatabase(connection, config);
});

describe('viewfulltable on a schema built from tablestructures.sql', () => {
  it('declares all eight copies as wide as their DECIMAL(12,6) sources', async () => {
    expect(await columnTypes()).toEqual(allColumns(CANONICAL_TYPE));
  });

  it('keeps values of 10000 and above through CALL RefreshViewFullTable()', async () => {
    await refreshWithProcedure();
    expect(widenedValuesOf(await storedRow())).toEqual(expectedWidenedValues());
  });

  it('keeps values of 10000 and above through refreshViewFullTableForScope', async () => {
    await refreshForScope();
    expect(widenedValuesOf(await storedRow())).toEqual(expectedWidenedValues());
  });
});

describe('migration 2026-12-08-01', () => {
  it('widens all eight columns from the old widths, keeps stored rows, fixes clipped values on the next refresh, and is a no-op the second time', async () => {
    await setColumnTypes(allColumns(OLD_TYPE));
    await refreshWithProcedure();
    const clippedRow = await storedRow();
    expect(Number(clippedRow.MeasuredDBH), 'precondition: the old width clips DBH 12000').toBe(CLIPPED_VALUE);
    const orderBefore = await columnOrder();

    await applyMigration();
    expect(await columnTypes()).toEqual(allColumns(CANONICAL_TYPE));
    expect(await columnOrder(), 'column order unchanged').toEqual(orderBefore);
    expect(await storedRow(), 'existing rows keep every value').toEqual(clippedRow);

    await refreshWithProcedure();
    expect(widenedValuesOf(await storedRow())).toEqual(expectedWidenedValues());

    const createTimeAfterFirstRun = await tableCreateTime();
    await new Promise(resolve => setTimeout(resolve, CREATE_TIME_RESOLUTION_MS));
    await applyMigration();
    expect(await tableCreateTime(), 'second run must not rebuild the table').toBe(createTimeAfterFirstRun);
    expect(await columnTypes()).toEqual(allColumns(CANONICAL_TYPE));
  });

  it('rebuilds the table on the first run, so an unchanged create time proves the second run altered nothing', async () => {
    await setColumnTypes(allColumns(OLD_TYPE));
    const createTimeBefore = await tableCreateTime();
    await new Promise(resolve => setTimeout(resolve, CREATE_TIME_RESOLUTION_MS));
    await applyMigration();
    expect(await tableCreateTime()).toBeGreaterThan(createTimeBefore);
  });

  it('converges a partially widened table and leaves a column that is already wider untouched', async () => {
    await setColumnTypes({ ...allColumns(CANONICAL_TYPE), MeasuredDBH: OLD_TYPE, QuadratArea: OLD_TYPE, PlotArea: WIDER_TYPE });

    await applyMigration();

    expect(await columnTypes()).toEqual({ ...allColumns(CANONICAL_TYPE), PlotArea: WIDER_TYPE });
  });

  it('leaves viewfulltable matching the schema contract once applied, where the old widths drift', async () => {
    await setColumnTypes(allColumns(OLD_TYPE));
    expect((await viewFullTableDrift()).length, 'precondition: old widths are drift').toBeGreaterThanOrEqual(WIDENED_COLUMNS.length);

    await applyMigration();

    expect(await viewFullTableDrift()).toEqual([]);
  });
});
