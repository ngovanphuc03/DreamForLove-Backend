-- 039_period_world_class_studio.sql
-- World-Class Flo x Clue Edition: Intimacy details, daily pill adherence,
-- flow colors, detailed discharge screening, HCG pregnancy test, digestion,
-- supplements, lifestyle tracking, and opt-in partner intimacy calendar visibility.

ALTER TABLE couple_period_settings
    ADD COLUMN IF NOT EXISTS share_intimacy_with_partner BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE couple_period_daily_logs
    ADD COLUMN IF NOT EXISTS flow_color VARCHAR(24) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS intimacy_details JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS pill_status VARCHAR(24) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS discharge_details JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN IF NOT EXISTS hcg_test VARCHAR(24) DEFAULT NULL,
    ADD COLUMN IF NOT EXISTS digestion JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS supplements JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD COLUMN IF NOT EXISTS lifestyle JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS idx_period_daily_logs_hcg
    ON couple_period_daily_logs (couple_room_id, log_date DESC)
    WHERE hcg_test IS NOT NULL;
