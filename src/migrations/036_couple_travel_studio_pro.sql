-- 036_couple_travel_studio_pro.sql
-- LOVE+ Travel Studio Pro: Booking Vault, Multi-Currency, Custom Split Ratio, Reimburse, Cover & Receipt Photos

-- 1. Extend trip_plans with currency, default split ratio & cover photo
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS currency VARCHAR(8) NOT NULL DEFAULT 'VND';
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS exchange_rate NUMERIC(14, 4) NOT NULL DEFAULT 1;
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS default_split_ratio_a SMALLINT NOT NULL DEFAULT 50;
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS cover_image_base64 TEXT;

-- 2. Booking Vault (Flights, Buses, Hotels/Homestays, Activity Tickets, Rentals)
CREATE TABLE IF NOT EXISTS trip_bookings (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    trip_id             UUID NOT NULL REFERENCES trip_plans(id) ON DELETE CASCADE,
    couple_room_id      UUID NOT NULL REFERENCES couple_rooms(id) ON DELETE CASCADE,
    added_by            UUID NOT NULL REFERENCES users(id),
    booking_type        VARCHAR(24) NOT NULL DEFAULT 'hotel',
    title               VARCHAR(160) NOT NULL,
    provider_name       VARCHAR(120),
    confirmation_code   VARCHAR(64),
    start_datetime      TIMESTAMPTZ,
    end_datetime        TIMESTAMPTZ,
    address             VARCHAR(255),
    contact_phone       VARCHAR(40),
    total_amount        BIGINT,
    payment_status      VARCHAR(20) NOT NULL DEFAULT 'booked',
    note                TEXT,
    is_deleted          BOOLEAN NOT NULL DEFAULT FALSE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_trip_bookings_trip
    ON trip_bookings (trip_id, start_datetime ASC NULLS LAST, created_at DESC)
    WHERE is_deleted = FALSE;

DROP TRIGGER IF EXISTS trg_trip_bookings_updated_at ON trip_bookings;
CREATE TRIGGER trg_trip_bookings_updated_at
    BEFORE UPDATE ON trip_bookings
    FOR EACH ROW EXECUTE FUNCTION update_updated_at_column();

-- 3. Extend trip_expenses with multi-currency, custom ratio & receipt photo
ALTER TABLE trip_expenses ADD COLUMN IF NOT EXISTS original_amount NUMERIC(14, 2);
ALTER TABLE trip_expenses ADD COLUMN IF NOT EXISTS currency VARCHAR(8) NOT NULL DEFAULT 'VND';
ALTER TABLE trip_expenses ADD COLUMN IF NOT EXISTS exchange_rate NUMERIC(14, 4) NOT NULL DEFAULT 1;
ALTER TABLE trip_expenses ADD COLUMN IF NOT EXISTS user_a_share_pct SMALLINT NOT NULL DEFAULT 50;
ALTER TABLE trip_expenses ADD COLUMN IF NOT EXISTS receipt_image_base64 TEXT;
