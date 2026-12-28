import { useEffect, useState } from 'react'
import { toast } from 'sonner'
import { Star } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { t } from '../i18n'
import { api } from '../lib/api'
import { conversationTitle, listTime, personName, previewText } from '../lib/format'
import { useChat } from '../lib/store'
import type { Message } from '../types'
import { Spinner } from './bits'

/** The messages I have starred, newest star first. Tap one to open its chat. */
export function StarredDialog({ onClose, onOpen }: { onClose: () => void; onOpen: (conversationId: string, messageId: string) => void }) {
  const convs = useChat((s) => s.convs)
  const people = useChat((s) => s.people)
  const me = useChat((s) => s.me) ?? ''
  const [rows, setRows] = useState<Message[] | null>(null)

  useEffect(() => {
    let alive = true
    api.starred()
      .then((r) => { if (alive) setRows(r) })
      .catch((e: Error) => {
        toast.error(t(e.message))
        if (alive) setRows([])
      })
    return () => {
      alive = false
    }
  }, [])

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="hs-sheet hs-green p-0 gap-0 max-w-md h-[80dvh] sm:h-[560px] max-h-[94dvh] flex flex-col overflow-hidden">
        <div className="bg-[#008069] text-white pl-4 pr-12 py-2 min-h-14 flex flex-col justify-center shrink-0">
          <DialogTitle className="text-[17px] font-medium text-white">{t('Starred messages')}</DialogTitle>
          <DialogDescription className="sr-only">{t('Messages you marked with a star')}</DialogDescription>
        </div>
        <div className="flex-1 overflow-y-auto">
          {!rows && <div className="flex justify-center py-8"><Spinner /></div>}
          {rows?.length === 0 && (
            <div className="flex flex-col items-center gap-3 px-8 py-12 text-center">
              <Star size={40} className="text-[#8696a0]" />
              <p className="text-sm text-[#667781]">{t('Tap and hold a message and choose Star, to find it here later.')}</p>
            </div>
          )}
          {rows?.map((m) => {
            const conv = convs[m.conversation_id]
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => onOpen(m.conversation_id, m.id)}
                className="w-full text-left px-4 py-3 border-b border-[#f0f2f5] hover:bg-[#f5f6f6]"
              >
                <div className="flex items-center gap-2 text-[12.5px] text-[#667781]">
                  <span className="flex-1 min-w-0 truncate">
                    {m.bot ?? personName(people, m.sender_id, me)}
                    {conv ? ` · ${conversationTitle(conv, people, me)}` : ''}
                  </span>
                  <span className="shrink-0">{listTime(m.created_at)}</span>
                </div>
                <div className="text-[14.2px] text-[#111b21] line-clamp-3 break-words">{previewText(m)}</div>
              </button>
            )
          })}
        </div>
      </DialogContent>
    </Dialog>
  )
}
