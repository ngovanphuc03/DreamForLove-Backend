-- 037_travel_studio_overhaul.sql
-- Travel Studio Overhaul: duration_days, fund holder, date mini-stops, booking QR & expense link

ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS duration_days SMALLINT NOT NULL DEFAULT 2;
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS fund_holder_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE trip_plans ADD COLUMN IF NOT EXISTS date_stops JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE trip_itinerary_items ADD COLUMN IF NOT EXISTS end_time VARCHAR(8);

ALTER TABLE trip_expenses ADD COLUMN IF NOT EXISTS booking_id UUID REFERENCES trip_bookings(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_trip_expenses_booking
    ON trip_expenses (booking_id)
    WHERE is_deleted = FALSE AND booking_id IS NOT NULL;

ALTER TABLE trip_bookings ADD COLUMN IF NOT EXISTS ticket_image_base64 TEXT;
ALTER TABLE trip_bookings ADD COLUMN IF NOT EXISTS start_local_text VARCHAR(32);
ALTER TABLE trip_bookings ADD COLUMN IF NOT EXISTS end_local_text VARCHAR(32);
