/**
 * Shared SQL for the dashboard "Total Trees" / "Total Stems" tiles.
 *
 * Both dashboardmetrics route files (the aggregated `all` endpoint and the
 * legacy per-metric endpoint) must count the SAME thing, so the SQL lives
 * here once instead of being copy-pasted twice and drifting.
 *
 * A stem/tree counts only while it has at least one active (IsActive = 1)
 * measurement in the selected census, scoped to the selected plot. Counts
 * shrink the moment a measurement is hard-deleted, without mutating the
 * `stems`/`trees` identity rows themselves. Failed/unresolved measurements
 * (`cm.StemGUID IS NULL`) are excluded for free by the inner join to `stems`.
 *
 * Parameter contract: the two count builders bind positional parameters in the
 * order [censusID, plotID].
 */

export function buildMeasuredStemCountSql(schema: string): string {
  return `SELECT COUNT(DISTINCT s.StemGUID) AS CountStems
          FROM ${schema}.coremeasurements cm
          JOIN ${schema}.stems s ON cm.StemGUID = s.StemGUID AND s.CensusID = cm.CensusID
          JOIN ${schema}.census c ON cm.CensusID = c.CensusID
          WHERE cm.CensusID = ? AND c.PlotID = ?
            AND cm.IsActive = 1 AND s.IsActive = 1 AND c.IsActive = 1`;
}

export function buildMeasuredTreeCountSql(schema: string): string {
  return `SELECT COUNT(DISTINCT t.TreeID) AS CountTrees
          FROM ${schema}.coremeasurements cm
          JOIN ${schema}.stems s ON cm.StemGUID = s.StemGUID AND s.CensusID = cm.CensusID
          JOIN ${schema}.trees t ON s.TreeID = t.TreeID AND t.CensusID = cm.CensusID
          JOIN ${schema}.census c ON cm.CensusID = c.CensusID
          WHERE cm.CensusID = ? AND c.PlotID = ?
            AND cm.IsActive = 1 AND s.IsActive = 1 AND t.IsActive = 1 AND c.IsActive = 1`;
}

/** Trees with more than one distinct measured stem. Needs a `measured_stems` CTE in scope. */
export const MULTI_STEM_TREES_SUBQUERY = `(SELECT COUNT(*) FROM (
               SELECT TreeTag FROM measured_stems GROUP BY TreeTag HAVING COUNT(DISTINCT StemTag) > 1
             ) multi)`;

/** Earlier by census number, because older censuses can be entered later. Matches the upload's stem labels. Binds [plotID, censusID]. */
function earlierCensusCondition(schema: string): string {
  return `c.PlotID = ? AND c.IsActive = 1 AND c.PlotCensusNumber < (SELECT PlotCensusNumber FROM ${schema}.census WHERE CensusID = ?)`;
}

/** PrevCensusID is null on a plot's first census. Binds [plotID, censusID]. */
export function buildPreviousCensusSql(schema: string): string {
  return `SELECT MAX(c.CensusID) as PrevCensusID FROM ${schema}.census c WHERE ${earlierCensusCondition(schema)}`;
}

/**
 * Old-stem, multi-stem and new-recruit counts for a census that has an earlier one. A stem counts as
 * old when ANY earlier census of the plot has its tags, so a census that missed it changes nothing.
 * EXISTS probes the tag indexes; joining the distinct tags of every earlier census took twice as long.
 *
 * Binds [censusID, censusID, plotID, censusID, plotID, censusID].
 */
export function buildStemTypesComparisonSql(schema: string): string {
  const earlierCensus = earlierCensusCondition(schema);
  return `
          WITH measured_stems AS (
            SELECT DISTINCT s.StemGUID, t.TreeTag, s.StemTag
            FROM ${schema}.coremeasurements cm
            JOIN ${schema}.stems s ON cm.StemGUID = s.StemGUID
            JOIN ${schema}.trees t ON s.TreeID = t.TreeID
            WHERE cm.CensusID = ? AND s.CensusID = ?
              AND cm.IsActive = 1 AND s.IsActive = 1 AND t.IsActive = 1
          ),
          stem_history AS (
            SELECT
              EXISTS (
                SELECT 1
                FROM ${schema}.trees t_earlier
                JOIN ${schema}.census c ON c.CensusID = t_earlier.CensusID
                JOIN ${schema}.stems s_earlier ON s_earlier.TreeID = t_earlier.TreeID AND s_earlier.CensusID = t_earlier.CensusID
                WHERE t_earlier.TreeTag = ms.TreeTag AND s_earlier.StemTag = ms.StemTag
                  AND ${earlierCensus}
                  AND t_earlier.IsActive = 1 AND s_earlier.IsActive = 1
              ) AS StemSeenEarlier,
              EXISTS (
                SELECT 1
                FROM ${schema}.trees t_earlier
                JOIN ${schema}.census c ON c.CensusID = t_earlier.CensusID
                WHERE t_earlier.TreeTag = ms.TreeTag
                  AND ${earlierCensus}
                  AND t_earlier.IsActive = 1
              ) AS TreeSeenEarlier
            FROM measured_stems ms
          )
          SELECT
            COALESCE(SUM(StemSeenEarlier), 0) AS CountOldStems,
            ${MULTI_STEM_TREES_SUBQUERY} AS CountMultiStems,
            COALESCE(SUM(NOT TreeSeenEarlier), 0) AS CountNewRecruits
          FROM stem_history
        `;
}
