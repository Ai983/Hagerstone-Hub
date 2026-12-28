-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 10: disk space watch
-- ═════════════════════════════════════════════════════════════════════════════
-- Chat keeps every message and file for ever, so the server disk only fills up.
-- A small script on the server (scripts/chat/server-disk-check.sh, run by cron
-- every 30 minutes) measures the disk and calls chat._disk_report(). That
--   * stores the figures for the Health screen (Chat admin > Health), and
--   * once the disk is fuller than 'disk_alert_pct' (70%), tells every
--     superadmin in their "Hagerstone Bot" chat, at most once a day.
-- Apply after chat_08_work.sql. Safe to re-run.

INSERT INTO chat.settings (key, value) VALUES ('disk_alert_pct', '70')
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION chat._disk_report(p_used_pct numeric, p_free_gb numeric, p_total_gb numeric)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  v_limit numeric := 70;
  v_old jsonb := chat._setting('disk', '{}');
  v_alerted timestamptz;
  r record;
  n int := 0;
BEGIN
  IF p_used_pct IS NULL OR p_used_pct < 0 OR p_used_pct > 100 OR p_free_gb IS NULL OR p_total_gb IS NULL THEN
    RAISE EXCEPTION 'chat: bad disk figures' USING ERRCODE = '22023';
  END IF;
  BEGIN
    v_limit := (chat._setting('disk_alert_pct', '70') #>> '{}')::numeric;
    v_alerted := NULLIF(v_old->>'alerted_at', '')::timestamptz;
  EXCEPTION WHEN OTHERS THEN
    v_limit := 70;
    v_alerted := NULL;
  END;

  IF p_used_pct >= v_limit
     AND (v_alerted IS NULL OR v_alerted < now() - interval '24 hours')
     AND chat._setting('mode', '"on"') #>> '{}' = 'on' THEN
    FOR r IN SELECT e.id FROM public.employees e
              WHERE e.is_active AND chat._role_of(e.id) = 'superadmin' AND chat._allowed(e.id) LOOP
      PERFORM chat._bot_post(r.id, NULL,
        format('Server disk is %s%% full (%s GB free of %s GB). Chat keeps every message and file, so the disk only fills up. Please plan more disk space.',
               round(p_used_pct), round(p_free_gb), round(p_total_gb)),
        NULL, NULL, 'Server watch');
      n := n + 1;
    END LOOP;
    IF n > 0 THEN v_alerted := now(); END IF;
  END IF;

  INSERT INTO chat.settings (key, value)
  VALUES ('disk', jsonb_build_object('used_pct', p_used_pct, 'free_gb', p_free_gb, 'total_gb', p_total_gb,
                                     'at', now(), 'alerted_at', v_alerted))
  ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now();
  RETURN jsonb_build_object('alerted', n);
END $$;

-- A message from the server itself (a failed backup) to every superadmin's "Hagerstone Bot" chat.
-- Called by /opt/migration/scripts/04-backup.sh on the server.
CREATE OR REPLACE FUNCTION chat._server_alert(p_text text)
RETURNS int LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE r record; n int := 0;
BEGIN
  FOR r IN SELECT e.id FROM public.employees e
            WHERE e.is_active AND chat._role_of(e.id) = 'superadmin' AND chat._allowed(e.id) LOOP
    PERFORM chat._bot_post(r.id, NULL, left(p_text, 1000), NULL, NULL, 'Server watch');
    n := n + 1;
  END LOOP;
  RETURN n;
END $$;
REVOKE ALL ON FUNCTION chat._server_alert(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION chat._server_alert(text) TO service_role;

REVOKE ALL ON FUNCTION chat._disk_report(numeric, numeric, numeric) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION chat._disk_report(numeric, numeric, numeric) TO service_role;
