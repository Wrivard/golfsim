-- EXTERNAL NEON ONLY. Requires explicit approval and a verified production target.
-- Additive: no existing booking, schedule, source or account is modified.
-- Run BEFORE enabling BOOKING_HISTORY_ENABLED=true, never from build/startup.
BEGIN;
CREATE TABLE IF NOT EXISTS gsim_booking_history (
  id uuid PRIMARY KEY,
  booking_id varchar,
  google_event_id varchar,
  source_key text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  action text NOT NULL CHECK (action IN ('pending','created','updated','deleted','imported','compensated','failed')),
  origin text NOT NULL CHECK (origin IN ('public','staff','league','calendar','system')),
  actor_id varchar,
  actor_label text,
  correlation_id uuid NOT NULL,
  before_snapshot jsonb,
  after_snapshot jsonb,
  reason varchar(120)
);
-- No foreign key: deleting a booking or an account must NOT erase its history.
CREATE INDEX IF NOT EXISTS gsim_booking_history_recent ON gsim_booking_history(occurred_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS gsim_booking_history_booking ON gsim_booking_history(booking_id,occurred_at DESC);
ALTER TABLE gsim_booking_history ENABLE ROW LEVEL SECURITY;
-- The existing trusted server/owner connection remains the only access path.
CREATE OR REPLACE FUNCTION gsim_booking_history_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Booking history is append-only' USING ERRCODE = '42501';
END;
$$;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger
    WHERE tgname='gsim_booking_history_no_changes' AND tgrelid='gsim_booking_history'::regclass) THEN
    CREATE TRIGGER gsim_booking_history_no_changes
      BEFORE UPDATE OR DELETE OR TRUNCATE ON gsim_booking_history
      FOR EACH STATEMENT EXECUTE FUNCTION gsim_booking_history_append_only();
  END IF;
END;
$$;
COMMIT;
