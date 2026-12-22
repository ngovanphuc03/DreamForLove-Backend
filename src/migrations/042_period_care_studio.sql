-- 042_period_care_studio.sql
-- Period Care Studio Overhaul (P0 + P1 + P2):
-- - Hormonal contraception toggle (suppresses ovulation & fertile window predictions)
-- - Independent discreet lock-screen notification switches for female & partner
-- - Partner local reminder valid-until sync timestamp (eliminates duplicate FCM + local pushes)
-- - Persistent couple_period_care_events table (24h SOS -> Care -> Thanks loop)

ALTER TABLE couple_period_settings
    ADD COLUMN IF NOT EXISTS hormonal_contraception BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS discreet_notifications BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS partner_discreet_notifications BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN IF NOT EXISTS partner_local_reminders_valid_until TIMESTAMPTZ DEFAULT NULL;

CREATE TABLE IF NOT EXISTS couple_period_care_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    couple_room_id UUID NOT NULL REFERENCES couple_rooms(id) ON DELETE CASCADE,
    sender_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    event_type VARCHAR(16) NOT NULL CHECK (event_type IN ('sos', 'care', 'thanks')),
    action_type VARCHAR(32) DEFAULT NULL,
    symptom VARCHAR(64) DEFAULT NULL,
    message TEXT NOT NULL,
    parent_event_id UUID REFERENCES couple_period_care_events(id) ON DELETE SET NULL,
    acknowledged_at TIMESTAMPTZ DEFAULT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_period_care_events_room_recent
    ON couple_period_care_events (couple_room_id, created_at DESC);
