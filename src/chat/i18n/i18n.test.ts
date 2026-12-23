import { beforeAll, describe, expect, it } from 'vitest'
import { hi } from './hi'
import { loadHindi, translate } from './index'

describe('chat language', () => {
  beforeAll(() => loadHindi())

  it('leaves English as it is', () => {
    expect(translate('Reply', 'en')).toBe('Reply')
    expect(translate('{n} members', 'en', { n: 4 })).toBe('4 members')
  })

  it('gives Hindi when there is one', () => {
    expect(translate('Reply', 'hi')).toBe(hi['Reply'])
    expect(translate('{n} members', 'hi', { n: 4 })).toBe('4 सदस्य')
  })

  it('falls back to English, never blank, when a sentence has no Hindi', () => {
    expect(translate('A sentence nobody translated {n}', 'hi', { n: 2 })).toBe('A sentence nobody translated 2')
  })

  it('leaves an unknown {part} alone instead of printing "undefined"', () => {
    expect(translate('Hello {who}', 'en', { n: 1 })).toBe('Hello {who}')
  })

  it('every Hindi sentence keeps the same {parts} and **bold** marks as the English', () => {
    const parts = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort().join(' ')
    for (const [en, text] of Object.entries(hi)) {
      expect(parts(text), en).toBe(parts(en))
      expect(text.split('**').length, en).toBe(en.split('**').length)
      expect(text.trim().length, en).toBeGreaterThan(0)
    }
  })
})
