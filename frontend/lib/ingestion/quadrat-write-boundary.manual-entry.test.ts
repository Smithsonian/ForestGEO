import { describe, expect, it, vi } from 'vitest';
import type ConnectionManager from '@/lib/db/connectionmanager';
import type { FileRowSet } from '@/config/macros/formdetails';
import { MAX_GENERATED_QUADRATS } from '@/lib/provisioning/grid-generator';
import {
  describeQuadratsOutsidePlot,
  describeTooManyManualQuadratRows,
  describeUnusableManualQuadratRows,
  lockPlotForManualQuadratEntry,
  parseManualQuadratRows,
  PlotNotFoundError,
  QuadratGeometryValidationError,
  summarizeOverlapsIntroducedByQuadrats,
  toManualQuadratFileRow,
  toUsablePlotBounds,
  type ManualQuadratRow,
  type PlotBounds
} from './quadrat-write-boundary';

vi.mock('@/ailogger', () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const SCHEMA = 'forestgeo_testing';
const PLOT_ID = 7;
const TRANSACTION_ID = 'tx-manual-entry';
const ECHO_PREVIEW_LENGTH = 40;
const ELLIPSIS = '…';
const PLOT_500_BY_500: PlotBounds = { dimensionX: 500, dimensionY: 500 };

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { quadrat: 'Q1', startx: '0', starty: '0', dimx: '20', dimy: '20', area: '400', quadratshape: 'square', ...overrides };
}

function rowSet(...rows: unknown[]): FileRowSet {
  return Object.fromEntries(rows.map((entry, index) => [`row-${index + 1}`, entry])) as unknown as FileRowSet;
}

function longName(distinguishingLetter: string): string {
  return `${'N'.repeat(ECHO_PREVIEW_LENGTH)}${distinguishingLetter.repeat(20)}`;
}

function manualRow(overrides: Partial<ManualQuadratRow> = {}): ManualQuadratRow {
  return {
    rowID: 'row-1',
    rowNumber: 1,
    quadratName: 'Q1',
    startX: 0,
    startY: 0,
    dimensionX: 20,
    dimensionY: 20,
    area: null,
    quadratShape: null,
    ...overrides
  };
}

function connectionManagerReturning(rows: unknown[]) {
  const executeQuery = vi.fn().mockResolvedValue(rows);
  return { manager: { executeQuery } as unknown as ConnectionManager, executeQuery };
}

function storedQuadrat(name: string, overrides: Record<string, unknown> = {}) {
  return {
    QuadratID: 1,
    QuadratName: name,
    StartX: '0.000000',
    StartY: '0.000000',
    DimensionX: '20.000000',
    DimensionY: '20.000000',
    ...overrides
  };
}

describe('parseManualQuadratRows gives each unusable row exactly its own sentence', () => {
  it.each([
    { label: 'a row that is null', unusable: null, sentence: 'Row 2 is not a set of cells.' },
    {
      label: 'a cell that is neither text nor a number',
      unusable: row({ startx: true }),
      sentence: 'Row 2: a cell holds a value that is neither text nor a number.'
    },
    { label: 'a blank quadrat name', unusable: row({ quadrat: '   ' }), sentence: 'Row 2 has no quadrat name.' },
    {
      label: 'a fractional size',
      unusable: row({ quadrat: 'Q2', dimy: '7.25' }),
      sentence:
        'Row 2: Quadrat "Q2" has a fractional size (Dimension Y=7.25). Quadrat dimensions are stored as whole numbers, so enter Dimension X and Dimension Y as whole numbers.'
    },
    {
      label: 'a start that is not a number',
      unusable: row({ quadrat: 'S1TEXT', startx: 'abc' }),
      sentence: 'Row 2: Quadrat "S1TEXT": Start X, Start Y, Dimension X and Dimension Y must each be a number.'
    },
    {
      label: 'a size of zero',
      unusable: row({ quadrat: 'S1ZERO', dimx: '0' }),
      sentence: 'Row 2: Quadrat "S1ZERO": Dimension X and Dimension Y must be greater than zero.'
    },
    { label: 'an area that is not a number', unusable: row({ quadrat: 'S1AREA', area: 'big' }), sentence: 'Row 2: Quadrat "S1AREA": Area must be a number.' }
  ])('$label', ({ unusable, sentence }) => {
    const parsed = parseManualQuadratRows(rowSet(row(), unusable));

    expect(parsed.unusableRowMessages, `messages ${JSON.stringify(parsed.unusableRowMessages)}`).toEqual([sentence]);
    expect(
      parsed.usableRows.map(usable => usable.rowID),
      'the first row is usable and stays usable'
    ).toEqual(['row-1']);
  });

  it.each([
    { label: 'null', notACellSet: null },
    { label: 'an empty array', notACellSet: [] },
    { label: 'text', notACellSet: 'text' },
    { label: 'a number', notACellSet: 5 }
  ])('numbers a row that is $label by its place in the order sent and keeps its neighbours usable', ({ notACellSet }) => {
    const parsed = parseManualQuadratRows(rowSet(row({ quadrat: 'Q1' }), notACellSet, row({ quadrat: 'Q3' })));

    expect(parsed.unusableRowMessages).toEqual(['Row 2 is not a set of cells.']);
    expect(parsed.usableRows.map(usable => usable.quadratName)).toEqual(['Q1', 'Q3']);
  });

  it.each([
    { label: 'true', cell: true },
    { label: 'an array', cell: [5] },
    { label: 'an object', cell: {} }
  ])('makes a row unusable when a cell holds $label', ({ cell }) => {
    const parsed = parseManualQuadratRows(rowSet(row(), row({ quadrat: 'Q2', area: cell })));

    expect(parsed.unusableRowMessages, `messages ${JSON.stringify(parsed.unusableRowMessages)}`).toEqual([
      'Row 2: a cell holds a value that is neither text nor a number.'
    ]);
    expect(parsed.usableRows).toHaveLength(1);
  });

  it('names a row with two problems once', () => {
    const parsed = parseManualQuadratRows(rowSet(row(), row({ quadrat: 'Q2', dimy: '7.25', startx: 'abc' })));

    expect(parsed.unusableRowMessages, `messages ${JSON.stringify(parsed.unusableRowMessages)}`).toHaveLength(1);
    expect(parsed.unusableRowMessages[0]).toMatch(/^Row 2: /);
  });

  it.each([
    { label: 'padded text', startx: ' 10 ', expected: 10 },
    { label: 'exponent text', startx: '1e1', expected: 10 },
    { label: 'hexadecimal text', startx: '0x10', expected: 16 },
    { label: 'a number', startx: 10, expected: 10 }
  ])('reads Start X given as $label as $expected', ({ startx, expected }) => {
    const parsed = parseManualQuadratRows(rowSet(row({ startx })));

    expect(parsed.unusableRowMessages).toEqual([]);
    expect(parsed.usableRows[0].startX).toBe(expected);
  });

  it.each([
    { label: 'an empty string', cells: { area: '' }, expected: null },
    { label: 'null', cells: { area: null }, expected: null },
    { label: 'a padded number', cells: { area: ' 400 ' }, expected: 400 }
  ])('reads area given as $label as $expected', ({ cells, expected }) => {
    const parsed = parseManualQuadratRows(rowSet(row(cells)));

    expect(parsed.unusableRowMessages).toEqual([]);
    expect(parsed.usableRows[0].area).toBe(expected);
  });

  it('reads an absent area as null', () => {
    const { area: _absent, ...withoutArea } = row();

    const parsed = parseManualQuadratRows(rowSet(withoutArea));

    expect(parsed.unusableRowMessages).toEqual([]);
    expect(parsed.usableRows[0].area).toBeNull();
  });

  it('trims the name, and reads a blank shape as null', () => {
    const parsed = parseManualQuadratRows(rowSet(row({ quadrat: '  Q9 ', quadratshape: '  ' })));

    expect(parsed.usableRows[0].quadratName).toBe('Q9');
    expect(parsed.usableRows[0].quadratShape).toBeNull();
  });

  it('leaves a repeated name to the write: both rows are usable', () => {
    const parsed = parseManualQuadratRows(rowSet(row({ quadrat: 'Q1' }), row({ quadrat: 'Q1' })));

    expect(parsed.unusableRowMessages).toEqual([]);
    expect(parsed.usableRows.map(usable => usable.quadratName)).toEqual(['Q1', 'Q1']);
  });

  it('gives a usable row its key as rowID and its position from 1 as rowNumber', () => {
    const parsed = parseManualQuadratRows(rowSet(row({ quadrat: '' }), row({ quadrat: 'Q2' })));

    expect(parsed.usableRows.map(usable => ({ rowID: usable.rowID, rowNumber: usable.rowNumber }))).toEqual([{ rowID: 'row-2', rowNumber: 2 }]);
  });
});

describe('what a refusal echoes of a long name or size', () => {
  it('shows the first characters of two long zero-size names, with the row number telling them apart', () => {
    const first = longName('a');
    const second = longName('b');

    const parsed = parseManualQuadratRows(rowSet(row({ quadrat: first, dimx: '0' }), row({ quadrat: second, dimx: '0' })));

    const preview = `${'N'.repeat(ECHO_PREVIEW_LENGTH)}${ELLIPSIS}`;
    expect(parsed.unusableRowMessages, `messages ${JSON.stringify(parsed.unusableRowMessages)}`).toHaveLength(2);
    expect(parsed.unusableRowMessages[0]).toMatch(/^Row 1:/);
    expect(parsed.unusableRowMessages[1]).toMatch(/^Row 2:/);
    for (const message of parsed.unusableRowMessages) {
      expect(message).toContain(preview);
      expect(message).not.toContain(first);
      expect(message).not.toContain(second);
    }
  });

  it('shows a name of exactly the preview length whole, without an ellipsis', () => {
    const name = 'Z'.repeat(ECHO_PREVIEW_LENGTH);

    const parsed = parseManualQuadratRows(rowSet(row({ quadrat: name, dimx: '0' })));

    expect(parsed.unusableRowMessages).toHaveLength(1);
    expect(parsed.unusableRowMessages[0]).toContain(`"${name}"`);
    expect(parsed.unusableRowMessages[0]).not.toContain(ELLIPSIS);
  });

  it('keeps the whole name of a usable row and hands it on to the write', () => {
    const name = longName('a');

    const parsed = parseManualQuadratRows(rowSet(row({ quadrat: name })));

    expect(parsed.usableRows[0].quadratName).toBe(name);
    expect(toManualQuadratFileRow(parsed.usableRows[0]).quadrat).toBe(name);
  });

  it('judges a very long fractional size whole but shows only its first characters', () => {
    const longFractionalSize = `${'0'.repeat(45)}7.25`;

    const parsed = parseManualQuadratRows(rowSet(row({ quadrat: 'Q2', dimy: longFractionalSize })));

    expect(parsed.usableRows, 'the size is fractional, so the row is not usable').toEqual([]);
    expect(parsed.unusableRowMessages[0]).toContain(`Dimension Y=${'0'.repeat(ECHO_PREVIEW_LENGTH)}${ELLIPSIS}`);
    expect(parsed.unusableRowMessages[0]).not.toContain(longFractionalSize);
  });

  it('names a long quadrat outside the plot by its row number and a preview', () => {
    const name = longName('a');
    const parsed = parseManualQuadratRows(rowSet(row({ quadrat: '' }), row({ quadrat: 'Q2' }), row({ quadrat: name, startx: '600' })));

    const sentences = describeQuadratsOutsidePlot(parsed.usableRows, PLOT_500_BY_500);

    expect(sentences, `sentences ${JSON.stringify(sentences)}`).toHaveLength(1);
    expect(sentences[0]).toMatch(/^Row 3:/);
    expect(sentences[0]).toContain(`${'N'.repeat(ECHO_PREVIEW_LENGTH)}${ELLIPSIS}`);
    expect(sentences[0]).not.toContain(name);
  });
});

describe('toManualQuadratFileRow', () => {
  it('writes the parsed numbers as plain text and an unknown area as null', () => {
    const fileRow = toManualQuadratFileRow(manualRow({ quadratName: 'Q10', startX: 10, dimensionX: 20, area: null }));

    expect(fileRow).toMatchObject({ quadrat: 'Q10', startx: '10', starty: '0', dimx: '20', dimy: '20', area: null });
  });
});

describe('describeQuadratsOutsidePlot', () => {
  const OUTSIDE_SENTENCE = (rowNumber: number, name: string) =>
    `Row ${rowNumber}: Quadrat "${name}" does not fit inside the plot (500 by 500, measured from its south-west corner).`;

  it('names a quadrat that starts below zero and one that runs past either side, and not one that fits', () => {
    const rows = [
      manualRow({ rowNumber: 1, quadratName: 'NEGATIVE', startX: -5 }),
      manualRow({ rowNumber: 2, quadratName: 'PASTEAST', startX: 490, dimensionX: 20 }),
      manualRow({ rowNumber: 3, quadratName: 'PASTNORTH', startY: 490, dimensionY: 20 }),
      manualRow({ rowNumber: 4, quadratName: 'FITS', startX: 480, dimensionX: 20 })
    ];

    expect(describeQuadratsOutsidePlot(rows, PLOT_500_BY_500)).toEqual([
      OUTSIDE_SENTENCE(1, 'NEGATIVE'),
      OUTSIDE_SENTENCE(2, 'PASTEAST'),
      OUTSIDE_SENTENCE(3, 'PASTNORTH')
    ]);
  });

  it('checks nothing when the plot has no usable size', () => {
    expect(describeQuadratsOutsidePlot([manualRow({ startX: -5 })], null)).toEqual([]);
  });
});

describe('the whole-submission sentences', () => {
  it('lists every unusable row, however many, and never says "more"', () => {
    const messages = Array.from({ length: 21 }, (_, index) => `Row ${index + 1}: bad.`);

    const sentence = describeUnusableManualQuadratRows(messages);

    expect(sentence.startsWith('Nothing was saved. ')).toBe(true);
    expect(sentence).toContain('Row 21: bad.');
    expect(sentence).not.toContain('more');
  });

  it('states the row count and the limit when a submission is too large', () => {
    expect(describeTooManyManualQuadratRows(12000)).toBe(
      'This submission has 12000 quadrat rows; the most allowed in one Finalize is 10000. Nothing was saved.'
    );
  });
});

describe('toUsablePlotBounds', () => {
  it.each([
    { label: 'no plot row', plotRow: undefined },
    { label: 'a null width', plotRow: { DimensionX: null, DimensionY: 500 } },
    { label: 'a zero width', plotRow: { DimensionX: 0, DimensionY: 500 } },
    { label: 'a negative width', plotRow: { DimensionX: -1, DimensionY: 500 } }
  ])('is null for $label', ({ plotRow }) => {
    expect(toUsablePlotBounds(plotRow)).toBeNull();
  });

  it('reads decimal text from the database as numbers', () => {
    expect(toUsablePlotBounds({ DimensionX: '500.000000', DimensionY: '500.000000' })).toEqual({ dimensionX: 500, dimensionY: 500 });
  });
});

describe('lockPlotForManualQuadratEntry', () => {
  it('refuses a plot that does not exist with a PlotNotFoundError', async () => {
    const { manager } = connectionManagerReturning([]);

    const outcome = await lockPlotForManualQuadratEntry(manager, SCHEMA, PLOT_ID, TRANSACTION_ID).then(
      () => new Error('the lock was granted'),
      (error: unknown) => error
    );

    expect(outcome, `outcome ${String(outcome)}`).toBeInstanceOf(PlotNotFoundError);
  });

  it('returns null for a plot with no recorded size', async () => {
    const { manager } = connectionManagerReturning([{ DimensionX: null, DimensionY: null }]);

    await expect(lockPlotForManualQuadratEntry(manager, SCHEMA, PLOT_ID, TRANSACTION_ID)).resolves.toBeNull();
  });

  it('returns the plot size, reading the row with FOR UPDATE in the given transaction', async () => {
    const { manager, executeQuery } = connectionManagerReturning([{ DimensionX: '500.000000', DimensionY: '400.000000' }]);

    await expect(lockPlotForManualQuadratEntry(manager, SCHEMA, PLOT_ID, TRANSACTION_ID)).resolves.toEqual({ dimensionX: 500, dimensionY: 400 });

    const [statement, parameters, transactionID] = executeQuery.mock.calls[0];
    expect(statement, 'the plot row is locked so two Finalizes on one plot take turns').toContain('FOR UPDATE');
    expect(parameters).toEqual([PLOT_ID]);
    expect(transactionID).toBe(TRANSACTION_ID);
  });
});

describe('summarizeOverlapsIntroducedByQuadrats', () => {
  it('refuses a plot that would hold more quadrats than the limit, naming both numbers', async () => {
    const storedLayout = Array.from({ length: MAX_GENERATED_QUADRATS + 1 }, (_, index) =>
      storedQuadrat(`Q${index}`, { QuadratID: index, StartX: `${index * 20}.000000` })
    );
    const { manager } = connectionManagerReturning(storedLayout);

    const outcome = await summarizeOverlapsIntroducedByQuadrats(manager, SCHEMA, PLOT_ID, ['Q0'], TRANSACTION_ID).then(
      () => new Error('the oversized layout was accepted'),
      (error: unknown) => error
    );

    expect(outcome, `outcome ${String(outcome)}`).toBeInstanceOf(QuadratGeometryValidationError);
    expect((outcome as Error).message).toContain(String(MAX_GENERATED_QUADRATS + 1));
    expect((outcome as Error).message).toContain(String(MAX_GENERATED_QUADRATS));
  });

  it('does not report an overlap between two quadrats that were already stored', async () => {
    const { manager } = connectionManagerReturning([storedQuadrat('OLD1', { QuadratID: 1 }), storedQuadrat('OLD2', { QuadratID: 2, StartX: '10.000000' })]);

    await expect(summarizeOverlapsIntroducedByQuadrats(manager, SCHEMA, PLOT_ID, ['NEW'], TRANSACTION_ID)).resolves.toBeNull();
  });

  it('reports an overlap between a stored quadrat and an inserted one', async () => {
    const { manager } = connectionManagerReturning([storedQuadrat('OLD1', { QuadratID: 1 }), storedQuadrat('NEW1', { QuadratID: 2, StartX: '10.000000' })]);

    const summary = await summarizeOverlapsIntroducedByQuadrats(manager, SCHEMA, PLOT_ID, ['NEW1'], TRANSACTION_ID);

    expect(summary, 'NEW1 overlaps OLD1, so a summary is expected').not.toBeNull();
    expect(summary!.minimumPairCount).toBe(1);
    expect(summary!.pairs[0].message).toContain('OLD1');
    expect(summary!.pairs[0].message).toContain('NEW1');
  });

  it('leaves a stored row with malformed geometry out instead of failing', async () => {
    const { manager } = connectionManagerReturning([
      storedQuadrat('OLD1', { QuadratID: 1 }),
      storedQuadrat('BROKEN', { QuadratID: 2, StartX: null }),
      storedQuadrat('NEW1', { QuadratID: 3, StartX: '10.000000' })
    ]);

    const summary = await summarizeOverlapsIntroducedByQuadrats(manager, SCHEMA, PLOT_ID, ['NEW1'], TRANSACTION_ID);

    expect(summary, 'the sweep goes on without the broken row').not.toBeNull();
    expect(summary!.minimumPairCount).toBe(1);
  });

  it('credits only the inserted row, by its id, when a stored row has the same name with outer spaces', async () => {
    const { manager } = connectionManagerReturning([
      storedQuadrat(' Q1', { QuadratID: 1 }),
      storedQuadrat('Q2', { QuadratID: 2, StartX: '10.000000' }),
      storedQuadrat('Q1', { QuadratID: 3, StartX: '300.000000', StartY: '300.000000' })
    ]);
    const insertedQuadratIDs = [3];

    const summary = await summarizeOverlapsIntroducedByQuadrats(manager, SCHEMA, PLOT_ID, insertedQuadratIDs as never, TRANSACTION_ID);

    expect(summary, 'the inserted Q1 (id 3) overlaps nothing; the stored " Q1" (id 1) was not inserted by this Finalize').toBeNull();
  });

  it('matches an inserted name to the stored name whatever its case', async () => {
    const { manager } = connectionManagerReturning([storedQuadrat('Q02', { QuadratID: 1 }), storedQuadrat('S1OVER', { QuadratID: 2, StartX: '10.000000' })]);

    const summary = await summarizeOverlapsIntroducedByQuadrats(manager, SCHEMA, PLOT_ID, ['s1over'], TRANSACTION_ID);

    expect(summary, 's1over is the stored S1OVER, which overlaps Q02').not.toBeNull();
    expect(summary!.pairs[0].message).toContain('S1OVER');
    expect(summary!.pairs[0].message).toContain('Q02');
  });
});
