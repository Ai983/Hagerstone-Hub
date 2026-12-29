import { useMemo, useState } from 'react'
import { Search, X } from 'lucide-react'
import { Button } from '../ui/button'
import { Input } from '../ui/input'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '../ui/dialog'
import type { DprSite } from '../../lib/dpr'

interface Props {
  /** Active attendance sites to choose from. */
  sites: DprSite[]
  /** Selected site IDs. */
  value: string[]
  onChange: (ids: string[]) => void
  /** Shown in the dialog title, e.g. the employee's name. */
  label: string
  invalid?: boolean
}

/** Searchable, multi-select list of attendance sites with checkboxes. Stores
 *  site IDs. Opens as a dialog so it works the same on a phone and inside a
 *  horizontally scrolling table. */
export function SiteMultiSelect({ sites, value, onChange, label, invalid }: Props) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')

  const nameById = useMemo(() => new Map(sites.map((s) => [s.id, s.name])), [sites])
  const selected = useMemo(() => new Set(value), [value])
  // A site assigned earlier and since closed is not in `sites`; keep it visible
  // so the admin can see and remove it.
  const nameOf = (id: string) => nameById.get(id) ?? 'Closed site'

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return q ? sites.filter((s) => s.name.toLowerCase().includes(q)) : sites
  }, [sites, query])

  const toggle = (id: string) =>
    onChange(selected.has(id) ? value.filter((x) => x !== id) : [...value, id])

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {value.map((id) => (
        <span key={id} className="inline-flex items-center gap-1 rounded-full bg-amber-50 border border-amber-200 text-amber-900 text-xs px-2 py-0.5 max-w-[160px]">
          <span className="truncate">{nameOf(id)}</span>
          <button type="button" aria-label={`Remove ${nameOf(id)}`} onClick={() => toggle(id)} className="text-amber-700 hover:text-amber-900">
            <X size={12} />
          </button>
        </span>
      ))}
      <Button
        type="button"
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
        className={`h-7 text-xs ${invalid ? 'border-red-400 text-red-700' : ''}`}
      >
        {value.length === 0 ? 'Choose sites' : `Edit (${value.length})`}
      </Button>

      <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setQuery('') }}>
        <DialogContent className="max-w-md max-h-[85vh] flex flex-col">
          <DialogHeader>
            <DialogTitle>Assigned sites</DialogTitle>
            <DialogDescription>{label} · {value.length} selected</DialogDescription>
          </DialogHeader>
          <div className="relative">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-stone-400" />
            <Input
              autoFocus
              placeholder="Search sites…"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="pl-8"
            />
          </div>
          <div className="overflow-y-auto border rounded-md divide-y min-h-[120px] max-h-[45vh]">
            {value.filter((id) => !nameById.has(id)).map((id) => (
              <label key={id} className="flex items-center gap-3 px-3 py-2.5 text-sm cursor-pointer bg-stone-50">
                <input type="checkbox" className="h-4 w-4 accent-amber-700" checked onChange={() => toggle(id)} />
                <span className="text-stone-500">Closed site (no longer active)</span>
              </label>
            ))}
            {filtered.length === 0 ? (
              <div className="px-3 py-6 text-center text-sm text-stone-400">No sites match</div>
            ) : filtered.map((s) => (
              <label key={s.id} className="flex items-center gap-3 px-3 py-2.5 text-sm cursor-pointer hover:bg-amber-50">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-amber-700"
                  checked={selected.has(s.id)}
                  onChange={() => toggle(s.id)}
                />
                <span>{s.name}</span>
              </label>
            ))}
          </div>
          <DialogFooter className="gap-2">
            {value.length > 0 && (
              <Button type="button" variant="ghost" onClick={() => onChange([])}>Clear all</Button>
            )}
            <Button type="button" className="bg-amber-800 hover:bg-amber-700" onClick={() => setOpen(false)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
