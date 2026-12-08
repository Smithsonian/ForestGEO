import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { HTTPResponses } from '@/config/macros';

vi.mock('@/auth', () => ({ auth: vi.fn() }));
vi.mock('@/lib/db/connectionmanager', () => {
  const connection = { executeQuery: vi.fn(), closeConnection: vi.fn(async () => undefined) };
  return { default: { getInstance: () => connection } };
});

import { auth } from '@/auth';
import ConnectionManager from '@/lib/db/connectionmanager';
import { findUnknownSchemaResponse, unknownSchemaResponse } from '@/lib/schema-existence';
import { GET } from './route';

const GLOBAL_ROLE = 'global';
const KNOWN_SCHEMA = 'forestgeo_testing';
const MISSING_SCHEMA = 'forestgeo_nope';
const STRUCTURE_ROWS = [{ table_name: 'plots', column_name: 'PlotID' }];

const callGET = (schema: string) => GET(new NextRequest(`http://localhost/api/structure/${schema}`), { params: Promise.resolve({ schema }) });

describe('GET /api/structure/[schema]', () => {
  beforeEach(() => {
    vi.mocked(auth).mockResolvedValue({ user: { userStatus: GLOBAL_ROLE, sites: [] } } as never);
  });

  it('answers 404 UNKNOWN_SCHEMA for a schema that does not exist, instead of an empty 200, and reads no table structure', async () => {
    vi.mocked(findUnknownSchemaResponse).mockResolvedValueOnce(unknownSchemaResponse());
    const connection = ConnectionManager.getInstance();

    const res = await callGET(MISSING_SCHEMA);
    const body = await res.json();
    console.log(`[structure unknown schema] status=${res.status} body=${JSON.stringify(body)} queries=${vi.mocked(connection.executeQuery).mock.calls.length}`);

    expect(res.status).toBe(HTTPResponses.NOT_FOUND);
    expect(body.code).toBe('UNKNOWN_SCHEMA');
    expect(findUnknownSchemaResponse).toHaveBeenCalledWith(MISSING_SCHEMA, 'structure/[schema]');
    expect(connection.executeQuery).not.toHaveBeenCalled();
  });

  it('still returns the structure of a schema that exists', async () => {
    vi.mocked(ConnectionManager.getInstance().executeQuery).mockResolvedValueOnce(STRUCTURE_ROWS);

    const res = await callGET(KNOWN_SCHEMA);

    expect(res.status).toBe(HTTPResponses.OK);
    expect(await res.json()).toEqual(STRUCTURE_ROWS);
  });

  it('answers 400 INVALID_SCHEMA for a name that is not a schema identifier, before any lookup', async () => {
    const res = await callGET('foo;DROP');

    expect(res.status).toBe(HTTPResponses.BAD_REQUEST);
    expect((await res.json()).code).toBe('INVALID_SCHEMA');
    expect(findUnknownSchemaResponse).not.toHaveBeenCalled();
  });
});
