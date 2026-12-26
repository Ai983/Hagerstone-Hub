-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 11: live-push limits (PREPARED, NOT APPLIED — needs a "go ahead")
-- ═════════════════════════════════════════════════════════════════════════════
-- Found by the load test on 26 Dec 2026 (scripts/chat/load-test.mjs):
-- the live-push service (Supabase Realtime) is on its default limits
--     max_events_per_second  = 100    every push to every connected device counts,
--                                     averaged over about a minute
--     max_concurrent_users   = 200    live connections (one per open Hub tab or phone)
--     max_bytes_per_second   = 100000
-- With 100 connected devices that is about one group message a second for the whole
-- company. Above it the service silently stops pushing for up to a minute. Nothing is
-- lost (the database has every message and each device catches up within 60 seconds),
-- but messages then appear late instead of instantly.
--
-- Fine for a pilot of a few people. Raise BEFORE chat is switched on for everyone.
--
-- This changes a setting of the Realtime service, which the rest of the Hub also uses
-- (outside the chat schema), so it is applied only with the owner's go-ahead:
--
--   psql "$ADMURL" -v ON_ERROR_STOP=1 -f chat_11_realtime_limits.sql      (as supabase_admin)
--   cd /opt/supabase && docker compose restart realtime                   (about 10 s: open
--        Hub pages reconnect by themselves; do it outside office hours)
--   then: node scripts/chat/load-test.mjs      must end with "LOAD TEST PASSED"

UPDATE _realtime.tenants
   SET max_events_per_second = 10000,
       max_concurrent_users  = 2000,
       max_bytes_per_second  = 10000000
 WHERE max_events_per_second < 10000 OR max_concurrent_users < 2000 OR max_bytes_per_second < 10000000;

SELECT external_id, max_events_per_second, max_concurrent_users, max_bytes_per_second, max_channels_per_client, max_joins_per_second
  FROM _realtime.tenants;
