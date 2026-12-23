import { describe, expect, it } from 'vitest'
import { extensionOf, formatBytes, formatDuration, refusal, safeName, toWaveform } from './media'

const BLOCKED = ['exe', 'apk', 'bat']

describe('files: what may be sent', () => {
  it('accepts an ordinary photo or document', () => {
    expect(refusal({ name: 'site.jpg', size: 2_000_000 }, 50, BLOCKED)).toBeNull()
    expect(refusal({ name: 'BOQ rev 2.pdf', size: 49 * 1024 * 1024 }, 50, BLOCKED)).toBeNull()
  })
  it('refuses a program, whatever the capital letters', () => {
    expect(refusal({ name: 'Setup.EXE', size: 10 }, 50, BLOCKED)).toMatch(/\.exe files are not allowed/)
    expect(refusal({ name: 'app.release.apk', size: 10 }, 50, BLOCKED)).toMatch(/not allowed/)
  })
  it('refuses a file over the limit and says both sizes', () => {
    expect(refusal({ name: 'walkthrough.mp4', size: 80 * 1024 * 1024 }, 50, BLOCKED)).toBe('"walkthrough.mp4" is 80 MB. The limit is 50 MB.')
  })
  it('refuses an empty file', () => {
    expect(refusal({ name: 'empty.txt', size: 0 }, 50, BLOCKED)).toMatch(/is empty/)
  })
})

describe('files: names and sizes', () => {
  it('finds the ending of a file name', () => {
    expect(extensionOf('Drawing.Rev3.DWG')).toBe('dwg')
    expect(extensionOf('README')).toBe('')
  })
  it('makes a name that is safe inside a storage path and keeps the ending', () => {
    expect(safeName('Site photo (tower B) – final.JPG')).toBe('Site_photo_tower_B_final.jpg')
    expect(safeName('../../etc/passwd')).toBe('etc_passwd')
    expect(safeName('हिंदी नाम.pdf')).toBe('file.pdf')
    expect(safeName('a'.repeat(200) + '.png').length).toBeLessThanOrEqual(64)
    expect(safeName('x/y\\z.png')).not.toMatch(/[\\/]/)
  })
  it('shows sizes and lengths the way people read them', () => {
    expect(formatBytes(900)).toBe('900 B')
    expect(formatBytes(37_000)).toBe('36 KB')
    expect(formatBytes(1_500_000)).toBe('1.4 MB')
    expect(formatBytes(48 * 1024 * 1024)).toBe('48 MB')
    expect(formatDuration(2_300)).toBe('0:02')
    expect(formatDuration(75_000)).toBe('1:15')
  })
})

describe('voice notes: waveform', () => {
  it('always gives the asked number of bars, each between 6 and 100', () => {
    const bars = toWaveform(Array.from({ length: 1000 }, (_, i) => Math.abs(Math.sin(i / 20))), 48)
    expect(bars).toHaveLength(48)
    expect(Math.min(...bars)).toBeGreaterThanOrEqual(6)
    expect(Math.max(...bars)).toBe(100)
  })
  it('copes with a very short and with a silent recording', () => {
    expect(toWaveform([0.5, 0.2], 48)).toHaveLength(48)
    expect(toWaveform(new Array(50).fill(0), 48).every((b) => b === 6)).toBe(true)
    expect(toWaveform([], 48)).toEqual([])
  })
})
