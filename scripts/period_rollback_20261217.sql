-- period_rollback_20261217.sql
-- Manual rollback script to restore period tables from the 2026-12-17 backup snapshots.
-- Executes DELETE before INSERT and safely resets sequences via setval if any exist.

BEGIN;

DELETE FROM couple_period_cycles;
DELETE FROM couple_period_daily_logs;
DELETE FROM couple_period_settings;

INSERT INTO couple_period_settings
SELECT * FROM couple_period_settings_bak_20261217;

INSERT INTO couple_period_cycles
SELECT * FROM couple_period_cycles_bak_20261217;

INSERT INTO couple_period_daily_logs
SELECT * FROM couple_period_daily_logs_bak_20261217;

-- Safely reset any attached serial/identity sequences (no-op for UUID PK tables)
DO $$
DECLARE
    tbl TEXT;
    seq_name TEXT;
    max_id BIGINT;
BEGIN
    FOREACH tbl IN ARRAY ARRAY['couple_period_settings', 'couple_period_cycles', 'couple_period_daily_logs'] LOOP
        seq_name := pg_get_serial_sequence(tbl, 'id');
        IF seq_name IS NOT NULL THEN
            EXECUTE format('SELECT MAX(id) FROM %I', tbl) INTO max_id;
            IF max_id IS NULL THEN
                PERFORM setval(seq_name, 1, FALSE);
            ELSE
                PERFORM setval(seq_name, max_id, TRUE);
            END IF;
        END IF;
    END LOOP;
END $$;

COMMIT;
