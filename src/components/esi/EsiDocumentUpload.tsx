// The upload box for one supporting document on the ESI form. A photo is sent as
// soon as it is chosen; it becomes part of the form only on Final Submit.
import { useEffect, useRef, useState } from 'react'
import { Camera, CheckCircle2, ImageUp, Loader2, Trash2 } from 'lucide-react'
import { Button } from '../ui/button'
import { EsiDocumentView, EsiPhoto } from './EsiDocumentView'
import { useObjectUrl } from './useObjectUrl'
import { prepareImage, removeEsiDocument, uploadEsiDocument, type MyDocuments } from '../../lib/esiDocuments'
import { DOCUMENTS, TEXT, bi, isOptionalDocument, type Bi, type DocType } from '../../lib/esiForm'

export function EsiDocumentUpload({ formId, type, current, error, onChanged, onBusy, onFailed, onRemoved, canRestore }: {
  formId: string
  type: DocType
  current: MyDocuments[DocType]
  error?: Bi
  /** Re-read what the server holds; answers with this document's id there. */
  onChanged: () => Promise<string | undefined>
  onBusy: (type: DocType, busy: boolean) => void
  /** The latest photo chosen did not reach the server: the form must not go on. */
  onFailed: (type: DocType, failed: boolean) => void
  /** Optional documents: the form is to have none (true), or its submitted one again (false). */
  onRemoved?: (removed: boolean) => void
  /** A submitted photo was removed in this visit and can still be kept. */
  canRestore?: boolean
}) {
  const { name, hint } = DOCUMENTS[type]
  const optional = isOptionalDocument(type)
  const [photo, setPhoto] = useState<Blob | null>(null) // chosen in this visit
  const [state, setState] = useState<'idle' | 'preparing' | 'uploading' | 'removing'>('idle')
  const [percent, setPercent] = useState(0)
  const [problem, setProblem] = useState<string | null>(null)
  const [failed, setFailed] = useState(false) // the latest choice is not on the server
  const camera = useRef<HTMLInputElement>(null)
  const gallery = useRef<HTMLInputElement>(null)
  const preview = useObjectUrl(photo)
  const busy = state !== 'idle'

  useEffect(() => {
    onBusy(type, busy)
    return () => onBusy(type, false)
  }, [busy]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    onFailed(type, failed)
    return () => onFailed(type, false)
  }, [failed]) // eslint-disable-line react-hooks/exhaustive-deps

  const send = async (blob: Blob) => {
    setState('uploading')
    setPercent(0)
    setProblem(null)
    const before = current?.id
    try {
      await uploadEsiDocument(formId, type, blob, setPercent)
      await onChanged()
      setFailed(false)
    } catch (e) {
      // The reply may have been lost after the file was saved: ask before calling it a failure.
      const now = await onChanged()
      const arrived = !!now && now !== before
      setFailed(!arrived)
      if (!arrived) setProblem((e as Error).message)
    } finally {
      setState('idle')
    }
  }

  const choose = async (file: File | undefined) => {
    if (!file) return
    setState('preparing')
    setProblem(null)
    setFailed(false)
    setPhoto(null)
    try {
      const blob = await prepareImage(file)
      setPhoto(blob)
      await send(blob)
    } catch (e) {
      setProblem((e as Error).message)
      setFailed(true)
      setState('idle')
    }
  }

  const remove = async () => {
    setState('removing')
    setProblem(null)
    try {
      // After a failure this only drops the failed choice; a saved photo stays.
      if (!failed && current?.staged) await removeEsiDocument(formId, type)
      if (!failed && optional) onRemoved?.(true)
      setPhoto(null)
      setFailed(false)
      await onChanged()
    } catch (e) {
      setProblem((e as Error).message)
    } finally {
      setState('idle')
    }
  }

  const input = (ref: React.RefObject<HTMLInputElement | null>, kind: 'camera' | 'gallery') => (
    <input ref={ref} type="file" accept="image/jpeg,image/png" className="sr-only" tabIndex={-1}
      data-testid={`esi-file-${kind}-${type}`} aria-label={`${bi(name)} – ${bi(kind === 'camera' ? TEXT.take_photo : TEXT.choose_photo)}`}
      // On a phone this opens the camera straight away.
      capture={kind === 'camera' ? 'environment' : undefined}
      onChange={(e) => { void choose(e.target.files?.[0]); e.target.value = '' }} />
  )

  return (
    <div data-field={`document.${type}`} data-testid={`esi-doc-${type}`} className="rounded-lg border border-dashed border-amber-300 p-3">
      <p className="text-sm font-medium text-stone-700">
        {bi(name)}
        {optional
          ? <span className="ml-1 text-xs font-normal text-stone-400">({bi(TEXT.optional)})</span>
          : <span className="ml-1 text-xs font-normal text-red-600">* {bi(TEXT.required)}</span>}
      </p>
      <p className="mt-0.5 text-xs text-stone-500">{bi(hint)}</p>

      <div className="mt-2">
        {preview ? <EsiPhoto url={preview} name={name} />
          : current ? <EsiDocumentView id={current.id} name={name} />
          : <p className="text-sm text-stone-400">{bi(TEXT.not_uploaded)}</p>}
      </div>

      {state === 'preparing' && <p role="status" className="mt-2 text-xs text-stone-600">{bi(TEXT.preparing)}...</p>}
      {state === 'uploading' && (
        <div role="status" className="mt-2">
          <p className="text-xs text-stone-600">{bi(TEXT.uploading)} {percent}%</p>
          <progress value={percent} max={100} className="h-2 w-full accent-amber-800" />
        </div>
      )}
      {!busy && current && !failed && (
        <p data-testid="esi-doc-ok" className="mt-2 flex items-center gap-1.5 text-xs text-emerald-700">
          <CheckCircle2 size={14} aria-hidden="true" /> {bi(TEXT.uploaded)}
        </p>
      )}
      {problem && <p role="alert" className="mt-2 text-xs text-red-600">{problem}</p>}
      {error && <p role="alert" className="mt-2 text-xs text-red-600">{bi(error)}</p>}

      <div className="mt-2 flex flex-wrap gap-2">
        {failed && photo && (
          <Button type="button" size="sm" className="h-auto min-h-10 whitespace-normal bg-amber-800 hover:bg-amber-700" disabled={busy} onClick={() => send(photo)}>
            {bi(TEXT.retry)}
          </Button>
        )}
        <Button type="button" size="sm" variant="outline" className="h-auto min-h-10 whitespace-normal" disabled={busy} onClick={() => camera.current?.click()}>
          {busy ? <Loader2 size={14} className="mr-1.5 animate-spin" /> : <Camera size={14} className="mr-1.5" />}
          {bi(TEXT.take_photo)}
        </Button>
        <Button type="button" size="sm" variant="outline" className="h-auto min-h-10 whitespace-normal" disabled={busy} onClick={() => gallery.current?.click()}>
          <ImageUp size={14} className="mr-1.5" /> {bi(current || photo ? TEXT.replace_photo : TEXT.choose_photo)}
        </Button>
        {canRestore && !current && !failed && (
          <Button type="button" size="sm" variant="ghost" className="h-auto min-h-10 whitespace-normal" disabled={busy} onClick={() => onRemoved?.(false)}>
            {bi(TEXT.keep_photo)}
          </Button>
        )}
        {(current?.staged || failed || (optional && current)) && (
          <Button type="button" size="sm" variant="ghost" className="h-auto min-h-10 text-red-600 hover:text-red-700" disabled={busy} onClick={remove}>
            <Trash2 size={14} className="mr-1.5" /> {bi(failed && current ? TEXT.keep_photo : TEXT.remove)}
          </Button>
        )}
      </div>
      {input(camera, 'camera')}
      {input(gallery, 'gallery')}
    </div>
  )
}
