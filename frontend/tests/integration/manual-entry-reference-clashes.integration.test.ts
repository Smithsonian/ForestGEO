import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Connection, RowDataPacket, ResultSetHeader } from 'mysql2/promise';
import { HTTPResponses } from '@/config/macros';
import { setupTestDatabase, teardownTestDatabase, type TestData, type TestDatabaseConfig } from '../setup/local-db-setup';

const TRANSACTION_ID = vi.hoisted(() => 'manual-entry-clashes-tx');
const TEST_USER_EMAIL = 'manual-entry-clashes@forestgeo.test';
const SETUP_TIMEOUT_MS = 90_000;

const ALL_ROWS_ALREADY_EXIST_CODE = 'ALL_ROWS_ALREADY_EXIST';
const INVALID_QUADRAT_GEOMETRY_CODE = 'INVALID_QUADRAT_GEOMETRY';
const OVERLAP_WARNING_CHANGELOG_TABLE = 'quadrat_overlap_warning';
const MANUAL_ENTRY_SOURCE = 'manual-entry';
const EXISTING_ENTRIES_SENTENCE = 'Existing entries are changed by editing them in the grid.';
const CASE_SENSITIVE_COLLATION = 'utf8mb4_0900_as_cs';
const SECOND_PLOT_NAME = 'S1 Second Plot';
const ROLLBACK = 'ROLLBACK';

const EXISTING_CODE = 'A';
const EXISTING_CODE_ROW = { Code: 'A', Description: 'Alive', Status: 'alive', IsActive: 1 };
const EXISTING_CODE_D_ROW = { Code: 'D', Description: 'Dead', Status: 'dead', IsActive: 1 };
const NEW_CODE = 'S1NEW';
const NEW_CODE_ROW = { Code: NEW_CODE, Description: 'a new code', Status: 'alive', IsActive: 1 };
const EXISTING_QUADRAT = 'Q01';
const OVERLAP_PAIR_MESSAGE = 'Quadrat "Q02" overlaps quadrat "S1OVER".';
const DECIMAL_SIX_PLACES = (value: number) => value.toFixed(6);

const READ_COLLATION_SQL =
  "SELECT COLLATION_NAME AS collationName FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'attributes' AND COLUMN_NAME = 'Code'";
const SET_CODE_COLLATION_SQL = (collation: string) => `ALTER TABLE attributes MODIFY Code varchar(10) CHARACTER SET utf8mb4 COLLATE ${collation} NOT NULL`;
const DELETE_LOWER_CASE_ROW_SQL = "DELETE FROM attributes WHERE Code = 'd'";
const COLLATION_NAME_PATTERN = /^[a-z0-9_]+$/;

const sharedState = vi.hoisted(() => ({
  connection: null as import('mysql2/promise').Connection | null,
  activeTransactionID: null as string | null,
  statements: [] as { sql: string; params: unknown[] }[],
  transactionEnds: [] as string[],
  loggedErrors: [] as string[]
}));

vi.mock('@/auth', () => ({
  auth: vi.fn(async () => ({ user: { email: 'manual-entry-clashes@forestgeo.test', userStatus: 'global', sites: [] } }))
}));

vi.mock('@/ailogger', () => ({
  default: {
    info: () => undefined,
    warn: () => undefined,
    error: (...args: unknown[]) => {
      sharedState.loggedErrors.push(args.map(arg => (arg instanceof Error ? `${arg.name}: ${arg.message}` : String(arg))).join(' '));
    }
  }
}));

vi.mock('@/lib/db/connectionmanager', async () => {
  const { runQueryDispatch } = await vi.importActual<typeof import('../setup/runquerydispatch')>('../setup/runquerydispatch');
  function requireConnection() {
    if (!sharedState.connection) throw new Error('Test DB connection not initialized');
    return sharedState.connection;
  }
  const manager = {
    executeQuery: async (sql: string, params?: unknown[], transactionID?: string) => {
      if (transactionID !== sharedState.activeTransactionID) {
        throw new Error(`Statement ran outside the route's transaction: ${sql.slice(0, 160)}`);
      }
      sharedState.statements.push({ sql: sql.replace(/\s+/g, ' ').trim(), params: params ?? [] });
      return runQueryDispatch(requireConnection(), sql, params);
    },
    closeConnection: async () => undefined,
    beginTransaction: async () => {
      await requireConnection().beginTransaction();
      sharedState.activeTransactionID = TRANSACTION_ID;
      sharedState.transactionEnds.push('BEGIN');
      return TRANSACTION_ID;
    },
    commitTransaction: async () => {
      await requireConnection().commit();
      sharedState.activeTransactionID = null;
      sharedState.transactionEnds.push('COMMIT');
    },
    rollbackTransaction: async () => {
      if (sharedState.activeTransactionID === null) return;
      await requireConnection().rollback();
      sharedState.activeTransactionID = null;
      sharedState.transactionEnds.push('ROLLBACK');
    }
  };
  return { default: { getInstance: () => manager } };
});

import { POST } from '@/app/api/bulkcrud/route';

type SkippedRow = { rowID: string; name: string };
type OverlapPair = { message: string };
type SubmitReply = {
  status: number;
  body: {
    message?: string;
    error?: string;
    code?: string;
    savedRowCount?: number;
    skippedRows?: SkippedRow[];
    overlapSummary?: { layoutSignature: string; pairs: OverlapPair[] } | null;
  };
};
type PlotOverride = { plotID: number; plotName: string };
type ChangelogRow = {
  RecordID: string;
  ChangedBy: string;
  PlotID: number;
  NewRowState: { summaries: unknown[]; source: string };
};

describe('manual entry never overwrites reference data (F1) and quadrats can be added (F2)', () => {
  let connection: Connection;
  let testData: TestData;
  let config: TestDatabaseConfig;

  beforeAll(async () => {
    const setup = await setupTestDatabase();
    connection = setup.connection;
    testData = setup.testData;
    config = setup.config;
    sharedState.connection = connection;
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    sharedState.connection = null;
    await teardownTestDatabase(connection, config);
  });

  beforeEach(async () => {
    sharedState.activeTransactionID = null;
    sharedState.statements = [];
    sharedState.transactionEnds = [];
    sharedState.loggedErrors = [];
    await connection.query('DELETE FROM unifiedchangelog');
    await connection.query("DELETE FROM attributes WHERE Code LIKE 'S1%'");
    await connection.query("DELETE FROM quadrats WHERE TRIM(QuadratName) LIKE 'S1%'");
    await connection.query('DELETE FROM plots WHERE PlotName = ?', [SECOND_PLOT_NAME]);
    await connection.query("UPDATE attributes SET Code = 'A', Description = 'Alive', Status = 'alive' WHERE Code = 'A' AND IsActive = 1");
    await connection.query("UPDATE attributes SET Code = 'D', Description = 'Dead', Status = 'dead' WHERE Code = 'D' AND IsActive = 1");
  });

  function testPlotID(): number {
    return testData.plots[0].plotID;
  }

  async function submit(gridType: string, rows: unknown[], plotOverride?: PlotOverride): Promise<SubmitReply> {
    const census = testData.census[0];
    const fileRowSet = Object.fromEntries(
      rows.map((row, index) => [`row-${index + 1}`, typeof row === 'object' && row !== null ? { ...row, isNew: 'false', _error: 'false' } : row])
    );
    const requestBody = {
      gridType,
      schema: config.database,
      plot: plotOverride ?? { plotID: testPlotID(), plotName: testData.plots[0].plotName },
      census: { plotCensusNumber: census.plotCensusNumber, dateRanges: [{ censusID: census.censusID }] },
      fileRowSet
    };
    sharedState.loggedErrors = [];
    const response = await POST(
      new Request('http://localhost/api/bulkcrud', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(requestBody)
      }) as never
    );
    const body = await response.json();
    console.log(`[manual-entry clashes] ${gridType} ${JSON.stringify(fileRowSet)} -> HTTP ${response.status} ${JSON.stringify(body)}`);
    console.log(`[manual-entry clashes] transaction ends: ${JSON.stringify(sharedState.transactionEnds)}`);
    console.log(`[manual-entry clashes] server log: ${sharedState.loggedErrors.length > 0 ? sharedState.loggedErrors.join(' | ') : '(empty)'}`);
    return { status: response.status, body };
  }

  async function attribute(code: string) {
    const [rows] = await connection.query<RowDataPacket[]>('SELECT Code, Description, Status, IsActive FROM attributes WHERE Code = ? ORDER BY IsActive DESC', [
      code
    ]);
    const stored = rows.map(row => ({ ...row }));
    console.log(`[manual-entry clashes] attributes ${code}: ${JSON.stringify(stored)}`);
    return stored;
  }

  async function quadrat(name: string, plotID: number = testPlotID()) {
    const [rows] = await connection.query<RowDataPacket[]>(
      'SELECT QuadratID, QuadratName, StartX, StartY, DimensionX, DimensionY, Area, QuadratShape, IsActive FROM quadrats WHERE PlotID = ? AND QuadratName = ? ORDER BY IsActive DESC, QuadratID',
      [plotID, name]
    );
    const stored = rows.map(row => ({ ...row }));
    console.log(`[manual-entry clashes] quadrats ${name} in plot ${plotID}: ${JSON.stringify(stored)}`);
    return stored;
  }

  function withoutQuadratID(rows: Record<string, unknown>[]) {
    return rows.map(({ QuadratID: _quadratID, ...rest }) => rest);
  }

  async function changelog() {
    const [rows] = await connection.query<RowDataPacket[]>('SELECT TableName, RecordID, Operation FROM unifiedchangelog ORDER BY ChangeID');
    const entries = rows.map(row => ({ ...row }));
    console.log(`[manual-entry clashes] unifiedchangelog: ${JSON.stringify(entries)}`);
    return entries;
  }

  async function changelogRows(tableName: string) {
    const [rows] = await connection.query<RowDataPacket[]>('SELECT * FROM unifiedchangelog WHERE TableName = ? ORDER BY ChangeID', [tableName]);
    const entries = rows.map(row => ({ ...row, NewRowState: typeof row.NewRowState === 'string' ? JSON.parse(row.NewRowState) : row.NewRowState }));
    console.log(`[manual-entry clashes] unifiedchangelog rows of ${tableName}: ${JSON.stringify(entries)}`);
    return entries as unknown as ChangelogRow[];
  }

  function skippedNames(body: SubmitReply['body']): string[] {
    return (body.skippedRows ?? []).map(row => row.name);
  }

  it('stem codes: a mixed submission saves the new code, leaves the existing code as it was, and lists exactly the skipped code', async () => {
    const { status, body } = await submit('attributes', [
      { code: EXISTING_CODE, description: 'typed over an existing code', status: null },
      { code: NEW_CODE, description: 'a new code', status: 'alive' }
    ]);

    expect(await attribute(EXISTING_CODE), 'the existing code must keep its Description and Status').toEqual([EXISTING_CODE_ROW]);
    expect(await attribute(NEW_CODE)).toEqual([NEW_CODE_ROW]);
    expect(await changelog(), 'only the new code is audited; no UPDATE of the existing one').toEqual([
      { TableName: 'attributes', RecordID: NEW_CODE, Operation: 'INSERT' }
    ]);
    expect(status, JSON.stringify(body)).toBe(HTTPResponses.OK);
    expect(body.skippedRows).toEqual([{ rowID: 'row-1', name: EXISTING_CODE }]);
    expect(body.savedRowCount).toBe(1);
    expect(body.overlapSummary).toBeNull();
  });

  it('stem codes: a code that differs from an existing one only by case is skipped, and the stored code keeps its case', async () => {
    const { body } = await submit('attributes', [
      { code: 'd', description: 'lowercase clash', status: null },
      { code: NEW_CODE, description: 'a new code', status: 'alive' }
    ]);

    expect(await attribute('D'), 'the stored code keeps its upper case, Description and Status').toEqual([EXISTING_CODE_D_ROW]);
    expect(body.skippedRows).toEqual([{ rowID: 'row-1', name: 'd' }]);
  });

  it('stem codes: a code repeated within one submission is saved once and the later row is listed as skipped', async () => {
    const { status, body } = await submit('attributes', [
      { code: 'S1DUP', description: 'first', status: 'alive' },
      { code: 's1dup', description: 'second', status: null }
    ]);

    expect(await attribute('S1DUP'), 'the first row wins').toEqual([{ Code: 'S1DUP', Description: 'first', Status: 'alive', IsActive: 1 }]);
    expect(await changelog()).toEqual([{ TableName: 'attributes', RecordID: 'S1DUP', Operation: 'INSERT' }]);
    expect(status, JSON.stringify(body)).toBe(HTTPResponses.OK);
    expect(body.skippedRows).toEqual([{ rowID: 'row-2', name: 's1dup' }]);
  });

  it('stem codes: when every row clashes nothing is written and the answer is a conflict naming the codes, not a success', async () => {
    const { status, body } = await submit('attributes', [
      { code: EXISTING_CODE, description: 'typed over A', status: null },
      { code: 'D', description: 'typed over D', status: null }
    ]);

    expect(await attribute(EXISTING_CODE)).toEqual([EXISTING_CODE_ROW]);
    expect(await attribute('D')).toEqual([EXISTING_CODE_D_ROW]);
    expect(await changelog()).toEqual([]);
    expect(status, JSON.stringify(body)).toBe(HTTPResponses.CONFLICT);
    expect(body.code).toBe(ALL_ROWS_ALREADY_EXIST_CODE);
    expect(skippedNames(body)).toEqual([EXISTING_CODE, 'D']);
    expect(body.error).toContain(EXISTING_CODE);
    expect(body.error).toContain('D');
    expect(body.error).toContain(EXISTING_ENTRIES_SENTENCE);
    expect(sharedState.transactionEnds.at(-1), 'the transaction must be rolled back, not committed').toBe(ROLLBACK);
  });

  it('stem codes: an inactive row with the same code is not a clash; the new code is saved beside it', async () => {
    await connection.query("INSERT INTO attributes (Code, Description, Status, IsActive, DeletedAt) VALUES ('S1OLD', 'retired', 'dead', 0, NOW())");
    const { status, body } = await submit('attributes', [{ code: 'S1OLD', description: 'entered again', status: 'alive' }]);

    expect(status, JSON.stringify(body)).toBe(HTTPResponses.OK);
    expect(body.skippedRows, 'an inactive row is not listed as skipped').toEqual([]);
    expect(await attribute('S1OLD')).toEqual([
      { Code: 'S1OLD', Description: 'entered again', Status: 'alive', IsActive: 1 },
      { Code: 'S1OLD', Description: 'retired', Status: 'dead', IsActive: 0 }
    ]);
  });

  it('quadrats: a new quadrat is stored with the Area that was entered', async () => {
    const { status, body } = await submit('quadrats', [
      { quadrat: 'S1Q99', startx: '480', starty: '480', dimx: '20', dimy: '20', area: '400', quadratshape: 'square' }
    ]);

    expect(status, JSON.stringify(body)).toBe(HTTPResponses.OK);
    expect(withoutQuadratID(await quadrat('S1Q99'))).toEqual([
      {
        QuadratName: 'S1Q99',
        StartX: DECIMAL_SIX_PLACES(480),
        StartY: DECIMAL_SIX_PLACES(480),
        DimensionX: 20,
        DimensionY: 20,
        Area: DECIMAL_SIX_PLACES(400),
        QuadratShape: 'square',
        IsActive: 1
      }
    ]);
    expect(body.skippedRows).toEqual([]);
    expect(body.overlapSummary).toBeNull();
    expect(
      sharedState.statements.filter(statement => statement.sql.includes('DimensionUnits')),
      'no statement may name the column the table does not have'
    ).toEqual([]);
  });

  it('quadrats: a name that already exists in the plot (any case) is skipped and keeps its geometry; the new quadrat is saved', async () => {
    const before = await quadrat(EXISTING_QUADRAT);
    const { status, body } = await submit('quadrats', [
      { quadrat: 'q01', startx: '300', starty: '300', dimx: '50', dimy: '50', area: '2500', quadratshape: null },
      { quadrat: 'S1Q98', startx: '460', starty: '480', dimx: '20', dimy: '20', area: '400', quadratshape: 'square' }
    ]);

    expect(status, JSON.stringify(body)).toBe(HTTPResponses.OK);
    expect(await quadrat(EXISTING_QUADRAT), 'the existing quadrat must keep its name, position and size').toEqual(before);
    const addedQuadrat = await quadrat('S1Q98');
    expect(addedQuadrat).toHaveLength(1);
    expect(body.skippedRows).toEqual([{ rowID: 'row-1', name: 'q01' }]);
    expect(await changelog(), 'one INSERT for the new quadrat and nothing for the skipped one').toEqual([
      { TableName: 'quadrats', RecordID: String(addedQuadrat[0].QuadratID), Operation: 'INSERT' }
    ]);
  });

  it('quadrats: an overlapping quadrat is saved, the overlap comes back as a warning, and the stored warning row holds the same summary', async () => {
    const { status, body } = await submit('quadrats', [
      { quadrat: 'S1OVER', startx: '30', starty: '0', dimx: '10', dimy: '20', area: '200', quadratshape: 'rectangle' }
    ]);

    expect(status, JSON.stringify(body)).toBe(HTTPResponses.OK);
    expect(await quadrat('S1OVER')).toHaveLength(1);
    const pairMessages = (body.overlapSummary?.pairs ?? []).map(pair => pair.message);
    console.log(`[manual-entry clashes] overlap pairs: ${JSON.stringify(pairMessages)}`);
    expect(pairMessages).toEqual([OVERLAP_PAIR_MESSAGE]);

    const entries = await changelog();
    expect(entries.map(entry => entry.TableName).sort()).toEqual(['quadrats', OVERLAP_WARNING_CHANGELOG_TABLE].sort());
    const warningRows = await changelogRows(OVERLAP_WARNING_CHANGELOG_TABLE);
    expect(warningRows).toHaveLength(1);
    expect(warningRows[0].RecordID).toBe(body.overlapSummary?.layoutSignature);
    expect(warningRows[0].NewRowState.summaries[0]).toEqual(body.overlapSummary);
    expect(warningRows[0].NewRowState.source).toBe(MANUAL_ENTRY_SOURCE);
    expect(warningRows[0].ChangedBy).toBe(TEST_USER_EMAIL);
    expect(warningRows[0].PlotID).toBe(testPlotID());
  });

  it('quadrats: unusable rows of every kind refuse the whole submission in one answer that names each of them; nothing is written', async () => {
    const { status, body } = await submit('quadrats', [
      { quadrat: 'S1ZERO', startx: '0', starty: '100', dimx: '0', dimy: '20', area: '0', quadratshape: null },
      { quadrat: 'S1TEXT', startx: 'abc', starty: '100', dimx: '20', dimy: '20', area: '400', quadratshape: null },
      { quadrat: 'S1FRAC', startx: '100', starty: '100', dimx: '20', dimy: '7.25', area: '145', quadratshape: null },
      { quadrat: '  ', startx: '200', starty: '200', dimx: '20', dimy: '20', area: '400', quadratshape: null },
      null,
      { quadrat: 'S1GOOD', startx: '460', starty: '460', dimx: '20', dimy: '20', area: '400', quadratshape: 'square' }
    ]);

    expect(status, JSON.stringify(body)).toBe(HTTPResponses.BAD_REQUEST);
    expect(body.code).toBe(INVALID_QUADRAT_GEOMETRY_CODE);
    const error = body.error ?? '';
    for (const badName of ['S1ZERO', 'S1TEXT', 'S1FRAC']) expect(error, `the refusal must name ${badName}`).toContain(`"${badName}"`);
    for (const badRow of ['Row 4', 'Row 5']) expect(error, `the refusal must name ${badRow}`).toContain(badRow);
    for (const numberedRow of ['Row 1:', 'Row 2:', 'Row 3:']) expect(error, `the refusal must number ${numberedRow}`).toContain(numberedRow);
    expect(error).toContain('Dimension Y=7.25');
    expect(error).toContain('whole numbers');
    expect(error).not.toContain('S1GOOD');
    expect(error).not.toContain('Row 6');
    expect(error, 'a form submission has no file').not.toContain('file');
    for (const name of ['S1ZERO', 'S1TEXT', 'S1FRAC', 'S1GOOD']) expect(await quadrat(name), `${name} must not be written`).toEqual([]);
    expect(await changelog()).toEqual([]);
    expect(sharedState.transactionEnds.at(-1)).toBe(ROLLBACK);
  });

  it("quadrats: a quadrat that does not fit inside the plot's recorded size refuses the submission", async () => {
    const { status, body } = await submit('quadrats', [
      { quadrat: 'S1OUT', startx: '490', starty: '480', dimx: '20', dimy: '20', area: '400', quadratshape: null },
      { quadrat: 'S1NEG', startx: '-5', starty: '300', dimx: '20', dimy: '20', area: '400', quadratshape: null },
      { quadrat: 'S1GOOD', startx: '460', starty: '460', dimx: '20', dimy: '20', area: '400', quadratshape: 'square' }
    ]);

    expect(status, JSON.stringify(body)).toBe(HTTPResponses.BAD_REQUEST);
    expect(body.code).toBe(INVALID_QUADRAT_GEOMETRY_CODE);
    expect(body.error).toContain('"S1OUT"');
    expect(body.error).toContain('"S1NEG"');
    expect(body.error).not.toContain('S1GOOD');
    for (const name of ['S1OUT', 'S1NEG', 'S1GOOD']) expect(await quadrat(name), `${name} must not be written`).toEqual([]);
    expect(await changelog()).toEqual([]);
    expect(sharedState.transactionEnds.at(-1)).toBe(ROLLBACK);
  });

  it('quadrats: what is written is what was checked', async () => {
    const first = await submit('quadrats', [
      { quadrat: '  S1PAD ', startx: ' 10 ', starty: '1e1', dimx: '20', dimy: '20', area: ' 400 ', quadratshape: 'square' }
    ]);

    expect(first.status, JSON.stringify(first.body)).toBe(HTTPResponses.OK);
    const stored = await quadrat('S1PAD');
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ QuadratName: 'S1PAD', StartX: DECIMAL_SIX_PLACES(10), StartY: DECIMAL_SIX_PLACES(10), Area: DECIMAL_SIX_PLACES(400) });
    const quadratInserts = sharedState.statements.filter(statement => /^INSERT INTO\b.*\bquadrats\b/i.test(statement.sql));
    console.log(`[manual-entry clashes] quadrat INSERT statements: ${JSON.stringify(quadratInserts)}`);
    expect(quadratInserts).toHaveLength(1);
    const insertParams = quadratInserts[0].params;
    expect(insertParams).toEqual(expect.arrayContaining(['S1PAD', '10', '400']));
    const untrimmedTextParams = insertParams.filter((param): param is string => typeof param === 'string' && param !== param.trim());
    expect(untrimmedTextParams, 'no text parameter may carry outer spaces').toEqual([]);

    const second = await submit('quadrats', [{ quadrat: 's1pad', startx: '300', starty: '300', dimx: '20', dimy: '20', area: '400', quadratshape: null }]);
    expect(second.status, JSON.stringify(second.body)).toBe(HTTPResponses.CONFLICT);
    expect(second.body.skippedRows).toEqual([{ rowID: 'row-1', name: 's1pad' }]);
  });

  it('quadrats: a stored name that differs only by outer spaces is not credited as inserted, so no overlap is reported for a quadrat that overlaps nothing', async () => {
    await connection.query(
      "INSERT INTO quadrats (QuadratName, PlotID, StartX, StartY, DimensionX, DimensionY, Area, QuadratShape) VALUES (' S1Q1', ?, 5, 5, 20, 20, 400, 'square')",
      [testPlotID()]
    );

    const { status, body } = await submit('quadrats', [
      { quadrat: 'S1Q1', startx: '300', starty: '300', dimx: '20', dimy: '20', area: '400', quadratshape: 'square' }
    ]);

    expect(status, JSON.stringify(body)).toBe(HTTPResponses.OK);
    expect(await quadrat('S1Q1'), 'the new quadrat is stored beside the padded legacy row').toHaveLength(1);
    expect(body.overlapSummary, 'S1Q1 at 300,300 overlaps nothing; the padded legacy row was not written by this Finalize').toBeNull();
    expect(await changelogRows(OVERLAP_WARNING_CHANGELOG_TABLE), 'no overlap warning may be recorded').toEqual([]);
  });

  it('quadrats: the same name in another plot is not a clash', async () => {
    const firstPlotBefore = await quadrat(EXISTING_QUADRAT);
    const [inserted] = await connection.query<ResultSetHeader>('INSERT INTO plots (PlotName, DimensionX, DimensionY) VALUES (?, 500, 500)', [SECOND_PLOT_NAME]);
    const secondPlotID = inserted.insertId;
    const { status, body } = await submit(
      'quadrats',
      [{ quadrat: 'Q01', startx: '100', starty: '100', dimx: '20', dimy: '20', area: '400', quadratshape: 'square' }],
      { plotID: secondPlotID, plotName: SECOND_PLOT_NAME }
    );

    expect(status, JSON.stringify(body)).toBe(HTTPResponses.OK);
    expect(body.skippedRows).toEqual([]);
    const secondPlotQuadrats = await quadrat('Q01', secondPlotID);
    expect(secondPlotQuadrats).toHaveLength(1);
    expect(secondPlotQuadrats[0]).toMatchObject({ StartX: DECIMAL_SIX_PLACES(100), StartY: DECIMAL_SIX_PLACES(100) });
    expect(await quadrat(EXISTING_QUADRAT), 'the first plot keeps its Q01').toEqual(firstPlotBefore);
  });

  it('quadrats: two new quadrats that overlap each other are both saved and reported', async () => {
    const { status, body } = await submit('quadrats', [
      { quadrat: 'S1PA', startx: '300', starty: '300', dimx: '20', dimy: '20', area: '400', quadratshape: 'square' },
      { quadrat: 'S1PB', startx: '310', starty: '310', dimx: '20', dimy: '20', area: '400', quadratshape: 'square' }
    ]);

    expect(status, JSON.stringify(body)).toBe(HTTPResponses.OK);
    expect(await quadrat('S1PA')).toHaveLength(1);
    expect(await quadrat('S1PB')).toHaveLength(1);
    const pairs = body.overlapSummary?.pairs ?? [];
    expect(pairs).toHaveLength(1);
    expect(pairs[0].message).toContain('"S1PA"');
    expect(pairs[0].message).toContain('"S1PB"');
    expect(await changelogRows(OVERLAP_WARNING_CHANGELOG_TABLE)).toHaveLength(1);
  });

  it("stem codes: a case-only clash is skipped even where the column's collation is case-sensitive", async () => {
    const [collationRows] = await connection.query<RowDataPacket[]>(READ_COLLATION_SQL);
    const originalCollation: string = collationRows[0].collationName;
    console.log(`[manual-entry clashes] I14 attributes.Code collation before: ${originalCollation}`);
    expect(originalCollation).toMatch(COLLATION_NAME_PATTERN);
    const restoreCollationSQL = SET_CODE_COLLATION_SQL(originalCollation);

    let bodyError: unknown = null;
    try {
      await connection.query(SET_CODE_COLLATION_SQL(CASE_SENSITIVE_COLLATION));
      const [changedRows] = await connection.query<RowDataPacket[]>(READ_COLLATION_SQL);
      console.log(`[manual-entry clashes] I14 attributes.Code collation during the test: ${changedRows[0].collationName}`);

      const { status, body } = await submit('attributes', [
        { code: 'd', description: 'lowercase clash', status: null },
        { code: NEW_CODE, description: 'a new code', status: null }
      ]);

      const [lowerCaseRows] = await connection.query<RowDataPacket[]>("SELECT Code FROM attributes WHERE Code = 'd'");
      console.log(`[manual-entry clashes] I14 rows whose code is exactly 'd': ${JSON.stringify(lowerCaseRows)}`);
      expect(
        lowerCaseRows.map(row => ({ ...row })),
        "no lower-case 'd' row may be stored beside 'D'"
      ).toEqual([]);
      expect(await attribute('D')).toEqual([EXISTING_CODE_D_ROW]);
      expect(status, JSON.stringify(body)).toBe(HTTPResponses.OK);
      expect(body.skippedRows).toEqual([{ rowID: 'row-1', name: 'd' }]);
    } catch (error: unknown) {
      bodyError = error;
    }

    const teardownErrors: unknown[] = [];
    for (const statement of [DELETE_LOWER_CASE_ROW_SQL, restoreCollationSQL]) {
      await connection.query(statement).catch((error: unknown) => {
        console.log(`[manual-entry clashes] I14 teardown failed: ${statement}: ${String(error)}`);
        teardownErrors.push(error);
      });
    }
    const [restoredRows] = await connection.query<RowDataPacket[]>(READ_COLLATION_SQL);
    console.log(`[manual-entry clashes] I14 attributes.Code collation after teardown: ${restoredRows[0].collationName}`);
    if (bodyError) throw bodyError;
    if (teardownErrors.length > 0) throw teardownErrors[0];
  });
});
