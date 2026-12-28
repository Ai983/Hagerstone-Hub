import { useMemo, useState } from 'react'
import { toast } from 'sonner'
import { Check, Search, SendHorizontal } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { t } from '../i18n'
import { conversationTitle, previewText } from '../lib/format'
import { forwardMessage, useChat } from '../lib/store'
import type { Message } from '../types'
import { ConversationAvatar } from './bits'

const MAX = 5

/** Choose up to 5 chats to copy a message into. */
export function ForwardDialog({ msg, onClose }: { msg: Message; onClose: () => void }) {
  const convs = useChat((s) => s.convs)
  const people = useChat((s) => s.people)
  const me = useChat((s) => s.me) ?? ''
  const [query, setQuery] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [busy, setBusy] = useState(false)

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase()
    return Object.values(convs)
      // only chats I can write in
      .filter((c) => c.is_member && !c.has_left && c.origin !== 'bot' && !(c.only_admins_post && !c.can_manage))
      .map((c) => ({ c, title: conversationTitle(c, people, me) }))
      .filter((r) => !q || r.title.toLowerCase().includes(q))
      .sort((a, b) => b.c.last_message_at.localeCompare(a.c.last_message_at))
  }, [convs, people, me, query])

  const toggle = (id: string) => {
    if (picked.includes(id)) setPicked(picked.filter((x) => x !== id))
    else if (picked.length >= MAX) toast.message(t('You can forward to up to {n} chats at a time.', { n: MAX }))
    else setPicked([...picked, id])
  }

  const send = async () => {
    if (!picked.length || busy) return
    setBusy(true)
    try {
      await forwardMessage(msg, picked)
      toast.success(picked.length === 1 ? t('Forwarded') : t('Forwarded to {n} chats', { n: picked.length }))
      onClose()
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="hs-sheet hs-green p-0 gap-0 max-w-md h-[80dvh] sm:h-[560px] max-h-[94dvh] flex flex-col overflow-hidden">
        <div className="bg-[#008069] text-white pl-4 pr-12 py-2 min-h-14 flex flex-col justify-center shrink-0">
          <DialogTitle className="text-[17px] font-medium text-white">{t('Forward to…')}</DialogTitle>
          <DialogDescription className="text-xs text-white/80 truncate">{previewText(msg)}</DialogDescription>
        </div>
        <div className="px-3 py-2 shrink-0">
          <div className="flex items-center gap-2 rounded-full bg-[#f0f2f5] px-4 h-10">
            <Search size={16} className="text-[#54656f]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('Search')}
              aria-label={t('Search chats')}
              className="flex-1 bg-transparent outline-none text-[15px] placeholder:text-[#667781]"
            />
          </div>
        </div>
        <div className="flex-1 overflow-y-auto" role="listbox" aria-multiselectable aria-label={t('Chats')}>
          {rows.map(({ c, title }) => {
            const on = picked.includes(c.id)
            return (
              <button
                key={c.id}
                type="button"
                role="option"
                aria-selected={on}
                onClick={() => toggle(c.id)}
                className="w-full flex items-center gap-3 px-4 py-2 text-left hover:bg-[#f5f6f6]"
              >
                <ConversationAvatar conv={c} title={title} size={40} />
                <span className="flex-1 min-w-0 text-[15px] text-[#111b21] truncate">{title}</span>
                <span className={`h-5 w-5 rounded-full border flex items-center justify-center ${on ? 'bg-[#00a884] border-[#00a884] text-white' : 'border-[#8696a0]'}`}>
                  {on && <Check size={14} />}
                </span>
              </button>
            )
          })}
          {rows.length === 0 && <p className="px-5 py-8 text-center text-sm text-[#667781]">{t('No chats found')}</p>}
        </div>
        <div className="flex items-center gap-3 border-t border-[#e9edef] px-4 py-2.5 shrink-0">
          <span className="flex-1 text-sm text-[#667781]">
            {picked.length === 0 ? t('Choose up to {n} chats', { n: MAX }) : t('{n} chosen', { n: picked.length })}
          </span>
          <button
            type="button"
            aria-label={t('Forward')}
            disabled={!picked.length || busy}
            onClick={() => void send()}
            className="h-11 w-11 rounded-full bg-[#00a884] text-white flex items-center justify-center disabled:opacity-40"
          >
            <SendHorizontal size={20} />
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
