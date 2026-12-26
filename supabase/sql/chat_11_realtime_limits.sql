-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 11: live-push limits (applied 26 Dec 2026, with the owner's go-ahead)
-- ═════════════════════════════════════════════════════════════════════════════
-- Found by the load test on 26 Dec 2026 (scripts/chat/load-test.mjs):
-- the live-push service (Supabase Realtime) was on its default limits
--     max_events_per_second  = 100    every push to every connected device counts,
--                                     averaged over about a minute
--     max_concurrent_users   = 200    live connections (one per open Hub tab or phone)
--     max_bytes_per_second   = 100000
-- With 100 connected devices that is about one group message a second for the whole
-- company. Above it the service silently stops pushing for up to a minute. Nothing is
-- lost (the database has every message and each device catches up within 60 seconds),
-- but messages then appear late instead of instantly.
--
-- A plain UPDATE does not last: with SEED_SELF_HOST=true the Realtime container writes
-- its settings row again on EVERY start, back to the defaults (seen 26 Dec: updated,
-- restarted, the row was 100 / 200 / 100000 again). So the higher values are enforced by
-- a trigger on that row: whatever is written, the limits never go below these minimums.
--
-- Run as supabase_admin (the row belongs to Supabase's own role), then restart the
-- service once so it reads the row again:
--   psql "$ADMURL" -v ON_ERROR_STOP=1 -f chat_11_realtime_limits.sql
--   cd /opt/supabase && docker compose restart realtime      (about 15 s; open Hub pages
--                                                             reconnect by themselves)
--   node scripts/chat/load-test.mjs      must end with "LOAD TEST PASSED"
-- Safe to re-run. To undo: DROP TRIGGER hs_min_limits ON _realtime.tenants; and restart.

CREATE OR REPLACE FUNCTION _realtime.hs_min_limits() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  NEW.max_events_per_second := GREATEST(COALESCE(NEW.max_events_per_second, 0), 10000);
  NEW.max_concurrent_users  := GREATEST(COALESCE(NEW.max_concurrent_users, 0), 2000);
  NEW.max_bytes_per_second  := GREATEST(COALESCE(NEW.max_bytes_per_second, 0), 10000000);
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS hs_min_limits ON _realtime.tenants;
CREATE TRIGGER hs_min_limits BEFORE INSERT OR UPDATE ON _realtime.tenants
  FOR EACH ROW EXECUTE FUNCTION _realtime.hs_min_limits();

-- the row that is there now (the trigger raises it)
UPDATE _realtime.tenants SET max_events_per_second = max_events_per_second;

SELECT external_id, max_events_per_second, max_concurrent_users, max_bytes_per_second, max_channels_per_client, max_joins_per_second
  FROM _realtime.tenants;
