// Fetching a web page on behalf of chat, safely.
//
// The address comes from a chat message, so it is untrusted. This code must
// never let it reach something on our own network:
//   * http and https only, standard ports only, no user:password@ in the address
//   * the host name must resolve only to public internet addresses
//   * redirects are followed by hand, and every hop is checked again
//   * time limit and size limit on everything read
// Pure helpers are exported for tests (linkpreview.test.ts).

export interface LinkPreview {
  url: string
  title: string
  description: string | null
  site: string | null
  imageUrl: string | null
}

const MAX_HTML = 400_000
const MAX_IMAGE = 500_000
const TIMEOUT_MS = 6000
const UA = 'Mozilla/5.0 (compatible; LinkPreview/1.0)'

/** Is this IPv4 / IPv6 address private, local or otherwise not on the public internet? */
export function isPrivateIp(ip: string): boolean {
  const v4 = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])]
    if ([a, b, Number(v4[3]), Number(v4[4])].some((n) => n > 255)) return true
    return (
      a === 0 || a === 10 || a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||     // carrier NAT
      (a === 169 && b === 254) ||               // link-local, cloud metadata
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224                                  // multicast, reserved, broadcast
    )
  }
  const s = ip.toLowerCase().replace(/^\[|\]$/g, '')
  if (!s.includes(':')) return true             // not an address at all
  if (s === '::' || s === '::1') return true
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
  if (mapped) return isPrivateIp(mapped[1])
  if (s.startsWith('::ffff:')) return true
  if (s.startsWith('64:ff9b:')) return true     // NAT64
  const first = parseInt(s.split(':')[0] || '0', 16)
  if ((first & 0xfe00) === 0xfc00) return true  // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return true  // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return true  // multicast
  if (first === 0x2001 && s.startsWith('2001:db8')) return true
  return false
}

/** Is this address even allowed to be looked at (before any DNS)? */
export function urlAllowed(raw: string): URL | null {
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
  if (u.username || u.password) return null
  if (u.port && !((u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443'))) return null
  const host = u.hostname.toLowerCase().replace(/\.$/, '')
  if (!host) return null
  const literal = host.replace(/^\[|\]$/g, '')
  if (/^\d+\.\d+\.\d+\.\d+$/.test(literal) || literal.includes(':')) return isPrivateIp(literal) ? null : u
  if (/^[\d.]+$/.test(host) || /^0x/i.test(host)) return null          // odd numeric forms of an IP
  if (!host.includes('.')) return null                                 // "localhost", "db", "kong"
  if (/\.(local|localhost|internal|lan|home|corp|intranet|test|invalid|example)$/.test(host)) return null
  return u
}

type Resolver = (host: string, type: 'A' | 'AAAA') => Promise<string[]>

const denoResolver: Resolver = async (host, type) => {
  try {
    return await Deno.resolveDns(host, type)
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return []
    throw e
  }
}

/** True only if the host resolves, and only to public addresses. */
export async function hostIsPublic(u: URL, resolve: Resolver = denoResolver): Promise<boolean> {
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return !isPrivateIp(host)
  const [a, aaaa] = await Promise.all([resolve(host, 'A'), resolve(host, 'AAAA').catch(() => [] as string[])])
  const all = [...a, ...aaaa]
  return all.length > 0 && all.every((ip) => !isPrivateIp(ip))
}

async function readCapped(res: Response, max: number): Promise<Uint8Array | null> {
  const declared = Number(res.headers.get('content-length') ?? '0')
  if (declared > max * 4) {
    await res.body?.cancel()
    return null
  }
  const reader = res.body?.getReader()
  if (!reader) return new Uint8Array()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.length
    if (total >= max) {
      await reader.cancel()
      break
    }
  }
  const out = new Uint8Array(Math.min(total, max))
  let at = 0
  for (const c of chunks) {
    const part = c.subarray(0, Math.min(c.length, out.length - at))
    out.set(part, at)
    at += part.length
    if (at >= out.length) break
  }
  return out
}

/** GET with every safety check, following up to 4 redirects by hand. */
export async function safeGet(raw: string, accept: string, resolve: Resolver = denoResolver): Promise<{ res: Response; url: URL } | null> {
  let current = raw
  for (let hop = 0; hop < 5; hop++) {
    const u = urlAllowed(current)
    if (!u || !(await hostIsPublic(u, resolve))) return null
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS)
    let res: Response
    try {
      res = await fetch(u.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: ctl.signal,
        headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'en' },
      })
    } catch {
      clearTimeout(timer)
      return null
    }
    clearTimeout(timer)
    if (res.status >= 300 && res.status < 400) {
      const next = res.headers.get('location')
      await res.body?.cancel()
      if (!next) return null
      try {
        current = new URL(next, u).toString()
      } catch {
        return null
      }
      continue
    }
    if (!res.ok) {
      await res.body?.cancel()
      return null
    }
    return { res, url: u }
  }
  return null
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“' }

export function decodeEntities(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : ''
    }
    return ENTITIES[e.toLowerCase()] ?? m
  })
}

const clean = (s: string | undefined | null) => {
  // control characters become spaces (written without a regex so the source stays plain text)
  const plain = [...decodeEntities(s ?? '')].map((ch) => ((ch.codePointAt(0) ?? 0) < 32 || ch === '\x7f' ? ' ' : ch)).join('')
  const t = plain.replace(/\s+/g, ' ').trim()
  return t || null
}

/** Pull the title, description, site name and picture address out of a page. */
export function parsePreview(html: string, pageUrl: URL): LinkPreview | null {
  const head = html.slice(0, MAX_HTML)
  const meta: Record<string, string> = {}
  for (const tag of head.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs: Record<string, string> = {}
    for (const m of tag.matchAll(/([a-zA-Z:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
      attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? ''
    }
    const key = (attrs.property ?? attrs.name ?? '').toLowerCase()
    if (key && attrs.content && !(key in meta)) meta[key] = attrs.content
  }
  const titleTag = head.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]
  const title = clean(meta['og:title'] ?? meta['twitter:title'] ?? titleTag)
  if (!title) return null
  let imageUrl: string | null = null
  const img = meta['og:image:secure_url'] ?? meta['og:image'] ?? meta['twitter:image'] ?? meta['twitter:image:src']
  if (img) {
    try {
      const abs = new URL(decodeEntities(img), pageUrl)
      if (abs.protocol === 'https:' || abs.protocol === 'http:') imageUrl = abs.toString()
    } catch {
      imageUrl = null
    }
  }
  return {
    url: pageUrl.toString(),
    title: title.slice(0, 200),
    description: clean(meta['og:description'] ?? meta['twitter:description'] ?? meta['description'])?.slice(0, 300) ?? null,
    site: (clean(meta['og:site_name']) ?? pageUrl.hostname.replace(/^www\./, '')).slice(0, 80),
    imageUrl,
  }
}

/** Fetch a page and read its preview. null = no preview (blocked, not a web page, no title …). */
export async function fetchPreview(raw: string, resolve: Resolver = denoResolver): Promise<LinkPreview | null> {
  const got = await safeGet(raw, 'text/html,application/xhtml+xml', resolve)
  if (!got) return null
  const type = (got.res.headers.get('content-type') ?? '').toLowerCase()
  if (!type.includes('text/html') && !type.includes('application/xhtml')) {
    await got.res.body?.cancel()
    return null
  }
  const bytes = await readCapped(got.res, MAX_HTML)
  if (!bytes) return null
  return parsePreview(new TextDecoder('utf-8', { fatal: false }).decode(bytes), got.url)
}

const IMAGE_EXT: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif' }

/** Fetch the preview picture. null if it is not a small ordinary image. */
export async function fetchImage(raw: string, resolve: Resolver = denoResolver): Promise<{ bytes: Uint8Array; type: string; ext: string } | null> {
  const got = await safeGet(raw, 'image/*', resolve)
  if (!got) return null
  const type = (got.res.headers.get('content-type') ?? '').toLowerCase().split(';')[0].trim()
  const ext = IMAGE_EXT[type]
  if (!ext) {
    await got.res.body?.cancel()
    return null
  }
  const bytes = await readCapped(got.res, MAX_IMAGE + 1)
  if (!bytes || bytes.length === 0 || bytes.length > MAX_IMAGE) return null
  return { bytes, type, ext }
}
