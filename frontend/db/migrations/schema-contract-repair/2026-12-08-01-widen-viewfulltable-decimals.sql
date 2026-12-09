-- =====================================================================================
-- Migration 2026-12-08-01: widen viewfulltable's eight DECIMAL(10,6) copies to DECIMAL(12,6)
-- =====================================================================================
-- MeasuredDBH, MeasuredHOM, StemLocalX, StemLocalY, QuadratStartX, QuadratStartY,
-- QuadratArea and PlotArea copy source columns that are DECIMAL(12,6), but were
-- created DECIMAL(10,6). The refresh uses INSERT IGNORE, so any value >= 10000
-- (a 12000 mm DBH, a 250000 m2 plot) was silently clipped to 9999.999999.
-- A column already wider than DECIMAL(12,6) is left alone; clipped rows are
-- corrected by the next refresh. The ALTER copies the table: writes block, reads continue.

SET @vft_exists := (
    SELECT COUNT(*) FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'viewfulltable'
);
SET @vft_narrow_clauses := (
    SELECT GROUP_CONCAT(
               CONCAT('MODIFY COLUMN `', COLUMN_NAME, '` DECIMAL(',
                      GREATEST(NUMERIC_PRECISION - NUMERIC_SCALE, 6) + GREATEST(NUMERIC_SCALE, 6), ',',
                      GREATEST(NUMERIC_SCALE, 6), ') ',
                      IF(IS_NULLABLE = 'YES', 'NULL', 'NOT NULL'))
               ORDER BY ORDINAL_POSITION SEPARATOR ', ')
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'viewfulltable'
      AND COLUMN_NAME IN ('MeasuredDBH', 'MeasuredHOM', 'StemLocalX', 'StemLocalY',
                          'QuadratStartX', 'QuadratStartY', 'QuadratArea', 'PlotArea')
      AND DATA_TYPE = 'decimal'
      AND (NUMERIC_PRECISION - NUMERIC_SCALE < 6 OR NUMERIC_SCALE < 6)
);
SET @ddl := IF(@vft_exists = 0,
    'SELECT ''viewfulltable does not exist in this schema; nothing to widen'' AS Status',
    IF(@vft_narrow_clauses IS NULL,
        'SELECT ''viewfulltable measurement, coordinate and area columns already wide enough'' AS Status',
        CONCAT('ALTER TABLE `viewfulltable` ', @vft_narrow_clauses)
    )
);
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SELECT 'Migration 2026-12-08-01 complete: viewfulltable decimals widened to DECIMAL(12,6).' AS Status;
