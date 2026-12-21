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
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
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
const LOG_PREFIX = '[quadrats-grid-plot-scope]';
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

interface GridRead {
  status: number;
  names: string[];
  plotIDs: number[];
  totalCount: number;
}

function memberSession() {
  return { user: { email: TEST_USER_EMAIL, userStatus: 'global', sites: [{ schemaName: schema }], allsites: [{ schemaName: schema }] } };
}

/** GET as the grid's createFetchQuery builds it: schema, page, pageSize, plotID, plotCensusNumber. */
async function readGrid(plotID: number, pageSize: string = WHOLE_PLOT_PAGE_SIZE): Promise<GridRead> {
  const slugs = [schema, FIRST_PAGE, pageSize, String(plotID), PLOT_CENSUS_NUMBER];
  const request = new NextRequest(`http://localhost/api/fixeddata/${QUADRATS_DATA_TYPE}/${slugs.join('/')}`, { method: 'GET' });
  const response = await GET(request, { params: Promise.resolve({ dataType: QUADRATS_DATA_TYPE, slugs }) });
  const body = (await response.json()) as { output: Array<{ quadratName: string; plotID: number }>; totalCount: number };
  return {
    status: response.status,
    names: body.output.map(row => row.quadratName).sort(),
    plotIDs: Array.from(new Set(body.output.map(row => Number(row.plotID)))),
    totalCount: Number(body.totalCount)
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

async function write(method: 'POST' | 'PATCH' | 'DELETE', plotID: number, body: unknown) {
  // The grid's createPostPatchQuery: schema, gridID, plotID, censusID.
  const slugs = [schema, QUADRATS_GRID_ID, String(plotID), PLOT_CENSUS_NUMBER];
  const request = new NextRequest(`http://localhost/api/fixeddata/${QUADRATS_DATA_TYPE}/${slugs.join('/')}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const handler = { POST, PATCH, DELETE }[method];
  const response = await handler(request, { params: Promise.resolve({ dataType: QUADRATS_DATA_TYPE, slugs }) });
  const responseBody = await response.json();
  console.log(`${LOG_PREFIX} ${method} -> ${response.status} ${JSON.stringify(responseBody)}`);
  return response.status;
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
  const [plotResult] = await setupConnection.query<ResultSetHeader>(
    `INSERT INTO \`${schema}\`.plots (PlotName, LocationName, CountryName, DimensionX, DimensionY, Area, GlobalX, GlobalY, GlobalZ, PlotShape, PlotDescription)
     VALUES ('Rehearsal December', 'Test Location', 'Panama', 500, 500, 250000, 0, 0, 0, 'square', 'new plot for the quadrats grid scope test')`
  );
  newPlotID = plotResult.insertId;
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
    expect(onePageRead.totalCount, 'FOUND_ROWS counts the plot’s rows past the LIMIT').toBe(busyPlotNames.length);
  });
});

describe('Quadrats grid add, edit and delete keep to the selected plot', () => {
  const ADDED_NAME = 'GRIDADD01';
  const EDITED_NAME = 'GRIDEDIT01';
  const ADDED_START_X = 200;

  it('a row added in the grid appears in its plot only', async () => {
    const before = await readGrid(newPlotID);

    const status = await write('POST', newPlotID, { newRow: { ...gridRow(newPlotID, 0, ADDED_NAME, ADDED_START_X), id: 0 } });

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

    const status = await write('PATCH', newPlotID, { oldRow, newRow: { ...oldRow, quadratName: EDITED_NAME } });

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

    const status = await write('DELETE', newPlotID, { newRow: { id: quadratID, quadratID } });

    expect(status).toBe(HTTPResponses.OK);
    const after = await readGrid(newPlotID);
    expect(after.names).not.toContain(EDITED_NAME);
    expect(after.totalCount).toBe(before.totalCount - 1);
    expect(await readGrid(busyPlotID), 'deleting in one plot leaves the other plot alone').toEqual(busyPlotBefore);
  });
});
