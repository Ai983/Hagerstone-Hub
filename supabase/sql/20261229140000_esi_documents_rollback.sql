-- ============================================================================
-- ESI supporting documents — ROLLBACK.                            2026-12-29
--
-- Undoes 20261229140000_esi_documents.sql WITHOUT deleting anything: every
-- submission, document record, stored file and audit entry is kept, and the
-- bucket stays private and closed to browsers. Re-running the migration brings
-- the feature back with the same files.
--
-- ORDER: first deploy the previous Hub frontend, then run this, then remove the
-- `esi-documents` edge function. Run on the LIVE server only, as postgres.
-- The whole change is ONE statement.
-- ============================================================================

do $$
begin
  drop trigger  if exists esi_commit_documents on esi.submissions;
  drop function if exists esi.commit_documents();
  drop function if exists public.esi_document_reserve(uuid, text, text, integer);
  drop function if exists public.esi_document_stage(uuid);
  drop function if exists public.esi_document_purged(text[]);
  drop function if exists public.esi_document_stale(uuid);
  drop function if exists public.esi_my_documents();
  drop function if exists public.esi_document_remove(text);
  drop function if exists public.esi_document_open(uuid);
  drop function if exists esi.can_edit(uuid);

  -- The record as it was before documents.
  create or replace function esi.record_json(p_submission_id uuid)
  returns jsonb language sql stable security definer set search_path = '' as $f$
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
  $f$;
end $$;

notify pgrst, 'reload schema';
