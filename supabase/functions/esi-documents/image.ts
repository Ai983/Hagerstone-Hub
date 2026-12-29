// Checks that bytes really are a JPEG or PNG and returns a copy without
// location or other metadata, and without anything after the end of the image.
// No dependency and no decoding: it walks the file's own structure.

export const MAX_BYTES = 5 * 1024 * 1024
const MAX_SIDE = 12_000
const MAX_PIXELS = 50_000_000

export interface CleanImage {
  bytes: Uint8Array
  mime: 'image/jpeg' | 'image/png'
}

const join = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

const sizeOk = (w: number, h: number) => w > 0 && h > 0 && w <= MAX_SIDE && h <= MAX_SIDE && w * h <= MAX_PIXELS
const ascii = (b: Uint8Array, at: number, n: number) => String.fromCharCode(...b.subarray(at, at + n))

/** The EXIF "which way up" value (1–8) of an APP1 segment, or 1. */
function orientation(seg: Uint8Array): number {
  if (ascii(seg, 4, 6) !== 'Exif\0\0' || seg.length < 18) return 1
  const view = new DataView(seg.buffer, seg.byteOffset + 10, seg.length - 10)
  const little = view.getUint16(0) === 0x4949
  try {
    const ifd = view.getUint32(4, little)
    const n = view.getUint16(ifd, little)
    for (let i = 0; i < n; i++) {
      const e = ifd + 2 + i * 12
      if (view.getUint16(e, little) === 0x0112) {
        const v = view.getUint16(e + 8, little)
        return v >= 1 && v <= 8 ? v : 1
      }
    }
  } catch { /* a damaged block: treat as upright */ }
  return 1
}

/** An EXIF block that says only which way up the picture is. */
const orientationOnly = (v: number) => new Uint8Array([
  0xff, 0xe1, 0x00, 0x22, 0x45, 0x78, 0x69, 0x66, 0x00, 0x00,
  0x4d, 0x4d, 0x00, 0x2a, 0x00, 0x00, 0x00, 0x08,
  0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01, 0x00, v, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
])

function jpeg(b: Uint8Array): Uint8Array | null {
  const kept: Uint8Array[] = []
  let at = 2
  let turned = 1
  let frame = false
  let scan = false
  while (at + 1 < b.length) {
    if (b[at] !== 0xff) return null
    const marker = b[at + 1]
    if (marker === 0xff) { at++; continue } // fill byte
    if (marker === 0xd9) { // end of image: anything after it is dropped
      if (!frame || !scan) return null
      const head = [new Uint8Array([0xff, 0xd8])]
      if (turned !== 1) head.push(orientationOnly(turned))
      return join([...head, ...kept, new Uint8Array([0xff, 0xd9])])
    }
    if (marker === 0x00 || marker === 0xd8) return null
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { kept.push(b.subarray(at, at + 2)); at += 2; continue }
    if (at + 4 > b.length) return null
    const length = (b[at + 2] << 8) | b[at + 3]
    let end = at + 2 + length
    if (length < 2 || end > b.length) return null
    const seg = b.subarray(at, end)

    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 8 || !sizeOk((seg[7] << 8) | seg[8], (seg[5] << 8) | seg[6])) return null
      frame = true
    }
    if (marker === 0xe1) turned = turned === 1 ? orientation(seg) : turned
    // Comments and application blocks carry GPS, camera and editing data. Kept:
    // the colour profile (APP2) and Adobe's colour flag (APP14).
    const drop = marker === 0xfe || (marker >= 0xe0 && marker <= 0xef
      && !(marker === 0xee) && !(marker === 0xe2 && ascii(seg, 4, 11) === 'ICC_PROFILE'))
    if (marker === 0xda) {
      scan = true
      // Compressed data runs until the next real marker.
      while (end + 1 < b.length && !(b[end] === 0xff && b[end + 1] !== 0x00 && !(b[end + 1] >= 0xd0 && b[end + 1] <= 0xd7))) end++
      kept.push(b.subarray(at, end))
    } else if (!drop) kept.push(seg)
    at = end
  }
  return null // no end marker: cut short
}

const CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  return c >>> 0
})
const crc32 = (b: Uint8Array) => {
  let c = 0xffffffff
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

const PNG_KEEP = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP', 'sBIT', 'pHYs'])

function png(b: Uint8Array): Uint8Array | null {
  const view = new DataView(b.buffer, b.byteOffset, b.length)
  const kept = [b.subarray(0, 8)]
  let at = 8
  let data = false
  while (at + 12 <= b.length) {
    const length = view.getUint32(at)
    const end = at + 12 + length
    if (end > b.length) return null
    const type = ascii(b, at + 4, 4)
    if (crc32(b.subarray(at + 4, end - 4)) !== view.getUint32(end - 4)) return null
    if (at === 8 && (type !== 'IHDR' || length !== 13 || !sizeOk(view.getUint32(at + 8), view.getUint32(at + 12)))) return null
    if (type === 'IDAT') data = true
    if (PNG_KEEP.has(type)) kept.push(b.subarray(at, end))
    if (type === 'IEND') return data ? join(kept) : null
    at = end
  }
  return null
}

export function cleanImage(input: Uint8Array): CleanImage | null {
  if (input.length < 24 || input.length > MAX_BYTES) return null
  if (input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff) {
    const bytes = jpeg(input)
    return bytes && { bytes, mime: 'image/jpeg' }
  }
  if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((v, i) => input[i] === v)) {
    const bytes = png(input)
    return bytes && { bytes, mime: 'image/png' }
  }
  return null
}
