// The "ESI Form" / "ESI Access" switch. Behaviour is in lib/esiPermissions.ts.
import { Loader2 } from 'lucide-react'
import { Switch } from '../ui/switch'
import { ESI_KINDS, type EsiKind, type useEsiPermissions } from '../../lib/esiPermissions'

export function EsiSwitch({ esi, person, kind }: {
  esi: ReturnType<typeof useEsiPermissions>
  person: { id: string; name: string; active: boolean }
  kind: EsiKind
}) {
  const busy = esi.isSaving(person.id, kind)
  const label = ESI_KINDS.find((k) => k.id === kind)!.label
  return (
    <span className="inline-flex items-center gap-1.5">
      <Switch
        checked={person.active && esi.value(person.id, kind)}
        disabled={busy || !person.active}
        onCheckedChange={(v) => esi.change(person.id, person.name, kind, v)}
        aria-label={`${label} for ${person.name}`}
        aria-busy={busy}
        className="data-[state=checked]:bg-amber-800"
      />
      {busy && <Loader2 size={14} className="animate-spin text-stone-400" aria-label="Saving" />}
    </span>
  )
}
