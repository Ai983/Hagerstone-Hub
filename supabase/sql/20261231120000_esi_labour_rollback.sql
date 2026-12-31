-- ============================================================================
-- ESI labour forms — ROLLBACK.                                    2026-12-31
--
-- Undoes 20261231120000_esi_labour.sql WITHOUT deleting any form. The earlier
-- version can hold one form per employee only, so labourers' forms, their family
-- members and their document records are moved, unchanged, to esi.parked_*
-- tables. Their photos stay in the private bucket. Running the migration again
-- puts them back. Forms from before the migration stay where they are.
--
-- Run on the LIVE server only, as postgres, in ONE transaction together with the
-- two earlier files, which bring back the earlier functions:
--   psql -v ON_ERROR_STOP=1 -1 -f 20261231120000_esi_labour_rollback.sql \
--        -f 20261229130000_esi_module.sql -f 20261229140000_esi_documents.sql
-- ORDER: switch ESI Form off for everyone, put back the earlier Hub release and
-- the earlier `esi-documents` function, then run this.
-- ============================================================================
do $$
declare
  v_forms bigint; v_family bigint; v_docs bigint;
begin
  if to_regclass('esi.parked_submissions') is not null then
    raise exception 'Labour forms are already parked: this rollback has been run. Nothing was changed.';
  end if;
  lock table esi.submissions, esi.family_members, esi.documents in access exclusive mode;
  select count(*) into v_forms from esi.submissions;
  select count(*) into v_family from esi.family_members;
  select count(*) into v_docs from esi.documents;

  create table esi.parked_submissions as select * from esi.submissions where not before_labour;
  create table esi.parked_family_members as
    select f.* from esi.family_members f join esi.parked_submissions s on s.id = f.submission_id;
  -- Every file of a labourer's form, and photos of forms begun since. A file added
  -- since to an EARLIER form belongs to that form and stays with it.
  create table esi.parked_documents as
    select d.* from esi.documents d
    where not d.before_labour
      and not exists (select 1 from esi.submissions s where s.id = d.form_id and s.before_labour);
  -- An earlier unfinished form that has since been sent moves as a whole.
  insert into esi.parked_documents
    select d.* from esi.documents d
    where d.before_labour and exists (select 1 from esi.parked_submissions s where s.id = d.form_id);
  -- Two waiting files of one kind for one person cannot exist in the earlier version.
  insert into esi.parked_documents
    select d.* from esi.documents d
    where d.state = 'staged' and not exists (select 1 from esi.parked_documents p where p.id = d.id)
      and exists (select 1 from esi.documents o
                  where o.employee_id = d.employee_id and o.doc_type = d.doc_type and o.state = 'staged' and o.id > d.id
                    and not exists (select 1 from esi.parked_documents p where p.id = o.id));
  alter table esi.parked_submissions    enable row level security;
  alter table esi.parked_family_members enable row level security;
  alter table esi.parked_documents      enable row level security;
  revoke all on esi.parked_submissions, esi.parked_family_members, esi.parked_documents from public;

  delete from esi.documents d using esi.parked_documents p where p.id = d.id;
  delete from esi.family_members f using esi.parked_family_members p where p.id = f.id;
  delete from esi.submissions s using esi.parked_submissions p where p.id = s.id;
  if v_forms  <> (select count(*) from esi.submissions)    + (select count(*) from esi.parked_submissions)
  or v_family <> (select count(*) from esi.family_members) + (select count(*) from esi.parked_family_members)
  or v_docs   <> (select count(*) from esi.documents)      + (select count(*) from esi.parked_documents) then
    raise exception 'Row counts do not add up. Nothing was changed.';
  end if;

  -- The added columns stay (they are ignored); rows added by the earlier version
  -- are "earlier forms" again.
  drop trigger if exists esi_commit_documents on esi.submissions;
  drop index if exists esi.esi_documents_form_staged;
  drop index if exists esi.esi_documents_form_committed;
  alter table esi.documents drop constraint if exists esi_doc_form_check;
  alter table esi.documents alter column form_id drop not null;
  alter table esi.documents alter column before_labour set default true;
  update esi.documents set before_labour = true where not before_labour;
  alter table esi.submissions alter column kind set default 'unconfirmed';
  alter table esi.submissions alter column before_labour set default true;
  alter table esi.submissions add constraint submissions_employee_id_key unique (employee_id);

  drop function public.esi_my_labour();
  drop function public.esi_my_form(uuid);
  drop function public.esi_submit(uuid, uuid, jsonb);
  drop function public.esi_my_documents(uuid);
  drop function public.esi_document_reserve(uuid, uuid, text, text, integer);
  drop function public.esi_document_remove(uuid, text);
  drop function public.esi_labour_list(date, date);
  drop function public.esi_report_detail(uuid);
  drop function public.esi_export(uuid[]);
  drop function public.esi_reopen(uuid, text);
  drop function public.esi_set_form_kind(uuid, text);
  drop function esi.can_edit(uuid, uuid);
  drop function esi.full_name(esi.submissions);
end $$;
