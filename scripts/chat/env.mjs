// Reads the repo's own .env for the chat scripts. Values are never printed.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ENV_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../.env')

export function readEnv() {
  const out = {}
  for (const line of readFileSync(ENV_PATH, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) out[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
  return out
}

export function addToEnv(name, value) {
  appendFileSync(ENV_PATH, `\n${name}=${value}\n`, 'utf8')
}

/** Replaces the value of a name that is already in .env (every line of it), or adds it. */
export function setInEnv(name, value) {
  const lines = readFileSync(ENV_PATH, 'utf8').split(/\r?\n/)
  const is = (l) => new RegExp('^\\s*' + name + '\\s*=').test(l)
  if (!lines.some(is)) return addToEnv(name, value)
  let done = false
  const out = []
  for (const l of lines) {
    if (!is(l)) out.push(l)
    else if (!done) { out.push(`${name}=${value}`); done = true }
  }
  writeFileSync(ENV_PATH, out.join('\n'), 'utf8')
}

export const TEST_PEOPLE = [
  { email: 'chat.test1@hagerstone.com', name: 'Chat Test 1' },
  { email: 'chat.test2@hagerstone.com', name: 'Chat Test 2' },
]

export function need(env, ...names) {
  for (const n of names) {
    if (!env[n]) {
      console.error(`Missing ${n} in .env`)
      process.exit(1)
    }
  }
}
