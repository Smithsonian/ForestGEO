import { beforeEach, describe, expect, it, vi } from 'vitest';

// The global unit setup (tests/mocks/db-mocks.ts) mocks this module so route
// suites never query information_schema. This file tests the real thing.
vi.unmock('@/lib/schema-existence');

import ailogger from '@/ailogger';
import {
  UNKNOWN_SCHEMA_CODE,
  UNKNOWN_SCHEMA_MESSAGE,
  findUnknownSchemaResponse,
  invalidateSchemaExistenceCache,
  schemaExists,
  unknownSchemaResponse
} from '@/lib/schema-existence';

const connectionStub = vi.hoisted(() => ({
  executeQuery: vi.fn(),
  closeConnection: vi.fn()
}));

vi.mock('@/lib/db/connectionmanager', () => ({ default: { getInstance: () => connectionStub } }));

const HTTP_NOT_FOUND = 404;
const EXISTING_SCHEMA = 'forestgeo_testing';
const MISSING_SCHEMA = 'forestgeo_nope';

describe('schema-existence', () => {
  beforeEach(() => {
    invalidateSchemaExistenceCache();
    vi.clearAllMocks();
  });

  it('caches a positive answer so later requests do not query again', async () => {
    const reader = vi.fn(async () => true);

    const first = await schemaExists(EXISTING_SCHEMA, reader);
    const second = await schemaExists(EXISTING_SCHEMA, reader);
    console.log(`[schema existence positive] first=${first} second=${second} reads=${reader.mock.calls.length}`);

    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('never caches a negative answer, so a newly provisioned schema works at once', async () => {
    const reader = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);

    const beforeProvisioning = await schemaExists(MISSING_SCHEMA, reader);
    const afterProvisioning = await schemaExists(MISSING_SCHEMA, reader);
    console.log(`[schema existence negative] before=${beforeProvisioning} after=${afterProvisioning} reads=${reader.mock.calls.length}`);

    expect(beforeProvisioning).toBe(false);
    expect(afterProvisioning).toBe(true);
    expect(reader).toHaveBeenCalledTimes(2);
  });

  it('shares one cached answer across spellings that differ only by case', async () => {
    const reader = vi.fn(async () => true);

    await schemaExists('FORESTGEO_TESTING', reader);
    const lowerCased = await schemaExists('forestgeo_testing', reader);

    expect(lowerCased).toBe(true);
    expect(reader).toHaveBeenCalledTimes(1);
  });

  it('lets a reader failure reach the caller instead of answering "unknown"', async () => {
    const outage = new Error('connect ETIMEDOUT');
    const reader = vi.fn(async () => {
      throw outage;
    });

    await expect(schemaExists(EXISTING_SCHEMA, reader)).rejects.toBe(outage);
  });

  it('forgets cached answers when invalidated', async () => {
    const reader = vi.fn(async () => true);

    await schemaExists(EXISTING_SCHEMA, reader);
    invalidateSchemaExistenceCache();
    await schemaExists(EXISTING_SCHEMA, reader);

    expect(reader).toHaveBeenCalledTimes(2);
  });

  it('builds a 404 UNKNOWN_SCHEMA response', async () => {
    const response = unknownSchemaResponse();
    const body = await response.json();
    console.log(`[unknown schema response] status=${response.status} body=${JSON.stringify(body)}`);

    expect(response.status).toBe(HTTP_NOT_FOUND);
    expect(body).toEqual({ error: UNKNOWN_SCHEMA_MESSAGE, code: UNKNOWN_SCHEMA_CODE });
  });

  describe('findUnknownSchemaResponse', () => {
    const ENTRY_POINT = 'test-entry-point';

    it('answers 404 UNKNOWN_SCHEMA when the database does not exist, and does not log a server fault', async () => {
      connectionStub.executeQuery.mockResolvedValue([]);

      const response = await findUnknownSchemaResponse(MISSING_SCHEMA, ENTRY_POINT);
      console.log(`[unknown schema helper] status=${response?.status} body=${JSON.stringify(await response?.clone().json())}`);

      expect(response?.status).toBe(HTTP_NOT_FOUND);
      expect((await response!.json()).code).toBe(UNKNOWN_SCHEMA_CODE);
      expect(ailogger.error).not.toHaveBeenCalled();
    });

    it('answers null when the database exists', async () => {
      connectionStub.executeQuery.mockResolvedValue([{ SchemaFound: 1 }]);

      expect(await findUnknownSchemaResponse(EXISTING_SCHEMA, ENTRY_POINT)).toBeNull();
    });

    it('answers null with one warning naming the entry point when the lookup itself fails', async () => {
      connectionStub.executeQuery.mockRejectedValue(new Error('connect ETIMEDOUT'));

      const response = await findUnknownSchemaResponse(EXISTING_SCHEMA, ENTRY_POINT);
      console.log(`[unknown schema helper failure] response=${response} warnings=${JSON.stringify(vi.mocked(ailogger.warn).mock.calls)}`);

      expect(response).toBeNull();
      expect(ailogger.warn).toHaveBeenCalledOnce();
      expect(String(vi.mocked(ailogger.warn).mock.calls[0][0])).toContain(ENTRY_POINT);
    });
  });

  describe('default reader', () => {
    function stubConnection(rows: unknown[]) {
      connectionStub.executeQuery.mockResolvedValue(rows);
      connectionStub.closeConnection.mockResolvedValue(undefined);
      return connectionStub;
    }

    it('asks information_schema.SCHEMATA with a case-insensitive bound comparison and releases the connection', async () => {
      const { executeQuery, closeConnection } = stubConnection([{ SchemaFound: 1 }]);

      const exists = await schemaExists('Forestgeo_Testing');
      const [sql, params] = executeQuery.mock.calls[0] as unknown as [string, string[]];
      console.log(`[schema existence query] exists=${exists} sql=${sql} params=${JSON.stringify(params)}`);

      expect(exists).toBe(true);
      expect(sql).toContain('information_schema.SCHEMATA');
      expect(sql).toMatch(/LOWER\(SCHEMA_NAME\)\s*=\s*LOWER\(\?\)/);
      expect(params).toEqual(['Forestgeo_Testing']);
      expect(closeConnection).toHaveBeenCalledTimes(1);
    });

    it('answers false for an empty result and still releases the connection', async () => {
      const { closeConnection } = stubConnection([]);

      expect(await schemaExists(MISSING_SCHEMA)).toBe(false);
      expect(closeConnection).toHaveBeenCalledTimes(1);
    });
  });
});
