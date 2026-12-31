// ESI supporting documents — data access.
//
// File bytes go only through the `esi-documents` edge function, which checks
// permission on every request. There are no storage links, and nothing is kept
// in localStorage.
import { supabase } from './supabase'
import { EsiError } from './esi'
import { TEXT, bi, type DocType } from './esiForm'

export const MAX_UPLOAD = 5 * 1024 * 1024
const MAX_ORIGINAL = 20 * 1024 * 1024
const MAX_SIDE = 2600 // enough to read every line of a card or passbook page

const endpoint = () => `${import.meta.env.VITE_SUPABASE_URL}/functions/v1/esi-documents`
const headers = async () => {
  const { data } = await supabase.auth.getSession()
  return { apikey: import.meta.env.VITE_SUPABASE_ANON_KEY as string, Authorization: `Bearer ${data.session?.access_token ?? ''}` }
}

/** The file each of the next submit uses; `staged` means not yet submitted. */
export type MyDocuments = Partial<Record<DocType, { id: string; staged: boolean }>>

export async function fetchMyEsiDocuments(formId: string): Promise<MyDocuments> {
  const { data, error } = await supabase.rpc('esi_my_documents', { p_form_id: formId })
  if (error) throw new EsiError(error)
  return data as MyDocuments
}

async function ask(body: unknown): Promise<Response> {
  const res = await fetch(endpoint(), {
    method: 'POST', headers: { ...(await headers()), 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!res.ok) {
    const e = await res.json().catch(() => null)
    throw new EsiError({ message: e?.error ?? 'The request failed.', code: e?.code })
  }
  return res
}

export const fetchEsiDocument = (documentId: string) => ask({ action: 'view', document_id: documentId }).then((r) => r.blob())
/** Takes back a photo not yet submitted; without a kind, all of the form's. */
export const removeEsiDocument = (formId: string, docType?: DocType) => ask({ action: 'remove', form_id: formId, doc_type: docType })

/**
 * Turns a chosen photo the right way up and saves it as a fresh JPEG, which
 * drops location and camera data. Large photos are scaled down, not cropped.
 */
export async function prepareImage(file: File): Promise<Blob> {
  const head = new Uint8Array(await file.slice(0, 4).arrayBuffer())
  const isJpeg = head[0] === 0xff && head[1] === 0xd8
  const isPng = head[0] === 0x89 && head[1] === 0x50
  if (!isJpeg && !isPng) throw new Error(bi(TEXT.file_type))
  if (file.size > MAX_ORIGINAL) throw new Error(bi(TEXT.file_size))

  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
  } catch {
    throw new Error(bi(TEXT.file_unreadable))
  }
  const fit = Math.min(1, MAX_SIDE / Math.max(bitmap.width, bitmap.height))
  try {
    // Full size first; a picture that is still too heavy is made a little smaller.
    for (const [scale, quality] of [[fit, 0.92], [fit, 0.82], [fit * 0.75, 0.85], [fit * 0.6, 0.8]]) {
      const canvas = document.createElement('canvas')
      canvas.width = Math.round(bitmap.width * scale)
      canvas.height = Math.round(bitmap.height * scale)
      const ctx = canvas.getContext('2d')!
      ctx.fillStyle = '#fff' // a transparent PNG must not turn black
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
      const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', quality))
      if (blob && blob.size <= MAX_UPLOAD) return blob
    }
  } finally {
    bitmap.close()
  }
  throw new Error(bi(TEXT.file_size))
}

/** Uses XMLHttpRequest because it reports upload progress. */
export async function uploadEsiDocument(formId: string, docType: DocType, photo: Blob, onProgress: (percent: number) => void): Promise<void> {
  const form = new FormData()
  form.append('form_id', formId)
  form.append('doc_type', docType)
  form.append('file', photo, 'photo.jpg')
  const auth = await headers()
  await new Promise<void>((done, fail) => {
    const xhr = new XMLHttpRequest()
    xhr.open('POST', endpoint())
    Object.entries(auth).forEach(([k, v]) => xhr.setRequestHeader(k, v))
    xhr.timeout = 120_000
    xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(Math.round((e.loaded / e.total) * 100)) }
    xhr.onload = () => {
      if (xhr.status === 200) return done()
      let body: { error?: string; code?: string } = {}
      try { body = JSON.parse(xhr.responseText) } catch { /* a gateway page */ }
      fail(new EsiError({ message: body.error ?? bi(TEXT.upload_failed), code: body.code }))
    }
    xhr.onerror = xhr.ontimeout = () => fail(new EsiError({ message: bi(TEXT.upload_failed) }))
    xhr.send(form)
  })
}
