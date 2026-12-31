-- ============================================================================
-- ESI: UAN number and optional UAN screenshot.                    2026-12-31
--
-- Apply on the LIVE server only, as role postgres, AFTER 20261231120000_esi_labour.sql:
--   psql -v ON_ERROR_STOP=1 -1 -f 20261231180000_esi_uan.sql
--   NOTIFY pgrst, 'reload schema';
-- Then release the Hub frontend. The `esi-documents` edge function is unchanged.
-- Rollback: 20261231180000_esi_uan_rollback.sql (deletes nothing).
-- If 20261231120000_esi_labour.sql is ever run again, run this file again after it.
--
--   * esi.submissions.uan: text, so leading zeros stay. Empty on forms sent before
--     this file: no value is made up for them. Every submit and resubmit needs it.
--   * A fifth kind of document, uan_screenshot, never required. It uses the same
--     private bucket, access checks and view log as the other four.
--   * The form, report details and export already return every column and document
--     of a form, so only esi_submit changes.
-- Idempotent: safe to re-run. No existing row is changed.
-- ============================================================================
do $$
begin
  if to_regprocedure('public.esi_my_labour()') is null then
    raise exception 'Run 20261231120000_esi_labour.sql first. Nothing was changed.';
  end if;
end $$;

alter table esi.submissions add column if not exists uan text
  constraint esi_uan_check check (uan ~ '^[0-9]{12}$');

alter table esi.documents drop constraint if exists esi_doc_type_check;
alter table esi.documents add constraint esi_doc_type_check
  check (doc_type in ('aadhaar_front', 'aadhaar_back', 'pan_front', 'uan_screenshot', 'bank_passbook'));

-- As in 20261231120000_esi_labour.sql, with the UAN and the removal of its screenshot.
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
  v_removed boolean := false;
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
  v.uan := esi.code_value(p_data, 'uan', 'uan');
  if v.uan is null then
    perform esi.fail('uan', 'Enter the UAN number', 'यूएएन नंबर दर्ज करें');
  end if;
  if v.uan !~ '^[0-9]{12}$' then
    perform esi.fail('uan', 'UAN number must be exactly 12 digits', 'यूएएन नंबर ठीक 12 अंकों का होना चाहिए');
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
      aadhaar, pan, uan, bank_account, ifsc, last_request_id
    ) values (
      p_form_id, v_me, auth.uid(), v.first_name, v.middle_name, v.last_name, v.no_surname, v.date_of_joining, v.date_of_birth, v.mobile,
      v.permanent_address, v.current_address, v.same_address, v.gender, v.marital_status,
      v.aadhaar, v.pan, v.uan, v.bank_account, v.ifsc, p_request_id
    ) returning * into v;
  else
    -- The optional screenshot may be taken off a reopened form. As with a replaced
    -- photo, this counts only from this submit, and the file is kept.
    if p_data -> 'remove_uan_screenshot' = 'true'::jsonb then
      update esi.documents set state = 'superseded', changed_at = now()
       where form_id = v_old.id and doc_type = 'uan_screenshot' and state = 'committed';
      v_removed := found;
    end if;
    update esi.submissions set
      status = 'submitted', revision = revision + 1,
      first_name = v.first_name, middle_name = v.middle_name, last_name = v.last_name,
      no_surname = v.no_surname,
      date_of_joining = v.date_of_joining, date_of_birth = v.date_of_birth, mobile = v.mobile,
      permanent_address = v.permanent_address, current_address = v.current_address,
      same_address = v.same_address, gender = v.gender, marital_status = v.marital_status,
      aadhaar = v.aadhaar, pan = v.pan, uan = v.uan, bank_account = v.bank_account, ifsc = v.ifsc,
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
          jsonb_build_object('revision', v.revision, 'family_members', i)
          || case when v_removed then '{"uan_screenshot_removed": true}'::jsonb else '{}'::jsonb end);

  return jsonb_build_object('saved', true, 'revision', v.revision);
end;
$$;
revoke all on function public.esi_submit(uuid, uuid, jsonb) from public, anon;
grant execute on function public.esi_submit(uuid, uuid, jsonb) to authenticated;
