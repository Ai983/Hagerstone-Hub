import { ChevronDown, Maximize2, Mic, MicOff, Phone, PhoneOff, Volume2, VolumeX } from 'lucide-react'
import { answerCall, declineCall, hangUp, setMinimised, toggleMute, toggleSpeaker, unblockSound, useCall } from '../lib/call'
import { callLength, personName } from '../lib/format'
import { useNow } from '../lib/hooks'
import { useChat } from '../lib/store'
import { t } from '../i18n'
import { Avatar } from './bits'

/**
 * The call screen: somebody is calling, I am calling, we are talking, or the
 * call has just ended. It sits on top of whatever Hub page is open (mounted by
 * ChatRuntime), fills a phone screen, and is a card in the corner on a computer.
 * During a call it can be made small, so the person can keep working.
 */
export default function CallOverlay() {
  const phase = useCall((s) => s.phase)
  const otherId = useCall((s) => s.otherId)
  const muted = useCall((s) => s.muted)
  const minimised = useCall((s) => s.minimised)
  const since = useCall((s) => s.since)
  const connected = useCall((s) => s.connected)
  const reconnecting = useCall((s) => s.reconnecting)
  const note = useCall((s) => s.note)
  const speaker = useCall((s) => s.speaker)
  const canSpeaker = useCall((s) => s.canSpeaker)
  const soundBlocked = useCall((s) => s.soundBlocked)
  const weak = useCall((s) => s.weak)
  const otherMuted = useCall((s) => s.otherMuted)
  const people = useChat((s) => s.people)
  const now = useNow(1000)

  if (phase === 'idle') return null
  const name = personName(people, otherId)
  const talking = phase === 'active' && connected
  const status =
    phase === 'incoming' ? t('Incoming voice call')
    : phase === 'outgoing' ? t('Calling…')
    : phase === 'over' ? note ?? t('Call ended')
    : reconnecting ? t('Reconnecting…')
    : talking && since ? callLength((now - since) / 1000)
    : t('Connecting…')

  if (minimised && phase !== 'incoming' && phase !== 'over') {
    return (
      <div
        data-testid="call-bar"
        className="fixed z-[1000] top-2 left-1/2 -translate-x-1/2 flex items-center gap-2 rounded-full bg-[#008069] text-white shadow-lg pl-2 pr-1.5 py-1.5 max-w-[94vw]"
      >
        <button type="button" onClick={() => setMinimised(false)} className="flex items-center gap-2 min-w-0" aria-label={t('Back to the call')}>
          <Avatar id={otherId} name={name} size={28} />
          <span className="text-[14px] truncate max-w-[40vw]">{name}</span>
          <span className="text-[13px] tabular-nums text-white/85 whitespace-nowrap" data-testid="call-status">{status}</span>
          <Maximize2 size={15} className="shrink-0 text-white/85" />
        </button>
        <button
          type="button"
          onClick={hangUp}
          aria-label={t('End call')}
          data-testid="call-end"
          className="h-8 w-8 shrink-0 rounded-full bg-[#ea0038] flex items-center justify-center"
        >
          <PhoneOff size={16} />
        </button>
      </div>
    )
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t('Voice call')}
      data-testid="call-panel"
      data-phase={phase}
      className="fixed z-[1000] inset-0 md:inset-auto md:right-5 md:bottom-5 md:w-[340px] md:h-[480px] md:max-h-[92dvh] md:rounded-2xl md:shadow-2xl
        bg-[#0b141a] text-white flex flex-col items-center overflow-hidden"
    >
      <div className="w-full flex items-center h-12 px-2 shrink-0">
        {(phase === 'outgoing' || phase === 'connecting' || phase === 'active') && (
          <button
            type="button"
            onClick={() => setMinimised(true)}
            aria-label={t('Make the call small')}
            title={t('Make the call small')}
            data-testid="call-minimise"
            className="h-10 w-10 rounded-full flex items-center justify-center text-white/80 hover:bg-white/10"
          >
            <ChevronDown size={24} />
          </button>
        )}
      </div>

      <div className="flex-1 min-h-0 w-full flex flex-col items-center justify-center gap-3 px-6 text-center">
        <Avatar id={otherId} name={name} size={104} />
        <div className="text-[22px] leading-7 font-medium break-words max-w-full" data-testid="call-name">{name}</div>
        <div className="text-[15px] text-white/70 tabular-nums" data-testid="call-status" aria-live="polite">{status}</div>
        {phase === 'active' && muted && <div className="text-[13px] text-amber-300">{t('Your microphone is off')}</div>}
        {talking && otherMuted && <div className="text-[13px] text-white/70" data-testid="call-other-muted">{t('{name} has switched the microphone off', { name })}</div>}
        {talking && weak && !reconnecting && <div className="text-[13px] text-amber-300" data-testid="call-weak">{t('Weak network. The sound may break.')}</div>}
        {phase === 'active' && soundBlocked && (
          <button
            type="button"
            onClick={unblockSound}
            data-testid="call-sound-on"
            className="mt-2 inline-flex items-center gap-2 rounded-full bg-white text-[#0b141a] px-5 h-11 text-[15px] font-medium"
          >
            <Volume2 size={18} /> {t('Tap to turn sound on')}
          </button>
        )}
      </div>

      <div className={`w-full flex items-start justify-center ${canSpeaker && phase !== 'incoming' ? 'gap-3 min-[360px]:gap-6' : 'gap-10'} pb-[max(2rem,env(safe-area-inset-bottom))] pt-4 px-2 shrink-0 min-h-[116px]`}>
        {phase === 'incoming' && (
          <>
            <RoundButton label={t('Decline')} testid="call-decline" onClick={declineCall} className="bg-[#ea0038]">
              <PhoneOff size={26} />
            </RoundButton>
            <RoundButton label={t('Accept')} testid="call-accept" onClick={() => void answerCall()} className="bg-[#00a884]">
              <Phone size={26} />
            </RoundButton>
          </>
        )}
        {(phase === 'outgoing' || phase === 'connecting' || phase === 'active') && (
          <>
            <RoundButton
              label={muted ? t('Unmute') : t('Mute')}
              testid="call-mute"
              onClick={toggleMute}
              pressed={muted}
              className={muted ? 'bg-white text-[#0b141a]' : 'bg-white/15'}
            >
              {muted ? <MicOff size={24} /> : <Mic size={24} />}
            </RoundButton>
            {canSpeaker && (
              <RoundButton
                label={t('Speaker')}
                testid="call-speaker"
                onClick={toggleSpeaker}
                pressed={speaker}
                className={speaker ? 'bg-white text-[#0b141a]' : 'bg-white/15'}
              >
                {speaker ? <Volume2 size={24} /> : <VolumeX size={24} />}
              </RoundButton>
            )}
            <RoundButton label={t('End call')} testid="call-end" onClick={hangUp} className="bg-[#ea0038]">
              <PhoneOff size={26} />
            </RoundButton>
          </>
        )}
      </div>
    </div>
  )
}

function RoundButton({ label, testid, onClick, className, pressed, children }: {
  label: string
  testid: string
  onClick: () => void
  className: string
  pressed?: boolean
  children: React.ReactNode
}) {
  return (
    <div className="flex flex-col items-center gap-1.5 w-20">
      <button
        type="button"
        onClick={onClick}
        aria-label={label}
        aria-pressed={pressed}
        data-testid={testid}
        className={`h-16 w-16 rounded-full flex items-center justify-center active:scale-95 transition-transform ${className}`}
      >
        {children}
      </button>
      <span className="text-[12.5px] text-white/75">{label}</span>
    </div>
  )
}
