-- 041_period_flo_flex.sql
-- Flo Premium flexibility flags (idempotent)
-- Safe for repeated execution by src/migrations/run.js.

ALTER TABLE couple_period_settings
    ADD COLUMN IF NOT EXISTS is_irregular BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS late_snooze_until DATE DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS last_prompt_dismissed_date DATE DEFAULT NULL;
