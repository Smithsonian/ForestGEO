-- Migration 2026-12-08-02: repair the two "new stems" statistics queries.
--
-- They matched StemGUID across censuses (every census assigns new StemGUIDs), the list covered
-- every census of the plot, and the most/least count joined stems twice. A stem is now new
-- unless the previous census has an active, measured stem with the same StemCrossID or the
-- same TreeTag + StemTag.
--
-- GUARDED: only a whitespace-normalised, BINARY exact match of the old text is replaced (its
-- cached last run is cleared); a missing row is inserted; anything else is a site customisation
-- and stays. Repaired and inserted rows no longer match the old text, so a rerun changes nothing.

SET @q1_name := 'Number of new stems, grouped by quadrat, and then by census';
SET @q1_old_norm := 'WITH current_census AS (SELECT PlotID, PlotCensusNumber FROM ${schema}.census WHERE CensusID = ${currentCensusID} AND IsActive = 1), previous_census AS (SELECT c2.CensusID FROM ${schema}.census AS c2 JOIN current_census AS cc ON c2.PlotID = cc.PlotID AND c2.PlotCensusNumber = cc.PlotCensusNumber - 1 AND c2.IsActive = 1) SELECT q.QuadratName, s_current.StemTag, t.TreeTag, s_current.LocalX, s_current.LocalY FROM ${schema}.census c_current JOIN current_census AS cc ON cc.PlotID = c_current.PlotID JOIN ${schema}.stems AS s_current ON s_current.CensusID = c_current.CensusID AND s_current.IsActive = 1 JOIN ${schema}.quadrats q ON q.QuadratID = s_current.QuadratID JOIN ${schema}.trees t ON t.TreeID = s_current.TreeID and t.CensusID = c_current.CensusID JOIN ${schema}.coremeasurements cm_current ON cm_current.StemGUID = s_current.StemGUID AND cm_current.CensusID = s_current.CensusID AND cm_current.IsActive = 1 WHERE c_current.IsActive = 1 AND c_current.PlotID = ${currentPlotID} AND NOT EXISTS (SELECT 1 FROM ${schema}.coremeasurements AS cm_last WHERE cm_last.StemGUID = s_current.StemGUID AND cm_last.CensusID = (SELECT CensusID FROM previous_census) AND cm_last.IsActive = 1) ORDER BY q.QuadratName, s_current.StemTag;';
SET @q1_fixed := 'WITH current_census AS (SELECT CensusID, PlotID, PlotCensusNumber
                        FROM ${schema}.census
                        WHERE CensusID = ${currentCensusID}
                          AND PlotID = ${currentPlotID}
                          AND IsActive = 1),
     previous_stems AS (SELECT s.StemCrossID, t.TreeTag, COALESCE(s.StemTag, \'\') AS StemTag
                        FROM current_census AS cc
                                 JOIN ${schema}.census AS c_previous
                                      ON c_previous.PlotID = cc.PlotID
                                          AND c_previous.PlotCensusNumber = cc.PlotCensusNumber - 1
                                          AND c_previous.IsActive = 1
                                 JOIN ${schema}.stems AS s
                                      ON s.CensusID = c_previous.CensusID
                                          AND s.IsActive = 1
                                 JOIN ${schema}.trees AS t
                                      ON t.TreeID = s.TreeID
                                          AND t.CensusID = s.CensusID
                        WHERE EXISTS (SELECT 1
                                      FROM ${schema}.coremeasurements AS cm
                                      WHERE cm.StemGUID = s.StemGUID
                                        AND cm.CensusID = s.CensusID
                                        AND cm.IsActive = 1))
SELECT q.QuadratName,
       s_current.StemTag,
       t.TreeTag,
       s_current.LocalX,
       s_current.LocalY
FROM current_census AS cc
         JOIN ${schema}.stems AS s_current
              ON s_current.CensusID = cc.CensusID
                  AND s_current.IsActive = 1
         JOIN ${schema}.quadrats q
              ON q.QuadratID = s_current.QuadratID
         JOIN ${schema}.trees t
              ON t.TreeID = s_current.TreeID
                  AND t.CensusID = s_current.CensusID
WHERE EXISTS (SELECT 1
              FROM ${schema}.coremeasurements AS cm_current
              WHERE cm_current.StemGUID = s_current.StemGUID
                AND cm_current.CensusID = s_current.CensusID
                AND cm_current.IsActive = 1)
  AND NOT EXISTS (SELECT 1 FROM previous_stems AS ps WHERE ps.StemCrossID = s_current.StemCrossID)
  AND NOT EXISTS (SELECT 1
                  FROM previous_stems AS ps
                  WHERE ps.TreeTag = t.TreeTag
                    AND ps.StemTag = COALESCE(s_current.StemTag, \'\'))
ORDER BY q.QuadratName, t.TreeTag, s_current.StemTag;';
SET @q1_fixed_norm := TRIM(REGEXP_REPLACE(@q1_fixed, '\\s+', ' '));
SET @q1_description := 'Finds new stems by quadrat for the current census';

UPDATE postvalidationqueries
   SET QueryDefinition = @q1_fixed,
       LastRunAt = NULL,
       LastRunResult = NULL,
       LastRunStatus = NULL,
       LastRunPlotID = NULL,
       LastRunCensusID = NULL
 WHERE CAST(QueryName AS BINARY) = CAST(@q1_name AS BINARY)
   AND CAST(TRIM(REGEXP_REPLACE(QueryDefinition, '\\s+', ' ')) AS BINARY) = CAST(@q1_old_norm AS BINARY);
SET @q1_repaired := ROW_COUNT();

INSERT INTO postvalidationqueries (QueryName, QueryDefinition, Description, IsEnabled)
SELECT @q1_name, @q1_fixed, @q1_description, TRUE
WHERE NOT EXISTS (
  SELECT 1 FROM postvalidationqueries WHERE CAST(QueryName AS BINARY) = CAST(@q1_name AS BINARY)
);
SET @q1_inserted := ROW_COUNT();

SET @q1_customized := (
  SELECT COUNT(*) FROM postvalidationqueries
   WHERE CAST(QueryName AS BINARY) = CAST(@q1_name AS BINARY)
     AND NOT (CAST(TRIM(REGEXP_REPLACE(COALESCE(QueryDefinition, ''), '\\s+', ' ')) AS BINARY) <=> CAST(@q1_fixed_norm AS BINARY))
);

SET @q2_name := 'Determining which quadrats have the most and least number of new stems for the current census';
SET @q2_old_norm := 'WITH current_census AS (SELECT CensusID AS currentID, PlotID, PlotCensusNumber FROM ${schema}.census WHERE CensusID = ${currentCensusID} AND PlotID = ${currentPlotID} AND IsActive = 1), previous_census AS (SELECT c2.CensusID AS previousID FROM ${schema}.census AS c2 JOIN current_census AS cc ON c2.PlotID = cc.PlotID AND c2.PlotCensusNumber = cc.PlotCensusNumber - 1 AND c2.IsActive = 1), NewStems AS (SELECT s_current.QuadratID, s_current.StemGUID FROM ${schema}.stems AS s_current JOIN ${schema}.coremeasurements AS cm_current ON cm_current.StemGUID = s_current.StemGUID AND cm_current.CensusID = (SELECT currentID FROM current_census) AND cm_current.IsActive = 1 WHERE s_current.IsActive = 1 AND NOT EXISTS (SELECT 1 FROM ${schema}.coremeasurements AS cm_last WHERE cm_last.StemGUID = s_current.StemGUID AND cm_last.CensusID = (SELECT previousID FROM previous_census) AND cm_last.IsActive = 1)), NewStemCounts AS (SELECT q.QuadratName, COUNT(ns.StemGUID) AS NewStemCount FROM ${schema}.stems s JOIN NewStems AS ns ON ns.QuadratID = s.QuadratID AND s.CensusID = (SELECT currentID FROM current_census) JOIN ${schema}.quadrats q on q.QuadratID = s.QuadratID GROUP BY q.QuadratID, q.QuadratName), LeastNewStems AS (SELECT \'Least New Stems\' AS StemType, QuadratName, NewStemCount FROM NewStemCounts ORDER BY NewStemCount, QuadratName LIMIT 1), MostNewStems AS (SELECT \'Most New Stems\' AS StemType, QuadratName, NewStemCount FROM NewStemCounts ORDER BY NewStemCount DESC, QuadratName DESC LIMIT 1) SELECT * FROM LeastNewStems UNION ALL SELECT * FROM MostNewStems;';
SET @q2_fixed := 'WITH current_census AS (SELECT CensusID, PlotID, PlotCensusNumber
                        FROM ${schema}.census
                        WHERE CensusID = ${currentCensusID}
                          AND PlotID = ${currentPlotID}
                          AND IsActive = 1),
     previous_stems AS (SELECT s.StemCrossID, t.TreeTag, COALESCE(s.StemTag, \'\') AS StemTag
                        FROM current_census AS cc
                                 JOIN ${schema}.census AS c_previous
                                      ON c_previous.PlotID = cc.PlotID
                                          AND c_previous.PlotCensusNumber = cc.PlotCensusNumber - 1
                                          AND c_previous.IsActive = 1
                                 JOIN ${schema}.stems AS s
                                      ON s.CensusID = c_previous.CensusID
                                          AND s.IsActive = 1
                                 JOIN ${schema}.trees AS t
                                      ON t.TreeID = s.TreeID
                                          AND t.CensusID = s.CensusID
                        WHERE EXISTS (SELECT 1
                                      FROM ${schema}.coremeasurements AS cm
                                      WHERE cm.StemGUID = s.StemGUID
                                        AND cm.CensusID = s.CensusID
                                        AND cm.IsActive = 1)),
     NewStems AS (SELECT s_current.StemGUID,
                         s_current.QuadratID
                  FROM current_census AS cc
                           JOIN ${schema}.stems AS s_current
                                ON s_current.CensusID = cc.CensusID
                                    AND s_current.IsActive = 1
                           JOIN ${schema}.trees AS t
                                ON t.TreeID = s_current.TreeID
                                    AND t.CensusID = s_current.CensusID
                  WHERE EXISTS (SELECT 1
                                FROM ${schema}.coremeasurements AS cm_current
                                WHERE cm_current.StemGUID = s_current.StemGUID
                                  AND cm_current.CensusID = s_current.CensusID
                                  AND cm_current.IsActive = 1)
                    AND NOT EXISTS (SELECT 1 FROM previous_stems AS ps WHERE ps.StemCrossID = s_current.StemCrossID)
                    AND NOT EXISTS (SELECT 1
                                    FROM previous_stems AS ps
                                    WHERE ps.TreeTag = t.TreeTag
                                      AND ps.StemTag = COALESCE(s_current.StemTag, \'\'))),
     NewStemCounts AS (SELECT q.QuadratName,
                              COUNT(*) AS NewStemCount
                       FROM NewStems AS ns
                                JOIN ${schema}.quadrats AS q ON q.QuadratID = ns.QuadratID
                       GROUP BY q.QuadratID, q.QuadratName),
     LeastNewStems AS (SELECT \'Least New Stems\' AS StemType,
                              QuadratName,
                              NewStemCount
                       FROM NewStemCounts
                       ORDER BY NewStemCount, QuadratName
                       LIMIT 1),
     MostNewStems AS (SELECT \'Most New Stems\' AS StemType,
                             QuadratName,
                             NewStemCount
                      FROM NewStemCounts
                      ORDER BY NewStemCount DESC, QuadratName DESC
                      LIMIT 1)
SELECT *
FROM LeastNewStems
UNION ALL
SELECT *
FROM MostNewStems;';
SET @q2_fixed_norm := TRIM(REGEXP_REPLACE(@q2_fixed, '\\s+', ' '));
SET @q2_description := 'Finds quadrats with most and least new stems. Useful for determining overall growth or changes from census to census';

UPDATE postvalidationqueries
   SET QueryDefinition = @q2_fixed,
       LastRunAt = NULL,
       LastRunResult = NULL,
       LastRunStatus = NULL,
       LastRunPlotID = NULL,
       LastRunCensusID = NULL
 WHERE CAST(QueryName AS BINARY) = CAST(@q2_name AS BINARY)
   AND CAST(TRIM(REGEXP_REPLACE(QueryDefinition, '\\s+', ' ')) AS BINARY) = CAST(@q2_old_norm AS BINARY);
SET @q2_repaired := ROW_COUNT();

INSERT INTO postvalidationqueries (QueryName, QueryDefinition, Description, IsEnabled)
SELECT @q2_name, @q2_fixed, @q2_description, TRUE
WHERE NOT EXISTS (
  SELECT 1 FROM postvalidationqueries WHERE CAST(QueryName AS BINARY) = CAST(@q2_name AS BINARY)
);
SET @q2_inserted := ROW_COUNT();

SET @q2_customized := (
  SELECT COUNT(*) FROM postvalidationqueries
   WHERE CAST(QueryName AS BINARY) = CAST(@q2_name AS BINARY)
     AND NOT (CAST(TRIM(REGEXP_REPLACE(COALESCE(QueryDefinition, ''), '\\s+', ' ')) AS BINARY) <=> CAST(@q2_fixed_norm AS BINARY))
);

SELECT @q1_name AS QueryName, @q1_repaired AS RowsRepaired, @q1_inserted AS RowsInserted, @q1_customized AS RowsSkippedCustomized
UNION ALL
SELECT @q2_name, @q2_repaired, @q2_inserted, @q2_customized;

SELECT CONCAT(
  'Migration 2026-12-08-02 complete: ',
  (@q1_repaired + @q2_repaired), ' repaired, ',
  (@q1_inserted + @q2_inserted), ' inserted, ',
  (@q1_customized + @q2_customized), ' left untouched as site customizations.'
) AS Status;
