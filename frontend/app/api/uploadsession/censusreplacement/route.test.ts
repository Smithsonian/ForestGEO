import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { HTTPResponses } from '@/config/macros';
import { UploadMode } from '@/config/uploadmodes';
import { CHANGED_BY_MAX_LENGTH } from '@/lib/changelog/identity';

const MEMBER_SCHEMA = 'forestgeo_panama';
const FOREIGN_SCHEMA = 'forestgeo_serc';
const OWNER_EMAIL = 'owner@forestgeo.test';
const SESSION_ID = 'session-1';
const PLOT_ID = 22;
const CENSUS_ID = 32;
const STAGED_FILE = { fileName: 'census.csv', batchID: 'batch-one', expectedRows: 4 };
const SESSION_FILE_COUNT = 1;

const { authMock, getSessionMock, requireOwnershipMock, replaceMock, executeQueryMock, MockOwnershipError } = vi.hoisted(() => {
  class MockOwnershipError extends Error {
    status: number;
    constructor(message: string, status = 409) {
      super(message);
      this.status = status;
    }
  }
  return {
    authMock: vi.fn(),
    getSessionMock: vi.fn(),
    requireOwnershipMock: vi.fn(),
    replaceMock: vi.fn(),
    executeQueryMock: vi.fn(),
    MockOwnershipError
  };
});

vi.mock('@/auth', () => ({ auth: authMock }));
vi.mock('@/lib/db/connectionmanager', () => ({ default: { getInstance: () => ({ executeQuery: executeQueryMock }) } }));
vi.mock('@/lib/schema-quarantine', () => ({ findSchemaQuarantine: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/db/sqlsecurity', () => ({ isValidSchema: vi.fn(() => true) }));
vi.mock('@/ailogger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('@/config/uploadsessiontracker', () => ({
  getSession: getSessionMock,
  requireUploadSessionOwnership: requireOwnershipMock,
  UploadSessionOwnershipError: MockOwnershipError,
  UploadSessionState: { UPLOADED: 'uploaded' }
}));
vi.mock('@/lib/uploads/stage-measurements', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/uploads/stage-measurements')>()),
  replaceCensusForCleanReupload: replaceMock
}));

import { POST } from './route';
import { CensusReplacementBudgetSpentError, StagedRowsMismatchError } from '@/lib/uploads/stage-measurements';

function memberSession(email: string, schemaName = MEMBER_SCHEMA) {
  return { user: { email, userStatus: 'field crew', sites: [{ schemaName }] } };
}

function replacementRequest(body: Record<string, unknown>, headers: Record<string, string> = { 'x-upload-session-id': SESSION_ID }) {
  return new NextRequest('http://localhost/api/uploadsession/censusreplacement', { method: 'POST', headers, body: JSON.stringify(body) });
}

const validBody = (schema = MEMBER_SCHEMA) => ({ schema, files: [STAGED_FILE] });

describe('POST /api/uploadsession/censusreplacement', () => {
  beforeEach(() => {
    authMock.mockResolvedValue(memberSession(OWNER_EMAIL));
    getSessionMock.mockResolvedValue({
      userId: OWNER_EMAIL,
      plotId: PLOT_ID,
      censusId: CENSUS_ID,
      mode: UploadMode.CLEAN_REUPLOAD,
      totalChunks: SESSION_FILE_COUNT
    });
    requireOwnershipMock.mockResolvedValue(undefined);
    replaceMock.mockResolvedValue({ outcome: 'replaced', deletedRows: 7, windowCount: 1 });
  });

  it('answers 403 for a schema outside the caller scope before any SQL, session read or replacement', async () => {
    const response = await POST(replacementRequest(validBody(FOREIGN_SCHEMA)), { params: Promise.resolve({}) });

    expect(response.status).toBe(HTTPResponses.FORBIDDEN);
    expect(executeQueryMock).not.toHaveBeenCalled();
    expect(getSessionMock).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it.each([
    ['a member of the schema who is not the session owner', { userId: 'other-member@forestgeo.test' }, HTTPResponses.FORBIDDEN],
    ['a session that is not a Clean Re-Upload', { mode: UploadMode.REVISIONS }, HTTPResponses.CONFLICT]
  ])('replaces nothing for %s', async (_label, sessionFields, expectedStatus) => {
    getSessionMock.mockResolvedValue({ ...(await getSessionMock()), ...sessionFields });

    const response = await POST(replacementRequest(validBody()), { params: Promise.resolve({}) });

    expect(response.status).toBe(expectedStatus);
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it.each([
    ['no session header', {}, validBody()],
    ['no files', { 'x-upload-session-id': SESSION_ID }, { schema: MEMBER_SCHEMA, files: [] }],
    ['a negative row count', { 'x-upload-session-id': SESSION_ID }, { schema: MEMBER_SCHEMA, files: [{ ...STAGED_FILE, expectedRows: -1 }] }],
    ['a fractional row count', { 'x-upload-session-id': SESSION_ID }, { schema: MEMBER_SCHEMA, files: [{ ...STAGED_FILE, expectedRows: 1.5 }] }],
    ['the same batch twice', { 'x-upload-session-id': SESSION_ID }, { schema: MEMBER_SCHEMA, files: [STAGED_FILE, { ...STAGED_FILE, fileName: 'b.csv' }] }]
  ])('answers 400 and replaces nothing for %s', async (_label, headers, body) => {
    const response = await POST(replacementRequest(body, headers), { params: Promise.resolve({}) });

    expect(response.status).toBe(HTTPResponses.BAD_REQUEST);
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('answers 409 when the declared files are not the session file count', async () => {
    getSessionMock.mockResolvedValue({
      userId: OWNER_EMAIL,
      plotId: PLOT_ID,
      censusId: CENSUS_ID,
      mode: UploadMode.CLEAN_REUPLOAD,
      totalChunks: SESSION_FILE_COUNT + 1
    });

    const response = await POST(replacementRequest(validBody()), { params: Promise.resolve({}) });

    expect(response.status).toBe(HTTPResponses.CONFLICT);
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it('keeps the existing data in the text of a mismatch refusal', async () => {
    replaceMock.mockRejectedValue(new StagedRowsMismatchError(SESSION_ID, ['census.csv: declared 4 row(s), 3 staged']));

    const response = await POST(replacementRequest(validBody()), { params: Promise.resolve({}) });

    expect((await response.json()).error).toContain('existing census data was kept');
  });

  it.each([
    ['replaces the census', () => replaceMock.mockResolvedValue({ outcome: 'replaced', deletedRows: 7, windowCount: 1 }), { completed: true, deletedRows: 7 }],
    ['spends the request budget', () => replaceMock.mockRejectedValue(new CensusReplacementBudgetSpentError()), { completed: false, deletedRows: 0 }]
  ])('answers 200 with the progress when it %s', async (_label, arrange, expectedBody) => {
    arrange();

    const response = await POST(replacementRequest(validBody()), { params: Promise.resolve({}) });

    expect(response.status).toBe(HTTPResponses.OK);
    expect(await response.json()).toEqual(expectedBody);
    expect(replaceMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ schema: MEMBER_SCHEMA, plotID: PLOT_ID, censusID: CENSUS_ID, uploadSessionID: SESSION_ID, incomingBatches: [STAGED_FILE] })
    );
  });

  it('names the caller in the change log within the 64 characters of ChangedBy, even for a longer address', async () => {
    const longAddress = `${'a'.repeat(CHANGED_BY_MAX_LENGTH)}@forestgeo.test`;
    authMock.mockResolvedValue(memberSession(longAddress));
    getSessionMock.mockResolvedValue({
      userId: longAddress,
      plotId: PLOT_ID,
      censusId: CENSUS_ID,
      mode: UploadMode.CLEAN_REUPLOAD,
      totalChunks: SESSION_FILE_COUNT
    });

    const response = await POST(replacementRequest(validBody()), { params: Promise.resolve({}) });

    expect(response.status).toBe(HTTPResponses.OK);
    const { changedBy } = replaceMock.mock.calls[0][1];
    expect(changedBy).toBe(longAddress.slice(0, CHANGED_BY_MAX_LENGTH));
    expect(changedBy.length).toBeLessThanOrEqual(CHANGED_BY_MAX_LENGTH);
  });

  it('answers a generic 500 that leaks no database text when the replacement fails unexpectedly', async () => {
    replaceMock.mockRejectedValue(new Error("ER_LOCK_WAIT_TIMEOUT near 'temporarymeasurements'"));

    const response = await POST(replacementRequest(validBody()), { params: Promise.resolve({}) });

    expect(response.status).toBe(HTTPResponses.INTERNAL_SERVER_ERROR);
    expect(JSON.stringify(await response.json())).not.toContain('temporarymeasurements');
  });
});
