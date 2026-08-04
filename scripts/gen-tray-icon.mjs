/**
 * 生成托盘图标 resources/tray.png（32×32 RGBA PNG，透明背景皮卡丘头像）。
 * 纯 Node 实现（zlib + 手工 PNG 编码），无第三方依赖。
 * 用法：node scripts/gen-tray-icon.mjs
 */
import { deflateSync } from 'node:zlib'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(__dirname, '..', 'resources')

// ---------- CRC32 ----------
const CRC_TABLE = new Int32Array(256)
for (let n = 0; n < 256; n++) {
  let c = n
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
  CRC_TABLE[n] = c
}
function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

function encodePNG(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // color type RGBA
  const raw = Buffer.alloc((width * 4 + 1) * height)
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0 // filter: none
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4)
  }
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0))
  ])
}

function inEllipse(x, y, cx, cy, rx, ry) {
  const dx = (x - cx) / rx
  const dy = (y - cy) / ry
  return dx * dx + dy * dy <= 1
}

function inPolygon(x, y, points) {
  let inside = false
  for (let i = 0, j = points.length - 2; i < points.length; i += 2) {
    const xi = points[i]
    const yi = points[i + 1]
    const xj = points[j]
    const yj = points[j + 1]
    const crosses = yi > y !== yj > y
    if (crosses && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
    j = i
  }
  return inside
}

function nearSegment(x, y, ax, ay, bx, by, width) {
  const dx = bx - ax
  const dy = by - ay
  const lengthSquared = dx * dx + dy * dy
  const t = lengthSquared === 0
    ? 0
    : Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / lengthSquared))
  const px = ax + t * dx
  const py = ay + t * dy
  return (x - px) ** 2 + (y - py) ** 2 <= (width / 2) ** 2
}

function drawIcon(size) {
  const rgba = Buffer.alloc(size * size * 4)
  const s = size / 32
  const put = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return
    const i = (y * size + x) * 4
    rgba[i] = r
    rgba[i + 1] = g
    rgba[i + 2] = b
    rgba[i + 3] = a
  }
  const paint = (predicate, color) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        if (predicate(x / s + 0.5 / s, y / s + 0.5 / s)) put(x, y, ...color)
      }
    }
  }

  const yellow = [255, 203, 5, 255]
  const black = [45, 35, 29, 255]
  const red = [226, 65, 58, 255]
  const white = [255, 255, 255, 255]

  // 尾巴和耳朵置于脸部后方，保证 18 DIP 菜单栏尺寸下仍能认出皮卡丘。
  paint((x, y) => inPolygon(x, y, [25, 16, 30, 13, 29, 18, 32, 20, 26, 21]), yellow)
  paint((x, y) => inPolygon(x, y, [10, 11, 4, 1, 5, 14]), yellow)
  paint((x, y) => inPolygon(x, y, [22, 10, 28, 1, 27, 14]), yellow)
  paint((x, y) => inPolygon(x, y, [4, 1, 7, 3, 6, 6]), black)
  paint((x, y) => inPolygon(x, y, [28, 1, 25, 3, 26, 6]), black)

  // 圆脸主体。
  paint((x, y) => inEllipse(x, y, 16, 17, 12.2, 12.1), yellow)

  // 眼睛、脸颊和鼻子。
  paint((x, y) => inEllipse(x, y, 11.2, 15.5, 1.35, 2.1), black)
  paint((x, y) => inEllipse(x, y, 20.8, 15.5, 1.35, 2.1), black)
  paint((x, y) => inEllipse(x, y, 11.65, 14.7, 0.42, 0.55), white)
  paint((x, y) => inEllipse(x, y, 21.25, 14.7, 0.42, 0.55), white)
  paint((x, y) => inEllipse(x, y, 7.1, 20.8, 2.35, 1.9), red)
  paint((x, y) => inEllipse(x, y, 24.9, 20.8, 2.35, 1.9), red)
  paint((x, y) => inEllipse(x, y, 16, 18.5, 0.55, 0.42), black)

  // 小嘴，用两段圆角线表现微笑。
  paint((x, y) => nearSegment(x, y, 16, 19.2, 14.3, 20.3, 0.85), black)
  paint((x, y) => nearSegment(x, y, 16, 19.2, 17.7, 20.3, 0.85), black)

  return rgba
}

mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(join(OUT_DIR, 'tray.png'), encodePNG(32, 32, drawIcon(32)))
writeFileSync(join(OUT_DIR, 'tray@2x.png'), encodePNG(64, 64, drawIcon(64)))
console.log('tray icons generated at', OUT_DIR)

export { drawIcon, encodePNG }
