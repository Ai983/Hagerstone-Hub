// Makes the key pair that proves a notification comes from Hagerstone (VAPID),
// and writes ONE SQL file that stores it on the server:
//   - public key  -> chat.settings 'vapid_public_key'   (browsers need it; not secret)
//   - private key -> the database vault 'chat_vapid_private_jwk' (secret)
//
// Usage:  node scripts/chat/make-vapid.mjs <output.sql>
// The private key is written only into that file. Copy it to the server, run
// it once with psql, then delete it on both sides. Nothing secret is printed.
//
// The SQL refuses to run if keys already exist: making new keys would silently
// break every phone that already allowed notifications.

import { webcrypto as crypto } from 'node:crypto'
import { writeFileSync } from 'node:fs'

const out = process.argv[2]
if (!out) {
  console.error('usage: node scripts/chat/make-vapid.mjs <output.sql>')
  process.exit(1)
}

const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
const raw = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey))
const publicKey = raw.toString('base64url')
const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey)
const privateJwk = JSON.stringify({ kty: jwk.kty, crv: jwk.crv, d: jwk.d, x: jwk.x, y: jwk.y })

const sql = `-- One-time: chat notification keys. Delete this file after running it.
DO $do$
BEGIN
  IF EXISTS (SELECT 1 FROM vault.secrets WHERE name = 'chat_vapid_private_jwk')
     OR EXISTS (SELECT 1 FROM chat.settings WHERE key = 'vapid_public_key') THEN
    RAISE EXCEPTION 'chat notification keys already exist; not replacing them';
  END IF;
  PERFORM vault.create_secret('${privateJwk}', 'chat_vapid_private_jwk',
                              'Hagerstone Chat: private key that signs web push notifications');
  INSERT INTO chat.settings (key, value) VALUES ('vapid_public_key', to_jsonb('${publicKey}'::text));
END
$do$;
`
writeFileSync(out, sql, { mode: 0o600 })
console.log('written. public key length:', publicKey.length)
