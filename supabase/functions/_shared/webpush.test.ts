import { describe, expect, it } from 'vitest'
import {
  b64urlToBytes,
  bytesToB64url,
  encryptPayload,
  endpointAllowed,
  vapidAuthorization,
  type Vapid,
} from './webpush'

const enc = new TextEncoder()

/** The receiving browser's side of RFC 8291, written separately from the sender. */
async function decrypt(body: Uint8Array<ArrayBuffer>, uaKeys: CryptoKeyPair, auth: Uint8Array<ArrayBuffer>) {
  const salt = body.slice(0, 16)
  const idLen = body[20]
  const asPublic = body.slice(21, 21 + idLen)
  const sealed = body.slice(21 + idLen)
  const uaPublic = new Uint8Array(await crypto.subtle.exportKey('raw', uaKeys.publicKey))
  const asKey = await crypto.subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const shared = await crypto.subtle.deriveBits({ name: 'ECDH', public: asKey }, uaKeys.privateKey, 256)
  const hk = async (s: Uint8Array<ArrayBuffer>, ikm: ArrayBuffer, info: Uint8Array<ArrayBuffer>, n: number) =>
    crypto.subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: s, info },
      await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']),
      n * 8,
    )
  const info = new Uint8Array([...enc.encode('WebPush: info\0'), ...uaPublic, ...asPublic])
  const ikm = await hk(auth, shared, info, 32)
  const cek = await hk(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16)
  const nonce = await hk(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12)
  const key = await crypto.subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt'])
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce }, key, sealed))
  expect(plain[plain.length - 1]).toBe(2)
  return new TextDecoder().decode(plain.slice(0, -1))
}

async function ecdhFromRaw(privateB64: string, publicB64: string): Promise<CryptoKeyPair> {
  const pub = b64urlToBytes(publicB64)
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: privateB64,
    x: bytesToB64url(pub.slice(1, 33)),
    y: bytesToB64url(pub.slice(33, 65)),
  }
  return {
    privateKey: await crypto.subtle.importKey('jwk', jwk, { name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']),
    publicKey: await crypto.subtle.importKey('raw', pub, { name: 'ECDH', namedCurve: 'P-256' }, true, []),
  }
}

describe('web push encryption', () => {
  it('produces exactly the message of the RFC 8291 worked example', async () => {
    const keys = await ecdhFromRaw(
      'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
      'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
    )
    const out = await encryptPayload(
      {
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      enc.encode('When I grow up, I want to be a watermelon'),
      { salt: b64urlToBytes('DGv6ra1nlYgDCS1FRnbzlw'), keys },
    )
    expect(bytesToB64url(out)).toBe(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
    )
  })

  it('a browser can read what we encrypt, with fresh keys every time', async () => {
    const ua = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])
    const auth = crypto.getRandomValues(new Uint8Array(16))
    const target = {
      p256dh: bytesToB64url(new Uint8Array(await crypto.subtle.exportKey('raw', ua.publicKey))),
      auth: bytesToB64url(auth),
    }
    const text = JSON.stringify({ title: 'Aniket', body: 'नमस्ते, site visit at 4 📍', url: '/chat/abc' })
    const a = await encryptPayload(target, enc.encode(text))
    const b = await encryptPayload(target, enc.encode(text))
    expect(await decrypt(a, ua, auth)).toBe(text)
    expect(bytesToB64url(a)).not.toBe(bytesToB64url(b))
  })

  it('refuses a broken browser key', async () => {
    await expect(encryptPayload({ p256dh: 'AAAA', auth: 'BTBZMqHH6r4Tts7J_aSIgg' }, enc.encode('x'))).rejects.toThrow()
  })
})

describe('sender identity (VAPID)', () => {
  it('signs a token the push service can verify with our public key', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const vapid: Vapid = {
      publicKey: bytesToB64url(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey))),
      privateJwk: await crypto.subtle.exportKey('jwk', pair.privateKey),
      subject: 'https://hub.hagerstone.com',
    }
    const header = await vapidAuthorization(vapid, 'https://fcm.googleapis.com/fcm/send/abc123', 1_800_000_000)
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(header)
    expect(m).not.toBeNull()
    const [, h, c, s, k] = m!
    expect(k).toBe(vapid.publicKey)
    expect(JSON.parse(new TextDecoder().decode(b64urlToBytes(h)))).toEqual({ typ: 'JWT', alg: 'ES256' })
    expect(JSON.parse(new TextDecoder().decode(b64urlToBytes(c)))).toEqual({
      aud: 'https://fcm.googleapis.com',
      exp: 1_800_000_000 + 12 * 3600,
      sub: 'https://hub.hagerstone.com',
    })
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', hash: 'SHA-256' },
      pair.publicKey,
      b64urlToBytes(s),
      enc.encode(`${h}.${c}`),
    )
    expect(ok).toBe(true)
  })
})

describe('push address check', () => {
  it('accepts the real push services only', () => {
    expect(endpointAllowed('https://fcm.googleapis.com/fcm/send/x')).toBe(true)
    expect(endpointAllowed('https://updates.push.services.mozilla.com/wpush/v2/x')).toBe(true)
    expect(endpointAllowed('https://web.push.apple.com/x')).toBe(true)
    expect(endpointAllowed('https://wns2-pn1p.notify.windows.com/w/?token=x')).toBe(true)
    expect(endpointAllowed('http://fcm.googleapis.com/fcm/send/x')).toBe(false)
    expect(endpointAllowed('https://fcm.googleapis.com.evil.example/x')).toBe(false)
    expect(endpointAllowed('https://127.0.0.1/x')).toBe(false)
    expect(endpointAllowed('https://kong:8000/x')).toBe(false)
    expect(endpointAllowed('not a url')).toBe(false)
  })
})
