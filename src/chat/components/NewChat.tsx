import { useState } from 'react'
import { toast } from 'sonner'
import { ArrowLeft, ArrowRight, Users } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { createGroup, startDm, useChat } from '../lib/store'
import { PeoplePicker } from './PeoplePicker'
import { t } from '../i18n'

type Step = 'people' | 'group-members' | 'group-name'

/**
 * New chat: tap a colleague to message them. Admins also see "New group":
 * pick people (whole teams in one tap), type a name, done.
 */
export function NewChat({ open, onClose, onOpened }: {
  open: boolean
  onClose: () => void
  onOpened: (conversationId: string) => void
}) {
  const role = useChat((s) => s.boot?.role)
  const me = useChat((s) => s.me) ?? ''
  const [step, setStep] = useState<Step>('people')
  const [selected, setSelected] = useState<string[]>([])
  const [title, setTitle] = useState('')
  const [busy, setBusy] = useState(false)
  const canCreateGroup = role === 'superadmin' || role === 'admin'

  const close = () => {
    setStep('people')
    setSelected([])
    setTitle('')
    onClose()
  }

  const openDm = async (id: string) => {
    if (busy) return
    setBusy(true)
    try {
      const conv = await startDm(id)
      close()
      onOpened(conv)
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  const create = async () => {
    if (busy || !title.trim()) return
    setBusy(true)
    try {
      const conv = await createGroup(title.trim(), selected)
      close()
      onOpened(conv)
    } catch (e) {
      toast.error(t((e as Error).message))
    } finally {
      setBusy(false)
    }
  }

  const heading = step === 'people' ? t('New chat') : step === 'group-members' ? t('Add group members') : t('New group')

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) close() }}>
      <DialogContent className="hs-sheet hs-green p-0 gap-0 max-w-md h-[85dvh] sm:h-[600px] max-h-[94dvh] flex flex-col overflow-hidden">
        <div className="flex items-center gap-2 bg-[#008069] text-white px-3 h-14 shrink-0">
          {step !== 'people' && (
            <button type="button" aria-label={t('Back')} onClick={() => setStep(step === 'group-name' ? 'group-members' : 'people')} className="h-9 w-9 flex items-center justify-center rounded-full hover:bg-white/10">
              <ArrowLeft size={20} />
            </button>
          )}
          <div className="pl-1">
            <DialogTitle className="text-[17px] font-medium text-white">{heading}</DialogTitle>
            <DialogDescription className="text-xs text-white/80">
              {step === 'people' ? t('Choose a colleague to message') : step === 'group-members' ? t('{n} selected', { n: selected.length }) : t('Give the group a name')}
            </DialogDescription>
          </div>
        </div>

        {step === 'people' && (
          <>
            {canCreateGroup && (
              <button type="button" onClick={() => setStep('group-members')} className="flex items-center gap-3 px-4 py-3 hover:bg-[#f5f6f6] text-left border-b border-[#f0f2f5]">
                <span className="h-10 w-10 rounded-full bg-[#00a884] text-white flex items-center justify-center"><Users size={20} /></span>
                <span className="text-[16px] text-[#111b21]">{t('New group')}</span>
              </button>
            )}
            <PeoplePicker multi={false} selected={[]} onChange={() => {}} onPick={openDm} />
          </>
        )}

        {step === 'group-members' && (
          <>
            <PeoplePicker selected={selected} onChange={setSelected} exclude={[me]} />
            <div className="flex justify-end p-3 border-t border-[#f0f2f5]">
              <button
                type="button"
                aria-label={t('Next')}
                disabled={selected.length === 0}
                onClick={() => setStep('group-name')}
                className="h-12 w-12 rounded-full bg-[#00a884] text-white flex items-center justify-center disabled:opacity-40"
              >
                <ArrowRight size={22} />
              </button>
            </div>
          </>
        )}

        {step === 'group-name' && (
          <form
            className="flex flex-col flex-1 p-5 gap-4"
            onSubmit={(e) => { e.preventDefault(); void create() }}
          >
            <label className="block">
              <span className="text-xs text-[#008069]">{t('Group name')}</span>
              <input
                autoFocus
                value={title}
                maxLength={100}
                onChange={(e) => setTitle(e.target.value)}
                placeholder={t('For example: BGRE Pune site team')}
                className="w-full border-b-2 border-[#00a884] outline-none py-2 text-[16px] text-[#111b21] placeholder:text-[#8696a0]"
              />
            </label>
            <p className="text-sm text-[#667781]">{selected.length === 1 ? t('1 member plus you. You can add more people later.') : t('{n} members plus you. You can add more people later.', { n: selected.length })}</p>
            <div className="mt-auto flex justify-end">
              <button type="submit" disabled={!title.trim() || busy} className="rounded-full bg-[#00a884] text-white px-6 h-11 text-[15px] font-medium disabled:opacity-40">
                {busy ? t('Creating…') : t('Create group')}
              </button>
            </div>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
