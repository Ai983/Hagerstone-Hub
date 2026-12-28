-- ═════════════════════════════════════════════════════════════════════════════
-- Hagerstone Chat — 13: who is superadmin (owner's list, 28 Dec 2026)
-- ═════════════════════════════════════════════════════════════════════════════
-- Run ONCE, after chat_02 and chat_04. Running it again later would undo changes
-- made since then in Chat admin > Roles and in the groups.
--
-- 1. These six are superadmin; nobody else has a role of their own.
DELETE FROM chat.user_roles WHERE employee_id NOT IN (SELECT e.id FROM public.employees e WHERE NOT e.is_active);
INSERT INTO chat.user_roles (employee_id, role)
SELECT e.id, 'superadmin' FROM public.employees e
 WHERE e.id IN ('d1a2dcf9-2f37-4341-814e-981b25b6b3f1',   -- Dhruv Agarwal
                '39ed0d69-bdcb-4a72-bb02-65539b82ced2',   -- Bhaskar Tyagi
                'f98d0137-c393-4ed5-b5f3-aaac27350097',   -- Akhilesh Ji
                '3b6153b1-e928-4909-bdc8-98fea48c2407',   -- Ritu Sharma (work login)
                '7946cf83-e54a-41ff-b998-3e1f15b6f4d4',   -- AI Team
                '154165ed-0881-4241-8bed-3a3df02bfb2a')   -- Ai Hagerstone
ON CONFLICT (employee_id) DO UPDATE SET role = EXCLUDED.role, set_at = now();
DO $$ BEGIN
  IF (SELECT count(*) FROM public.employees e WHERE e.is_active AND chat._role_of(e.id) = 'superadmin') <> 6 THEN
    RAISE EXCEPTION 'expected exactly six active superadmins';
  END IF;
END $$;

-- 2. Group admins of the automatic groups start again from these six (team heads and
--    former superadmins had been set by the old rules).
UPDATE chat.members m SET role = 'member' FROM chat.conversations c
 WHERE c.id = m.conversation_id AND c.origin IN ('auto_company', 'auto_team', 'auto_project')
   AND m.role = 'admin' AND chat._group_role_for(m.employee_id) = 'member';
SELECT chat._sync_auto_groups();
