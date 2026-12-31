-- Hagerstone Chat — 95: "phone setup first" (chat_18_setup.sql). One transaction, ends with
-- ROLLBACK: nothing is kept and nothing is sent. Every check prints "ok: …".
BEGIN;
DO $$
DECLARE r record; n int := 0; keys text[] := ARRAY['a', 'b'];
BEGIN
  SELECT e.id, e.auth_user_id INTO r FROM public.employees e
   WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'superadmin' ORDER BY e.created_at LIMIT 1;
  PERFORM set_config('t.sa', r.id::text, false), set_config('t.sa_uid', r.auth_user_id::text, false);
  FOR r IN SELECT e.id, e.auth_user_id FROM public.employees e
            WHERE e.is_active AND e.auth_user_id IS NOT NULL AND chat._role_of(e.id) = 'member'
              AND NOT EXISTS (SELECT 1 FROM chat.push_subscriptions s WHERE s.employee_id = e.id)
            ORDER BY e.created_at LIMIT 2 LOOP
    n := n + 1;
    PERFORM set_config('t.' || keys[n], r.id::text, false), set_config('t.' || keys[n] || '_uid', r.auth_user_id::text, false);
  END LOOP;
  IF n < 2 THEN RAISE EXCEPTION 'TEST SETUP: need two members'; END IF;
END $$;
UPDATE chat.settings SET value = jsonb_build_array(current_setting('t.sa')) WHERE key = 'pilot_employees';
UPDATE chat.settings SET value = '"pilot"' WHERE key = 'access';
DELETE FROM chat.device_setup;

CREATE FUNCTION pg_temp.act(who text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM set_config('request.jwt.claims', json_build_object('sub', current_setting('t.' || who || '_uid'), 'role', 'authenticated')::text, true);
  PERFORM set_config('role', 'authenticated', true);
END $$;
CREATE FUNCTION pg_temp.root() RETURNS void LANGUAGE plpgsql AS $$ BEGIN PERFORM set_config('role', 'postgres', true); END $$;
CREATE FUNCTION pg_temp.expect(ok boolean, what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF ok IS NOT TRUE THEN RAISE EXCEPTION 'TEST FAILED: %', what; END IF;
  RAISE NOTICE 'ok: %', what;
END $$;
CREATE FUNCTION pg_temp.refused(q text, what text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  BEGIN EXECUTE q; EXCEPTION WHEN OTHERS THEN RAISE NOTICE 'ok: %', what; RETURN; END;
  RAISE EXCEPTION 'TEST FAILED: % (it was allowed)', what;
END $$;
CREATE FUNCTION pg_temp.id(who text) RETURNS uuid LANGUAGE sql AS $$ SELECT current_setting('t.' || who)::uuid $$;
CREATE FUNCTION pg_temp.reg(n text) RETURNS text LANGUAGE sql AS $$
  SELECT format('SELECT chat.register_push(%L, %L, %L)', 'https://fcm.googleapis.com/fcm/send/setup-test-' || n, repeat('A', 87), repeat('B', 22)) $$;

-- pilot: nothing at all for a locked person
DO $$
BEGIN
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.expect(chat.access() = '{"chat": false, "location": false, "setup": false}', 'pilot: a locked person gets neither chat nor the setup page');
  PERFORM pg_temp.refused(pg_temp.reg('0'), 'pilot: and cannot register a phone');
  PERFORM pg_temp.refused('SELECT chat.setup_info()', 'pilot: and cannot read the setup details');
  PERFORM pg_temp.root();
END $$;

-- the superadmin opens setup for everyone
DO $$
BEGIN
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('access', '"setup"')$q$, 'an ordinary person cannot open setup');
  PERFORM pg_temp.act('sa');
  PERFORM pg_temp.refused($q$SELECT chat.set_setting('access', '"all"')$q$, 'an unknown value is refused');
  PERFORM chat.set_setting('access', '"setup"');
  PERFORM pg_temp.expect((chat.access()->>'chat')::boolean AND NOT (chat.access()->>'setup')::boolean, 'setup: a person on the list keeps chat as before');
  PERFORM pg_temp.root();
END $$;

-- setup: the phone can be made ready, chat stays shut
DO $$
DECLARE j jsonb; c uuid;
BEGIN
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.expect(chat.access() = '{"chat": false, "location": false, "setup": true}', 'setup: a locked person gets the setup page, no chat, no location');
  PERFORM pg_temp.expect(chat.setup_info()->>'employee_id' = pg_temp.id('a')::text AND length(chat.setup_info()->>'vapid_public_key') > 60, 'and what the phone needs to register');
  EXECUTE pg_temp.reg('a');
  PERFORM pg_temp.expect(jsonb_array_length(chat.push_devices()) = 1 AND chat.push_test() = 1, 'the phone registers and a test notification is queued');
  PERFORM pg_temp.refused('SELECT chat.bootstrap()', 'chat itself is still refused');
  PERFORM pg_temp.refused('SELECT chat.directory()', 'so is the list of colleagues');
  PERFORM pg_temp.refused('SELECT chat.list_conversations()', 'so is the list of chats');
  PERFORM pg_temp.refused(format('SELECT chat.start_dm(%L)', pg_temp.id('b')), 'and starting a chat');
  PERFORM pg_temp.refused('SELECT chat.admin_setup()', 'and the superadmin''s list');
  PERFORM pg_temp.root();

  -- a message in a company group: the locked person is a member with a registered phone
  INSERT INTO chat.conversations (type, title, origin, created_by) VALUES ('group', 'T: setup', 'manual', pg_temp.id('sa')) RETURNING id INTO c;
  INSERT INTO chat.members (conversation_id, employee_id, role) VALUES (c, pg_temp.id('sa'), 'admin'), (c, pg_temp.id('a'), 'member');
  PERFORM chat._insert_message(gen_random_uuid(), c, pg_temp.id('sa'), 'text', 'Secret plan', NULL, NULL, true, NULL, false, NULL, NULL, now());
  PERFORM pg_temp.expect(NOT EXISTS (SELECT 1 FROM chat.push_outbox o WHERE o.employee_id = pg_temp.id('a') AND o.kind = 'message'),
                         'a message in a group, even to @all, does not pop up on a locked person''s phone');
  UPDATE chat.push_outbox SET next_try_at = now() + interval '1 hour' WHERE state = 'pending' AND employee_id <> pg_temp.id('a');
  j := chat._push_claim(10);
  PERFORM pg_temp.expect(j #>> '{0,payload,kind}' = 'test' AND j #>> '{0,payload,badge}' = '0', 'the test goes out, with no unread number on the icon');

  UPDATE chat.settings SET value = '"everyone"' WHERE key = 'access';
  PERFORM chat._insert_message(gen_random_uuid(), c, pg_temp.id('sa'), 'text', 'Chat is open', NULL, NULL, false, NULL, false, NULL, NULL, now());
  PERFORM pg_temp.expect((SELECT count(*) FROM chat.push_outbox o WHERE o.employee_id = pg_temp.id('a') AND o.kind = 'message') = 1,
                         'once chat opens, the same phone gets messages with nothing more to do');
  PERFORM pg_temp.act('a');
  PERFORM pg_temp.expect(chat.access() = '{"chat": true, "location": true, "setup": false}'
                         OR (chat.access()->>'chat')::boolean AND NOT (chat.access()->>'setup')::boolean, 'and the setup page gives way to chat');
  PERFORM pg_temp.root();
  UPDATE chat.settings SET value = '"setup"' WHERE key = 'access';
END $$;

-- the reports and the superadmin's list
DO $$
DECLARE p jsonb;
BEGIN
  PERFORM pg_temp.act('b');
  PERFORM chat.setup_report('device-b-0001', 'desktop', true, 'granted', true);
  PERFORM pg_temp.act('a');
  PERFORM chat.setup_report('device-a-0001', 'android', false, 'default', false, 'vivo', NULL, 'the phone refused');
  PERFORM chat.setup_report('device-a-0001', 'android', true, 'granted', false);
  PERFORM pg_temp.refused($q$SELECT chat.setup_report('x', 'android', true, 'granted', true)$q$, 'a report with no proper device name is refused');
  PERFORM pg_temp.refused($q$SELECT chat.setup_report('device-a-0001', 'tv', true, 'granted', true)$q$, 'and one from an unknown kind of device');
  PERFORM pg_temp.act('sa');
  SELECT x.value INTO p FROM jsonb_array_elements(chat.admin_setup()->'people') x WHERE x.value->>'id' = pg_temp.id('a')::text;
  PERFORM pg_temp.expect(p->>'installed' = 'true' AND p->>'notifications' = 'false' AND p->>'problem' = 'the phone refused' AND p->>'brand' = 'vivo',
                         'the superadmin sees: app installed, notifications not on yet, and why');
  SELECT x.value INTO p FROM jsonb_array_elements(chat.admin_setup()->'people') x WHERE x.value->>'id' = pg_temp.id('b')::text;
  PERFORM pg_temp.expect(p->>'installed' = 'false' AND p->>'notifications' = 'false' AND p->>'computer' = 'true', 'a computer does not count as the phone');
  PERFORM pg_temp.act('a');
  PERFORM chat.setup_report('device-a-0001', 'android', false, 'granted', true, NULL, 'yes');
  PERFORM pg_temp.act('sa');
  SELECT x.value INTO p FROM jsonb_array_elements(chat.admin_setup()->'people') x WHERE x.value->>'id' = pg_temp.id('a')::text;
  PERFORM pg_temp.expect(p->>'installed' = 'true' AND p->>'notifications' = 'true' AND p->>'test' = 'yes' AND p->>'problem' IS NULL,
                         'when it is solved the person shows as ready, and the old problem is gone');
  PERFORM pg_temp.expect(jsonb_array_length(chat.admin_setup()->'people') = (SELECT count(*) FROM jsonb_array_elements(chat.directory()) d WHERE (d.value->>'active')::boolean),
                         'every active person is on the list');
  PERFORM pg_temp.root();
END $$;
ROLLBACK;
