// State behind the two ESI switches on Employee Management. Admins only.
//
// A switch never shows a value the server has not confirmed: it stays as it was
// while saving (with a spinner), moves only when the save is acknowledged, and
// after a failure the permissions are read again from the server. If they cannot
// be read at all, no switches are drawn.
import { useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { toast } from 'sonner'
import { useAuth } from '../hooks/useAuth'
import { fetchEsiPermissions, setEsiPermission, type EsiPermission } from './esi'

export type EsiKind = 'form' | 'access'
export const ESI_KINDS: { id: EsiKind; label: string }[] = [
  { id: 'form', label: 'ESI Form' },
  { id: 'access', label: 'ESI Access' },
]

export function useEsiPermissions(enabled: boolean) {
  const queryClient = useQueryClient()
  const { employee } = useAuth()
  const queryKey = ['esi-permissions', employee?.id]
  const list = useQuery({ queryKey, queryFn: fetchEsiPermissions, enabled, gcTime: 0 })
  const [saving, setSaving] = useState<Set<string>>(new Set())

  const mark = (key: string, on: boolean) => setSaving((s) => {
    const next = new Set(s)
    if (on) next.add(key)
    else next.delete(key)
    return next
  })

  const change = async (personId: string, name: string, kind: EsiKind, value: boolean) => {
    const key = `${personId}:${kind}`
    const label = ESI_KINDS.find((k) => k.id === kind)!.label
    mark(key, true)
    try {
      const row = await setEsiPermission(personId, kind, value)
      // A refresh still in flight would otherwise put the old value back.
      await queryClient.cancelQueries({ queryKey })
      queryClient.setQueryData<EsiPermission[]>(queryKey, (rows) =>
        [...(rows ?? []).filter((r) => r.employee_id !== personId), row])
      toast.success(`${label} ${value ? 'switched on' : 'switched off'} for ${name}`)
    } catch (e) {
      toast.error(`${label} was not saved for ${name}: ${(e as Error).message}`)
      await queryClient.invalidateQueries({ queryKey })
    } finally {
      mark(key, false)
    }
  }

  const byId = new Map((list.data ?? []).map((r) => [r.employee_id, r]))
  return {
    ready: enabled && !list.isError && !!list.data,
    error: enabled && list.isError ? (list.error as Error).message : null,
    retry: () => list.refetch(),
    value: (personId: string, kind: EsiKind) =>
      !!byId.get(personId)?.[kind === 'form' ? 'can_fill' : 'can_view'],
    isSaving: (personId: string, kind: EsiKind) => saving.has(`${personId}:${kind}`),
    change,
  }
}
