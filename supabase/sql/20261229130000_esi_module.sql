-- ============================================================================
-- ESI (Employees' State Insurance) information collection.        2026-12-29
--
-- NOT YET APPLIED. Apply on the LIVE server only (see LIVE-SERVER.md), as role
-- postgres, then reload the API schema cache:
--   psql "$NEW_DB_URL" -v ON_ERROR_STOP=1 -1 -f 20261229130000_esi_module.sql
--   NOTIFY pgrst, 'reload schema';
-- Rollback: 20261229130000_esi_module_rollback.sql
--
-- Depends on public.employees, auth.users and auth.uid(). Independent of
-- attendance and of the DPR module (both create the same admin list).
--
-- SECURITY SHAPE
--   * Everything is stored in the private schema `esi`. anon, authenticated and
--     service_role get NO privilege on it and it is not exposed by the API, so
--     no table can be read or written directly. RLS is also on, with no policy,
--     so a grant added by mistake still returns nothing.
--   * The browser uses only the public.esi_* SECURITY DEFINER functions. Each
--     one finds the caller from auth.uid() and checks their permission at the
--     time of the call, so revoking takes effect on the next request.
--   * Admins alone grant and remove permissions. Admins and people with "ESI
--     Access" may read, export and reopen. Nobody can edit a submitted form:
--     only its owner can send it again, and only after it has been reopened.
--     Nobody can reopen their own form, or that of a removed person.
--   * Opening one person's details, exporting and reopening are all logged.
--   * ESI "admin" is narrower than the Hub's general admin: the login id must be
--     in module_security.admins, which only the server admin can write, and it
--     must still belong to an active Hub admin.
--   * A permission works only for the login it was given to.
--   * The audit log records who did what to whom. It never holds Aadhaar, PAN,
--     bank account or any other form value (a reopening reason that looks like
--     it quotes one is refused).
--
-- The one object added outside `esi` and the functions: a trigger on
-- public.employees that switches both ESI permissions off when a person is
-- deactivated (reactivating gives no access back, as with set_employee_active).
--
-- Idempotent: safe to re-run.
-- ============================================================================

create schema if not exists esi;
revoke all on schema esi from public;

-- ── 1. Tables ───────────────────────────────────────────────────────────────
create table if not exists esi.permissions (
  employee_id uuid primary key references public.employees(id) on delete cascade,
  can_fill    boolean not null default false,   -- "ESI Form"
  can_view    boolean not null default false,   -- "ESI Access"
  updated_at  timestamptz not null default now(),
  updated_by  uuid
);

-- One row per employee, ever. A correction updates this row (revision + 1), so
-- there is never a second registration for the same person.
-- on delete restrict: statutory records must not vanish with an employee row.
create table if not exists esi.submissions (
  id                 uuid primary key default gen_random_uuid(),
  employee_id        uuid not null unique references public.employees(id) on delete restrict,
  status             text not null default 'submitted'
                     constraint esi_status_check check (status in ('submitted', 'reopened')),
  revision           integer not null default 1,
  first_name         text not null,
  middle_name        text,
  last_name          text,
  no_surname         boolean not null default false,
  date_of_joining    date not null,
  date_of_birth      date not null,
  -- Identifiers are text everywhere: leading zeros and long values are kept.
  mobile             text not null constraint esi_mobile_check  check (mobile  ~ '^[0-9]{10}$'),
  permanent_address  text not null,
  current_address    text not null,
  same_address       boolean not null default false,
  gender             text not null constraint esi_gender_check  check (gender in ('male', 'female', 'other')),
  marital_status     text not null constraint esi_marital_check check (marital_status in ('single', 'married', 'divorced', 'widowed')),
  aadhaar            text not null constraint esi_aadhaar_check check (aadhaar ~ '^[0-9]{12}$'),
  pan                text          constraint esi_pan_check     check (pan ~ '^[A-Z]{5}[0-9]{4}[A-Z]$'),
  bank_account       text          constraint esi_account_check check (bank_account ~ '^[0-9]{1,40}$'),
  ifsc               text          constraint esi_ifsc_check    check (ifsc ~ '^[A-Z]{4}0[A-Z0-9]{6}$'),
  first_submitted_at timestamptz not null default now(),
  submitted_at       timestamptz not null default now(),
  last_request_id    uuid not null,
  reopened_at        timestamptz,
  reopened_by        uuid,
  reopen_reason      text
);
-- For a database that ran the first version of this file. No constraint is
-- added: forms submitted before these rules stay exactly as they are.
alter table esi.submissions add column if not exists no_surname boolean not null default false;
alter table esi.submissions add column if not exists reopen_reason text;

create table if not exists esi.family_members (
  id            uuid primary key default gen_random_uuid(),
  submission_id uuid not null references esi.submissions(id) on delete cascade,
  position      integer not null,
  first_name    text not null,
  middle_name   text,
  last_name     text,
  date_of_birth date not null,
  relationship  text not null constraint esi_relationship_check
                check (relationship in ('father', 'mother', 'husband', 'wife', 'son', 'daughter')),
  unique (submission_id, position)
);

create table if not exists esi.audit_log (
  id                 bigserial primary key,
  at                 timestamptz not null default now(),
  actor_employee_id  uuid,
  action             text not null,
  target_employee_id uuid,
  detail             jsonb not null default '{}'::jsonb
);

alter table esi.permissions    enable row level security;
alter table esi.submissions    enable row level security;
alter table esi.family_members enable row level security;
alter table esi.audit_log      enable row level security;
revoke all on all tables    in schema esi from public;
revoke all on all sequences in schema esi from public;

-- A permission belongs to the login it was given to.
alter table esi.permissions add column if not exists fill_login uuid;
alter table esi.permissions add column if not exists view_login uuid;

create or replace function esi.bind_login()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_login uuid := (select auth_user_id from public.employees where id = new.employee_id);
begin
  if new.can_fill and (tg_op = 'INSERT' or not old.can_fill) then new.fill_login := v_login; end if;
  if new.can_view and (tg_op = 'INSERT' or not old.can_view) then new.view_login := v_login; end if;
  return new;
end;
$$;
drop trigger if exists esi_bind_login on esi.permissions;
create trigger esi_bind_login before insert or update on esi.permissions
  for each row execute function esi.bind_login();

-- The only logins that may administer ESI and DPR. The table is in a private
-- schema with no privilege for anon, authenticated or service_role and is not
-- exposed by the API: only the server admin (postgres) can add or remove a row.
-- Created identically by the DPR and the ESI migration. No rollback drops it.
create schema if not exists module_security;
revoke all on schema module_security from public, anon, authenticated, service_role;
create table if not exists module_security.admins (
  auth_user_id uuid primary key references auth.users(id) on delete cascade,
  note         text not null,
  added_at     timestamptz not null default now()
);
alter table module_security.admins enable row level security;
revoke all on table module_security.admins from public, anon, authenticated, service_role;

-- ── 2. Who is calling ───────────────────────────────────────────────────────
-- The caller's own ACTIVE employee id, or null.
create or replace function esi.me()
returns uuid language sql stable security definer set search_path = '' as $$
  select id from public.employees where auth_user_id = auth.uid() and is_active;
$$;

-- Who may administer ESI. Keep in step with hr.is_dpr_admin() (DPR migration).
create or replace function esi.is_admin_user(p_auth_user uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from module_security.admins a
    join public.employees e on e.auth_user_id = a.auth_user_id
    where a.auth_user_id = p_auth_user and e.role = 'admin' and e.is_active);
$$;
revoke all on function esi.is_admin_user(uuid) from public;

create or replace function esi.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select esi.is_admin_user(auth.uid());
$$;

create or replace function esi.can_fill()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select p.can_fill and p.fill_login = auth.uid()
                   from esi.permissions p where p.employee_id = esi.me()), false);
$$;

-- Read submitted reports: admins, or anyone with "ESI Access".
create or replace function esi.can_read_reports()
returns boolean language sql stable security definer set search_path = '' as $$
  select esi.is_admin()
      or coalesce((select p.can_view and p.view_login = auth.uid()
                   from esi.permissions p where p.employee_id = esi.me()), false);
$$;

-- ── 3. Validation helpers ───────────────────────────────────────────────────
-- Raises a bilingual message; `details` carries the field name for the form.
create or replace function esi.fail(p_field text, p_en text, p_hi text)
returns void language plpgsql set search_path = '' as $$
begin
  raise exception '% / %', p_en, p_hi using errcode = 'P0001', detail = p_field;
end;
$$;

-- A JSON string (or nothing) as trimmed text without control characters.
-- Numbers are refused: a numeric identifier may already have lost digits.
create or replace function esi.text_value(p_obj jsonb, p_key text, p_field text, p_max integer)
returns text language plpgsql set search_path = '' as $$
declare v text;
begin
  if p_obj -> p_key is null or jsonb_typeof(p_obj -> p_key) = 'null' then return null; end if;
  if jsonb_typeof(p_obj -> p_key) <> 'string' then
    perform esi.fail(p_field, 'This value must be sent as text', 'यह जानकारी टेक्स्ट के रूप में भेजें');
  end if;
  v := btrim(regexp_replace(p_obj ->> p_key, E'[\\x01-\\x08\\x0B\\x0C\\x0E-\\x1F\\x7F]', '', 'g'), E' \t\r\n');
  if v = '' then return null; end if;
  if char_length(v) > p_max then
    perform esi.fail(p_field, 'This text is too long', 'यह जानकारी बहुत लंबी है');
  end if;
  return v;
end;
$$;

-- Hindi digits become standard digits; spaces and hyphens are dropped.
create or replace function esi.code_value(p_obj jsonb, p_key text, p_field text)
returns text language plpgsql set search_path = '' as $$
begin
  return nullif(upper(regexp_replace(
    translate(esi.text_value(p_obj, p_key, p_field, 60), '०१२३४५६७८९', '0123456789'),
    '[ \t-]', '', 'g')), '');
end;
$$;

create or replace function esi.date_value(p_obj jsonb, p_key text, p_field text)
returns date language plpgsql set search_path = '' as $$
declare
  v text := esi.text_value(p_obj, p_key, p_field, 10);
  d date;
begin
  if v is null then
    perform esi.fail(p_field, 'Enter the date', 'तारीख दर्ज करें');
  end if;
  if v !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    perform esi.fail(p_field, 'Enter a valid date', 'सही तारीख दर्ज करें');
  end if;
  begin
    d := v::date;
  exception when others then
    perform esi.fail(p_field, 'Enter a valid date', 'सही तारीख दर्ज करें');
  end;
  if d < date '1900-01-01' then
    perform esi.fail(p_field, 'Enter a valid date', 'सही तारीख दर्ज करें');
  end if;
  return d;
end;
$$;

-- A name must contain something besides digits and punctuation.
create or replace function esi.is_name(v text)
returns boolean language sql immutable set search_path = '' as $$
  select translate(v, E' \t\r\n0123456789०१२३४५६७८९.,:;!?''"`~@#$%^&*()-_=+[]{}<>|/\\।॥', '') <> '';
$$;

-- ── 4. One record as JSON (used by the form, the reports and the export) ─────
create or replace function esi.record_json(p_submission_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select (to_jsonb(s) - 'id' - 'last_request_id' - 'reopened_by' - 'reopen_reason')
         || jsonb_build_object(
              'employee_name', e.name,
              'employee_code', e.employee_code,
              'employee_active', e.is_active,
              'last_request_id', s.last_request_id,
              'family', coalesce((
                select jsonb_agg(to_jsonb(f) - 'id' - 'submission_id' - 'position' order by f.position)
                from esi.family_members f where f.submission_id = s.id), '[]'::jsonb))
  from esi.submissions s
  join public.employees e on e.id = s.employee_id
  where s.id = p_submission_id;
$$;

revoke all on all functions in schema esi from public;

-- ── 5. Employee side ────────────────────────────────────────────────────────
create or replace function public.esi_my_access()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'is_admin', esi.is_admin(),
    'can_fill', esi.can_fill(),
    'can_view', coalesce((select p.can_view and p.view_login = auth.uid()
                          from esi.permissions p where p.employee_id = esi.me()), false));
$$;

-- The caller's own form, and nobody else's: there is no parameter.
create or replace function public.esi_my_form()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_me uuid := esi.me();
begin
  if v_me is null or not esi.can_fill() then
    raise exception 'You do not have access to the ESI form. / आपको ESI फ़ॉर्म की अनुमति नहीं है।'
      using errcode = '42501';
  end if;
  return (
    select jsonb_build_object(
      'employee_name', e.name,
      'employee_code', e.employee_code,
      'submission', (select esi.record_json(s.id) from esi.submissions s where s.employee_id = v_me))
    from public.employees e where e.id = v_me);
end;
$$;

-- Saves the form and every family member in one transaction, for the caller.
-- p_request_id identifies one press of Submit: repeating it is answered as
-- success without writing again, so a lost reply can be retried safely.
create or replace function public.esi_submit(p_request_id uuid, p_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_me     uuid := esi.me();
  v_today  date := (now() at time zone 'Asia/Kolkata')::date;
  v_old    esi.submissions%rowtype;
  v        esi.submissions%rowtype;
  v_family jsonb;
  m        jsonb;
  i        integer := 0;
  v_first  text; v_middle text; v_last text; v_dob date; v_rel text;
  v_path   text;
begin
  if v_me is null or not esi.can_fill() then
    raise exception 'You do not have access to the ESI form. / आपको ESI फ़ॉर्म की अनुमति नहीं है।'
      using errcode = '42501';
  end if;
  if p_request_id is null or p_data is null or jsonb_typeof(p_data) <> 'object' then
    perform esi.fail('form', 'The form could not be read', 'फ़ॉर्म पढ़ा नहीं जा सका');
  end if;

  -- One submit at a time per person: a double tap waits, then sees the first.
  perform pg_advisory_xact_lock(hashtextextended(v_me::text, 4712));
  select * into v_old from esi.submissions where employee_id = v_me for update;
  if found then
    if v_old.status = 'submitted' then
      if v_old.last_request_id = p_request_id then
        return jsonb_build_object('saved', true, 'revision', v_old.revision);
      end if;
      perform esi.fail('duplicate', 'You have already submitted your ESI form', 'आप अपना ESI फ़ॉर्म पहले ही जमा कर चुके हैं');
    elsif v_old.last_request_id = p_request_id then
      perform esi.fail('stale', 'This form was reopened. Please load it again', 'यह फ़ॉर्म दोबारा खोला गया है। कृपया इसे फिर से लोड करें');
    end if;
  end if;

  v.first_name  := esi.text_value(p_data, 'first_name',  'first_name',  100);
  v.middle_name := esi.text_value(p_data, 'middle_name', 'middle_name', 100);
  v.last_name   := esi.text_value(p_data, 'last_name',   'last_name',   100);
  if v.first_name is null then
    perform esi.fail('first_name', 'Enter your first name', 'अपना पहला नाम दर्ज करें');
  end if;
  if not esi.is_name(v.first_name) then
    perform esi.fail('first_name', 'Enter a valid name', 'सही नाम दर्ज करें');
  end if;
  v.no_surname := coalesce(p_data -> 'no_surname' = 'true'::jsonb, false);
  if v.no_surname then
    v.last_name := null;
  elsif v.last_name is null then
    perform esi.fail('last_name', 'Enter your last name, or tick "No surname"', 'अपना उपनाम दर्ज करें, या "उपनाम नहीं है" चुनें');
  elsif not esi.is_name(v.last_name) then
    perform esi.fail('last_name', 'Enter a valid name', 'सही नाम दर्ज करें');
  end if;

  v.date_of_joining := esi.date_value(p_data, 'date_of_joining', 'date_of_joining');
  v.date_of_birth   := esi.date_value(p_data, 'date_of_birth',   'date_of_birth');
  if v.date_of_birth >= v_today then
    perform esi.fail('date_of_birth', 'Date of birth must be in the past', 'जन्म तिथि आज से पहले की होनी चाहिए');
  end if;
  if v.date_of_joining > v_today + 366 then
    perform esi.fail('date_of_joining', 'Date of joining is too far in the future', 'नियुक्ति की तिथि बहुत आगे की है');
  end if;
  if v.date_of_joining <= v.date_of_birth then
    perform esi.fail('date_of_joining', 'Date of joining must be after date of birth', 'नियुक्ति की तिथि जन्म तिथि के बाद होनी चाहिए');
  end if;

  v.mobile := esi.code_value(p_data, 'mobile', 'mobile');
  if v.mobile is null or v.mobile !~ '^[0-9]{10}$' then
    perform esi.fail('mobile', 'Mobile number must be 10 digits', 'मोबाइल नंबर 10 अंकों का होना चाहिए');
  end if;

  v.permanent_address := esi.text_value(p_data, 'permanent_address', 'permanent_address', 500);
  if v.permanent_address is null then
    perform esi.fail('permanent_address', 'Enter your permanent address', 'अपना स्थायी पता दर्ज करें');
  end if;
  v.same_address := coalesce(p_data -> 'same_address' = 'true'::jsonb, false);
  v.current_address := case when v.same_address then v.permanent_address
                            else esi.text_value(p_data, 'current_address', 'current_address', 500) end;
  if v.current_address is null then
    perform esi.fail('current_address', 'Enter your current address', 'अपना वर्तमान पता दर्ज करें');
  end if;

  v.gender := p_data ->> 'gender';
  if v.gender is null or v.gender not in ('male', 'female', 'other') then
    perform esi.fail('gender', 'Select your gender', 'अपना लिंग चुनें');
  end if;
  v.marital_status := p_data ->> 'marital_status';
  if v.marital_status is null or v.marital_status not in ('single', 'married', 'divorced', 'widowed') then
    perform esi.fail('marital_status', 'Select your marital status', 'अपनी वैवाहिक स्थिति चुनें');
  end if;

  v.aadhaar := esi.code_value(p_data, 'aadhaar', 'aadhaar');
  if v.aadhaar is null or v.aadhaar !~ '^[0-9]{12}$' then
    perform esi.fail('aadhaar', 'Aadhaar number must be 12 digits', 'आधार नंबर 12 अंकों का होना चाहिए');
  end if;
  v.pan := esi.code_value(p_data, 'pan', 'pan');
  if v.pan is null then
    perform esi.fail('pan', 'Enter your PAN number', 'अपना पैन नंबर दर्ज करें');
  end if;
  if v.pan !~ '^[A-Z]{5}[0-9]{4}[A-Z]$' then
    perform esi.fail('pan', 'PAN must look like ABCDE1234F', 'पैन ABCDE1234F जैसा होना चाहिए');
  end if;
  v.bank_account := esi.code_value(p_data, 'bank_account', 'bank_account');
  if v.bank_account is null then
    perform esi.fail('bank_account', 'Enter your bank account number', 'अपना बैंक खाता नंबर दर्ज करें');
  end if;
  if v.bank_account !~ '^[0-9]{1,40}$' then
    perform esi.fail('bank_account', 'Bank account number must contain digits only', 'बैंक खाता संख्या में केवल अंक होने चाहिए');
  end if;
  v.ifsc := esi.code_value(p_data, 'ifsc', 'ifsc');
  if v.ifsc is null then
    perform esi.fail('ifsc', 'Enter your bank IFSC code', 'अपने बैंक का IFSC कोड दर्ज करें');
  end if;
  if v.ifsc !~ '^[A-Z]{4}0[A-Z0-9]{6}$' then
    perform esi.fail('ifsc', 'IFSC must look like SBIN0001234', 'IFSC कोड SBIN0001234 जैसा होना चाहिए');
  end if;

  v_family := coalesce(p_data -> 'family', '[]'::jsonb);
  if jsonb_typeof(v_family) <> 'array' then
    perform esi.fail('family', 'Family details could not be read', 'परिवार का विवरण पढ़ा नहीं जा सका');
  end if;
  if jsonb_array_length(v_family) > 100 then
    perform esi.fail('family', 'Too many family members', 'परिवार के सदस्य बहुत अधिक हैं');
  end if;

  if v_old.id is null then
    insert into esi.submissions (
      employee_id, first_name, middle_name, last_name, no_surname, date_of_joining, date_of_birth, mobile,
      permanent_address, current_address, same_address, gender, marital_status,
      aadhaar, pan, bank_account, ifsc, last_request_id
    ) values (
      v_me, v.first_name, v.middle_name, v.last_name, v.no_surname, v.date_of_joining, v.date_of_birth, v.mobile,
      v.permanent_address, v.current_address, v.same_address, v.gender, v.marital_status,
      v.aadhaar, v.pan, v.bank_account, v.ifsc, p_request_id
    ) returning * into v;
  else
    update esi.submissions set
      status = 'submitted', revision = revision + 1,
      first_name = v.first_name, middle_name = v.middle_name, last_name = v.last_name,
      no_surname = v.no_surname,
      date_of_joining = v.date_of_joining, date_of_birth = v.date_of_birth, mobile = v.mobile,
      permanent_address = v.permanent_address, current_address = v.current_address,
      same_address = v.same_address, gender = v.gender, marital_status = v.marital_status,
      aadhaar = v.aadhaar, pan = v.pan, bank_account = v.bank_account, ifsc = v.ifsc,
      submitted_at = now(), last_request_id = p_request_id
    where id = v_old.id
    returning * into v;
    delete from esi.family_members where submission_id = v.id;
  end if;

  for m in select value from jsonb_array_elements(v_family) loop
    i := i + 1;
    v_path := 'family.' || (i - 1) || '.';
    if jsonb_typeof(m) <> 'object' then
      perform esi.fail('family', 'Family details could not be read', 'परिवार का विवरण पढ़ा नहीं जा सका');
    end if;
    v_first  := esi.text_value(m, 'first_name',  v_path || 'first_name',  100);
    v_middle := esi.text_value(m, 'middle_name', v_path || 'middle_name', 100);
    v_last   := esi.text_value(m, 'last_name',   v_path || 'last_name',   100);
    if v_first is null then
      perform esi.fail(v_path || 'first_name', 'Enter the family member''s first name', 'परिवार के सदस्य का पहला नाम दर्ज करें');
    end if;
    if not esi.is_name(v_first) then
      perform esi.fail(v_path || 'first_name', 'Enter a valid name', 'सही नाम दर्ज करें');
    end if;
    v_dob := esi.date_value(m, 'date_of_birth', v_path || 'date_of_birth');
    if v_dob > v_today then
      perform esi.fail(v_path || 'date_of_birth', 'Date of birth cannot be in the future', 'जन्म तिथि आगे की नहीं हो सकती');
    end if;
    v_rel := m ->> 'relationship';
    if v_rel is null or v_rel not in ('father', 'mother', 'husband', 'wife', 'son', 'daughter') then
      perform esi.fail(v_path || 'relationship', 'Select the relationship', 'संबंध चुनें');
    end if;
    insert into esi.family_members
      (submission_id, position, first_name, middle_name, last_name, date_of_birth, relationship)
    values (v.id, i, v_first, v_middle, v_last, v_dob, v_rel);
  end loop;

  insert into esi.audit_log (actor_employee_id, action, target_employee_id, detail)
  values (v_me, case when v.revision = 1 then 'submit' else 'resubmit' end, v_me,
          jsonb_build_object('revision', v.revision, 'family_members', i));

  return jsonb_build_object('saved', true, 'revision', v.revision);
end;
$$;

-- ── 6. Permissions (admin only) ─────────────────────────────────────────────
-- Employees with a permission row. Anyone not listed has both switched off.
create or replace function public.esi_admin_permissions()
returns table (employee_id uuid, can_fill boolean, can_view boolean)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not esi.is_admin() then
    raise exception 'Only a Hub admin can manage ESI permissions.' using errcode = '42501';
  end if;
  return query
    select p.employee_id,
           coalesce(p.can_fill and e.is_active and p.fill_login = e.auth_user_id, false),
           coalesce(p.can_view and e.is_active and p.view_login = e.auth_user_id, false)
    from esi.permissions p join public.employees e on e.id = p.employee_id;
end;
$$;

create or replace function public.esi_admin_set_permission(p_employee_id uuid, p_permission text, p_enabled boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_emp public.employees%rowtype;
  v_old boolean;
  v     esi.permissions%rowtype;
begin
  if not esi.is_admin() then
    raise exception 'Only a Hub admin can manage ESI permissions.' using errcode = '42501';
  end if;
  if p_permission is null or p_permission not in ('form', 'access') or p_enabled is null then
    raise exception 'Unknown permission.' using errcode = 'P0001';
  end if;
  select * into v_emp from public.employees where id = p_employee_id for share;
  if not found then
    raise exception 'Employee not found.' using errcode = 'P0001';
  end if;
  if p_enabled and not v_emp.is_active then
    raise exception '% is inactive: ESI cannot be switched on.', v_emp.name using errcode = 'P0001';
  end if;

  if p_enabled and v_emp.auth_user_id is null then
    raise exception '% has no Hub login yet: ESI cannot be switched on.', v_emp.name using errcode = 'P0001';
  end if;

  insert into esi.permissions (employee_id) values (p_employee_id) on conflict do nothing;
  select * into v from esi.permissions where employee_id = p_employee_id for update;
  v_old := coalesce(case when p_permission = 'form' then v.can_fill and v.fill_login = v_emp.auth_user_id
                         else v.can_view and v.view_login = v_emp.auth_user_id end, false);

  update esi.permissions set
    can_fill   = case when p_permission = 'form'   then p_enabled else can_fill end,
    can_view   = case when p_permission = 'access' then p_enabled else can_view end,
    fill_login = case when p_permission = 'form'   and p_enabled then v_emp.auth_user_id else fill_login end,
    view_login = case when p_permission = 'access' and p_enabled then v_emp.auth_user_id else view_login end,
    updated_at = now(), updated_by = esi.me()
  where employee_id = p_employee_id
  returning * into v;

  if v_old is distinct from p_enabled then
    insert into esi.audit_log (actor_employee_id, action, target_employee_id, detail)
    values (esi.me(), 'permission', p_employee_id,
            jsonb_build_object('permission', p_permission, 'enabled', p_enabled));
  end if;
  return jsonb_build_object('employee_id', v.employee_id,
                            'can_fill', coalesce(v.can_fill and v.fill_login = v_emp.auth_user_id, false),
                            'can_view', coalesce(v.can_view and v.view_login = v_emp.auth_user_id, false));
end;
$$;

-- ── 7. Reports ──────────────────────────────────────────────────────────────
-- The list carries no identifiers at all. Dates are Asia/Kolkata days.
create or replace function public.esi_report_list(p_from date default null, p_to date default null)
returns table (
  employee_id     uuid,
  employee_name   text,
  employee_code   text,
  employee_active boolean,
  submitted_at    timestamptz,
  status          text,
  revision        integer
) language plpgsql stable security definer set search_path = '' as $$
begin
  if not esi.can_read_reports() then
    raise exception 'You do not have access to ESI reports.' using errcode = '42501';
  end if;
  return query
    select s.employee_id, e.name::text, e.employee_code::text, e.is_active,
           s.submitted_at, s.status, s.revision
    from esi.submissions s
    join public.employees e on e.id = s.employee_id
    where (p_from is null or (s.submitted_at at time zone 'Asia/Kolkata')::date >= p_from)
      and (p_to   is null or (s.submitted_at at time zone 'Asia/Kolkata')::date <= p_to)
    order by s.submitted_at desc, e.name;
end;
$$;

create or replace function public.esi_report_detail(p_employee_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_record jsonb;
begin
  if not esi.can_read_reports() then
    raise exception 'You do not have access to ESI reports.' using errcode = '42501';
  end if;
  select esi.record_json(s.id) || jsonb_build_object(
           'reopen_reason', s.reopen_reason,
           'reopened_by_name', (select r.name from public.employees r where r.id = s.reopened_by))
    into v_record
    from esi.submissions s where s.employee_id = p_employee_id;
  -- The record is only handed out together with its audit entry.
  if v_record is not null then
    insert into esi.audit_log (actor_employee_id, action, target_employee_id)
    values (esi.me(), 'view', p_employee_id);
  end if;
  return v_record;
end;
$$;

-- Full records for the Excel file, for admins and "ESI Access". Every call is logged.
-- Forms reopened for correction are left out until they are submitted again.
create or replace function public.esi_export(p_employee_ids uuid[])
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_rows jsonb;
  v_ids  jsonb;
begin
  if not esi.can_read_reports() then
    raise exception 'You do not have access to ESI reports.' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(esi.record_json(s.id) order by e.employee_code, e.name), '[]'::jsonb),
         coalesce(jsonb_agg(s.employee_id), '[]'::jsonb)
    into v_rows, v_ids
    from esi.submissions s join public.employees e on e.id = s.employee_id
    where s.employee_id = any (p_employee_ids) and s.status = 'submitted';

  if jsonb_array_length(v_rows) > 0 then
    insert into esi.audit_log (actor_employee_id, action, detail)
    values (esi.me(), 'export', jsonb_build_object('count', jsonb_array_length(v_rows), 'employee_ids', v_ids));
  end if;
  return v_rows;
end;
$$;

-- Lets the employee correct a submitted form; the same record is updated when
-- they send it again. For admins and "ESI Access". Who, when and why are kept.
drop function if exists public.esi_admin_reopen(uuid);  -- first version: admin only, no reason

create or replace function public.esi_reopen(p_employee_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_reason text := nullif(btrim(coalesce(p_reason, ''), E' \t\r\n'), '');
begin
  if not esi.can_read_reports() then
    raise exception 'You do not have access to ESI reports.' using errcode = '42501';
  end if;
  if p_employee_id = esi.me() then
    raise exception 'You cannot reopen your own form. Ask an admin or another person with ESI Access.' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.employees where id = p_employee_id and is_active) then
    raise exception 'This person is no longer active, so their form cannot be reopened.' using errcode = 'P0001';
  end if;
  if v_reason is null or not esi.is_name(v_reason) then
    perform esi.fail('reason', 'Enter the reason for reopening', 'दोबारा खोलने का कारण लिखें');
  end if;
  if char_length(v_reason) > 500 then
    perform esi.fail('reason', 'This text is too long', 'यह जानकारी बहुत लंबी है');
  end if;
  if translate(v_reason, '०१२३४५६७८९', '0123456789') ~ '([0-9][ ._/-]?){8}[0-9]|[A-Za-z]{5}[0-9]{4}[A-Za-z]' then
    perform esi.fail('reason', 'Do not write Aadhaar, PAN, account or mobile numbers in the reason',
                     'कारण में आधार, पैन, खाता या मोबाइल नंबर न लिखें');
  end if;
  update esi.submissions
     set status = 'reopened', reopened_at = now(), reopened_by = esi.me(), reopen_reason = v_reason
   where employee_id = p_employee_id and status = 'submitted';
  if not found then
    raise exception 'There is no submitted form to reopen.' using errcode = 'P0001';
  end if;
  insert into esi.audit_log (actor_employee_id, action, target_employee_id, detail)
  values (esi.me(), 'reopen', p_employee_id, jsonb_build_object('reason', v_reason));
  return jsonb_build_object(
    'form_enabled', coalesce((select p.can_fill and e.is_active and p.fill_login = e.auth_user_id
                              from esi.permissions p join public.employees e on e.id = p.employee_id
                              where p.employee_id = p_employee_id), false));
end;
$$;

-- ── 8. Deactivation closes ESI access ───────────────────────────────────────
create or replace function esi.close_access_on_deactivate()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update esi.permissions set can_fill = false, can_view = false, updated_at = now()
   where employee_id = new.id and (can_fill or can_view);
  if found then
    insert into esi.audit_log (actor_employee_id, action, target_employee_id)
    values ((select id from public.employees where auth_user_id = auth.uid()), 'access_closed_on_deactivate', new.id);
  end if;
  return new;
end;
$$;
revoke all on function esi.close_access_on_deactivate() from public;

drop trigger if exists esi_close_access on public.employees;
create trigger esi_close_access
  after update of is_active on public.employees
  for each row when (old.is_active and not new.is_active)
  execute function esi.close_access_on_deactivate();

-- ── 9. Who may call what ────────────────────────────────────────────────────
revoke all on function public.esi_my_access()                             from public, anon;
revoke all on function public.esi_my_form()                               from public, anon;
revoke all on function public.esi_submit(uuid, jsonb)                     from public, anon;
revoke all on function public.esi_admin_permissions()                     from public, anon;
revoke all on function public.esi_admin_set_permission(uuid, text, boolean) from public, anon;
revoke all on function public.esi_report_list(date, date)                 from public, anon;
revoke all on function public.esi_report_detail(uuid)                     from public, anon;
revoke all on function public.esi_export(uuid[])                          from public, anon;
revoke all on function public.esi_reopen(uuid, text)                      from public, anon;
grant execute on function public.esi_my_access()                             to authenticated;
grant execute on function public.esi_my_form()                               to authenticated;
grant execute on function public.esi_submit(uuid, jsonb)                     to authenticated;
grant execute on function public.esi_admin_permissions()                     to authenticated;
grant execute on function public.esi_admin_set_permission(uuid, text, boolean) to authenticated;
grant execute on function public.esi_report_list(date, date)                 to authenticated;
grant execute on function public.esi_report_detail(uuid)                     to authenticated;
grant execute on function public.esi_export(uuid[])                          to authenticated;
grant execute on function public.esi_reopen(uuid, text)                      to authenticated;
