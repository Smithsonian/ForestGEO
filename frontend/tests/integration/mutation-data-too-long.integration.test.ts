/**
 * A value longer than its column is a 400 that names the field, not a generic 500 carrying SQL text.
 *
 * MySQL raises ER_DATA_TOO_LONG ("Data too long for column 'X' at row 1"). The handler takes only the column
 * name from it. The generated `unique_sig` columns can overflow when several long fields add up; that case is
 * reported as the values being too long together, never naming the generated column.
 *
 * Drives the production fixeddata POST and PATCH routes against real local MySQL, including alltaxonomiesview,
 * whose upserts go through handleUpsert.
 *
 * SAFETY: hard-fails before any write if the ConnectionManager pool host is not local.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import ConnectionManager from '@/lib/db/connectionmanager';
import { setupTestDatabase, teardownTestDatabase, DEFAULT_TEST_CONFIG, type TestDatabaseConfig } from '../setup/local-db-setup';
import { HTTPResponses } from '@/config/macros';
import type { Connection, RowDataPacket } from 'mysql2/promise';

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
const LOG_PREFIX = '[mutation-data-too-long]';
const TEST_USER_EMAIL = 'mutation-data-too-long@forestgeo.test';

const ATTRIBUTE_CODE_MAX_LENGTH = 10;
const SPECIES_NAME_MAX_LENGTH = 64;
const SPECIES_AUTHORITY_MAX_LENGTH = 128;
const SPECIES_DESCRIPTION_MAX_LENGTH = 255;

const SQL_TEXT_FRAGMENTS = ['Data too long', 'INSERT', 'UPDATE', 'column', 'unique_sig', 'ER_DATA_TOO_LONG'] as const;
const TOO_LONG_TOGETHER_FRAGMENT = 'too long together';

let setupConnection: Connection | null = null;
let config: TestDatabaseConfig;
let schema: string;
let speciesCounter = 0;

const connectionManager = ConnectionManager.getInstance();

function memberSession() {
  return { user: { email: TEST_USER_EMAIL, userStatus: 'global', sites: [{ schemaName: schema }], allsites: [{ schemaName: schema }] } };
}

function textOfLength(length: number): string {
  return 'x'.repeat(length);
}

async function send(method: 'POST' | 'PATCH', dataType: string, gridID: string, body: unknown): Promise<{ status: number; body: Record<string, unknown> }> {
  const slugs = method === 'POST' ? [schema, gridID, '1', '1'] : [schema, gridID];
  const request = new NextRequest(`http://localhost/api/fixeddata/${dataType}/${slugs.join('/')}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const handler = method === 'POST' ? POST : PATCH;
  const response = await handler(request, { params: Promise.resolve({ dataType, slugs }) });
  const responseBody = (await response.json()) as Record<string, unknown>;
  console.log(`${LOG_PREFIX} ${method} ${dataType} -> ${response.status} ${JSON.stringify(responseBody)}`);
  return { status: response.status, body: responseBody };
}

function expectNoSqlText(body: Record<string, unknown>): void {
  for (const fragment of SQL_TEXT_FRAGMENTS) {
    expect(String(body.message), `message must not carry "${fragment}"`).not.toContain(fragment);
    expect(String(body.error), `error must not carry "${fragment}"`).not.toContain(fragment);
  }
}

async function createSpecies(): Promise<{ speciesID: number; speciesCode: string }> {
  speciesCounter += 1;
  const speciesCode = `TL${speciesCounter}`;
  const created = await send('POST', 'alltaxonomiesview', 'speciesID', {
    newRow: { speciesID: 0, family: 'Toolongaceae', genus: 'Toolongus', speciesCode, speciesName: 'brevis', idLevel: 'species', isNew: true }
  });
  expect(created.status, 'seeding a species through the real route must succeed').toBe(HTTPResponses.OK);
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT SpeciesID FROM \`${schema}\`.species WHERE SpeciesCode = ?`, [speciesCode]);
  return { speciesID: rows[0].SpeciesID, speciesCode };
}

async function readSpecies(speciesID: number): Promise<RowDataPacket> {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT * FROM \`${schema}\`.species WHERE SpeciesID = ?`, [speciesID]);
  return rows[0];
}

async function countRows(table: string, column: string, value: string): Promise<number> {
  const [rows] = await setupConnection!.query<RowDataPacket[]>(`SELECT COUNT(*) AS total FROM \`${schema}\`.${table} WHERE ${column} = ?`, [value]);
  return Number(rows[0].total);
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
  vi.mocked(getCookie).mockResolvedValue('1');
});

afterEach(async () => {
  await setupConnection!.query(`DELETE FROM \`${schema}\`.attributes WHERE Description = 'too long probe'`);
});

afterAll(async () => {
  await connectionManager.closeConnection();
  await teardownTestDatabase(setupConnection, config);
});

describe('POST with a value longer than its column', () => {
  it('refuses an over-long attribute code with 400 naming the Code field, and inserts nothing', async () => {
    const code = textOfLength(ATTRIBUTE_CODE_MAX_LENGTH + 1);

    const { status, body } = await send('POST', 'attributes', 'code', { newRow: { code, description: 'too long probe', status: 'alive' } });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toBe(body.error);
    expect(body.message).toEqual(expect.stringContaining('Code'));
    expectNoSqlText(body);
    expect(await countRows('attributes', 'Description', 'too long probe')).toBe(0);
  });

  it('refuses an over-long species field through alltaxonomiesview and rolls back the family and genus it had upserted', async () => {
    const speciesCode = 'TLPOST';

    const { status, body } = await send('POST', 'alltaxonomiesview', 'speciesID', {
      newRow: {
        speciesID: 0,
        family: 'Rolledbackaceae',
        genus: 'Rolledbackus',
        speciesCode,
        speciesName: textOfLength(SPECIES_NAME_MAX_LENGTH + 1),
        idLevel: 'species',
        isNew: true
      }
    });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toEqual(expect.stringContaining('Species Name'));
    expectNoSqlText(body);
    expect(await countRows('species', 'SpeciesCode', speciesCode)).toBe(0);
    expect(await countRows('family', 'Family', 'Rolledbackaceae'), 'the whole POST is one transaction').toBe(0);
  });
});

describe('PATCH with a value longer than its column', () => {
  it('refuses an over-long species name through alltaxonomiesview and leaves the row unchanged', async () => {
    const { speciesID, speciesCode } = await createSpecies();
    const before = await readSpecies(speciesID);

    const { status, body } = await send('PATCH', 'alltaxonomiesview', 'speciesID', {
      oldRow: { speciesID },
      newRow: {
        speciesID,
        family: 'Toolongaceae',
        genus: 'Toolongus',
        speciesCode,
        speciesName: textOfLength(SPECIES_NAME_MAX_LENGTH + 1),
        idLevel: 'species'
      }
    });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toEqual(expect.stringContaining('Species Name'));
    expectNoSqlText(body);
    expect(await readSpecies(speciesID)).toEqual(before);
  });

  it('refuses an over-long species name through the species grid and leaves the row unchanged', async () => {
    const { speciesID, speciesCode } = await createSpecies();
    const before = await readSpecies(speciesID);

    const { status, body } = await send('PATCH', 'species', 'speciesID', {
      oldRow: { speciesID, speciesCode },
      newRow: { speciesID, speciesCode, speciesName: textOfLength(SPECIES_NAME_MAX_LENGTH + 1) }
    });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toEqual(expect.stringContaining('Species Name'));
    expectNoSqlText(body);
    expect(await readSpecies(speciesID)).toEqual(before);
  });

  it('says the values are too long together when only the generated signature overflows, without naming it', async () => {
    const { speciesID, speciesCode } = await createSpecies();
    const before = await readSpecies(speciesID);

    const { status, body } = await send('PATCH', 'species', 'speciesID', {
      oldRow: { speciesID, speciesCode },
      newRow: {
        speciesID,
        speciesCode,
        speciesAuthority: textOfLength(SPECIES_AUTHORITY_MAX_LENGTH),
        subspeciesAuthority: textOfLength(SPECIES_AUTHORITY_MAX_LENGTH),
        description: textOfLength(SPECIES_DESCRIPTION_MAX_LENGTH)
      }
    });

    expect(status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.message).toEqual(expect.stringContaining(TOO_LONG_TOGETHER_FRAGMENT));
    expectNoSqlText(body);
    expect(await readSpecies(speciesID)).toEqual(before);
  });

  it('still accepts a value at exactly the column limit', async () => {
    const { speciesID, speciesCode } = await createSpecies();

    const { status } = await send('PATCH', 'species', 'speciesID', {
      oldRow: { speciesID, speciesCode },
      newRow: { speciesID, speciesCode, speciesName: textOfLength(SPECIES_NAME_MAX_LENGTH) }
    });

    expect(status).toBe(HTTPResponses.OK);
    expect((await readSpecies(speciesID)).SpeciesName).toHaveLength(SPECIES_NAME_MAX_LENGTH);
  });
});
