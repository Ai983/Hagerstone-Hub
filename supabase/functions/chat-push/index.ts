// chat-push — delivers Hagerstone Chat notifications to phones and desktops.
//
// It takes no input. Whoever calls it only says "there may be something to
// send"; what to send comes from the database (chat._push_claim), so a caller
// can never choose the recipient or the text.
//
// Called by:  the database right after a message is saved (pg_net), and a cron
//             job every minute for retries (chat._push_sweep).
// Caller must present the service-role token (the gateway checks its signature).
//
// Keys: the VAPID private key is read from the database vault through
// chat._push_config(), which only the service role may call. Nothing to set in
// the functions .env.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { sendPush, type PushTarget, type Vapid } from '../_shared/webpush.ts'

type Claimed = {
  id: number
  subs: (PushTarget & { id: string })[]
  payload: Record<string, unknown>
}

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

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

let cached: { vapid: Vapid | null; enabled: boolean; at: number } | null = null

serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
  const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim()
  if (jwtRole(bearer) !== 'service_role') return json({ error: 'Forbidden' }, 403)

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    db: { schema: 'chat' },
    auth: { persistSession: false, autoRefreshToken: false },
  })

  if (!cached || Date.now() - cached.at > 5 * 60_000) {
    const { data, error } = await db.rpc('_push_config')
    if (error) return json({ error: 'config: ' + error.message }, 500)
    let jwk: JsonWebKey | null = null
    try {
      jwk = data?.private_jwk ? JSON.parse(data.private_jwk) : null
    } catch {
      jwk = null
    }
    cached = {
      enabled: data?.enabled !== false,
      vapid:
        jwk && data?.public_key
          ? { publicKey: data.public_key, privateJwk: jwk, subject: data.subject || 'https://hub.hagerstone.com' }
          : null,
      at: Date.now(),
    }
  }
  if (!cached.enabled) return json({ ok: true, off: true })
  if (!cached.vapid) return json({ error: 'push keys are not set up' }, 503)
  const vapid = cached.vapid

  // Give an open chat a moment to mark the message as read: a person who is
  // looking at the chat then gets no notification for it.
  let waitMs = 1200
  try {
    const body = await req.json()
    if (typeof body?.wait_ms === 'number') waitMs = Math.max(0, Math.min(5000, body.wait_ms))
  } catch {
    // no body: keep the default
  }
  if (waitMs) await sleep(waitMs)

  const started = Date.now()
  let claimed = 0
  let sent = 0
  let failed = 0
  let removed = 0

  for (let round = 0; round < 20 && Date.now() - started < 20_000; round++) {
    const { data, error } = await db.rpc('_push_claim', { p_limit: 50 })
    if (error) return json({ error: 'claim: ' + error.message, claimed, sent }, 500)
    const rows = (data ?? []) as Claimed[]
    if (rows.length === 0) break
    claimed += rows.length

    const results = await Promise.all(
      rows.map(async (row) => {
        const text = JSON.stringify(row.payload)
        const outcomes = await Promise.all(
          row.subs.map(async (sub) => ({ sub, res: await sendPush(vapid, sub, text, { ttl: 24 * 3600, urgency: 'high' }) })),
        )
        const ok = outcomes.some((o) => o.res.ok)
        const worst = outcomes.find((o) => !o.res.ok)
        return {
          id: row.id,
          ok,
          note: ok ? null : worst ? `${worst.res.status} ${worst.res.detail}`.trim() : 'no device',
          ok_subs: outcomes.filter((o) => o.res.ok).map((o) => o.sub.id),
          gone_subs: outcomes.filter((o) => o.res.gone).map((o) => o.sub.id),
          failed_subs: outcomes.filter((o) => !o.res.ok && !o.res.gone).map((o) => o.sub.id),
        }
      }),
    )
    for (const r of results) {
      if (r.ok) sent++
      else failed++
      removed += r.gone_subs.length
    }
    const done = await db.rpc('_push_done', { p_results: results })
    if (done.error) return json({ error: 'done: ' + done.error.message, claimed, sent }, 500)
  }

  if (claimed) console.log(`chat-push: claimed ${claimed}, sent ${sent}, failed ${failed}, devices removed ${removed}`)
  return json({ ok: true, claimed, sent, failed, removed })
})
