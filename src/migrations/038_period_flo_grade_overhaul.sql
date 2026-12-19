-- 038_period_flo_grade_overhaul.sql
-- Flo-grade Period Sanctuary upgrade: timezone accuracy, tracking goal,
-- proactive local/server reminders ledger, pain medication & spotting biomarkers.

ALTER TABLE couple_period_settings
    ADD COLUMN IF NOT EXISTS tracking_goal VARCHAR(24) NOT NULL DEFAULT 'health',
    ADD COLUMN IF NOT EXISTS tz_offset_minutes INT NOT NULL DEFAULT 420,
    ADD COLUMN IF NOT EXISTS reminder_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS reminder_days_before INT NOT NULL DEFAULT 2,
    ADD COLUMN IF NOT EXISTS reminder_ovulation BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS reminder_late BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS reminder_partner_before BOOLEAN NOT NULL DEFAULT TRUE,
    ADD COLUMN IF NOT EXISTS reminder_hour INT NOT NULL DEFAULT 9,
    ADD COLUMN IF NOT EXISTS pill_reminder_enabled BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS pill_reminder_time VARCHAR(5) NOT NULL DEFAULT '21:00',
    ADD COLUMN IF NOT EXISTS luteal_length_override INT;

ALTER TABLE couple_period_daily_logs
    ADD COLUMN IF NOT EXISTS pain_meds BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS spotting BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS couple_period_reminder_dispatches (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    couple_room_id UUID NOT NULL REFERENCES couple_rooms(id) ON DELETE CASCADE,
    recipient_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    reminder_kind VARCHAR(32) NOT NULL,
    target_date DATE NOT NULL,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT uq_period_reminder_dispatch UNIQUE (couple_room_id, recipient_user_id, reminder_kind, target_date)
);

CREATE INDEX IF NOT EXISTS idx_period_reminder_dispatch_room_date
    ON couple_period_reminder_dispatches (couple_room_id, target_date DESC);
