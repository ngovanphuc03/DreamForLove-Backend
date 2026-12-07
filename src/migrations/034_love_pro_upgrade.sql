-- 034_love_pro_upgrade.sql: Full-stack LOVE+ P0-P2 upgrades (10 teen moods, secret wishlist claims,
-- persistent food proposals & budgets, trip types/times/custom packing, period privacy, love letter archive, reactions)

-- 1. Expand mood_type ENUM for Gen Z / teen emotions
ALTER TYPE mood_type ADD VALUE IF NOT EXISTS 'pout';
ALTER TYPE mood_type ADD VALUE IF NOT EXISTS 'tired';
ALTER TYPE mood_type ADD VALUE IF NOT EXISTS 'hungry';
ALTER TYPE mood_type ADD VALUE IF NOT EXISTS 'sleepy';
ALTER TYPE mood_type ADD VALUE IF NOT EXISTS 'anxious';

-- 2. Mood reactions
ALTER TABLE mood_logs ADD COLUMN IF NOT EXISTS reactions JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 3. Daily Q&A reactions
ALTER TABLE daily_couple_qa ADD COLUMN IF NOT EXISTS reactions JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 4. Wishlist 3-stage secret gift lifecycle + occasion + notes
ALTER TABLE wish_items ADD COLUMN IF NOT EXISTS claim_status VARCHAR(20) NOT NULL DEFAULT 'open';
ALTER TABLE wish_items ADD COLUMN IF NOT EXISTS claimed_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE wish_items ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;
ALTER TABLE wish_items ADD COLUMN IF NOT EXISTS occasion VARCHAR(64);
ALTER TABLE wish_items ADD COLUMN IF NOT EXISTS gift_note TEXT;
ALTER TABLE wish_items ADD COLUMN IF NOT EXISTS thank_you_note TEXT;
UPDATE wish_items SET claim_status = 'gifted' WHERE is_bought = TRUE AND claim_status = 'open';

-- 5. Food budget tier, craving tags, ratings & persistent room proposal
ALTER TABLE food_items ADD COLUMN IF NOT EXISTS budget_tier VARCHAR(16);
ALTER TABLE food_items ADD COLUMN IF NOT EXISTS craving_tags JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE food_history ADD COLUMN IF NOT EXISTS rating SMALLINT;
ALTER TABLE food_history ADD COLUMN IF NOT EXISTS review_note TEXT;
ALTER TABLE couple_rooms ADD COLUMN IF NOT EXISTS pending_food_proposal JSONB;

-- 6. Trip types (date vs travel), planned time, custom packing items, memories & rating
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS trip_type VARCHAR(16) NOT NULL DEFAULT 'date';
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS planned_time VARCHAR(16);
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS packing_items JSONB;
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS memory_note TEXT;
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS rating SMALLINT;

-- 7. Period privacy share level & hide option
ALTER TABLE couple_period_settings ADD COLUMN IF NOT EXISTS share_level VARCHAR(16) NOT NULL DEFAULT 'gentle';
ALTER TABLE couple_period_settings ADD COLUMN IF NOT EXISTS hidden_for_room BOOLEAN NOT NULL DEFAULT FALSE;

-- 8. User zodiac & custom pronoun label
ALTER TABLE users ADD COLUMN IF NOT EXISTS pronoun_label VARCHAR(32);

-- 9. Love Letter Archive (so Secret Love Notes never destroy previous letters)
CREATE TABLE IF NOT EXISTS love_letters (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    couple_room_id UUID NOT NULL REFERENCES couple_rooms(id) ON DELETE CASCADE,
    author_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    author_name VARCHAR(100) NOT NULL DEFAULT 'Người ấy',
    content TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_love_letters_room ON love_letters(couple_room_id, created_at DESC);
