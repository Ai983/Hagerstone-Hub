import { useRef, useState } from 'react'
import { toast } from 'sonner'
import { Camera } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../../components/ui/dialog'
import { setMyAbout, setMyPhoto, useChat } from '../lib/store'
import { Avatar } from './bits'
import { t } from '../i18n'

const ABOUT_MAX = 140

/** The person's own photo and "about" line, as everyone else in the chat sees them. */
export function ProfileDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const me = useChat((s) => s.me) ?? ''
  const person = useChat((s) => s.people[me])
  const pick = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  const [about, setAbout] = useState<string | null>(null) // null = not edited yet: show what is saved
  const shown = about ?? person?.about ?? ''

  const run = async (fn: () => Promise<void>, done: string) => {
    setBusy(true)
    try {
      await fn()
      toast.success(done)
      return true
    } catch (e) {
      toast.error(t((e as Error).message))
      return false
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) { setAbout(null); onClose() } }}>
      <DialogContent className="hs-sheet hs-green p-0 gap-0 max-w-md max-h-[94dvh] overflow-y-auto">
        <div className="bg-[#008069] text-white pl-4 pr-12 py-2 min-h-14 flex flex-col justify-center shrink-0">
          <DialogTitle className="text-[17px] font-medium text-white">{t('My profile')}</DialogTitle>
          <DialogDescription className="text-xs text-white/80">{t('Your photo and "about" line are seen by everyone in the company chat.')}</DialogDescription>
        </div>

        <div className="flex flex-col items-center px-6 pt-6 pb-4">
          <div className="relative">
            <Avatar id={me} name={person?.name ?? ''} size={120} />
            <button
              type="button"
              disabled={busy}
              aria-label={t('Change photo')}
              onClick={() => pick.current?.click()}
              className="absolute bottom-0 right-0 h-10 w-10 rounded-full bg-[#00a884] text-white flex items-center justify-center shadow disabled:opacity-60"
            >
              <Camera size={18} />
            </button>
          </div>
          <input
            ref={pick}
            type="file"
            accept="image/*"
            hidden
            data-testid="pick-profile-photo"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              if (file) void run(() => setMyPhoto(file), t('Photo updated'))
            }}
          />
          {person?.avatar_path && (
            <button type="button" disabled={busy} onClick={() => void run(() => setMyPhoto(null), t('Photo removed'))} className="mt-3 text-sm text-[#ea0038] disabled:opacity-60">
              {t('Remove photo')}
            </button>
          )}
          <div className="mt-4 text-[20px] text-[#111b21] text-center break-words">{person?.name}</div>
          <div className="text-sm text-[#667781] text-center">{[person?.designation, person?.department].filter(Boolean).join(' · ')}</div>
          <p className="mt-1 text-xs text-[#8696a0] text-center">{t('Your name comes from the Hub and cannot be changed here.')}</p>
        </div>

        <form
          className="px-6 pb-6"
          onSubmit={(e) => {
            e.preventDefault()
            void run(() => setMyAbout(shown), t('Saved')).then((ok) => ok && setAbout(null))
          }}
        >
          <label htmlFor="chat-about" className="text-sm text-[#008069]">{t('About')}</label>
          <div className="flex items-end gap-2 border-b-2 border-[#e9edef] focus-within:border-[#00a884]">
            <textarea
              id="chat-about"
              rows={2}
              maxLength={ABOUT_MAX}
              value={shown}
              onChange={(e) => setAbout(e.target.value)}
              placeholder={t('For example: At site until 6 pm')}
              className="flex-1 resize-none outline-none py-1.5 text-[15px] text-[#111b21] bg-transparent"
            />
            <span className="pb-1.5 text-xs text-[#8696a0] tabular-nums">{ABOUT_MAX - shown.length}</span>
          </div>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" onClick={() => { setAbout(null); onClose() }} className="rounded-full px-4 h-9 text-sm text-[#54656f] hover:bg-black/5">{t('Close')}</button>
            <button type="submit" disabled={busy || about === null || shown === (person?.about ?? '')} className="rounded-full bg-[#00a884] text-white px-5 h-9 text-sm font-medium disabled:opacity-50">{t('Save')}</button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
