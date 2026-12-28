import { useState } from 'react'
import { toast } from 'sonner'
import { Plus, X } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { t } from '../i18n'
import { createPoll } from '../lib/store'

const MAX_OPTIONS = 12

/** Make a poll: a question, 2 to 12 options, one answer or several. */
export function PollCreate({ conversationId, onClose, onCreated }: {
  conversationId: string
  onClose: () => void
  onCreated: () => void
}) {
  const [question, setQuestion] = useState('')
  const [options, setOptions] = useState<string[]>(['', ''])
  const [multi, setMulti] = useState(false)
  const [busy, setBusy] = useState(false)

  const filled = [...new Set(options.map((o) => o.trim()).filter(Boolean))]
  const ready = question.trim().length > 0 && filled.length >= 2 && !busy

  const setOption = (i: number, value: string) => {
    const next = options.map((o, j) => (j === i ? value : o))
    // typing in the last box opens the next one, like WhatsApp
    if (i === next.length - 1 && value.trim() && next.length < MAX_OPTIONS) next.push('')
    setOptions(next)
  }

  const create = async () => {
    if (!ready) return
    setBusy(true)
    try {
      await createPoll(conversationId, question.trim(), filled, multi)
      onCreated()
      onClose()
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose() }}>
      <DialogContent className="hs-sheet hs-green p-0 gap-0 max-w-md max-h-[90dvh] flex flex-col overflow-hidden">
        <div className="bg-[#008069] text-white pl-4 pr-12 py-2 min-h-14 flex flex-col justify-center shrink-0">
          <DialogTitle className="text-[17px] font-medium text-white">{t('Create poll')}</DialogTitle>
          <DialogDescription className="sr-only">{t('Ask a question and let people vote')}</DialogDescription>
        </div>
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          <label className="block">
            <span className="block text-sm font-medium text-[#008069] mb-1">{t('Question')}</span>
            <input
              value={question}
              maxLength={300}
              autoFocus
              onChange={(e) => setQuestion(e.target.value)}
              placeholder={t('Ask a question')}
              className="w-full border-b-2 border-[#00a884] outline-none py-1.5 text-[15px]"
            />
          </label>
          <div>
            <span className="block text-sm font-medium text-[#008069] mb-1">{t('Options')}</span>
            <div className="space-y-2">
              {options.map((o, i) => (
                <div key={i} className="flex items-center gap-2">
                  <input
                    value={o}
                    maxLength={100}
                    onChange={(e) => setOption(i, e.target.value)}
                    placeholder={t('Option {n}', { n: i + 1 })}
                    aria-label={t('Option {n}', { n: i + 1 })}
                    className="flex-1 border-b border-[#d1d7db] focus:border-[#00a884] outline-none py-1.5 text-[15px]"
                  />
                  {options.length > 2 && (
                    <button type="button" aria-label={t('Remove option {n}', { n: i + 1 })} onClick={() => setOptions(options.filter((_, j) => j !== i))}>
                      <X size={16} className="text-[#8696a0]" />
                    </button>
                  )}
                </div>
              ))}
            </div>
            {options.length < MAX_OPTIONS && options[options.length - 1].trim() !== '' && (
              <button type="button" onClick={() => setOptions([...options, ''])} className="mt-2 flex items-center gap-1 text-sm text-[#008069]">
                <Plus size={16} /> {t('Add option')}
              </button>
            )}
          </div>
          <label className="flex items-center gap-3 cursor-pointer">
            <input type="checkbox" className="h-4 w-4 accent-[#00a884]" checked={multi} onChange={(e) => setMulti(e.target.checked)} />
            <span className="text-[15px] text-[#111b21]">{t('Allow more than one answer')}</span>
          </label>
        </div>
        <div className="flex justify-end gap-2 border-t border-[#e9edef] px-4 py-3 shrink-0">
          <button type="button" onClick={onClose} className="rounded-full px-5 h-10 text-sm font-medium text-[#008069] hover:bg-[#f0f2f5]">{t('Cancel')}</button>
          <button type="button" disabled={!ready} onClick={() => void create()} className="rounded-full px-6 h-10 text-sm font-medium bg-[#00a884] text-white disabled:opacity-40">
            {t('Send poll')}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
