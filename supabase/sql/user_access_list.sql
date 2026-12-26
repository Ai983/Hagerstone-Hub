-- user_access_list — every Hub user and what they can really open, for the access columns
-- on the Hub page Employee Management (/admin/employees).
--
-- WHO MAY CALL IT: only the two logins below (the AI admin and the founder). Not "any
-- admin": several logins hold role 'admin' and this returns everybody's access. The
-- check reads auth.users by auth.uid(), so editing public.employees cannot get round it.
-- Keep the list in step with src/config/userAccess.ts (which only hides the columns).
--
-- Read-only: changes nothing. A tile in the Hub is only half of access. Finance, CPS and
-- Marketing also need their own live account, so both halves are returned and the page
-- shows where they disagree.
--
-- APPLY on the live server (vps-migration/AFTER-THE-MOVE.md), as role postgres:
--   psql "$NEW_DB_URL" -v ON_ERROR_STOP=1 -1 -f user_access_list.sql
-- Safe to run again.  UNDO: DROP FUNCTION public.user_access_list();

CREATE OR REPLACE FUNCTION public.user_access_list()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM auth.users u
    JOIN public.employees e ON e.auth_user_id = u.id AND e.is_active
    WHERE u.id = auth.uid()
      AND lower(u.email) IN ('admin@hagerstone.com', 'world@hagerstone.com')
  ) THEN
    RAISE EXCEPTION 'You do not have access to this page' USING ERRCODE = '42501';
  END IF;

  RETURN (
    SELECT coalesce(jsonb_agg(jsonb_build_object(
      'id',            e.id,
      'code',          e.employee_code,
      'name',          e.name,
      'email',         e.email,
      'designation',   e.designation,
      'role',          e.role,
      'active',        e.is_active,
      'has_login',     u.id IS NOT NULL,
      'login_blocked', coalesce(u.banned_until > now(), false),
      'last_login',    u.last_sign_in_at,
      'last_punch',    p.last_punch,
      'modules',       coalesce(m.modules, '[]'::jsonb),
      'finance_role',  f.role,
      'finance_live',  coalesce(f.status = 'active', false),
      'cps_role',      c.role,
      'cps_live',      coalesce(c.active, false),
      'marketing_role', k.role,
      'marketing_live', coalesce(k.is_active, false),
      'hr_level',      coalesce(h.access_level, 'employee')
    ) ORDER BY e.employee_code NULLS LAST, e.name), '[]'::jsonb)
    FROM public.employees e
    LEFT JOIN auth.users u ON u.id = e.auth_user_id
    LEFT JOIN hr.employee_profile h ON h.employee_id = e.id
    LEFT JOIN marketing.profiles k ON k.id = e.auth_user_id
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(a.module_id ORDER BY a.module_id) AS modules
      FROM public.employee_module_access a
      WHERE a.employee_id = e.id AND a.can_access
    ) m ON true
    LEFT JOIN LATERAL (
      SELECT x.role, x.status FROM finance.employees x
      WHERE x.auth_id = e.auth_user_id
      ORDER BY (x.status = 'active') DESC LIMIT 1
    ) f ON true
    LEFT JOIN LATERAL (
      SELECT x.role, x.active FROM cps.cps_users x
      WHERE x.auth_uid = e.auth_user_id
      ORDER BY x.active DESC NULLS LAST LIMIT 1
    ) c ON true
    LEFT JOIN LATERAL (
      SELECT max(x.recorded_at) AS last_punch FROM hr.attendance x
      WHERE x.employee_id = e.id
    ) p ON true
  );
END;
$$;

REVOKE ALL ON FUNCTION public.user_access_list() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.user_access_list() TO authenticated;

NOTIFY pgrst, 'reload schema';
