-- ============================================================================
-- ESI: one supervisor, many labourers.                            2026-12-31
--
-- Corrects 20261229130000_esi_module.sql, which allowed one form per employee.
-- A Hub employee with "ESI Form" (the supervisor) now sends one form for each
-- labourer working under them. Labourers have no Hub account.
--
-- Apply on the LIVE server only, as role postgres, AFTER 20261229130000 and
-- 20261229140000, with the `esi-documents` edge function of the same release:
--   psql -v ON_ERROR_STOP=1 -1 -f 20261231120000_esi_labour.sql
--   NOTIFY pgrst, 'reload schema';
-- Rollback: 20261231120000_esi_labour_rollback.sql (deletes no form).
-- Do not re-run the two earlier ESI files after this one, except in the rollback.
--
-- WHAT CHANGES
--   * esi.submissions.employee_id is the SUPERVISOR and is no longer unique.
--     submissions.id identifies one labourer's form: family members, documents,
--     reopening, viewing and export all go by it.
--   * The supervisor is always found from auth.uid(). No function accepts one.
--   * Documents belong to a form (form_id), so photos of one labourer can never
--     be used for another.
--   * Forms that existed before this file are kept exactly as they are, with
--     kind 'unconfirmed': nobody can tell from the data whether such a form
--     describes the submitter or a labourer. An ESI admin decides, once, with
--     esi_set_form_kind(). Until then they are shown apart, and are not counted
--     or exported as labourers.
--   * One Aadhaar number can be on one form only.
--
-- Everything else (private schema, admin list, permissions bound to a login,
-- private bucket, audit log without form values) is as before.
-- Idempotent: safe to re-run.
-- ============================================================================

-- ── 1. Submissions ──────────────────────────────────────────────────────────
drop trigger if exists esi_commit_documents on esi.submissions; -- made again in section 6

alter table esi.submissions drop constraint if exists submissions_employee_id_key;
do $$
begin
  if exists (select 1 from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
             where i.indrelid = 'esi.submissions'::regclass and i.indisunique and i.indnatts = 1 and a.attname = 'employee_id') then
    raise exception 'esi.submissions.employee_id is still unique under another name. Nothing was changed.';
  end if;
end $$;

-- Rows already here take the first default; rows added from now on the second.
alter table esi.submissions add column if not exists kind text not null default 'unconfirmed'
  constraint esi_kind_check check (kind in ('labour', 'self', 'unconfirmed'));
alter table esi.submissions alter column kind set default 'labour';
alter table esi.submissions add column if not exists before_labour boolean not null default true;
alter table esi.submissions alter column before_labour set default false;
-- The verified login that first sent the form. Not known for earlier forms.
alter table esi.submissions add column if not exists supervisor_login uuid;
create index if not exists esi_submissions_supervisor on esi.submissions (employee_id);
create index if not exists esi_submissions_aadhaar on esi.submissions (aadhaar);

-- ── 2. Documents belong to a form ───────────────────────────────────────────
alter table esi.documents add column if not exists form_id uuid;
alter table esi.documents add column if not exists before_labour boolean not null default true;
alter table esi.documents alter column before_labour set default false;
-- Earlier files: those of a form follow it. Photos uploaded but never submitted
-- are kept together as that person's one unfinished form.
with owner as (
  select o.employee_id, coalesce(s.id, gen_random_uuid()) as form_id
  from (select distinct employee_id from esi.documents where form_id is null) o
  left join esi.submissions s on s.employee_id = o.employee_id and s.before_labour)
update esi.documents d set form_id = coalesce(d.submission_id, owner.form_id)
  from owner where owner.employee_id = d.employee_id and d.form_id is null;
alter table esi.documents alter column form_id set not null;
alter table esi.documents drop constraint if exists esi_doc_form_check;
alter table esi.documents add constraint esi_doc_form_check check (submission_id is null or submission_id = form_id);
drop index if exists esi.esi_documents_one_staged;
drop index if exists esi.esi_documents_one_committed;
create unique index if not exists esi_documents_form_staged    on esi.documents (form_id, doc_type) where state = 'staged';
create unique index if not exists esi_documents_form_committed on esi.documents (form_id, doc_type) where state = 'committed';

-- ── 3. Audit entries name the form ──────────────────────────────────────────
alter table esi.audit_log add column if not exists submission_id uuid;
create index if not exists esi_audit_submission on esi.audit_log (submission_id);

-- Labour forms set aside by the rollback come back. The rows are unchanged.
do $$
begin
  if to_regclass('esi.parked_submissions') is not null then
    insert into esi.submissions    select * from esi.parked_submissions;
    insert into esi.family_members select * from esi.parked_family_members;
    insert into esi.documents      select * from esi.parked_documents;
    drop table esi.parked_submissions, esi.parked_family_members, esi.parked_documents;
  end if;
end $$;

-- ── 4. Helpers ──────────────────────────────────────────────────────────────
create or replace function esi.full_name(s esi.submissions)
returns text language sql immutable set search_path = '' as $$
  select concat_ws(' ', s.first_name, s.middle_name, s.last_name);
$$;

-- One form as JSON (the form page, View Details and the export).
create or replace function esi.record_json(p_submission_id uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select (to_jsonb(s) - 'id' - 'employee_id' - 'supervisor_login' - 'reopened_by')
         || jsonb_build_object(
              'submission_id', s.id,
              'supervisor_id', s.employee_id,
              'supervisor_name', e.name,
              'supervisor_code', e.employee_code,
              'supervisor_active', e.is_active,
              'family', coalesce((
                select jsonb_agg(to_jsonb(f) - 'id' - 'submission_id' - 'position' order by f.position)
                from esi.family_members f where f.submission_id = s.id), '[]'::jsonb),
              'documents', coalesce((
                select jsonb_object_agg(d.doc_type, d.id) from esi.documents d
                where d.form_id = s.id and d.state = 'committed'), '{}'::jsonb))
  from esi.submissions s
  join public.employees e on e.id = s.employee_id
  where s.id = p_submission_id;
$$;

-- May this supervisor add or change this form and its photos right now?
-- True for a form nobody has started, or their own while it is not locked.
drop function if exists esi.can_edit(uuid);
create or replace function esi.can_edit(p_employee_id uuid, p_form_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select p_form_id is not null
     and exists (select 1 from public.employees e join esi.permissions p on p.employee_id = e.id
                 where e.id = p_employee_id and e.is_active and p.can_fill and p.fill_login = e.auth_user_id)
     and not exists (select 1 from esi.submissions s
                     where s.id = p_form_id and (s.employee_id <> p_employee_id or s.status = 'submitted'))
     and not exists (select 1 from esi.documents d
                     where d.form_id = p_form_id and d.employee_id <> p_employee_id);
$$;
revoke all on all functions in schema esi from public;

-- ── 5. Supervisor side ──────────────────────────────────────────────────────
-- The caller's own labourers, and photos uploaded for a form not yet sent.
create or replace function public.esi_my_labour()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_me uuid := esi.me();
begin
  if v_me is null or not esi.can_fill() then
    raise exception 'You do not have access to the ESI form. / आपको ESI फ़ॉर्म की अनुमति नहीं है।' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'forms', coalesce((
      select jsonb_agg(jsonb_build_object(
               'submission_id', s.id, 'labour_name', esi.full_name(s), 'status', s.status, 'kind', s.kind,
               'submitted_at', s.submitted_at,
               'reopen_reason', case when s.status = 'reopened' then s.reopen_reason end)
             order by (s.status = 'reopened') desc, s.submitted_at desc, s.id)
      from esi.submissions s where s.employee_id = v_me), '[]'::jsonb),
    'unfinished', coalesce((
      select jsonb_agg(jsonb_build_object('form_id', x.form_id, 'photos', x.photos, 'started_at', x.started_at) order by x.started_at desc)
      from (select d.form_id, count(*) as photos, min(d.created_at) as started_at
            from esi.documents d
            where d.employee_id = v_me and d.state = 'staged'
              and not exists (select 1 from esi.submissions s where s.id = d.form_id)
            group by d.form_id) x), '[]'::jsonb));
end;
$$;

-- One of the caller's own forms. A form that does not exist and one that is
-- somebody else's get the same answer: null.
drop function if exists public.esi_my_form();
create or replace function public.esi_my_form(p_form_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_me uuid := esi.me();
begin
  if v_me is null or not esi.can_fill() then
    raise exception 'You do not have access to the ESI form. / आपको ESI फ़ॉर्म की अनुमति नहीं है।' using errcode = '42501';
  end if;
  return jsonb_build_object('submission',
    (select esi.record_json(s.id) from esi.submissions s where s.id = p_form_id and s.employee_id = v_me));
end;
$$;

-- Saves one labourer's form and family in one transaction, for the caller.
-- p_form_id    the form: made up by the browser for a new one, then its id.
-- p_request_id one press of Submit: repeating it is answered as success without
--              writing again, so a lost reply can be retried safely.
drop function if exists public.esi_submit(uuid, jsonb);
create or replace function public.esi_submit(p_form_id uuid, p_request_id uuid, p_data jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_me     uuid := esi.me();
  v_today  date := (now() at time zone 'Asia/Kolkata')::date;
  v_old    esi.submissions%rowtype;
  v_twin   esi.submissions%rowtype;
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
  if p_form_id is null or p_request_id is null or p_data is null or jsonb_typeof(p_data) <> 'object' then
    perform esi.fail('form', 'The form could not be read', 'फ़ॉर्म पढ़ा नहीं जा सका');
  end if;

  -- One submit at a time per form: a double tap waits, then sees the first.
  perform pg_advisory_xact_lock(hashtextextended(p_form_id::text, 4712));
  select * into v_old from esi.submissions where id = p_form_id for update;
  if found then
    if v_old.employee_id <> v_me then
      raise exception 'This form is not available to you. / यह फ़ॉर्म आपके लिए उपलब्ध नहीं है।' using errcode = '42501';
    elsif v_old.status = 'submitted' then
      if v_old.last_request_id = p_request_id then
        return jsonb_build_object('saved', true, 'revision', v_old.revision);
      end if;
      perform esi.fail('duplicate', 'This form has already been submitted', 'यह फ़ॉर्म पहले ही जमा हो चुका है');
    elsif v_old.last_request_id = p_request_id then
      perform esi.fail('stale', 'This form was reopened. Please load it again', 'यह फ़ॉर्म दोबारा खोला गया है। कृपया इसे फिर से लोड करें');
    end if;
  elsif not esi.can_edit(v_me, p_form_id) then
    raise exception 'This form is not available to you. / यह फ़ॉर्म आपके लिए उपलब्ध नहीं है।' using errcode = '42501';
  end if;

  v.first_name  := esi.text_value(p_data, 'first_name',  'first_name',  100);
  v.middle_name := esi.text_value(p_data, 'middle_name', 'middle_name', 100);
  v.last_name   := esi.text_value(p_data, 'last_name',   'last_name',   100);
  if v.first_name is null then
    perform esi.fail('first_name', 'Enter the first name', 'पहला नाम दर्ज करें');
  end if;
  if not esi.is_name(v.first_name) then
    perform esi.fail('first_name', 'Enter a valid name', 'सही नाम दर्ज करें');
  end if;
  v.no_surname := coalesce(p_data -> 'no_surname' = 'true'::jsonb, false);
  if v.no_surname then
    v.last_name := null;
  elsif v.last_name is null then
    perform esi.fail('last_name', 'Enter the last name, or tick "No surname"', 'उपनाम दर्ज करें, या "उपनाम नहीं है" चुनें');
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
    perform esi.fail('permanent_address', 'Enter the permanent address', 'स्थायी पता दर्ज करें');
  end if;
  v.same_address := coalesce(p_data -> 'same_address' = 'true'::jsonb, false);
  v.current_address := case when v.same_address then v.permanent_address
                            else esi.text_value(p_data, 'current_address', 'current_address', 500) end;
  if v.current_address is null then
    perform esi.fail('current_address', 'Enter the current address', 'वर्तमान पता दर्ज करें');
  end if;

  v.gender := p_data ->> 'gender';
  if v.gender is null or v.gender not in ('male', 'female', 'other') then
    perform esi.fail('gender', 'Select the gender', 'लिंग चुनें');
  end if;
  v.marital_status := p_data ->> 'marital_status';
  if v.marital_status is null or v.marital_status not in ('single', 'married', 'divorced', 'widowed') then
    perform esi.fail('marital_status', 'Select the marital status', 'वैवाहिक स्थिति चुनें');
  end if;

  v.aadhaar := esi.code_value(p_data, 'aadhaar', 'aadhaar');
  if v.aadhaar is null or v.aadhaar !~ '^[0-9]{12}$' then
    perform esi.fail('aadhaar', 'Aadhaar number must be 12 digits', 'आधार नंबर 12 अंकों का होना चाहिए');
  end if;
  v.pan := esi.code_value(p_data, 'pan', 'pan');
  if v.pan is null then
    perform esi.fail('pan', 'Enter the PAN number', 'पैन नंबर दर्ज करें');
  end if;
  if v.pan !~ '^[A-Z]{5}[0-9]{4}[A-Z]$' then
    perform esi.fail('pan', 'PAN must look like ABCDE1234F', 'पैन ABCDE1234F जैसा होना चाहिए');
  end if;
  v.bank_account := esi.code_value(p_data, 'bank_account', 'bank_account');
  if v.bank_account is null then
    perform esi.fail('bank_account', 'Enter the bank account number', 'बैंक खाता नंबर दर्ज करें');
  end if;
  if v.bank_account !~ '^[0-9]{1,40}$' then
    perform esi.fail('bank_account', 'Bank account number must contain digits only', 'बैंक खाता संख्या में केवल अंक होने चाहिए');
  end if;
  v.ifsc := esi.code_value(p_data, 'ifsc', 'ifsc');
  if v.ifsc is null then
    perform esi.fail('ifsc', 'Enter the bank IFSC code', 'बैंक का IFSC कोड दर्ज करें');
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

  -- One form per Aadhaar number. Two people sending the same number at the same
  -- moment take turns here. The refusal says whose form it is only when it is
  -- the caller's own; an attempt on somebody else's is logged (without the
  -- number) so that Finance can sort it out, and guessing is cut short.
  perform pg_advisory_xact_lock(hashtextextended(v.aadhaar, 4713));
  select * into v_twin from esi.submissions s where s.aadhaar = v.aadhaar and s.id <> p_form_id
   order by (s.employee_id = v_me) desc limit 1;
  if found and v_twin.employee_id = v_me then
    perform esi.fail('aadhaar',
      'You have already entered this Aadhaar number, for ' || esi.full_name(v_twin),
      'आप यह आधार नंबर पहले ही दर्ज कर चुके हैं: ' || esi.full_name(v_twin));
  elsif found then
    if (select count(*) from esi.audit_log a where a.actor_employee_id = v_me and a.action = 'duplicate_refused'
          and a.at > now() - interval '1 hour') >= 10 then
      perform esi.fail('aadhaar', 'Too many attempts. Contact HR or Finance', 'बहुत अधिक प्रयास। एचआर या फ़ाइनेंस से संपर्क करें');
    end if;
    insert into esi.audit_log (actor_employee_id, action, target_employee_id, submission_id)
    values (v_me, 'duplicate_refused', v_twin.employee_id, v_twin.id);
    -- An answer, not an error: an error would undo the log entry.
    return jsonb_build_object('saved', false, 'field', 'aadhaar',
      'message', 'This Aadhaar number is already registered. Check the number, or contact HR or Finance / '
                 'यह आधार नंबर पहले से दर्ज है। नंबर जाँचें, या एचआर या फ़ाइनेंस से संपर्क करें');
  end if;

  if v_old.id is null then
    insert into esi.submissions (
      id, employee_id, supervisor_login, first_name, middle_name, last_name, no_surname, date_of_joining, date_of_birth, mobile,
      permanent_address, current_address, same_address, gender, marital_status,
      aadhaar, pan, bank_account, ifsc, last_request_id
    ) values (
      p_form_id, v_me, auth.uid(), v.first_name, v.middle_name, v.last_name, v.no_surname, v.date_of_joining, v.date_of_birth, v.mobile,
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

  insert into esi.audit_log (actor_employee_id, action, target_employee_id, submission_id, detail)
  values (v_me, case when v.revision = 1 then 'submit' else 'resubmit' end, v_me, v.id,
          jsonb_build_object('revision', v.revision, 'family_members', i));

  return jsonb_build_object('saved', true, 'revision', v.revision);
end;
$$;

-- ── 6. Documents ────────────────────────────────────────────────────────────
-- Upload, step 1 (edge function only): note the file before it is stored.
drop function if exists public.esi_document_reserve(uuid, text, text, integer);
create or replace function public.esi_document_reserve(p_auth_user uuid, p_form_id uuid, p_doc_type text, p_mime text, p_size integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_emp uuid := (select id from public.employees where auth_user_id = p_auth_user and is_active);
  v_id  uuid;
  v_path text := gen_random_uuid()::text || case when p_mime = 'image/png' then '.png' else '.jpg' end;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_form_id::text, 4712));
  if v_emp is null or not esi.can_edit(v_emp, p_form_id) then
    raise exception 'You cannot upload documents now. / आप अभी दस्तावेज़ अपलोड नहीं कर सकते।' using errcode = '42501';
  end if;
  -- Per form, and a far higher limit per person that only a runaway program meets.
  if (select count(*) from esi.documents where form_id = p_form_id and created_at > now() - interval '1 hour') >= 40
     or (select count(*) from esi.documents where employee_id = v_emp and created_at > now() - interval '1 hour') >= 1000 then
    perform esi.fail('document', 'Too many uploads. Try again in an hour', 'बहुत अधिक अपलोड। एक घंटे बाद कोशिश करें');
  end if;
  insert into esi.documents (employee_id, form_id, doc_type, object_path, mime_type, size_bytes)
  values (v_emp, p_form_id, p_doc_type, v_path, p_mime, p_size) returning id into v_id;
  return jsonb_build_object('id', v_id, 'object_path', v_path);
end;
$$;

-- Step 2: the file is stored. It replaces any earlier one still waiting.
create or replace function public.esi_document_stage(p_document_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v esi.documents%rowtype;
  v_old jsonb;
begin
  select * into v from esi.documents where id = p_document_id;
  if not found then
    raise exception 'The upload was not found.' using errcode = 'P0001';
  end if;
  -- The same lock as esi_submit: a file cannot slip in while a form is sent.
  perform pg_advisory_xact_lock(hashtextextended(v.form_id::text, 4712));
  if not esi.can_edit(v.employee_id, v.form_id) then
    raise exception 'You cannot upload documents now. / आप अभी दस्तावेज़ अपलोड नहीं कर सकते।' using errcode = '42501';
  end if;
  with old as (
    update esi.documents set state = 'discarded', changed_at = now()
     where form_id = v.form_id and doc_type = v.doc_type and state = 'staged'
    returning object_path)
  select coalesce(jsonb_agg(object_path), '[]'::jsonb) into v_old from old;
  update esi.documents set state = 'staged', changed_at = now() where id = v.id and state = 'uploading';
  if not found then
    raise exception 'The upload was not found.' using errcode = 'P0001';
  end if;
  return jsonb_build_object('id', v.id, 'doc_type', v.doc_type, 'discard', v_old);
end;
$$;

-- The file of each kind that the next submit of this form would use.
drop function if exists public.esi_my_documents();
create or replace function public.esi_my_documents(p_form_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_me uuid := esi.me();
begin
  if v_me is null or not esi.can_fill() then
    raise exception 'You do not have access to the ESI form. / आपको ESI फ़ॉर्म की अनुमति नहीं है।' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_object_agg(d.doc_type, jsonb_build_object('id', d.id, 'staged', d.state = 'staged'))
    from (select distinct on (doc_type) id, doc_type, state from esi.documents
          where form_id = p_form_id and employee_id = v_me and state in ('staged', 'committed')
          order by doc_type, (state = 'staged') desc) d), '{}'::jsonb);
end;
$$;

-- Takes back a waiting file, or with no kind all of them. A submitted one stays.
drop function if exists public.esi_document_remove(text);
create or replace function public.esi_document_remove(p_form_id uuid, p_doc_type text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := esi.me();
  v_old jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_form_id::text, 4712));
  if v_me is null or not esi.can_edit(v_me, p_form_id) then
    raise exception 'You cannot change documents now. / आप अभी दस्तावेज़ नहीं बदल सकते।' using errcode = '42501';
  end if;
  with old as (
    update esi.documents set state = 'discarded', changed_at = now()
     where form_id = p_form_id and employee_id = v_me and state = 'staged' and (p_doc_type is null or doc_type = p_doc_type)
    returning object_path)
  select coalesce(jsonb_agg(object_path), '[]'::jsonb) into v_old from old;
  return jsonb_build_object('discard', v_old);
end;
$$;

-- Asked before every single view. The supervisor (while ESI Form is on) sees the
-- waiting and current files of their own forms; ESI admins and "ESI Access" see
-- current files only. A missing file and a refused one get the same answer.
create or replace function public.esi_document_open(p_document_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_me uuid := esi.me();
  v esi.documents%rowtype;
begin
  select * into v from esi.documents where id = p_document_id;
  if v_me is null or v.id is null or not (
       (v.employee_id = v_me and esi.can_fill() and v.state in ('staged', 'committed'))
    or (esi.can_read_reports() and v.state = 'committed')) then
    raise exception 'This document is not available to you.' using errcode = '42501';
  end if;
  insert into esi.audit_log (actor_employee_id, action, target_employee_id, submission_id, detail)
  values (v_me, 'document_view', v.employee_id, v.submission_id, jsonb_build_object('doc_type', v.doc_type, 'document_id', v.id));
  return jsonb_build_object('object_path', v.object_path, 'mime_type', v.mime_type);
end;
$$;

-- Runs inside esi_submit's transaction. Each of the four must be a file of THIS
-- form AND still be in the bucket; otherwise the whole submit is undone.
create or replace function esi.commit_documents()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  t record;
  v_replaced jsonb;
begin
  for t in select * from (values
      ('aadhaar_front', 'Aadhaar Card Front Photo',     'आधार कार्ड के आगे की फोटो'),
      ('aadhaar_back',  'Aadhaar Card Back Photo',      'आधार कार्ड के पीछे की फोटो'),
      ('pan_front',     'PAN Card Front Photo',         'पैन कार्ड के आगे की फोटो'),
      ('bank_passbook', 'Bank Passbook First Page Photo', 'बैंक पासबुक के पहले पेज की फोटो')
    ) as x(doc_type, en, hi)
  loop
    -- The file this submit would use: the waiting one, else the current one.
    if not exists (select 1 from storage.objects o where o.bucket_id = 'esi-documents' and o.name = (
                     select d.object_path from esi.documents d
                     where d.form_id = new.id and d.employee_id = new.employee_id and d.doc_type = t.doc_type
                       and d.state in ('staged', 'committed')
                     order by (d.state = 'staged') desc limit 1)) then
      perform esi.fail('document.' || t.doc_type, 'Upload the ' || t.en, t.hi || ' अपलोड करें');
    end if;
  end loop;

  -- The replaced files are kept, marked superseded.
  with old as (
    update esi.documents c set state = 'superseded', changed_at = now()
     where c.form_id = new.id and c.state = 'committed'
       and exists (select 1 from esi.documents s where s.form_id = c.form_id
                   and s.doc_type = c.doc_type and s.state = 'staged')
    returning c.doc_type)
  select coalesce(jsonb_agg(doc_type), '[]'::jsonb) into v_replaced from old;
  update esi.documents set state = 'committed', submission_id = new.id, revision = new.revision, changed_at = now()
   where form_id = new.id and state = 'staged';
  insert into esi.audit_log (actor_employee_id, action, target_employee_id, submission_id, detail)
  values (new.employee_id, 'documents_submitted', new.employee_id, new.id,
          jsonb_build_object('revision', new.revision, 'replaced', v_replaced));
  return new;
end;
$$;
revoke all on function esi.commit_documents() from public;
create trigger esi_commit_documents
  after insert or update of revision on esi.submissions
  for each row when (new.status = 'submitted')
  execute function esi.commit_documents();

-- ── 7. Reports ──────────────────────────────────────────────────────────────
-- One entry per form, for grouping by supervisor. No identifiers. One JSON value
-- rather than rows: the API cuts long row lists short without saying so.
-- duplicate_attempts: times another supervisor tried to enter the same Aadhaar.
drop function if exists public.esi_report_list(date, date);
create or replace function public.esi_labour_list(p_from date default null, p_to date default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not esi.can_read_reports() then
    raise exception 'You do not have access to ESI reports.' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'submission_id', s.id, 'labour_name', esi.full_name(s), 'kind', s.kind,
             'supervisor_id', s.employee_id, 'supervisor_name', e.name, 'supervisor_code', e.employee_code,
             'supervisor_active', e.is_active,
             'submitted_at', s.submitted_at, 'status', s.status, 'revision', s.revision,
             'duplicate_attempts', (select count(*) from esi.audit_log a
                                    where a.submission_id = s.id and a.action = 'duplicate_refused'))
           order by e.name, s.employee_id, s.submitted_at desc, s.id)
    from esi.submissions s
    join public.employees e on e.id = s.employee_id
    where (p_from is null or (s.submitted_at at time zone 'Asia/Kolkata')::date >= p_from)
      and (p_to   is null or (s.submitted_at at time zone 'Asia/Kolkata')::date <= p_to)), '[]'::jsonb);
end;
$$;

drop function if exists public.esi_report_detail(uuid);
create or replace function public.esi_report_detail(p_submission_id uuid)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_record jsonb;
begin
  if not esi.can_read_reports() then
    raise exception 'You do not have access to ESI reports.' using errcode = '42501';
  end if;
  select esi.record_json(s.id) || jsonb_build_object(
           'reopened_by_name', (select r.name from public.employees r where r.id = s.reopened_by))
    into v_record
    from esi.submissions s where s.id = p_submission_id;
  -- The record is only handed out together with its audit entry.
  if v_record is not null then
    insert into esi.audit_log (actor_employee_id, action, target_employee_id, submission_id)
    values (esi.me(), 'view', (v_record ->> 'supervisor_id')::uuid, p_submission_id);
  end if;
  return v_record;
end;
$$;

-- Full records for the Excel file: labourers' submitted forms only. A form
-- reopened for correction is left out until it is submitted again.
drop function if exists public.esi_export(uuid[]);
create or replace function public.esi_export(p_submission_ids uuid[])
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_rows jsonb;
  v_ids  jsonb;
begin
  if not esi.can_read_reports() then
    raise exception 'You do not have access to ESI reports.' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(esi.record_json(s.id) order by e.name, s.employee_id, esi.full_name(s), s.id), '[]'::jsonb),
         coalesce(jsonb_agg(s.id), '[]'::jsonb)
    into v_rows, v_ids
    from esi.submissions s join public.employees e on e.id = s.employee_id
    where s.id = any (p_submission_ids) and s.status = 'submitted' and s.kind = 'labour';

  if jsonb_array_length(v_rows) > 0 then
    insert into esi.audit_log (actor_employee_id, action, detail)
    values (esi.me(), 'export', jsonb_build_object('count', jsonb_array_length(v_rows), 'submission_ids', v_ids));
  end if;
  return v_rows;
end;
$$;

-- Lets the supervisor correct this one form. Nobody can reopen a form they sent.
drop function if exists public.esi_reopen(uuid, text);
create or replace function public.esi_reopen(p_submission_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_reason text := nullif(btrim(coalesce(p_reason, ''), E' \t\r\n'), '');
  v_owner  uuid := (select employee_id from esi.submissions where id = p_submission_id);
begin
  if not esi.can_read_reports() then
    raise exception 'You do not have access to ESI reports.' using errcode = '42501';
  end if;
  if v_owner = esi.me() then
    raise exception 'You cannot reopen a form you submitted. Ask an admin or another person with ESI Access.' using errcode = 'P0001';
  end if;
  if v_owner is not null and not exists (select 1 from public.employees where id = v_owner and is_active) then
    raise exception 'This supervisor is no longer active, so the form cannot be reopened.' using errcode = 'P0001';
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
   where id = p_submission_id and status = 'submitted';
  if not found then
    raise exception 'There is no submitted form to reopen.' using errcode = 'P0001';
  end if;
  insert into esi.audit_log (actor_employee_id, action, target_employee_id, submission_id, detail)
  values (esi.me(), 'reopen', v_owner, p_submission_id, jsonb_build_object('reason', v_reason));
  return jsonb_build_object(
    'form_enabled', coalesce((select p.can_fill and e.is_active and p.fill_login = e.auth_user_id
                              from esi.permissions p join public.employees e on e.id = p.employee_id
                              where p.employee_id = v_owner), false));
end;
$$;

-- For forms sent before this file only: whose details are they? ESI admins,
-- never the person who sent the form. Can be corrected later; each change is logged.
create or replace function public.esi_set_form_kind(p_submission_id uuid, p_kind text)
returns void language plpgsql security definer set search_path = '' as $$
declare v esi.submissions%rowtype;
begin
  if not esi.is_admin() then
    raise exception 'Only an ESI administrator can do this.' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('labour', 'self') then
    raise exception 'Unknown kind of form.' using errcode = 'P0001';
  end if;
  select * into v from esi.submissions where id = p_submission_id and before_labour for update;
  if not found then
    raise exception 'This form does not need to be confirmed.' using errcode = 'P0001';
  end if;
  if v.employee_id = esi.me() then
    raise exception 'You cannot confirm a form you submitted. Ask the other administrator.' using errcode = 'P0001';
  end if;
  update esi.submissions set kind = p_kind where id = v.id;
  insert into esi.audit_log (actor_employee_id, action, target_employee_id, submission_id, detail)
  values (esi.me(), 'form_kind', v.employee_id, v.id, jsonb_build_object('from', v.kind, 'to', p_kind));
end;
$$;

-- ── 8. Who may call what ────────────────────────────────────────────────────
-- Supabase grants new public functions to anon and authenticated by default.
revoke all on function public.esi_my_labour()                     from public, anon;
revoke all on function public.esi_my_form(uuid)                   from public, anon;
revoke all on function public.esi_submit(uuid, uuid, jsonb)       from public, anon;
revoke all on function public.esi_my_documents(uuid)              from public, anon;
revoke all on function public.esi_document_remove(uuid, text)     from public, anon;
revoke all on function public.esi_document_open(uuid)             from public, anon;
revoke all on function public.esi_labour_list(date, date)         from public, anon;
revoke all on function public.esi_report_detail(uuid)             from public, anon;
revoke all on function public.esi_export(uuid[])                  from public, anon;
revoke all on function public.esi_reopen(uuid, text)              from public, anon;
revoke all on function public.esi_set_form_kind(uuid, text)       from public, anon;
grant execute on function public.esi_my_labour()                  to authenticated;
grant execute on function public.esi_my_form(uuid)                to authenticated;
grant execute on function public.esi_submit(uuid, uuid, jsonb)    to authenticated;
grant execute on function public.esi_my_documents(uuid)           to authenticated;
grant execute on function public.esi_document_remove(uuid, text)  to authenticated;
grant execute on function public.esi_document_open(uuid)          to authenticated;
grant execute on function public.esi_labour_list(date, date)      to authenticated;
grant execute on function public.esi_report_detail(uuid)          to authenticated;
grant execute on function public.esi_export(uuid[])               to authenticated;
grant execute on function public.esi_reopen(uuid, text)           to authenticated;
grant execute on function public.esi_set_form_kind(uuid, text)    to authenticated;
revoke all on function public.esi_document_reserve(uuid, uuid, text, text, integer) from public, anon, authenticated;
revoke all on function public.esi_document_stage(uuid)            from public, anon, authenticated;
grant execute on function public.esi_document_reserve(uuid, uuid, text, text, integer) to service_role;
grant execute on function public.esi_document_stage(uuid)         to service_role;
revoke all on all tables in schema esi from public;
