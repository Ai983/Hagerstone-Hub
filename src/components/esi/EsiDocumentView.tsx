// One supporting document: thumbnail, and a larger view with zoom and rotate.
import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { RotateCw, ZoomIn, ZoomOut } from 'lucide-react'
import { Button } from '../ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog'
import { useAuth } from '../../hooks/useAuth'
import { ESI_PRIVATE_QUERY } from '../../lib/esi'
import { fetchEsiDocument } from '../../lib/esiDocuments'
import { TEXT, bi, type Bi } from '../../lib/esiForm'
import { useObjectUrl } from './useObjectUrl'

export function EsiPhoto({ url, name }: { url: string; name: Bi }) {
  const [open, setOpen] = useState(false)
  const [zoom, setZoom] = useState(1)
  const [turn, setTurn] = useState(0)
  return (
    <>
      <button type="button" onClick={() => { setZoom(1); setTurn(0); setOpen(true) }}
        className="block rounded-md border border-gray-200 bg-stone-50 p-1 focus:outline-none focus:ring-2 focus:ring-amber-600"
        aria-label={`${bi(name)} – ${bi(TEXT.enlarge)}`}>
        <img src={url} alt={bi(name)} className="h-28 w-44 object-contain" />
      </button>
      <p className="mt-1 text-xs text-stone-400">{bi(TEXT.enlarge)}</p>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-w-4xl gap-2 p-3 sm:p-4">
          <DialogHeader>
            <DialogTitle className="pr-8 text-sm">{bi(name)}</DialogTitle>
            <DialogDescription className="sr-only">{bi(name)}</DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" onClick={() => setZoom((z) => Math.min(4, z + 0.5))} disabled={zoom >= 4}>
              <ZoomIn size={14} className="mr-1.5" /> {bi(TEXT.zoom_in)}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setZoom((z) => Math.max(1, z - 0.5))} disabled={zoom <= 1}>
              <ZoomOut size={14} className="mr-1.5" /> {bi(TEXT.zoom_out)}
            </Button>
            <Button type="button" size="sm" variant="outline" onClick={() => setTurn((t) => (t + 90) % 360)}>
              <RotateCw size={14} className="mr-1.5" /> {bi(TEXT.rotate)}
            </Button>
          </div>
          <div className="h-[65vh] overflow-auto rounded-md bg-stone-100">
            <img src={url} alt={bi(name)} data-testid="esi-zoomed" className="mx-auto max-w-none object-contain"
              style={{ width: `${zoom * 100}%`, height: `${zoom * 100}%`, transform: `rotate(${turn}deg)` }} />
          </div>
        </DialogContent>
      </Dialog>
    </>
  )
}

/** A stored document, fetched only when this is drawn. The server checks access each time. */
export function EsiDocumentView({ id, name }: { id: string | undefined; name: Bi }) {
  const { employee } = useAuth()
  const file = useQuery({
    queryKey: ['esi-document', employee?.id, id],
    queryFn: () => fetchEsiDocument(id!),
    enabled: !!id,
    ...ESI_PRIVATE_QUERY,
    staleTime: Infinity, // while on screen; dropped as soon as it is not (gcTime 0)
    refetchOnWindowFocus: false,
  })
  const url = useObjectUrl(file.data)

  if (!id) return <p data-testid="esi-doc-missing" className="text-sm text-stone-400">{bi(TEXT.not_uploaded)}</p>
  if (file.isError) {
    return (
      <p role="alert" data-testid="esi-doc-unavailable" className="text-sm text-red-600">
        {bi(TEXT.unavailable)}{' '}
        <button type="button" className="underline" onClick={() => file.refetch()}>{bi(TEXT.retry)}</button>
      </p>
    )
  }
  return url ? <EsiPhoto url={url} name={name} /> : <p className="text-sm text-stone-400">{bi(TEXT.loading)}...</p>
}
