/**
 * The server applies the plot dialog's own rules (lib/plots/plot-validation.ts) on plots POST and PATCH.
 *
 * Drives the production fixeddata routes against real local MySQL. A PATCH is validated only on the fields it
 * really changes, compared numerically with the stored row, so a plot that already holds an old bad value can
 * still be edited: the dialog re-sends every field, and mysql2 returns DECIMALs as strings ("250000.000000").
 *
 * SAFETY: hard-fails before any write if the ConnectionManager pool host is not local.
 */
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
import { PATCH, POST } from '@/app/api/fixeddata/[dataType]/[[...slugs]]/route';
import { NextRequest } from 'next/server';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'] as const;
const LOG_PREFIX = '[plot-write-validation]';
const PLOTS_DATA_TYPE = 'plots';
const PLOTS_GRID_ID = 'plotID';
const TEST_USER_EMAIL = 'plot-write-validation@forestgeo.test';
const PLOT_NAME_PREFIX = 'Validation Plot';

const AREA_MUST_BE_POSITIVE = 'Plot area must be a number greater than zero.';
const DIMENSION_X_MUST_BE_POSITIVE = 'X dimension must be a number greater than zero.';
const PLOT_NAME_REQUIRED = 'Plot name is required.';
const GLOBAL_X_MUST_BE_NUMBER = 'Global X-coordinate must be a number.';
const EPSG_OUT_OF_RANGE_FRAGMENT = 'EPSG code must be an integer between';

const LEGACY_NEGATIVE_AREA = -5;
const VALID_AREA = 250000;
const GEOGRAPHIC_EPSG = 4326;
const NEGATIVE_GLOBAL_X = -79.85;

let setupConnection: Connection | null = null;
let config: TestDatabaseConfig;
let schema: string;
let plotCounter = 0;
const createdPlotIDs: number[] = [];

const connectionManager = ConnectionManager.getInstance();

interface StoredPlot extends RowDataPacket {
  PlotID: number;
  PlotName: string | null;
  DimensionX: string | null;
  DimensionY: string | null;
  Area: string | null;
  GlobalX: string | null;
  GlobalCoordinatesEPSG: number | null;
  PlotDescription: string | null;
}

function memberSession() {
  return { user: { email: TEST_USER_EMAIL, userStatus: 'global', sites: [{ schemaName: schema }], allsites: [{ schemaName: schema }] } };
}

function nextPlotName(): string {
  plotCounter += 1;
  return `${PLOT_NAME_PREFIX} ${plotCounter}`;
}

async function insertPlot(columns: Record<string, unknown>): Promise<number> {
  const [result] = await setupConnection!.query<ResultSetHeader>(`INSERT INTO \`${schema}\`.plots SET ?`, [{ PlotName: nextPlotName(), ...columns }]);
  createdPlotIDs.push(result.insertId);
  return result.insertId;
}

async function readPlot(plotID: number): Promise<StoredPlot> {
  const [rows] = await setupConnection!.query<StoredPlot[]>(`SELECT * FROM \`${schema}\`.plots WHERE PlotID = ?`, [plotID]);
  return rows[0];
}

async function countPlotsNamed(plotName: string): Promise<number> {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM \`${schema}\`.plots WHERE PlotName = ?`, [plotName]);
  return Number(rows[0].total);
}

async function send(method: 'POST' | 'PATCH', body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const slugs = [schema, PLOTS_GRID_ID];
  const request = new NextRequest(`http://localhost/api/fixeddata/${PLOTS_DATA_TYPE}/${slugs.join('/')}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const handler = method === 'POST' ? POST : PATCH;
  const response = await handler(request, { params: Promise.resolve({ dataType: PLOTS_DATA_TYPE, slugs }) });
  const responseBody = (await response.json()) as Record<string, unknown>;
  console.log(`${LOG_PREFIX} ${method} -> ${response.status} ${JSON.stringify(responseBody)}`);
  return { status: response.status, body: responseBody };
}

/** What the dialog sends on save: every field of the plot as the grid holds it, DECIMALs as the strings mysql2 returned. */
function dialogRowFor(stored: StoredPlot): Record<string, unknown> {
  return {
    id: stored.PlotID,
    plotID: stored.PlotID,
    plotName: stored.PlotName,
    dimensionX: stored.DimensionX,
    dimensionY: stored.DimensionY,
    area: stored.Area,
    globalX: stored.GlobalX,
    globalCoordinatesEPSG: stored.GlobalCoordinatesEPSG,
    plotDescription: stored.PlotDescription
  };
}

async function patchViaDialog(plotID: number, changes: Record<string, unknown>) {
  const stored = await readPlot(plotID);
  const oldRow = dialogRowFor(stored);
  return send('PATCH', { oldRow, newRow: { ...oldRow, ...changes } });
}

beforeAll(async () => {
  const host = process.env.AZURE_SQL_SERVER;
  console.log(`${LOG_PREFIX} resolved ConnectionManager host = '${host}'`);
  if (!host || !LOCAL_HOSTS.includes(host as (typeof LOCAL_HOSTS)[number])) {
    throw new Error(`REFUSING TO RUN: ConnectionManager host is '${host}', not local. Aborting to avoid writing to a real database.`);
  }
  const setup = await setupTestDatabase(DEFAULT_TEST_CONFIG);
  setupConnection = setup.connection;
  config = setup.config;
  schema = config.database;
}, 90000);

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue(memberSession() as never);
  vi.mocked(getCookie).mockResolvedValue('');
});

afterEach(async () => {
  for (const id of createdPlotIDs.splice(0)) {
    await setupConnection!.query(`DELETE FROM \`${schema}\`.plots WHERE PlotID = ?`, [id]);
  }
});

afterAll(async () => {
  await connectionManager.closeConnection();
  await teardownTestDatabase(setupConnection, config);
});

describe('plots POST applies the dialog rules', () => {
  it('refuses a negative area with the dialog message and inserts nothing', async () => {
    const plotName = nextPlotName();

    const { status, body } = await send('POST', { newRow: { plotName, area: LEGACY_NEGATIVE_AREA } });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.error).toBe(AREA_MUST_BE_POSITIVE);
    expect(body.message).toBe(AREA_MUST_BE_POSITIVE);
    expect(await countPlotsNamed(plotName)).toBe(0);
  });

  it('reports every failing field, not only the first', async () => {
    const { status, body } = await send('POST', { newRow: { plotName: '   ', dimensionX: 0, area: LEGACY_NEGATIVE_AREA, globalX: 'north' } });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    for (const sentence of [PLOT_NAME_REQUIRED, DIMENSION_X_MUST_BE_POSITIVE, AREA_MUST_BE_POSITIVE, GLOBAL_X_MUST_BE_NUMBER]) {
      expect(body.message, `message must carry "${sentence}"`).toEqual(expect.stringContaining(sentence));
    }
  });

  it('refuses an EPSG code outside the accepted range', async () => {
    const { status, body } = await send('POST', { newRow: { plotName: nextPlotName(), globalCoordinatesEPSG: 12 } });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toEqual(expect.stringContaining(EPSG_OUT_OF_RANGE_FRAGMENT));
  });

  it('accepts a negative global origin and a geographic EPSG code', async () => {
    const plotName = nextPlotName();

    const { status } = await send('POST', { newRow: { plotName, area: VALID_AREA, globalX: NEGATIVE_GLOBAL_X, globalCoordinatesEPSG: GEOGRAPHIC_EPSG } });

    expect(status).toBe(HTTPResponses.OK);
    expect(await countPlotsNamed(plotName)).toBe(1);
  });
});

describe('plots PATCH validates only the fields it changes', () => {
  it('refuses a change to a negative area and leaves the row untouched', async () => {
    const plotID = await insertPlot({ Area: VALID_AREA });

    const { status, body } = await patchViaDialog(plotID, { area: LEGACY_NEGATIVE_AREA });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.error).toBe(AREA_MUST_BE_POSITIVE);
    expect(Number((await readPlot(plotID)).Area)).toBe(VALID_AREA);
  });

  it('refuses a change from one bad value to another bad value', async () => {
    const plotID = await insertPlot({ Area: LEGACY_NEGATIVE_AREA });

    const { status } = await patchViaDialog(plotID, { area: -6 });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(Number((await readPlot(plotID)).Area)).toBe(LEGACY_NEGATIVE_AREA);
  });

  it('lets a plot with an old bad area be edited elsewhere, even though the dialog re-sends the DECIMAL string', async () => {
    const plotID = await insertPlot({ Area: LEGACY_NEGATIVE_AREA, DimensionX: 100 });
    expect((await readPlot(plotID)).Area, 'mysql2 hands DECIMALs back as strings').toBe('-5.000000');

    const { status } = await patchViaDialog(plotID, { plotDescription: 'edited next to a legacy value' });

    expect(status, 'the untouched bad area must not block an unrelated edit').toBe(HTTPResponses.OK);
    const after = await readPlot(plotID);
    expect(after.PlotDescription).toBe('edited next to a legacy value');
    expect(Number(after.Area)).toBe(LEGACY_NEGATIVE_AREA);
  });

  it('treats the same number sent as a JSON number or a DECIMAL string as unchanged', async () => {
    const plotID = await insertPlot({ Area: LEGACY_NEGATIVE_AREA });

    const asNumber = await patchViaDialog(plotID, { area: LEGACY_NEGATIVE_AREA, plotDescription: 'number form' });
    const asDecimalString = await patchViaDialog(plotID, { area: '-5.000000', plotDescription: 'string form' });

    expect(asNumber.status).toBe(HTTPResponses.OK);
    expect(asDecimalString.status).toBe(HTTPResponses.OK);
  });

  it('lets a legacy plot with no name be edited elsewhere', async () => {
    const plotID = await insertPlot({ PlotName: null });

    const { status } = await patchViaDialog(plotID, { plotDescription: 'nameless legacy plot' });

    expect(status).toBe(HTTPResponses.OK);
  });

  it('refuses blanking the name of a named plot', async () => {
    const plotID = await insertPlot({});

    const { status, body } = await patchViaDialog(plotID, { plotName: '  ' });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toBe(PLOT_NAME_REQUIRED);
  });

  it('accepts a negative global origin and a geographic EPSG code on edit', async () => {
    const plotID = await insertPlot({ Area: VALID_AREA });

    const { status } = await patchViaDialog(plotID, { globalX: NEGATIVE_GLOBAL_X, globalCoordinatesEPSG: GEOGRAPHIC_EPSG });

    expect(status).toBe(HTTPResponses.OK);
    const after = await readPlot(plotID);
    expect(Number(after.GlobalX)).toBe(NEGATIVE_GLOBAL_X);
    expect(after.GlobalCoordinatesEPSG).toBe(GEOGRAPHIC_EPSG);
  });

  it('accepts clearing the EPSG code with an explicit null', async () => {
    const plotID = await insertPlot({ GlobalCoordinatesEPSG: GEOGRAPHIC_EPSG });

    const { status } = await patchViaDialog(plotID, { globalCoordinatesEPSG: null });

    expect(status).toBe(HTTPResponses.OK);
    expect((await readPlot(plotID)).GlobalCoordinatesEPSG).toBeNull();
  });
});
