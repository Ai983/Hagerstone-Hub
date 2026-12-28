import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { BellOff, Camera, Check, ChevronRight, Images, LogOut, MessageSquare, Pencil, ShieldCheck, UserMinus, UserPlus, X } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '../../components/ui/dropdown-menu'
import { Switch } from '../../components/ui/switch'
import { ROLE_LABELS } from '../../config/roles'
import type { RoleId } from '../../types'
import { api } from '../lib/api'
import { conversationTitle, lastSeenText, personName } from '../lib/format'
import { useGroupMembers, useNow } from '../lib/hooks'
import { setChatPrefs, setGroupPhoto, startDm, useChat } from '../lib/store'
import { Avatar, ConversationAvatar, IconButton, Spinner } from './bits'
import { MediaGallery } from './MediaGallery'
import { PeoplePicker } from './PeoplePicker'
import { t } from '../i18n'

const FAR_FUTURE = '2099-12-31T00:00:00Z'
const ORIGIN_NOTE: Record<string, string> = {
  auto_company: 'Company group. Everyone is a member.',
  auto_team: 'Team group. Members are kept in step with the Hub.',
  auto_project: 'Project group.',
  bot: 'Alerts from the Hub. Only you can see this chat.',
}

/** Group info / contact info, shown beside the chat on a computer and full-screen on a phone. */
export function InfoPanel({ id, onClose, onOpenChat }: {
  id: string
  onClose: () => void
  onOpenChat: (conversationId: string) => void
}) {
  const conv = useChat((s) => s.convs[id])
  const people = useChat((s) => s.people)
  const me = useChat((s) => s.me) ?? ''
  const members = useGroupMembers(id, conv?.type === 'group')
  const [renaming, setRenaming] = useState(false)
  const [title, setTitle] = useState('')
  const [adding, setAdding] = useState(false)
  const [picked, setPicked] = useState<string[]>([])
  const [askHistory, setAskHistory] = useState(false)
  const [busy, setBusy] = useState(false)
  const pickPhoto = useRef<HTMLInputElement>(null)
  const [gallery, setGallery] = useState(false)
  const now = useNow()

  if (!conv) return null
  const name = conversationTitle(conv, people, me)
  const muted = !!conv.muted_until && new Date(conv.muted_until).getTime() > now
  const other = conv.type === 'dm' ? people[conv.other_id ?? ''] : undefined

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true)
    try {
      await fn()
      if (done) toast.success(done)
      return true
    } catch (e) {
      toast.error(t((e as Error).message))
      return false
    } finally {
      setBusy(false)
    }
  }

  const add = async (showHistory: boolean) => {
    const ok = await run(() => api.addMembers(id, picked, showHistory), `Added ${picked.length} ${picked.length === 1 ? 'person' : 'people'}`)
    if (ok) {
      setAskHistory(false)
      setAdding(false)
      setPicked([])
    }
  }

  const row = 'w-full flex items-center gap-4 px-6 py-3.5 text-[15px] text-left hover:bg-[#f5f6f6] disabled:opacity-50'

  if (gallery) return <MediaGallery id={id} onClose={() => setGallery(false)} />

  return (
    <div className="h-full flex flex-col bg-[#f0f2f5]">
      <header className="flex items-center gap-2 bg-[#f0f2f5] h-[60px] shrink-0 px-2 border-b border-[#e9edef]">
        <IconButton label={t('Close')} onClick={onClose}><X size={20} /></IconButton>
        <h2 className="text-[16px] text-[#111b21]">{conv.type === 'group' ? t('Group info') : t('Contact info')}</h2>
      </header>

      <div className="flex-1 overflow-y-auto">
        <section className="bg-white flex flex-col items-center px-6 py-6 mb-2.5">
          <div className="relative">
            <ConversationAvatar conv={conv} title={name} size={120} />
            {conv.type === 'group' && conv.can_manage && conv.origin !== 'bot' && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  aria-label={t('Change group photo')}
                  onClick={() => pickPhoto.current?.click()}
                  className="absolute bottom-0 right-0 h-10 w-10 rounded-full bg-[#00a884] text-white flex items-center justify-center shadow disabled:opacity-60"
                >
                  <Camera size={18} />
                </button>
                <input
                  ref={pickPhoto}
                  type="file"
                  accept="image/*"
                  hidden
                  data-testid="pick-group-photo"
                  onChange={(e) => {
                    const file = e.target.files?.[0]
                    e.target.value = ''
                    if (file) void run(() => setGroupPhoto(id, file), t('Group photo updated'))
                  }}
                />
              </>
            )}
          </div>
          {conv.type === 'group' && conv.can_manage && conv.avatar_path && (
            <button type="button" disabled={busy} onClick={() => void run(() => setGroupPhoto(id, null), t('Group photo removed'))} className="mt-2 text-sm text-[#ea0038] disabled:opacity-60">
              {t('Remove photo')}
            </button>
          )}
          {renaming ? (
            <form
              className="flex items-center gap-2 mt-4 w-full"
              onSubmit={(e) => {
                e.preventDefault()
                if (title.trim()) void run(() => api.updateGroup(id, { title: title.trim() })).then((ok) => ok && setRenaming(false))
              }}
            >
              <input autoFocus value={title} maxLength={100} onChange={(e) => setTitle(e.target.value)} aria-label={t('Group name')} className="flex-1 border-b-2 border-[#00a884] outline-none py-1 text-[18px]" />
              <button type="submit" aria-label={t('Save name')} disabled={busy || !title.trim()}><Check size={22} className="text-[#00a884]" /></button>
              <button type="button" aria-label={t('Cancel')} onClick={() => setRenaming(false)}><X size={22} className="text-[#54656f]" /></button>
            </form>
          ) : (
            <div className="flex items-center gap-2 mt-4">
              <h3 className="text-[22px] text-[#111b21] text-center break-words">{name}</h3>
              {conv.type === 'group' && conv.can_manage && (
                <button type="button" aria-label={t('Rename group')} onClick={() => { setTitle(conv.title ?? ''); setRenaming(true) }}>
                  <Pencil size={16} className="text-[#54656f]" />
                </button>
              )}
            </div>
          )}
          {conv.type === 'group' ? (
            <p className="text-[15px] text-[#667781] mt-1">{t('Group')} · {t('{n} members', { n: conv.member_count })}</p>
          ) : other ? (
            <>
              <p className="text-[15px] text-[#667781] mt-1 text-center">
                {[other.designation ?? ROLE_LABELS[other.role as RoleId] ?? other.role, other.department].filter(Boolean).join(' · ')}
              </p>
              <p className="text-[13px] text-[#667781] mt-0.5">{other.active ? lastSeenText(other.last_seen_at) : t('No longer with the company')}</p>
            </>
          ) : null}
          {ORIGIN_NOTE[conv.origin] && <p className="text-xs text-[#667781] mt-2">{t(ORIGIN_NOTE[conv.origin])}</p>}
        </section>

        {(conv.description || other?.about) && (
          <section className="bg-white px-6 py-4 mb-2.5">
            <div className="text-sm text-[#667781] mb-1">{conv.type === 'group' ? t('Description') : t('About')}</div>
            <p className="text-[15px] text-[#111b21] whitespace-pre-wrap break-words">{conv.description ?? other?.about}</p>
          </section>
        )}

        <section className="bg-white mb-2.5">
          <button type="button" className={row} onClick={() => setGallery(true)}>
            <Images size={20} className="text-[#54656f]" />
            <span className="flex-1">{t('Media, links and docs')}</span>
            <ChevronRight size={18} className="text-[#8696a0]" />
          </button>
        </section>

        {conv.is_member && (
          <section className="bg-white mb-2.5">
            <label className={`${row} cursor-pointer`}>
              <BellOff size={20} className="text-[#54656f]" />
              <span className="flex-1">
                {t('Mute notifications')}
                <span className="block text-xs text-[#667781]">{t('@mentions will still notify you')}</span>
              </span>
              <Switch
                checked={muted}
                disabled={busy}
                onCheckedChange={(on) => void run(() => setChatPrefs(id, on ? { mutedUntil: FAR_FUTURE } : { unmute: true }))}
              />
            </label>
            {conv.type === 'group' && conv.can_manage && (
              <label className={`${row} cursor-pointer`}>
                <ShieldCheck size={20} className="text-[#54656f]" />
                <span className="flex-1">
                  {t('Only admins can send messages')}
                  <span className="block text-xs text-[#667781]">{t('Use for announcements')}</span>
                </span>
                <Switch
                  checked={conv.only_admins_post}
                  disabled={busy}
                  onCheckedChange={(on) => void run(() => api.updateGroup(id, { onlyAdminsPost: on }))}
                />
              </label>
            )}
          </section>
        )}

        {conv.type === 'group' && (
          <section className="bg-white mb-2.5">
            <div className="px-6 pt-4 pb-2 text-sm text-[#667781]">{members ? t('{n} members', { n: members.length }) : t('Members')}</div>
            {conv.can_manage && (
              <button type="button" className={row} onClick={() => setAdding(true)}>
                <span className="h-10 w-10 rounded-full bg-[#00a884] text-white flex items-center justify-center"><UserPlus size={20} /></span>
                {t('Add members')}
              </button>
            )}
            {!members && <div className="flex justify-center py-6"><Spinner /></div>}
            {members?.map((m) => {
              const p = people[m.employee_id]
              const pname = personName(people, m.employee_id, me)
              const line = (
                <div className="flex items-center gap-3 px-6 py-2.5 w-full text-left">
                  <Avatar id={m.employee_id} name={p?.name ?? '?'} size={40} />
                  <div className="flex-1 min-w-0">
                    <div className="text-[15px] text-[#111b21] truncate">{pname}</div>
                    <div className="text-xs text-[#667781] truncate">{p?.designation ?? ROLE_LABELS[p?.role as RoleId] ?? ''}</div>
                  </div>
                  {m.role === 'admin' && <span className="text-[11px] text-[#008069] border border-[#00a884]/40 bg-[#e7fce3] rounded px-1.5 py-0.5">{t('Group admin')}</span>}
                </div>
              )
              if (m.employee_id === me) return <div key={m.employee_id}>{line}</div>
              return (
                <DropdownMenu key={m.employee_id}>
                  <DropdownMenuTrigger asChild>
                    <button type="button" className="w-full hover:bg-[#f5f6f6]" aria-label={`Options for ${pname}`}>{line}</button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-56">
                    <DropdownMenuItem onSelect={() => void startDm(m.employee_id).then(onOpenChat).catch((e: Error) => toast.error(t(e.message)))}>
                      <MessageSquare size={16} className="mr-2" /> {t('Message')} {p?.name.split(' ')[0]}
                    </DropdownMenuItem>
                    {conv.can_manage && (
                      <>
                        <DropdownMenuItem onSelect={() => void run(() => api.setMemberRole(id, m.employee_id, m.role === 'admin' ? 'member' : 'admin'))}>
                          <ShieldCheck size={16} className="mr-2" /> {m.role === 'admin' ? t('Dismiss as group admin') : t('Make group admin')}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          className="text-red-600"
                          onSelect={() => {
                            if (window.confirm(t('Remove {person} from "{group}"?', { person: p?.name ?? t('this person'), group: name }))) void run(() => api.removeMember(id, m.employee_id))
                          }}
                        >
                          <UserMinus size={16} className="mr-2" /> {t('Remove from group')}
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              )
            })}
          </section>
        )}

        {conv.type === 'group' && conv.is_member && conv.origin === 'manual' && (
          <section className="bg-white mb-2.5">
            <button
              type="button"
              className={`${row} text-red-600`}
              disabled={busy}
              onClick={() => {
                if (window.confirm(t('Leave "{group}"?', { group: name }))) void run(() => api.leaveGroup(id)).then((ok) => ok && onClose())
              }}
            >
              <LogOut size={20} /> {t('Leave group')}
            </button>
          </section>
        )}
      </div>

      {/* Add members: pick people, then the question the admin is asked every time. */}
      <Dialog open={adding} onOpenChange={(o) => { if (!o && !busy) { setAdding(false); setAskHistory(false); setPicked([]) } }}>
        <DialogContent className="hs-sheet hs-green p-0 gap-0 max-w-md h-[85dvh] sm:h-[600px] max-h-[94dvh] flex flex-col overflow-hidden">
          <div className="bg-[#008069] text-white pl-4 pr-12 py-2 min-h-14 flex flex-col justify-center shrink-0">
            <DialogTitle className="text-[17px] font-medium text-white">{t('Add members')}</DialogTitle>
            <DialogDescription className="text-xs text-white/80">{t('{n} selected', { n: picked.length })}</DialogDescription>
          </div>
          {askHistory ? (
            <div className="flex-1 flex flex-col justify-center p-6 gap-3">
              <p className="text-[17px] text-[#111b21]">{picked.length === 1 ? t('Show earlier messages to {name}?', { name: personName(people, picked[0]) }) : t('Show earlier messages to these {n} people?', { n: picked.length })}</p>
              <p className="text-sm text-[#667781]">{t('Yes: they can scroll back through everything already said in this group. No: they only see messages sent from now on.')}</p>
              <button type="button" disabled={busy} onClick={() => void add(true)} className="rounded-full bg-[#00a884] text-white h-11 font-medium disabled:opacity-50">{t('Yes, show earlier messages')}</button>
              <button type="button" disabled={busy} onClick={() => void add(false)} className="rounded-full border border-[#00a884] text-[#008069] h-11 font-medium disabled:opacity-50">{t('No, only new messages')}</button>
              <button type="button" disabled={busy} onClick={() => setAskHistory(false)} className="text-sm text-[#54656f] py-2">{t('Back')}</button>
            </div>
          ) : (
            <>
              <PeoplePicker selected={picked} onChange={setPicked} exclude={members?.map((m) => m.employee_id) ?? [me]} />
              <div className="flex justify-end p-3 border-t border-[#f0f2f5]">
                <button type="button" disabled={picked.length === 0} onClick={() => setAskHistory(true)} className="rounded-full bg-[#00a884] text-white px-6 h-11 font-medium disabled:opacity-40">
                  {t('Next')}
                </button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
