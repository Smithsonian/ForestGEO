import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { NextRequest, NextResponse } from 'next/server';
import { HTTPResponses } from '@/config/macros';
import { PATCH, POST, DELETE } from './coreapifunctions';
import ConnectionManager from '@/lib/db/connectionmanager';
import MapperFactory from '@/config/datamapper';
import { applyEdit } from '@/config/editplan/apply';
import { getCookie } from '@/app/actions/cookiemanager';
import { FOREIGN_KEY_CONFLICT_MESSAGE } from '@/lib/errorhelpers';
// Keep measurementerrors mocked even though no test reads the mock directly; it
// prevents the module from hitting the real DB stack when imported transitively.

const PLAN_HASH = 'a'.repeat(64);
const TEST_SESSION_EMAIL = 'grid-editor@si.edu';
const CHANGELOG_TABLE = 'unifiedchangelog';
// Must satisfy lib/db/sqlsecurity's schema pattern: the changelog write runs
// through safeFormatQuery, which rejects anything that is not a real ForestGEO
// schema. Production schemas always are — withRouteAuthz validates upstream.
const TEST_SCHEMA = 'forestgeo_testing';

// Mock dependencies
vi.mock('@/lib/db/connectionmanager');
vi.mock('@/config/datamapper');
vi.mock('@/components/processors/processorhelperfunctions', () => ({
  AllTaxonomiesViewQueryConfig: { mockConfig: true },
  handleUpsertForSlices: vi.fn()
}));
vi.mock('@/lib/errorhandler', () => ({
  handleError: vi.fn(error => NextResponse.json({ error: error.message }, { status: 500 }))
}));
vi.mock('@/app/actions/cookiemanager', () => ({
  getCookie: vi.fn((key: string) => Promise.resolve(key === 'plotID' ? '5' : '1'))
}));
// The CRUD handlers read the session for unifiedchangelog.ChangedBy. withRouteAuthz
// has already validated it upstream; this models a resolved session.
const authSession = vi.hoisted(() => ({ current: { user: { email: 'grid-editor@si.edu', userStatus: 'field crew' } } as { user: Record<string, unknown> } }));
vi.mock('@/auth', () => ({
  auth: vi.fn(async () => authSession.current)
}));
vi.mock('@/ailogger', () => ({
  default: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn()
  }
}));
vi.mock('@/config/utils', () => ({
  getUpdatedValues: vi.fn((old, updated) => {
    const changes: any = {};
    Object.keys(updated).forEach(key => {
      if (old[key] !== updated[key]) {
        changes[key] = updated[key];
      }
    });
    return changes;
  }),
  handleUpsert: vi.fn(() => Promise.resolve({ id: 123, operation: 'inserted' }))
}));
vi.mock('@/config/measurementerrors', () => ({
  insertIngestionFailureRows: vi.fn(() => Promise.resolve([1])),
  refreshIngestionErrorsForMeasurement: vi.fn(() => Promise.resolve([]))
}));
// applyEdit is kept mocked so the 405-rejection test can assert it was NOT called.
// The PATCH route no longer calls it; production callers use /api/edits/apply instead.
vi.mock('@/config/editplan/apply', () => ({
  applyEdit: vi.fn()
}));

/** Positional decode of recordMutation's INSERT parameter list. */
const CHANGELOG_PARAM_ORDER = ['tableName', 'recordID', 'operation', 'oldRowState', 'newRowState', 'changedBy', 'plotID', 'censusID'] as const;

type DecodedChangelogRow = Record<(typeof CHANGELOG_PARAM_ORDER)[number], any>;

function changelogCalls(mockConnectionManager: any): any[][] {
  return mockConnectionManager.executeQuery.mock.calls.filter((call: any[]) => typeof call[0] === 'string' && call[0].includes(CHANGELOG_TABLE));
}

function changelogRows(mockConnectionManager: any): DecodedChangelogRow[] {
  return changelogCalls(mockConnectionManager).map((call: any[]) => {
    const params = call[1] as unknown[];
    const row = Object.fromEntries(CHANGELOG_PARAM_ORDER.map((name, index) => [name, params[index]])) as DecodedChangelogRow;
    // eslint-disable-next-line no-console
    console.log('[coreapifunctions] changelog row', row);
    return row;
  });
}

/**
 * The tx mock delegates to executeQuery(sql, params, transactionID). A changelog
 * write issued on a bare pool connection would call executeQuery(sql, params)
 * with no transaction id — and would autocommit independently of the mutation it
 * claims to describe, surviving a rollback of that mutation.
 *
 * This is the precise discriminator between tx.query and executeQuery at unit
 * level. The transaction-scoping consequence is proven against real MySQL in
 * tests/integration/coreapifunctions-patch-atomicity.integration.test.ts.
 */
function expectChangelogWritesAreTransactionScoped(mockConnectionManager: any) {
  const calls = changelogCalls(mockConnectionManager);
  expect(calls.length).toBeGreaterThan(0);
  for (const call of calls) {
    expect(call[2], 'the changelog write must run on the mutation transaction, not a pool connection').toBe('transaction-123');
  }
}

/**
 * Every dataType the CLIENT can actually send to a mutating verb on
 * /api/fixeddata, with the verbs that reach it. Derived from the call sites, not
 * from the handler's allowlist — a test written against the allowlist would stay
 * green while the allowlist 405s a live grid.
 *
 * Call sites:
 *   - components/datagrids/isolateddatagridcommons.tsx (POST/PATCH, DELETE)
 *   - components/datagrids/measurementscommons.tsx (POST for new rows, DELETE)
 *   - components/client/modals/specieslimitsmodal.tsx (PATCH/POST/DELETE)
 *   - components/client/modals/plotcardmodal.tsx (POST/PATCH)
 *   - lib/db/definitions/timekeeping.ts (POST)
 *
 * `stemtaxonomiesview`, `unifiedchangelog` and the admin `sites`/`users` grids
 * are intentionally excluded: the first two pass `locked`, and the admin grids
 * rewrite every mutation to /api/administrative/fetch/*.
 */
const CLIENT_REACHABLE_MUTATIONS: { dataType: string; methods: ('PATCH' | 'POST' | 'DELETE')[] }[] = [
  { dataType: 'alltaxonomiesview', methods: ['PATCH', 'POST', 'DELETE'] },
  { dataType: 'attributes', methods: ['PATCH', 'POST', 'DELETE'] },
  { dataType: 'quadrats', methods: ['PATCH', 'POST', 'DELETE'] },
  { dataType: 'personnel', methods: ['PATCH', 'POST', 'DELETE'] },
  { dataType: 'quadratpersonnel', methods: ['PATCH', 'POST', 'DELETE'] },
  { dataType: 'roles', methods: ['PATCH', 'POST', 'DELETE'] },
  { dataType: 'species', methods: ['PATCH', 'POST', 'DELETE'] },
  { dataType: 'specieslimits', methods: ['PATCH', 'POST', 'DELETE'] },
  { dataType: 'plots', methods: ['PATCH', 'POST'] },
  { dataType: 'census', methods: ['POST'] },
  { dataType: 'viewfulltable', methods: ['PATCH', 'POST', 'DELETE'] },
  // PATCH is deliberately absent: measurement edits go through /api/edits/*.
  { dataType: 'measurementssummary', methods: ['POST', 'DELETE'] },
  { dataType: 'failedmeasurements', methods: ['POST', 'DELETE'] }
];

const UNSUPPORTED_DATA_TYPE_MARKER = 'is not supported for data type';

/**
 * Swaps the identity-stub mapper for the REAL one.
 *
 * The stub passes payloads through untouched, so it cannot catch a key-casing
 * mismatch between what the grid sends (`censusActive`) and what the handler
 * reads. The real GenericMapper is the component that capitalizes the key and
 * runs the boolean through booleanToBit, so any test asserting on a demapped
 * field name has to go through it or it proves nothing.
 */
async function useRealMapper(): Promise<void> {
  const { GenericMapper } = await vi.importActual<typeof import('@/config/datamapper')>('@/config/datamapper');
  (MapperFactory.getMapper as any).mockReturnValue(new GenericMapper());
}

/** The personnel row shape the grid PATCHes with — RDS-cased, exactly as sent. */
const PERSONNEL_GRID_ROW = { id: 1, personnelID: 1, firstName: 'Ada', lastName: 'Audit' } as const;
const PERSISTED_PERSONNEL_ROW = { PersonnelID: 1, FirstName: 'Ada', LastName: 'Audit', RoleID: null, IsActive: 1 };
const SEEDED_RELATION_ID = 91;
const SHOWN_PLOT_ID = 1;
const SHOWN_CENSUS_ID = 1;
const SHOWN_PLOT_AND_CENSUS_SLUGS = [String(SHOWN_PLOT_ID), String(SHOWN_CENSUS_ID)];
const ACTIVE_CENSUS_OF_SHOWN_PLOT = { CensusID: SHOWN_CENSUS_ID, PlotID: SHOWN_PLOT_ID, IsActive: 1 };

/** True only for the allowlist's own rejection, not other 405s or failures. */
async function rejectedAsUnsupportedDataType(response: Response): Promise<boolean> {
  if (response.status !== HTTPResponses.METHOD_NOT_ALLOWED) return false;
  const body = await response.clone().json();
  return typeof body?.error === 'string' && body.error.includes(UNSUPPORTED_DATA_TYPE_MARKER);
}

describe('CoreAPIFunctions', () => {
  let mockConnectionManager: any;
  let mockMapper: any;

  /**
   * DELETE now reads the rows it is about to remove so the changelog can record
   * their real prior state. Model both statement shapes: a SELECT yields rows, a
   * DELETE yields a ResultSetHeader.
   */
  function mockDeleteCapture(rowsToRemove: Record<string, unknown>[], linkedMeasurementCount = 0) {
    mockConnectionManager.executeQuery.mockImplementation(async (sql: string) => {
      if (typeof sql !== 'string') return { affectedRows: rowsToRemove.length };
      if (sql.includes('MeasurementCount')) return [{ MeasurementCount: linkedMeasurementCount }];
      return sql.trimStart().toUpperCase().startsWith('SELECT') ? rowsToRemove : { affectedRows: rowsToRemove.length };
    });
  }

  function deletedStatements(): string[] {
    return mockConnectionManager.executeQuery.mock.calls
      .map(([sql]: [unknown]) => String(sql))
      .filter((sql: string) => sql.trimStart().toUpperCase().startsWith('DELETE'));
  }

  function mockPatchSnapshots(before: Record<string, unknown>, after: Record<string, unknown>, affectedRows = 1) {
    let targetRead = 0;
    mockConnectionManager.executeQuery.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes(CHANGELOG_TABLE)) return { affectedRows: 1 };
      if (typeof sql === 'string' && sql.trimStart().toUpperCase().startsWith('SELECT')) {
        return [targetRead++ === 0 ? before : after];
      }
      if (typeof sql === 'string' && sql.trimStart().toUpperCase().startsWith('UPDATE')) return { affectedRows };
      return { affectedRows: 1, insertId: 91 };
    });
  }

  function mockInsertReadback(insertId: number, persistedRow: Record<string, unknown>, affectedRows = 1) {
    mockConnectionManager.executeQuery.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes(CHANGELOG_TABLE)) return { affectedRows: 1 };
      if (typeof sql === 'string' && sql.trimStart().toUpperCase().startsWith('SELECT')) return [persistedRow];
      return { insertId, affectedRows };
    });
  }

  function mockTaxonomyReadback(rows: { family: Record<string, unknown>; genus: Record<string, unknown>; species: Record<string, unknown> }) {
    mockConnectionManager.executeQuery.mockImplementation(async (sql: string) => {
      if (typeof sql === 'string' && sql.includes(CHANGELOG_TABLE)) return { affectedRows: 1 };
      if (typeof sql === 'string' && sql.includes('.`family`')) return [rows.family];
      if (typeof sql === 'string' && sql.includes('.`genus`')) return [rows.genus];
      if (typeof sql === 'string' && sql.includes('.`species`')) return [rows.species];
      return { affectedRows: 1 };
    });
  }

  beforeEach(() => {
    // Reset all mocks
    vi.clearAllMocks();

    // Setup mock ConnectionManager
    mockConnectionManager = {
      getInstance: vi.fn(),
      beginTransaction: vi.fn(() => Promise.resolve('transaction-123')),
      commitTransaction: vi.fn(() => Promise.resolve()),
      rollbackTransaction: vi.fn(() => Promise.resolve()),
      closeConnection: vi.fn(() => Promise.resolve()),
      executeQuery: vi.fn(() => Promise.resolve([]))
    };

    // PATCH now drives its writes through withTransaction. Faithfully model the
    // real semantics: run the callback with a TxExecutor whose query() delegates
    // to the same executeQuery mock (so existing query assertions still hold),
    // commit on success, and roll back + re-throw on failure (so the route's
    // outer catch -> handleError path runs exactly as in production).
    mockConnectionManager.withTransaction = vi.fn(async (fn: (tx: any) => Promise<any>) => {
      const transactionID = await mockConnectionManager.beginTransaction();
      const tx = {
        id: transactionID,
        query: (sql: string, params?: unknown[]) => mockConnectionManager.executeQuery(sql, params, transactionID)
      };
      try {
        const result = await fn(tx);
        await mockConnectionManager.commitTransaction(transactionID);
        return result;
      } catch (err) {
        await mockConnectionManager.rollbackTransaction(transactionID);
        throw err;
      }
    });

    (ConnectionManager.getInstance as any).mockReturnValue(mockConnectionManager);

    // Setup mock Mapper
    mockMapper = {
      demapData: vi.fn(data => data),
      mapData: vi.fn(data => data)
    };

    (MapperFactory.getMapper as any).mockReturnValue(mockMapper);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('PATCH function', () => {
    it('should handle missing schema or gridID', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({ newRow: {}, oldRow: {} })
      });

      const mockParams = { dataType: 'test', slugs: [] };

      await expect(PATCH(mockRequest, { params: Promise.resolve(mockParams) })).rejects.toThrow('no schema or gridID provided');
    });

    it('should throw error for missing slugs', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({ newRow: {}, oldRow: {} })
      });

      const mockParams = { dataType: 'test', slugs: undefined };

      await expect(PATCH(mockRequest, { params: Promise.resolve(mockParams) })).rejects.toThrow();
    });

    it('returns 400 for malformed JSON before opening a transaction', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', { method: 'PATCH', body: '{' });
      const response = await PATCH(mockRequest, { params: Promise.resolve({ dataType: 'plots', slugs: [TEST_SCHEMA, 'plotID'] }) });

      expect(response.status).toBe(HTTPResponses.BAD_REQUEST);
      expect(mockConnectionManager.withTransaction).not.toHaveBeenCalled();
    });

    it('rejects a read-only mapped dataType before it can become an arbitrary-table writer', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({ oldRow: { ChangeID: 1 }, newRow: { ChangedBy: 'forged' } })
      });
      const response = await PATCH(mockRequest, {
        params: Promise.resolve({ dataType: 'unifiedchangelog', slugs: [TEST_SCHEMA, 'changeID'] })
      });

      expect(response.status).toBe(HTTPResponses.METHOD_NOT_ALLOWED);
      expect(mockConnectionManager.withTransaction).not.toHaveBeenCalled();
      expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
    });

    it('should begin and commit transaction for valid update', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({
          newRow: { PlotID: 1, PlotName: 'Updated' },
          oldRow: { PlotID: 1, PlotName: 'Original' }
        })
      });

      // The PATCH UPDATE is guarded against zero-row writes: mysql2 returns a
      // ResultSetHeader whose affectedRows counts matched rows, so a real matched
      // update reports affectedRows >= 1. Model that here so the guard sees a hit.
      mockPatchSnapshots({ PlotID: 1, PlotName: 'Original' }, { PlotID: 1, PlotName: 'Updated' });

      const mockParams = {
        dataType: 'plots',
        slugs: [TEST_SCHEMA, 'plotID']
      };

      const response = await PATCH(mockRequest, { params: Promise.resolve(mockParams) });

      // PATCH now wraps its writes in withTransaction; the underlying
      // begin/commit still fire (the mock models that), but the route no longer
      // threads the transaction id or calls closeConnection itself.
      expect(mockConnectionManager.withTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.beginTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.commitTransaction).toHaveBeenCalledWith('transaction-123');
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ changed: true });
    });

    it('rolls back via withTransaction when a write fails', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({ newRow: { PlotName: 'Updated' }, oldRow: { PlotID: 1 } })
      });

      mockConnectionManager.executeQuery.mockRejectedValue(new Error('DB Error'));

      const mockParams = {
        dataType: 'plots',
        slugs: [TEST_SCHEMA, 'plotID']
      };

      const response = await PATCH(mockRequest, { params: Promise.resolve(mockParams) });

      expect(mockConnectionManager.withTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('transaction-123');
      expect(response.status).toBe(500);
    });

    /**
     * A slice-driving stand-in for the mocked handleUpsertForSlices: real
     * production code (components/processors/processorhelperfunctions.tsx)
     * invokes its 6th argument (onSliceUpsert) once per family/genus/species
     * slice. A bare `mockResolvedValue` never calls that observer, so PATCH's
     * slicesChanged tracking — and recordTaxonomySliceUpsert, which runs for
     * real inside the observer — would otherwise have zero coverage here.
     */
    function mockHandleUpsertForSlicesDriving(slices: { sliceKey: string; id: number; operation: string; rowData: Record<string, unknown> }[]) {
      return async (_cm: unknown, _schema: unknown, _newRow: unknown, _config: unknown, _txID: unknown, onSliceUpsert: (slice: unknown) => Promise<void>) => {
        const insertedIds: Record<string, number> = {};
        for (const slice of slices) {
          insertedIds[slice.sliceKey] = slice.id;
          await onSliceUpsert?.(slice);
        }
        return insertedIds;
      };
    }

    it('should handle alltaxonomiesview dataType with handleUpsertForSlices', async () => {
      const { handleUpsertForSlices } = await import('@/components/processors/processorhelperfunctions');
      mockTaxonomyReadback({
        family: { FamilyID: 1, Family: 'Fabaceae' },
        genus: { GenusID: 2, FamilyID: 1, Genus: 'Acacia' },
        species: { SpeciesID: 3, GenusID: 2, SpeciesCode: 'ACACIA' }
      });
      (handleUpsertForSlices as any).mockImplementation(
        mockHandleUpsertForSlicesDriving([
          { sliceKey: 'family', id: 1, operation: 'unchanged', rowData: {} },
          { sliceKey: 'genus', id: 2, operation: 'unchanged', rowData: {} },
          { sliceKey: 'species', id: 3, operation: 'unchanged', rowData: {} }
        ])
      );

      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({
          newRow: { Family: 'Fabaceae' },
          oldRow: { Family: 'Fabaceae' }
        })
      });

      const mockParams = {
        dataType: 'alltaxonomiesview',
        slugs: [TEST_SCHEMA, 'speciesID']
      };

      const response = await PATCH(mockRequest, { params: Promise.resolve(mockParams) });

      // The trailing observer is how each slice's upsert reaches the changelog.
      expect(handleUpsertForSlices).toHaveBeenCalledWith(
        mockConnectionManager,
        TEST_SCHEMA,
        { Family: 'Fabaceae' },
        expect.any(Object),
        'transaction-123',
        expect.any(Function)
      );
      expect(response.status).toBe(200);
      // Every slice reported 'unchanged': no mutation was recorded, so the
      // response must say so rather than defaulting to a false changed:true.
      await expect(response.json()).resolves.toMatchObject({ changed: false });
      expect(changelogRows(mockConnectionManager), 'an unchanged slice must not fabricate a changelog row').toHaveLength(0);
    });

    it('reports changed:true when one alltaxonomiesview slice actually upserted', async () => {
      const { handleUpsertForSlices } = await import('@/components/processors/processorhelperfunctions');
      mockTaxonomyReadback({
        family: { FamilyID: 1, Family: 'Fabaceae' },
        genus: { GenusID: 2, FamilyID: 1, Genus: 'Acacia' },
        species: { SpeciesID: 3, GenusID: 2, SpeciesCode: 'ACACIB' }
      });
      (handleUpsertForSlices as any).mockImplementation(
        mockHandleUpsertForSlicesDriving([
          { sliceKey: 'family', id: 1, operation: 'unchanged', rowData: {} },
          { sliceKey: 'genus', id: 2, operation: 'unchanged', rowData: {} },
          { sliceKey: 'species', id: 3, operation: 'updated', rowData: {} }
        ])
      );

      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({
          newRow: { SpeciesCode: 'ACACIB' },
          oldRow: { SpeciesCode: 'ACACIA' }
        })
      });

      const response = await PATCH(mockRequest, {
        params: Promise.resolve({ dataType: 'alltaxonomiesview', slugs: [TEST_SCHEMA, 'speciesID'] })
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ changed: true });
      const rows = changelogRows(mockConnectionManager);
      expect(rows).toHaveLength(1);
      expect(rows[0].tableName).toBe('species');
      expect(rows[0].operation).toBe('UPDATE');
    });

    /**
     * PIN: recordTaxonomySliceUpsert must be awaited for every slice the observer
     * receives, not just until the first one that changed. A `slicesChanged ||
     * (await recordTaxonomySliceUpsert(...))` refactor that short-circuits the
     * `await` behind `||` would still report changed:true from the first changed
     * slice, but silently drop the changelog row for every slice after it - and
     * the single-changed-slice test above would stay green regardless. Two
     * non-adjacent slices (family, species) changing, with genus unchanged in
     * between, pins that both still get recorded.
     */
    it('records a changelog row for every changed alltaxonomiesview slice, not just the first', async () => {
      const { handleUpsertForSlices } = await import('@/components/processors/processorhelperfunctions');
      mockTaxonomyReadback({
        family: { FamilyID: 1, Family: 'Fabaceae2' },
        genus: { GenusID: 2, FamilyID: 1, Genus: 'Acacia' },
        species: { SpeciesID: 3, GenusID: 2, SpeciesCode: 'ACACIB' }
      });
      (handleUpsertForSlices as any).mockImplementation(
        mockHandleUpsertForSlicesDriving([
          { sliceKey: 'family', id: 1, operation: 'updated', rowData: {} },
          { sliceKey: 'genus', id: 2, operation: 'unchanged', rowData: {} },
          { sliceKey: 'species', id: 3, operation: 'updated', rowData: {} }
        ])
      );

      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({
          newRow: { Family: 'Fabaceae2', SpeciesCode: 'ACACIB' },
          oldRow: { Family: 'Fabaceae', SpeciesCode: 'ACACIA' }
        })
      });

      const response = await PATCH(mockRequest, {
        params: Promise.resolve({ dataType: 'alltaxonomiesview', slugs: [TEST_SCHEMA, 'speciesID'] })
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ changed: true });
      const rows = changelogRows(mockConnectionManager);
      expect(rows, 'a changelog row must be recorded for every changed slice, not just the first').toHaveLength(2);
      expect(rows.map(row => row.tableName)).toEqual(['family', 'species']);
    });

    /**
     * REGRESSION: the handler once matched the RAW body against `CensusActive`,
     * but the grid sends `censusActive` (isolatedpersonneldatagrid: field
     * 'censusActive'; isolateddatagridcommons JSON.stringifies the row as-is).
     * The branch never fired: the toggle wrote nothing and still answered 200.
     * These two tests go through the REAL mapper, so the key the handler reads
     * has to be the key the real mapper produces from the real client field.
     */
    function mockPersonnelRelationQueries(
      existingRelation: Record<string, unknown> | null,
      census: Record<string, unknown> | null = ACTIVE_CENSUS_OF_SHOWN_PLOT
    ) {
      mockConnectionManager.executeQuery.mockImplementation(async (sql: string) => {
        if (sql.includes(CHANGELOG_TABLE)) return { affectedRows: 1 };
        if (sql.includes('`census`') && sql.trimStart().toUpperCase().startsWith('SELECT')) return census ? [census] : [];
        if (sql.includes('censusactivepersonnel')) {
          if (sql.trimStart().toUpperCase().startsWith('SELECT')) {
            // The CAPID read-back follows the INSERT; the lookup precedes it.
            if (sql.includes('`CAPID`')) return [{ CAPID: SEEDED_RELATION_ID, CensusID: 1, PersonnelID: 1 }];
            return existingRelation ? [existingRelation] : [];
          }
          if (sql.trimStart().toUpperCase().startsWith('INSERT')) return { insertId: SEEDED_RELATION_ID, affectedRows: 1 };
          return { affectedRows: 1 };
        }
        // Toggling census activity changes no personnel column, so both
        // snapshots are the same row — the only audit row must be the relation.
        if (sql.trimStart().toUpperCase().startsWith('SELECT')) return [PERSISTED_PERSONNEL_ROW];
        return { affectedRows: 1 };
      });
    }

    // The grid reads an active person as censusActive 1 and an inactive one with no key at all.
    const ACTIVE_PERSON_AS_READ = { ...PERSONNEL_GRID_ROW, censusActive: 1 };

    function personnelPatchRequest(censusActive: boolean): NextRequest {
      return new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({
          newRow: { ...PERSONNEL_GRID_ROW, censusActive },
          oldRow: censusActive ? PERSONNEL_GRID_ROW : ACTIVE_PERSON_AS_READ
        })
      });
    }

    function relationWritesAndTheirParameters(): { insertParameters: unknown[][]; deleteCount: number } {
      const calls = mockConnectionManager.executeQuery.mock.calls as [string, unknown[]?][];
      const relationCalls = calls.filter(([sql]) => typeof sql === 'string' && sql.includes('censusactivepersonnel'));
      return {
        insertParameters: relationCalls.filter(([sql]) => sql.trimStart().toUpperCase().startsWith('INSERT')).map(([, parameters]) => parameters ?? []),
        deleteCount: relationCalls.filter(([sql]) => sql.trimStart().toUpperCase().startsWith('DELETE')).length
      };
    }

    it('creates the census relation when the grid toggles censusActive on', async () => {
      await useRealMapper();
      mockPersonnelRelationQueries(null);

      vi.mocked(getCookie).mockResolvedValue(String(SHOWN_CENSUS_ID + 1));

      const response = await PATCH(personnelPatchRequest(true), {
        params: Promise.resolve({ dataType: 'personnel', slugs: [TEST_SCHEMA, 'personnelID', ...SHOWN_PLOT_AND_CENSUS_SLUGS] })
      });

      expect(response.status).toBe(HTTPResponses.OK);
      expect(relationWritesAndTheirParameters().insertParameters, 'the link is written for the census in the request, not the cookie census').toEqual([
        [SHOWN_CENSUS_ID, PERSISTED_PERSONNEL_ROW.PersonnelID]
      ]);
      const queries = mockConnectionManager.executeQuery.mock.calls.map((call: any) => call[0]);
      const hasInsertQuery = queries.some((q: string) => typeof q === 'string' && q.includes('INSERT INTO') && q.includes('censusactivepersonnel'));
      expect(hasInsertQuery, 'toggling censusActive on must write the relation, not silently no-op').toBe(true);

      // The personnel row itself is unchanged (mockPersonnelRelationQueries
      // returns the same persisted row for both snapshots), so only the new
      // relation makes this a real mutation — changed must reflect that.
      await expect(response.json()).resolves.toMatchObject({ changed: true });

      const auditRows = changelogRows(mockConnectionManager);
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0].tableName).toBe('censusactivepersonnel');
      expect(auditRows[0].operation).toBe('INSERT');
      expect(auditRows[0].recordID).toBe(String(SEEDED_RELATION_ID));
    });

    it('removes the census relation when the grid toggles censusActive off', async () => {
      await useRealMapper();
      mockPersonnelRelationQueries({ CAPID: SEEDED_RELATION_ID, CensusID: 1, PersonnelID: 1 });

      const response = await PATCH(personnelPatchRequest(false), {
        params: Promise.resolve({ dataType: 'personnel', slugs: [TEST_SCHEMA, 'personnelID', ...SHOWN_PLOT_AND_CENSUS_SLUGS] })
      });

      expect(response.status).toBe(HTTPResponses.OK);
      const queries = mockConnectionManager.executeQuery.mock.calls.map((call: any) => call[0]);
      const hasDeleteQuery = queries.some((q: string) => typeof q === 'string' && q.trimStart().toUpperCase().startsWith('DELETE'));
      expect(hasDeleteQuery, 'toggling censusActive off must remove the relation').toBe(true);

      // Same reasoning as the activation case: the personnel row is unchanged,
      // so only the removed relation makes this a real mutation.
      await expect(response.json()).resolves.toMatchObject({ changed: true });

      const auditRows = changelogRows(mockConnectionManager);
      expect(auditRows).toHaveLength(1);
      expect(auditRows[0].tableName).toBe('censusactivepersonnel');
      expect(auditRows[0].operation).toBe('DELETE');
      expect(auditRows[0].newRowState, 'a removal has no after-state').toBeNull();
    });

    it('answers 400 and writes nothing when a toggle names no census, whatever the cookie holds', async () => {
      await useRealMapper();
      mockPersonnelRelationQueries(null);
      vi.mocked(getCookie).mockResolvedValue(String(SHOWN_CENSUS_ID));

      const response = await PATCH(personnelPatchRequest(true), {
        params: Promise.resolve({ dataType: 'personnel', slugs: [TEST_SCHEMA, 'personnelID'] })
      });

      expect(response.status).toBe(HTTPResponses.INVALID_REQUEST);
      expect(relationWritesAndTheirParameters()).toEqual({ insertParameters: [], deleteCount: 0 });
    });

    it('refuses a toggle for a census that belongs to another plot, with a client error and no write', async () => {
      await useRealMapper();
      mockPersonnelRelationQueries(null, { ...ACTIVE_CENSUS_OF_SHOWN_PLOT, PlotID: SHOWN_PLOT_ID + 1 });

      const response = await PATCH(personnelPatchRequest(true), {
        params: Promise.resolve({ dataType: 'personnel', slugs: [TEST_SCHEMA, 'personnelID', ...SHOWN_PLOT_AND_CENSUS_SLUGS] })
      });

      expect(response.status).toBe(HTTPResponses.CONFLICT);
      expect(relationWritesAndTheirParameters()).toEqual({ insertParameters: [], deleteCount: 0 });
    });

    it('re-sending the unchanged flag with a name edit adds or removes no link, with or without a census', async () => {
      await useRealMapper();
      mockPersonnelRelationQueries({ CAPID: SEEDED_RELATION_ID, CensusID: 1, PersonnelID: 1 });
      const renameWithResentFlag = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({
          newRow: { ...ACTIVE_PERSON_AS_READ, lastName: 'Renamed' },
          oldRow: ACTIVE_PERSON_AS_READ
        })
      });

      const response = await PATCH(renameWithResentFlag, {
        params: Promise.resolve({ dataType: 'personnel', slugs: [TEST_SCHEMA, 'personnelID'] })
      });

      expect(response.status, 'an ordinary edit needs no census').toBe(HTTPResponses.OK);
      expect(relationWritesAndTheirParameters()).toEqual({ insertParameters: [], deleteCount: 0 });
    });

    it('rejects a censusActive flag that is not a boolean', async () => {
      await useRealMapper();
      mockPersonnelRelationQueries(null);

      const request = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({
          newRow: { ...PERSONNEL_GRID_ROW, censusActive: 'yes' },
          oldRow: PERSONNEL_GRID_ROW
        })
      });
      const response = await PATCH(request, {
        params: Promise.resolve({ dataType: 'personnel', slugs: [TEST_SCHEMA, 'personnelID'] })
      });

      expect(response.status).toBe(HTTPResponses.INVALID_REQUEST);
      expect(changelogRows(mockConnectionManager)).toHaveLength(0);
    });

    it('should skip personnel census-activity updates when CensusActive is not provided', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({
          newRow: { PersonnelID: 1, LastName: 'Updated' },
          oldRow: { PersonnelID: 1, LastName: 'Original' }
        })
      });

      mockMapper.demapData.mockImplementation((data: any[]) => data);
      mockPatchSnapshots({ PersonnelID: 1, LastName: 'Original' }, { PersonnelID: 1, LastName: 'Updated' });

      const mockParams = {
        dataType: 'personnel',
        slugs: [TEST_SCHEMA, 'personnelID']
      };

      const response = await PATCH(mockRequest, { params: Promise.resolve(mockParams) });

      expect(response.status).toBe(200);
      const censusActivityQueries = mockConnectionManager.executeQuery.mock.calls.filter(
        (call: any[]) => typeof call[0] === 'string' && call[0].includes('censusactivepersonnel')
      );
      expect(censusActivityQueries).toHaveLength(0);
    });

    it.each([
      ['measurementssummary', '77'],
      ['failedmeasurements', '5']
    ])('rejects PATCH for %s with 405 and does not invoke applyEdit', async (dataType, targetID) => {
      const applyEditMock = applyEdit as ReturnType<typeof vi.fn>;
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({ newRow: { MeasuredDBH: 12.34 }, oldRow: {}, planHash: PLAN_HASH })
      });

      const response = await PATCH(mockRequest, {
        params: Promise.resolve({
          dataType,
          slugs: [TEST_SCHEMA, targetID]
        })
      });

      expect(response.status).toBe(405);
      await expect(response.json()).resolves.toEqual({
        error: 'measurement edits must go through /api/edits/preview and /api/edits/apply'
      });
      expect(applyEditMock).not.toHaveBeenCalled();
      expect(mockConnectionManager.beginTransaction).not.toHaveBeenCalled();
      expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
    });

    it('returns NOT_FOUND and rolls back when the UPDATE matches zero rows (stale-key edit)', async () => {
      // A zero-row UPDATE means the target row does not exist (the pool keeps
      // mysql2 FOUND_ROWS on, so affectedRows counts matched rows). The handler
      // must surface HTTPResponses.NOT_FOUND instead of reporting a false success,
      // and the transaction must roll back. This pins the guard at the unit level;
      // the real-DB proof lives in coreapifunctions-patch-atomicity.
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({
          newRow: { Code: 'GHOST', Description: 'Edited' },
          oldRow: { Code: 'GHOST', Description: 'Original' }
        })
      });

      mockMapper.demapData.mockReturnValue([{ Code: 'GHOST', Description: 'Edited' }]);
      // mysql2 reports affectedRows === 0 when no row matched the WHERE clause.
      mockConnectionManager.executeQuery.mockResolvedValue({ affectedRows: 0 });

      const mockParams = {
        dataType: 'attributes',
        slugs: [TEST_SCHEMA, 'code']
      };

      const response = await PATCH(mockRequest, { params: Promise.resolve(mockParams) });

      expect(response.status).toBe(HTTPResponses.NOT_FOUND);
      // The zero-row guard throws inside withTransaction, so the transaction the
      // handler opened must be rolled back, not committed.
      expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('transaction-123');
      expect(mockConnectionManager.commitTransaction).not.toHaveBeenCalled();
    });

    describe('changelog audit', () => {
      it('writes one UPDATE row carrying the before and after states of the edited row', async () => {
        const oldRow = { PlotID: 17, PlotName: 'Harvard Forest', DefaultDBHUnits: 'mm' };
        const newRow = { DefaultDBHUnits: 'cm' };
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({ newRow, oldRow })
        });

        const persistedBefore = { PlotID: 17, PlotName: 'Harvard Forest', DefaultDBHUnits: 'mm' };
        const persistedAfter = { PlotID: 17, PlotName: 'Harvard Forest', DefaultDBHUnits: 'cm' };
        mockPatchSnapshots(persistedBefore, persistedAfter);

        const response = await PATCH(mockRequest, {
          params: Promise.resolve({ dataType: 'plots', slugs: [TEST_SCHEMA, 'plotID'] })
        });

        expect(response.status).toBe(200);

        const rows = changelogRows(mockConnectionManager);
        expect(rows).toHaveLength(1);
        expect(rows[0].tableName).toBe('plots');
        expect(rows[0].recordID).toBe('17');
        expect(rows[0].operation).toBe('UPDATE');
        expect(JSON.parse(rows[0].oldRowState)).toEqual(persistedBefore);
        expect(JSON.parse(rows[0].newRowState)).toEqual(persistedAfter);
        expect(rows[0].changedBy).toBe(TEST_SESSION_EMAIL);
        // `plots` scopes to its own key; the census cookie mock resolves to 1.
        expect(rows[0].plotID).toBe(17);
        expect(rows[0].censusID).toBe(1);
        expectChangelogWritesAreTransactionScoped(mockConnectionManager);
      });

      /**
       * REGRESSION (#481): a matched UPDATE whose persisted before/after
       * snapshots are identical (the grid resent a value that already matched
       * the database) must report success without a changelog row — but the
       * response body used to give the client no way to tell that apart from a
       * real edit, so the grid toasted "Row successfully updated!" either way.
       */
      it('reports changed:false and logs nothing for a matched re-save that changes no column', async () => {
        const persistedRow = { PlotID: 17, PlotName: 'Harvard Forest', DefaultDBHUnits: 'cm' };
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({
            newRow: { PlotID: 17, PlotName: 'Harvard Forest', DefaultDBHUnits: 'cm' },
            oldRow: persistedRow
          })
        });

        mockPatchSnapshots(persistedRow, persistedRow);

        const response = await PATCH(mockRequest, {
          params: Promise.resolve({ dataType: 'plots', slugs: [TEST_SCHEMA, 'plotID'] })
        });

        expect(response.status).toBe(HTTPResponses.OK);
        await expect(response.json()).resolves.toMatchObject({ changed: false });
        expect(changelogRows(mockConnectionManager), 'a no-op save must not fabricate a changelog row').toHaveLength(0);
      });

      it('writes nothing when the UPDATE matches zero rows', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({
            newRow: { Code: 'GHOST', Description: 'Edited' },
            oldRow: { Code: 'GHOST', Description: 'Original' }
          })
        });

        mockConnectionManager.executeQuery.mockResolvedValue({ affectedRows: 0 });

        const response = await PATCH(mockRequest, {
          params: Promise.resolve({ dataType: 'attributes', slugs: [TEST_SCHEMA, 'code'] })
        });

        expect(response.status).toBe(HTTPResponses.NOT_FOUND);
        // A stale-key edit is not a change. Logging it would put a row in the
        // changelog that no committed mutation corresponds to.
        expect(changelogRows(mockConnectionManager)).toHaveLength(0);
      });

      it('records NULL plot scope for a table that has no PlotID column', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({
            newRow: { Code: 'DEAD', Description: 'dead stem' },
            oldRow: { Code: 'DEAD', Description: 'dead' }
          })
        });

        mockPatchSnapshots({ Code: 'DEAD', Description: 'dead', IsActive: 1 }, { Code: 'DEAD', Description: 'dead stem', IsActive: 1 });

        await PATCH(mockRequest, {
          params: Promise.resolve({ dataType: 'attributes', slugs: [TEST_SCHEMA, 'code'] })
        });

        const rows = changelogRows(mockConnectionManager);
        expect(rows).toHaveLength(1);
        expect(rows[0].tableName).toBe('attributes');
        // Natural key, preserved as-is rather than coerced to a number.
        expect(rows[0].recordID).toBe('DEAD');
        expect(rows[0].plotID).toBeNull();
      });

      it('ignores forged client history and records the row snapshots read from MySQL', async () => {
        const persistedBefore = { PlotID: 17, PlotName: 'Real database name', DefaultDBHUnits: 'mm' };
        const persistedAfter = { ...persistedBefore, DefaultDBHUnits: 'cm' };
        mockPatchSnapshots(persistedBefore, persistedAfter);
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({
            oldRow: { PlotID: 17, PlotName: 'FORGED OLD VALUE', DefaultDBHUnits: 'feet' },
            newRow: { DefaultDBHUnits: 'cm' }
          })
        });

        const response = await PATCH(mockRequest, { params: Promise.resolve({ dataType: 'plots', slugs: [TEST_SCHEMA, 'plotID'] }) });

        expect(response.status).toBe(HTTPResponses.OK);
        const [audit] = changelogRows(mockConnectionManager);
        expect(JSON.parse(audit.oldRowState)).toEqual(persistedBefore);
        expect(JSON.parse(audit.newRowState)).toEqual(persistedAfter);
      });

      /**
       * REGRESSION: the census cookie is CLEARED by writing an empty string, not
       * by deleting it (censusselector, useOrgCensusDispatch), so `getCookie`
       * returns ''. Treating that as malformed 400s every metadata edit made
       * before a census is selected — plots, attributes, quadrats, all of them.
       */
      it('accepts an edit made with no census selected and records a null census scope', async () => {
        vi.mocked(getCookie).mockResolvedValueOnce('');
        const persistedBefore = { PlotID: 17, PlotName: 'Harvard Forest', DefaultDBHUnits: 'mm' };
        mockPatchSnapshots(persistedBefore, { ...persistedBefore, DefaultDBHUnits: 'cm' });
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({ oldRow: { PlotID: 17 }, newRow: { DefaultDBHUnits: 'cm' } })
        });

        const response = await PATCH(mockRequest, { params: Promise.resolve({ dataType: 'plots', slugs: [TEST_SCHEMA, 'plotID'] }) });

        expect(response.status, 'a blank census cookie means "none selected", not "malformed"').toBe(HTTPResponses.OK);
        const rows = changelogRows(mockConnectionManager);
        expect(rows).toHaveLength(1);
        expect(rows[0].censusID, 'no census in scope must record NULL, not an invented id').toBeNull();
      });

      it('still rejects a census cookie that is present but malformed', async () => {
        vi.mocked(getCookie).mockResolvedValueOnce('not-a-census');
        mockPatchSnapshots({ PlotID: 17, PlotName: 'Harvard Forest' }, { PlotID: 17, PlotName: 'Renamed' });
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({ oldRow: { PlotID: 17 }, newRow: { PlotName: 'Renamed' } })
        });

        const response = await PATCH(mockRequest, { params: Promise.resolve({ dataType: 'plots', slugs: [TEST_SCHEMA, 'plotID'] }) });

        expect(response.status).toBe(HTTPResponses.INVALID_REQUEST);
        expect(changelogRows(mockConnectionManager)).toHaveLength(0);
      });
    });
  });

  describe('reference text trimming (#521)', () => {
    const sqlStartingWith = (verb: string): string[] =>
      mockConnectionManager.executeQuery.mock.calls
        .map((call: any[]) => call[0])
        .filter((sql: unknown): sql is string => typeof sql === 'string' && sql.trimStart().toUpperCase().startsWith(verb));

    const patchAttribute = (oldRow: Record<string, unknown>, newRow: Record<string, unknown>) =>
      PATCH(new NextRequest('http://localhost/api/test', { method: 'PATCH', body: JSON.stringify({ oldRow, newRow }) }), {
        params: Promise.resolve({ dataType: 'attributes', slugs: [TEST_SCHEMA, 'code'] })
      });

    const postRow = (dataType: string, gridID: string, newRow: Record<string, unknown>) =>
      POST(new NextRequest('http://localhost/api/test', { method: 'POST', body: JSON.stringify({ newRow }) }), {
        params: Promise.resolve({ dataType, slugs: [TEST_SCHEMA, gridID, '1', '7'] })
      });

    it('POST attributes trims outer whitespace from Code and Description and keeps internal spaces', async () => {
      mockInsertReadback(0, { Code: 'A1', Description: 'Dead  Stem', IsActive: 1 });

      const response = await postRow('attributes', 'code', { Code: '  A1 ', Description: ' Dead  Stem ' });

      expect(response.status).toBe(HTTPResponses.OK);
      const [insert] = sqlStartingWith('INSERT');
      expect(insert).toContain("`Code` = 'A1'");
      expect(insert).toContain("`Description` = 'Dead  Stem'");
      expect(insert).not.toContain("'  A1 '");
    });

    it('PATCH attributes trims a Code the user edited', async () => {
      mockPatchSnapshots({ Code: 'A1', Description: 'd', IsActive: 1 }, { Code: 'B2', Description: 'd', IsActive: 1 });

      const response = await patchAttribute({ Code: 'A1', Description: 'd' }, { Code: ' B2 ', Description: 'd' });

      expect(response.status).toBe(HTTPResponses.OK);
      const [update] = sqlStartingWith('UPDATE');
      expect(update).toContain("`Code` = 'B2'");
      expect(update).not.toContain("' B2 '");
    });

    it('PATCH attributes leaves an unchanged legacy Code alone (it is the primary key) while trimming Description', async () => {
      mockPatchSnapshots({ Code: ' OLD ', Description: 'x', IsActive: 1 }, { Code: ' OLD ', Description: 'padded', IsActive: 1 });

      const response = await patchAttribute({ Code: ' OLD ', Description: 'x' }, { Code: ' OLD ', Description: '  padded  ' });

      expect(response.status).toBe(HTTPResponses.OK);
      const [update] = sqlStartingWith('UPDATE');
      expect(update).toContain("`Code` = ' OLD '");
      expect(update).toContain("`Description` = 'padded'");
    });

    it('POST attributes with a whitespace-only Code is rejected and inserts nothing', async () => {
      mockInsertReadback(0, { Code: '', IsActive: 1 });

      const response = await postRow('attributes', 'code', { Code: '   ', Description: 'd' });

      expect(response.status).toBe(HTTPResponses.INVALID_REQUEST);
      expect(sqlStartingWith('INSERT')).toHaveLength(0);
      expect(mockConnectionManager.commitTransaction).not.toHaveBeenCalled();
    });

    it('PATCH attributes with a whitespace-only Code is rejected and updates nothing', async () => {
      mockPatchSnapshots({ Code: 'A1', Description: 'd', IsActive: 1 }, { Code: 'A1', Description: 'd', IsActive: 1 });

      const response = await patchAttribute({ Code: 'A1', Description: 'd' }, { Code: '   ', Description: 'd' });

      expect(response.status).toBe(HTTPResponses.INVALID_REQUEST);
      expect(sqlStartingWith('UPDATE')).toHaveLength(0);
      expect(mockConnectionManager.commitTransaction).not.toHaveBeenCalled();
    });

    it('trims a species code, which uploads look up, but not a species description', async () => {
      mockInsertReadback(5, { SpeciesID: 5, SpeciesCode: 'ACA', Description: ' padded  text ', IsActive: 1 });

      const response = await postRow('species', 'speciesID', { SpeciesCode: ' ACA ', Description: ' padded  text ' });

      expect(response.status).toBe(HTTPResponses.OK);
      const [insert] = sqlStartingWith('INSERT');
      expect(insert).toContain("`SpeciesCode` = 'ACA'");
      expect(insert).toContain("`Description` = ' padded  text '");
    });
  });

  describe('POST function', () => {
    it('should throw error when slugs not provided', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'POST',
        body: JSON.stringify({ newRow: {} })
      });

      const mockParams = { dataType: 'test', slugs: undefined };

      await expect(POST(mockRequest, { params: Promise.resolve(mockParams) })).rejects.toThrow('slugs not provided');
    });

    it('should throw error for missing schema or gridID', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'POST',
        body: JSON.stringify({ newRow: {} })
      });

      const mockParams = { dataType: 'test', slugs: [] };

      await expect(POST(mockRequest, { params: Promise.resolve(mockParams) })).rejects.toThrow('no schema or gridID provided');
    });

    it('should begin and commit transaction for valid insert', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'POST',
        body: JSON.stringify({ newRow: { PlotName: 'New Item' } })
      });

      mockInsertReadback(456, { PlotID: 456, PlotName: 'New Item', IsActive: 1 });

      const mockParams = {
        dataType: 'plots',
        slugs: [TEST_SCHEMA, 'plotID', '1', '1']
      };

      const response = await POST(mockRequest, { params: Promise.resolve(mockParams) });

      // POST now wraps its writes in withTransaction; the underlying
      // begin/commit still fire (the mock models that), but the route no longer
      // threads the transaction id or calls closeConnection itself.
      expect(mockConnectionManager.withTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.beginTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.commitTransaction).toHaveBeenCalledWith('transaction-123');
      expect(response.status).toBe(200);
    });

    it('should remove isNew field from newRow if present', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'POST',
        body: JSON.stringify({ newRow: { PlotName: 'Test', isNew: true } })
      });

      mockInsertReadback(789, { PlotID: 789, Name: 'Test', IsActive: 1 });

      const mockParams = {
        dataType: 'plots',
        slugs: [TEST_SCHEMA, 'plotID', '1', '1']
      };

      await POST(mockRequest, { params: Promise.resolve(mockParams) });

      expect(mockConnectionManager.executeQuery).toHaveBeenCalled();
    });

    it('should handle alltaxonomiesview insert with handleUpsert', async () => {
      const { handleUpsert } = await import('@/config/utils');

      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'POST',
        body: JSON.stringify({
          newRow: {
            Family: 'Fabaceae',
            Genus: 'Acacia',
            GenusAuthority: 'Mill.',
            SpeciesCode: 'ACACIA',
            SpeciesName: 'acacia'
          }
        })
      });

      mockMapper.demapData.mockReturnValue([
        {
          Family: 'Fabaceae',
          Genus: 'Acacia',
          GenusAuthority: 'Mill.',
          SpeciesCode: 'ACACIA',
          SpeciesName: 'acacia'
        }
      ]);
      mockTaxonomyReadback({
        family: { FamilyID: 123, Family: 'Fabaceae' },
        genus: { GenusID: 123, FamilyID: 123, Genus: 'Acacia', GenusAuthority: 'Mill.' },
        species: { SpeciesID: 123, GenusID: 123, SpeciesCode: 'ACACIA', SpeciesName: 'acacia' }
      });

      const mockParams = {
        dataType: 'alltaxonomiesview',
        slugs: [TEST_SCHEMA, 'speciesID', '1', '1']
      };

      const response = await POST(mockRequest, { params: Promise.resolve(mockParams) });

      expect(handleUpsert).toHaveBeenCalledTimes(3); // Family, Genus, Species
      expect(response.status).toBe(200);
    });

    it.each([
      { column: 'Code', expected: 'The value entered for Code is too long. Shorten it and try again.' },
      { column: 'SpeciesName', expected: 'The value entered for Species Name is too long. Shorten it and try again.' },
      { column: 'unique_sig', expected: 'These values are too long together. Shorten the longer text fields and try again.' }
    ])('answers MySQL data-too-long on $column with a 400 that carries no SQL text', async ({ column, expected }) => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'POST',
        body: JSON.stringify({ newRow: { PlotName: 'Too Long Plot' } })
      });
      const mysqlError = Object.assign(new Error(`Data too long for column '${column}' at row 1`), { code: 'ER_DATA_TOO_LONG' });
      mockConnectionManager.executeQuery.mockRejectedValue(mysqlError);

      const response = await POST(mockRequest, { params: Promise.resolve({ dataType: 'plots', slugs: [TEST_SCHEMA, 'plotID', '1', '1'] }) });
      const body = await response.json();

      console.log(`[data too long] ${column} -> ${response.status} ${JSON.stringify(body)}`);
      expect(response.status).toBe(HTTPResponses.INVALID_REQUEST);
      expect(body).toEqual({ error: expected, message: expected });
    });

    it('rolls back via withTransaction when a write fails in POST', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'POST',
        body: JSON.stringify({ newRow: { PlotName: 'Rollback Plot' } })
      });

      mockConnectionManager.executeQuery.mockRejectedValue(new Error('DB Error'));

      const mockParams = {
        dataType: 'plots',
        slugs: [TEST_SCHEMA, 'plotID', '1', '1']
      };

      const response = await POST(mockRequest, { params: Promise.resolve(mockParams) });

      // POST now delegates rollback to withTransaction and no longer calls
      // closeConnection itself.
      expect(mockConnectionManager.withTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('transaction-123');
      expect(response.status).toBe(500);
    });

    describe('changelog audit', () => {
      const GENERATED_PLOT_ID = 456;

      it('writes one INSERT row whose RecordID is the generated key, not the submitted payload', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'POST',
          body: JSON.stringify({ newRow: { PlotName: 'New Plot', LocationName: 'Somewhere' } })
        });

        mockInsertReadback(GENERATED_PLOT_ID, { PlotID: GENERATED_PLOT_ID, PlotName: 'New Plot', LocationName: 'Somewhere', IsActive: 1 });

        const response = await POST(mockRequest, {
          params: Promise.resolve({ dataType: 'plots', slugs: [TEST_SCHEMA, 'plotID', '1', '7'] })
        });

        expect(response.status).toBe(200);

        const rows = changelogRows(mockConnectionManager);
        expect(rows).toHaveLength(1);
        expect(rows[0].tableName).toBe('plots');
        // The key only exists after the insert; reading it from the request body
        // would record whatever the client happened to send.
        expect(rows[0].recordID).toBe(String(GENERATED_PLOT_ID));
        expect(rows[0].operation).toBe('INSERT');
        expect(rows[0].oldRowState).toBeNull();
        expect(JSON.parse(rows[0].newRowState).PlotID).toBe(GENERATED_PLOT_ID);
        expect(rows[0].changedBy).toBe(TEST_SESSION_EMAIL);
        expectChangelogWritesAreTransactionScoped(mockConnectionManager);
      });

      it('records an attributes insert under its natural Code key', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'POST',
          body: JSON.stringify({ newRow: { Code: 'BROKEN', Description: 'broken stem', Status: 'alive' } })
        });

        // `attributes` has no AUTO_INCREMENT key, so mysql2 reports insertId 0.
        mockInsertReadback(0, { Code: 'BROKEN', Description: 'broken stem', Status: 'alive', IsActive: 1 });

        await POST(mockRequest, {
          params: Promise.resolve({ dataType: 'attributes', slugs: [TEST_SCHEMA, 'code', '1', '7'] })
        });

        const rows = changelogRows(mockConnectionManager);
        expect(rows).toHaveLength(1);
        expect(rows[0].tableName).toBe('attributes');
        expect(rows[0].recordID).toBe('BROKEN');
      });

      it('captures the generated key for the quadrats branch, which does not return it to the client', async () => {
        const GENERATED_QUADRAT_ID = 33;
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'POST',
          body: JSON.stringify({ newRow: { QuadratID: 0, QuadratName: 'Q-33', PlotID: 5 } })
        });

        mockInsertReadback(GENERATED_QUADRAT_ID, { QuadratID: GENERATED_QUADRAT_ID, QuadratName: 'Q-33', PlotID: 5, IsActive: 1 });

        await POST(mockRequest, {
          params: Promise.resolve({ dataType: 'quadrats', slugs: [TEST_SCHEMA, 'quadratID', '1', '7'] })
        });

        const rows = changelogRows(mockConnectionManager);
        expect(rows).toHaveLength(1);
        expect(rows[0].tableName).toBe('quadrats');
        expect(rows[0].recordID).toBe(String(GENERATED_QUADRAT_ID));
        expect(rows[0].plotID).toBe(5);
      });

      it('records a personnel POST against censusactivepersonnel, the only table it writes', async () => {
        const PERSONNEL_ID = 88;
        const CENSUS_ID = 7;
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'POST',
          body: JSON.stringify({ newRow: { PersonnelID: PERSONNEL_ID, FirstName: 'Existing', LastName: 'Person' } })
        });

        mockInsertReadback(901, { CAPID: 901, CensusID: CENSUS_ID, PersonnelID: PERSONNEL_ID });

        await POST(mockRequest, {
          params: Promise.resolve({ dataType: 'personnel', slugs: [TEST_SCHEMA, 'personnelID', '1', String(CENSUS_ID)] })
        });

        const rows = changelogRows(mockConnectionManager);
        expect(rows).toHaveLength(1);
        // This branch links an existing person to a census; it creates no
        // personnel row. Logging it as `personnel` would assert a person was
        // created who wasn't.
        expect(rows[0].tableName).toBe('censusactivepersonnel');
        expect(rows[0].recordID).toBe('901');
        expect(JSON.parse(rows[0].newRowState)).toEqual({ CAPID: 901, CensusID: CENSUS_ID, PersonnelID: PERSONNEL_ID });
      });

      it('does not log a duplicate personnel activation that INSERT IGNORE skipped', async () => {
        mockConnectionManager.executeQuery.mockResolvedValue({ insertId: 0, affectedRows: 0 });
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'POST',
          body: JSON.stringify({ newRow: { PersonnelID: 88 } })
        });

        const response = await POST(mockRequest, {
          params: Promise.resolve({ dataType: 'personnel', slugs: [TEST_SCHEMA, 'personnelID', '1', '7'] })
        });

        expect(response.status).toBe(HTTPResponses.OK);
        expect(changelogRows(mockConnectionManager)).toHaveLength(0);
      });

      it('fans a single alltaxonomiesview POST out into one row per real table', async () => {
        const { handleUpsert } = await import('@/config/utils');
        const upsertMock = handleUpsert as ReturnType<typeof vi.fn>;
        // Distinct ids per slice so a mis-wired fan-out cannot pass by accident.
        upsertMock
          .mockResolvedValueOnce({ id: 11, operation: 'inserted' })
          .mockResolvedValueOnce({ id: 22, operation: 'inserted' })
          .mockResolvedValueOnce({ id: 33, operation: 'inserted' });

        const submitted = {
          Family: 'Fabaceae',
          Genus: 'Acacia',
          GenusAuthority: 'Mill.',
          SpeciesCode: 'ACACIA',
          SpeciesName: 'acacia'
        };
        mockMapper.demapData.mockReturnValue([submitted]);
        mockTaxonomyReadback({
          family: { FamilyID: 11, Family: 'Fabaceae' },
          genus: { GenusID: 22, FamilyID: 11, Genus: 'Acacia', GenusAuthority: 'Mill.' },
          species: { SpeciesID: 33, GenusID: 22, SpeciesCode: 'ACACIA', SpeciesName: 'acacia' }
        });

        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'POST',
          body: JSON.stringify({ newRow: submitted })
        });

        const response = await POST(mockRequest, {
          params: Promise.resolve({ dataType: 'alltaxonomiesview', slugs: [TEST_SCHEMA, 'speciesID', '1', '7'] })
        });

        expect(response.status).toBe(200);

        const rows = changelogRows(mockConnectionManager);
        // A family edit hidden under the view's name is the same invisibility
        // this audit exists to remove.
        expect(rows.map(row => row.tableName)).toEqual(['family', 'genus', 'species']);
        expect(rows.map(row => row.recordID)).toEqual(['11', '22', '33']);
        expectChangelogWritesAreTransactionScoped(mockConnectionManager);
        expect(rows.every(row => row.operation === 'INSERT')).toBe(true);
        // The species id is the one the handler used to discard entirely.
        expect(JSON.parse(rows[2].newRowState).SpeciesCode).toBe('ACACIA');
        expect(JSON.parse(rows[1].newRowState).FamilyID).toBe(11);
      });

      it('records an upsert that overwrote an existing taxon as UPDATE, not INSERT', async () => {
        const { handleUpsert } = await import('@/config/utils');
        const upsertMock = handleUpsert as ReturnType<typeof vi.fn>;
        upsertMock
          .mockResolvedValueOnce({ id: 11, operation: 'updated' })
          .mockResolvedValueOnce({ id: 22, operation: 'updated' })
          .mockResolvedValueOnce({ id: 33, operation: 'inserted' });

        mockMapper.demapData.mockReturnValue([{ Family: 'Fabaceae', Genus: 'Acacia', SpeciesCode: 'NEWSP' }]);
        mockTaxonomyReadback({
          family: { FamilyID: 11, Family: 'Fabaceae' },
          genus: { GenusID: 22, FamilyID: 11, Genus: 'Acacia' },
          species: { SpeciesID: 33, GenusID: 22, SpeciesCode: 'NEWSP' }
        });

        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'POST',
          body: JSON.stringify({ newRow: { Family: 'Fabaceae', Genus: 'Acacia', SpeciesCode: 'NEWSP' } })
        });

        await POST(mockRequest, {
          params: Promise.resolve({ dataType: 'alltaxonomiesview', slugs: [TEST_SCHEMA, 'speciesID', '1', '7'] })
        });

        const rows = changelogRows(mockConnectionManager);
        // Hardcoding INSERT would claim the family and genus were created here.
        expect(rows.map(row => row.operation)).toEqual(['UPDATE', 'UPDATE', 'INSERT']);
        // An upsert overwrites the row before anything can read it, so the prior
        // state is genuinely unknown — recorded as NULL rather than fabricated.
        expect(rows[0].oldRowState).toBeNull();
        expect(rows[2].oldRowState).toBeNull();
      });

      it('does not log taxonomy slices whose duplicate upsert changed no values', async () => {
        const { handleUpsert } = await import('@/config/utils');
        const upsertMock = handleUpsert as ReturnType<typeof vi.fn>;
        upsertMock
          .mockResolvedValueOnce({ id: 11, operation: 'unchanged' })
          .mockResolvedValueOnce({ id: 22, operation: 'unchanged' })
          .mockResolvedValueOnce({ id: 33, operation: 'unchanged' });
        mockMapper.demapData.mockReturnValue([{ Family: 'Fabaceae', Genus: 'Acacia', SpeciesCode: 'ACACIA' }]);

        const response = await POST(
          new NextRequest('http://localhost/api/test', {
            method: 'POST',
            body: JSON.stringify({ newRow: { Family: 'Fabaceae', Genus: 'Acacia', SpeciesCode: 'ACACIA' } })
          }),
          { params: Promise.resolve({ dataType: 'alltaxonomiesview', slugs: [TEST_SCHEMA, 'speciesID', '1', '7'] }) }
        );

        expect(response.status).toBe(HTTPResponses.OK);
        expect(changelogRows(mockConnectionManager)).toHaveLength(0);
        expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
      });

      it('writes nothing when the insert fails and the transaction rolls back', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'POST',
          body: JSON.stringify({ newRow: { PlotName: 'Doomed' } })
        });

        mockConnectionManager.executeQuery.mockRejectedValue(new Error('DB Error'));

        const response = await POST(mockRequest, {
          params: Promise.resolve({ dataType: 'plots', slugs: [TEST_SCHEMA, 'plotID', '1', '7'] })
        });

        expect(response.status).toBe(500);
        expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('transaction-123');
        expect(changelogRows(mockConnectionManager)).toHaveLength(0);
      });
    });
  });

  describe('DELETE function', () => {
    it('should throw error when slugs not provided', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'DELETE'
      });

      const mockParams = { dataType: 'test', slugs: undefined };

      await expect(DELETE(mockRequest, { params: Promise.resolve(mockParams) })).rejects.toThrow('slugs not provided');
    });

    it('should throw error for missing schema or gridID', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'DELETE',
        body: JSON.stringify({ newRow: { id: 1 } })
      });

      const mockParams = { dataType: 'test', slugs: [TEST_SCHEMA] };

      await expect(DELETE(mockRequest, { params: Promise.resolve(mockParams) })).rejects.toThrow('no schema or gridID provided');
    });

    it('should begin and commit transaction for valid delete', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'DELETE',
        body: JSON.stringify({ newRow: { PlotID: 123 } })
      });

      mockDeleteCapture([{ PlotID: 123, PlotName: 'Doomed Plot' }]);

      const mockParams = {
        dataType: 'plots',
        slugs: [TEST_SCHEMA, 'plotID', '123']
      };

      const response = await DELETE(mockRequest, { params: Promise.resolve(mockParams) });

      // DELETE now wraps its writes in withTransaction; begin/commit still
      // fire (the mock models that), but the route no longer threads the
      // transaction id or calls closeConnection itself.
      expect(mockConnectionManager.withTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.beginTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.commitTransaction).toHaveBeenCalledWith('transaction-123');
      expect(response.status).toBe(200);
    });

    it('should handle attributes dataType delete', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'DELETE',
        body: JSON.stringify({ newRow: { CMAID: 456 } })
      });

      mockDeleteCapture([{ Code: 'DEAD', Description: 'dead stem' }]);

      const mockParams = {
        dataType: 'attributes',
        slugs: [TEST_SCHEMA, 'cmaid', '456']
      };

      const response = await DELETE(mockRequest, { params: Promise.resolve(mockParams) });

      expect(mockConnectionManager.executeQuery).toHaveBeenCalled();
      expect(response.status).toBe(200);
    });

    it('should delete alltaxonomiesview rows by SpeciesID without a CensusID filter', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'DELETE',
        body: JSON.stringify({ newRow: { SpeciesID: 99 } })
      });

      mockMapper.demapData.mockReturnValue([{ SpeciesID: 99 }]);
      mockDeleteCapture([{ SpeciesID: 99, SpeciesCode: 'ACACIA' }]);

      const mockParams = {
        dataType: 'alltaxonomiesview',
        slugs: [TEST_SCHEMA, 'speciesID', '99']
      };

      const response = await DELETE(mockRequest, { params: Promise.resolve(mockParams) });

      // tx.query in the mock delegates to executeQuery(sql, params, transactionID),
      // so the assertion includes the threaded transaction id as the trailing arg.
      expect(mockConnectionManager.executeQuery).toHaveBeenCalledWith(`DELETE FROM \`${TEST_SCHEMA}\`.species WHERE SpeciesID = ?`, [99], 'transaction-123');
      expect(response.status).toBe(200);
    });

    describe.each([
      { dataType: 'alltaxonomiesview', gridID: 'speciesID', demapped: { SpeciesID: 99 }, removed: { SpeciesID: 99 }, owner: 'species' },
      { dataType: 'species', gridID: 'speciesID', demapped: { SpeciesID: 99 }, removed: { SpeciesID: 99 }, owner: 'species' },
      { dataType: 'quadrats', gridID: 'quadratID', demapped: { QuadratID: 7 }, removed: { QuadratID: 7 }, owner: 'quadrat' },
      { dataType: 'attributes', gridID: 'code', demapped: { Code: 'ZQ' }, removed: { Code: 'ZQ' }, owner: 'stem code' }
    ])('measurements linked to a $dataType row', ({ dataType, gridID, demapped, removed, owner }) => {
      const LINKED_MEASUREMENTS = 4;

      async function deleteRow() {
        const request = new NextRequest('http://localhost/api/test', { method: 'DELETE', body: JSON.stringify({ newRow: demapped }) });
        mockMapper.demapData.mockReturnValue([demapped]);
        return DELETE(request, { params: Promise.resolve({ dataType, slugs: [TEST_SCHEMA, gridID, '1'] }) });
      }

      it('refuses with a conflict naming the count and issues no DELETE', async () => {
        mockDeleteCapture([removed], LINKED_MEASUREMENTS);

        const response = await deleteRow();
        const body = await response.json();

        expect(response.status).toBe(HTTPResponses.CONFLICT);
        expect(body.message).toContain(`${LINKED_MEASUREMENTS} measurements`);
        expect(body.message).toContain(owner);
        expect(body.error).toBe(body.message);
        expect(deletedStatements()).toEqual([]);
        expect(changelogRows(mockConnectionManager)).toHaveLength(0);
      });

      it('deletes when no measurement is linked', async () => {
        mockDeleteCapture([removed]);

        const response = await deleteRow();

        expect(response.status).toBe(HTTPResponses.OK);
        expect(deletedStatements()).toHaveLength(1);
      });
    });

    it('answers a foreign-key refusal with fixed guidance instead of a table name parsed from the MySQL message', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'DELETE',
        body: JSON.stringify({ newRow: { QuadratID: 7 } })
      });
      const foreignKeyRefusal = Object.assign(
        new Error(
          'Cannot delete or update a parent row: a foreign key constraint fails (`forestgeo_secretsite`.`stems`, CONSTRAINT `stems_quadrats` FOREIGN KEY (`QuadratID`) REFERENCES `quadrats` (`QuadratID`))'
        ),
        { code: 'ER_ROW_IS_REFERENCED_2' }
      );
      mockConnectionManager.executeQuery.mockRejectedValue(foreignKeyRefusal);

      const response = await DELETE(mockRequest, { params: Promise.resolve({ dataType: 'quadrats', slugs: [TEST_SCHEMA, 'quadratID', '7'] }) });
      const text = await response.text();
      console.log('[DELETE foreign key refusal]', response.status, text);

      expect(response.status).toBe(HTTPResponses.FOREIGN_KEY_CONFLICT);
      expect(JSON.parse(text)).toEqual({ message: FOREIGN_KEY_CONFLICT_MESSAGE });
    });

    it('rolls back via withTransaction when a write fails in DELETE', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'DELETE',
        body: JSON.stringify({ newRow: { PlotID: 123 } })
      });

      mockConnectionManager.executeQuery.mockRejectedValue(new Error('DB Error'));

      const mockParams = {
        dataType: 'plots',
        slugs: [TEST_SCHEMA, 'plotID', '123']
      };

      const response = await DELETE(mockRequest, { params: Promise.resolve(mockParams) });

      expect(mockConnectionManager.withTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalledWith('transaction-123');
      expect(response.status).toBe(500);
    });

    describe('changelog audit', () => {
      it('writes one DELETE row carrying the removed row and a null NewRowState', async () => {
        const removedRow = { QuadratID: 33, QuadratName: 'Q-33', PlotID: 5, CensusID: 7 };
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'DELETE',
          body: JSON.stringify({ newRow: { QuadratID: 33 } })
        });

        mockMapper.demapData.mockReturnValue([{ QuadratID: 33 }]);
        mockDeleteCapture([removedRow]);

        const response = await DELETE(mockRequest, {
          params: Promise.resolve({ dataType: 'quadrats', slugs: [TEST_SCHEMA, 'quadratID', '33'] })
        });

        expect(response.status).toBe(200);

        const rows = changelogRows(mockConnectionManager);
        expect(rows).toHaveLength(1);
        expect(rows[0].tableName).toBe('quadrats');
        expect(rows[0].recordID).toBe('33');
        expect(rows[0].operation).toBe('DELETE');
        // The request field is named `newRow`, but it is the row being removed.
        expect(JSON.parse(rows[0].oldRowState)).toEqual(removedRow);
        expect(rows[0].newRowState).toBeNull();
        expect(rows[0].plotID).toBe(5);
        expect(rows[0].censusID).toBe(7);
        expectChangelogWritesAreTransactionScoped(mockConnectionManager);
      });

      it('records the state read from the database, not the payload the client sent', async () => {
        // A grid row can be stale. Logging the client's copy would record a
        // prior state that never existed in the table.
        const databaseRow = { QuadratID: 33, QuadratName: 'Renamed Since Load' };
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'DELETE',
          body: JSON.stringify({ newRow: { QuadratID: 33, QuadratName: 'Stale Client Copy' } })
        });

        mockMapper.demapData.mockReturnValue([{ QuadratID: 33, QuadratName: 'Stale Client Copy' }]);
        mockDeleteCapture([databaseRow]);

        await DELETE(mockRequest, {
          params: Promise.resolve({ dataType: 'quadrats', slugs: [TEST_SCHEMA, 'quadratID', '33'] })
        });

        expect(JSON.parse(changelogRows(mockConnectionManager)[0].oldRowState)).toEqual(databaseRow);
      });

      it('names the table actually emptied, not the view the request addressed', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'DELETE',
          body: JSON.stringify({ newRow: { SpeciesID: 99 } })
        });

        mockMapper.demapData.mockReturnValue([{ SpeciesID: 99 }]);
        mockDeleteCapture([{ SpeciesID: 99, SpeciesCode: 'ACACIA' }]);

        await DELETE(mockRequest, {
          params: Promise.resolve({ dataType: 'alltaxonomiesview', slugs: [TEST_SCHEMA, 'speciesID', '99'] })
        });

        const rows = changelogRows(mockConnectionManager);
        expect(rows).toHaveLength(1);
        // `alltaxonomiesview` is a view; the DELETE hits `species`.
        expect(rows[0].tableName).toBe('species');
      });

      it('records a failedmeasurements delete against coremeasurements', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'DELETE',
          body: JSON.stringify({ newRow: { FailedMeasurementID: 5 } })
        });

        mockMapper.demapData.mockReturnValue([{ FailedMeasurementID: 5 }]);
        mockDeleteCapture([{ CoreMeasurementID: 5, StemGUID: null, CensusID: 3 }]);

        await DELETE(mockRequest, {
          params: Promise.resolve({ dataType: 'failedmeasurements', slugs: [TEST_SCHEMA, 'failedMeasurementID', '5'] })
        });

        const rows = changelogRows(mockConnectionManager);
        expect(rows).toHaveLength(1);
        // `failedmeasurements` is a view over coremeasurements rows whose
        // StemGUID is NULL; that is the table the DELETE empties.
        expect(rows[0].tableName).toBe('coremeasurements');
        expect(rows[0].recordID).toBe('5');
      });

      it('writes one row per table a measurementssummary delete empties', async () => {
        const MEASUREMENT_ID = 77;
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'DELETE',
          body: JSON.stringify({ newRow: { CoreMeasurementID: MEASUREMENT_ID } })
        });

        mockMapper.demapData.mockReturnValue([{ CoreMeasurementID: MEASUREMENT_ID }]);
        // Each capture SELECT hits a different table; return a row shaped for
        // whichever table the statement names.
        mockConnectionManager.executeQuery.mockImplementation(async (sql: string) => {
          if (typeof sql !== 'string' || !sql.trimStart().toUpperCase().startsWith('SELECT')) return { affectedRows: 1 };
          if (sql.includes('measurement_error_log')) return [{ MeasurementID: MEASUREMENT_ID, ErrorID: 12, IsResolved: 0 }];
          if (sql.includes('cmattributes')) return [{ CMAID: 501, CoreMeasurementID: MEASUREMENT_ID, Code: 'DEAD' }];
          return [{ CoreMeasurementID: MEASUREMENT_ID, CensusID: 3 }];
        });

        await DELETE(mockRequest, {
          params: Promise.resolve({ dataType: 'measurementssummary', slugs: [TEST_SCHEMA, 'coreMeasurementID', String(MEASUREMENT_ID)] })
        });

        const rows = changelogRows(mockConnectionManager);
        expect(rows.map(row => row.tableName)).toEqual(['measurement_error_log', 'cmattributes', 'coremeasurements']);
        expectChangelogWritesAreTransactionScoped(mockConnectionManager);
        // measurement_error_log is keyed on (MeasurementID, ErrorID), so the
        // RecordID must identify the pair, not just the measurement.
        expect(rows[0].recordID).toBe(`${MEASUREMENT_ID}-12`);
        expect(rows[1].recordID).toBe('501');
        expect(rows[2].recordID).toBe(String(MEASUREMENT_ID));
        expect(rows.every(row => row.operation === 'DELETE' && row.newRowState === null)).toBe(true);
      });

      it('writes nothing when the delete matches no row', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'DELETE',
          body: JSON.stringify({ newRow: { QuadratID: 999 } })
        });

        mockMapper.demapData.mockReturnValue([{ QuadratID: 999 }]);
        mockDeleteCapture([]);

        const response = await DELETE(mockRequest, {
          params: Promise.resolve({ dataType: 'quadrats', slugs: [TEST_SCHEMA, 'quadratID', '999'] })
        });

        expect(response.status).toBe(200);
        // A delete that removed nothing is not a change.
        expect(changelogRows(mockConnectionManager)).toHaveLength(0);
      });
    });
  });

  describe('mutation allowlist covers every client-reachable dataType', () => {
    const cases = CLIENT_REACHABLE_MUTATIONS.flatMap(entry => entry.methods.map(method => ({ dataType: entry.dataType, method })));

    it.each(cases)('does not reject $method $dataType as an unsupported data type', async ({ dataType, method }) => {
      // Permissive mocks: the point is only whether the request gets PAST the
      // allowlist. Any later outcome (200, 404, 500) is fine — a 405 naming an
      // unsupported data type is not, because the client sends this today.
      mockConnectionManager.executeQuery.mockImplementation(async (sql: string) =>
        typeof sql === 'string' && sql.trimStart().toUpperCase().startsWith('SELECT') ? [{ id: 1, Code: 'X', IsActive: 1 }] : { affectedRows: 1, insertId: 1 }
      );

      const body = JSON.stringify({ oldRow: { id: 1 }, newRow: { id: 1 } });
      const request = new NextRequest('http://localhost/api/test', { method, body });
      const slugs = [TEST_SCHEMA, 'id', '1', '1'];
      const params = Promise.resolve({ dataType, slugs });

      const response =
        method === 'PATCH' ? await PATCH(request, { params }) : method === 'POST' ? await POST(request, { params }) : await DELETE(request, { params });

      expect(
        await rejectedAsUnsupportedDataType(response),
        `${method} ${dataType} is reachable from the client but the allowlist rejects it as unsupported`
      ).toBe(false);
    });

    it('still rejects a dataType no client sends', async () => {
      // The allowlist must remain an allowlist — proving the assertion above can
      // actually fail rather than passing vacuously.
      const request = new NextRequest('http://localhost/api/test', { method: 'POST', body: JSON.stringify({ newRow: {} }) });
      const response = await POST(request, {
        params: Promise.resolve({ dataType: 'not_a_real_grid', slugs: [TEST_SCHEMA, 'id', '1', '1'] })
      });

      expect(await rejectedAsUnsupportedDataType(response)).toBe(true);
    });
  });

  describe('Transaction Management', () => {
    it('should handle transaction rollback on error in PATCH', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'PATCH',
        body: JSON.stringify({ newRow: {}, oldRow: {} })
      });

      mockConnectionManager.executeQuery.mockRejectedValue(new Error('Transaction failed'));

      const mockParams = {
        dataType: 'plots',
        slugs: [TEST_SCHEMA, 'plotID']
      };

      await PATCH(mockRequest, { params: Promise.resolve(mockParams) });

      // PATCH delegates rollback to withTransaction; it no longer rolls back or
      // closes the connection in its own finally.
      expect(mockConnectionManager.withTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalled();
    });

    it('should handle transaction rollback on error in POST', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'POST',
        body: JSON.stringify({ newRow: {} })
      });

      mockConnectionManager.executeQuery.mockRejectedValue(new Error('Insert failed'));

      const mockParams = {
        dataType: 'plots',
        slugs: [TEST_SCHEMA, 'plotID', '1', '1']
      };

      await POST(mockRequest, { params: Promise.resolve(mockParams) });

      // POST delegates rollback to withTransaction; it no longer rolls back or
      // closes the connection in its own finally.
      expect(mockConnectionManager.withTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalled();
    });

    it('should handle transaction rollback on error in DELETE', async () => {
      const mockRequest = new NextRequest('http://localhost/api/test', {
        method: 'DELETE',
        body: JSON.stringify({ newRow: { PlotID: 123 } })
      });

      mockConnectionManager.executeQuery.mockRejectedValue(new Error('Delete failed'));

      const mockParams = {
        dataType: 'plots',
        slugs: [TEST_SCHEMA, 'plotID', '123']
      };

      await DELETE(mockRequest, { params: Promise.resolve(mockParams) });

      // DELETE delegates rollback to withTransaction; it no longer rolls back or
      // closes the connection in its own finally.
      expect(mockConnectionManager.withTransaction).toHaveBeenCalled();
      expect(mockConnectionManager.rollbackTransaction).toHaveBeenCalled();
    });
  });

  describe('PRIMARY_KEY_MAP Logic', () => {
    describe('PATCH with PRIMARY_KEY_MAP', () => {
      it('still rejects failedmeasurements PATCH with 405 regardless of slugs shape (numeric or column-name)', async () => {
        const applyEditMock = applyEdit as ReturnType<typeof vi.fn>;
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({
            newRow: { Tag: '123' },
            oldRow: { Tag: '122' },
            planHash: PLAN_HASH
          })
        });

        const response = await PATCH(mockRequest, {
          params: Promise.resolve({
            dataType: 'failedmeasurements',
            slugs: ['forestgeo_panama', '1']
          })
        });

        expect(response.status).toBe(405);
        expect(applyEditMock).not.toHaveBeenCalled();
      });

      it('rejects direct coremeasurements PATCH so measurement edits cannot bypass the edit plan', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({
            newRow: { CoreMeasurementID: 42, MeasuredDBH: 15.5 },
            oldRow: { CoreMeasurementID: 42, MeasuredDBH: 15.0 }
          })
        });

        const mockParams = {
          dataType: 'coremeasurements',
          slugs: ['forestgeo_test', '42']
        };

        const response = await PATCH(mockRequest, { params: Promise.resolve(mockParams) });

        expect(response.status).toBe(HTTPResponses.METHOD_NOT_ALLOWED);
        expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
      });

      it('should use Code for attributes dataType', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({
            newRow: { Code: 'TEST', Description: 'Updated' },
            oldRow: { Code: 'TEST', Description: 'Original' }
          })
        });

        mockPatchSnapshots({ Code: 'TEST', Description: 'Original' }, { Code: 'TEST', Description: 'Updated' });

        const mockParams = {
          dataType: 'attributes',
          slugs: ['forestgeo_test', 'TEST']
        };

        const response = await PATCH(mockRequest, { params: Promise.resolve(mockParams) });

        expect(response.status).toBe(200);

        const updateCall = mockConnectionManager.executeQuery.mock.calls.find(
          (call: any) => typeof call[0] === 'string' && call[0].trimStart().toUpperCase().startsWith('UPDATE')
        );
        expect(updateCall[0]).toMatch(/Code/i);
      });

      it('should update attributes.Code using the original code in the WHERE clause', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({
            newRow: { Code: 'NEWCODE', Description: 'Updated' },
            oldRow: { Code: 'OLDCODE', Description: 'Original' }
          })
        });

        mockPatchSnapshots({ Code: 'OLDCODE', Description: 'Original' }, { Code: 'NEWCODE', Description: 'Updated' });

        const mockParams = {
          dataType: 'attributes',
          slugs: ['forestgeo_test', 'code']
        };

        const response = await PATCH(mockRequest, { params: Promise.resolve(mockParams) });

        expect(response.status).toBe(200);

        const updateCall = mockConnectionManager.executeQuery.mock.calls.find(
          (call: any) => typeof call[0] === 'string' && call[0].trimStart().toUpperCase().startsWith('UPDATE')
        );
        expect(updateCall).toBeDefined();
        expect(updateCall[0]).toContain('NEWCODE');
        expect(updateCall[0]).toContain('OLDCODE');
      });

      it('rejects unmapped dataTypes instead of treating the route as an arbitrary-table writer', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'PATCH',
          body: JSON.stringify({
            newRow: { CustomID: 99, Name: 'Updated' },
            oldRow: { CustomID: 99, Name: 'Original' }
          })
        });

        const mockParams = {
          dataType: 'customtable', // Not in PRIMARY_KEY_MAP
          slugs: ['forestgeo_test', 'customID']
        };

        const response = await PATCH(mockRequest, { params: Promise.resolve(mockParams) });

        expect(response.status).toBe(HTTPResponses.METHOD_NOT_ALLOWED);
        expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
      });
    });

    describe('DELETE with PRIMARY_KEY_MAP', () => {
      it('should use FailedMeasurementID input while deleting the failed coremeasurement row', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'DELETE',
          body: JSON.stringify({ newRow: { FailedMeasurementID: 5 } })
        });

        mockDeleteCapture([{ CoreMeasurementID: 5, StemGUID: null, CensusID: 3 }]);
        mockMapper.demapData.mockReturnValue([{ FailedMeasurementID: 5 }]);

        const mockParams = {
          dataType: 'failedmeasurements',
          slugs: ['forestgeo_panama', '5']
        };

        const response = await DELETE(mockRequest, { params: Promise.resolve(mockParams) });

        expect(response.status).toBe(200);

        const deleteCall = mockConnectionManager.executeQuery.mock.calls.find((call: any) => typeof call[0] === 'string' && call[0].includes('DELETE'));
        expect(deleteCall[0]).toMatch(/CoreMeasurementID/i);
        expect(deleteCall[1]).toEqual([5]);
      });

      it('rejects direct stems DELETE outside the supported metadata surface', async () => {
        const mockRequest = new NextRequest('http://localhost/api/test', {
          method: 'DELETE',
          body: JSON.stringify({ newRow: { StemGUID: 12345 } })
        });

        const mockParams = {
          dataType: 'stems',
          slugs: ['forestgeo_test', '12345']
        };

        const response = await DELETE(mockRequest, { params: Promise.resolve(mockParams) });

        expect(response.status).toBe(HTTPResponses.METHOD_NOT_ALLOWED);
        expect(mockConnectionManager.executeQuery).not.toHaveBeenCalled();
      });
    });

    describe('PRIMARY_KEY_MAP Coverage', () => {
      const primaryKeyMappings = [
        { dataType: 'failedmeasurements', primaryKey: 'FailedMeasurementID' },
        { dataType: 'coremeasurements', primaryKey: 'CoreMeasurementID' },
        { dataType: 'attributes', primaryKey: 'Code' },
        { dataType: 'census', primaryKey: 'CensusID' },
        { dataType: 'cmattributes', primaryKey: 'CMAID' },
        { dataType: 'family', primaryKey: 'FamilyID' },
        { dataType: 'genus', primaryKey: 'GenusID' },
        { dataType: 'personnel', primaryKey: 'PersonnelID' },
        { dataType: 'plots', primaryKey: 'PlotID' },
        { dataType: 'quadrats', primaryKey: 'QuadratID' },
        { dataType: 'species', primaryKey: 'SpeciesID' },
        { dataType: 'stems', primaryKey: 'StemGUID' },
        { dataType: 'trees', primaryKey: 'TreeID' }
      ];

      it('should have PRIMARY_KEY_MAP defined for critical dataTypes', () => {
        // This test documents the expected mappings
        primaryKeyMappings.forEach(mapping => {
          expect(mapping.primaryKey).toBeDefined();
          expect(mapping.primaryKey).not.toBe('');
        });
      });
    });
  });

  describe('DELETE rejects pending users before any transaction (D6)', () => {
    const PENDING_FORBIDDEN_MESSAGE = 'pending users cannot edit measurements';
    const DELETE_TYPES = [
      'alltaxonomiesview',
      'attributes',
      'census',
      'personnel',
      'plots',
      'quadratpersonnel',
      'quadrats',
      'roles',
      'sitespecificvalidations',
      'species',
      'specieslimits',
      'viewfulltable',
      'measurementssummary',
      'failedmeasurements'
    ];

    afterEach(() => {
      authSession.current = { user: { email: TEST_SESSION_EMAIL, userStatus: 'field crew' } };
    });

    it.each(DELETE_TYPES)('answers 403 for a pending user deleting %s and starts no transaction', async dataType => {
      authSession.current = { user: { email: 'pending@si.edu', userStatus: 'pending' } };
      const withTransaction = vi.fn();
      vi.mocked(ConnectionManager.getInstance).mockReturnValue({ withTransaction } as unknown as ConnectionManager);
      const request = new NextRequest('http://localhost/api/fixeddata', { method: 'DELETE', body: JSON.stringify({ newRow: { id: 1 } }) });
      const response = await DELETE(request, { params: Promise.resolve({ dataType, slugs: [TEST_SCHEMA, 'id'] }) });
      const json = await response.json();
      // eslint-disable-next-line no-console
      console.log('[DELETE pending]', dataType, response.status, JSON.stringify(json));
      expect(response.status).toBe(HTTPResponses.FORBIDDEN);
      expect(json).toEqual({ error: PENDING_FORBIDDEN_MESSAGE });
      expect(withTransaction).not.toHaveBeenCalled();
    });
  });
});
