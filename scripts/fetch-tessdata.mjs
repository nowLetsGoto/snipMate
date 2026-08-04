/**
 * 下载 Tesseract 离线 OCR 语言包到 resources/tessdata/。
 * 仅含翻译功能需要的中英文模型（chi_sim + eng），约 30MB。
 *
 * 语言包来自 @tesseract.js-data（4.0 LSTM 模型），与 tesseract.js@5 严格匹配。
 * 幂等：文件已存在则跳过。CI / 其他机器构建前运行一次即可。
 *
 * 用法：node scripts/fetch-tessdata.mjs
 */
import { createWriteStream } from 'node:fs'
import { mkdir, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'

const __dirname = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(__dirname, '..', 'resources', 'tessdata')

/** @tesseract.js-data 的 4.0 模型；与 tesseract.js@5 配套 */
const BASE = 'https://cdn.jsdelivr.net/npm/@tesseract.js-data'
const LANGS = [
  { id: 'chi_sim', rev: '1.0.0', ver: '4.0.0' },
  { id: 'eng', rev: '1.0.0', ver: '4.0.0' }
]

async function exists(p) {
  try {
    await stat(p)
    return true
  } catch {
    return false
  }
}

async function download(url, dest) {
  const res = await fetch(url)
  if (!res.ok || !res.body) {
    throw new Error(`下载失败 ${res.status} ${url}`)
  }
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest))
}

async function main() {
  await mkdir(OUT_DIR, { recursive: true })
  for (const lang of LANGS) {
    const file = `${lang.id}.traineddata.gz`
    const dest = join(OUT_DIR, file)
    if (await exists(dest)) {
      console.log(`✓ 已存在，跳过 ${file}`)
      continue
    }
    const url = `${BASE}/${lang.id}@${lang.rev}/${lang.ver}/${file}`
    console.log(`↓ 下载 ${file} <- ${url}`)
    await download(url, dest)
    console.log(`✓ 完成 ${file}`)
  }
  console.log('tessdata 就绪于', OUT_DIR)
}

main().catch((err) => {
  console.error('fetch-tessdata 失败：', err.message)
  process.exit(1)
})
