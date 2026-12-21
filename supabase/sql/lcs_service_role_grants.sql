-- Applied on the live server 21 Dec 2026 (service_role_ok = t). Kept here because supabase/migrations/ is gitignored.
-- LCS on the live server (api.hagerstone.com), 21 Dec 2026.
-- After the move the `lcs` schema gave USAGE + table rights to anon and authenticated (RLS on all 20 tables),
-- but NOT to service_role, so server-side code (edge function `lcs-ai-check`) got "permission denied for schema lcs".
-- Same rights as `facade` and `cps` already have. service_role is server-side only and bypasses RLS by design.
grant usage on schema lcs to service_role;
grant all on all tables in schema lcs to service_role;
grant all on all sequences in schema lcs to service_role;
grant execute on all functions in schema lcs to service_role;
alter default privileges in schema lcs grant all on tables to service_role;
alter default privileges in schema lcs grant all on sequences to service_role;
alter default privileges in schema lcs grant execute on functions to service_role;
