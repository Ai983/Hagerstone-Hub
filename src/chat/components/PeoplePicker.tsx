import { useMemo, useState } from 'react'
import { Check, Search, X } from 'lucide-react'
import { ROLE_LABELS } from '../../config/roles'
import type { RoleId } from '../../types'
import { useChat } from '../lib/store'
import { Avatar } from './bits'
import { t } from '../i18n'

/**
 * Pick one or many colleagues. Used for "new group" and "add members".
 * The quick buttons add a whole team in one tap, so building a group takes seconds.
 */
export function PeoplePicker({ selected, onChange, exclude = [], multi = true, onPick }: {
  selected: string[]
  onChange: (ids: string[]) => void
  /** People who cannot be picked (already in the group, or yourself). */
  exclude?: string[]
  multi?: boolean
  /** Single-pick mode: called as soon as a person is tapped. */
  onPick?: (id: string) => void
}) {
  const people = useChat((s) => s.people)
  const [query, setQuery] = useState('')

  const candidates = useMemo(() => {
    const skip = new Set(exclude)
    return Object.values(people)
      .filter((p) => p.active && !skip.has(p.id))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [people, exclude])

  const teams = useMemo(() => {
    const counts = new Map<string, number>()
    for (const p of candidates) counts.set(p.role, (counts.get(p.role) ?? 0) + 1)
    return [...counts.entries()]
      .filter(([, n]) => n >= 2)
      .sort((a, b) => b[1] - a[1])
      .map(([role, n]) => ({ role, n, label: ROLE_LABELS[role as RoleId] ?? role }))
  }, [candidates])

  const q = query.trim().toLowerCase()
  const shown = q
    ? candidates.filter((p) => p.name.toLowerCase().includes(q) || (p.designation ?? '').toLowerCase().includes(q) || (p.department ?? '').toLowerCase().includes(q))
    : candidates

  const picked = new Set(selected)
  const toggle = (id: string) => {
    if (!multi) return onPick?.(id)
    const next = new Set(picked)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    onChange([...next])
  }
  const addMany = (ids: string[]) => onChange([...new Set([...selected, ...ids])])

  return (
    <div className="flex flex-col min-h-0 flex-1">
      {multi && selected.length > 0 && (
        <div className="flex flex-wrap gap-1.5 px-3 pt-2 max-h-24 overflow-y-auto">
          {selected.map((id) => (
            <button
              key={id}
              type="button"
              onClick={() => toggle(id)}
              className="flex items-center gap-1 rounded-full bg-[#e7fce3] text-[#111b21] text-xs pl-2.5 pr-1.5 py-1"
            >
              {people[id]?.name ?? t('Unknown')}
              <X size={12} aria-label={t('Remove')} />
            </button>
          ))}
        </div>
      )}

      <div className="px-3 py-2">
        <div className="flex items-center gap-2 rounded-lg bg-[#f0f2f5] px-3 h-9">
          <Search size={16} className="text-[#54656f]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('Search name or team')}
            aria-label={t('Search people')}
            className="flex-1 bg-transparent outline-none text-sm placeholder:text-[#667781]"
          />
        </div>
      </div>

      {multi && !q && (
        <div className="flex gap-1.5 px-3 pb-2 overflow-x-auto shrink-0">
          <button
            type="button"
            onClick={() => addMany(candidates.map((p) => p.id))}
            className="shrink-0 rounded-full border border-[#00a884] text-[#008069] text-xs px-3 py-1 hover:bg-[#e7fce3]"
          >
            {t('Everyone')} ({candidates.length})
          </button>
          {teams.map((team) => (
            <button
              key={team.role}
              type="button"
              onClick={() => addMany(candidates.filter((p) => p.role === team.role).map((p) => p.id))}
              className="shrink-0 rounded-full border border-[#d1d7db] text-[#3b4a54] text-xs px-3 py-1 hover:bg-[#f0f2f5]"
            >
              {t(team.label)} ({team.n})
            </button>
          ))}
        </div>
      )}

      <div className="flex-1 min-h-0 overflow-y-auto">
        {shown.length === 0 && <p className="text-center text-sm text-[#667781] py-8">{t('No one found')}</p>}
        {shown.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => toggle(p.id)}
            className="w-full flex items-center gap-3 px-4 py-2 hover:bg-[#f5f6f6] text-left"
          >
            <Avatar id={p.id} name={p.name} size={40} />
            <div className="flex-1 min-w-0">
              <div className="text-[15px] text-[#111b21] truncate">{p.name}</div>
              <div className="text-xs text-[#667781] truncate">
                {[p.designation ?? ROLE_LABELS[p.role as RoleId] ?? p.role, p.department].filter(Boolean).join(' · ')}
              </div>
            </div>
            {multi && (
              <div
                className={`h-5 w-5 rounded-full border flex items-center justify-center ${picked.has(p.id) ? 'bg-[#00a884] border-[#00a884]' : 'border-[#8696a0]'}`}
              >
                {picked.has(p.id) && <Check size={13} className="text-white" />}
              </div>
            )}
          </button>
        ))}
      </div>
    </div>
  )
}
