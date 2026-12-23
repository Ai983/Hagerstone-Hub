// Web Push sender with no dependencies: only WebCrypto and fetch, so the same
// file runs in the edge runtime (Deno) and in Node (tests).
//
//   - message encryption: RFC 8291 (aes128gcm, RFC 8188)
//   - sender identity:    RFC 8292 (VAPID, an ES256-signed token)
//
// The encryption is checked against the worked example in RFC 8291 section 5
// (see webpush.test.ts), so a change that breaks it fails a test and does not
// silently stop every notification.

export type Vapid = {
  /** base64url, 65 bytes (uncompressed P-256 point). Browsers subscribe with it. */
  publicKey: string
  /** The matching private key as a JWK: { kty:'EC', crv:'P-256', d, x, y }. */
  privateJwk: JsonWebKey
  /** A https: or mailto: address the push service can use to reach us. */
  subject: string
}

export type PushTarget = { endpoint: string; p256dh: string; auth: string }

export type PushOptions = {
  /** Seconds the push service keeps the message for a device that is offline. */
  ttl?: number
  urgency?: 'very-low' | 'low' | 'normal' | 'high'
  /** Up to 32 url-safe characters: a newer message with the same topic replaces an undelivered older one. */
  topic?: string
}

const enc = new TextEncoder()

export function b64urlToBytes(text: string): Uint8Array<ArrayBuffer> {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '')
  const bin = atob(b64)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

export function bytesToB64url(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

async function hkdf(salt: Uint8Array<ArrayBuffer>, ikm: Uint8Array<ArrayBuffer>, info: Uint8Array<ArrayBuffer>, bytes: number) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits'])
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8)
  return new Uint8Array(bits)
}

/** Only real push services, so a stored address can never point our server somewhere else. */
export function endpointAllowed(endpoint: string): boolean {
  try {
    const u = new URL(endpoint)
    if (u.protocol !== 'https:') return false
    return ['fcm.googleapis.com', 'push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'].some(
      (host) => u.hostname === host || u.hostname.endsWith('.' + host),
    )
  } catch {
    return false
  }
}

/**
 * Encrypts a message for one browser. `fixed` exists only for the test that
 * replays the RFC example; real calls leave it out and get a fresh key and salt.
 */
export async function encryptPayload(
  target: Pick<PushTarget, 'p256dh' | 'auth'>,
  plaintext: Uint8Array,
  fixed?: { salt: Uint8Array<ArrayBuffer>; keys: CryptoKeyPair },
): Promise<Uint8Array<ArrayBuffer>> {
  const uaPublic = b64urlToBytes(target.p256dh)
  const authSecret = b64urlToBytes(target.auth)
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error('bad p256dh key')
  if (authSecret.length < 16) throw new Error('bad auth secret')

  const keys =
    fixed?.keys ?? (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']))
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16))
  const asPublic = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey))

  const uaKey = await crypto.subtle.importKey('raw', uaPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: uaKey }, keys.privateKey, 256))

  // RFC 8291 section 3.4
  const ikm = await hkdf(authSecret, shared, concat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32)
  const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12)

  // One record; 0x02 marks it as the last one (RFC 8188 section 2).
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['encrypt'])
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, concat(plaintext, new Uint8Array([2]))),
  )

  // Header: salt(16) | record size(4) | key length(1) | our public key(65)
  const header = new Uint8Array(16 + 4 + 1 + 65)
  header.set(salt, 0)
  new DataView(header.buffer).setUint32(16, 4096)
  header[20] = 65
  header.set(asPublic, 21)
  return concat(header, sealed)
}

/** The Authorization header value that proves a push comes from us. */
export async function vapidAuthorization(vapid: Vapid, endpoint: string, nowSeconds = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey(
    'jwk',
    { ...vapid.privateJwk, key_ops: ['sign'], ext: true },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const part = (o: unknown) => bytesToB64url(enc.encode(JSON.stringify(o)))
  const unsigned =
    part({ typ: 'JWT', alg: 'ES256' }) +
    '.' +
    part({ aud: new URL(endpoint).origin, exp: nowSeconds + 12 * 3600, sub: vapid.subject })
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, enc.encode(unsigned)))
  return `vapid t=${unsigned}.${bytesToB64url(sig)}, k=${vapid.publicKey}`
}

export type PushResult = {
  /** accepted by the push service */
  ok: boolean
  /** the browser removed this subscription: delete it */
  gone: boolean
  status: number
  detail: string
}

/** Sends one notification to one browser. Never throws. */
export async function sendPush(
  vapid: Vapid,
  target: PushTarget,
  payload: string,
  options: PushOptions = {},
): Promise<PushResult> {
  try {
    if (!endpointAllowed(target.endpoint)) return { ok: false, gone: true, status: 0, detail: 'address not allowed' }
    const body = await encryptPayload(target, enc.encode(payload))
    const headers: Record<string, string> = {
      Authorization: await vapidAuthorization(vapid, target.endpoint),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(options.ttl ?? 24 * 3600),
      Urgency: options.urgency ?? 'high',
    }
    if (options.topic) headers.Topic = options.topic
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 10_000)
    try {
      const res = await fetch(target.endpoint, { method: 'POST', headers, body, signal: ctrl.signal })
      const text = res.ok ? '' : (await res.text().catch(() => '')).slice(0, 200)
      // 404/410: the subscription no longer exists. 403 on a VAPID mismatch also
      // means this subscription can never work with our key again.
      const gone = res.status === 404 || res.status === 410
      return { ok: res.ok, gone, status: res.status, detail: text }
    } finally {
      clearTimeout(timer)
    }
  } catch (e) {
    const detail = e instanceof Error ? e.message : String(e)
    // A key that cannot be parsed will never work: drop the subscription.
    const gone = /bad p256dh|bad auth secret/.test(detail)
    return { ok: false, gone, status: 0, detail }
  }
}
