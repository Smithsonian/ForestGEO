/**
 * Creating a census applies the same date rules as editing one (PATCH): a window may not end before it starts,
 * and census windows of one plot may not overlap.
 *
 * The one deliberate difference is Start New Census (#522): the previous census is normally still open (no end
 * date) when the next one starts, so an earlier census with no end that began before the new start is not an
 * overlap. Every other overlap, including an earlier open census that began on the same day, is refused.
 *
 * Drives the production fixeddata POST route against real local MySQL, one fresh plot per test.
 *
 * SAFETY: hard-fails before any write if the ConnectionManager pool host is not local.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectionManager from '@/lib/db/connectionmanager';
import { setupTestDatabase, teardownTestDatabase, DEFAULT_TEST_CONFIG, type TestDatabaseConfig } from '../setup/local-db-setup';
import { HTTPResponses } from '@/config/macros';
import {
  CENSUS_END_BEFORE_START_MESSAGE,
  CENSUS_INVALID_DATE_MESSAGE,
  CENSUS_START_DATE_REQUIRED_MESSAGE,
  formatCensusOverlapMessage
} from '@/config/censuswindow';
import type { Connection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';

vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/app/actions/cookiemanager', () => ({
  getCookie: vi.fn(),
  getCookieOrDefault: vi.fn(),
  submitCookie: vi.fn(),
  deleteCookie: vi.fn()
}));

import { auth } from '@/auth';
import { POST } from '@/app/api/fixeddata/[dataType]/[[...slugs]]/route';
import { NextRequest } from 'next/server';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'] as const;
const LOG_PREFIX = '[census-create-date-validation]';
const CENSUS_DATA_TYPE = 'census';
const CENSUS_GRID_ID = 'censusID';
const TEST_USER_EMAIL = 'census-create-dates@forestgeo.test';
const PLOT_NAME_PREFIX = 'Census Dates Plot';

const FIRST_CENSUS = 1;
const SECOND_CENSUS = 2;
const THIRD_CENSUS = 3;

let setupConnection: Connection | null = null;
let config: TestDatabaseConfig;
let schema: string;
let plotID: number;
let plotCounter = 0;
const createdPlotIDs: number[] = [];

const connectionManager = ConnectionManager.getInstance();

interface NewCensusDates {
  startDate?: string;
  endDate?: string;
}

function memberSession() {
  return { user: { email: TEST_USER_EMAIL, userStatus: 'global', sites: [{ schemaName: schema }], allsites: [{ schemaName: schema }] } };
}

async function insertCensus(plotCensusNumber: number, startDate: string | null, endDate: string | null): Promise<number> {
  const [result] = await setupConnection!.query<ResultSetHeader>(
    `INSERT INTO \`${schema}\`.census (PlotID, PlotCensusNumber, StartDate, EndDate, IsActive) VALUES (?, ?, ?, ?, 1)`,
    [plotID, plotCensusNumber, startDate, endDate]
  );
  return result.insertId;
}

async function countCensuses(): Promise<number> {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM \`${schema}\`.census WHERE PlotID = ?`, [plotID]);
  return Number(rows[0].total);
}

async function postNewCensus(plotCensusNumber: number, dates: NewCensusDates): Promise<{ status: number; body: Record<string, unknown> }> {
  const slugs = [schema, CENSUS_GRID_ID];
  const request = new NextRequest(`http://localhost/api/fixeddata/${CENSUS_DATA_TYPE}/${slugs.join('/')}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ newRow: { censusID: 0, plotID, plotCensusNumber, ...dates } })
  });
  const response = await POST(request, { params: Promise.resolve({ dataType: CENSUS_DATA_TYPE, slugs }) });
  const body = (await response.json()) as Record<string, unknown>;
  console.log(`${LOG_PREFIX} POST census PCN=${plotCensusNumber} ${JSON.stringify(dates)} -> ${response.status} ${JSON.stringify(body)}`);
  return { status: response.status, body };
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

beforeEach(async () => {
  vi.mocked(auth).mockResolvedValue(memberSession() as never);
  plotCounter += 1;
  const [plot] = await setupConnection!.query<ResultSetHeader>(`INSERT INTO \`${schema}\`.plots (PlotName) VALUES (?)`, [`${PLOT_NAME_PREFIX} ${plotCounter}`]);
  plotID = plot.insertId;
  createdPlotIDs.push(plotID);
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

describe('Start New Census keeps working while the previous census is still open', () => {
  it('creates the next census when the previous one has no end date and started earlier', async () => {
    await insertCensus(FIRST_CENSUS, '2024-01-01', null);

    const { status, body } = await postNewCensus(SECOND_CENSUS, { startDate: '2026-01-01' });

    expect(status, 'an open previous census must not block the rollover').toBe(HTTPResponses.OK);
    expect(body.createdIDs).toBeDefined();
    expect(await countCensuses()).toBe(2);
  });

  it('creates the next census after a chain of closed censuses and one open previous census', async () => {
    await insertCensus(FIRST_CENSUS, '2020-01-01', '2020-12-31');
    await insertCensus(SECOND_CENSUS, '2024-01-01', null);

    const { status } = await postNewCensus(THIRD_CENSUS, { startDate: '2026-01-01', endDate: '2026-06-30' });

    expect(status).toBe(HTTPResponses.OK);
    expect(await countCensuses()).toBe(3);
  });
});

describe('creating a census refuses dates that PATCH would refuse', () => {
  it('refuses a window that overlaps an earlier closed census, naming it, and creates nothing', async () => {
    await insertCensus(FIRST_CENSUS, '2024-01-01', '2024-12-31');

    const { status, body } = await postNewCensus(SECOND_CENSUS, { startDate: '2024-06-01' });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toBe(formatCensusOverlapMessage(FIRST_CENSUS));
    expect(body.error).toBe(formatCensusOverlapMessage(FIRST_CENSUS));
    expect(await countCensuses(), 'a refused create must not insert').toBe(1);
  });

  it('refuses a window that runs into a later census', async () => {
    await insertCensus(THIRD_CENSUS, '2026-06-01', null);

    const { status, body } = await postNewCensus(SECOND_CENSUS, { startDate: '2026-01-01', endDate: '2026-07-01' });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toBe(formatCensusOverlapMessage(THIRD_CENSUS));
    expect(await countCensuses()).toBe(1);
  });

  it('refuses a start on the very day an open earlier census started', async () => {
    await insertCensus(FIRST_CENSUS, '2024-01-01', null);

    const { status, body } = await postNewCensus(SECOND_CENSUS, { startDate: '2024-01-01' });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toBe(formatCensusOverlapMessage(FIRST_CENSUS));
    expect(await countCensuses()).toBe(1);
  });

  it('refuses a start that falls inside an earlier census that has an end date', async () => {
    await insertCensus(FIRST_CENSUS, '2024-01-01', '2024-12-31');

    const { status } = await postNewCensus(SECOND_CENSUS, { startDate: '2024-12-31' });

    expect(status, 'closed intervals: sharing the last day is an overlap').toBe(HTTPResponses.INVALID_REQUEST);
    expect(await countCensuses()).toBe(1);
  });

  it('refuses an end date before the start date', async () => {
    const { status, body } = await postNewCensus(FIRST_CENSUS, { startDate: '2026-02-01', endDate: '2026-01-01' });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toBe(CENSUS_END_BEFORE_START_MESSAGE);
    expect(await countCensuses()).toBe(0);
  });

  it('refuses a date that is not a calendar day', async () => {
    const { status, body } = await postNewCensus(FIRST_CENSUS, { startDate: '2026-02-30' });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toBe(CENSUS_INVALID_DATE_MESSAGE);
    expect(await countCensuses()).toBe(0);
  });

  it('refuses an end date sent without a start date', async () => {
    const { status, body } = await postNewCensus(FIRST_CENSUS, { endDate: '2026-06-30' });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toBe(CENSUS_START_DATE_REQUIRED_MESSAGE);
    expect(await countCensuses()).toBe(0);
  });

  it('still creates a census when the request carries no dates at all', async () => {
    const { status } = await postNewCensus(FIRST_CENSUS, {});

    expect(status, 'no supplied date means nothing to validate').toBe(HTTPResponses.OK);
    expect(await countCensuses()).toBe(1);
  });
});
