-- Migration 032: Add is_secret flag on love_doodles for Scratch-Off Secret Reveal mode
ALTER TABLE love_doodles
    ADD COLUMN IF NOT EXISTS is_secret BOOLEAN NOT NULL DEFAULT FALSE;
