import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Connection, RowDataPacket } from 'mysql2/promise';
import type ConnectionManager from '@/lib/db/connectionmanager';
import { refreshMeasurementViewsForCoreMeasurements, refreshMeasurementViewsForScope } from '@/lib/measurementviewrefresh';
import { setupTestDatabase, teardownTestDatabase } from '../setup/local-db-setup';
import { runQueryDispatch } from '../setup/runquerydispatch';

const HANDLER_READ_COUNTERS = ['Handler_read_first', 'Handler_read_key', 'Handler_read_next', 'Handler_read_prev', 'Handler_read_rnd', 'Handler_read_rnd_next'];
// One unfiltered aggregate reads at least one row per added attribute or error row (600 or more), so this still fails when a
// single filter is missing, while leaving room for a different access choice on the few rows a one-row refresh touches.
const HANDLER_READ_TOLERANCE = 50;
const TARGET_TAG_PREFIX = 'BWT';
const STARTING_TAG_PREFIX = 'BWS';
const ADDED_TAG_PREFIX = 'BWA';
const STARTING_UNRELATED_ROWS = 50;
const ADDED_UNRELATED_ROWS = 600;
const SETUP_TIMEOUT_MS = 120_000;

describe('targeted measurement view refresh: work done for one row', () => {
  let connection: Connection;
  let connectionManager: ConnectionManager;
  let schema: string;
  let plotID: number;
  let censusID: number;
  let targetID: number;

  /** Linked measurements with two codes and one unresolved error each, stored in both derived tables. */
  async function seedMeasurements(tagPrefix: string, count: number): Promise<void> {
    const tagPattern = `${tagPrefix}%`;
    await connection.query(
      `INSERT INTO trees (TreeTag, SpeciesID, CensusID)
       WITH RECURSIVE seq (n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
       SELECT CONCAT(?, n), (SELECT MIN(SpeciesID) FROM species), ? FROM seq`,
      [count, tagPrefix, censusID]
    );
    await connection.query(
      `INSERT INTO stems (TreeID, QuadratID, CensusID, StemTag, LocalX, LocalY)
       SELECT t.TreeID, (SELECT MIN(QuadratID) FROM quadrats WHERE PlotID = ?), t.CensusID, 'S1', 1, 1
         FROM trees t
        WHERE t.TreeTag LIKE ?`,
      [plotID, tagPattern]
    );
    await connection.query(
      `INSERT INTO coremeasurements (CensusID, StemGUID, MeasurementDate, MeasuredDBH, MeasuredHOM)
       SELECT s.CensusID, s.StemGUID, '2024-06-15', 10, 1.3
         FROM stems s
         JOIN trees t ON t.TreeID = s.TreeID
        WHERE t.TreeTag LIKE ?`,
      [tagPattern]
    );
    await connection.query(
      `INSERT INTO cmattributes (CoreMeasurementID, Code)
       SELECT cm.CoreMeasurementID, a.Code
         FROM coremeasurements cm
         JOIN stems s ON s.StemGUID = cm.StemGUID
         JOIN trees t ON t.TreeID = s.TreeID
         JOIN attributes a ON a.Code IN ('A', 'R')
        WHERE t.TreeTag LIKE ?`,
      [tagPattern]
    );
    await connection.query(
      `INSERT INTO measurement_error_log (MeasurementID, ErrorID)
       SELECT cm.CoreMeasurementID, (SELECT MIN(ErrorID) FROM measurement_errors WHERE ErrorSource = 'validation')
         FROM coremeasurements cm
         JOIN stems s ON s.StemGUID = cm.StemGUID
         JOIN trees t ON t.TreeID = s.TreeID
        WHERE t.TreeTag LIKE ?`,
      [tagPattern]
    );
    await refreshMeasurementViewsForScope(connectionManager, schema, plotID, censusID);
    await connection.query('ANALYZE TABLE trees, stems, coremeasurements, cmattributes, measurement_error_log, measurementssummary, viewfulltable');
  }

  async function handlerReads(): Promise<number> {
    const [rows] = await connection.query<RowDataPacket[]>('SHOW SESSION STATUS WHERE Variable_name IN (?)', [HANDLER_READ_COUNTERS]);
    expect(rows, 'every handler counter is reported').toHaveLength(HANDLER_READ_COUNTERS.length);
    return rows.reduce((total, row) => total + Number(row.Value), 0);
  }

  /** Blanks the target's stored codes and errors first, so a refresh that skipped either table cannot pass as a cheap one. */
  async function readsForOneRowRefresh(): Promise<number> {
    await connection.query('UPDATE measurementssummary SET Attributes = NULL, Errors = NULL WHERE CoreMeasurementID = ?', [targetID]);
    await connection.query('UPDATE viewfulltable SET Attributes = NULL WHERE CoreMeasurementID = ?', [targetID]);
    const before = await handlerReads();
    await refreshMeasurementViewsForCoreMeasurements(connectionManager, schema, [targetID]);
    const reads = (await handlerReads()) - before;

    const [summary] = await connection.query<RowDataPacket[]>('SELECT Attributes, Errors FROM measurementssummary WHERE CoreMeasurementID = ?', [targetID]);
    const [full] = await connection.query<RowDataPacket[]>('SELECT Attributes FROM viewfulltable WHERE CoreMeasurementID = ?', [targetID]);
    for (const [table, rows] of [
      ['measurementssummary', summary],
      ['viewfulltable', full]
    ] as const) {
      expect(rows, `the refresh stored the target row in ${table}`).toHaveLength(1);
      expect(String(rows[0].Attributes).split('; ').sort(), `the refresh rebuilt the codes in ${table}`).toEqual(['A', 'R']);
    }
    expect(summary[0].Errors, 'the refresh rebuilt the errors').not.toBeNull();
    return reads;
  }

  beforeAll(async () => {
    const setup = await setupTestDatabase();
    connection = setup.connection;
    schema = setup.config.database;
    plotID = setup.testData.plots[0].plotID;
    censusID = setup.testData.census[0].censusID;
    connectionManager = {
      executeQuery: (sql: string, params?: unknown[]) => runQueryDispatch(connection, sql, params)
    } as unknown as ConnectionManager;

    await seedMeasurements(TARGET_TAG_PREFIX, 1);
    await seedMeasurements(STARTING_TAG_PREFIX, STARTING_UNRELATED_ROWS);
    const [targets] = await connection.query<RowDataPacket[]>(
      `SELECT cm.CoreMeasurementID
         FROM coremeasurements cm
         JOIN stems s ON s.StemGUID = cm.StemGUID
         JOIN trees t ON t.TreeID = s.TreeID
        WHERE t.TreeTag LIKE ?`,
      [`${TARGET_TAG_PREFIX}%`]
    );
    targetID = Number(targets[0].CoreMeasurementID);
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    await teardownTestDatabase(connection);
  });

  it('reads no more rows after unrelated measurements are added', async () => {
    const before = await readsForOneRowRefresh();
    await seedMeasurements(ADDED_TAG_PREFIX, ADDED_UNRELATED_ROWS);
    const after = await readsForOneRowRefresh();

    console.log('[bounded targeted refresh]', JSON.stringify({ before, after, growth: after - before }));
    expect(before, 'the counters saw the refresh').toBeGreaterThan(0);
    expect(after - before, `handler reads for one row went from ${before} to ${after} with ${ADDED_UNRELATED_ROWS} unrelated rows added`).toBeLessThanOrEqual(
      HANDLER_READ_TOLERANCE
    );
  });
});
