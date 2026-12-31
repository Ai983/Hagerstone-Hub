-- ============================================================================
-- Daily Progress Report (DPR) — Hub side.                         2026-12-26
--
-- NOT YET APPLIED. Apply on the LIVE server only (see LIVE-SERVER.md), AFTER
--   HR_Hiring_Automation/supabase/migrations/20261229120000_hr_dpr_module.sql
-- (that file creates the hr.dpr_* tables and hr.is_dpr_admin() used here),
-- then run:  NOTIFY pgrst, 'reload schema';
-- Rollback: HR_Hiring_Automation/supabase/dpr-rollback.sql drops these too.
--
-- The Hub browser client is bound to the `public` schema, so — same shape as
-- provision_employee_attendance / attendance_sites — the DPR pages talk to
-- four SECURITY DEFINER functions here instead of to hr.* directly. Each one
-- proves who the caller is before it reads or writes anything:
--   dpr_my_access()    is the caller a DPR admin / a project in-charge?
--   dpr_admin_list()   the DPR Management table            (admin only)
--   dpr_admin_save()   save every changed row, all or none (admin only)
--   dpr_report_list()  DPR Reports — admin: everything; in-charge: SITE
--                      reports at their assigned sites; anyone else: nothing.
-- The site pick-list is the existing public.attendance_sites().
-- Idempotent: safe to re-run.
-- ============================================================================

-- ── Who am I, for DPR purposes ──────────────────────────────────────────────
create or replace function public.dpr_my_access()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  select jsonb_build_object(
    'is_admin',    hr.is_dpr_admin(),
    'is_incharge', exists (select 1 from hr.dpr_my_incharge_site_ids()),
    'site_ids',    coalesce((select jsonb_agg(x) from hr.dpr_my_incharge_site_ids() x), '[]'::jsonb)
  );
$$;

-- ── DPR Management table ────────────────────────────────────────────────────
-- Every ACTIVE employee, with their DPR settings. An employee with no settings
-- row comes back disabled / 'site' / not in-charge — the default.
create or replace function public.dpr_admin_list()
returns table (
  employee_id   uuid,
  name          text,
  employee_code text,
  designation   text,
  department    text,
  dpr_enabled   boolean,
  dpr_type      text,
  is_incharge   boolean,
  site_ids      uuid[]
)
language plpgsql
stable
security definer
set search_path = public
as $$
begin
  if not hr.is_dpr_admin() then
    raise exception 'Only a Hub admin can manage DPR settings.' using errcode = '42501';
  end if;
  return query
  select e.id, e.name::text, e.employee_code::text, e.designation::text, e.department::text,
         coalesce(s.dpr_enabled, false),
         coalesce(s.dpr_type, 'site'),
         coalesce(s.is_incharge and s.incharge_login = e.auth_user_id, false),
         coalesce((select array_agg(i.site_id) from hr.dpr_incharge_sites i
                   where i.incharge_employee_id = e.id), '{}'::uuid[])
  from public.employees e
  left join hr.dpr_settings s on s.employee_id = e.id
  where e.is_active = true
  order by e.name;
end;
$$;

-- ── Save Settings ───────────────────────────────────────────────────────────
-- p_rows: [{ employee_id, dpr_enabled, dpr_type, is_incharge, site_ids:[uuid] }]
-- One function call = one transaction: the first invalid row raises and
-- nothing at all is saved.
create or replace function public.dpr_admin_save(p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_me       uuid;
  v_today    date := (now() at time zone 'Asia/Kolkata')::date;
  r          jsonb;
  v_emp      public.employees%rowtype;
  v_old      hr.dpr_settings%rowtype;
  v_enabled  boolean;
  v_type     text;
  v_incharge boolean;
  v_sites    uuid[];
  v_bad      text;
  v_count    integer := 0;
begin
  if not hr.is_dpr_admin() then
    raise exception 'Only a Hub admin can change DPR settings.' using errcode = '42501';
  end if;
  select id into v_me from public.employees where auth_user_id = auth.uid() and is_active = true;

  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'Nothing to save.' using errcode = 'P0001';
  end if;
  if jsonb_array_length(p_rows) > 2000 then
    raise exception 'Too many rows in one save.' using errcode = 'P0001';
  end if;
  if (select count(*) <> count(distinct x ->> 'employee_id') from jsonb_array_elements(p_rows) x) then
    raise exception 'The same employee appears twice in this save.' using errcode = 'P0001';
  end if;

  for r in select * from jsonb_array_elements(p_rows) loop
    if jsonb_typeof(r -> 'dpr_enabled') is distinct from 'boolean'
       or jsonb_typeof(r -> 'is_incharge') is distinct from 'boolean'
       or jsonb_typeof(coalesce(r -> 'site_ids', '[]'::jsonb)) <> 'array' then
      raise exception 'A row in this save is malformed.' using errcode = 'P0001';
    end if;

    select * into v_emp from public.employees where id = (r ->> 'employee_id')::uuid;
    if not found then
      raise exception 'Employee % no longer exists.', r ->> 'employee_id' using errcode = 'P0001';
    end if;

    v_enabled  := (r ->> 'dpr_enabled')::boolean;
    v_incharge := (r ->> 'is_incharge')::boolean;
    v_type     := r ->> 'dpr_type';
    select coalesce(array_agg(distinct x::uuid), '{}'::uuid[]) into v_sites
      from jsonb_array_elements_text(coalesce(r -> 'site_ids', '[]'::jsonb)) x;

    if v_type is null or v_type not in ('site', 'office') then
      raise exception '%: DPR type must be Site DPR or Office DPR.', v_emp.name using errcode = 'P0001';
    end if;
    if not v_emp.is_active and (v_enabled or v_incharge) then
      raise exception '% is inactive — DPR cannot be enabled for an inactive employee.', v_emp.name using errcode = 'P0001';
    end if;
    if v_incharge and v_emp.auth_user_id is null then
      raise exception '% has no Hub login yet, so cannot be made a Project In-charge.', v_emp.name using errcode = 'P0001';
    end if;
    if not v_incharge then
      v_sites := '{}'::uuid[];
    elsif cardinality(v_sites) = 0 then
      raise exception '%: choose at least one site for a Project In-charge.', v_emp.name using errcode = 'P0001';
    end if;

    -- Every site must exist. A site being ADDED must also be active; one that
    -- was already assigned and later closed may stay until the admin removes it.
    select string_agg(x::text, ', ') into v_bad
      from unnest(v_sites) x
      where not exists (select 1 from hr.sites s where s.id = x);
    if v_bad is not null then
      raise exception '%: unknown site(s) %.', v_emp.name, v_bad using errcode = 'P0001';
    end if;
    select string_agg(s.name, ', ') into v_bad
      from unnest(v_sites) x
      join hr.sites s on s.id = x
      where not s.active
        and not exists (select 1 from hr.dpr_incharge_sites i
                        where i.incharge_employee_id = v_emp.id and i.site_id = x);
    if v_bad is not null then
      raise exception '%: % is no longer an active site.', v_emp.name, v_bad using errcode = 'P0001';
    end if;

    select * into v_old from hr.dpr_settings where employee_id = v_emp.id;
    insert into hr.dpr_settings as t
      (employee_id, dpr_enabled, dpr_type, is_incharge, incharge_login, enabled_since, updated_at, updated_by)
    values (
      v_emp.id, v_enabled, v_type, v_incharge,
      case when v_incharge then v_emp.auth_user_id end,
      case when not v_enabled then v_old.enabled_since          -- kept for history
           when coalesce(v_old.dpr_enabled, false) then coalesce(v_old.enabled_since, v_today)
           else v_today end,                                    -- just switched on
      now(), v_me
    )
    on conflict (employee_id) do update set
      dpr_enabled   = excluded.dpr_enabled,
      dpr_type      = excluded.dpr_type,
      is_incharge   = excluded.is_incharge,
      incharge_login = excluded.incharge_login,
      enabled_since = excluded.enabled_since,
      updated_at    = excluded.updated_at,
      updated_by    = excluded.updated_by;

    delete from hr.dpr_incharge_sites
      where incharge_employee_id = v_emp.id and not (site_id = any (v_sites));
    insert into hr.dpr_incharge_sites (incharge_employee_id, site_id, assigned_by)
      select v_emp.id, x, v_me from unnest(v_sites) x
      on conflict do nothing;

    v_count := v_count + 1;
  end loop;

  return jsonb_build_object('saved', v_count);
end;
$$;

-- ── DPR Reports ─────────────────────────────────────────────────────────────
-- Submitted reports, plus PENDING rows. A day is pending for an employee when
-- ALL of these hold — nothing else counts:
--   • the employee is active and DPR is enabled for them now,
--   • the day is on/after the day DPR was switched on (enabled_since),
--   • they CHECKED IN that IST day (absent / on leave = no check-in = not
--     listed), and
--   • no report exists for that day.
-- So "pending" covers both "still at work" and "left without checking out".
-- A pending row's site is the site chosen at that day's check-in.
-- Visibility is decided here from real rows, never from what the page sends:
-- an in-charge is limited to dpr_type = 'site' at hr.dpr_my_incharge_site_ids().
create or replace function public.dpr_report_list(
  p_from     date,
  p_to       date,
  p_employee uuid default null,
  p_site     uuid default null,
  p_type     text default null,
  p_status   text default null
)
returns table (
  report_id          uuid,
  employee_id        uuid,
  employee_name      text,
  employee_code      text,
  report_date        date,
  dpr_type           text,
  site_id            uuid,
  site_name          text,
  status             text,
  submitted_at       timestamptz,
  on_roll_manpower   integer,
  off_roll_manpower  integer,
  todays_target      text,
  todays_achievement text,
  downfall           text,
  procurement        text,
  office_work        text
)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_admin boolean := hr.is_dpr_admin();
  v_sites uuid[];
  v_from  timestamptz;
  v_to    timestamptz;
begin
  if p_from is null or p_to is null or p_to < p_from then
    raise exception 'Choose a valid date range.' using errcode = 'P0001';
  end if;
  if p_to - p_from > 92 then
    raise exception 'Choose a range of 3 months or less.' using errcode = 'P0001';
  end if;

  if not v_admin then
    select coalesce(array_agg(x), '{}'::uuid[]) into v_sites from hr.dpr_my_incharge_site_ids() x;
    if cardinality(v_sites) = 0 then
      raise exception 'You do not have access to DPR reports.' using errcode = '42501';
    end if;
  end if;

  v_from := (p_from::timestamp at time zone 'Asia/Kolkata');
  v_to   := ((p_to + 1)::timestamp at time zone 'Asia/Kolkata');

  return query
  with submitted as (
    select r.id, r.employee_id, r.report_date, r.dpr_type, r.site_id,
           'submitted'::text as status, r.submitted_at,
           r.on_roll_manpower, r.off_roll_manpower, r.todays_target,
           r.todays_achievement, r.downfall, r.procurement, r.office_work
    from hr.dpr_reports r
    where r.report_date between p_from and p_to
  ),
  pending as (
    select distinct on (a.employee_id, (a.recorded_at at time zone 'Asia/Kolkata')::date)
           null::uuid, a.employee_id,
           (a.recorded_at at time zone 'Asia/Kolkata')::date,
           s.dpr_type, a.site_ref,
           'pending'::text, null::timestamptz,
           null::integer, null::integer, null::text, null::text, null::text, null::text, null::text
    from hr.attendance a
    join hr.dpr_settings s  on s.employee_id = a.employee_id and s.dpr_enabled
    join public.employees e on e.id = a.employee_id and e.is_active = true
    where a.type = 'check_in'
      and a.recorded_at >= v_from and a.recorded_at < v_to
      and (a.recorded_at at time zone 'Asia/Kolkata')::date >= s.enabled_since
      and not exists (
        select 1 from hr.dpr_reports r
        where r.employee_id = a.employee_id
          and r.report_date = (a.recorded_at at time zone 'Asia/Kolkata')::date
      )
    order by a.employee_id, (a.recorded_at at time zone 'Asia/Kolkata')::date, a.recorded_at desc
  ),
  rows_all (id, employee_id, report_date, dpr_type, site_id, status, submitted_at,
            on_roll, off_roll, target, achievement, downfall, procurement, office_work) as (
    select * from submitted
    union all
    select * from pending
  )
  select x.id, x.employee_id, e.name::text, e.employee_code::text, x.report_date, x.dpr_type,
         x.site_id, st.name::text, x.status, x.submitted_at,
         x.on_roll, x.off_roll, x.target, x.achievement, x.downfall, x.procurement, x.office_work
  from rows_all x
  join public.employees e on e.id = x.employee_id
  left join hr.sites st   on st.id = x.site_id
  where (v_admin or (x.dpr_type = 'site' and x.site_id = any (v_sites)))
    and (p_employee is null or x.employee_id = p_employee)
    and (p_site     is null or x.site_id = p_site)
    and (p_type     is null or x.dpr_type = p_type)
    and (p_status   is null or x.status = p_status)
  order by x.report_date desc, e.name;
end;
$$;

-- ── Who may call what ───────────────────────────────────────────────────────
revoke all on function public.dpr_my_access()      from public, anon;
revoke all on function public.dpr_admin_list()     from public, anon;
revoke all on function public.dpr_admin_save(jsonb) from public, anon;
revoke all on function public.dpr_report_list(date, date, uuid, uuid, text, text) from public, anon;
grant execute on function public.dpr_my_access()       to authenticated;
grant execute on function public.dpr_admin_list()      to authenticated;
grant execute on function public.dpr_admin_save(jsonb) to authenticated;
grant execute on function public.dpr_report_list(date, date, uuid, uuid, text, text) to authenticated;
