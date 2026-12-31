// ESI supporting documents: the only way file bytes go into or come out of the
// private `esi-documents` bucket. Needs supabase/sql/20261231120000_esi_labour.sql.
//
//   POST multipart { form_id, doc_type, file } upload (own form, while editable)
//   POST { action: 'view', document_id }       the file, after a permission check
//   POST { action: 'remove', form_id, doc_type } take back a file not yet submitted
//                                              (without doc_type: all of the form's)
//   POST { action: 'cleanup' }                 admin: delete never-submitted files
//
// Who may do what is decided by the database functions. Nothing about a file or
// a person is written to the function log.
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { cleanImage, MAX_BYTES } from './image.ts'

const BUCKET = 'esi-documents'
const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } })

const TOO_BIG = 'The photo is larger than 5 MB / फोटो 5 MB से बड़ी है'
const NOT_IMAGE = 'This is not a valid JPG or PNG photo / यह सही JPG या PNG फोटो नहीं है'
const FAILED = 'The upload failed. Please try again / अपलोड नहीं हो सका। फिर कोशिश करें'
const GONE = 'This document is not available to you.'
const isUuid = (v: unknown) => /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(String(v ?? ''))

// The database's own message is passed on only for its deliberate refusals.
const refusal = (e: { code?: string; message?: string; details?: string | null }) =>
  e.code === '42501' ? json(403, { error: e.message, code: e.code })
    : e.code === 'P0001' ? json(400, { error: e.message, code: e.code, field: e.details })
    : (console.error('esi-documents: database error', e.code), json(500, { error: FAILED }))

/** The request body, or null once it passes the limit. */
async function readBody(req: Request, limit: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = []
  let total = 0
  for await (const c of req.body ?? []) {
    total += c.length
    if (total > limit) return null
    chunks.push(c)
  }
  const out = new Uint8Array(total)
  let at = 0
  for (const c of chunks) { out.set(c, at); at += c.length }
  return out
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: cors })

  const url = Deno.env.get('SUPABASE_URL')!
  const authorization = req.headers.get('Authorization') ?? ''
  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })

  // Asks the auth server, so a signed-out or deleted session is refused.
  const { data: { user }, error: authError } = await admin.auth.getUser(authorization.replace(/^Bearer /, ''))
  if (authError || !user) return json(401, { error: 'Unauthorized' })
  // Acts as the caller: auth.uid() is theirs.
  const asCaller = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
    auth: { persistSession: false }, global: { headers: { Authorization: authorization } },
  })

  const discard = async (paths: string[]) => {
    if (!paths.length) return
    const { error } = await admin.storage.from(BUCKET).remove(paths)
    // Left as "discarded" if this fails, and removed by the next cleanup.
    if (!error) await admin.rpc('esi_document_purged', { p_paths: paths })
  }

  try {
    const type = req.headers.get('Content-Type') ?? ''
    const body = await readBody(req, MAX_BYTES + 100_000)
    if (!body) return json(413, { error: TOO_BIG })

    if (type.startsWith('multipart/form-data')) {
      const form = await new Response(body, { headers: { 'Content-Type': type } }).formData()
      const docType = String(form.get('doc_type') ?? '')
      const formId = form.get('form_id')
      const file = form.get('file')
      if (!isUuid(formId)) return json(400, { error: FAILED })
      if (!(file instanceof File)) return json(400, { error: NOT_IMAGE })
      if (file.size > MAX_BYTES) return json(413, { error: TOO_BIG })
      const image = cleanImage(new Uint8Array(await file.arrayBuffer()))
      if (!image) return json(415, { error: NOT_IMAGE })

      const { data: slot, error: reserveError } = await admin.rpc('esi_document_reserve', {
        p_auth_user: user.id, p_form_id: formId, p_doc_type: docType, p_mime: image.mime, p_size: image.bytes.length,
      })
      if (reserveError) return refusal(reserveError)
      const { error: storeError } = await admin.storage.from(BUCKET)
        .upload(slot.object_path, image.bytes, { contentType: image.mime, upsert: false })
      if (storeError) {
        console.error('esi-documents: storage upload failed')
        await discard([slot.object_path])
        return json(502, { error: FAILED })
      }
      const { data: staged, error: stageError } = await admin.rpc('esi_document_stage', { p_document_id: slot.id })
      if (stageError) {
        await discard([slot.object_path])
        return refusal(stageError)
      }
      await discard(staged.discard)
      return json(200, { id: staged.id, doc_type: staged.doc_type })
    }

    const input = JSON.parse(new TextDecoder().decode(body) || '{}')

    if (input.action === 'view') {
      if (!isUuid(input.document_id)) return json(403, { error: GONE })
      // Checked (and recorded) on every request.
      const { data: doc, error } = await asCaller.rpc('esi_document_open', { p_document_id: input.document_id })
      if (error) return refusal(error)
      const { data: blob, error: readError } = await admin.storage.from(BUCKET).download(doc.object_path)
      if (readError || !blob) return json(404, { error: 'The file could not be found.' })
      return new Response(blob, {
        headers: {
          ...cors,
          'Content-Type': doc.mime_type,
          'Content-Disposition': 'inline',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': "default-src 'none'",
        },
      })
    }

    if (input.action === 'remove') {
      if (!isUuid(input.form_id)) return json(403, { error: GONE })
      const { data, error } = await asCaller.rpc('esi_document_remove', {
        p_form_id: input.form_id, p_doc_type: input.doc_type == null ? null : String(input.doc_type),
      })
      if (error) return refusal(error)
      await discard(data.discard)
      return json(200, { removed: true })
    }

    if (input.action === 'cleanup') {
      const { data, error } = await admin.rpc('esi_document_stale', { p_auth_user: user.id })
      if (error) return refusal(error)
      await discard(data)
      return json(200, { deleted: data.length })
    }

    return json(400, { error: 'Unknown request' })
  } catch {
    console.error('esi-documents: request failed')
    return json(500, { error: FAILED })
  }
})
