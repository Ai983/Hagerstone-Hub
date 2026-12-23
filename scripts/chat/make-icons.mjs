// Makes the app icons in public/icons/ (home screen, install prompt, notifications).
//
//   node scripts/chat/make-icons.mjs                 placeholder: white "H" on dark
//   node scripts/chat/make-icons.mjs path/to/logo    the real logo (square PNG or SVG)
//
// Uses the Chromium that Playwright already installed, so no image library is needed.
//
//   icon-192.png, icon-512.png   normal icon
//   maskable-512.png             Android cuts this into a circle/squircle: logo sits in the middle 60%
//   apple-touch-icon.png (180)   iPhone home screen (no transparency allowed)
//   badge-96.png                 small white shape Android shows in the status bar

import { chromium } from '@playwright/test'
import { mkdirSync, readFileSync } from 'node:fs'
import { extname, resolve } from 'node:path'

const BG = '#1c1917'
const logoPath = process.argv[2]
let logo = null
if (logoPath) {
  const ext = extname(logoPath).toLowerCase()
  const mime = ext === '.svg' ? 'image/svg+xml' : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png'
  logo = `data:${mime};base64,${readFileSync(resolve(logoPath)).toString('base64')}`
}

function page(size, { pad, background, mono }) {
  const inner = Math.round(size * (1 - pad * 2))
  const mark = logo && !mono
    ? `<img src="${logo}" style="width:${inner}px;height:${inner}px;object-fit:contain">`
    : `<div style="font:700 ${Math.round(inner * 0.78)}px/1 Georgia,'Times New Roman',serif;color:#fff;letter-spacing:-0.02em">H</div>`
  return `<!doctype html><html><body style="margin:0;background:transparent">
    <div style="width:${size}px;height:${size}px;display:flex;align-items:center;justify-content:center;background:${background}">${mark}</div>
  </body></html>`
}

const out = resolve('public/icons')
mkdirSync(out, { recursive: true })
const browser = await chromium.launch()
const shots = [
  ['icon-192.png', 192, { pad: logo ? 0 : 0.16, background: logo ? 'transparent' : BG }],
  ['icon-512.png', 512, { pad: logo ? 0 : 0.16, background: logo ? 'transparent' : BG }],
  ['maskable-512.png', 512, { pad: 0.2, background: logo ? '#ffffff' : BG }],
  ['apple-touch-icon.png', 180, { pad: logo ? 0.08 : 0.16, background: logo ? '#ffffff' : BG }],
  ['badge-96.png', 96, { pad: 0.1, background: 'transparent', mono: true }],
]
for (const [name, size, opts] of shots) {
  const p = await browser.newPage({ viewport: { width: size, height: size }, deviceScaleFactor: 1 })
  await p.setContent(page(size, opts))
  await p.screenshot({ path: resolve(out, name), omitBackground: true, clip: { x: 0, y: 0, width: size, height: size } })
  await p.close()
  console.log('made', name)
}
await browser.close()
