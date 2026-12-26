// Makes the app icons in public/icons/ (home screen, install prompt, notifications).
//
//   node scripts/chat/make-icons.mjs                 the Hagerstone logo kept in scripts/chat/logo.png
//   node scripts/chat/make-icons.mjs path/to/logo    another logo (PNG or SVG, any shape)
//   node scripts/chat/make-icons.mjs --placeholder   white "H" on dark, no logo
//
// The logo's empty border is cut off first, so a logo saved with a wide margin
// still fills the icon. Uses the Chromium that Playwright already installed,
// so no image library is needed.
//
//   icon-192.png, icon-512.png   normal icon
//   maskable-512.png             Android cuts this into a circle/squircle: logo sits in the middle 60%
//   apple-touch-icon.png (180)   iPhone home screen (no transparency allowed)
//   badge-96.png                 small white shape Android shows in the status bar

import { chromium } from '@playwright/test'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, extname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DARK = '#1c1917'
const here = dirname(fileURLToPath(import.meta.url))
const arg = process.argv[2]
const logoPath = arg === '--placeholder' ? null : resolve(arg ?? resolve(here, 'logo.png'))
if (logoPath && !existsSync(logoPath)) {
  console.error('Logo not found:', logoPath)
  process.exit(1)
}
let logo = null
if (logoPath) {
  const ext = extname(logoPath).toLowerCase()
  const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png'
  logo = `data:${mime};base64,${readFileSync(logoPath).toString('base64')}`
}

// [file, size, share of the icon left empty on each side, background, white shape only]
const shots = logo
  ? [
      ['icon-192.png', 192, 0.1, '#ffffff', false],
      ['icon-512.png', 512, 0.1, '#ffffff', false],
      ['maskable-512.png', 512, 0.2, '#ffffff', false],
      ['apple-touch-icon.png', 180, 0.12, '#ffffff', false],
      ['badge-96.png', 96, 0.04, null, true],
    ]
  : [
      ['icon-192.png', 192, 0.16, DARK, false],
      ['icon-512.png', 512, 0.16, DARK, false],
      ['maskable-512.png', 512, 0.2, DARK, false],
      ['apple-touch-icon.png', 180, 0.16, DARK, false],
      ['badge-96.png', 96, 0.1, null, true],
    ]

const browser = await chromium.launch()
const page = await browser.newPage()
await page.setContent('<!doctype html><html><body></body></html>')

const made = await page.evaluate(
  async ({ logo, shots }) => {
    /** The logo with its empty border cut off, on a canvas. */
    async function trimmed() {
      const img = new Image()
      img.src = logo
      await img.decode()
      const w = img.naturalWidth || 1024
      const h = img.naturalHeight || 1024
      const c = document.createElement('canvas')
      c.width = w
      c.height = h
      const g = c.getContext('2d')
      g.drawImage(img, 0, 0, w, h)
      const d = g.getImageData(0, 0, w, h).data
      // A logo saved on a white sheet has no see-through part: then "empty" means near white.
      let seeThrough = false
      for (let i = 3; i < d.length; i += 4) {
        if (d[i] < 250) { seeThrough = true; break }
      }
      const filled = (i) => (seeThrough ? d[i + 3] > 24 : d[i] < 235 || d[i + 1] < 235 || d[i + 2] < 235)
      let x0 = w, y0 = h, x1 = -1, y1 = -1
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
          if (!filled((y * w + x) * 4)) continue
          if (x < x0) x0 = x
          if (x > x1) x1 = x
          if (y < y0) y0 = y
          if (y > y1) y1 = y
        }
      }
      if (x1 < 0) throw new Error('The logo image is empty')
      const out = document.createElement('canvas')
      out.width = x1 - x0 + 1
      out.height = y1 - y0 + 1
      const og = out.getContext('2d')
      og.drawImage(c, x0, y0, out.width, out.height, 0, 0, out.width, out.height)
      if (!seeThrough) {
        // make the white sheet see-through so the white-shape badge can be cut from it
        const im = og.getImageData(0, 0, out.width, out.height)
        for (let i = 0; i < im.data.length; i += 4) {
          const light = Math.min(im.data[i], im.data[i + 1], im.data[i + 2])
          if (light >= 235) im.data[i + 3] = 0
        }
        og.putImageData(im, 0, 0)
      }
      return out
    }

    const mark = logo ? await trimmed() : null
    const files = []
    for (const [name, size, pad, background, mono] of shots) {
      const c = document.createElement('canvas')
      c.width = size
      c.height = size
      const g = c.getContext('2d')
      g.imageSmoothingQuality = 'high'
      if (background) {
        g.fillStyle = background
        g.fillRect(0, 0, size, size)
      }
      const box = size * (1 - pad * 2)
      if (mark) {
        const k = Math.min(box / mark.width, box / mark.height)
        const w = mark.width * k
        const h = mark.height * k
        g.drawImage(mark, (size - w) / 2, (size - h) / 2, w, h)
        if (mono) {
          // keep the shape, paint it white
          g.globalCompositeOperation = 'source-in'
          g.fillStyle = '#ffffff'
          g.fillRect(0, 0, size, size)
        }
      } else {
        g.fillStyle = '#ffffff'
        g.font = `700 ${Math.round(box * 0.78)}px Georgia, 'Times New Roman', serif`
        g.textAlign = 'center'
        g.textBaseline = 'middle'
        g.fillText('H', size / 2, size / 2 + box * 0.03)
      }
      files.push([name, c.toDataURL('image/png').split(',')[1]])
    }
    return files
  },
  { logo, shots },
)
await browser.close()

const out = resolve('public/icons')
mkdirSync(out, { recursive: true })
for (const [name, b64] of made) {
  writeFileSync(resolve(out, name), Buffer.from(b64, 'base64'))
  console.log('made', name)
}
console.log(logo ? `from ${logoPath}` : 'placeholder "H"')
