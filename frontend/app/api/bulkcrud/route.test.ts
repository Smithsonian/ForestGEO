/**
 * @fileoverview Unit tests for the bulk CRUD API endpoint.
 *
 * This test suite validates the POST /api/bulkcrud endpoint which handles
 * bulk create/update operations for forest measurement data. The endpoint
 * supports two execution paths:
 *
 * 1. measurementssummary: Inserts data into temporary tables and calls stored procedures
 * 2. Generic path: Processes data row-by-row using insertOrUpdate helper
 *
 * Tests verify transaction management, error handling, parameter validation,
 * and proper database connection lifecycle management.
 *
 * @see /app/api/bulkcrud/route.ts
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { describeBulkcrudSubmitFailure } from '@/components/datagrids/bulkcrudsubmitfailure';
import { POST } from './route';
import ConnectionManager from '@/lib/db/connectionmanager';
import { insertOrUpdate } from '@/components/processors/processorhelperfunctions';
import {
  lockPlotForManualQuadratEntry,
  PlotNotFoundError,
  QuadratGeometryValidationError,
  recordManualQuadratOverlapWarning,
  summarizeOverlapsIntroducedByQuadrats
} from '@/lib/ingestion/quadrat-write-boundary';
import type { QuadratOverlapSummary } from '@/lib/provisioning/quadrat-collection-validation';
import { MAX_GENERATED_QUADRATS } from '@/lib/provisioning/grid-generator';
import { ChangelogOperation, ChangelogWriteError } from '@/lib/changelog/record-mutation';
import { HTTPResponses } from '@/config/macros';
import { BULKCRUD_REJECTION_MESSAGES } from '@/lib/bulkcrud/required-context';
import { CALLER_OWNS_TRANSACTION_SQL, CLEAR_CALLER_TRANSACTION_SQL, FLAG_CLEAR_FAILED_REASON } from '@/lib/ingestion/bulk-ingestion-call';
import { INTERNAL_SERVER_ERROR_MESSAGE } from '@/lib/errorhelpers';
import ailogger from '@/ailogger';

vi.mock('@/lib/db/connectionmanager', async () => {
  // Pull whatever the environment currently exports
  const actual = await vi.importActual<any>('@/lib/db/connectionmanager').catch(() => ({}));

  // Decide what looks like the active singleton
  const candidate =
    (typeof actual?.getInstance === 'function' && actual.getInstance()) ||
    (actual?.default && typeof actual.default.getInstance === 'function' && actual.default.getInstance()) ||
    actual?.default ||
    actual;

  // If we still couldn’t find one, create a safe stub (shouldn’t happen if your *-mocks.ts ran)
  const instance = (candidate &&
    typeof candidate.beginTransaction === 'function' &&
    typeof candidate.commitTransaction === 'function' &&
    typeof candidate.rollbackTransaction === 'function' &&
    typeof candidate.executeQuery === 'function' &&
    typeof candidate.closeConnection === 'function' &&
    candidate) || {
    beginTransaction: vi.fn(async () => 'tx-test'),
    commitTransaction: vi.fn(async () => {}),
    rollbackTransaction: vi.fn(async () => {}),
    executeQuery: vi.fn(async () => {}),
    closeConnection: vi.fn(async () => {})
  };

  const getInstance = vi.fn(() => instance);

  // Return a module shape that preserves defaults + guarantees getInstance on both paths
  return {
    ...actual,
    default: { ...(actual?.default ?? {}), getInstance },
    getInstance
  };
});

// The route enforces per-site authz inline (auth() + assertSchemaAccess) before
// touching the DB. This suite exercises the SQL/transaction logic, so it runs as
// a global admin (assertSchemaAccess bypasses membership for admins). The 403
// out-of-scope path is covered by the bulkcrud authz integration test.
vi.mock('@/auth', () => ({
  auth: vi.fn(async () => ({
    user: { email: 'bulkcrud-test@forestgeo.test', userStatus: 'global', sites: [] }
  }))
}));

// Mock just local helpers
const INSERTED_QUADRAT_ID = 41;
const WRITE_OUTCOME = vi.hoisted(() => ({ WRITTEN: 'written', SKIPPED_EXISTING: 'skipped-existing' }) as const);

vi.mock('@/components/processors/processorhelperfunctions', () => ({
  insertOrUpdate: vi.fn(),
  ReferenceRowWriteOutcome: WRITE_OUTCOME
}));

vi.mock('@/lib/ingestion/quadrat-write-boundary', async importOriginal => ({
  ...(await importOriginal<typeof import('@/lib/ingestion/quadrat-write-boundary')>()),
  lockPlotForManualQuadratEntry: vi.fn(),
  summarizeOverlapsIntroducedByQuadrats: vi.fn(),
  recordManualQuadratOverlapWarning: vi.fn()
}));
vi.mock('@/config/utils', async importOriginal => {
  const actual = (await importOriginal()) as object;
  return {
    ...actual,
    generateShortBatchID: () => 'test-batch-id'
  };
});

// Optional mysql2 format mock
vi.mock('mysql2/promise', () => {
  const format = (sql: string, params: any[]) => `FORMATTED_SQL:${sql}::PARAMS:${JSON.stringify(params)}`;
  return { format };
});
// Minimal helpers
function makeRequest(body: unknown) {
  return new Request('http://localhost/api', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' }
  }) as any;
}

function normalizeConnectionManager() {
  // Make sure the module has a getInstance() that returns the active singleton
  const mod: any = ConnectionManager as any;
  const candidate =
    (mod && typeof mod.getInstance === 'function' && mod.getInstance.call(mod)) ||
    (mod?.default && typeof mod.default.getInstance === 'function' && mod.default.getInstance.call(mod.default)) ||
    mod?.default ||
    mod;

  // If the candidate looks like an instance (has the methods), install a getInstance() on both shapes
  const looksLikeInstance =
    candidate &&
    typeof candidate.beginTransaction === 'function' &&
    typeof candidate.commitTransaction === 'function' &&
    typeof candidate.rollbackTransaction === 'function' &&
    typeof candidate.executeQuery === 'function' &&
    typeof candidate.closeConnection === 'function';

  if (looksLikeInstance) {
    if (typeof mod.getInstance !== 'function') {
      mod.getInstance = vi.fn(() => candidate);
    }
    if (mod.default && typeof mod.default.getInstance !== 'function') {
      mod.default.getInstance = mod.getInstance;
    }
    return candidate;
  }

  throw new Error('Unable to normalize ConnectionManager: no usable instance found');
}

describe('bulkcrud POST route', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    normalizeConnectionManager();
    vi.mocked(insertOrUpdate).mockResolvedValue({ outcome: WRITE_OUTCOME.WRITTEN } as never);
  });

  it('rejects a census-scoped grid without a census with a JSON error and starts no transaction', async () => {
    const instance = (ConnectionManager as any).getInstance();
    const beginSpy = vi.spyOn(instance, 'beginTransaction');
    const res = await POST(makeRequest({ gridType: 'measurementssummary', schema: 'forestgeo_testing', plot: { plotID: 1 }, fileRowSet: { r1: {} } }));

    expect(res.status).toBe(HTTPResponses.BAD_REQUEST);
    expect(await res.json()).toEqual({ error: BULKCRUD_REJECTION_MESSAGES.missingCensus });
    expect(beginSpy, 'validation must reject before any DB work').not.toHaveBeenCalled();
  });

  it.each([
    { label: 'an array', gridType: ['quadrats'] },
    { label: 'a number', gridType: 7 },
    { label: 'an object', gridType: { toString: 'quadrats' } }
  ])('refuses a grid type that is $label before any DB work, so no quadrat check can be skipped', async ({ gridType }) => {
    const instance = (ConnectionManager as any).getInstance();
    const beginSpy = vi.spyOn(instance, 'beginTransaction');

    const res = await POST(
      makeRequest({
        gridType,
        schema: 'forestgeo_testing',
        plot: { plotID: 1 },
        census: { dateRanges: [{ censusID: 2 }] },
        fileRowSet: { r1: { quadrat: 'ZERO1', startx: '0', starty: '0', dimx: '0', dimy: '20', area: '0', quadratshape: 'square' } }
      })
    );

    expect(res.status, 'a grid type that is not text must be a 400').toBe(HTTPResponses.BAD_REQUEST);
    expect(beginSpy, 'the refusal must come before any transaction').not.toHaveBeenCalled();
    expect(insertOrUpdate, 'a zero-size quadrat must not reach the writer').not.toHaveBeenCalled();
  });

  it.each([
    { label: 'missing', fileRowSet: undefined },
    { label: 'empty', fileRowSet: {} }
  ])('rejects $label rows with a JSON error', async ({ fileRowSet }) => {
    const res = await POST(makeRequest({ gridType: 'attributes', schema: 'forestgeo_testing', fileRowSet }));

    expect(res.status).toBe(HTTPResponses.BAD_REQUEST);
    expect(await res.json()).toEqual({ error: BULKCRUD_REJECTION_MESSAGES.missingRows });
  });

  it('quadrats form: refuses a fractional Dimension X or Y, names the row, keeps the explanation, and writes nothing', async () => {
    const transaction = spyOnTransaction('tx-fractional');
    vi.mocked(lockPlotForManualQuadratEntry).mockResolvedValue(TEST_PLOT_BOUNDS);
    const wholeRow = { quadrat: 'Q1', startx: 0, starty: 0, dimx: 20, dimy: 20, area: 400, quadratshape: 'square' };

    const res = await POST(
      makeRequest({
        gridType: 'quadrats',
        schema: 'forestgeo_testing',
        plot: { plotID: 1 },
        census: { dateRanges: [{ censusID: 2 }] },
        fileRowSet: { r1: wholeRow, r2: { ...wholeRow, quadrat: 'Q2', dimy: '7.25' } }
      })
    );

    const shown = await describeBulkcrudSubmitFailure(res.clone());
    console.log(`[bulkcrud fractional quadrat] ${res.status} ${shown}`);
    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect((await res.json()).code).toBe(INVALID_QUADRAT_GEOMETRY_CODE);
    expect(shown).toContain('"Q2"');
    expect(shown).toContain('Dimension Y=7.25');
    expect(transaction.rollback, 'the refusal is decided inside the transaction, which must be rolled back').toHaveBeenCalledTimes(1);
    expect(transaction.rollback).toHaveBeenCalledWith('tx-fractional');
    expect(transaction.commit, 'nothing may be committed when a row is refused').not.toHaveBeenCalled();
    expect(insertOrUpdate).not.toHaveBeenCalled();
  });

  it('rejects an unknown grid type with a JSON error naming it', async () => {
    const res = await POST(
      makeRequest({ gridType: 'trees', schema: 'forestgeo_testing', plot: { plotID: 1 }, census: { dateRanges: [{ censusID: 2 }] }, fileRowSet: { r1: {} } })
    );

    expect(res.status).toBe(HTTPResponses.BAD_REQUEST);
    expect(await res.json()).toEqual({ error: 'Unsupported grid type: trees' });
  });

  it.each([
    {
      gridType: 'attributes',
      rows: { r1: { code: 'A', description: 'alive', status: 'alive' }, r2: { code: 'D', description: 'dead', status: 'dead' } }
    },
    {
      gridType: 'species',
      rows: {
        r1: { spcode: 'ACRU', family: 'Sapindaceae', genus: 'Acer', species: 'rubrum' },
        r2: { spcode: 'ACSA', family: 'Sapindaceae', genus: 'Acer', species: 'saccharum' }
      }
    },
    {
      gridType: 'personnel',
      rows: { r1: { firstname: 'Alex', lastname: 'Smith', role: 'technician' }, r2: { firstname: 'Sam', lastname: 'Jones', role: 'technician' } }
    }
  ])('accepts site-level $gridType rows with no plot or census selected (#502)', async ({ gridType, rows }) => {
    const instance = (ConnectionManager as any).getInstance();
    vi.spyOn(instance, 'beginTransaction').mockResolvedValueOnce('tx-site-level');
    const commitSpy = vi.spyOn(instance, 'commitTransaction').mockResolvedValue(undefined);
    const res = await POST(makeRequest({ gridType, schema: 'forestgeo_testing', fileRowSet: rows }));

    expect(res.status, `body: ${await res.clone().text()}`).toBe(HTTPResponses.OK);
    expect(insertOrUpdate).toHaveBeenCalledTimes(2);
    expect((insertOrUpdate as any).mock.calls[0][0]).toMatchObject({
      formType: gridType,
      rowData: rows.r1,
      plot: undefined,
      census: undefined,
      transactionID: 'tx-site-level'
    });
    expect(commitSpy).toHaveBeenCalledWith('tx-site-level');
  });

  /**
   * @test Validates the measurementssummary processing path for bulk forest measurement data.
   *
   * This test verifies the complete workflow:
   * 1. Transaction initiation
   * 2. Bulk insertion of measurement data into temporary tables
   * 3. Execution of the bulkingestionprocess stored procedure
   * 4. Successful transaction commit
   * 5. Proper connection cleanup
   *
   * Tests the specialized handling for measurement data that uses stored procedures
   * for optimal performance with large datasets.
   */
  it('measurementssummary path: inserts temp rows, calls proc, commits, and closes', async () => {
    const instance = (ConnectionManager as any).getInstance();

    const beginSpy = vi.spyOn(instance, 'beginTransaction').mockResolvedValueOnce('tx-1');
    const execSpy = vi.spyOn(instance, 'executeQuery');
    const commitSpy = vi.spyOn(instance, 'commitTransaction').mockResolvedValue(undefined);
    const rollbackSpy = vi.spyOn(instance, 'rollbackTransaction').mockResolvedValue(undefined);
    const closeSpy = vi.spyOn(instance, 'closeConnection');

    // ✅ Make both DB calls succeed
    execSpy.mockResolvedValueOnce({ affectedRows: 2 }); // INSERT into temporarymeasurements
    execSpy.mockResolvedValueOnce([]); // helper: SET caller-owns-transaction flag
    execSpy.mockResolvedValueOnce({}); // CALL bulkingestionprocess
    execSpy.mockResolvedValueOnce([]); // helper: CLEAR caller-owns-transaction flag
    execSpy.mockResolvedValueOnce({ affectedRows: 2 }); // recordCommittedCoreMeasurementsAudit INSERT ... SELECT

    const rows = {
      r1: {
        tag: ' A-1',
        stemtag: 'S1 ',
        spcode: ' ABCD ',
        quadrat: 'Q1\t',
        lx: 1.23,
        ly: 4.56,
        dbh: 12.3,
        hom: 130,
        date: '2025-08-01',
        codes: 'C1',
        description: 'ok'
      },
      r2: {
        tag: 'A-2',
        stemtag: null,
        spcode: 'EFGH',
        quadrat: 'Q2',
        lx: 2.34,
        ly: 5.67,
        dbh: 9.87,
        hom: 120,
        date: '2025-08-02',
        codes: 'C2',
        description: 'fine'
      }
    };

    const req = makeRequest({
      gridType: 'measurementssummary',
      schema: 'forestgeo_testing',
      plot: { plotID: 42 },
      census: { dateRanges: [{ censusID: 7 }] },
      fileRowSet: rows
    });

    const res = await POST(req);

    expect(res.status).toBe(HTTPResponses.OK);
    const body = await res.json();
    expect(body.message).toMatch(/Insert to SQL successful/i);

    expect(beginSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).toHaveBeenCalledTimes(5);
    expect(commitSpy).toHaveBeenCalledWith('tx-1');
    expect(rollbackSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    const [firstSQL, firstParams] = execSpy.mock.calls[0];
    expect(String(firstSQL)).toMatch(/INSERT INTO `forestgeo_testing`\.temporarymeasurements[\s\S]*VALUES \?/i);
    // firstParams is an array: [values] where values is an array of row arrays
    const values = (firstParams as unknown as any)[0];
    expect(Array.isArray(values)).toBe(true);
    expect(values).toHaveLength(2);
    expect(values[0].slice(4, 8), 'tag, stem tag, species code and quadrat are staged without outer spaces').toEqual(['A-1', 'S1', 'ABCD', 'Q1']);
    expect(values[1][5], 'a missing stem tag stays null').toBeNull();

    const [setFlagSQL, , setFlagTransactionID] = execSpy.mock.calls[1];
    expect(setFlagSQL).toBe(CALLER_OWNS_TRANSACTION_SQL);
    expect(setFlagTransactionID).toBe('tx-1');

    const [procedureSQL, procedureParams, procedureTransactionID] = execSpy.mock.calls[2];
    expect(String(procedureSQL)).toMatch(/CALL `forestgeo_testing`\.bulkingestionprocess\(\?, \?\);?/i);
    expect(procedureParams).toEqual(['sample_bulk_insert.csv', 'test-batch-id']);
    expect(procedureTransactionID).toBe('tx-1');

    const [clearFlagSQL, , clearFlagTransactionID] = execSpy.mock.calls[3];
    expect(clearFlagSQL).toBe(CLEAR_CALLER_TRANSACTION_SQL);
    expect(clearFlagTransactionID).toBe('tx-1');

    // #507: the CALL's committed coremeasurements rows are audited to
    // unifiedchangelog, inside the SAME transaction, before commit.
    const [auditSQL, auditParams, auditTransactionID] = execSpy.mock.calls[4];
    expect(String(auditSQL)).toMatch(/INSERT INTO `forestgeo_testing`\.unifiedchangelog/i);
    expect(String(auditSQL)).toMatch(/FROM `forestgeo_testing`\.coremeasurements/i);
    expect(auditParams).toEqual(['bulkcrud-test@forestgeo.test', 42, 7, 'sample_bulk_insert.csv', 'test-batch-id']);
    expect(auditTransactionID).toBe('tx-1');

    expect(insertOrUpdate).not.toHaveBeenCalled();
  });

  /**
   * @test #507 regression: a client that forges a `user` field in the request
   * body must NOT have that value recorded as ChangedBy on the coremeasurements
   * audit row. The route has no `user` input at all — ChangedBy must come only
   * from the authenticated session resolved via auth().
   */
  it('measurementssummary path: audits with the authenticated session identity, ignoring a forged body.user field', async () => {
    const instance = (ConnectionManager as any).getInstance();
    vi.spyOn(instance, 'beginTransaction').mockResolvedValueOnce('tx-forge');
    const commitSpy = vi.spyOn(instance, 'commitTransaction').mockResolvedValue(undefined);
    vi.spyOn(instance, 'rollbackTransaction').mockResolvedValue(undefined);
    const execSpy = vi.spyOn(instance, 'executeQuery');
    execSpy.mockResolvedValueOnce({ affectedRows: 1 }); // INSERT into temporarymeasurements
    execSpy.mockResolvedValueOnce([]); // SET caller-owns-transaction flag
    execSpy.mockResolvedValueOnce({}); // CALL bulkingestionprocess
    execSpy.mockResolvedValueOnce([]); // CLEAR caller-owns-transaction flag
    execSpy.mockResolvedValueOnce({ affectedRows: 1 }); // audit INSERT ... SELECT

    const req = makeRequest({
      gridType: 'measurementssummary',
      schema: 'forestgeo_testing',
      plot: { plotID: 42 },
      census: { dateRanges: [{ censusID: 7 }] },
      // Forged client-supplied identity — must never reach ChangedBy.
      user: 'attacker@evil.test',
      fileRowSet: {
        r1: { tag: 'A-1', stemtag: 'S1', spcode: 'ABCD', quadrat: 'Q1', lx: 1, ly: 1, dbh: 1, hom: 130, date: '2025-08-01', codes: '', description: '' }
      }
    });

    const res = await POST(req);
    expect(res.status).toBe(HTTPResponses.OK);

    const [, auditParams] = execSpy.mock.calls[4];
    expect(auditParams[0]).toBe('bulkcrud-test@forestgeo.test');
    expect(auditParams[0]).not.toBe('attacker@evil.test');
    expect(commitSpy).toHaveBeenCalledWith('tx-forge');
  });

  /**
   * @test #507 regression: if the coremeasurements audit write itself fails
   * (e.g. a deadlock on unifiedchangelog), the whole transaction — the staged
   * rows AND the procedure's committed coremeasurements rows — must roll back
   * together rather than silently committing data with no audit trail.
   */
  it('measurementssummary path: rolls back the whole transaction when the coremeasurements audit write fails', async () => {
    const instance = (ConnectionManager as any).getInstance();
    vi.spyOn(instance, 'beginTransaction').mockResolvedValueOnce('tx-audit-fail');
    const execSpy = vi.spyOn(instance, 'executeQuery');
    const rollbackSpy = vi.spyOn(instance, 'rollbackTransaction').mockResolvedValue(undefined);
    const commitSpy = vi.spyOn(instance, 'commitTransaction').mockResolvedValue(undefined);
    const closeSpy = vi.spyOn(instance, 'closeConnection');

    execSpy.mockResolvedValueOnce({ affectedRows: 1 }); // INSERT into temporarymeasurements
    execSpy.mockResolvedValueOnce([]); // SET caller-owns-transaction flag
    execSpy.mockResolvedValueOnce({}); // CALL bulkingestionprocess
    execSpy.mockResolvedValueOnce([]); // CLEAR caller-owns-transaction flag
    execSpy.mockRejectedValueOnce(new Error('unifiedchangelog deadlock')); // audit INSERT fails

    const res = await POST(
      makeRequest({
        gridType: 'measurementssummary',
        schema: 'forestgeo_testing',
        plot: { plotID: 42 },
        census: { dateRanges: [{ censusID: 7 }] },
        fileRowSet: {
          r1: { tag: 'A-1', stemtag: 'S1', spcode: 'ABCD', quadrat: 'Q1', lx: 1, ly: 1, dbh: 1, hom: 130, date: '2025-08-01', codes: '', description: '' }
        }
      })
    );

    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe(INTERNAL_SERVER_ERROR_MESSAGE);
    expect(JSON.stringify(body)).not.toMatch(/unifiedchangelog deadlock/i);

    expect(commitSpy).not.toHaveBeenCalled();
    expect(rollbackSpy).toHaveBeenCalledWith('tx-audit-fail');
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  /**
   * @test #507: a measurement upload with no plotID/censusID scope cannot be
   * audited (recordCommittedCoreMeasurementsAudit requires both). This must be
   * rejected BEFORE beginTransaction so the early return does not leave an
   * un-committed, un-rolled-back transaction open against the pool.
   */
  it('measurementssummary path: 400s on missing plotID/censusID without opening a transaction', async () => {
    const instance = (ConnectionManager as any).getInstance();
    const beginSpy = vi.spyOn(instance, 'beginTransaction');

    const res = await POST(
      makeRequest({
        gridType: 'measurementssummary',
        schema: 'forestgeo_testing',
        plot: {},
        census: { dateRanges: [{}] },
        fileRowSet: { r1: { tag: 'A-1' } }
      })
    );

    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    const body = await res.json();
    expect(body.code).toBe('MEASUREMENT_SCOPE_REQUIRED');
    expect(beginSpy).not.toHaveBeenCalled();
  });

  /**
   * @test Tests the generic bulk processing path for non-measurement data types.
   *
   * This test validates the row-by-row processing approach used for data types
   * other than measurementssummary. Verifies:
   * 1. Transaction management
   * 2. Individual row processing via insertOrUpdate helper
   * 3. Proper parameter passing to processing functions
   * 4. Successful commit and connection cleanup
   *
   * Used for tree, species, personnel, and other forest inventory data.
   */
  it('generic path: calls insertOrUpdate per row, commits, and closes', async () => {
    const instance = (ConnectionManager as any).getInstance();
    const beginSpy = vi.spyOn(instance, 'beginTransaction');
    const execSpy = vi.spyOn(instance, 'executeQuery');
    const commitSpy = vi.spyOn(instance, 'commitTransaction').mockResolvedValue(undefined);
    const rollbackSpy = vi.spyOn(instance, 'rollbackTransaction').mockResolvedValue(undefined);
    const closeSpy = vi.spyOn(instance, 'closeConnection');
    vi.mocked(lockPlotForManualQuadratEntry).mockResolvedValue(TEST_PLOT_BOUNDS);
    vi.mocked(summarizeOverlapsIntroducedByQuadrats).mockResolvedValue(null);
    vi.mocked(insertOrUpdate).mockResolvedValue({ outcome: WRITE_OUTCOME.WRITTEN, recordID: INSERTED_QUADRAT_ID } as never);

    beginSpy.mockResolvedValueOnce('tx-2');

    const rows = {
      r1: quadratRow('G1'),
      r2: quadratRow('G2', { startx: '40' })
    };

    const req = makeRequest({
      gridType: 'quadrats', // any grid type isMeasurementGridType rejects
      schema: 'forestgeo_testing',
      plot: { plotID: 99 },
      census: { dateRanges: [{ censusID: 5 }] },
      fileRowSet: rows
    });

    const res = await POST(req);

    expect(res.status).toBe(HTTPResponses.OK);
    const body = await res.json();
    expect(body.message).toMatch(/Insert to SQL successful/i);
    expect(body.savedRowCount).toBe(2);

    // For generic path, executeQuery may not be used here
    expect(insertOrUpdate).toHaveBeenCalledTimes(2);
    // Validate the first call's props. #507: fullName must be the SERVER-resolved
    // session identity (never a client-supplied value — this route has no `user`
    // field for a client to forge), and transactionID must be the ACTIVE
    // transaction this request's beginTransaction() opened, so insertOrUpdate's
    // row write and rollback live in the same transaction as everything else.
    const [firstProps] = (insertOrUpdate as any).mock.calls[0];
    expect(firstProps).toMatchObject({
      schema: 'forestgeo_testing',
      formType: 'quadrats',
      rowData: { quadrat: 'G1', startx: '0', starty: '0', dimx: '20', dimy: '20', area: '400', quadratshape: 'square' },
      plot: { plotID: 99 },
      census: { dateRanges: [{ censusID: 5 }] },
      quadratID: undefined,
      transactionID: 'tx-2',
      fullName: 'bulkcrud-test@forestgeo.test'
    });
    // Every row in the batch shares the one active transaction.
    const [secondProps] = (insertOrUpdate as any).mock.calls[1];
    expect(secondProps.transactionID).toBe('tx-2');

    expect(beginSpy).toHaveBeenCalledTimes(1);
    expect(commitSpy).toHaveBeenCalledWith('tx-2');
    expect(rollbackSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
    // execSpy may or may not be called; we don’t assert a count here
    void execSpy;
  });

  /**
   * @test #507 regression: the generic (non-measurement) path must ignore a
   * client-forged `user`/identity field and use the authenticated session for
   * `fullName`, exactly like the measurement path.
   */
  it('generic path: ignores a forged body field and uses the authenticated session identity for fullName', async () => {
    const instance = (ConnectionManager as any).getInstance();
    vi.spyOn(instance, 'beginTransaction').mockResolvedValueOnce('tx-generic-forge');
    const commitSpy = vi.spyOn(instance, 'commitTransaction').mockResolvedValue(undefined);
    vi.spyOn(instance, 'rollbackTransaction').mockResolvedValue(undefined);

    const req = makeRequest({
      gridType: 'species',
      schema: 'forestgeo_testing',
      plot: { plotID: 1 },
      census: { dateRanges: [{ censusID: 1 }] },
      user: 'attacker@evil.test',
      fileRowSet: { r1: { foo: 1 } }
    });

    const res = await POST(req);
    expect(res.status).toBe(HTTPResponses.OK);

    const [props] = (insertOrUpdate as any).mock.calls[0];
    expect(props.fullName).toBe('bulkcrud-test@forestgeo.test');
    expect(props.fullName).not.toBe('attacker@evil.test');
    expect(commitSpy).toHaveBeenCalledWith('tx-generic-forge');
  });

  it('generic path: answers an over-long value with a 400 naming the field, after rolling back', async () => {
    const instance = (ConnectionManager as any).getInstance();
    vi.spyOn(instance, 'beginTransaction').mockResolvedValueOnce('tx-long');
    const rollbackSpy = vi.spyOn(instance, 'rollbackTransaction').mockResolvedValue(undefined);
    const commitSpy = vi.spyOn(instance, 'commitTransaction').mockResolvedValue(undefined);
    vi.spyOn(ailogger, 'error').mockImplementation(() => undefined);
    vi.mocked(insertOrUpdate).mockRejectedValueOnce(Object.assign(new Error("Data too long for column 'Code' at row 1"), { code: 'ER_DATA_TOO_LONG' }));

    const res = await POST(
      makeRequest({
        gridType: 'attributes',
        schema: 'forestgeo_testing',
        plot: { plotID: 1 },
        census: { dateRanges: [{ censusID: 2 }] },
        fileRowSet: { r1: { code: 'A_CODE_THAT_IS_TOO_LONG' } }
      })
    );

    const body = await res.json();
    console.log(`[bulkcrud data too long] ${res.status} ${JSON.stringify(body)}`);
    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body).toEqual({ error: 'The value entered for Code is too long. Shorten it and try again.' });
    expect(rollbackSpy).toHaveBeenCalledWith('tx-long');
    expect(commitSpy).not.toHaveBeenCalled();
  });

  /**
   * @test Validates error handling and transaction rollback behavior.
   *
   * This critical test ensures that when database operations fail:
   * 1. The transaction is properly rolled back with the correct transaction ID
   * 2. A meaningful error response is returned (HTTP 500)
   * 3. Database connections are properly cleaned up
   * 4. Error details are included in the response for debugging
   *
   * This test is essential for data integrity in production environments.
   */
  it('on error: rolls back with the transaction id, returns 500, and closes', async () => {
    const instance = (ConnectionManager as any).getInstance();
    const beginSpy = vi.spyOn(instance, 'beginTransaction').mockResolvedValueOnce('tx-err');
    const execSpy = vi.spyOn(instance, 'executeQuery').mockRejectedValueOnce(new Error('kaboom'));
    const rollbackSpy = vi.spyOn(instance, 'rollbackTransaction').mockResolvedValue(undefined);
    const commitSpy = vi.spyOn(instance, 'commitTransaction').mockResolvedValue(undefined);
    const closeSpy = vi.spyOn(instance, 'closeConnection');

    const loggedError = vi.spyOn(ailogger, 'error').mockImplementation(() => undefined);
    // Force the summary path so we hit executeQuery early
    const req = makeRequest({
      gridType: 'measurementssummary',
      schema: 'forestgeo_testing',
      plot: { plotID: 1 },
      census: { dateRanges: [{ censusID: 2 }] },
      fileRowSet: {
        r1: {
          tag: 'T1',
          stemtag: 'S1',
          spcode: 'SP',
          quadrat: 'Q',
          lx: 0,
          ly: 0,
          dbh: 1,
          hom: 130,
          date: '2025-08-01',
          codes: '',
          description: ''
        }
      }
    });

    const res = await POST(req);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body).toEqual({ error: INTERNAL_SERVER_ERROR_MESSAGE });
    expect(loggedError).toHaveBeenCalledWith(expect.stringContaining('bulkcrud'), expect.objectContaining({ message: expect.stringMatching(/kaboom/i) }));

    expect(beginSpy).toHaveBeenCalledTimes(1);
    expect(execSpy).toHaveBeenCalled(); // failed on first insert exec
    expect(rollbackSpy).toHaveBeenCalledWith('tx-err');
    expect(commitSpy).not.toHaveBeenCalled();
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it('returns 500 and rolls back instead of committing when the CALL succeeded but the caller flag could not be cleared', async () => {
    const instance = (ConnectionManager as any).getInstance();
    const clearError = new Error('connection lost while clearing the caller flag');
    vi.spyOn(instance, 'beginTransaction').mockResolvedValueOnce('tx-flag');
    const execSpy = vi.spyOn(instance, 'executeQuery');
    execSpy.mockResolvedValueOnce({ affectedRows: 1 }); // INSERT into temporarymeasurements
    execSpy.mockResolvedValueOnce([]); // helper: SET caller-owns-transaction flag
    execSpy.mockResolvedValueOnce({}); // CALL bulkingestionprocess
    execSpy.mockRejectedValueOnce(clearError); // helper: CLEAR caller-owns-transaction flag
    const discardSpy = vi.spyOn(instance, 'discardTransaction').mockImplementation(() => undefined);
    const rollbackSpy = vi.spyOn(instance, 'rollbackTransaction').mockResolvedValue(undefined);
    const commitSpy = vi.spyOn(instance, 'commitTransaction').mockResolvedValue(undefined);

    const res = await POST(
      makeRequest({
        gridType: 'measurementssummary',
        schema: 'forestgeo_testing',
        plot: { plotID: 1 },
        census: { dateRanges: [{ censusID: 2 }] },
        fileRowSet: {
          r1: { tag: 'T1', stemtag: 'S1', spcode: 'SP', quadrat: 'Q', lx: 0, ly: 0, dbh: 1, hom: 130, date: '2025-08-01', codes: '', description: '' }
        }
      })
    );

    expect(res.status).toBe(500);
    expect((await res.json()).error).toBe(INTERNAL_SERVER_ERROR_MESSAGE);
    expect(discardSpy).toHaveBeenCalledWith('tx-flag', FLAG_CLEAR_FAILED_REASON);
    expect(rollbackSpy).toHaveBeenCalledWith('tx-flag');
    expect(commitSpy).not.toHaveBeenCalled();
  });
});

const BULKCRUD_SUCCESS_MESSAGE_TEXT = 'Insert to SQL successful';
const EDIT_EXISTING_ENTRIES_SENTENCE = 'Existing entries are changed by editing them in the grid.';
const ALL_ROWS_ALREADY_EXIST_CODE = 'ALL_ROWS_ALREADY_EXIST';
const INVALID_QUADRAT_GEOMETRY_CODE = 'INVALID_QUADRAT_GEOMETRY';
const PLOT_NOT_FOUND_CODE = 'PLOT_NOT_FOUND';
const PLOT_NOT_FOUND_MESSAGE = 'The selected plot was not found. Reload the page and select the plot again.';
const TEST_SCHEMA = 'forestgeo_testing';
const TEST_PLOT_ID = 1;
const TEST_CENSUS_ID = 2;
const TEST_PLOT_BOUNDS = { dimensionX: 500, dimensionY: 500 };
const SESSION_USER = 'bulkcrud-test@forestgeo.test';
const OVERLAP_SUMMARY: QuadratOverlapSummary = {
  layoutSignature: 'sig',
  reportedPairCount: 1,
  minimumPairCount: 1,
  truncated: false,
  pairs: [{ key: 'OVER1|Q02', message: 'Quadrat "Q02" overlaps quadrat "OVER1".' }]
};

function spyOnTransaction(transactionID: string) {
  const instance = (ConnectionManager as any).getInstance();
  return {
    begin: vi.spyOn(instance, 'beginTransaction').mockResolvedValue(transactionID),
    commit: vi.spyOn(instance, 'commitTransaction').mockResolvedValue(undefined),
    rollback: vi.spyOn(instance, 'rollbackTransaction').mockResolvedValue(undefined)
  };
}

function quadratRow(name: string, overrides: Record<string, unknown> = {}) {
  return { quadrat: name, startx: '0', starty: '0', dimx: '20', dimy: '20', area: '400', quadratshape: 'square', ...overrides };
}

function makeGridRequest(gridType: 'attributes' | 'quadrats', fileRowSet: Record<string, unknown>, plot: unknown = { plotID: TEST_PLOT_ID }) {
  return makeRequest({
    gridType,
    schema: TEST_SCHEMA,
    plot,
    census: { dateRanges: [{ censusID: TEST_CENSUS_ID }] },
    fileRowSet
  });
}

describe('bulkcrud POST route: existing entries and manual quadrats', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    normalizeConnectionManager();
    vi.mocked(lockPlotForManualQuadratEntry).mockResolvedValue(TEST_PLOT_BOUNDS);
    vi.mocked(summarizeOverlapsIntroducedByQuadrats).mockResolvedValue(null);
    vi.mocked(recordManualQuadratOverlapWarning).mockResolvedValue(undefined);
  });

  it('stem codes: lists the rows insertOrUpdate skipped and counts the rest as saved', async () => {
    const transaction = spyOnTransaction('tx-skip-some');
    vi.mocked(insertOrUpdate)
      .mockResolvedValueOnce({ outcome: WRITE_OUTCOME.SKIPPED_EXISTING } as never)
      .mockResolvedValueOnce({ outcome: WRITE_OUTCOME.WRITTEN, recordID: 'NEW1' } as never);

    const res = await POST(makeGridRequest('attributes', { r1: { code: 'A' }, r2: { code: 'NEW1' } }));

    const body = await res.json();
    console.log(`[bulkcrud skipped rows] ${res.status} ${JSON.stringify(body)}`);
    expect(res.status).toBe(HTTPResponses.OK);
    expect(body.skippedRows, 'the row whose code already exists is named so the form can keep it open').toEqual([{ rowID: 'r1', name: 'A' }]);
    expect(body.savedRowCount, 'only the row that was written counts as saved').toBe(1);
    expect(body.overlapSummary, 'stem codes never carry an overlap summary').toBeNull();
    expect(body.message).toBe(BULKCRUD_SUCCESS_MESSAGE_TEXT);
    expect(transaction.commit).toHaveBeenCalledTimes(1);
  });

  it('answers 409 and rolls back when every row already exists', async () => {
    const transaction = spyOnTransaction('tx-skip-all');
    vi.mocked(insertOrUpdate).mockResolvedValue({ outcome: WRITE_OUTCOME.SKIPPED_EXISTING } as never);

    const res = await POST(makeGridRequest('attributes', { r1: { code: 'A' }, r2: { code: 'D' } }));

    const body = await res.json();
    console.log(`[bulkcrud every row exists] ${res.status} ${JSON.stringify(body)}`);
    expect(res.status).toBe(HTTPResponses.CONFLICT);
    expect(body.code).toBe(ALL_ROWS_ALREADY_EXIST_CODE);
    expect(body.error).toContain('A');
    expect(body.error).toContain('D');
    expect(body.error).toContain(EDIT_EXISTING_ENTRIES_SENTENCE);
    expect(body.skippedRows).toEqual([
      { rowID: 'r1', name: 'A' },
      { rowID: 'r2', name: 'D' }
    ]);
    expect(transaction.rollback).toHaveBeenCalledTimes(1);
    expect(transaction.rollback).toHaveBeenCalledWith('tx-skip-all');
    expect(transaction.commit).not.toHaveBeenCalled();
  });

  it('quadrats: when no row is usable, refuses with 400 before opening a transaction and names every row', async () => {
    const transaction = spyOnTransaction('tx-unusable');

    const res = await POST(
      makeGridRequest('quadrats', {
        r1: quadratRow('ZERO1', { dimx: '0' }),
        r2: quadratRow('TEXT1', { startx: 'abc' }),
        r3: quadratRow('FRAC1', { dimy: '7.25' }),
        r4: null
      })
    );

    const body = await res.json();
    console.log(`[bulkcrud no usable quadrat row] ${res.status} ${JSON.stringify(body)}`);
    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.code).toBe(INVALID_QUADRAT_GEOMETRY_CODE);
    expect(body.error).toContain('"ZERO1"');
    expect(body.error).toContain('"TEXT1"');
    expect(body.error).toContain('"FRAC1"');
    expect(body.error).toContain('Row 4');
    expect(transaction.begin, 'nothing usable means no reason to open a transaction').not.toHaveBeenCalled();
    expect(insertOrUpdate).not.toHaveBeenCalled();
  });

  it('quadrats: a fractional row beside a row outside the plot is one refusal naming both', async () => {
    const transaction = spyOnTransaction('tx-fractional-and-outside');

    const res = await POST(
      makeGridRequest('quadrats', {
        r1: quadratRow('FRAC1', { dimy: '7.25' }),
        r2: quadratRow('OUT1', { startx: '490' }),
        r3: quadratRow('GOOD1')
      })
    );

    const body = await res.json();
    console.log(`[bulkcrud fractional and outside plot] ${res.status} ${JSON.stringify(body)}`);
    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.code).toBe(INVALID_QUADRAT_GEOMETRY_CODE);
    expect(body.error).toContain('"FRAC1"');
    expect(body.error).toContain('"OUT1"');
    expect(body.error, 'a row that is fine is not named in the refusal').not.toContain('GOOD1');
    expect(insertOrUpdate).not.toHaveBeenCalled();
    expect(transaction.rollback).toHaveBeenCalledTimes(1);
    expect(transaction.rollback).toHaveBeenCalledWith('tx-fractional-and-outside');
    expect(transaction.commit).not.toHaveBeenCalled();
  });

  it('quadrats: refuses more than MAX_GENERATED_QUADRATS rows before parsing any', async () => {
    const transaction = spyOnTransaction('tx-too-many');
    const rowCount = MAX_GENERATED_QUADRATS + 1;
    const rows: Record<string, unknown> = {};
    for (let index = 0; index < rowCount; index++) rows[`r${index}`] = quadratRow(`Q${index}`);

    const res = await POST(makeGridRequest('quadrats', rows));

    const body = await res.json();
    console.log(`[bulkcrud too many quadrat rows] ${res.status} ${JSON.stringify(body)}`);
    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.code).toBe(INVALID_QUADRAT_GEOMETRY_CODE);
    expect(body.error).toContain(String(rowCount));
    expect(body.error).toContain(String(MAX_GENERATED_QUADRATS));
    expect(transaction.begin).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'no plotID', plot: {} },
    { label: 'a non-numeric plotID', plot: { plotID: 'abc' } }
  ])('quadrats: refuses a plot without a numeric plotID ($label)', async ({ plot }) => {
    const transaction = spyOnTransaction('tx-no-plot-id');

    const res = await POST(makeGridRequest('quadrats', { r1: quadratRow('Q1') }, plot));

    const body = await res.json();
    console.log(`[bulkcrud quadrats plot ${JSON.stringify(plot)}] ${res.status} ${JSON.stringify(body)}`);
    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body).toEqual({ error: BULKCRUD_REJECTION_MESSAGES.missingPlot });
    expect(transaction.begin).not.toHaveBeenCalled();
  });

  it('quadrats: a plot row that does not exist is refused with PLOT_NOT_FOUND and nothing is written', async () => {
    const transaction = spyOnTransaction('tx-missing-plot');
    vi.mocked(lockPlotForManualQuadratEntry).mockRejectedValue(new PlotNotFoundError(PLOT_NOT_FOUND_MESSAGE));

    const res = await POST(makeGridRequest('quadrats', { r1: quadratRow('Q1') }));

    const body = await res.json();
    console.log(`[bulkcrud missing plot row] ${res.status} ${JSON.stringify(body)}`);
    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.code).toBe(PLOT_NOT_FOUND_CODE);
    expect(body.error).toBe(PLOT_NOT_FOUND_MESSAGE);
    expect(transaction.rollback).toHaveBeenCalledTimes(1);
    expect(transaction.rollback).toHaveBeenCalledWith('tx-missing-plot');
    expect(insertOrUpdate).not.toHaveBeenCalled();
    expect(transaction.commit).not.toHaveBeenCalled();
  });

  it('quadrats: locks the plot before the first row is written and hands insertOrUpdate the parsed values', async () => {
    spyOnTransaction('tx-lock-order');
    vi.mocked(insertOrUpdate).mockResolvedValue({ outcome: WRITE_OUTCOME.WRITTEN, recordID: INSERTED_QUADRAT_ID } as never);
    const instance = (ConnectionManager as any).getInstance();

    const res = await POST(makeGridRequest('quadrats', { r1: quadratRow('PAD1', { quadrat: '  PAD1 ', startx: ' 10 ', starty: '1e1' }) }));

    console.log(`[bulkcrud lock order] ${res.status} ${await res.clone().text()}`);
    expect(lockPlotForManualQuadratEntry, 'the plot row must be locked by the route').toHaveBeenCalled();
    expect(lockPlotForManualQuadratEntry).toHaveBeenCalledWith(instance, TEST_SCHEMA, TEST_PLOT_ID, 'tx-lock-order');
    const lockOrder = vi.mocked(lockPlotForManualQuadratEntry).mock.invocationCallOrder[0];
    const writeOrder = vi.mocked(insertOrUpdate).mock.invocationCallOrder[0];
    const summaryOrder = vi.mocked(summarizeOverlapsIntroducedByQuadrats).mock.invocationCallOrder[0];
    expect(lockOrder, 'lock before the first write').toBeLessThan(writeOrder);
    expect(writeOrder, 'overlap summary after the last write').toBeLessThan(summaryOrder);
    expect(summarizeOverlapsIntroducedByQuadrats, 'the rows this Finalize inserted are named by id').toHaveBeenCalledWith(
      instance,
      TEST_SCHEMA,
      TEST_PLOT_ID,
      [INSERTED_QUADRAT_ID],
      'tx-lock-order'
    );
    const [writeProps] = vi.mocked(insertOrUpdate).mock.calls[0];
    expect(writeProps.rowData).toMatchObject({ quadrat: 'PAD1', startx: '10', starty: '10' });
    expect(writeProps.transactionID).toBe('tx-lock-order');
  });

  it('quadrats: returns the overlap summary and records the warning in the same transaction', async () => {
    const transaction = spyOnTransaction('tx-overlap');
    vi.mocked(insertOrUpdate).mockResolvedValue({ outcome: WRITE_OUTCOME.WRITTEN, recordID: INSERTED_QUADRAT_ID } as never);
    vi.mocked(summarizeOverlapsIntroducedByQuadrats).mockResolvedValue(OVERLAP_SUMMARY);

    const res = await POST(makeGridRequest('quadrats', { r1: quadratRow('OVER1') }));

    const body = await res.json();
    console.log(`[bulkcrud overlap summary] ${res.status} ${JSON.stringify(body)}`);
    expect(res.status).toBe(HTTPResponses.OK);
    expect(body.overlapSummary).toEqual(OVERLAP_SUMMARY);
    expect(recordManualQuadratOverlapWarning).toHaveBeenCalledTimes(1);
    const warningCall = vi.mocked(recordManualQuadratOverlapWarning).mock.calls[0];
    const executeQuerySpy = vi.spyOn((ConnectionManager as any).getInstance(), 'executeQuery').mockResolvedValue([]);
    await warningCall[0].query('SELECT 1', []);
    expect(executeQuerySpy, 'the warning is written through the request transaction, so it commits or rolls back with the quadrats').toHaveBeenCalledWith(
      'SELECT 1',
      [],
      'tx-overlap'
    );
    expect(warningCall.slice(1)).toEqual([TEST_SCHEMA, TEST_PLOT_ID, SESSION_USER, OVERLAP_SUMMARY]);
    expect(transaction.commit).toHaveBeenCalledTimes(1);
  });

  it('quadrats: a failed warning write rolls everything back and answers the generic 500', async () => {
    const transaction = spyOnTransaction('tx-warning-fails');
    vi.spyOn(ailogger, 'error').mockImplementation(() => undefined);
    vi.mocked(insertOrUpdate).mockResolvedValue({ outcome: WRITE_OUTCOME.WRITTEN, recordID: INSERTED_QUADRAT_ID } as never);
    vi.mocked(summarizeOverlapsIntroducedByQuadrats).mockResolvedValue(OVERLAP_SUMMARY);
    vi.mocked(recordManualQuadratOverlapWarning).mockRejectedValue(
      new ChangelogWriteError(ChangelogOperation.INSERT, 'quadrat_overlap_warning', 'sig', new Error('disk full'))
    );

    const res = await POST(makeGridRequest('quadrats', { r1: quadratRow('OVER1') }));

    const body = await res.json();
    console.log(`[bulkcrud warning write fails] ${res.status} ${JSON.stringify(body)}`);
    expect(res.status).toBe(HTTPResponses.INTERNAL_SERVER_ERROR);
    expect(body.error).toBe(INTERNAL_SERVER_ERROR_MESSAGE);
    expect(transaction.rollback).toHaveBeenCalledTimes(1);
    expect(transaction.rollback).toHaveBeenCalledWith('tx-warning-fails');
    expect(transaction.commit, 'quadrats without their audit row must not be committed').not.toHaveBeenCalled();
  });

  it('quadrats: a layout over the cap is refused and rolled back', async () => {
    const transaction = spyOnTransaction('tx-layout-cap');
    const capSentence = `The plot would hold ${MAX_GENERATED_QUADRATS + 1} quadrats; the most allowed in one plot is ${MAX_GENERATED_QUADRATS}. Nothing was saved.`;
    vi.mocked(insertOrUpdate).mockResolvedValue({ outcome: WRITE_OUTCOME.WRITTEN, recordID: INSERTED_QUADRAT_ID } as never);
    vi.mocked(summarizeOverlapsIntroducedByQuadrats).mockRejectedValue(new QuadratGeometryValidationError(capSentence));

    const res = await POST(makeGridRequest('quadrats', { r1: quadratRow('Q1') }));

    const body = await res.json();
    console.log(`[bulkcrud layout over cap] ${res.status} ${JSON.stringify(body)}`);
    expect(res.status).toBe(HTTPResponses.INVALID_REQUEST);
    expect(body.code).toBe(INVALID_QUADRAT_GEOMETRY_CODE);
    expect(body.error).toBe(capSentence);
    expect(transaction.rollback).toHaveBeenCalledTimes(1);
    expect(transaction.rollback).toHaveBeenCalledWith('tx-layout-cap');
    expect(transaction.commit).not.toHaveBeenCalled();
  });
});
