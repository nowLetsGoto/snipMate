import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { drawIcon, encodePNG } from './gen-tray-icon.mjs'

if (process.platform !== 'darwin') process.exit(0)

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const output = resolve(root, 'build/SnipMate.icns')
mkdirSync(dirname(output), { recursive: true })

// ICNS is a simple big-endian container of PNG chunks. Keeping this encoder
// in Node avoids relying on iconutil, which is unavailable in some build images.
const entries = [
  ['icp4', 16],
  ['icp5', 32],
  ['ic07', 128],
  ['ic08', 256],
  ['ic09', 512],
  ['ic10', 1024]
]
const chunks = entries.map(([type, size]) => {
  const png = encodePNG(size, size, drawIcon(size))
  const chunk = Buffer.alloc(8 + png.length)
  chunk.write(type, 0, 4, 'ascii')
  chunk.writeUInt32BE(chunk.length, 4)
  png.copy(chunk, 8)
  return chunk
})
const icns = Buffer.alloc(8 + chunks.reduce((total, chunk) => total + chunk.length, 0))
icns.write('icns', 0, 4, 'ascii')
icns.writeUInt32BE(icns.length, 4)
let offset = 8
for (const chunk of chunks) {
  chunk.copy(icns, offset)
  offset += chunk.length
}
writeFileSync(output, icns)
if (!existsSync(output)) throw new Error(`未生成应用图标：${output}`)
console.log('application icon generated at', output)
