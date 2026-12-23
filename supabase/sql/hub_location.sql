-- ═════════════════════════════════════════════════════════════════════════════
-- Hub-wide location: everyone, whenever a Hub page is open on screen
-- ═════════════════════════════════════════════════════════════════════════════
-- The points go into the table attendance already uses (hr.location_tracking),
-- so HireFlow's Live / Team Map / Timeline screens show them with no change.
-- They are written by the edge function `location-ping`, never by the browser
-- directly, so the site name cannot be faked.
--
-- Additive only:
--   - one new column `source` on hr.location_tracking ('attendance' for
--     everything written the old way, 'hub' for the new points)
--   - one index for time-window reads and for the clean-up
--   - a daily clean-up that keeps 90 days
--
-- Apply on the live server as postgres:
--   psql "$PGURL" -v ON_ERROR_STOP=1 -q -1 -f hub_location.sql

ALTER TABLE hr.location_tracking ADD COLUMN IF NOT EXISTS source text DEFAULT 'attendance';
COMMENT ON COLUMN hr.location_tracking.source IS
  'Where the point came from: attendance (the attendance page / a punch) or hub (any Hub page open on screen).';

CREATE INDEX IF NOT EXISTS idx_hr_loc_captured_at ON hr.location_tracking (captured_at);

-- Keeps the last p_keep_days days (never fewer than 30). Returns how many rows went.
CREATE OR REPLACE FUNCTION hr.location_purge(p_keep_days int DEFAULT 90)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE n int;
BEGIN
  DELETE FROM hr.location_tracking
   WHERE captured_at < now() - make_interval(days => GREATEST(COALESCE(p_keep_days, 90), 30));
  GET DIAGNOSTICS n = ROW_COUNT;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION hr.location_purge(int) FROM PUBLIC, anon, authenticated;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'hub-location-purge') THEN
    PERFORM cron.unschedule('hub-location-purge');
  END IF;
  -- 20:30 UTC = 2:00 am IST
  PERFORM cron.schedule('hub-location-purge', '30 20 * * *', 'SELECT hr.location_purge(90)');
END $$;

-- How often an open Hub page sends a point, and a switch to stop all of it
-- without a release. Kept with the other Hub runtime settings.
INSERT INTO chat.settings (key, value) VALUES
  ('location_enabled', 'true'),
  ('location_interval_seconds', '300')
ON CONFLICT (key) DO NOTHING;
