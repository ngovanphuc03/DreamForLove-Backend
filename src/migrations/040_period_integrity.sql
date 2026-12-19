-- 040_period_integrity.sql
-- Beyond-Flo Period Studio Integrity Migration (idempotent)
-- Safe for repeated execution by src/migrations/run.js.

-- 1. One-time safety snapshots (created only if absent)
CREATE TABLE IF NOT EXISTS couple_period_settings_bak_20261217 AS TABLE couple_period_settings;
CREATE TABLE IF NOT EXISTS couple_period_cycles_bak_20261217 AS TABLE couple_period_cycles;
CREATE TABLE IF NOT EXISTS couple_period_daily_logs_bak_20261217 AS TABLE couple_period_daily_logs;

-- 2. Persistent local-first reminder fallback horizon (female device)
ALTER TABLE couple_period_settings
    ADD COLUMN IF NOT EXISTS local_reminders_valid_until TIMESTAMPTZ DEFAULT NULL;

-- 3. Persistent user intent & provenance flags for bleeding logs
ALTER TABLE couple_period_daily_logs
    ADD COLUMN IF NOT EXISTS flow_intent VARCHAR(16) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS flow_source VARCHAR(8) NOT NULL DEFAULT 'user';

-- 4. Persistent cycle boundary provenance & duration reliability
ALTER TABLE couple_period_cycles
    ADD COLUMN IF NOT EXISTS end_source VARCHAR(8) NOT NULL DEFAULT 'open',
    ADD COLUMN IF NOT EXISTS start_source VARCHAR(8) NOT NULL DEFAULT 'log',
    ADD COLUMN IF NOT EXISTS duration_reliable BOOLEAN NOT NULL DEFAULT TRUE;

CREATE INDEX IF NOT EXISTS idx_period_daily_logs_flow
    ON couple_period_daily_logs (couple_room_id, log_date ASC)
    WHERE flow_level > 0;
