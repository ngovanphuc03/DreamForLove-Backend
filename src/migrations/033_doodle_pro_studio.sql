-- Migration 033: Doodle Studio Pro schema upgrades
-- Adds persistent secret reveal tracking, couple reactions, mini-game metadata, and pin support.

ALTER TABLE love_doodles
    ADD COLUMN IF NOT EXISTS secret_revealed_at TIMESTAMPTZ;

ALTER TABLE love_doodles
    ADD COLUMN IF NOT EXISTS secret_revealed_by UUID;

ALTER TABLE love_doodles
    ADD COLUMN IF NOT EXISTS reactions JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE love_doodles
    ADD COLUMN IF NOT EXISTS game_mode VARCHAR(32);

ALTER TABLE love_doodles
    ADD COLUMN IF NOT EXISTS game_meta JSONB;

ALTER TABLE love_doodles
    ADD COLUMN IF NOT EXISTS is_pinned BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_love_doodles_room_pinned
    ON love_doodles (couple_room_id, is_pinned);
