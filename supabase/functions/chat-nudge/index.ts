// chat-nudge — one WhatsApp message to people who have not seen an @mention,
// an @all or a private message in Hagerstone Chat for 10 minutes.
//
// It takes no list from the caller. Who is due comes from the database
// (chat._nudge_claim), which also enforces: working hours only, at most one
// nudge per person per hour, never twice about the same messages, and the
// superadmin switch (chat.settings nudge_enabled, off by default).
// The WhatsApp text never contains any chat message, only a count and a link.
//
// Called by: a database job every 2 minutes (chat._nudge_kick), only when
// somebody is due. Caller must present the service-role token.
//
// { "dry_run": true } claims and records as usual but sends nothing.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { sendWhatsApp } from '../_shared/maytapi.ts'

type Due = { id: number; employee_id: string; phone: string; name: string | null; unread: number }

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

serve(async (req) => {
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)
  const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim()
  if (jwtRole(bearer) !== 'service_role') return json({ error: 'Forbidden' }, 403)

  let dryRun = false
  try {
    const body = await req.json()
    dryRun = body?.dry_run === true
  } catch {
    // no body
  }

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    db: { schema: 'chat' },
    auth: { persistSession: false, autoRefreshToken: false },
  })

  const { data: claimed, error } = await db.rpc('_nudge_claim', { p_limit: 20 })
  if (error) return json({ error: 'claim: ' + error.message }, 500)
  const due = (claimed ?? []) as Due[]
  if (due.length === 0) return json({ ok: true, claimed: 0 })

  const { data: hub } = await db.rpc('_setting', { p_key: 'hub_url', p_default: null })
  const link = `${String(hub || 'https://hub.hagerstone.com').replace(/\/+$/, '')}/chat`

  const results: { id: number; ok: boolean; note: string }[] = []
  for (const d of due) {
    const n = Math.max(1, d.unread)
    const message =
      `Hagerstone Chat: you have ${n} unread ${n === 1 ? 'message' : 'messages'} waiting for you.\n` +
      `Open the Hub to read and reply: ${link}`
    if (dryRun) {
      results.push({ id: d.id, ok: true, note: 'dry run' })
      continue
    }
    try {
      const r = await sendWhatsApp({ phone: d.phone, message })
      results.push({ id: d.id, ok: r.ok, note: r.ok ? `queued ${r.msgId ?? ''}`.trim() : 'gateway refused' })
    } catch (e) {
      results.push({ id: d.id, ok: false, note: String(e).slice(0, 200) })
    }
  }

  const { error: doneError } = await db.rpc('_nudge_done', { p_results: results })
  return json({
    ok: !doneError,
    claimed: due.length,
    sent: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    dry_run: dryRun || undefined,
  })
})
