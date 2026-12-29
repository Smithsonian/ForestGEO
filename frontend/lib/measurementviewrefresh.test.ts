import { describe, expect, it, vi } from 'vitest';
import {
  refreshMeasurementsSummaryForCoreMeasurements,
  refreshMeasurementsSummaryForScope,
  refreshMeasurementViewsForCoreMeasurements,
  refreshViewFullTableForCoreMeasurements,
  refreshViewFullTableForScope
} from './measurementviewrefresh';

function makeConnectionManager() {
  return {
    executeQuery: vi.fn(async () => [])
  } as any;
}

function normalizeRefreshFilter(sql: string): string {
  return sql
    .replace(/\s+WHERE ca\.CoreMeasurementID IN \([^)]+\)/g, '')
    .replace(/\s+AND mel\.MeasurementID IN \([^)]+\)/g, '')
    .replace(/WHERE c\.PlotID = \?\s+AND cm\.CensusID = \?/g, 'WHERE <FILTER>')
    .replace(/WHERE cm\.CoreMeasurementID IN \([^)]+\)/g, 'WHERE <FILTER>');
}

const BATCH_SIZE = 1000;

type RecordedCall = [sql: string, params: unknown[], transactionID?: string];

function recordedCalls(cm: ReturnType<typeof makeConnectionManager>): RecordedCall[] {
  return cm.executeQuery.mock.calls;
}

function idsUpTo(count: number): number[] {
  return Array.from({ length: count }, (_, index) => index + 1);
}

function expectOneValuePerPlaceholder(calls: RecordedCall[]): void {
  for (const [sql, params] of calls) {
    expect(sql.split('?').length - 1, `placeholders and bound values in ${sql.slice(0, 80)}`).toBe(params.length);
  }
}

describe('measurement view refresh', () => {
  it('refreshes both derived views by CoreMeasurementID without scope-wide deletes', async () => {
    const cm = makeConnectionManager();

    await refreshMeasurementViewsForCoreMeasurements(cm, 'forestgeo_testing', [7, 3, 7, 0], 'tx-1');

    expect(cm.executeQuery).toHaveBeenCalledTimes(4);
    expect(cm.executeQuery).toHaveBeenNthCalledWith(1, 'DELETE FROM `forestgeo_testing`.measurementssummary WHERE CoreMeasurementID IN (?, ?)', [3, 7], 'tx-1');
    expect(cm.executeQuery.mock.calls[1][0]).toContain('INSERT IGNORE INTO `forestgeo_testing`.measurementssummary');
    expect(cm.executeQuery.mock.calls[1][0]).toContain('WHERE cm.CoreMeasurementID IN (?, ?)');
    expect(cm.executeQuery.mock.calls[1][0]).toContain('WHERE ca.CoreMeasurementID IN (?, ?)');
    expect(cm.executeQuery.mock.calls[1][0]).toContain('AND mel.MeasurementID IN (?, ?)');
    expect(cm.executeQuery.mock.calls[1][1]).toEqual([3, 7, 3, 7, 3, 7]);
    expect(cm.executeQuery).toHaveBeenNthCalledWith(3, 'DELETE FROM `forestgeo_testing`.viewfulltable WHERE CoreMeasurementID IN (?, ?)', [3, 7], 'tx-1');
    expect(cm.executeQuery.mock.calls[3][0]).toContain('INSERT IGNORE INTO `forestgeo_testing`.viewfulltable');
    expect(cm.executeQuery.mock.calls[3][0]).toContain('WHERE cm.CoreMeasurementID IN (?, ?)');
    expect(cm.executeQuery.mock.calls[3][0]).toContain('WHERE ca.CoreMeasurementID IN (?, ?)');
    expect(cm.executeQuery.mock.calls[3][1]).toEqual([3, 7, 3, 7]);
    expectOneValuePerPlaceholder(recordedCalls(cm));
  });

  it('does nothing when no valid CoreMeasurementIDs are provided', async () => {
    const cm = makeConnectionManager();

    await refreshMeasurementViewsForCoreMeasurements(cm, 'forestgeo_testing', [0, -1, Number.NaN], 'tx-1');

    expect(cm.executeQuery).not.toHaveBeenCalled();
  });

  it('adds no row ID filter to a scope refresh', async () => {
    const cm = makeConnectionManager();

    await refreshMeasurementsSummaryForScope(cm, 'forestgeo_testing', 17, 42, 'tx-1');
    await refreshViewFullTableForScope(cm, 'forestgeo_testing', 17, 42, 'tx-1');

    for (const [sql] of recordedCalls(cm)) {
      expect(sql).not.toMatch(/(CoreMeasurementID|MeasurementID) IN \(/);
    }
    expectOneValuePerPlaceholder(recordedCalls(cm));
  });

  it.each([
    [BATCH_SIZE, 1],
    [BATCH_SIZE + 1, 2]
  ])('refreshes %i distinct rows in %i batch(es) per table, each row once, in the same transaction', async (rowCount, batchCount) => {
    const cm = makeConnectionManager();
    const ids = idsUpTo(rowCount);
    const batches = Array.from({ length: batchCount }, (_, batch) => ids.slice(batch * BATCH_SIZE, (batch + 1) * BATCH_SIZE));

    await refreshMeasurementViewsForCoreMeasurements(cm, 'forestgeo_testing', [...ids, ...ids].reverse(), 'tx-1');

    const calls = recordedCalls(cm);
    expect(calls).toHaveLength(batchCount * 4);
    expect(new Set(calls.map(([, , transactionID]) => transactionID))).toEqual(new Set(['tx-1']));
    for (const [table, idListCopies] of [
      ['measurementssummary', 3],
      ['viewfulltable', 2]
    ] as const) {
      const statements = calls.filter(([sql]) => sql.includes(`\`forestgeo_testing\`.${table} `));
      expect(
        statements.map(([sql, params]) => [sql.split(' ')[0], params]),
        `${table}: a DELETE then an INSERT per batch, every ID copy from that batch`
      ).toEqual(
        batches.flatMap(batch => [
          ['DELETE', batch],
          ['INSERT', Array.from({ length: idListCopies }, () => batch).flat()]
        ])
      );
    }
    expectOneValuePerPlaceholder(calls);
  });

  it.each([
    ['measurementssummary', refreshMeasurementsSummaryForCoreMeasurements],
    ['viewfulltable', refreshViewFullTableForCoreMeasurements]
  ])('%s rejects with the failure of the second batch and runs nothing after it', async (_table, refresh) => {
    const cm = makeConnectionManager();
    const failure = new Error('second batch');
    cm.executeQuery.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockRejectedValueOnce(failure);

    await expect(refresh(cm, 'forestgeo_testing', idsUpTo(BATCH_SIZE + 1), 'tx-1')).rejects.toBe(failure);

    expect(cm.executeQuery).toHaveBeenCalledTimes(3);
  });

  it('uses the same measurementssummary projection for scope and targeted refreshes', async () => {
    const scopeCM = makeConnectionManager();
    const targetedCM = makeConnectionManager();

    await refreshMeasurementsSummaryForScope(scopeCM, 'forestgeo_testing', 17, 42, 'tx-1');
    await refreshMeasurementsSummaryForCoreMeasurements(targetedCM, 'forestgeo_testing', [101], 'tx-1');

    const scopeInsert = scopeCM.executeQuery.mock.calls[1][0] as string;
    const targetedInsert = targetedCM.executeQuery.mock.calls[1][0] as string;
    expect(normalizeRefreshFilter(targetedInsert)).toBe(normalizeRefreshFilter(scopeInsert));
  });

  it('uses the same viewfulltable projection for scope and targeted refreshes', async () => {
    const scopeCM = makeConnectionManager();
    const targetedCM = makeConnectionManager();

    await refreshViewFullTableForScope(scopeCM, 'forestgeo_testing', 17, 42, 'tx-1');
    await refreshViewFullTableForCoreMeasurements(targetedCM, 'forestgeo_testing', [101], 'tx-1');

    const scopeInsert = scopeCM.executeQuery.mock.calls[1][0] as string;
    const targetedInsert = targetedCM.executeQuery.mock.calls[1][0] as string;
    expect(normalizeRefreshFilter(targetedInsert)).toBe(normalizeRefreshFilter(scopeInsert));
  });

  it('projects StemPlotX/StemPlotY into measurementssummary preferring the row-level snapshot', async () => {
    const cm = makeConnectionManager();

    await refreshMeasurementsSummaryForScope(cm, 'forestgeo_testing', 17, 42, 'tx-1');

    const insertSql = cm.executeQuery.mock.calls[1][0] as string;
    expect(insertSql).toContain('StemPlotX,');
    expect(insertSql).toContain('StemPlotY,');
    expect(insertSql).toContain('COALESCE(cm.RawPlotX, st.PlotX)                      AS StemPlotX');
    expect(insertSql).toContain('COALESCE(cm.RawPlotY, st.PlotY)                      AS StemPlotY');
  });

  it('projects StemPlotX/StemPlotY into viewfulltable preferring the row-level snapshot', async () => {
    const cm = makeConnectionManager();

    await refreshViewFullTableForScope(cm, 'forestgeo_testing', 17, 42, 'tx-1');

    const insertSql = cm.executeQuery.mock.calls[1][0] as string;
    expect(insertSql).toContain('StemPlotX,');
    expect(insertSql).toContain('StemPlotY,');
    expect(insertSql).toContain('COALESCE(cm.RawPlotX, s.PlotX)                      AS StemPlotX');
    expect(insertSql).toContain('COALESCE(cm.RawPlotY, s.PlotY)                      AS StemPlotY');
  });
});
