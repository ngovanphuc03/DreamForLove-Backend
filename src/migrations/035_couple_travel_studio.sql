-- 035_couple_travel_studio.sql
-- LOVE+ Travel Studio: multi-day itinerary with secret surprise slots + couple expense wallet

-- 1. Extend trip_plans with multi-day range, vibe, budget & shared couple fund
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS end_date DATE;
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS travel_vibe VARCHAR(24) NOT NULL DEFAULT 'city';
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS budget_target BIGINT;
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS fund_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS shared_fund_a BIGINT NOT NULL DEFAULT 0;
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS shared_fund_b BIGINT NOT NULL DEFAULT 0;

-- 2. Multi-day itinerary stops (day_index = 0 means Idea Pool, >= 1 means Day 1..N)
CREATE TABLE IF NOT EXISTS trip_itinerary_items (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    trip_id         UUID NOT NULL REFERENCES trip_plans(id) ON DELETE CASCADE,
    couple_room_id  UUID NOT NULL REFERENCES couple_rooms(id) ON DELETE CASCADE,
    added_by        UUID NOT NULL REFERENCES users(id),
    day_index       SMALLINT NOT NULL DEFAULT 1,
    sort_order      INT NOT NULL DEFAULT 0,
    start_time      VARCHAR(8),
    category        VARCHAR(24) NOT NULL DEFAULT 'sightseeing',
    title           VARCHAR(160) NOT NULL,
    location_name   VARCHAR(255) NOT NULL DEFAULT '',
    note            TEXT,
    estimated_cost  BIGINT,
    status          VARCHAR(16) NOT NULL DEFAULT 'planned',
    is_secret       BOOLEAN NOT NULL DEFAULT FALSE,
    secret_hint     VARCHAR(160),
    secret_revealed BOOLEAN NOT NULL DEFAULT FALSE,
    is_deleted      BOOLEAN NOT NULL DEFAULT FALSE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_trip_itinerary_trip_day
    ON trip_itinerary_items (trip_id, day_index, sort_order ASC, created_at ASC)
    WHERE is_deleted = FALSE;

DROP TRIGGER IF EXISTS trg_trip_itinerary_items_updated_at ON trip_itinerary_items;
CREATE TRIGGER trg_trip_itinerary_items_updated_at
    BEFORE UPDATE ON trip_itinerary_items
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- 3. Couple trip expenses (shared_fund | equal | treat | settlement) + reactions
CREATE TABLE IF NOT EXISTS trip_expenses (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    trip_id             UUID NOT NULL REFERENCES trip_plans(id) ON DELETE CASCADE,
    couple_room_id      UUID NOT NULL REFERENCES couple_rooms(id) ON DELETE CASCADE,
    added_by            UUID NOT NULL REFERENCES users(id),
    paid_by_user_id     UUID REFERENCES users(id) ON DELETE SET NULL,
    itinerary_item_id   UUID REFERENCES trip_itinerary_items(id) ON DELETE SET NULL,
    title               VARCHAR(160) NOT NULL,
    category            VARCHAR(24) NOT NULL DEFAULT 'food',
    amount              BIGINT NOT NULL CHECK (amount > 0),
    split_mode          VARCHAR(24) NOT NULL DEFAULT 'equal',
    expense_date        DATE,
    day_index           SMALLINT,
    note                TEXT,
    reactions           JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_deleted          BOOLEAN NOT NULL DEFAULT FALSE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_trip_expenses_trip_date
    ON trip_expenses (trip_id, expense_date DESC, created_at DESC)
    WHERE is_deleted = FALSE;

DROP TRIGGER IF EXISTS trg_trip_expenses_updated_at ON trip_expenses;
CREATE TRIGGER trg_trip_expenses_updated_at
    BEFORE UPDATE ON trip_expenses
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();
