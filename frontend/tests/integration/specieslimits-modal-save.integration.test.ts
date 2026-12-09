/**
 * Species limits modal save: the production fixeddata PATCH and DELETE routes against real local MySQL.
 *
 * The originalLimit the modal holds is read through the real specieslimits GET route, and the request
 * bodies are built exactly as components/client/modals/specieslimitsmodal.tsx::saveSpeciesLimit builds them,
 * so an edit and a switch-off are proven end to end: withRouteAuthz -> coreapifunctions -> GenericMapper -> SQL.
 *
 * SAFETY: hard-fails before any write if the ConnectionManager pool host is not local.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectionManager from '@/lib/db/connectionmanager';
import { setupTestDatabase, teardownTestDatabase, DEFAULT_TEST_CONFIG, type TestDatabaseConfig } from '../setup/local-db-setup';
import { HTTPResponses } from '@/config/macros';
import type { SpeciesLimitsRDS } from '@/lib/db/definitions/taxonomies';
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
import { DELETE, PATCH } from '@/app/api/fixeddata/[dataType]/[[...slugs]]/route';
import { GET as getSpeciesLimits } from '@/app/api/specieslimits/[plotID]/[plotCensusNumber]/route';
import { NextRequest } from 'next/server';

const LOCAL_HOSTS = ['127.0.0.1', 'localhost'] as const;
const SPECIES_LIMITS_DATA_TYPE = 'specieslimits';
const SPECIES_LIMITS_GRID_ID = 'speciesLimitID';
const TEST_USER_EMAIL = 'species-limits-modal@forestgeo.test';
const SEEDED_PLOT_CENSUS_NUMBER = 1;
const DBH_LIMIT_TYPE = 'DBH';
const SEEDED_LOWER_BOUND = 5;
const SEEDED_UPPER_BOUND = 60;
const OTHER_SPECIES_LOWER_BOUND = 7;
const OTHER_SPECIES_UPPER_BOUND = 90;
const EDITED_LOWER_BOUND = 8;
const EDITED_UPPER_BOUND = 150;
const NEW_SPECIES_LIMIT_ID = 0;
const SPECIES_COUNT_NEEDED = 2;
const OTHER_PLOT_CENSUS_NUMBER = 2;

interface LimitRow extends RowDataPacket {
  SpeciesLimitID: number;
  SpeciesID: number;
  PlotID: number;
  CensusID: number;
  LimitType: string;
  LowerBound: string;
  UpperBound: string;
  IsActive: number;
}

let setupConnection: Connection | null = null;
let config: TestDatabaseConfig;
let schema: string;
let plotID: number;
let censusID: number;
let editedSpeciesID: number;
let otherSpeciesID: number;
let otherCensusID: number;
let otherPlotID: number;

const connectionManager = ConnectionManager.getInstance();

function memberSession() {
  return {
    user: {
      email: TEST_USER_EMAIL,
      userStatus: 'global',
      sites: [{ schemaName: schema }],
      allsites: [{ schemaName: schema }]
    }
  };
}

function speciesLimitsUrl(): string {
  return `http://localhost/api/fixeddata/${SPECIES_LIMITS_DATA_TYPE}/${schema}/${SPECIES_LIMITS_GRID_ID}/${plotID}/${SEEDED_PLOT_CENSUS_NUMBER}`;
}

function sendFromModal(handler: typeof PATCH, method: 'PATCH' | 'DELETE', body: unknown): Promise<Response> {
  const slugs = [schema, SPECIES_LIMITS_GRID_ID, String(plotID), String(SEEDED_PLOT_CENSUS_NUMBER)];
  const request = new NextRequest(speciesLimitsUrl(), { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return handler(request, { params: Promise.resolve({ dataType: SPECIES_LIMITS_DATA_TYPE, slugs }) });
}

async function loadOriginalLimit(speciesID: number): Promise<SpeciesLimitsRDS> {
  const request = new NextRequest(`http://localhost/api/specieslimits/${plotID}/${SEEDED_PLOT_CENSUS_NUMBER}?schema=${schema}`);
  const response = await getSpeciesLimits(request, {
    params: Promise.resolve({ plotID: String(plotID), plotCensusNumber: String(SEEDED_PLOT_CENSUS_NUMBER) })
  });
  const limits = (await response.json()) as SpeciesLimitsRDS[];
  const original = limits.find(limit => limit.speciesID === speciesID);
  if (!original) throw new Error(`the specieslimits GET route returned no limit for species ${speciesID}: ${JSON.stringify(limits)}`);
  return original;
}

function editedRowAsModalSendsIt(original: SpeciesLimitsRDS, speciesLimitID: number): SpeciesLimitsRDS {
  return { ...original, lowerBound: EDITED_LOWER_BOUND, upperBound: EDITED_UPPER_BOUND, limitType: DBH_LIMIT_TYPE, censusID, plotID, speciesLimitID };
}

async function readLimitRows(): Promise<LimitRow[]> {
  const [rows] = await setupConnection!.query<LimitRow[]>(
    `SELECT SpeciesLimitID, SpeciesID, PlotID, CensusID, LimitType, CAST(LowerBound AS DOUBLE) AS LowerBound, CAST(UpperBound AS DOUBLE) AS UpperBound, IsActive
       FROM \`${schema}\`.specieslimits ORDER BY SpeciesLimitID`
  );
  return rows;
}

async function insertLimit(speciesID: number, lowerBound: number, upperBound: number): Promise<void> {
  await setupConnection!.query(
    `INSERT INTO \`${schema}\`.specieslimits (SpeciesID, PlotID, CensusID, LimitType, LowerBound, UpperBound, IsActive) VALUES (?, ?, ?, ?, ?, ?, 1)`,
    [speciesID, plotID, censusID, DBH_LIMIT_TYPE, lowerBound, upperBound]
  );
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

  const [censusRows] = await setupConnection.query<RowDataPacket[]>(
    `SELECT CensusID, PlotID FROM \`${schema}\`.census WHERE PlotCensusNumber = ? ORDER BY CensusID LIMIT 1`,
    [SEEDED_PLOT_CENSUS_NUMBER]
  );
  censusID = censusRows[0].CensusID;
  plotID = censusRows[0].PlotID;

  const [speciesRows] = await setupConnection.query<RowDataPacket[]>(
    `SELECT SpeciesID FROM \`${schema}\`.species ORDER BY SpeciesID LIMIT ${SPECIES_COUNT_NEEDED}`
  );
  if (speciesRows.length < SPECIES_COUNT_NEEDED) throw new Error(`the seeded schema needs ${SPECIES_COUNT_NEEDED} species, found ${speciesRows.length}`);
  [editedSpeciesID, otherSpeciesID] = speciesRows.map(row => row.SpeciesID as number);

  const [otherCensus] = await setupConnection.query<ResultSetHeader>(
    `INSERT INTO \`${schema}\`.census (PlotID, PlotCensusNumber, StartDate, EndDate, IsActive) VALUES (?, ?, '2030-01-01', '2030-12-31', 1)`,
    [plotID, OTHER_PLOT_CENSUS_NUMBER]
  );
  otherCensusID = otherCensus.insertId;
  const [otherPlot] = await setupConnection.query<ResultSetHeader>(`INSERT INTO \`${schema}\`.plots (PlotName) VALUES ('Species limit scope plot')`);
  otherPlotID = otherPlot.insertId;
}, 90000);

beforeEach(async () => {
  vi.mocked(auth).mockResolvedValue(memberSession() as never);
  vi.mocked(getCookie).mockResolvedValue(String(censusID));
  await setupConnection!.query<ResultSetHeader>(`DELETE FROM \`${schema}\`.specieslimits`);
  await insertLimit(editedSpeciesID, SEEDED_LOWER_BOUND, SEEDED_UPPER_BOUND);
  await insertLimit(otherSpeciesID, OTHER_SPECIES_LOWER_BOUND, OTHER_SPECIES_UPPER_BOUND);
});

afterAll(async () => {
  await connectionManager.closeConnection();
  await teardownTestDatabase(setupConnection, config);
});

describe('Species limits modal save against the production fixeddata routes', () => {
  it('hands the modal numeric bounds, because it adds to them and text turns the saved bound into NaN, stored as NULL', async () => {
    const original = await loadOriginalLimit(editedSpeciesID);

    expect({ lowerBound: original.lowerBound, upperBound: original.upperBound }).toEqual({ lowerBound: SEEDED_LOWER_BOUND, upperBound: SEEDED_UPPER_BOUND });
  });

  it('an edit that carries the limit ID updates that one row and no other', async () => {
    const original = await loadOriginalLimit(editedSpeciesID);
    const before = await readLimitRows();
    console.log(`[species-limits-modal] original from GET=${JSON.stringify(original)} rows before=${JSON.stringify(before)}`);

    const response = await sendFromModal(PATCH, 'PATCH', { oldRow: original, newRow: editedRowAsModalSendsIt(original, original.speciesLimitID!) });
    const body = await response.json();
    console.log(`[species-limits-modal] PATCH -> ${response.status} ${JSON.stringify(body)}`);
    expect(response.status, 'editing a saved limit must succeed').toBe(HTTPResponses.OK);

    const after = await readLimitRows();
    console.log(`[species-limits-modal] rows after edit=${JSON.stringify(after)}`);
    expect(after).toHaveLength(before.length);
    const edited = after.find(row => row.SpeciesLimitID === original.speciesLimitID)!;
    expect({ lower: edited.LowerBound, upper: edited.UpperBound, species: edited.SpeciesID, plot: edited.PlotID, census: edited.CensusID }).toEqual({
      lower: EDITED_LOWER_BOUND,
      upper: EDITED_UPPER_BOUND,
      species: editedSpeciesID,
      plot: plotID,
      census: censusID
    });
    const untouched = after.find(row => row.SpeciesID === otherSpeciesID)!;
    expect({ lower: untouched.LowerBound, upper: untouched.UpperBound }).toEqual({ lower: OTHER_SPECIES_LOWER_BOUND, upper: OTHER_SPECIES_UPPER_BOUND });
  });

  it('the old body that sent speciesLimitID 0 is a 404 that changes nothing', async () => {
    const original = await loadOriginalLimit(editedSpeciesID);
    const before = await readLimitRows();

    const response = await sendFromModal(PATCH, 'PATCH', { oldRow: original, newRow: editedRowAsModalSendsIt(original, NEW_SPECIES_LIMIT_ID) });
    const body = await response.json();
    console.log(`[species-limits-modal] PATCH with speciesLimitID=0 -> ${response.status} ${JSON.stringify(body)}`);

    expect(response.status).toBe(HTTPResponses.NOT_FOUND);
    expect(await readLimitRows()).toEqual(before);
  });

  it.each([
    { movedTo: 'another census', scope: () => ({ censusID: otherCensusID }) },
    { movedTo: 'another plot', scope: () => ({ plotID: otherPlotID }) }
  ])('a stale edit that would move the limit to $movedTo is a 409 that changes nothing', async ({ scope }) => {
    const original = await loadOriginalLimit(editedSpeciesID);
    const before = await readLimitRows();

    const response = await sendFromModal(PATCH, 'PATCH', {
      oldRow: original,
      newRow: { ...editedRowAsModalSendsIt(original, original.speciesLimitID!), ...scope() }
    });
    const body = await response.json();
    console.log(`[species-limits-modal] stale scope PATCH -> ${response.status} ${JSON.stringify(body)}`);

    expect(response.status).toBe(HTTPResponses.CONFLICT);
    expect(body.message).toBe(body.error);
    expect(body.message).toEqual(expect.stringContaining('different'));
    expect(await readLimitRows()).toEqual(before);
  });

  it('switching a saved limit off deletes that one row and no other', async () => {
    const original = await loadOriginalLimit(editedSpeciesID);

    const response = await sendFromModal(DELETE, 'DELETE', { oldRow: original, newRow: original });
    const body = await response.json();
    console.log(`[species-limits-modal] DELETE -> ${response.status} ${JSON.stringify(body)}`);
    expect(response.status, 'switching a saved limit off must succeed').toBe(HTTPResponses.OK);

    const after = await readLimitRows();
    console.log(`[species-limits-modal] rows after delete=${JSON.stringify(after)}`);
    expect(after.map(row => row.SpeciesID)).toEqual([otherSpeciesID]);
    expect({ lower: after[0].LowerBound, upper: after[0].UpperBound }).toEqual({ lower: OTHER_SPECIES_LOWER_BOUND, upper: OTHER_SPECIES_UPPER_BOUND });
  });
});
