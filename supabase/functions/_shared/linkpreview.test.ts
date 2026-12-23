import { describe, expect, it } from 'vitest'
import { decodeEntities, hostIsPublic, isPrivateIp, parsePreview, urlAllowed } from './linkpreview'

describe('link preview: which addresses may be fetched', () => {
  it('refuses private, local and special addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fc00::1', 'fd12:3456::1', 'fe80::1', '::ffff:10.0.0.1', '::ffff:127.0.0.1', '999.1.1.1', 'not-an-ip']) {
      expect(isPrivateIp(ip), ip).toBe(true)
    }
  })
  it('allows public addresses', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '172.15.0.1', '172.32.0.1', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8']) {
      expect(isPrivateIp(ip), ip).toBe(false)
    }
  })
  it('refuses addresses that are not ordinary web addresses', () => {
    for (const u of ['ftp://example.org/x', 'file:///etc/passwd', 'javascript:alert(1)', 'http://localhost/', 'http://db:5432/', 'http://kong:8000/', 'http://127.0.0.1/', 'http://[::1]/', 'http://10.0.0.5/admin', 'http://169.254.169.254/latest/meta-data', 'https://user:pass@site.org/', 'https://site.org:8443/', 'http://site.org:54322/', 'http://2130706433/', 'http://0x7f000001/', 'http://printer.local/', 'http://vault.internal/', 'nonsense']) {
      expect(urlAllowed(u), u).toBeNull()
    }
  })
  it('allows ordinary web addresses', () => {
    for (const u of ['https://www.youtube.com/watch?v=abc', 'http://site.org/page', 'https://site.org:443/a', 'https://8.8.8.8/']) {
      expect(urlAllowed(u)?.toString(), u).toBeTruthy()
    }
  })
  it('refuses a name that points at our own network, or at nothing', async () => {
    const dns = (answers: Record<string, string[]>) => async (_h: string, t: 'A' | 'AAAA') => answers[t] ?? []
    expect(await hostIsPublic(new URL('https://rebind.site.org/'), dns({ A: ['10.0.0.8'] }))).toBe(false)
    expect(await hostIsPublic(new URL('https://mixed.site.org/'), dns({ A: ['8.8.8.8', '127.0.0.1'] }))).toBe(false)
    expect(await hostIsPublic(new URL('https://v6.site.org/'), dns({ A: ['8.8.8.8'], AAAA: ['fd00::1'] }))).toBe(false)
    expect(await hostIsPublic(new URL('https://nowhere.site.org/'), dns({}))).toBe(false)
    expect(await hostIsPublic(new URL('https://ok.site.org/'), dns({ A: ['8.8.8.8'], AAAA: ['2606:4700:4700::1111'] }))).toBe(true)
  })
})

describe('link preview: reading a page', () => {
  const page = new URL('https://www.site.org/news/1')
  it('reads the title, description, site and picture', () => {
    const p = parsePreview(
      `<html><head><title>Fallback</title>
       <meta property="og:title" content="Tower B &amp; C: slab done">
       <meta name="description" content='Work   finished
        on time'>
       <meta property="og:site_name" content="Site News">
       <meta content="/img/a.jpg" property="og:image"></head></html>`,
      page,
    )
    expect(p).toEqual({
      url: 'https://www.site.org/news/1',
      title: 'Tower B & C: slab done',
      description: 'Work finished on time',
      site: 'Site News',
      imageUrl: 'https://www.site.org/img/a.jpg',
    })
  })
  it('falls back to the page title and the host name', () => {
    const p = parsePreview('<title>  Plain &#8211; page </title>', page)
    expect(p?.title).toBe('Plain – page')
    expect(p?.site).toBe('site.org')
    expect(p?.imageUrl).toBeNull()
  })
  it('gives nothing for a page with no title', () => {
    expect(parsePreview('<html><body>hello</body></html>', page)).toBeNull()
  })
  it('ignores a picture address that is not a web address', () => {
    expect(parsePreview('<title>x</title><meta property="og:image" content="javascript:alert(1)">', page)?.imageUrl).toBeNull()
    expect(parsePreview('<title>x</title><meta property="og:image" content="data:image/png;base64,AAAA">', page)?.imageUrl).toBeNull()
  })
  it('never passes markup through', () => {
    expect(decodeEntities('&lt;script&gt;')).toBe('<script>')
    const p = parsePreview('<title>&lt;b&gt;bold&lt;/b&gt;</title>', page)
    expect(p?.title).toBe('<b>bold</b>') // plain text; the app shows it as text, not as HTML
  })
})
