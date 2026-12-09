/**
 * Regression: grid-driven metadata mutations are recorded in `unifiedchangelog`.
 *
 * Before this work, no ForestGEO schema held a single `plots`, `census` or
 * `quadrats` row in its changelog. The table looked healthy — it was full of
 * `file_upload` and ingestion rows — which is exactly what disguised the gap.
 * The motivating defect: on 2026-08-05 `plots.DefaultDBHUnits` was corrected
 * from `mm` to `cm` for Harvard Forest, and the edit was recorded nowhere. That
 * column is the multiplier in two validation thresholds, so an unlogged edit
 * there silently rescales what the system considers a valid measurement.
 *
 * These tests drive the PRODUCTION fixeddata route handlers against real local
 * MySQL — real withRouteAuthz wrapper, real MapperFactory, real
 * ConnectionManager, real SQL — and then read `unifiedchangelog` directly. No
 * hand-built INSERT, no reimplemented writer.
 *
 * The load-bearing test is the atomicity one: it fails if the changelog write
 * ever drifts back to a bare `executeQuery`, which would autocommit
 * independently and leave a log row describing an edit that was rolled back.
 *
 * SAFETY: identical guard to coreapifunctions-patch-atomicity — the suite
 * HARD-FAILS before any write if the ConnectionManager pool host is not local.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectionManager from '@/lib/db/connectionmanager';
import { setupTestDatabase, teardownTestDatabase, DEFAULT_TEST_CONFIG, type TestDatabaseConfig } from '../setup/local-db-setup';
import { HTTPResponses } from '@/config/macros';
import { CHANGED_BY_MAX_LENGTH } from '@/lib/changelog/identity';
import type { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { classifyChangesAfter, describeExportedRows, exportedRowsForPlot } from './helpers/changeexportprobe';
import { SUMMARY_COLUMN_MARKER } from '@/config/changelogexport';

// The write path calls getCookie('censusID'); every route calls auth(). Mock
// both so the real handlers + real mapper + real DB run unimpeded. The
// connectionmanager is intentionally NOT mocked — these are real-DB tests.
vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/app/actions/cookiemanager', () => ({
  getCookie: vi.fn(),
  getCookieOrDefault: vi.fn(),
  submitCookie: vi.fn(),
  deleteCookie: vi.fn()
}));

import { auth } from '@/auth';
import { getCookie } from '@/app/actions/cookiemanager';
import { DELETE, PATCH, POST } from '@/app/api/fixeddata/[dataType]/[[...slugs]]/route';
import { NextRequest } from 'next/server';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'] as const;

const TEST_USER_EMAIL = 'metadata-changelog@forestgeo.test';
const TEST_CENSUS_ID = '1';

// The motivating defect: mm is the schema default, cm is what Harvard collects.
const SEEDED_DBH_UNITS = 'mm';
const CORRECTED_DBH_UNITS = 'cm';

// A primary key guaranteed not to exist in the freshly-seeded quadrats table.
const STALE_QUADRAT_ID = 999999;

// Past the range of a signed INT, so the changelog INSERT is the statement that
// fails while the mutation preceding it has already succeeded.
const OUT_OF_RANGE_CENSUS_ID = 99999999999;

const CHANGELOG_OPERATION = { INSERT: 'INSERT', UPDATE: 'UPDATE', DELETE: 'DELETE' } as const;
const NO_EARLIER_CHANGE = 0;

let setupConnection: Connection | null = null;
let config: TestDatabaseConfig;
let schema: string;

const connectionManager = ConnectionManager.getInstance();

interface ChangelogRow {
  ChangeID: number;
  TableName: string;
  RecordID: string;
  Operation: string;
  OldRowState: Record<string, unknown> | string | null;
  NewRowState: Record<string, unknown> | string | null;
  ChangedBy: string | null;
  PlotID: number | null;
  CensusID: number | null;
}

function memberSession(email: string = TEST_USER_EMAIL) {
  return {
    user: {
      email,
      userStatus: 'global',
      sites: [{ schemaName: schema }],
      allsites: [{ schemaName: schema }]
    }
  };
}

/**
 * Reads the changelog through a connection OUTSIDE any of the handler's
 * transactions, so a row is only visible here once it has actually committed.
 */
async function readChangelog(tableName?: string): Promise<ChangelogRow[]> {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(
    tableName
      ? `SELECT * FROM \`${schema}\`.unifiedchangelog WHERE TableName = ? ORDER BY ChangeID`
      : `SELECT * FROM \`${schema}\`.unifiedchangelog ORDER BY ChangeID`,
    tableName ? [tableName] : []
  );
  return rows as unknown as ChangelogRow[];
}

async function truncateChangelog(): Promise<void> {
  await setupConnection!.query(`DELETE FROM \`${schema}\`.unifiedchangelog`);
}

/** The MySQL driver may hand back JSON columns already parsed. */
function rowState(value: ChangelogRow['OldRowState']): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  return typeof value === 'string' ? JSON.parse(value) : value;
}

/** Verbose logging for a PATCH response body, mirroring logChangelog's style. */
function logResponseBody(label: string, body: unknown): void {
  // eslint-disable-next-line no-console
  console.log(`[metadata-changelog-audit] ${label}:`, body);
}

function logChangelog(label: string, rows: ChangelogRow[]): void {
  // eslint-disable-next-line no-console
  console.log(
    `[metadata-changelog-audit] ${label}:`,
    rows.map(row => ({
      TableName: row.TableName,
      RecordID: row.RecordID,
      Operation: row.Operation,
      OldRowState: rowState(row.OldRowState),
      NewRowState: rowState(row.NewRowState),
      ChangedBy: row.ChangedBy,
      PlotID: row.PlotID,
      CensusID: row.CensusID
    }))
  );
}

function buildRequest(method: string, dataType: string, slugs: string[], body: unknown): NextRequest {
  return new NextRequest(`http://localhost/api/fixeddata/${dataType}/${slugs.join('/')}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
}

interface RequestScope {
  plotID: number | string;
  censusID?: number | string;
}

async function patchRow(dataType: string, gridIDName: string, oldRow: unknown, newRow: unknown, scope?: RequestScope): Promise<Response> {
  const scopeSlugs = scope ? [String(scope.plotID), ...(scope.censusID === undefined ? [] : [String(scope.censusID)])] : [];
  const slugs = [schema, gridIDName, ...scopeSlugs];
  return PATCH(buildRequest('PATCH', dataType, slugs, { oldRow, newRow }), { params: Promise.resolve({ dataType, slugs }) });
}

async function postRow(dataType: string, gridIDName: string, newRow: unknown): Promise<Response> {
  const slugs = [schema, gridIDName, '1', TEST_CENSUS_ID];
  return POST(buildRequest('POST', dataType, slugs, { newRow }), { params: Promise.resolve({ dataType, slugs }) });
}

async function deleteRow(dataType: string, gridIDName: string, newRow: unknown): Promise<Response> {
  const slugs = [schema, gridIDName, '0'];
  return DELETE(buildRequest('DELETE', dataType, slugs, { newRow }), { params: Promise.resolve({ dataType, slugs }) });
}

async function seededPlot(): Promise<Record<string, unknown>> {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT * FROM \`${schema}\`.plots LIMIT 1`);
  expect(rows.length, 'the harness must seed one plot').toBe(1);
  return rows[0] as Record<string, unknown>;
}

/** RDS-shaped (camelCase) plot row, the shape the grid PATCHes with. */
function plotGridRow(plot: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 1,
    plotID: Number(plot.PlotID),
    plotName: plot.PlotName,
    locationName: plot.LocationName,
    countryName: plot.CountryName,
    defaultDBHUnits: plot.DefaultDBHUnits
  };
}

beforeAll(async () => {
  const host = process.env.AZURE_SQL_SERVER;
  // eslint-disable-next-line no-console
  console.log(`[metadata-changelog-audit] resolved ConnectionManager host = '${host}'`);
  if (!host || !LOCAL_HOSTS.includes(host as (typeof LOCAL_HOSTS)[number])) {
    throw new Error(`REFUSING TO RUN: ConnectionManager host is '${host}', not local. Aborting to avoid writing to a real database.`);
  }

  const setup = await setupTestDatabase(DEFAULT_TEST_CONFIG);
  setupConnection = setup.connection;
  config = setup.config;
  schema = config.database;
}, 90000);

beforeEach(async () => {
  // config.mockReset clears these between tests; re-arm them each time.
  vi.mocked(auth).mockResolvedValue(memberSession() as any);
  vi.mocked(getCookie).mockResolvedValue(TEST_CENSUS_ID);
  // Each test asserts on exact row counts, so it starts from an empty log.
  await truncateChangelog();
});

afterAll(async () => {
  await connectionManager.closeConnection();
  await teardownTestDatabase(setupConnection, config);
});

describe('the motivating case: an unlogged plots.DefaultDBHUnits correction', () => {
  it('records exactly one UPDATE row that differs on DefaultDBHUnits alone', async () => {
    const plot = await seededPlot();
    expect(plot.DefaultDBHUnits, 'seed must start at the schema default').toBe(SEEDED_DBH_UNITS);

    // The client deliberately lies about another old value. The key is used to
    // locate the row, but neither audit state may trust this stale/forged copy.
    const oldRow = { ...plotGridRow(plot), plotName: 'FORGED CLIENT HISTORY' };
    const response = await patchRow('plots', 'plotID', oldRow, { defaultDBHUnits: CORRECTED_DBH_UNITS });
    expect(response.status, 'the plots PATCH must succeed').toBe(HTTPResponses.OK);

    const rows = await readChangelog('plots');
    logChangelog('plots DefaultDBHUnits correction', rows);

    expect(rows).toHaveLength(1);
    const [entry] = rows;
    expect(entry.Operation).toBe(CHANGELOG_OPERATION.UPDATE);
    expect(entry.RecordID).toBe(String(plot.PlotID));
    expect(entry.ChangedBy).toBe(TEST_USER_EMAIL);
    expect(entry.PlotID).toBe(Number(plot.PlotID));

    const before = rowState(entry.OldRowState)!;
    const after = rowState(entry.NewRowState)!;
    expect(before.DefaultDBHUnits).toBe(SEEDED_DBH_UNITS);
    expect(after.DefaultDBHUnits).toBe(CORRECTED_DBH_UNITS);
    expect(before.PlotName).toBe(plot.PlotName);
    expect(after.PlotName).toBe(plot.PlotName);

    // Field-by-field: the log must show WHICH column moved. Asserting only that
    // a row exists would pass even if both states were identical.
    const changedFields = Object.keys(after).filter(field => JSON.stringify(after[field]) !== JSON.stringify(before[field]));
    expect(changedFields).toEqual(['DefaultDBHUnits']);

    // And the correction actually landed in the plots table.
    const [plotsAfter] = await setupConnection!.query<RowDataPacket[]>(`SELECT DefaultDBHUnits FROM \`${schema}\`.plots WHERE PlotID = ?`, [plot.PlotID]);
    expect(plotsAfter[0].DefaultDBHUnits).toBe(CORRECTED_DBH_UNITS);
  });
});

describe('operation shapes', () => {
  it('records an INSERT with a null OldRowState and the generated key as RecordID', async () => {
    const quadratName = 'CHANGELOG-INSERT-Q';
    const plot = await seededPlot();

    const response = await postRow('quadrats', 'quadratID', {
      quadratID: 0,
      plotID: Number(plot.PlotID),
      quadratName,
      startX: 5,
      startY: 5,
      dimensionX: 20,
      dimensionY: 20,
      area: 400,
      quadratShape: 'square',
      isNew: true
    });
    expect(response.status, 'the quadrats POST must succeed').toBe(HTTPResponses.OK);

    const rows = await readChangelog('quadrats');
    logChangelog('quadrats INSERT', rows);

    expect(rows).toHaveLength(1);
    expect(rows[0].Operation).toBe(CHANGELOG_OPERATION.INSERT);
    expect(rows[0].OldRowState).toBeNull();

    // RecordID must be the key the database generated, not anything the client
    // sent — the payload above claims quadratID 0.
    const [created] = await setupConnection!.query<RowDataPacket[]>(`SELECT QuadratID FROM \`${schema}\`.quadrats WHERE QuadratName = ?`, [quadratName]);
    expect(created).toHaveLength(1);
    expect(rows[0].RecordID).toBe(String(created[0].QuadratID));
    expect(rowState(rows[0].NewRowState)!.QuadratName).toBe(quadratName);
  });

  it('records a DELETE with a null NewRowState and the removed row in OldRowState', async () => {
    const quadratName = 'CHANGELOG-DELETE-Q';
    const plot = await seededPlot();
    await setupConnection!.query(
      `INSERT INTO \`${schema}\`.quadrats (PlotID, QuadratName, StartX, StartY, DimensionX, DimensionY, Area, QuadratShape)
       VALUES (?, ?, 1, 2, 20, 20, 400, 'square')`,
      [plot.PlotID, quadratName]
    );
    const [seeded] = await setupConnection!.query<RowDataPacket[]>(`SELECT QuadratID FROM \`${schema}\`.quadrats WHERE QuadratName = ?`, [quadratName]);
    const quadratID = Number(seeded[0].QuadratID);
    await truncateChangelog();

    const response = await deleteRow('quadrats', 'quadratID', { id: 1, quadratID, quadratName });
    expect(response.status, 'the quadrats DELETE must succeed').toBe(HTTPResponses.OK);

    const rows = await readChangelog('quadrats');
    logChangelog('quadrats DELETE', rows);

    expect(rows).toHaveLength(1);
    expect(rows[0].Operation).toBe(CHANGELOG_OPERATION.DELETE);
    expect(rows[0].RecordID).toBe(String(quadratID));
    expect(rows[0].NewRowState).toBeNull();

    // The full removed row, read from the table before it was deleted — not the
    // partial payload the request carried.
    const removed = rowState(rows[0].OldRowState)!;
    expect(removed.QuadratID).toBe(quadratID);
    expect(removed.QuadratName).toBe(quadratName);
    expect(Number(removed.StartX)).toBe(1);
    expect(Number(removed.StartY)).toBe(2);

    const [gone] = await setupConnection!.query<RowDataPacket[]>(`SELECT QuadratID FROM \`${schema}\`.quadrats WHERE QuadratID = ?`, [quadratID]);
    expect(gone).toHaveLength(0);
  });

  it('exports a manual grid delete of an uploaded measurement as field-level D rows, never an upload rollup (#592 D5)', async () => {
    const UPLOADED_FILE_ID = 'grid-delete-census.csv';
    const UPLOADED_BATCH_ID = 'griddeletebatch__sub001';
    const plot = await seededPlot();
    const [censusRows] = await setupConnection!.query<RowDataPacket[]>(`SELECT CensusID FROM \`${schema}\`.census ORDER BY CensusID LIMIT 1`);
    const [inserted] = await setupConnection!.query<ResultSetHeader>(
      `INSERT INTO \`${schema}\`.coremeasurements
         (CensusID, StemGUID, IsValidated, MeasurementDate, MeasuredDBH, MeasuredHOM, UploadFileID, UploadBatchID, RawTreeTag, IsActive)
       VALUES (?, NULL, FALSE, '2026-03-01', 15.5, 1.3, ?, ?, 'GRID-DELETE-T1', 1)`,
      [censusRows[0].CensusID, UPLOADED_FILE_ID, UPLOADED_BATCH_ID]
    );
    const coreMeasurementID = inserted.insertId;
    await truncateChangelog();

    const response = await deleteRow('measurementssummary', 'coreMeasurementID', { id: 1, coreMeasurementID });
    expect(response.status, 'the measurement DELETE must succeed').toBe(HTTPResponses.OK);

    const rows = await readChangelog('coremeasurements');
    logChangelog('measurementssummary DELETE', rows);
    expect(rows.map(row => [row.Operation, row.RecordID, row.PlotID])).toEqual([[CHANGELOG_OPERATION.DELETE, String(coreMeasurementID), null]]);

    const [classified] = await classifyChangesAfter(setupConnection!, schema, NO_EARLIER_CHANGE);
    expect(classified, 'a person deleting an uploaded measurement is not the upload pipeline').toMatchObject({
      tableName: 'coremeasurements',
      isUploadPipelineRow: false,
      isDetailRow: true
    });

    const exportedRows = await exportedRowsForPlot(setupConnection!, schema, Number(plot.PlotID));
    const deleteRows = exportedRows.filter(row => row.LogID === rows[0].ChangeID);
    console.log(`[metadata-changelog-audit] grid delete export:\n${describeExportedRows(deleteRows)}`);
    expect(deleteRows.length, 'one row per recorded column of the deleted measurement').toBeGreaterThan(1);
    expect(deleteRows.every(row => row.Action === 'D' && row.ChangedColumn !== SUMMARY_COLUMN_MARKER && row.New === '')).toBe(true);
    expect(deleteRows.find(row => row.ChangedColumn === 'UploadFileID')?.Old).toBe(UPLOADED_FILE_ID);
    expect(deleteRows.find(row => row.ChangedColumn === 'RawTreeTag')?.Old).toBe('GRID-DELETE-T1');
    expect(
      exportedRows.filter(row => row.PrimaryKey === UPLOADED_FILE_ID),
      'no rollup row is keyed by the uploaded file'
    ).toEqual([]);
  });

  it('fans a single alltaxonomiesview POST out into family, genus and species rows', async () => {
    const speciesCode = 'CHGLOG';
    const response = await postRow('alltaxonomiesview', 'speciesID', {
      speciesID: 0,
      family: 'Changelogaceae',
      genus: 'Changelogus',
      genusAuthority: 'Test.',
      speciesCode,
      speciesName: 'auditus',
      idLevel: 'species',
      isNew: true
    });
    expect(response.status, 'the alltaxonomiesview POST must succeed').toBe(HTTPResponses.OK);

    const rows = await readChangelog();
    logChangelog('alltaxonomiesview fan-out', rows);

    // One row per REAL table. A single row named after the view would hide which
    // of the three actually changed.
    expect(rows.map(row => row.TableName)).toEqual(['family', 'genus', 'species']);

    const [createdSpecies] = await setupConnection!.query<RowDataPacket[]>(`SELECT SpeciesID, GenusID FROM \`${schema}\`.species WHERE SpeciesCode = ?`, [
      speciesCode
    ]);
    expect(createdSpecies).toHaveLength(1);
    // The species id used to be discarded entirely by the handler.
    expect(rows[2].RecordID).toBe(String(createdSpecies[0].SpeciesID));
    expect(rows[1].RecordID).toBe(String(createdSpecies[0].GenusID));
  });
});

describe('the log never describes a change that did not commit', () => {
  it('writes no changelog row when the mutation fails mid-transaction', async () => {
    const plot = await seededPlot();
    const oldRow = plotGridRow(plot);

    // DefaultDBHUnits is an ENUM; a value outside it is rejected by MySQL under
    // STRICT_TRANS_TABLES, failing the UPDATE inside the handler's transaction.
    const response = await patchRow('plots', 'plotID', oldRow, { ...oldRow, defaultDBHUnits: 'parsecs' });
    expect(response.status, 'an invalid enum value must not report success').not.toBe(HTTPResponses.OK);

    const rows = await readChangelog();
    logChangelog('after a failed plots PATCH', rows);

    // REGRESSION SENTINEL: if the changelog write ever drifts back to a bare
    // executeQuery it will autocommit on its own pool connection, and this row
    // will survive the rollback of the edit it claims to describe.
    expect(rows, 'a rolled-back edit must leave no log row').toHaveLength(0);

    const [unchanged] = await setupConnection!.query<RowDataPacket[]>(`SELECT DefaultDBHUnits FROM \`${schema}\`.plots WHERE PlotID = ?`, [plot.PlotID]);
    expect(unchanged[0].DefaultDBHUnits).toBe(plot.DefaultDBHUnits);
  });

  it('rejects an out-of-range census scope before opening a mutation transaction', async () => {
    const quadratName = 'CHANGELOG-AUDIT-FAILURE-Q';
    const plot = await seededPlot();

    // CensusID is an INT. Rejecting the slug at the HTTP boundary avoids doing a
    // valid data write that would only fail later in the audit insert.
    const slugs = [schema, 'quadratID', '1', String(OUT_OF_RANGE_CENSUS_ID)];
    const response = await POST(
      buildRequest('POST', 'quadrats', slugs, {
        newRow: {
          quadratID: 0,
          plotID: Number(plot.PlotID),
          quadratName,
          startX: 5,
          startY: 5,
          dimensionX: 20,
          dimensionY: 20,
          area: 400,
          quadratShape: 'square',
          isNew: true
        }
      }),
      { params: Promise.resolve({ dataType: 'quadrats', slugs }) }
    );
    expect(response.status).toBe(HTTPResponses.BAD_REQUEST);

    const [orphan] = await setupConnection!.query<RowDataPacket[]>(`SELECT QuadratID FROM \`${schema}\`.quadrats WHERE QuadratName = ?`, [quadratName]);
    expect(orphan, 'invalid scope input must not reach the mutation').toHaveLength(0);
    expect(await readChangelog()).toHaveLength(0);
  });

  it('writes no changelog row when a PATCH matches zero rows', async () => {
    const staleRow = {
      id: 1,
      quadratID: STALE_QUADRAT_ID,
      quadratName: 'Ghost quadrat (stale key)',
      startX: 0
    };

    const response = await patchRow('quadrats', 'quadratID', staleRow, { ...staleRow, startX: 99 });
    expect(response.status, 'a zero-row UPDATE must surface NOT_FOUND').toBe(HTTPResponses.NOT_FOUND);

    const rows = await readChangelog();
    logChangelog('after a stale-key PATCH', rows);
    // A stale-key edit is not a change; logging it would put a row in the
    // changelog that no committed mutation corresponds to.
    expect(rows).toHaveLength(0);
  });

  it('writes no changelog row when a DELETE matches zero rows', async () => {
    const response = await deleteRow('quadrats', 'quadratID', { id: 1, quadratID: STALE_QUADRAT_ID });
    expect(response.status).toBe(HTTPResponses.OK);

    const rows = await readChangelog();
    logChangelog('after a no-match DELETE', rows);
    expect(rows).toHaveLength(0);
  });
});

describe('personnel census activity', () => {
  /**
   * REGRESSION: the toggle sends `censusActive` (isolatedpersonneldatagrid:
   * field 'censusActive'), and isolateddatagridcommons JSON.stringifies the grid
   * row unchanged. When the handler matched the raw body against `CensusActive`
   * instead, the branch never ran: no relation row was written or removed, and
   * the request still answered 200 — the exact silent-success failure this audit
   * exists to expose. These tests send the real payload shape.
   *
   * REGRESSION: the toggle used to change the census named by the `censusID`
   * COOKIE, which every browser tab shares. With two tabs it wrote to the other
   * tab's census and answered 200; with no cookie it answered 400. The grid now
   * sends the plot and census it shows (URL slugs after the grid id, as POST
   * does) and the server changes exactly that census, never the cookie's.
   *
   * What the grid really sends: the personnel read maps `CensusActive` (0/1 from
   * EXISTS) through GenericMapper.detransformValue, which turns 0 into undefined
   * and passes 1 through, so an inactive person's oldRow has no `censusActive`
   * key and an active person's has the number 1. The toggle's newRow carries a
   * boolean.
   */
  // personnel is UNIQUE on (FirstName, LastName, IsActive), so each test seeds
  // its own person rather than reusing one across tests.
  async function seededPersonnel(lastName: string): Promise<{ personnelID: number; censusID: number; plotID: number }> {
    await setupConnection!.query(`INSERT INTO \`${schema}\`.personnel (FirstName, LastName) VALUES (?, ?)`, ['Ada', lastName]);
    const [people] = await setupConnection!.query<RowDataPacket[]>(`SELECT PersonnelID FROM \`${schema}\`.personnel WHERE LastName = ?`, [lastName]);
    expect(people, 'exactly one seeded person').toHaveLength(1);
    const [censuses] = await setupConnection!.query<RowDataPacket[]>(`SELECT CensusID, PlotID FROM \`${schema}\`.census ORDER BY CensusID LIMIT 1`);
    expect(censuses.length, 'the harness must seed one census').toBe(1);
    return { personnelID: Number(people[0].PersonnelID), censusID: Number(censuses[0].CensusID), plotID: Number(censuses[0].PlotID) };
  }

  async function seededCensusOfPlot(plotID: number, isActive = true): Promise<number> {
    const [numbers] = await setupConnection!.query<RowDataPacket[]>(
      `SELECT COALESCE(MAX(PlotCensusNumber), 0) + 1 AS NextNumber FROM \`${schema}\`.census WHERE PlotID = ?`,
      [plotID]
    );
    await setupConnection!.query(
      `INSERT INTO \`${schema}\`.census (PlotID, PlotCensusNumber, StartDate, EndDate, IsActive) VALUES (?, ?, '2025-01-01', '2025-12-31', ?)`,
      [plotID, Number(numbers[0].NextNumber), isActive ? 1 : 0]
    );
    const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT MAX(CensusID) AS CensusID FROM \`${schema}\`.census WHERE PlotID = ?`, [plotID]);
    return Number(rows[0].CensusID);
  }

  async function seededOtherPlotCensus(): Promise<{ plotID: number; censusID: number }> {
    await setupConnection!.query(
      `INSERT INTO \`${schema}\`.plots (PlotName, LocationName, CountryName, DimensionX, DimensionY, Area, GlobalX, GlobalY, GlobalZ, PlotShape, PlotDescription)
       VALUES (?, 'Other Location', 'Panama', 100, 100, 10000, 0, 0, 0, 'square', 'A second plot')`,
      [`Other Plot ${Date.now()}-${Math.random()}`]
    );
    const [plots] = await setupConnection!.query<RowDataPacket[]>(`SELECT MAX(PlotID) AS PlotID FROM \`${schema}\`.plots`);
    const plotID = Number(plots[0].PlotID);
    return { plotID, censusID: await seededCensusOfPlot(plotID) };
  }

  async function readRelations(personnelID: number): Promise<RowDataPacket[]> {
    const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT * FROM \`${schema}\`.censusactivepersonnel WHERE PersonnelID = ?`, [personnelID]);
    return rows;
  }

  const INACTIVE_PERSON_AS_READ = {};
  const ACTIVE_PERSON_AS_READ = { censusActive: 1 };

  it('activates and deactivates a person from the payload the grid actually sends', async () => {
    const lastName = 'Toggled';
    const { personnelID, censusID, plotID } = await seededPersonnel(lastName);
    vi.mocked(getCookie).mockResolvedValue(String(censusID));
    const scope = { plotID, censusID };
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName, ...INACTIVE_PERSON_AS_READ };
    const activeRow = { ...inactiveRow, ...ACTIVE_PERSON_AS_READ };

    const activation = await patchRow('personnel', 'personnelID', inactiveRow, { ...inactiveRow, censusActive: true }, scope);
    expect(activation.status, 'the personnel PATCH must succeed').toBe(HTTPResponses.OK);

    const activationBody = await activation.json();
    logResponseBody('personnel activation response', activationBody);
    // The personnel row itself is untouched by this edit; only the new
    // censusactivepersonnel relation makes this a real mutation.
    expect(activationBody.changed, 'activating a relation is a real change').toBe(true);

    const activated = await readRelations(personnelID);
    expect(activated, 'toggling censusActive on must persist the relation, not silently no-op').toHaveLength(1);
    expect(Number(activated[0].CensusID)).toBe(censusID);

    const activationRows = await readChangelog('censusactivepersonnel');
    logChangelog('personnel activation', activationRows);
    expect(activationRows).toHaveLength(1);
    expect(activationRows[0].Operation).toBe(CHANGELOG_OPERATION.INSERT);
    expect(activationRows[0].RecordID).toBe(String(activated[0].CAPID));
    expect(activationRows[0].OldRowState).toBeNull();
    expect(activationRows[0].CensusID).toBe(censusID);

    await truncateChangelog();

    const deactivation = await patchRow('personnel', 'personnelID', activeRow, { ...activeRow, censusActive: false }, scope);
    expect(deactivation.status).toBe(HTTPResponses.OK);

    const deactivationBody = await deactivation.json();
    logResponseBody('personnel deactivation response', deactivationBody);
    expect(deactivationBody.changed, 'removing a relation is a real change').toBe(true);

    expect(await readRelations(personnelID), 'toggling censusActive off must remove the relation').toHaveLength(0);

    const deactivationRows = await readChangelog('censusactivepersonnel');
    logChangelog('personnel deactivation', deactivationRows);
    expect(deactivationRows).toHaveLength(1);
    expect(deactivationRows[0].Operation).toBe(CHANGELOG_OPERATION.DELETE);
    expect(deactivationRows[0].NewRowState).toBeNull();
    expect(rowState(deactivationRows[0].OldRowState)!.PersonnelID).toBe(personnelID);
    expect(deactivationRows[0].CensusID, 'the log row is stamped with the census that was changed').toBe(censusID);
  });

  it('changes the census named in the request, not the one in the shared census cookie', async () => {
    const { personnelID, censusID: shownCensusID, plotID } = await seededPersonnel('TwoTabs');
    const otherTabCensusID = await seededCensusOfPlot(plotID);
    vi.mocked(getCookie).mockResolvedValue(String(otherTabCensusID));
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'TwoTabs' };

    const activation = await patchRow('personnel', 'personnelID', inactiveRow, { ...inactiveRow, censusActive: true }, { plotID, censusID: shownCensusID });
    expect(activation.status).toBe(HTTPResponses.OK);

    const relations = await readRelations(personnelID);
    logChangelog('toggle with another tab in a different census', await readChangelog());
    expect(
      relations.map(relation => Number(relation.CensusID)),
      'the link belongs to the census shown on screen; the other tab census must stay untouched'
    ).toEqual([shownCensusID]);

    const logged = await readChangelog('censusactivepersonnel');
    expect(logged).toHaveLength(1);
    expect(logged[0].CensusID, 'the log row carries the census that was changed').toBe(shownCensusID);
  });

  it('removes the link of the census named in the request and leaves the cookie census link alone', async () => {
    const { personnelID, censusID: shownCensusID, plotID } = await seededPersonnel('TwoTabsOff');
    const otherTabCensusID = await seededCensusOfPlot(plotID);
    await setupConnection!.query(`INSERT INTO \`${schema}\`.censusactivepersonnel (CensusID, PersonnelID) VALUES (?, ?), (?, ?)`, [
      shownCensusID,
      personnelID,
      otherTabCensusID,
      personnelID
    ]);
    vi.mocked(getCookie).mockResolvedValue(String(otherTabCensusID));
    const activeRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'TwoTabsOff', censusActive: 1 };

    const deactivation = await patchRow('personnel', 'personnelID', activeRow, { ...activeRow, censusActive: false }, { plotID, censusID: shownCensusID });
    expect(deactivation.status).toBe(HTTPResponses.OK);

    const remaining = (await readRelations(personnelID)).map(relation => Number(relation.CensusID));
    expect(remaining, 'only the census shown on screen loses the link').toEqual([otherTabCensusID]);
  });

  it('toggles with no census cookie when the request names the census', async () => {
    const { personnelID, censusID, plotID } = await seededPersonnel('NoCookie');
    vi.mocked(getCookie).mockResolvedValue('');
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'NoCookie' };

    const activation = await patchRow('personnel', 'personnelID', inactiveRow, { ...inactiveRow, censusActive: true }, { plotID, censusID });
    expect(activation.status, 'a lost census cookie must not stop the toggle').toBe(HTTPResponses.OK);
    expect((await readRelations(personnelID)).map(relation => Number(relation.CensusID))).toEqual([censusID]);
  });

  it('refuses a census that belongs to another plot and writes nothing', async () => {
    const { personnelID, plotID, censusID } = await seededPersonnel('OtherPlot');
    const otherPlot = await seededOtherPlotCensus();
    vi.mocked(getCookie).mockResolvedValue(String(censusID));
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'OtherPlot' };

    const response = await patchRow('personnel', 'personnelID', inactiveRow, { ...inactiveRow, censusActive: true }, { plotID, censusID: otherPlot.censusID });
    logResponseBody('toggle with a census of another plot', await response.clone().json());
    expect(response.status, 'a census of another plot must be refused with a client error').toBeGreaterThanOrEqual(HTTPResponses.BAD_REQUEST);
    expect(response.status).toBeLessThan(HTTPResponses.INTERNAL_SERVER_ERROR);
    expect(await readRelations(personnelID)).toHaveLength(0);
    expect(await readChangelog('censusactivepersonnel')).toHaveLength(0);
  });

  it('refuses a census that does not exist and writes nothing', async () => {
    const { personnelID, plotID } = await seededPersonnel('NoSuchCensus');
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'NoSuchCensus' };

    const response = await patchRow('personnel', 'personnelID', inactiveRow, { ...inactiveRow, censusActive: true }, { plotID, censusID: 987654 });
    expect(response.status).toBe(HTTPResponses.NOT_FOUND);
    expect(await readRelations(personnelID)).toHaveLength(0);
  });

  it('refuses a census that is no longer active and writes nothing', async () => {
    const { personnelID, plotID } = await seededPersonnel('InactiveCensus');
    const inactiveCensusID = await seededCensusOfPlot(plotID, false);
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'InactiveCensus' };

    const response = await patchRow('personnel', 'personnelID', inactiveRow, { ...inactiveRow, censusActive: true }, { plotID, censusID: inactiveCensusID });
    logResponseBody('toggle with an inactive census', await response.clone().json());
    expect(response.status).toBe(HTTPResponses.CONFLICT);
    expect(await readRelations(personnelID)).toHaveLength(0);
  });

  it.each([
    ['a non-numeric census', 'abc'],
    ['a zero census', '0'],
    ['a negative census', '-4'],
    ['a decimal census', '1.5']
  ])('refuses %s as a bad request and writes nothing', async (_label, badCensusID) => {
    const { personnelID, plotID } = await seededPersonnel(`Bad${badCensusID.replace(/\W/g, '')}`);
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName: `Bad${badCensusID.replace(/\W/g, '')}` };

    const response = await patchRow('personnel', 'personnelID', inactiveRow, { ...inactiveRow, censusActive: true }, { plotID, censusID: badCensusID });
    expect(response.status).toBe(HTTPResponses.BAD_REQUEST);
    expect(await readRelations(personnelID)).toHaveLength(0);
  });

  it('answers 400 and never falls back to the cookie when the toggle names no census', async () => {
    const { personnelID, censusID } = await seededPersonnel('NoCensusInRequest');
    vi.mocked(getCookie).mockResolvedValue(String(censusID));
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'NoCensusInRequest' };

    const response = await patchRow('personnel', 'personnelID', inactiveRow, { ...inactiveRow, censusActive: true });
    logResponseBody('toggle without a census in the request', await response.clone().json());
    expect(response.status).toBe(HTTPResponses.BAD_REQUEST);
    expect(await readRelations(personnelID), 'the cookie census must not be used').toHaveLength(0);
  });

  it('answers 400 when the request names a plot but no census', async () => {
    const { personnelID, censusID, plotID } = await seededPersonnel('PlotOnly');
    vi.mocked(getCookie).mockResolvedValue(String(censusID));
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'PlotOnly' };

    const response = await patchRow('personnel', 'personnelID', inactiveRow, { ...inactiveRow, censusActive: true }, { plotID });
    expect(response.status).toBe(HTTPResponses.BAD_REQUEST);
    expect(await readRelations(personnelID)).toHaveLength(0);
  });

  it('rolls back the whole request, a name edit included, when the toggle census is refused', async () => {
    const { personnelID, plotID } = await seededPersonnel('Atomic');
    const otherPlot = await seededOtherPlotCensus();
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'Atomic' };

    await patchRow(
      'personnel',
      'personnelID',
      inactiveRow,
      { ...inactiveRow, firstName: 'Changed', censusActive: true },
      { plotID, censusID: otherPlot.censusID }
    );

    const [people] = await setupConnection!.query<RowDataPacket[]>(`SELECT FirstName FROM \`${schema}\`.personnel WHERE PersonnelID = ?`, [personnelID]);
    expect(people[0].FirstName, 'a refused toggle rolls back the whole request, the name edit included').toBe('Ada');
  });

  it('leaves an existing relation untouched when the edit changes only a name', async () => {
    const { personnelID, censusID, plotID } = await seededPersonnel('Unchanged');
    vi.mocked(getCookie).mockResolvedValue(String(censusID));
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'Unchanged' };

    await patchRow('personnel', 'personnelID', inactiveRow, { ...inactiveRow, censusActive: true }, { plotID, censusID });
    const [existing] = await readRelations(personnelID);
    await truncateChangelog();

    // The grid re-sends the whole row, censusActive included, for any edit. An
    // active person staying active must not churn the relation or the log.
    const activeRow = { ...inactiveRow, ...ACTIVE_PERSON_AS_READ };
    const rename = await patchRow('personnel', 'personnelID', activeRow, { ...activeRow, lastName: 'Renamed', censusActive: true }, { plotID, censusID });
    expect(rename.status).toBe(HTTPResponses.OK);

    const relations = await readRelations(personnelID);
    expect(relations).toHaveLength(1);
    expect(Number(relations[0].CAPID), 'an unchanged activation must not delete and re-create the relation').toBe(Number(existing.CAPID));

    const rows = await readChangelog();
    logChangelog('personnel rename with an unchanged activation', rows);
    expect(
      rows.map(row => row.TableName),
      'only the personnel row changed'
    ).toEqual(['personnel']);
    expect(rowState(rows[0].NewRowState)!.LastName).toBe('Renamed');
  });

  it('renames an active person with no census chosen and keeps the link', async () => {
    const { personnelID, censusID } = await seededPersonnel('RenameNoCensus');
    await setupConnection!.query(`INSERT INTO \`${schema}\`.censusactivepersonnel (CensusID, PersonnelID) VALUES (?, ?)`, [censusID, personnelID]);
    vi.mocked(getCookie).mockResolvedValue('');
    const activeRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'RenameNoCensus', censusActive: 1 };

    const rename = await patchRow('personnel', 'personnelID', activeRow, { ...activeRow, lastName: 'RenamedNoCensus', censusActive: 1 });
    expect(rename.status, 'an ordinary edit needs no census').toBe(HTTPResponses.OK);
    expect((await readRelations(personnelID)).map(relation => Number(relation.CensusID))).toEqual([censusID]);
  });

  it('writes no link when a name edit is made under a cookie for a census the person is not in', async () => {
    const { personnelID, censusID } = await seededPersonnel('NameEditCookie');
    vi.mocked(getCookie).mockResolvedValue(String(censusID));
    const inactiveRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'NameEditCookie' };

    const rename = await patchRow('personnel', 'personnelID', inactiveRow, { ...inactiveRow, lastName: 'NameEdited' });
    expect(rename.status).toBe(HTTPResponses.OK);
    expect(await readRelations(personnelID), 'a name edit must never add a census link').toHaveLength(0);
    expect((await readChangelog('censusactivepersonnel')).length).toBe(0);
  });

  it('writes no link when a re-sent unchecked row reaches the server with a different cookie census', async () => {
    const { personnelID, censusID } = await seededPersonnel('ResentFalse');
    vi.mocked(getCookie).mockResolvedValue(String(censusID));
    const justToggledOffRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'ResentFalse', censusActive: false };

    const rename = await patchRow('personnel', 'personnelID', justToggledOffRow, { ...justToggledOffRow, lastName: 'ResentFalseEdited' });
    expect(rename.status, 'false re-sent unchanged is not a toggle').toBe(HTTPResponses.OK);
    expect(await readRelations(personnelID)).toHaveLength(0);
  });

  it('does not remove a link when a name edit re-sends the person as active under another census cookie', async () => {
    const { personnelID, censusID, plotID } = await seededPersonnel('NameEditActive');
    const otherCensusID = await seededCensusOfPlot(plotID);
    await setupConnection!.query(`INSERT INTO \`${schema}\`.censusactivepersonnel (CensusID, PersonnelID) VALUES (?, ?)`, [censusID, personnelID]);
    vi.mocked(getCookie).mockResolvedValue(String(otherCensusID));
    const activeRow = { id: 1, personnelID, firstName: 'Ada', lastName: 'NameEditActive', censusActive: 1 };

    const rename = await patchRow('personnel', 'personnelID', activeRow, { ...activeRow, lastName: 'NameEditActiveRenamed' });
    expect(rename.status).toBe(HTTPResponses.OK);
    expect((await readRelations(personnelID)).map(relation => Number(relation.CensusID))).toEqual([censusID]);
  });
});

describe('census context', () => {
  /**
   * REGRESSION: censusselector and useOrgCensusDispatch CLEAR the census by
   * writing an empty string rather than deleting the cookie, so getCookie
   * returns ''. Rejecting that as malformed 400s every metadata edit made before
   * a census is chosen — including the plots correction that motivated this work.
   */
  it('records a plots edit made before any census is selected', async () => {
    vi.mocked(getCookie).mockResolvedValue('');
    const plot = await seededPlot();
    const oldRow = plotGridRow(plot);
    const editedName = 'Test Plot NO-CENSUS-SELECTED';

    const response = await patchRow('plots', 'plotID', oldRow, { ...oldRow, plotName: editedName });
    expect(response.status, 'a blank census cookie means "none selected", not "malformed"').toBe(HTTPResponses.OK);

    const rows = await readChangelog('plots');
    logChangelog('plots edit with no census selected', rows);
    expect(rows).toHaveLength(1);
    expect(rows[0].CensusID, 'no census in scope must record NULL, not an invented id').toBeNull();

    const [persisted] = await setupConnection!.query<RowDataPacket[]>(`SELECT PlotName FROM \`${schema}\`.plots WHERE PlotID = ?`, [plot.PlotID]);
    expect(persisted[0].PlotName).toBe(editedName);
  });

  it('rejects a census cookie that is present but malformed', async () => {
    vi.mocked(getCookie).mockResolvedValue('not-a-census');
    const plot = await seededPlot();
    const oldRow = plotGridRow(plot);

    const response = await patchRow('plots', 'plotID', oldRow, { ...oldRow, plotName: 'Should never persist' });
    expect(response.status).toBe(HTTPResponses.BAD_REQUEST);
    expect(await readChangelog()).toHaveLength(0);
  });
});

describe('attributes', () => {
  /**
   * REGRESSION (#481): the grid PATCHed the attribute's UNCHANGED description
   * back to the server. The handler correctly matched the row, correctly found
   * persistedBefore === persistedAfter, and correctly logged nothing — but the
   * 200 body gave the grid no way to tell "matched and changed" from "matched
   * and already had that value", so it toasted "Row successfully updated!" for
   * an edit that never happened.
   */
  const SEEDED_ATTRIBUTE_CODE = 'A';
  const CORRECTED_ATTRIBUTE_DESCRIPTION = 'Alive, standing';

  /**
   * Reads the seeded attribute row from the DB rather than hardcoding its
   * Description/Status, the same way seededPlot() does for plots. The edit
   * test below permanently rewrites this row's Description, so a test that
   * assumed the original seed text would only pass when it happened to run
   * first.
   */
  async function seededAttribute(code: string = SEEDED_ATTRIBUTE_CODE): Promise<Record<string, unknown>> {
    const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT * FROM \`${schema}\`.attributes WHERE Code = ?`, [code]);
    expect(rows, `the harness must seed attribute code ${code}`).toHaveLength(1);
    return rows[0] as Record<string, unknown>;
  }

  /** RDS-shaped (camelCase) attributes row, the shape the grid PATCHes with. */
  function attributeGridRow(attribute: Record<string, unknown>): Record<string, unknown> {
    return {
      id: 1,
      code: attribute.Code,
      description: attribute.Description,
      status: attribute.Status
    };
  }

  it('answers changed:false and logs nothing when the save carries the persisted values', async () => {
    const attribute = await seededAttribute();
    const oldRow = attributeGridRow(attribute);

    // The exact #481 shape: newRow is byte-for-byte the same as oldRow, the way
    // isolateddatagridcommons re-sends the grid row unchanged.
    const response = await patchRow('attributes', 'code', oldRow, { ...oldRow });
    expect(response.status, 'a matched no-op save must still report success').toBe(HTTPResponses.OK);

    const body = await response.json();
    logResponseBody('attributes no-op save response', body);
    expect(body.changed, 'the client has no other way to tell "matched" from "matched and changed"').toBe(false);

    const rows = await readChangelog('attributes');
    logChangelog('attributes no-op save', rows);
    expect(rows, 'a no-op save must not fabricate a changelog row').toHaveLength(0);
  });

  it('records a description edit as an UPDATE with no plot scope', async () => {
    const attribute = await seededAttribute();
    const oldRow = attributeGridRow(attribute);
    const newRow = { ...oldRow, description: CORRECTED_ATTRIBUTE_DESCRIPTION };

    const response = await patchRow('attributes', 'code', oldRow, newRow);
    expect(response.status, 'the attributes PATCH must succeed').toBe(HTTPResponses.OK);

    const body = await response.json();
    logResponseBody('attributes description edit response', body);
    expect(body.changed, 'a real edit must report changed:true').toBe(true);

    const rows = await readChangelog('attributes');
    logChangelog('attributes description edit', rows);

    expect(rows).toHaveLength(1);
    const [entry] = rows;
    expect(entry.Operation).toBe(CHANGELOG_OPERATION.UPDATE);
    expect(entry.RecordID).toBe(SEEDED_ATTRIBUTE_CODE);
    expect(entry.PlotID, 'attributes has no PlotID column').toBeNull();
    expect(entry.ChangedBy).toBe(TEST_USER_EMAIL);

    const before = rowState(entry.OldRowState)!;
    const after = rowState(entry.NewRowState)!;
    expect(before.Description).toBe(attribute.Description);
    expect(after.Description).toBe(CORRECTED_ATTRIBUTE_DESCRIPTION);

    // Field-by-field: the log must show WHICH column moved, not just that a row
    // exists — that would pass even if both states were identical.
    const changedFields = Object.keys(after).filter(field => JSON.stringify(after[field]) !== JSON.stringify(before[field]));
    expect(changedFields).toEqual(['Description']);

    const [attributesAfter] = await setupConnection!.query<RowDataPacket[]>(`SELECT Description FROM \`${schema}\`.attributes WHERE Code = ?`, [
      SEEDED_ATTRIBUTE_CODE
    ]);
    expect(attributesAfter[0].Description).toBe(CORRECTED_ATTRIBUTE_DESCRIPTION);
  });

  describe('Status edits (#425): NULL means unspecified, not inferred from Code/Description', () => {
    /**
     * REGRESSION (#425): attributes.Status is a separate, explicit column from
     * Code/Description. NULL means "unspecified" and must never be inferred
     * from a misleading Description, and clearing or restoring it must be
     * audited and persisted exactly like any other column edit. These cases
     * exercise the real PATCH handler against the fixture's seeded 'A' code.
     *
     * Each case resets 'A'.Status to the known starting value below rather
     * than relying on execution order, so this block passes regardless of
     * which of its own tests ran first.
     */
    const ALIVE_STATUS = 'alive';
    const EXPLICIT_STATUS_AFTER_NULL = 'missing';
    const PARTIAL_PATCH_DESCRIPTION = 'Partial edit: description only (#425)';

    beforeEach(async () => {
      await setupConnection!.query(`UPDATE \`${schema}\`.attributes SET Status = ? WHERE Code = ?`, [ALIVE_STATUS, SEEDED_ATTRIBUTE_CODE]);
    });

    it('answers changed:true and persists SQL NULL when an explicit status is cleared', async () => {
      const attribute = await seededAttribute();
      expect(attribute.Status, 'fixture must start at an explicit status').toBe(ALIVE_STATUS);
      const oldRow = attributeGridRow(attribute);
      const newRow = { ...oldRow, status: null };

      const response = await patchRow('attributes', 'code', oldRow, newRow);
      expect(response.status, 'clearing a status must succeed').toBe(HTTPResponses.OK);

      const body = await response.json();
      logResponseBody('attribute status cleared to NULL response', body);
      expect(body.changed, 'alive -> NULL is a real edit').toBe(true);

      const rows = await readChangelog('attributes');
      logChangelog('attribute status cleared to NULL', rows);
      expect(rows).toHaveLength(1);
      const [entry] = rows;
      expect(entry.Operation).toBe(CHANGELOG_OPERATION.UPDATE);
      expect(entry.RecordID).toBe(SEEDED_ATTRIBUTE_CODE);

      const before = rowState(entry.OldRowState)!;
      const after = rowState(entry.NewRowState)!;
      expect(before.Status).toBe(ALIVE_STATUS);
      expect(after.Status).toBeNull();

      const changedFields = Object.keys(after).filter(field => JSON.stringify(after[field]) !== JSON.stringify(before[field]));
      expect(changedFields).toEqual(['Status']);

      const [persisted] = await setupConnection!.query<RowDataPacket[]>(`SELECT Status FROM \`${schema}\`.attributes WHERE Code = ?`, [SEEDED_ATTRIBUTE_CODE]);
      expect(persisted[0].Status, 'the cleared status must be a real SQL NULL, not an empty string').toBeNull();
    });

    it('answers changed:false and logs nothing when a save repeats the persisted NULL status', async () => {
      await setupConnection!.query(`UPDATE \`${schema}\`.attributes SET Status = NULL WHERE Code = ?`, [SEEDED_ATTRIBUTE_CODE]);
      const attribute = await seededAttribute();
      expect(attribute.Status, 'precondition: status is already NULL').toBeNull();
      const oldRow = attributeGridRow(attribute);

      const response = await patchRow('attributes', 'code', oldRow, { ...oldRow, status: null });
      expect(response.status, 'a matched no-op save must still report success').toBe(HTTPResponses.OK);

      const body = await response.json();
      logResponseBody('repeat NULL status save response', body);
      expect(body.changed, 'resaving an already-NULL status is not a real edit').toBe(false);

      const rows = await readChangelog('attributes');
      logChangelog('repeat NULL status save', rows);
      expect(rows, 'a no-op NULL save must not fabricate a changelog row').toHaveLength(0);

      const [persisted] = await setupConnection!.query<RowDataPacket[]>(`SELECT Status FROM \`${schema}\`.attributes WHERE Code = ?`, [SEEDED_ATTRIBUTE_CODE]);
      expect(persisted[0].Status).toBeNull();
    });

    it('a description-only PATCH that omits status must not clear an assigned status', async () => {
      const attribute = await seededAttribute();
      expect(attribute.Status, 'fixture must start at an explicit status').toBe(ALIVE_STATUS);
      const oldRow = attributeGridRow(attribute);
      // The exact shape a status-unaware client sends: `status` is not merely
      // undefined, the key is ABSENT, matching how demapData only maps keys
      // actually present on the object.
      const newRow = { id: 1, code: attribute.Code, description: PARTIAL_PATCH_DESCRIPTION };
      expect(Object.prototype.hasOwnProperty.call(newRow, 'status'), 'this PATCH must omit status, not merely null it').toBe(false);

      const response = await patchRow('attributes', 'code', oldRow, newRow);
      expect(response.status, 'a partial description PATCH must succeed').toBe(HTTPResponses.OK);

      const body = await response.json();
      logResponseBody('partial description-only PATCH response', body);
      expect(body.changed, 'the description edit is a real change').toBe(true);

      const rows = await readChangelog('attributes');
      logChangelog('partial description-only PATCH', rows);
      expect(rows).toHaveLength(1);
      const after = rowState(rows[0].NewRowState)!;
      expect(after.Description).toBe(PARTIAL_PATCH_DESCRIPTION);
      expect(after.Status, 'omitting status from the PATCH must preserve the persisted value, not clear it').toBe(ALIVE_STATUS);

      const [persisted] = await setupConnection!.query<RowDataPacket[]>(`SELECT Status, Description FROM \`${schema}\`.attributes WHERE Code = ?`, [
        SEEDED_ATTRIBUTE_CODE
      ]);
      expect(persisted[0].Status).toBe(ALIVE_STATUS);
      expect(persisted[0].Description).toBe(PARTIAL_PATCH_DESCRIPTION);
    });

    it('answers changed:true and persists an explicit status set on a previously NULL status', async () => {
      await setupConnection!.query(`UPDATE \`${schema}\`.attributes SET Status = NULL WHERE Code = ?`, [SEEDED_ATTRIBUTE_CODE]);
      const attribute = await seededAttribute();
      expect(attribute.Status, 'precondition: status starts NULL').toBeNull();
      const oldRow = attributeGridRow(attribute);
      const newRow = { ...oldRow, status: EXPLICIT_STATUS_AFTER_NULL };

      const response = await patchRow('attributes', 'code', oldRow, newRow);
      expect(response.status, 'NULL -> an explicit status must succeed').toBe(HTTPResponses.OK);

      const body = await response.json();
      logResponseBody('NULL to explicit status response', body);
      expect(body.changed, 'NULL -> an explicit status is a real edit').toBe(true);

      const rows = await readChangelog('attributes');
      logChangelog('NULL to explicit status', rows);
      expect(rows).toHaveLength(1);
      const before = rowState(rows[0].OldRowState)!;
      const after = rowState(rows[0].NewRowState)!;
      expect(before.Status).toBeNull();
      expect(after.Status).toBe(EXPLICIT_STATUS_AFTER_NULL);

      const [persisted] = await setupConnection!.query<RowDataPacket[]>(`SELECT Status FROM \`${schema}\`.attributes WHERE Code = ?`, [SEEDED_ATTRIBUTE_CODE]);
      expect(persisted[0].Status).toBe(EXPLICIT_STATUS_AFTER_NULL);
    });
  });
});

describe('ChangedBy attribution', () => {
  it('truncates an over-length session identity instead of rolling the edit back', async () => {
    // ChangedBy is varchar(64). Under STRICT_TRANS_TABLES an over-length value
    // raises ER_DATA_TOO_LONG — and because the changelog write shares the
    // mutation's transaction, that would roll back the user's legitimate edit.
    const longEmail = `${'a'.repeat(100 - '@si.edu'.length)}@si.edu`;
    expect(longEmail.length).toBeGreaterThan(CHANGED_BY_MAX_LENGTH);
    vi.mocked(auth).mockResolvedValue(memberSession(longEmail) as any);

    const plot = await seededPlot();
    const oldRow = plotGridRow(plot);
    const editedName = 'Test Plot LONG-IDENTITY';

    const response = await patchRow('plots', 'plotID', oldRow, { ...oldRow, plotName: editedName });
    expect(response.status, 'a long identity must not cost the user their edit').toBe(HTTPResponses.OK);

    const rows = await readChangelog('plots');
    logChangelog('long session identity', rows);

    expect(rows).toHaveLength(1);
    expect(rows[0].ChangedBy).toHaveLength(CHANGED_BY_MAX_LENGTH);
    expect(rows[0].ChangedBy).toBe(longEmail.slice(0, CHANGED_BY_MAX_LENGTH));

    const [persisted] = await setupConnection!.query<RowDataPacket[]>(`SELECT PlotName FROM \`${schema}\`.plots WHERE PlotID = ?`, [plot.PlotID]);
    expect(persisted[0].PlotName).toBe(editedName);
  });
});
