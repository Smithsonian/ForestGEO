-- =====================================================================================
-- Migration 2026-12-11-01: drop the site-wide quadrats signature index uq_quadrats_full
-- =====================================================================================
-- uq_quadrats_full is UNIQUE on quadrats.unique_sig, which joins QuadratName, StartX,
-- StartY, DimensionX, DimensionY, Area, QuadratShape and IsActive but not PlotID. Two
-- plots of one site therefore could not hold the same quadrat: on dev on 2026-12-11 a
-- Revisions quadrat upload into a second Testing_Large plot, with the same rows as the
-- first plot, failed on this index with a bare 503 and wrote nothing.
--
-- The per-plot keys already say what a plot must not repeat:
--   uq_quadrats_active_name (PlotID, QuadratName, IsActive)   -- migration 47
--   unique_full_quadrat     (PlotID, QuadratName, StartX, StartY, DimensionX,
--                            DimensionY, Area, IsActive)
-- For a quadrat with a plot and a name, uq_quadrats_full refused nothing within its plot
-- that uq_quadrats_active_name allows, so dropping it lifts only the cross-plot refusal.
-- The one other change: two rows with a NULL PlotID or a NULL QuadratName and otherwise
-- equal values are no longer refused (a NULL in a key never collides); the upload and
-- manual-entry writers refuse a blank name and always set PlotID. Migration 45 removed uq_personnel_full
-- for the same reason. The INVISIBLE unique_sig column stays: it is used by nothing but
-- this index, and dropping a STORED generated column would rebuild the table.
--
-- DROP INDEX on InnoDB is in-place and metadata-only; no rows are read or changed.
-- One DDL statement, no transaction. Idempotent: a schema without the index is skipped.

SET @idx_exists := (
    SELECT COUNT(*) FROM information_schema.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME   = 'quadrats'
      AND INDEX_NAME   = 'uq_quadrats_full'
);

SET @ddl := IF(@idx_exists > 0,
    'ALTER TABLE quadrats DROP INDEX uq_quadrats_full',
    'SELECT ''uq_quadrats_full already absent'' AS Status'
);

PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SELECT 'Migration 2026-12-11-01 complete: uq_quadrats_full ensured absent.' AS Status;
