// chat-bot-post — the "bot door": Hub modules and n8n post an alert into
// Hagerstone Chat. The message appears from "Hagerstone Bot" (or the name given
// in `from`), in the person's own alerts chat or in a group.
//
// POST  /functions/v1/chat-bot-post
//   Authorization: Bearer <anon key>          (the gateway wants a valid token)
//   x-chat-bot-secret: <the bot secret>       (this is what lets you in)
//   {
//     "to_email": "name@hagerstone.com"   | "to_employee": "<employee id>"
//                                         | "to_phone": "98xxxxxxxx"
//                                         | "to_conversation": "<group id>",
//     "text": "Your imprest of Rs 5,000 was approved.",
//     "link": "https://hub.hagerstone.com/...",     optional, shown as a button
//     "link_label": "Open",                         optional
//     "from": "Finance",                            optional, default "Hagerstone Bot"
//     "id": "<uuid>"                                optional: same id twice = posted once
//   }
//
// The secret lives in the database vault (name: chat_bot_secret) and is read
// through chat._bot_config(), which only the service role may call. There is no
// fallback secret in this file: with no secret set, the door stays shut.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

async function sha256(s: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))
}

/** Compare two secrets without leaking, through timing, how much of them matched. */
async function sameSecret(a: string, b: string): Promise<boolean> {
  const [x, y] = await Promise.all([sha256(a), sha256(b)])
  let diff = 0
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i]
  return diff === 0
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)

let cached: { secret: string | null; at: number } | null = null

serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  const url = Deno.env.get('SUPABASE_URL')!
  const key = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const opts = { auth: { persistSession: false, autoRefreshToken: false } }
  const chat = createClient(url, key, { ...opts, db: { schema: 'chat' } })

  if (!cached || Date.now() - cached.at > 5 * 60_000) {
    const { data, error } = await chat.rpc('_bot_config')
    if (error) return json({ error: 'config: ' + error.message }, 500)
    cached = { secret: typeof data?.secret === 'string' && data.secret.length >= 24 ? data.secret : null, at: Date.now() }
  }
  if (!cached.secret) return json({ error: 'The bot door is not set up' }, 503)

  const given = req.headers.get('x-chat-bot-secret') ?? ''
  if (!given || !(await sameSecret(given, cached.secret))) return json({ error: 'Forbidden' }, 403)

  let body: Record<string, unknown>
  try {
    body = await req.json()
  } catch {
    return json({ error: 'Send a JSON body' }, 400)
  }

  const text = str(body.text)
  if (!text) return json({ error: 'text is required' }, 400)
  const id = str(body.id)
  if (id && !UUID.test(id)) return json({ error: 'id must be a uuid' }, 400)

  const toConversation = str(body.to_conversation)
  let toEmployee = str(body.to_employee)
  const toEmail = str(body.to_email)
  const toPhone = str(body.to_phone)
  const targets = [toConversation, toEmployee, toEmail, toPhone].filter(Boolean).length
  if (targets !== 1) return json({ error: 'Give exactly one of to_employee, to_email, to_phone, to_conversation' }, 400)
  if (toConversation && !UUID.test(toConversation)) return json({ error: 'to_conversation must be a uuid' }, 400)
  if (toEmployee && !UUID.test(toEmployee)) return json({ error: 'to_employee must be a uuid' }, 400)

  if (toEmail || toPhone) {
    const hub = createClient(url, key, opts)
    let found: { id: string }[] = []
    if (toEmail) {
      const { data, error } = await hub.from('employees').select('id').eq('is_active', true).ilike('email', toEmail.replace(/[%_\\]/g, '\\$&')).limit(2)
      if (error) return json({ error: 'lookup: ' + error.message }, 500)
      found = data ?? []
    } else {
      const digits = toPhone!.replace(/\D/g, '').slice(-10)
      if (digits.length !== 10) return json({ error: 'to_phone must have 10 digits' }, 400)
      const { data, error } = await hub.from('employees').select('id, phone').eq('is_active', true).like('phone', `%${digits.slice(-4)}`).limit(50)
      if (error) return json({ error: 'lookup: ' + error.message }, 500)
      found = (data ?? []).filter((e: { phone: string | null }) => (e.phone ?? '').replace(/\D/g, '').slice(-10) === digits)
    }
    if (found.length !== 1) return json({ error: found.length ? 'More than one person matches' : 'Person not found' }, 404)
    toEmployee = found[0].id
  }

  const { data, error } = await chat.rpc('_bot_post', {
    p_employee: toEmployee,
    p_conversation: toConversation,
    p_text: text,
    p_link: str(body.link),
    p_link_label: str(body.link_label),
    p_bot: str(body.from),
    p_id: id,
  })
  if (error) {
    const msg = error.message.replace(/^chat:\s*/, '')
    const status = error.code === 'P0002' ? 404 : error.code === '22023' ? 400 : error.code === 'P0001' ? 409 : 500
    return json({ error: msg }, status)
  }
  return json({ ok: true, message_id: data?.id ?? null, conversation_id: data?.conversation_id ?? null })
})
