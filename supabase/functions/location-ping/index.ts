// location-ping — one location point from an open Hub page.
//
// The browser sends only what the phone measured (latitude, longitude,
// accuracy), or "location is switched off". Everything else is decided here:
// who the person is (from their login), which site they are at (same geofence
// rule as attendance), and whether the point is worth a new row.
//
// Rows go to hr.location_tracking with source = 'hub', the table HireFlow's
// Live / Team Map / Timeline screens already read.
//
// To keep that table small, a person who stays in one place does not get a row
// every few minutes: a stay is two rows, "arrived" and "still here", and the
// second one is refreshed. Moving creates new rows.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import { DEFAULT_GEO_SETTINGS, evaluateGeofence, haversine, type Geofence } from '../_shared/geofence.ts'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
}

/** Shortest gap between two stored points from one person. */
const MIN_GAP_MS = 45_000
/** "Location is off" is recorded at most this often per person. */
const GPS_OFF_GAP_MS = 30 * 60_000
/** Two points closer than this (or than the fix's own accuracy) are the same place. */
const SAME_PLACE_M = 75
/** A "still here" row is only refreshed while pings keep coming; after a longer break a new row starts. */
const VISIT_GAP_MS = 20 * 60_000

type Row = {
  id: string
  captured_at: string
  latitude: number | null
  longitude: number | null
  site_name: string | null
  source: string | null
}

let cache: { sites: Geofence[]; interval: number; enabled: boolean; at: number } | null = null

serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return json({ error: 'Method not allowed' }, 405)

  const url = Deno.env.get('SUPABASE_URL')!
  const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '').trim()
  if (!bearer) return json({ error: 'Unauthorized' }, 401)

  const pub = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
  const hr = createClient(url, serviceKey, { db: { schema: 'hr' }, auth: { persistSession: false, autoRefreshToken: false } })
  const chat = createClient(url, serviceKey, { db: { schema: 'chat' }, auth: { persistSession: false, autoRefreshToken: false } })

  // Who is this? Only the login token decides; the body cannot name a person.
  const { data: auth, error: authErr } = await pub.auth.getUser(bearer)
  if (authErr || !auth?.user) return json({ error: 'Unauthorized' }, 401)
  const { data: emp } = await pub
    .from('employees')
    .select('id')
    .eq('auth_user_id', auth.user.id)
    .eq('is_active', true)
    .maybeSingle()
  if (!emp) return json({ error: 'No active employee for this login' }, 403)

  if (!cache || Date.now() - cache.at > 5 * 60_000) {
    const [{ data: sites }, { data: settings }] = await Promise.all([
      hr.from('sites').select('id, name, latitude, longitude, radius_meters').eq('active', true),
      chat.from('settings').select('key, value').in('key', ['location_enabled', 'location_interval_seconds']),
    ])
    const get = (k: string) => (settings ?? []).find((s: { key: string }) => s.key === k)?.value
    const interval = Number(get('location_interval_seconds'))
    cache = {
      sites: (sites ?? [])
        .filter((s: { latitude: unknown; longitude: unknown }) => typeof s.latitude === 'number' && typeof s.longitude === 'number')
        .map((s: { id: string; name: string; latitude: number; longitude: number; radius_meters: number | null }) => ({
          site_id: s.id,
          site_name: s.name,
          latitude: s.latitude,
          longitude: s.longitude,
          radius_meters: s.radius_meters ?? 200,
        })),
      interval: Number.isFinite(interval) && interval >= 60 ? Math.min(interval, 3600) : 300,
      enabled: get('location_enabled') !== false,
      at: Date.now(),
    }
  }
  const reply = (extra: Record<string, unknown>) => json({ ok: true, interval: cache!.interval, enabled: cache!.enabled, ...extra })
  if (!cache.enabled) return reply({ saved: false, why: 'off' })

  // The lock ("only chosen people"): location is recorded only for people chat is
  // switched on for. Asked on every ping, so taking someone off the list stops it at once.
  const { data: allowed, error: lockErr } = await chat.rpc('_allowed', { p_emp: emp.id })
  if (lockErr || allowed !== true) return json({ ok: true, interval: cache.interval, enabled: false, saved: false, why: 'locked' })

  let body: { latitude?: unknown; longitude?: unknown; accuracy?: unknown; gps_off?: unknown }
  try {
    body = await req.json()
  } catch {
    return json({ error: 'Bad request' }, 400)
  }

  const { data: recent, error: readErr } = await hr
    .from('location_tracking')
    .select('id, captured_at, latitude, longitude, site_name, source')
    .eq('employee_id', emp.id)
    .order('captured_at', { ascending: false })
    .limit(2)
  if (readErr) return json({ error: 'read: ' + readErr.message }, 500)
  const [last, before] = (recent ?? []) as Row[]
  const age = (r?: Row) => (r ? Date.now() - new Date(r.captured_at).getTime() : Infinity)

  // ── location switched off / not allowed ──
  if (body.gps_off === true) {
    if (last?.site_name === 'GPS_OFF' && age(last) < GPS_OFF_GAP_MS) return reply({ saved: false, why: 'recent' })
    const { error } = await hr.from('location_tracking').insert({ employee_id: emp.id, site_name: 'GPS_OFF', source: 'hub' })
    if (error) return json({ error: 'save: ' + error.message }, 500)
    return reply({ saved: true, site: 'GPS_OFF' })
  }

  const lat = Number(body.latitude)
  const lng = Number(body.longitude)
  const rawAcc = Number(body.accuracy)
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) {
    return json({ error: 'Bad coordinates' }, 400)
  }
  const accuracy = Number.isFinite(rawAcc) && rawAcc > 0 ? Math.min(rawAcc, 100_000) : null

  if (age(last) < MIN_GAP_MS && last?.site_name !== 'GPS_OFF') return reply({ saved: false, why: 'recent' })

  const geo = evaluateGeofence(lat, lng, accuracy, cache.sites, DEFAULT_GEO_SETTINGS)
  const site = geo.decision === 'inside' ? geo.matchedSite : 'Outside'

  // Same place as the last two points of an unbroken visit: refresh the newer one.
  const near = (r: Row | undefined, toLat: number, toLng: number) =>
    !!r && r.latitude != null && r.longitude != null &&
    haversine(r.latitude, r.longitude, toLat, toLng) <= Math.max(SAME_PLACE_M, Math.min(accuracy ?? 0, 500))
  const staying =
    last?.source === 'hub' && before?.source === 'hub' &&
    last.site_name === site && before.site_name === site &&
    age(last) < VISIT_GAP_MS &&
    near(last, lat, lng) && near(before, last.latitude!, last.longitude!)

  if (staying) {
    const { error } = await hr
      .from('location_tracking')
      .update({ captured_at: new Date().toISOString(), latitude: lat, longitude: lng, accuracy })
      .eq('id', last.id)
    if (error) return json({ error: 'save: ' + error.message }, 500)
    return reply({ saved: true, site, refreshed: true })
  }

  const { error } = await hr.from('location_tracking').insert({
    employee_id: emp.id,
    latitude: lat,
    longitude: lng,
    accuracy,
    site_name: site,
    source: 'hub',
  })
  if (error) return json({ error: 'save: ' + error.message }, 500)
  return reply({ saved: true, site })
})
