/**
 * Attribute CLEAN_REUPLOAD must not drop codes that measurements still use — Integration Tests
 *
 * cmattributes.Code has no foreign key on purpose (invalid codes stay visible so they can be
 * corrected), so deleting an `attributes` row never fails or cascades: measurements simply end up
 * pointing at a code that no longer exists. These tests run the real writer against real MySQL and
 * pin that a clean re-upload which would delete an in-use code is refused, and that every other
 * clean re-upload still works.
 *
 * Prerequisites: docker compose up -d mysql
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Connection, type RowDataPacket } from 'mysql2/promise';
import { setupTestDatabase, teardownTestDatabase, type TestData, type TestDatabaseConfig } from '../setup/local-db-setup';
import { UploadMode } from '@/config/uploadmodes';
import type { FileRow } from '@/config/macros/formdetails';

const TEST_DB_HOST = process.env.TEST_DB_HOST || 'localhost';

if (!['localhost', '127.0.0.1', '::1'].includes(TEST_DB_HOST)) {
  throw new Error(
    `[attribute-clean-reupload] Refusing to run: TEST_DB_HOST="${TEST_DB_HOST}" is not a local address. ` +
      `This suite drops and recreates its test schema and must only run against a local test database.`
  );
}

const TRANSACTION_ID_PREFIX = 'attribute-clean-reupload-tx-';

const sharedState = vi.hoisted(() => ({
  connection: null as Connection | null,
  activeTransactionID: null as string | null,
  transactionCounter: 0,
  /** Every statement the writers issued, so "did this request delete?" is directly observable. */
  statements: [] as string[],
  /** Named locks taken inside the active transaction; released when it ends, as ConnectionManager does. */
  heldLockNames: [] as string[],
  /** Runs after each writer statement, so a test can act from another connection mid-request. */
  statementObserver: null as ((statement: string) => Promise<void>) | null
}));

vi.mock('@/lib/db/connectionmanager', () => {
  const manager = {
    executeQuery: async (query: string, params?: unknown[], transactionID?: string) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (transactionID && transactionID !== sharedState.activeTransactionID) {
        throw new Error(`ConnectionManager mock: transactionID mismatch (got "${transactionID}", active "${sharedState.activeTransactionID}")`);
      }
      sharedState.statements.push(query);
      const [rows] = await sharedState.connection.query(query, (params as unknown[]) ?? []);
      if (sharedState.statementObserver) await sharedState.statementObserver(query);
      return rows;
    },
    acquireApplicationLock: async (lockName: string, transactionID: string, timeoutMs: number) => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (transactionID !== sharedState.activeTransactionID) throw new Error('ConnectionManager mock: lock transactionID mismatch');
      const [rows] = await sharedState.connection.query<RowDataPacket[]>('SELECT GET_LOCK(?, ?) AS acquired', [lockName, Math.ceil(timeoutMs / 1000)]);
      const acquired = rows[0].acquired === 1;
      if (acquired) sharedState.heldLockNames.push(lockName);
      return acquired;
    },
    beginTransaction: async () => {
      if (!sharedState.connection) throw new Error('Test DB connection not initialized');
      if (sharedState.activeTransactionID) throw new Error('ConnectionManager mock: transaction already active');
      // ConnectionManager.beginTransaction runs every transaction at READ COMMITTED; the
      // replacement claim depends on it to see a marker committed while it waited.
      await sharedState.connection.query('SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await sharedState.connection.beginTransaction();
      sharedState.transactionCounter += 1;
      sharedState.activeTransactionID = `${TRANSACTION_ID_PREFIX}${sharedState.transactionCounter}`;
      return sharedState.activeTransactionID;
    },
    commitTransaction: async (transactionID: string) => {
      if (transactionID !== sharedState.activeTransactionID) throw new Error('ConnectionManager mock: commit transactionID mismatch');
      await sharedState.connection!.commit();
      await releaseHeldLocks();
      sharedState.activeTransactionID = null;
    },
    rollbackTransaction: async (transactionID: string) => {
      if (transactionID !== sharedState.activeTransactionID) throw new Error('ConnectionManager mock: rollback transactionID mismatch');
      await sharedState.connection!.rollback();
      await releaseHeldLocks();
      sharedState.activeTransactionID = null;
    }
  };
  async function releaseHeldLocks(): Promise<void> {
    for (const lockName of sharedState.heldLockNames.splice(0)) {
      await sharedState.connection!.query('SELECT RELEASE_LOCK(?)', [lockName]);
    }
  }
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
import { upsertAttributeRows } from '@/lib/uploads/reference-data-writers';
import { UploadRefusedError } from '@/lib/uploads/upload-refused-error';
import { ensureUploadSessionsTable } from '@/config/uploadsessiontracker';
import { resetUploadSessionReplacementMarkerCacheForTests } from '@/lib/uploads/upload-session-replacement-marker';

const SESSION_ID = 'attribute-in-use-session';
const SESSION_USER = 'attribute-clean-reupload-test@forestgeo.test';
const TEST_CHANGED_BY = 'integration-test-user';
const ATTRIBUTE_STATUS = 'alive';
const ACTIVE = 1;
const INACTIVE = 0;

const IN_USE_CODE = 'INUSE1';
const OTHER_IN_USE_CODE = 'INUSE2';
const UNUSED_CODE = 'UNUSED1';
const NEW_CODE = 'FRESH1';
const ORPHAN_CODE = 'ORPHAN1';

const RESET_TABLES_IN_ORDER = ['cmattributes', 'coremeasurements', 'attributes', 'upload_sessions', 'unifiedchangelog'];

function attributeRow(code: string): FileRow {
  return { code, description: `description for ${code}`, status: ATTRIBUTE_STATUS };
}

describe('attribute CLEAN_REUPLOAD keeps the codes that measurements use', () => {
  let connection: Connection;
  let config: TestDatabaseConfig;
  let testData: TestData;
  let schema: string;
  let censusID: number;
  let plotID: number;

  const connectionManager = ConnectionManager.getInstance();

  beforeAll(async () => {
    const setup = await setupTestDatabase();
    connection = setup.connection;
    config = setup.config;
    testData = setup.testData;
    schema = setup.config.database;
    plotID = testData.plots[0].plotID;
    censusID = testData.census[0].censusID;
    sharedState.connection = connection;
    await ensureUploadSessionsTable(schema);
    console.log(`[setup] schema=${schema} plotID=${plotID} censusID=${censusID}`);
  }, 90000);

  afterAll(async () => {
    sharedState.connection = null;
    await teardownTestDatabase(connection, config);
  });

  beforeEach(async () => {
    if (sharedState.activeTransactionID) {
      await connection.rollback();
      sharedState.activeTransactionID = null;
    }
    for (const table of RESET_TABLES_IN_ORDER) {
      await connection.query(`DELETE FROM ${table}`);
    }
    sharedState.statements = [];
    resetUploadSessionReplacementMarkerCacheForTests();
    await connection.query(`INSERT INTO upload_sessions (session_id, schema_name, plot_id, census_id, user_id, state) VALUES (?, ?, ?, ?, ?, 'uploading')`, [
      SESSION_ID,
      schema,
      plotID,
      censusID,
      SESSION_USER
    ]);
  });

  async function seedAttribute(code: string, isActive: number = ACTIVE): Promise<void> {
    await connection.query(`INSERT INTO attributes (Code, Description, Status, IsActive) VALUES (?, ?, ?, ?)`, [
      code,
      `seeded ${code}`,
      ATTRIBUTE_STATUS,
      isActive
    ]);
  }

  /** A measurement that carries `code`, the way ingestion links a measurement to its attribute: by code text only. */
  async function seedMeasurementUsingCode(code: string): Promise<void> {
    const [measurement] = await connection.query<RowDataPacket[] & { insertId: number }>(
      `INSERT INTO coremeasurements (CensusID, MeasurementDate, IsActive) VALUES (?, '2024-06-01', 1)`,
      [censusID]
    );
    await connection.query(`INSERT INTO cmattributes (CoreMeasurementID, Code) VALUES (?, ?)`, [
      (measurement as unknown as { insertId: number }).insertId,
      code
    ]);
  }

  async function cleanReupload(codes: string[], rows: FileRow[] = codes.map(attributeRow)) {
    const transactionID = await connectionManager.beginTransaction();
    try {
      const result = await upsertAttributeRows(connectionManager, schema, rows, UploadMode.CLEAN_REUPLOAD, SESSION_ID, transactionID, TEST_CHANGED_BY);
      await connectionManager.commitTransaction(transactionID);
      return result;
    } catch (error) {
      await connectionManager.rollbackTransaction(transactionID);
      throw error;
    }
  }

  async function activeAttributeCodes(): Promise<string[]> {
    const [rows] = await connection.query<RowDataPacket[]>(`SELECT Code FROM attributes WHERE IsActive = 1 ORDER BY Code`);
    return rows.map(row => String(row.Code));
  }

  function attributeDeleteStatements(): string[] {
    return sharedState.statements.filter(statement => /^\s*DELETE FROM \S+\.attributes\b/i.test(statement));
  }

  async function attemptRefusedCleanReupload(codes: string[], rows?: FileRow[]): Promise<UploadRefusedError> {
    const outcome = await cleanReupload(codes, rows).then(
      result => ({ result }),
      (error: unknown) => ({ error })
    );
    expect(
      outcome,
      `a clean re-upload of ${JSON.stringify(rows ?? codes)} should have been refused; statements: ${sharedState.statements.join(' | ')}`
    ).toHaveProperty('error');
    const { error } = outcome as { error: unknown };
    expect(error).toBeInstanceOf(UploadRefusedError);
    return error as UploadRefusedError;
  }

  it('refuses a file that is missing a code a measurement uses, names the code, and changes nothing', async () => {
    await seedAttribute(IN_USE_CODE);
    await seedAttribute(UNUSED_CODE);
    await seedMeasurementUsingCode(IN_USE_CODE);

    const refusal = await attemptRefusedCleanReupload([NEW_CODE]);

    expect(refusal.message).toContain(IN_USE_CODE);
    expect(refusal.message).not.toContain(UNUSED_CODE);
    expect(await activeAttributeCodes(), 'refusal must leave every attribute in place').toEqual([IN_USE_CODE, UNUSED_CODE].sort());
    expect(attributeDeleteStatements(), 'nothing may be deleted on refusal').toEqual([]);
  });

  it('names every missing in-use code, not only the first', async () => {
    await seedAttribute(IN_USE_CODE);
    await seedAttribute(OTHER_IN_USE_CODE);
    await seedMeasurementUsingCode(IN_USE_CODE);
    await seedMeasurementUsingCode(OTHER_IN_USE_CODE);

    const refusal = await attemptRefusedCleanReupload([NEW_CODE]);

    expect(refusal.message).toContain(IN_USE_CODE);
    expect(refusal.message).toContain(OTHER_IN_USE_CODE);
  });

  it('refuses a file whose only rows have blank codes when a code is in use, because blank rows are skipped, not inserted', async () => {
    await seedAttribute(IN_USE_CODE);
    await seedMeasurementUsingCode(IN_USE_CODE);

    const refusal = await attemptRefusedCleanReupload([], [{ code: '   ', description: 'blank code row', status: ATTRIBUTE_STATUS }]);

    expect(refusal.message).toContain(IN_USE_CODE);
    expect(await activeAttributeCodes()).toEqual([IN_USE_CODE]);
  });

  it('accepts a file that keeps every in-use code and replaces the rest', async () => {
    await seedAttribute(IN_USE_CODE);
    await seedAttribute(UNUSED_CODE);
    await seedMeasurementUsingCode(IN_USE_CODE);

    await cleanReupload([IN_USE_CODE, NEW_CODE]);

    expect(await activeAttributeCodes()).toEqual([IN_USE_CODE, NEW_CODE].sort());
  });

  it('accepts a file that spells every in-use code in a different case, as the database compares them', async () => {
    await seedAttribute(IN_USE_CODE);
    await seedMeasurementUsingCode(IN_USE_CODE);

    await cleanReupload([IN_USE_CODE.toLowerCase()]);

    expect(await activeAttributeCodes()).toEqual([IN_USE_CODE.toLowerCase()]);
  });

  it('does not let a code already missing from attributes block the upload', async () => {
    await seedAttribute(UNUSED_CODE);
    await seedMeasurementUsingCode(ORPHAN_CODE);

    await cleanReupload([NEW_CODE]);

    expect(await activeAttributeCodes()).toEqual([NEW_CODE]);
  });

  it('does not let a link that belongs to no measurement block the upload', async () => {
    await seedAttribute(IN_USE_CODE);
    await connection.query(`INSERT INTO cmattributes (CoreMeasurementID, Code) VALUES (NULL, ?)`, [IN_USE_CODE]);

    await cleanReupload([NEW_CODE]);

    expect(await activeAttributeCodes()).toEqual([NEW_CODE]);
  });

  it('does not let a soft-deleted attribute that a measurement uses block the upload', async () => {
    await seedAttribute(IN_USE_CODE, INACTIVE);
    await seedMeasurementUsingCode(IN_USE_CODE);

    await cleanReupload([NEW_CODE]);

    expect(await activeAttributeCodes()).toEqual([NEW_CODE]);
  });

  it('accepts an empty file on a site where no measurement uses any code', async () => {
    await seedAttribute(UNUSED_CODE);

    await cleanReupload([]);

    expect(await activeAttributeCodes()).toEqual([]);
  });

  it('does not check in revisions mode, which never deletes', async () => {
    await seedAttribute(IN_USE_CODE);
    await seedMeasurementUsingCode(IN_USE_CODE);
    const transactionID = await connectionManager.beginTransaction();
    await upsertAttributeRows(connectionManager, schema, [attributeRow(NEW_CODE)], UploadMode.REVISIONS, SESSION_ID, transactionID, TEST_CHANGED_BY);
    await connectionManager.commitTransaction(transactionID);

    expect(await activeAttributeCodes()).toEqual([IN_USE_CODE, NEW_CODE].sort());
  });
});
