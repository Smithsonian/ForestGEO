/**
 * quadrats.DimensionX/DimensionY are INT columns, so MySQL silently rounds a fractional size (2.5 is stored as 3).
 * The grid's quadrat POST and PATCH refuse it with a 400 that names the field the way the grid labels it
 * ("Dimension X"); StartX/StartY are decimal columns and stay accepted, and 20.0 is a whole number.
 *
 * Drives the production fixeddata routes against real local MySQL.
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
const LOG_PREFIX = '[quadrat-grid-fractional-dimensions]';
const QUADRATS_DATA_TYPE = 'quadrats';
const QUADRATS_GRID_ID = 'quadratID';
const TEST_USER_EMAIL = 'quadrat-grid-dimensions@forestgeo.test';
const QUADRAT_NAME_PREFIX = 'FRACGRID';
const WHOLE_DIMENSION = 20;
const FRACTIONAL_DIMENSION = 2.5;
const FRACTIONAL_DIMENSION_TEXT = '2.5';

let setupConnection: Connection | null = null;
let config: TestDatabaseConfig;
let schema: string;
let plotID: number;
let quadratCounter = 0;

const connectionManager = ConnectionManager.getInstance();

interface StoredQuadrat extends RowDataPacket {
  QuadratID: number;
  QuadratName: string;
  StartX: string;
  StartY: string;
  DimensionX: number;
  DimensionY: number;
}

function memberSession() {
  return { user: { email: TEST_USER_EMAIL, userStatus: 'global', sites: [{ schemaName: schema }], allsites: [{ schemaName: schema }] } };
}

function nextQuadratName(): string {
  quadratCounter += 1;
  return `${QUADRAT_NAME_PREFIX}${quadratCounter}`;
}

async function insertQuadrat(): Promise<StoredQuadrat> {
  const quadratName = nextQuadratName();
  await setupConnection!.query<ResultSetHeader>(
    `INSERT INTO \`${schema}\`.quadrats (PlotID, QuadratName, StartX, StartY, DimensionX, DimensionY, Area, QuadratShape)
     VALUES (?, ?, 0, 0, ?, ?, 400, 'square')`,
    [plotID, quadratName, WHOLE_DIMENSION, WHOLE_DIMENSION]
  );
  return (await readQuadrat(quadratName))!;
}

async function readQuadrat(quadratName: string): Promise<StoredQuadrat | undefined> {
  const [rows] = await setupConnection!.query<StoredQuadrat[]>(`SELECT * FROM \`${schema}\`.quadrats WHERE PlotID = ? AND QuadratName = ?`, [
    plotID,
    quadratName
  ]);
  return rows[0];
}

async function send(method: 'POST' | 'PATCH', body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const slugs = method === 'POST' ? [schema, QUADRATS_GRID_ID, '1', '1'] : [schema, QUADRATS_GRID_ID];
  const request = new NextRequest(`http://localhost/api/fixeddata/${QUADRATS_DATA_TYPE}/${slugs.join('/')}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const handler = method === 'POST' ? POST : PATCH;
  const response = await handler(request, { params: Promise.resolve({ dataType: QUADRATS_DATA_TYPE, slugs }) });
  const responseBody = (await response.json()) as Record<string, unknown>;
  console.log(`${LOG_PREFIX} ${method} -> ${response.status} ${JSON.stringify(responseBody)}`);
  return { status: response.status, body: responseBody };
}

function gridRowFor(stored: StoredQuadrat): Record<string, unknown> {
  return {
    id: stored.QuadratID,
    quadratID: stored.QuadratID,
    plotID,
    quadratName: stored.QuadratName,
    startX: stored.StartX,
    startY: stored.StartY,
    dimensionX: stored.DimensionX,
    dimensionY: stored.DimensionY
  };
}

async function patchViaGrid(stored: StoredQuadrat, changes: Record<string, unknown>) {
  const oldRow = gridRowFor(stored);
  return send('PATCH', { oldRow, newRow: { ...oldRow, ...changes } });
}

function newQuadratRow(quadratName: string, overrides: Record<string, unknown> = {}) {
  return { quadratName, plotID, startX: 0, startY: 0, dimensionX: WHOLE_DIMENSION, dimensionY: WHOLE_DIMENSION, ...overrides };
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
  const [plotRows] = await setupConnection.query<RowDataPacket[]>(`SELECT PlotID FROM \`${schema}\`.plots LIMIT 1`);
  plotID = plotRows[0].PlotID;
}, 90000);

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue(memberSession() as never);
  vi.mocked(getCookie).mockResolvedValue('1');
});

afterEach(async () => {
  await setupConnection!.query(`DELETE FROM \`${schema}\`.quadrats WHERE QuadratName LIKE ?`, [`${QUADRAT_NAME_PREFIX}%`]);
});

afterAll(async () => {
  await connectionManager.closeConnection();
  await teardownTestDatabase(setupConnection, config);
});

describe('quadrats POST refuses a size MySQL would round', () => {
  it.each([
    { field: 'dimensionX', label: 'Dimension X' },
    { field: 'dimensionY', label: 'Dimension Y' }
  ])('refuses a fractional $field, naming "$label" and the quadrat, and inserts nothing', async ({ field, label }) => {
    const quadratName = nextQuadratName();

    const { status, body } = await send('POST', { newRow: newQuadratRow(quadratName, { [field]: FRACTIONAL_DIMENSION }) });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toBe(body.error);
    expect(body.message).toEqual(expect.stringContaining(`"${quadratName}"`));
    expect(body.message).toEqual(expect.stringContaining(`${label}=${FRACTIONAL_DIMENSION_TEXT}`));
    expect(body.message, 'the grid has no dimx/dimy columns').not.toMatch(/\bdim[xy]\b/);
    expect(await readQuadrat(quadratName)).toBeUndefined();
  });

  it('accepts a whole number written with a decimal point and stores it unchanged', async () => {
    const quadratName = nextQuadratName();

    const { status } = await send('POST', { newRow: newQuadratRow(quadratName, { dimensionX: '20.0', dimensionY: 20.0 }) });

    expect(status).toBe(HTTPResponses.OK);
    const stored = await readQuadrat(quadratName);
    expect([stored?.DimensionX, stored?.DimensionY]).toEqual([WHOLE_DIMENSION, WHOLE_DIMENSION]);
  });

  it('accepts fractional StartX and StartY, which are decimal columns', async () => {
    const quadratName = nextQuadratName();

    const { status } = await send('POST', { newRow: newQuadratRow(quadratName, { startX: 10.25, startY: 5.5 }) });

    expect(status).toBe(HTTPResponses.OK);
    const stored = await readQuadrat(quadratName);
    expect([Number(stored?.StartX), Number(stored?.StartY)]).toEqual([10.25, 5.5]);
  });
});

describe('quadrats PATCH refuses a size MySQL would round', () => {
  it('refuses a fractional dimension and leaves the stored size untouched', async () => {
    const stored = await insertQuadrat();

    const { status, body } = await patchViaGrid(stored, { dimensionY: 7.25 });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toEqual(expect.stringContaining('Dimension Y=7.25'));
    expect((await readQuadrat(stored.QuadratName))?.DimensionY).toBe(WHOLE_DIMENSION);
  });

  it('lets an edit of another field through when the grid re-sends the whole-number sizes', async () => {
    const stored = await insertQuadrat();

    const { status } = await patchViaGrid(stored, { startX: 12.5 });

    expect(status).toBe(HTTPResponses.OK);
    expect(Number((await readQuadrat(stored.QuadratName))?.StartX)).toBe(12.5);
  });
});
