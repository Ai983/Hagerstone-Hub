import { useMemo, useState } from 'react'
import { X } from 'lucide-react'
import { api } from '../lib/api'
import { useChat } from '../lib/store'
import { Avatar } from './bits'
import { t } from '../i18n'

/**
 * Superadmin: who can use chat. Either everyone, or only the people chosen here
 * (used for the pilot). For a person who is not allowed, the Hub looks exactly as
 * it did before chat existed, and their location is not recorded.
 * The server enforces this (chat._allowed); this screen only edits the list.
 */
export function AccessTab({ settings, busy, run }: {
  settings: Record<string, unknown>
  busy: boolean
  run: (fn: () => Promise<unknown>, done?: string) => Promise<boolean>
}) {
  const people = useChat((s) => s.people)
  const me = useChat((s) => s.me) ?? ''
  const [query, setQuery] = useState('')

  const everyone = settings.access === 'everyone'
  const current = everyone ? 'everyone' : settings.access === 'setup' ? 'setup' : 'pilot'
  const list = useMemo(
    () => (Array.isArray(settings.pilot_employees) ? settings.pilot_employees.filter((x): x is string => typeof x === 'string') : []),
    [settings.pilot_employees],
  )
  const chosen = useMemo(
    () => list
      .map((id) => ({ id, person: people[id] }))
      .sort((a, b) => (a.person?.name ?? '~').localeCompare(b.person?.name ?? '~')),
    [list, people],
  )
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return []
    const on = new Set(list)
    return Object.values(people)
      .filter((p) => p.active && !on.has(p.id) && p.name.toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 8)
  }, [people, list, query])

  const save = (ids: string[], done: string) => run(() => api.setSetting('pilot_employees', ids), done)

  const OPTIONS = [
    {
      value: 'pilot',
      label: 'Only chosen people',
      note: 'Only the people listed below see chat and share location. For everyone else the Hub looks exactly as before.',
    },
    {
      value: 'setup',
      label: 'Chosen people, and phone setup for everyone',
      note: 'Chat stays locked except for the people listed below. Everyone else gets one page in the Hub to install the app and turn on notifications. No messages and no location for them.',
    },
    {
      value: 'everyone',
      label: 'Everyone',
      note: 'All active staff see chat, and the Hub asks them for location.',
    },
  ]

  return (
    <div className="p-5 space-y-6" data-testid="access-tab">
      <fieldset>
        <legend className="text-sm font-medium text-[#111b21] mb-2">{t('Who can use chat')}</legend>
        <div className="space-y-1.5">
          {OPTIONS.map((o) => (
            <label key={o.value} className="flex items-start gap-3 rounded-lg border border-[#e9edef] p-3 cursor-pointer">
              <input
                type="radio"
                name="chat-access"
                className="mt-1 accent-[#00a884]"
                checked={o.value === current}
                disabled={busy}
                onChange={() => {
                  if (o.value === 'everyone') {
                    if (window.confirm(t('Switch chat on for the whole company? Every active employee will see the Chat button, and the Hub will ask them for location.'))) {
                      void run(() => api.setSetting('access', 'everyone'), t('Chat is now open to everyone'))
                    }
                  } else {
                    // The server refuses a list without the person changing it, so make sure of that first.
                    void run(async () => {
                      if (!list.includes(me)) await api.setSetting('pilot_employees', [...list, me])
                      await api.setSetting('access', o.value)
                    }, o.value === 'setup' ? t('Phone setup is now open for everyone') : t('Chat is now limited to the chosen people'))
                  }
                }}
              />
              <span>
                <span className="block text-sm text-[#111b21]">{t(o.label)}</span>
                <span className="block text-xs text-[#667781]">{t(o.note)}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      <div>
        <div className="text-sm font-medium text-[#111b21]">{t('Chosen people ({n})', { n: list.length })}</div>
        <p className="mt-0.5 text-xs text-[#667781]">
          {everyone
            ? t('Not used while chat is open to everyone. The list is kept for when you limit chat again.')
            : t('A person added here sees chat the next time they open or reload the Hub.')}
        </p>
        <div className="mt-3">
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('Type a name to add a person')}
            aria-label={t('Add a person')}
            className="w-full rounded-lg bg-[#f0f2f5] px-3 h-9 text-sm outline-none"
          />
          {matches.map((p) => (
            <div key={p.id} className="flex items-center gap-3 py-2">
              <Avatar id={p.id} name={p.name} size={32} />
              <div className="flex-1 min-w-0">
                <div className="text-sm text-[#111b21] truncate">{p.name}</div>
                <div className="text-xs text-[#667781] truncate">{p.designation ?? p.role}</div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void save([...list, p.id], t('{name} can now use chat', { name: p.name })).then((ok) => ok && setQuery(''))}
                className="rounded-full bg-[#00a884] text-white text-sm px-4 h-8 disabled:opacity-60"
              >
                {t('Add')}
              </button>
            </div>
          ))}
          {query.trim() !== '' && matches.length === 0 && (
            <p className="py-2 text-xs text-[#667781]">{t('No one found, or they are already on the list.')}</p>
          )}
        </div>
        <div className="mt-3 divide-y divide-[#f0f2f5]">
          {chosen.map(({ id, person }) => (
            <div key={id} className="flex items-center gap-3 py-2" data-testid="access-person">
              <Avatar id={id} name={person?.name ?? '?'} size={36} />
              <div className="flex-1 min-w-0">
                <div className="text-sm text-[#111b21] truncate">
                  {person?.name ?? t('Someone who is no longer in the Hub')}{id === me ? t(' (you)') : ''}
                </div>
                <div className="text-xs text-[#667781] truncate">
                  {person && !person.active ? t('Login is switched off') : person?.designation ?? person?.role ?? ''}
                </div>
              </div>
              {id !== me && (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t('Remove {name} from the list', { name: person?.name ?? '' })}
                  onClick={() => void save(list.filter((x) => x !== id), t('{name} can no longer use chat', { name: person?.name ?? '' }))}
                  className="h-8 w-8 flex items-center justify-center rounded-full text-[#54656f] hover:bg-black/5 disabled:opacity-60"
                >
                  <X size={18} />
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  )
}
