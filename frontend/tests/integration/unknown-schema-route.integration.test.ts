/**
 * Unknown schema (#617): the REAL information_schema lookup behind a real withRouteAuthz-wrapped route.
 *
 * The integration setup file stubs @/lib/schema-existence for route suites that queue ConnectionManager
 * responses; this file un-mocks it, so the request below really queries local MySQL. The route is the
 * specieslimits GET (site-scoped, schema from the query string), a route that returned 500 for an unknown
 * schema before the wrapper checked that the database exists.
 *
 * SAFETY: hard-fails before any query if the ConnectionManager pool host is not local.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('@/lib/schema-existence');

import ConnectionManager from '@/lib/db/connectionmanager';
import { setupTestDatabase, teardownTestDatabase, DEFAULT_TEST_CONFIG, type TestDatabaseConfig } from '../setup/local-db-setup';
import { HTTPResponses } from '@/config/macros';
import { UNKNOWN_SCHEMA_CODE, invalidateSchemaExistenceCache, schemaExists } from '@/lib/schema-existence';
import type { Connection, RowDataPacket } from 'mysql2/promise';

vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/app/actions/cookiemanager', () => ({
  getCookie: vi.fn(async () => undefined),
  getCookieOrDefault: vi.fn(),
  submitCookie: vi.fn(),
  deleteCookie: vi.fn()
}));

import { auth } from '@/auth';
import { GET as getSpeciesLimits } from '@/app/api/specieslimits/[plotID]/[plotCensusNumber]/route';
import { GET as getDashboardMetrics } from '@/app/api/dashboardmetrics/all/[schema]/[plotID]/[censusID]/route';
import { GET as getChangelogOverview } from '@/app/api/changelog/overview/[changelogType]/[[...options]]/route';
import { GET as getDashboardMetric } from '@/app/api/dashboardmetrics/[metric]/[schema]/[plotIDParam]/[censusIDParam]/route';
import { GET as getStructure } from '@/app/api/structure/[schema]/route';
import { NextRequest } from 'next/server';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'] as const;
const GLOBAL_ROLE = 'global';
const TEST_USER_EMAIL = 'unknown-schema@forestgeo.test';
const SEEDED_PLOT_CENSUS_NUMBER = 1;
const MISSING_SCHEMA = 'forestgeo_nope_617';

let setupConnection: Connection | null = null;
let config: TestDatabaseConfig;
let schema: string;
let plotID: number;

const connectionManager = ConnectionManager.getInstance();

async function requestSpeciesLimits(schemaName: string): Promise<Response> {
  const request = new NextRequest(`http://localhost/api/specieslimits/${plotID}/${SEEDED_PLOT_CENSUS_NUMBER}?schema=${schemaName}`);
  return getSpeciesLimits(request, { params: Promise.resolve({ plotID: String(plotID), plotCensusNumber: String(SEEDED_PLOT_CENSUS_NUMBER) }) });
}

async function requestDashboardMetrics(schemaName: string): Promise<Response> {
  const request = new NextRequest(`http://localhost/api/dashboardmetrics/all/${schemaName}/${plotID}/${SEEDED_PLOT_CENSUS_NUMBER}`);
  return getDashboardMetrics(request, { params: Promise.resolve({ schema: schemaName, plotID: String(plotID), censusID: String(SEEDED_PLOT_CENSUS_NUMBER) }) });
}

async function requestDashboardMetric(schemaName: string): Promise<Response> {
  const request = new NextRequest(`http://localhost/api/dashboardmetrics/CountTrees/${schemaName}/${plotID}/${SEEDED_PLOT_CENSUS_NUMBER}?plot=test`);
  return getDashboardMetric(request, {
    params: Promise.resolve({ metric: 'CountTrees', schema: schemaName, plotIDParam: String(plotID), censusIDParam: String(SEEDED_PLOT_CENSUS_NUMBER) })
  });
}

async function requestStructure(schemaName: string): Promise<Response> {
  return getStructure(new NextRequest(`http://localhost/api/structure/${schemaName}`), { params: Promise.resolve({ schema: schemaName }) });
}

async function requestChangelogOverview(schemaName: string): Promise<Response> {
  const request = new NextRequest(`http://localhost/api/changelog/overview/unifiedchangelog/${plotID}/${SEEDED_PLOT_CENSUS_NUMBER}?schema=${schemaName}`);
  return getChangelogOverview(request, {
    params: Promise.resolve({ changelogType: 'unifiedchangelog', options: [String(plotID), String(SEEDED_PLOT_CENSUS_NUMBER)] })
  });
}

beforeAll(async () => {
  const host = process.env.AZURE_SQL_SERVER;
  if (!host || !LOCAL_HOSTS.includes(host as (typeof LOCAL_HOSTS)[number])) {
    throw new Error(`REFUSING TO RUN: ConnectionManager host is '${host}', not local. Aborting to avoid querying a real database.`);
  }

  const setup = await setupTestDatabase(DEFAULT_TEST_CONFIG);
  setupConnection = setup.connection;
  config = setup.config;
  schema = config.database;

  const [rows] = await setupConnection.query<RowDataPacket[]>(`SELECT PlotID FROM \`${schema}\`.census WHERE PlotCensusNumber = ? ORDER BY CensusID LIMIT 1`, [
    SEEDED_PLOT_CENSUS_NUMBER
  ]);
  plotID = rows[0].PlotID;
}, 90000);

beforeEach(() => {
  invalidateSchemaExistenceCache();
  vi.mocked(auth).mockResolvedValue({ user: { email: TEST_USER_EMAIL, userStatus: GLOBAL_ROLE, sites: [] } } as never);
});

afterAll(async () => {
  await connectionManager.closeConnection();
  await teardownTestDatabase(setupConnection, config);
});

describe('Unknown schema behind a real wrapped route (#617)', () => {
  it('answers 404 UNKNOWN_SCHEMA for a global-role caller instead of a 500', async () => {
    const response = await requestSpeciesLimits(MISSING_SCHEMA);
    const body = await response.json();
    console.log(`[unknown-schema] ${MISSING_SCHEMA} -> ${response.status} ${JSON.stringify(body)}`);

    expect(response.status).toBe(HTTPResponses.NOT_FOUND);
    expect(body.code).toBe(UNKNOWN_SCHEMA_CODE);
  });

  it.each([
    ['dashboardmetrics/all', requestDashboardMetrics],
    ['changelog/overview', requestChangelogOverview],
    ['dashboardmetrics/[metric]', requestDashboardMetric],
    ['structure/[schema]', requestStructure]
  ])('answers 404 UNKNOWN_SCHEMA on %s, whose schema check lives outside the site-scoped wrapper', async (_route, request) => {
    const response = await request(MISSING_SCHEMA);
    const body = await response.json();
    console.log(`[unknown-schema] ${_route} ${MISSING_SCHEMA} -> ${response.status} ${JSON.stringify(body)}`);

    expect(response.status).toBe(HTTPResponses.NOT_FOUND);
    expect(body.code).toBe(UNKNOWN_SCHEMA_CODE);
  });

  it('still serves a schema that exists', async () => {
    const response = await requestSpeciesLimits(schema);
    const body = await response.json();
    console.log(`[unknown-schema] ${schema} -> ${response.status} ${JSON.stringify(body)}`);

    expect(response.status).toBe(HTTPResponses.OK);
    expect(Array.isArray(body)).toBe(true);
  });

  it('finds an existing schema whatever the case of the name it is asked about', async () => {
    const upperCased = schema.toUpperCase();
    const lowerCased = schema.toLowerCase();

    const results = { upperCased: await schemaExists(upperCased), lowerCased: await schemaExists(lowerCased), missing: await schemaExists(MISSING_SCHEMA) };
    console.log(`[unknown-schema] case-insensitive lookup results=${JSON.stringify(results)}`);

    expect(results).toEqual({ upperCased: true, lowerCased: true, missing: false });
  });

  it('answers a schema created after an earlier "unknown" answer, because negatives are not cached', async () => {
    const lateSchema = `${schema}_late`;
    await setupConnection!.query(`DROP DATABASE IF EXISTS \`${lateSchema}\``);
    try {
      expect(await schemaExists(lateSchema), 'before it exists').toBe(false);
      await setupConnection!.query(`CREATE DATABASE \`${lateSchema}\``);
      expect(await schemaExists(lateSchema), 'right after it is provisioned').toBe(true);
    } finally {
      await setupConnection!.query(`DROP DATABASE IF EXISTS \`${lateSchema}\``);
    }
  });
});
