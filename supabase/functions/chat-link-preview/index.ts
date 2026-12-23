// chat-link-preview — makes the small preview card under a chat message that
// contains a web link. The server fetches the page, so a phone never contacts
// an unknown site just because somebody sent a link.
//
// It takes only a message id. Which address to fetch comes from the database
// (chat._link_job reads it out of the saved message), so a caller cannot make
// the server fetch an address of their choosing. The fetch itself is locked
// down in ../_shared/linkpreview.ts (public internet only, size and time limits).
//
// Called by: the database right after a text message with a link is saved or
// edited (pg_net). Caller must present the service-role token.
// The result is written back with chat._link_done, which tells the chat.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { fetchImage, fetchPreview } from '../_shared/linkpreview.ts'

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function jwtRole(token: string): string | null {
  try {
    const p = token.split('.')[1]
    if (!p) return null
    return (JSON.parse(atob(p.replace(/-/g, '+').replace(/_/g, '/'))).role as string) ?? null
  } catch {
    return null
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
  const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim()
  if (jwtRole(bearer) !== 'service_role') return json({ error: 'Forbidden' }, 403)

  let messageId = ''
  try {
    messageId = String((await req.json())?.message_id ?? '')
  } catch {
    // handled below
  }
  if (!UUID.test(messageId)) return json({ error: 'message_id is required' }, 400)

  const url = Deno.env.get('SUPABASE_URL')!
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const opts = { auth: { persistSession: false, autoRefreshToken: false } }
  const chat = createClient(url, key, { ...opts, db: { schema: 'chat' } })

  const { data: job, error } = await chat.rpc('_link_job', { p_message: messageId })
  if (error) return json({ error: 'job: ' + error.message }, 500)
  if (!job?.url) return json({ ok: true, preview: false, why: 'nothing to do' })

  let preview
  try {
    preview = await fetchPreview(job.url)
  } catch (e) {
    return json({ ok: true, preview: false, why: 'fetch failed: ' + String(e).slice(0, 120) })
  }
  if (!preview) return json({ ok: true, preview: false, why: 'no preview for this address' })

  // The picture is kept in our own storage, in the message's folder, so it is
  // covered by the same "who can open this chat's files" rule as attachments.
  let imagePath: string | null = null
  if (preview.imageUrl) {
    try {
      const img = await fetchImage(preview.imageUrl)
      if (img) {
        const path = `${job.conversation_id}/${job.message_id}/link-preview.${img.ext}`
        const up = await createClient(url, key, opts).storage.from('chat-media').upload(path, img.bytes, { contentType: img.type, upsert: true })
        if (!up.error) imagePath = path
      }
    } catch {
      imagePath = null
    }
  }

  const { error: doneError } = await chat.rpc('_link_done', {
    p_message: messageId,
    // the address as written in the message: _link_done checks it still matches
    p_link: { url: job.url, title: preview.title, description: preview.description, site: preview.site, image: imagePath },
  })
  if (doneError) return json({ error: 'save: ' + doneError.message }, 500)
  return json({ ok: true, preview: true, image: !!imagePath })
})
