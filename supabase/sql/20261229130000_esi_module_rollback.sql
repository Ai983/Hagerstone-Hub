-- ============================================================================
-- ESI module — ROLLBACK.                                          2026-12-29
--
-- Undoes 20261229130000_esi_module.sql (and drops the document records of
-- 20261229140000_esi_documents.sql; the stored files are not touched). Run on the LIVE server only
-- (LIVE-SERVER.md), as role postgres. Nothing else depends on the module.
--
-- ORDER: first deploy the previous Hub frontend, then run
-- 20261231120000_esi_labour_rollback.sql with its two companion files, then this.
--
-- Two levels:
--   A. Switch ESI off but keep every record (instantly reversible by an admin):
--        update esi.permissions set can_fill = false, can_view = false;
--   B. Remove the module (below). This DELETES every submitted form and the
--      audit log. It refuses to run while anything is held, unless you
--      confirm in the same session, after taking a database backup:
--        psql "$NEW_DB_URL" -v ON_ERROR_STOP=1 \
--          -c "set esi.confirm_delete = 'yes'" -f 20261229130000_esi_module_rollback.sql
--
-- The whole removal is ONE statement: if it refuses or fails, nothing at all
-- is dropped, whichever tool runs it and with whatever settings.
-- ============================================================================

do $$
declare
  v_forms bigint := 0;
  v_log   bigint := 0;
  v_docs  bigint := 0;
begin
  if to_regclass('esi.submissions') is not null then
    lock table esi.submissions, esi.audit_log in access exclusive mode;
    select count(*) into v_forms from esi.submissions;
    select count(*) into v_log from esi.audit_log;
  end if;
  if to_regclass('esi.documents') is not null then
    select count(*) into v_docs from esi.documents;
  end if;
  -- Labour forms set aside by 20261231120000_esi_labour_rollback.sql count too.
  if to_regclass('esi.parked_submissions') is not null then
    execute 'select $1 + count(*) from esi.parked_submissions' into v_forms using v_forms;
    execute 'select $1 + count(*) from esi.parked_documents' into v_docs using v_docs;
  end if;
  if to_regprocedure('public.esi_my_labour()') is not null then
    raise exception 'Nothing was removed. Run 20261231120000_esi_labour_rollback.sql first.';
  end if;
  if v_forms + v_log + v_docs > 0 and coalesce(current_setting('esi.confirm_delete', true), '') <> 'yes' then
    raise exception 'Nothing was removed. This would delete % ESI submission(s), % audit entries and % document record(s). Back them up, then: set esi.confirm_delete = ''yes'';', v_forms, v_log, v_docs;
  end if;

  drop trigger  if exists esi_close_access on public.employees;
  drop function if exists public.esi_my_access();
  drop function if exists public.esi_my_form();
  drop function if exists public.esi_submit(uuid, jsonb);
  drop function if exists public.esi_admin_permissions();
  drop function if exists public.esi_admin_set_permission(uuid, text, boolean);
  drop function if exists public.esi_report_list(date, date);
  drop function if exists public.esi_report_detail(uuid);
  drop function if exists public.esi_export(uuid[]);
  drop function if exists public.esi_admin_reopen(uuid);
  drop function if exists public.esi_reopen(uuid, text);
  drop function if exists public.esi_document_reserve(uuid, text, text, integer);
  drop function if exists public.esi_document_stage(uuid);
  drop function if exists public.esi_document_purged(text[]);
  drop function if exists public.esi_document_stale(uuid);
  drop function if exists public.esi_my_documents();
  drop function if exists public.esi_document_remove(text);
  drop function if exists public.esi_document_open(uuid);
  drop schema   if exists esi cascade;
end $$;

notify pgrst, 'reload schema';
