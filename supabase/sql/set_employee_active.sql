-- set_employee_active — switch a person off everywhere, or let them back in.
--
-- Used by Employee Management (Deactivate / Close access) and by Edit Employee (Status).
-- Before this, "Deactivate" only set public.employees.is_active = false: Finance and CPS
-- keep their own accounts and do not ask the Hub, so people who had left could still use them.
--
-- p_active = false, all in one step:
--   * Hub record inactive, every module tile off
--   * Finance account inactive, CPS account inactive
--   * login blocked for every app (this is what closes Marketing, LCS and the rest) and
--     signed out on all devices
--   Nothing is deleted; attendance, imprest, expenses and tasks stay.
-- p_active = true: Hub record active and login unblocked. It gives NO access back: tick the
--   modules and roles on Edit Employee, which is what calls this.
--
-- WHO: an active Hub admin. Refused for your own record, and for switching off an admin or the
-- founder (change the role first), the same rule the page already had for admins.
--
-- APPLY on the live server (vps-migration/AFTER-THE-MOVE.md), as role postgres. Safe to run
-- again.  UNDO: DROP FUNCTION public.set_employee_active(uuid, boolean);

CREATE OR REPLACE FUNCTION public.set_employee_active(p_employee_id uuid, p_active boolean)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_emp public.employees%ROWTYPE;
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM public.employees
    WHERE auth_user_id = auth.uid() AND role = 'admin' AND is_active
  ) THEN
    RAISE EXCEPTION 'Only a Hub admin can do this' USING ERRCODE = '42501';
  END IF;
  IF p_active IS NULL THEN
    RAISE EXCEPTION 'p_active must be true or false';
  END IF;

  SELECT * INTO v_emp FROM public.employees WHERE id = p_employee_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Employee not found';
  END IF;

  IF p_active THEN
    UPDATE public.employees SET is_active = true WHERE id = v_emp.id;
    UPDATE auth.users SET banned_until = NULL WHERE id = v_emp.auth_user_id;
    RETURN;
  END IF;

  IF v_emp.auth_user_id = auth.uid() THEN
    RAISE EXCEPTION 'You cannot deactivate yourself';
  END IF;
  IF v_emp.role IN ('admin', 'founder') THEN
    RAISE EXCEPTION 'An admin or founder cannot be deactivated. Change the role first.';
  END IF;

  UPDATE public.employees SET is_active = false WHERE id = v_emp.id;
  UPDATE public.employee_module_access SET can_access = false
   WHERE employee_id = v_emp.id AND can_access;

  -- By login; by email only where the account was never linked to a login.
  UPDATE finance.employees SET status = 'inactive'
   WHERE (auth_id = v_emp.auth_user_id OR (auth_id IS NULL AND lower(email) = lower(v_emp.email)))
     AND status IS DISTINCT FROM 'inactive';
  UPDATE cps.cps_users SET active = false, updated_at = now()
   WHERE (auth_uid = v_emp.auth_user_id OR (auth_uid IS NULL AND lower(email) = lower(v_emp.email)))
     AND active IS DISTINCT FROM false;

  UPDATE auth.users SET banned_until = now() + interval '100 years' WHERE id = v_emp.auth_user_id;
  DELETE FROM auth.sessions WHERE user_id = v_emp.auth_user_id;
END;
$$;

REVOKE ALL ON FUNCTION public.set_employee_active(uuid, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.set_employee_active(uuid, boolean) TO authenticated;

NOTIFY pgrst, 'reload schema';
