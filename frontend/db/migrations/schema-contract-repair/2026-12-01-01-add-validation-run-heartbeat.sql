-- =====================================================================================
-- Migration 2026-12-01-01: validation_runs.LastHeartbeatAt
-- =====================================================================================
-- A validation run was judged alive from StartedAt alone. A run whose browser tab was
-- closed blocked every later validation, edit, undo, clear and Revisions apply of its
-- census for 15 minutes, and a run that was alive but older than 15 minutes could be
-- taken over by any page load (#611).
--
-- The driver of a run now writes this column on a timer. NULL means "this run's driver
-- sends no heartbeats": a tab still on pre-deploy JavaScript, or the live site until it
-- is promoted. Such a run keeps the StartedAt rule. That is why the column is nullable
-- with no default: a non-null default would make every such run read dead once the
-- heartbeat timeout had passed since it started, while it is still running.
--
-- ADD COLUMN on InnoDB runs in-place and permits concurrent DML. Existing rows get NULL.

SET @column_exists := (
    SELECT COUNT(*) FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'validation_runs'
      AND COLUMN_NAME = 'LastHeartbeatAt'
);
SET @table_exists := (
    SELECT COUNT(*) FROM information_schema.TABLES
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'validation_runs'
);
SET @ddl := IF(@table_exists = 0,
    'SELECT ''validation_runs does not exist in this schema; nothing to repair'' AS Status',
    IF(@column_exists > 0,
        'SELECT ''validation_runs.LastHeartbeatAt already present'' AS Status',
        'ALTER TABLE `validation_runs` ADD COLUMN `LastHeartbeatAt` DATETIME NULL DEFAULT NULL AFTER `StartedAt`'
    )
);
PREPARE stmt FROM @ddl; EXECUTE stmt; DEALLOCATE PREPARE stmt;

SELECT 'Migration 2026-12-01-01 complete: validation run heartbeat column ensured.' AS Status;
