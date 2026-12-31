-- ============================================================================
-- ESI supporting documents (Aadhaar front/back, PAN, bank passbook). 2026-12-29
--
-- NOT YET APPLIED. Apply on the LIVE server only (see LIVE-SERVER.md), as role
-- postgres, AFTER 20261229130000_esi_module.sql:
--   psql "$NEW_DB_URL" -v ON_ERROR_STOP=1 -1 -f 20261229140000_esi_documents.sql
--   NOTIFY pgrst, 'reload schema';
-- Release together: this file, the `esi-documents` edge function, then the Hub
-- frontend. From the moment this is applied, a form cannot be submitted without
-- its four documents.
-- Rollback: 20261229140000_esi_documents_rollback.sql (deletes nothing).
-- If 20261229130000_esi_module.sql is ever re-run, run this file again after it.
--
-- SECURITY SHAPE
--   * Files live in the private storage bucket `esi-documents`. NO storage
--     policy lets a browser read or write them, and a restrictive policy keeps
--     it that way even if a broad policy exists for other buckets.
--   * Only the `esi-documents` edge function (service role) moves file bytes.
--     It asks these functions, as the signed-in person, before every view.
--   * No signed or public URL is ever created.
--   * File and object names are random. They hold no name or number.
--   * A file is part of a form only once that form is submitted: until then it
--     is "staged" and only its owner can see it.
--
-- Idempotent: safe to re-run. Existing submissions are not touched.
-- ============================================================================

create table if not exists esi.documents (
  id            uuid primary key default gen_random_uuid(),
  employee_id   uuid not null references public.employees(id) on delete restrict,
  submission_id uuid references esi.submissions(id) on delete restrict,
  doc_type      text not null constraint esi_doc_type_check
                check (doc_type in ('aadhaar_front', 'aadhaar_back', 'pan_front', 'bank_passbook')),
  object_path   text not null unique,
  mime_type     text not null constraint esi_doc_mime_check check (mime_type in ('image/jpeg', 'image/png')),
  size_bytes    integer not null constraint esi_doc_size_check check (size_bytes between 1 and 5242880),
  -- uploading -> staged -> committed -> superseded (kept).  discarded = never
  -- submitted, its file may be deleted.
  state         text not null default 'uploading' constraint esi_doc_state_check
                check (state in ('uploading', 'staged', 'committed', 'superseded', 'discarded')),
  revision      integer,                      -- form revision that committed it
  created_at    timestamptz not null default now(),
  changed_at    timestamptz not null default now()
);
-- At most one waiting and one current file of each kind per person.
create unique index if not exists esi_documents_one_staged    on esi.documents (employee_id, doc_type) where state = 'staged';
create unique index if not exists esi_documents_one_committed on esi.documents (employee_id, doc_type) where state = 'committed';
alter table esi.documents enable row level security;
revoke all on table esi.documents from public;

-- May this person add or replace files right now?
create or replace function esi.can_edit(p_employee_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.employees e join esi.permissions p on p.employee_id = e.id
                 where e.id = p_employee_id and e.is_active and p.can_fill and p.fill_login = e.auth_user_id)
     and not exists (select 1 from esi.submissions s
                     where s.employee_id = p_employee_id and s.status = 'submitted');
$$;
revoke all on function esi.can_edit(uuid) from public;

-- ── Upload (edge function only) ─────────────────────────────────────────────
-- Step 1: note the file before it is stored, so no stored file is ever unknown.
create or replace function public.esi_document_reserve(p_auth_user uuid, p_doc_type text, p_mime text, p_size integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_emp uuid := (select id from public.employees where auth_user_id = p_auth_user and is_active);
  v_id  uuid;
  v_path text := gen_random_uuid()::text || case when p_mime = 'image/png' then '.png' else '.jpg' end;
begin
  if v_emp is null or not esi.can_edit(v_emp) then
    raise exception 'You cannot upload documents now. / आप अभी दस्तावेज़ अपलोड नहीं कर सकते।' using errcode = '42501';
  end if;
  if (select count(*) from esi.documents where employee_id = v_emp and created_at > now() - interval '1 hour') >= 40 then
    perform esi.fail('document', 'Too many uploads. Try again in an hour', 'बहुत अधिक अपलोड। एक घंटे बाद कोशिश करें');
  end if;
  insert into esi.documents (employee_id, doc_type, object_path, mime_type, size_bytes)
  values (v_emp, p_doc_type, v_path, p_mime, p_size) returning id into v_id;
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
  perform pg_advisory_xact_lock(hashtextextended(v.employee_id::text, 4712));
  if not esi.can_edit(v.employee_id) then
    raise exception 'You cannot upload documents now. / आप अभी दस्तावेज़ अपलोड नहीं कर सकते।' using errcode = '42501';
  end if;
  with old as (
    update esi.documents set state = 'discarded', changed_at = now()
     where employee_id = v.employee_id and doc_type = v.doc_type and state = 'staged'
    returning object_path)
  select coalesce(jsonb_agg(object_path), '[]'::jsonb) into v_old from old;
  update esi.documents set state = 'staged', changed_at = now() where id = v.id and state = 'uploading';
  if not found then
    raise exception 'The upload was not found.' using errcode = 'P0001';
  end if;
  return jsonb_build_object('id', v.id, 'doc_type', v.doc_type, 'discard', v_old);
end;
$$;

-- After the files are gone from storage (edge function only).
create or replace function public.esi_document_purged(p_paths text[])
returns void language sql security definer set search_path = '' as $$
  delete from esi.documents where object_path = any (p_paths) and state in ('uploading', 'discarded');
$$;

-- Files that were never submitted and can be deleted. Admin-run housekeeping.
create or replace function public.esi_document_stale(p_auth_user uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not esi.is_admin_user(p_auth_user) then
    raise exception 'Only an ESI administrator can do this.' using errcode = '42501';
  end if;
  update esi.documents set state = 'discarded', changed_at = now()
   where (state = 'uploading' and changed_at < now() - interval '1 hour')
      or (state = 'staged' and changed_at < now() - interval '30 days');
  return coalesce((select jsonb_agg(object_path) from esi.documents where state = 'discarded'), '[]'::jsonb);
end;
$$;

-- ── The owner, before submitting ────────────────────────────────────────────
-- The file of each kind that the next submit (or the current form) uses.
create or replace function public.esi_my_documents()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_me uuid := esi.me();
begin
  if v_me is null or not esi.can_fill() then
    raise exception 'You do not have access to the ESI form. / आपको ESI फ़ॉर्म की अनुमति नहीं है।' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_object_agg(d.doc_type, jsonb_build_object('id', d.id, 'staged', d.state = 'staged'))
    from (select distinct on (doc_type) id, doc_type, state from esi.documents
          where employee_id = v_me and state in ('staged', 'committed')
          order by doc_type, (state = 'staged') desc) d), '{}'::jsonb);
end;
$$;

-- Takes back a waiting file. A file already submitted stays.
create or replace function public.esi_document_remove(p_doc_type text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := esi.me();
  v_old jsonb;
begin
  if v_me is null or not esi.can_edit(v_me) then
    raise exception 'You cannot change documents now. / आप अभी दस्तावेज़ नहीं बदल सकते।' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(v_me::text, 4712));
  with old as (
    update esi.documents set state = 'discarded', changed_at = now()
     where employee_id = v_me and doc_type = p_doc_type and state = 'staged'
    returning object_path)
  select coalesce(jsonb_agg(object_path), '[]'::jsonb) into v_old from old;
  return jsonb_build_object('discard', v_old);
end;
$$;

-- ── Viewing ─────────────────────────────────────────────────────────────────
-- Asked before every single view. The owner (while ESI Form is on) sees their
-- own waiting and current files; admins and "ESI Access" see current files only.
-- A missing file and a refused one get the same answer.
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
  insert into esi.audit_log (actor_employee_id, action, target_employee_id, detail)
  values (v_me, 'document_view', v.employee_id, jsonb_build_object('doc_type', v.doc_type, 'document_id', v.id));
  return jsonb_build_object('object_path', v.object_path, 'mime_type', v.mime_type);
end;
$$;

-- ── Submitting ──────────────────────────────────────────────────────────────
-- Runs inside esi_submit's transaction. Each of the four must be a record of
-- this employee AND its file must still be in the bucket. Otherwise the whole
-- submit is undone, so there is never a form without its documents. The owner
-- of this function (postgres) must be able to see storage.objects.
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
                     where d.employee_id = new.employee_id and d.doc_type = t.doc_type
                       and d.state in ('staged', 'committed')
                     order by (d.state = 'staged') desc limit 1)) then
      perform esi.fail('document.' || t.doc_type, 'Upload the ' || t.en, t.hi || ' अपलोड करें');
    end if;
  end loop;

  -- The replaced files are kept, marked superseded.
  with old as (
    update esi.documents c set state = 'superseded', changed_at = now()
     where c.employee_id = new.employee_id and c.state = 'committed'
       and exists (select 1 from esi.documents s where s.employee_id = c.employee_id
                   and s.doc_type = c.doc_type and s.state = 'staged')
    returning c.doc_type)
  select coalesce(jsonb_agg(doc_type), '[]'::jsonb) into v_replaced from old;
  update esi.documents set state = 'committed', submission_id = new.id, revision = new.revision, changed_at = now()
   where employee_id = new.employee_id and state = 'staged';
  insert into esi.audit_log (actor_employee_id, action, target_employee_id, detail)
  values (new.employee_id, 'documents_submitted', new.employee_id,
          jsonb_build_object('revision', new.revision, 'replaced', v_replaced));
  return new;
end;
$$;
revoke all on function esi.commit_documents() from public;

drop trigger if exists esi_commit_documents on esi.submissions;
create trigger esi_commit_documents
  after insert or update of revision on esi.submissions
  for each row when (new.status = 'submitted')
  execute function esi.commit_documents();

-- The record used by the form, View Details and the export now lists the
-- current documents (ids only).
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
                from esi.family_members f where f.submission_id = s.id), '[]'::jsonb),
              'documents', coalesce((
                select jsonb_object_agg(d.doc_type, d.id) from esi.documents d
                where d.employee_id = s.employee_id and d.state = 'committed'), '{}'::jsonb))
  from esi.submissions s
  join public.employees e on e.id = s.employee_id
  where s.id = p_submission_id;
$$;
revoke all on function esi.record_json(uuid) from public;

-- ── Who may call what ───────────────────────────────────────────────────────
-- Supabase grants new public functions to anon and authenticated by default,
-- so each is revoked by name.
revoke all on function public.esi_document_reserve(uuid, text, text, integer) from public, anon, authenticated;
revoke all on function public.esi_document_stage(uuid)    from public, anon, authenticated;
revoke all on function public.esi_document_purged(text[]) from public, anon, authenticated;
revoke all on function public.esi_document_stale(uuid)    from public, anon, authenticated;
grant execute on function public.esi_document_reserve(uuid, text, text, integer) to service_role;
grant execute on function public.esi_document_stage(uuid)    to service_role;
grant execute on function public.esi_document_purged(text[]) to service_role;
grant execute on function public.esi_document_stale(uuid)    to service_role;
revoke all on function public.esi_my_documents()          from public, anon;
revoke all on function public.esi_document_remove(text)   from public, anon;
revoke all on function public.esi_document_open(uuid)     from public, anon;
grant execute on function public.esi_my_documents()          to authenticated;
grant execute on function public.esi_document_remove(text)   to authenticated;
grant execute on function public.esi_document_open(uuid)     to authenticated;

-- ── Private bucket ──────────────────────────────────────────────────────────
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('esi-documents', 'esi-documents', false, 5242880, array['image/jpeg', 'image/png'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Restrictive: applies on top of every other policy, and only to this bucket.
drop policy if exists esi_documents_no_direct on storage.objects;
create policy esi_documents_no_direct on storage.objects as restrictive for all to anon, authenticated
  using (bucket_id <> 'esi-documents') with check (bucket_id <> 'esi-documents');
