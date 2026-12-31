import { useCallback, useEffect, useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { api, type AdminOverview } from '../lib/api'
import { listTime, personName } from '../lib/format'
import { refreshPeople, useChat } from '../lib/store'
import type { ChatRole } from '../types'
import { AccessTab } from './AccessTab'
import { Avatar, Rich, Spinner } from './bits'
import { AiTab } from './AiTab'
import { FollowupsTab } from './FollowupsTab'
import { HealthTab } from './HealthTab'
import { SetupTab } from './SetupTab'
import { t } from '../i18n'

type Tab = 'overview' | 'access' | 'setup' | 'followups' | 'ai' | 'health' | 'roles' | 'groups' | 'private' | 'log'
const TABS: { key: Tab; label: string }[] = [
  { key: 'overview', label: 'Overview' },
  { key: 'access', label: 'Access' },
  { key: 'setup', label: 'Phone setup' },
  { key: 'followups', label: 'Reminders and tasks' },
  { key: 'ai', label: 'Hagerstone AI' },
  { key: 'health', label: 'Health' },
  { key: 'roles', label: 'Roles' },
  { key: 'groups', label: 'Groups' },
  { key: 'private', label: 'Private chats' },
  { key: 'log', label: 'Audit log' },
]
/** fold: groups nobody is in yet are kept folded away until asked for (the 50 ready-made project groups). */
const GROUP_SECTIONS: { label: string; origins: string[]; byName: boolean; fold?: boolean }[] = [
  { label: 'Company', origins: ['auto_company'], byName: false },
  { label: 'Teams', origins: ['auto_team'], byName: true },
  { label: 'Groups made by people', origins: ['manual'], byName: false },
  { label: 'Projects', origins: ['auto_project'], byName: true, fold: true },
]
const MODES: { value: string; label: string; note: string }[] = [
  { value: 'on', label: 'On', note: 'Normal use.' },
  { value: 'read_only', label: 'Read-only', note: 'Everyone can read, nobody can send.' },
  { value: 'off', label: 'Off', note: 'Sending is stopped. Use in an emergency.' },
]

const EXTRAS: { key: string; label: string; note: string; confirm?: string; onDone: string; offDone: string }[] = [
  {
    key: 'nudge_enabled',
    label: 'WhatsApp nudge',
    note: 'One WhatsApp message to a person who has not seen an @mention or a private message for 10 minutes. Working hours only, at most one per person per hour. The WhatsApp message never contains the chat text.',
    confirm: 'Switch the WhatsApp nudge on for the whole company? People will get a WhatsApp message when they miss a mention or a private message.',
    onDone: 'WhatsApp nudge is on',
    offDone: 'WhatsApp nudge is off',
  },
  {
    key: 'calls_enabled',
    label: 'Voice calls',
    note: 'A phone button in every private chat. Calls go through the company\'s own server and are not recorded.',
    onDone: 'Voice calls are on',
    offDone: 'Voice calls are off',
  },
  {
    key: 'link_previews',
    label: 'Link previews',
    note: 'Show a small card (title and picture) under a message that contains a web link. The server fetches it, not the phone.',
    onDone: 'Link previews are on',
    offDone: 'Link previews are off',
  },
]

/** Superadmin tools: switch chat on/off, set who is admin, open any group, audit a private chat. */
export function AdminPanel({ open, onClose, onOpenChat, onOpenMessage }: {
  open: boolean
  onClose: () => void
  onOpenChat: (conversationId: string) => void
  /** Go to one message in a chat (closes this panel). */
  onOpenMessage: (conversationId: string, messageId: string) => void
}) {
  const people = useChat((s) => s.people)
  const me = useChat((s) => s.me) ?? ''
  const [tab, setTab] = useState<Tab>('overview')
  const [data, setData] = useState<AdminOverview | null>(null)
  const [busy, setBusy] = useState(false)
  const [query, setQuery] = useState('')
  const [groupQuery, setGroupQuery] = useState('')
  const [showEmpty, setShowEmpty] = useState(false)

  const load = useCallback(() => {
    api.adminOverview().then(setData).catch((e: Error) => toast.error(t(e.message)))
  }, [])
  useEffect(() => {
    if (open) load()
  }, [open, load])

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true)
    try {
      await fn()
      if (done) toast.success(done)
      load()
      return true
    } catch (e) {
      toast.error(t((e as Error).message))
      return false
    } finally {
      setBusy(false)
    }
  }

  const staff = useMemo(() => {
    const q = query.trim().toLowerCase()
    return Object.values(people)
      .filter((p) => p.active && (!q || p.name.toLowerCase().includes(q)))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [people, query])

  const mode = String(data?.settings.mode ?? 'on')

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) { onClose() } }}>
      <DialogContent className="hs-sheet hs-green p-0 gap-0 max-w-2xl h-[90dvh] sm:h-[640px] max-h-[94dvh] flex flex-col overflow-hidden">
        <div className="bg-[#008069] text-white pl-4 pr-12 py-2 min-h-14 flex flex-col justify-center shrink-0">
          <DialogTitle className="text-[17px] font-medium text-white">{t('Chat admin')}</DialogTitle>
          <DialogDescription className="text-xs text-white/80">{t('Superadmin only. Everything here is recorded.')}</DialogDescription>
        </div>
        {/* every tab is visible at once: on a phone they wrap onto a second line, nothing is hidden off the side */}
        <div className="flex flex-wrap gap-1.5 px-3 py-2.5 border-b border-[#e9edef] shrink-0" role="tablist">
          {TABS.map((tb) => (
            <button
              key={tb.key}
              type="button"
              role="tab"
              aria-selected={tab === tb.key}
              onClick={() => setTab(tb.key)}
              className={`rounded-full px-3 h-8 text-[13px] leading-none whitespace-nowrap ${tab === tb.key ? 'bg-[#008069] text-white font-medium' : 'bg-[#f0f2f5] text-[#3b4a54]'}`}
            >
              {t(tb.label)}
            </button>
          ))}
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain">
          {!data && tab !== 'followups' && tab !== 'ai' && tab !== 'health' && <div className="flex justify-center py-10"><Spinner /></div>}

          {data && tab === 'overview' && (
            <div className="p-4 sm:p-5 space-y-6">
              <div className="grid grid-cols-3 gap-2 sm:gap-3">
                {[
                  ['Messages today', data.totals.messages_today],
                  ['Messages in total', data.totals.messages],
                  ['People active today', data.totals.active_today],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-xl bg-[#f0f2f5] p-2.5 sm:p-3 min-w-0">
                    <div className="text-xl sm:text-2xl font-semibold text-[#111b21] tabular-nums truncate">{Number(value).toLocaleString('en-IN')}</div>
                    <div className="text-xs text-[#667781] break-words">{t(String(label))}</div>
                  </div>
                ))}
              </div>
              <fieldset>
                <legend className="text-sm font-medium text-[#111b21] mb-2">{t('Chat switch')}</legend>
                <div className="space-y-1.5">
                  {MODES.map((m) => (
                    <label key={m.value} className="flex items-start gap-3 rounded-lg border border-[#e9edef] p-3 cursor-pointer">
                      <input
                        type="radio"
                        name="chat-mode"
                        className="mt-1 accent-[#00a884]"
                        checked={mode === m.value}
                        disabled={busy}
                        onChange={() => {
                          if (m.value === 'on' || window.confirm(t('Set chat to "{mode}" for the whole company?', { mode: t(m.label) }))) {
                            void run(() => api.setSetting('mode', m.value), t('Chat is now: {mode}', { mode: t(m.label) }))
                          }
                        }}
                      />
                      <span>
                        <span className="block text-sm text-[#111b21]">{t(m.label)}</span>
                        <span className="block text-xs text-[#667781]">{t(m.note)}</span>
                      </span>
                    </label>
                  ))}
                </div>
              </fieldset>
              <fieldset>
                <legend className="text-sm font-medium text-[#111b21] mb-2">{t('Extras')}</legend>
                <div className="space-y-1.5">
                  {EXTRAS.map((x) => {
                    const on = data.settings[x.key] === true
                    return (
                      <label key={x.key} className="flex items-start gap-3 rounded-lg border border-[#e9edef] p-3 cursor-pointer">
                        <input
                          type="checkbox"
                          className="mt-1 h-4 w-4 accent-[#00a884]"
                          checked={on}
                          disabled={busy}
                          onChange={() => {
                            if (on || !x.confirm || window.confirm(t(x.confirm))) {
                              void run(() => api.setSetting(x.key, !on), on ? t(x.offDone) : t(x.onDone))
                            }
                          }}
                        />
                        <span>
                          <span className="block text-sm text-[#111b21]">{t(x.label)}</span>
                          <span className="block text-xs text-[#667781]">{t(x.note)}</span>
                        </span>
                      </label>
                    )
                  })}
                </div>
              </fieldset>
            </div>
          )}

          {data && tab === 'access' && <AccessTab settings={data.settings} busy={busy} run={run} />}

          {tab === 'followups' && <FollowupsTab />}
          {tab === 'setup' && <SetupTab />}
          {tab === 'ai' && <AiTab onOpenMessage={onOpenMessage} />}

          {tab === 'health' && <HealthTab />}

          {data && tab === 'roles' && (
            <div>
              <p className="px-5 pt-4 text-xs text-[#667781]">
                {t('Superadmin: can do anything and read every chat. Admin: can create groups. Both are group admin in every group they are in. Everyone else is a member.')}
              </p>
              <div className="px-5 py-3">
                <input value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t('Search name')} aria-label={t('Search people')} className="w-full rounded-lg bg-[#f0f2f5] px-3 h-9 text-sm outline-none" />
              </div>
              {staff.map((p) => (
                <div key={p.id} className="flex items-center gap-3 px-4 sm:px-5 py-2">
                  <Avatar id={p.id} name={p.name} size={36} />
                  <div className="flex-1 min-w-0">
                    <div className="text-sm text-[#111b21] truncate">{p.name}{p.id === me ? t(' (you)') : ''}</div>
                    <div className="text-xs text-[#667781] truncate">{p.designation ?? p.role}</div>
                  </div>
                  <select
                    aria-label={t('Chat role for {name}', { name: p.name })}
                    value={p.chat_role}
                    disabled={busy}
                    onChange={(e) => {
                      const v = e.target.value
                      void run(() => api.setUserRole(p.id, v as Exclude<ChatRole, 'none'>), 'Role updated').then(() => refreshPeople())
                    }}
                    className="shrink-0 max-w-[46%] rounded-md border border-[#d1d7db] text-sm h-9 px-2 bg-white"
                  >
                    <option value="superadmin">{t('Superadmin')}</option>
                    <option value="admin">{t('Admin')}</option>
                    <option value="member">{t('Member')}</option>
                  </select>
                </div>
              ))}
            </div>
          )}

          {data && tab === 'groups' && (
            <div>
              <div className="flex items-center gap-2 px-3 sm:px-5 py-3">
                <input value={groupQuery} onChange={(e) => setGroupQuery(e.target.value)} placeholder={t('Search group')} aria-label={t('Search groups')} className="flex-1 min-w-0 rounded-lg bg-[#f0f2f5] px-3 h-9 text-sm outline-none" />
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void run(async () => {
                    const r = await api.syncGroupsNow()
                    toast.success(r.skipped
                      ? t('Not synced: {why}', { why: r.skipped })
                      : t('Synced. {groups} new groups, {added} added, {removed} removed.', { groups: r.groups_created ?? 0, added: r.people_added ?? 0, removed: r.people_removed ?? 0 }))
                  })}
                  className="shrink-0 rounded-lg border border-[#00a884] text-[#008069] text-sm px-3 h-9 disabled:opacity-50"
                >
                  {t('Sync with Hub')}
                </button>
              </div>
              <p className="px-5 pb-2 text-xs text-[#667781]">
                {t('Company and team groups follow the Hub by themselves. Project groups start empty: open one and add the project team.')}
              </p>
              {data.groups.length === 0 && <p className="p-5 text-sm text-[#667781]">{t('No groups yet.')}</p>}
              {GROUP_SECTIONS.map((section) => {
                const q = groupQuery.trim().toLowerCase()
                const rows = data.groups
                  .filter((g) => section.origins.includes(g.origin) && (!q || g.title.toLowerCase().includes(q)))
                  .sort((a, b) => (section.byName ? a.title.localeCompare(b.title) : 0))
                if (rows.length === 0) return null
                // Ready-made groups nobody is in yet stay folded away, so the list shows the groups in use.
                const empty = section.fold && !q ? rows.filter((g) => g.members === 0) : []
                const shown = showEmpty || empty.length === 0 ? rows : rows.filter((g) => g.members > 0)
                return (
                  <section key={section.label}>
                    <h3 className="px-5 pt-3 pb-1 text-xs font-medium text-[#008069] uppercase tracking-wide">{t(section.label)} ({shown.length})</h3>
                    {empty.length > 0 && (
                      <button
                        type="button"
                        aria-expanded={showEmpty}
                        onClick={() => setShowEmpty((o) => !o)}
                        className="w-full flex items-center gap-3 px-5 py-2.5 text-left hover:bg-[#f5f6f6]"
                      >
                        <span className="flex-1 min-w-0 text-sm text-[#54656f]">
                          {t('{n} project groups are ready but empty. Staff do not see them.', { n: empty.length })}
                        </span>
                        <span className="shrink-0 text-sm font-medium text-[#008069]">{showEmpty ? t('Hide') : t('Show')}</span>
                      </button>
                    )}
                    {shown.map((g) => (
                      <button key={g.id} type="button" onClick={() => { onOpenChat(g.id); onClose() }} className="w-full flex items-center gap-3 px-5 py-2.5 text-left hover:bg-[#f5f6f6]">
                        <Avatar id={g.id} name={g.title} size={40} group />
                        <div className="flex-1 min-w-0">
                          <div className="text-sm text-[#111b21] truncate">{g.title}</div>
                          <div className="text-xs text-[#667781]">
                            {g.members === 0 ? t('No members yet. Open to add people.') : g.members === 1 ? t('1 member') : t('{n} members', { n: g.members })}
                          </div>
                        </div>
                        <span className="shrink-0 text-xs text-[#667781]">{g.members > 0 && g.last_message_at ? listTime(g.last_message_at) : ''}</span>
                      </button>
                    ))}
                  </section>
                )
              })}
            </div>
          )}

          {data && tab === 'private' && (
            <div>
              <p className="px-5 pt-4 pb-2 text-xs text-[#667781]">
                {t('Tap Open to read a private chat. Each time one is opened, it is recorded in the audit log.')}
              </p>
              {data.private_chats.length === 0 && <p className="p-5 text-sm text-[#667781]">{t('No private chats yet.')}</p>}
              {data.private_chats.map((c) => (
                <div key={c.id} className="px-5 py-2.5 border-b border-[#f0f2f5]">
                  <div className="flex items-center gap-3">
                    <div className="flex-1 min-w-0">
                      <div className="text-sm text-[#111b21] truncate">{c.people.map((id) => personName(people, id)).join('  ↔  ')}</div>
                      <div className="text-xs text-[#667781]">{t('{n} messages', { n: c.messages })}{c.last_message_at ? ` · ${t('last {when}', { when: listTime(c.last_message_at) })}` : ''}</div>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        void run(() => api.auditOpen(c.id)).then((ok) => {
                          if (!ok) return
                          onOpenChat(c.id)
                          onClose()
                        })
                      }}
                      className="text-sm text-[#008069] font-medium px-3 py-1.5 rounded-full hover:bg-[#f0f2f5] disabled:opacity-40"
                    >
                      {t('Open')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {data && tab === 'log' && (
            <div>
              {data.audit_log.length === 0 && <p className="p-5 text-sm text-[#667781]">{t('No private chat has been opened by a superadmin.')}</p>}
              {data.audit_log.map((a) => {
                const chat = data.private_chats.find((c) => c.id === a.conversation_id)
                return (
                  <div key={a.id} className="px-5 py-2.5 border-b border-[#f0f2f5] text-sm">
                    <div className="text-[#111b21]">
                      <Rich text="**{who}** opened {chat}" vars={{ who: personName(people, a.superadmin_id), chat: chat ? chat.people.map((id) => personName(people, id)).join(' ↔ ') : t('a group chat') }} />
                    </div>
                    <div className="text-xs text-[#667781]">{new Date(a.granted_at).toLocaleString('en-IN')}{a.reason ? ` · ${t('Reason: {reason}', { reason: a.reason })}` : ''}</div>
                  </div>
                )
              })}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
