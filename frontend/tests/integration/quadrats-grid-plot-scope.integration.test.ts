/**
 * The Quadrats grid shows the selected plot's quadrats only.
 *
 * Quadrats belong to a plot. The unfiltered grid read (GET /api/fixeddata/quadrats) used
 * the same site-wide SELECT as attributes and species, so a new, empty plot on dev listed
 * another plot's 625 quadrats (Testing_Large, 2026-12-11). The filtered read
 * (fixeddatafilter) was already plot-scoped.
 *
 * Drives the production fixeddata GET, POST, PATCH and DELETE handlers against local MySQL,
 * the way the grid calls them, and checks the rows and the total the grid pages by.
 *
 * SAFETY: hard-fails before any write if the ConnectionManager pool host is not local.
 */
import { isDeepStrictEqual } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectionManager from '@/lib/db/connectionmanager';
import { setupTestDatabase, teardownTestDatabase, DEFAULT_TEST_CONFIG, type TestDatabaseConfig } from '../setup/local-db-setup';
import { HTTPResponses } from '@/config/macros';
import type { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/app/actions/cookiemanager', () => ({
  getCookie: vi.fn(),
  getCookieOrDefault: vi.fn(),
  submitCookie: vi.fn(),
  deleteCookie: vi.fn()
}));

import { auth } from '@/auth';
import { getCookie } from '@/app/actions/cookiemanager';
import { DELETE, GET, PATCH, POST } from '@/app/api/fixeddata/[dataType]/[[...slugs]]/route';
import { NextRequest } from 'next/server';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'] as const;
const QUADRATS_DATA_TYPE = 'quadrats';
const QUADRATS_GRID_ID = 'quadratID';
const TEST_USER_EMAIL = 'quadrats-grid-plot-scope@forestgeo.test';
const FIRST_PAGE = '0';
const WHOLE_PLOT_PAGE_SIZE = '100';
const ONE_ROW_PAGE_SIZE = '1';
const PLOT_CENSUS_NUMBER = '1';
const QUADRAT_SIDE_METRES = 20;
const EMPTY_PLOT_QUADRAT_NAMES = ['EMPTYPLOT01', 'EMPTYPLOT02'];
const BUSY_PLOT_EXTRA_NAMES = ['BUSYPLOT01', 'BUSYPLOT02', 'BUSYPLOT03'];

let setupConnection: Connection | null = null;
let config: TestDatabaseConfig;
let schema: string;
/** The seeded plot, standing in for the plot that already has many quadrats. */
let busyPlotID: number;
/** A plot created by the test, standing in for the new demo plot. */
let newPlotID: number;

const connectionManager = ConnectionManager.getInstance();

interface GridRowIdentity {
  quadratID: number;
  quadratName: string;
  plotID: number;
}

function memberSession() {
  return { user: { email: TEST_USER_EMAIL, userStatus: 'global', sites: [{ schemaName: schema }], allsites: [{ schemaName: schema }] } };
}

/** GET as the grid's createFetchQuery builds it: schema, page, pageSize, plotID, plotCensusNumber. */
async function readGrid(plotID: number, pageSize = WHOLE_PLOT_PAGE_SIZE, page = FIRST_PAGE) {
  const slugs = [schema, page, pageSize, String(plotID), PLOT_CENSUS_NUMBER];
  const request = new NextRequest(`http://localhost/api/fixeddata/${QUADRATS_DATA_TYPE}/${slugs.join('/')}`, { method: 'GET' });
  const response = await GET(request, { params: Promise.resolve({ dataType: QUADRATS_DATA_TYPE, slugs }) });
  const body = (await response.json()) as { output?: GridRowIdentity[]; totalCount: number };
  if (response.status === HTTPResponses.OK) {
    expect(Array.isArray(body.output), 'a successful grid response must include an output array').toBe(true);
  }
  const rows = (body.output ?? []).map(({ quadratID, quadratName, plotID }) => ({ quadratID, quadratName, plotID }));
  return {
    status: response.status,
    rows,
    names: rows.map(row => row.quadratName).sort(),
    plotIDs: Array.from(new Set(rows.map(row => row.plotID))),
    totalCount: body.totalCount
  };
}

async function storedNames(plotID: number): Promise<string[]> {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT QuadratName FROM \`${schema}\`.quadrats WHERE PlotID = ? ORDER BY QuadratName`, [
    plotID
  ]);
  return rows.map(row => String(row.QuadratName)).sort();
}

async function storedQuadratID(plotID: number, quadratName: string): Promise<number> {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT QuadratID FROM \`${schema}\`.quadrats WHERE PlotID = ? AND QuadratName = ?`, [
    plotID,
    quadratName
  ]);
  return Number(rows[0].QuadratID);
}

async function insertQuadrats(plotID: number, names: string[]): Promise<void> {
  for (const [index, quadratName] of names.entries()) {
    await setupConnection!.query<ResultSetHeader>(
      `INSERT INTO \`${schema}\`.quadrats (PlotID, QuadratName, StartX, StartY, DimensionX, DimensionY, Area, QuadratShape)
       VALUES (?, ?, ?, 400, ?, ?, ?, 'square')`,
      [plotID, quadratName, index * QUADRAT_SIDE_METRES, QUADRAT_SIDE_METRES, QUADRAT_SIDE_METRES, QUADRAT_SIDE_METRES * QUADRAT_SIDE_METRES]
    );
  }
}

async function write(method: 'POST' | 'PATCH' | 'DELETE', plotID: number, body: unknown, gridID = QUADRATS_GRID_ID) {
  // The grid's createPostPatchQuery: schema, gridID, plotID, censusID.
  const slugs = [schema, gridID, String(plotID), PLOT_CENSUS_NUMBER];
  const request = new NextRequest(`http://localhost/api/fixeddata/${QUADRATS_DATA_TYPE}/${slugs.join('/')}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const handler = { POST, PATCH, DELETE }[method];
  const response = await handler(request, { params: Promise.resolve({ dataType: QUADRATS_DATA_TYPE, slugs }) });
  return { status: response.status, body: (await response.json()) as { error?: unknown; message?: unknown } };
}

function gridRow(plotID: number, quadratID: number, quadratName: string, startX: number) {
  return {
    id: quadratID,
    quadratID,
    plotID,
    quadratName,
    startX,
    startY: 0,
    dimensionX: QUADRAT_SIDE_METRES,
    dimensionY: QUADRAT_SIDE_METRES,
    area: QUADRAT_SIDE_METRES * QUADRAT_SIDE_METRES,
    quadratShape: 'square'
  };
}

async function insertPlot(plotName: string): Promise<number> {
  const [result] = await setupConnection!.query<ResultSetHeader>(
    `INSERT INTO \`${schema}\`.plots (PlotName, LocationName, CountryName, DimensionX, DimensionY, Area, GlobalX, GlobalY, GlobalZ, PlotShape, PlotDescription)
     VALUES (?, 'Test Location', 'Panama', 500, 500, 250000, 0, 0, 0, 'square', 'new plot for the quadrats grid scope test')`,
    [plotName]
  );
  return result.insertId;
}

beforeAll(async () => {
  const host = process.env.AZURE_SQL_SERVER;
  if (!host || !LOCAL_HOSTS.includes(host as (typeof LOCAL_HOSTS)[number])) {
    throw new Error(`REFUSING TO RUN: ConnectionManager host is '${host}', not local. Aborting to avoid writing to a real database.`);
  }
  const setup = await setupTestDatabase(DEFAULT_TEST_CONFIG);
  setupConnection = setup.connection;
  config = setup.config;
  schema = config.database;
  busyPlotID = setup.testData.plots[0].plotID;
  await insertQuadrats(busyPlotID, BUSY_PLOT_EXTRA_NAMES);
  newPlotID = await insertPlot('Rehearsal December');
}, 90000);

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue(memberSession() as never);
  vi.mocked(getCookie).mockResolvedValue('1');
});

afterAll(async () => {
  await connectionManager.closeConnection();
  await teardownTestDatabase(setupConnection, config);
});

describe('Quadrats grid read is scoped to the selected plot', () => {
  it('lists nothing for a new plot, even when another plot of the site has quadrats', async () => {
    expect((await storedNames(busyPlotID)).length, 'precondition: the other plot has quadrats').toBeGreaterThan(0);

    const read = await readGrid(newPlotID);

    expect(read.status).toBe(HTTPResponses.OK);
    expect(read.names, 'a new plot has no quadrats of its own, so the grid must be empty').toEqual([]);
    expect(read.totalCount, 'the total the grid pages by counts this plot only').toBe(0);
  });

  it('lists exactly the plot’s own quadrats, with a total that counts beyond the page', async () => {
    await insertQuadrats(newPlotID, EMPTY_PLOT_QUADRAT_NAMES);
    const busyPlotNames = await storedNames(busyPlotID);

    const newPlotRead = await readGrid(newPlotID);
    expect(newPlotRead.names).toEqual(EMPTY_PLOT_QUADRAT_NAMES);
    expect(newPlotRead.plotIDs).toEqual([newPlotID]);
    expect(newPlotRead.totalCount).toBe(EMPTY_PLOT_QUADRAT_NAMES.length);

    const busyPlotRead = await readGrid(busyPlotID);
    expect(busyPlotRead.names, 'the other plot sees its own quadrats and none of the new plot’s').toEqual(busyPlotNames);
    expect(busyPlotRead.totalCount).toBe(busyPlotNames.length);

    const onePageRead = await readGrid(busyPlotID, ONE_ROW_PAGE_SIZE);
    expect(onePageRead.names).toHaveLength(1);
    expect(onePageRead.totalCount, 'the grid total includes the plot’s rows beyond the first page').toBe(busyPlotNames.length);
  });
});

describe('Quadrats grid add, edit and delete keep to the selected plot', () => {
  const ADDED_NAME = 'GRIDADD01';
  const EDITED_NAME = 'GRIDEDIT01';
  const ADDED_START_X = 200;

  it('a row added in the grid appears in its plot only', async () => {
    const before = await readGrid(newPlotID);

    const { status } = await write('POST', newPlotID, { newRow: { ...gridRow(newPlotID, 0, ADDED_NAME, ADDED_START_X), id: 0 } });

    expect(status).toBe(HTTPResponses.OK);
    const after = await readGrid(newPlotID);
    expect(after.names).toEqual([...before.names, ADDED_NAME].sort());
    expect(after.totalCount).toBe(before.totalCount + 1);
    expect((await readGrid(busyPlotID)).names).not.toContain(ADDED_NAME);
  });

  it('an edit made in the grid shows on the next read of the plot', async () => {
    const quadratID = await storedQuadratID(newPlotID, ADDED_NAME);
    const oldRow = gridRow(newPlotID, quadratID, ADDED_NAME, ADDED_START_X);
    const before = await readGrid(newPlotID);

    const { status } = await write('PATCH', newPlotID, { oldRow, newRow: { ...oldRow, quadratName: EDITED_NAME } });

    expect(status).toBe(HTTPResponses.OK);
    const after = await readGrid(newPlotID);
    expect(after.names).toContain(EDITED_NAME);
    expect(after.names).not.toContain(ADDED_NAME);
    expect(after.totalCount).toBe(before.totalCount);
  });

  it('a row deleted in the grid leaves the plot’s list and total', async () => {
    const quadratID = await storedQuadratID(newPlotID, EDITED_NAME);
    const before = await readGrid(newPlotID);
    const busyPlotBefore = await readGrid(busyPlotID);

    const { status } = await write('DELETE', newPlotID, { newRow: { id: quadratID, quadratID } });

    expect(status).toBe(HTTPResponses.OK);
    const after = await readGrid(newPlotID);
    expect(after.names).not.toContain(EDITED_NAME);
    expect(after.totalCount).toBe(before.totalCount - 1);
    expect(await readGrid(busyPlotID), 'deleting in one plot leaves the other plot alone').toEqual(busyPlotBefore);
  });
});

async function quadratsState() {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT * FROM \`${schema}\`.quadrats ORDER BY QuadratID`);
  const [audit] = await setupConnection!.query<RowDataPacket[]>(`SELECT * FROM \`${schema}\`.unifiedchangelog WHERE TableName = ? ORDER BY ChangeID`, [
    QUADRATS_DATA_TYPE
  ]);
  return { rows, audit };
}

async function storedQuadrat(quadratID: number) {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT * FROM \`${schema}\`.quadrats WHERE QuadratID = ?`, [quadratID]);
  return rows[0];
}

describe('Quadrats grid writes require a valid plot and name', () => {
  const EDIT_NAME = 'VALIDATION ROW';
  const ABSENT_PLOT_ID = 2_147_483_647;
  let lastQuadratID: number;
  let lastChangeID: number;

  beforeEach(async () => {
    const { rows, audit } = await quadratsState();
    lastQuadratID = rows.at(-1)?.QuadratID ?? 0;
    lastChangeID = audit.at(-1)?.ChangeID ?? 0;
  });

  afterEach(async () => {
    // An accepted invalid write can orphan a row or move it to another plot.
    await setupConnection!.query(`DELETE FROM \`${schema}\`.quadrats WHERE QuadratID > ?`, [lastQuadratID]);
    await setupConnection!.query(`DELETE FROM \`${schema}\`.unifiedchangelog WHERE TableName = ? AND ChangeID > ?`, [QUADRATS_DATA_TYPE, lastChangeID]);
  });

  async function seedEditRow(name = EDIT_NAME) {
    await insertQuadrats(newPlotID, [name]);
    const quadratID = await storedQuadratID(newPlotID, name);
    return { ...gridRow(newPlotID, quadratID, name, 0), startY: 400, isActive: 1, deletedAt: null };
  }

  async function expectRefusal(method: 'POST' | 'PATCH', reason: string, payload: unknown, gridID?: string) {
    const before = await quadratsState();
    const { status, body } = await write(method, newPlotID, payload, gridID);
    const after = await quadratsState();
    const result = {
      status,
      matchingErrorAndMessage: typeof body.error === 'string' && body.error.trim().length > 0 && body.error === body.message,
      quadratsUnchanged: isDeepStrictEqual(after.rows, before.rows),
      auditUnchanged: isDeepStrictEqual(after.audit, before.audit)
    };
    expect
      .soft(result, `${method} ${reason}`)
      .toEqual({ status: HTTPResponses.INVALID_REQUEST, matchingErrorAndMessage: true, quadratsUnchanged: true, auditUnchanged: true });
  }

  it.each(['plotID', 'quadratName'] as const)('POST refuses an omitted %s', async field => {
    const newRow: Partial<ReturnType<typeof gridRow>> = gridRow(newPlotID, 0, EDIT_NAME, 0);
    delete newRow[field];
    await expectRefusal('POST', `omitted ${field}`, { newRow });
  });

  describe.each(['POST', 'PATCH'] as const)('%s with explicit invalid identity values', method => {
    it.each([
      { label: 'null plot ID', changes: { plotID: null }, repeatOnPost: true },
      { label: 'boolean true plot ID', changes: { plotID: true } },
      { label: 'boolean false plot ID', changes: { plotID: false } },
      { label: 'object plot ID', changes: { plotID: { value: 1 } } },
      { label: 'singleton array plot ID', changes: { plotID: [1] } },
      { label: 'zero plot ID', changes: { plotID: 0 } },
      { label: 'negative plot ID', changes: { plotID: -1 } },
      { label: 'fractional plot ID', changes: { plotID: 1.5 } },
      { label: 'whitespace-only plot ID', changes: { plotID: '  ' } },
      { label: 'space-padded plot ID', changes: { plotID: ' 1 ' } },
      { label: 'signed plot ID', changes: { plotID: '+1' } },
      { label: 'partially numeric plot ID', changes: { plotID: '1x' } },
      { label: 'overflow plot ID', changes: { plotID: 2_147_483_648 } },
      { label: 'well-formed plot ID with no parent', changes: { plotID: ABSENT_PLOT_ID } },
      { label: 'null name', changes: { quadratName: null }, repeatOnPost: true },
      { label: 'empty name', changes: { quadratName: '' } },
      { label: 'whitespace-only name', changes: { quadratName: ' \t ' } },
      { label: 'numeric name', changes: { quadratName: 123 } },
      { label: 'boolean name', changes: { quadratName: true } },
      { label: 'object name', changes: { quadratName: { value: EDIT_NAME } } },
      { label: 'singleton array name', changes: { quadratName: [EDIT_NAME] } }
    ])('refuses $label', async ({ label, changes, repeatOnPost }) => {
      const oldRow = method === 'PATCH' ? await seedEditRow() : undefined;
      const newRow = { ...(oldRow ?? gridRow(newPlotID, 0, EDIT_NAME, 0)), startX: 10, ...changes };
      await expectRefusal(method, label, { oldRow, newRow });
      if (method === 'POST' && repeatOnPost) await expectRefusal(method, `repeated ${label}`, { newRow });
    });
  });

  it.each([
    { label: 'PLOTID set to null', changes: { PLOTID: null } },
    { label: 'QUADRATNAME set to spaces', changes: { QUADRATNAME: '  ' } },
    { label: 'alternate-cased boolean PlotId', changes: { PlotId: true } },
    { label: 'noncanonical QUADRATID', changes: { QUADRATID: 10_000 } },
    {
      label: 'dotted-I plot key',
      changes: {
        get 'Plot\u0130D'() {
          return newPlotID;
        }
      }
    },
    { label: 'dotted plot key', changes: { 'quadrats.plotID': null } },
    { label: 'dotted name key', changes: { 'quadrats.quadratName': '  ' } }
  ])('PATCH refuses $label alongside the canonical fields', async ({ label, changes }) => {
    const oldRow = await seedEditRow();
    await expectRefusal('PATCH', label, { oldRow, newRow: { ...oldRow, startX: 10, ...changes } });
  });

  it('POST refuses a plotID grid key even with a complete row', async () => {
    await expectRefusal('POST', 'plotID grid key', { newRow: gridRow(newPlotID, 0, EDIT_NAME, 0) }, 'plotID');
  });

  it('requires a blank legacy name to be repaired in newRow before saving', async () => {
    const legacyRow = await seedEditRow('');
    const before = await storedQuadrat(legacyRow.quadratID);
    const { quadratName: _omittedName, ...rowWithoutName } = legacyRow;
    await expectRefusal('PATCH', 'blank persisted name omitted by the grid', { oldRow: rowWithoutName, newRow: { ...rowWithoutName, startX: 11 } });
    await expectRefusal('PATCH', 'blank persisted name with a valid name claimed in oldRow', {
      oldRow: { ...rowWithoutName, quadratName: EDIT_NAME },
      newRow: { ...rowWithoutName, startX: 12 }
    });

    const { status } = await write('PATCH', newPlotID, {
      oldRow: rowWithoutName,
      newRow: { ...rowWithoutName, quadratName: '  007  Repaired  ', startX: 13 }
    });
    expect(status).toBe(HTTPResponses.OK);
    const repaired = await storedQuadrat(legacyRow.quadratID);
    expect(repaired).toMatchObject({ PlotID: newPlotID, QuadratName: '007  Repaired' });
    expect(Number(repaired.StartX)).toBe(13);
    expect({ ...repaired, StartX: before.StartX, QuadratName: before.QuadratName }).toEqual(before);
  });

  it('keeps both persisted identity fields on a valid coordinate-only PATCH', async () => {
    const row = await seedEditRow();
    const before = await storedQuadrat(row.quadratID);
    const { status } = await write('PATCH', newPlotID, {
      oldRow: { ...row, plotID: busyPlotID, quadratName: 'MISLEADING NAME' },
      newRow: { startX: 1.25 }
    });
    expect(status).toBe(HTTPResponses.OK);
    const edited = await storedQuadrat(row.quadratID);
    expect(edited).toMatchObject({ PlotID: newPlotID, QuadratName: EDIT_NAME });
    expect(Number(edited.StartX)).toBe(1.25);
    expect({ ...edited, StartX: before.StartX }).toEqual(before);
  });

  it('accepts a decimal-string plot ID and identical quadrats across plots, with a same-plot conflict', async () => {
    const name = '009  Shared';
    const row = gridRow(newPlotID, 0, name, 17);
    const first = await write('POST', newPlotID, { newRow: { ...row, plotID: String(newPlotID) } });
    const second = await write('POST', busyPlotID, { newRow: { ...row, plotID: busyPlotID } });
    const duplicate = await write('POST', newPlotID, { newRow: row });

    expect([first.status, second.status, duplicate.status]).toEqual([HTTPResponses.OK, HTTPResponses.OK, HTTPResponses.CONFLICT]);
    const firstStored = await storedQuadrat(await storedQuadratID(newPlotID, name));
    const secondStored = await storedQuadrat(await storedQuadratID(busyPlotID, name));
    expect(secondStored).toEqual({ ...firstStored, QuadratID: secondStored.QuadratID, PlotID: busyPlotID });
  });
});

describe('Quadrats grid pagination totals are independent of other reads', () => {
  let largerPlot: number;
  let smallerPlot: number;
  let emptyPlot: number;

  async function orderedRows(plotID: number): Promise<GridRowIdentity[]> {
    const [rows] = await setupConnection!.query<RowDataPacket[]>(
      `SELECT QuadratID, QuadratName, PlotID FROM \`${schema}\`.quadrats WHERE PlotID = ? ORDER BY QuadratID`,
      [plotID]
    );
    return rows.map(row => ({ quadratID: row.QuadratID, quadratName: row.QuadratName, plotID: row.PlotID }));
  }

  beforeAll(async () => {
    largerPlot = await insertPlot('Pagination three rows');
    smallerPlot = await insertPlot('Pagination two rows');
    emptyPlot = await insertPlot('Pagination empty');
    await insertQuadrats(largerPlot, ['ZEBRA', 'INACTIVE', 'ALPHA']);
    await insertQuadrats(smallerPlot, ['SECOND', 'FIRST']);
    await setupConnection!.query(`UPDATE \`${schema}\`.quadrats SET IsActive = 0 WHERE PlotID = ? AND QuadratName = ?`, [largerPlot, 'INACTIVE']);
  });

  it.each([
    { label: 'a full page including an inactive row', page: 0, size: 100 },
    { label: 'a one-row page after the first page', page: 1, size: 1 },
    { label: 'a page beyond the last row', page: 3, size: 1 },
    { label: 'an empty plot', page: 0, size: 100, empty: true }
  ])('returns ID-ordered rows and the full numeric total for $label', async ({ page, size, empty }) => {
    const plotID = empty ? emptyPlot : largerPlot;
    const expected = await orderedRows(plotID);
    const read = await readGrid(plotID, String(size), String(page));

    expect(read.status).toBe(HTTPResponses.OK);
    expect.soft(read.rows).toEqual(expected.slice(page * size, (page + 1) * size));
    expect.soft(read.totalCount, `numeric total for plot ${plotID}`).toBe(expected.length);
  });

  it('keeps the full total when another one-row SELECT runs on the page query session', async () => {
    const expected = await orderedRows(largerPlot);
    const executeQuery = connectionManager.executeQuery.bind(connectionManager);
    const spy = vi.spyOn(connectionManager, 'executeQuery').mockImplementation(async (sql, params, transactionID) => {
      if (transactionID) return executeQuery(sql, params, transactionID);
      const [rows] = await setupConnection!.query(sql, params);
      await setupConnection!.query('SELECT 1');
      return rows;
    });

    try {
      const read = await readGrid(largerPlot, ONE_ROW_PAGE_SIZE);
      expect(read.status).toBe(HTTPResponses.OK);
      expect.soft(read.rows).toEqual(expected.slice(0, 1));
      expect.soft(read.totalCount, 'full plot total after an unrelated one-row SELECT').toBe(expected.length);
    } finally {
      spy.mockRestore();
    }
  });

  it('returns each plot’s own row and total across 32 alternating pooled reads', async () => {
    const largeCount = (await orderedRows(largerPlot)).length;
    const smallCount = (await orderedRows(smallerPlot)).length;
    const requests = Array.from({ length: 32 }, (_, index) =>
      index % 2 === 0 ? { plotID: largerPlot, total: largeCount } : { plotID: smallerPlot, total: smallCount }
    );
    const reads = await Promise.all(requests.map(({ plotID }) => readGrid(plotID, ONE_ROW_PAGE_SIZE)));
    const mismatches = reads.flatMap((read, index) => {
      const { plotID, total } = requests[index];
      const rowPlots = read.rows.map(row => row.plotID);
      if (read.status === HTTPResponses.OK && rowPlots.length === 1 && rowPlots[0] === plotID && read.totalCount === total) return [];
      return [
        `#${index + 1} plot ${plotID}: status ${read.status}, row plots ${JSON.stringify(rowPlots)}, total ${JSON.stringify(read.totalCount)} (expected ${total})`
      ];
    });

    expect(mismatches, 'every pooled response must have status 200, one row from its plot, and that plot’s numeric total').toEqual([]);
  });
});
