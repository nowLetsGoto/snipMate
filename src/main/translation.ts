/**
 * 翻译服务（主进程）：OCR 识别图片文字（本地 Tesseract.js，离线）+ 调用翻译后端。
 *
 * 核心难点：Electron 打包后主进程代码在 app.asar 内运行，
 *   tesseract.js 内部用 new Worker(workerPath) 创建子进程时，
 *   必须传入解包后的真实文件系统绝对路径（asar 虚拟路径对 OS 子进程不可见）。
 *
 * 策略：
 *   1) require.resolve 找到 tesseract.js 实际加载位置
 *   2) 若路径含 .asar/ 则替换为 .asar.unpacked/（Electron 优先加载解包副本）
 *   3) 从该位置拼出 worker 脚本绝对路径，传给 createWorker({ workerPath })
 */
import { existsSync } from 'node:fs'
import { copyFile, mkdir, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { app } from 'electron'
import type { PSM } from 'tesseract.js'
import { BAIDU_TRANSLATE_ENDPOINT } from '../shared/constants'
import { buildBaiduQuery } from '../shared/translation'
import type { AppSettings, TranslationSettings, TranslateResult } from '../shared/types'
import { recognizeMacText } from './native-helper'

/** OCR 语言包 */
const TESS_LANGS = ['chi_sim', 'eng'] as const
const TESS_LANG_STR = TESS_LANGS.join('+')
const OCR_INIT_TIMEOUT_MS = 30_000
const TRANSLATE_TIMEOUT_MS = 15_000
type OcrLanguage = 'zh-Hans' | 'en-US' | 'auto'

type TesseractModule = typeof import('tesseract.js')
type TessWorker = Awaited<ReturnType<TesseractModule['createWorker']>>

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function decodeDataUrl(dataURL: string): Buffer | null {
  const comma = dataURL.indexOf(',')
  if (comma < 0 || !/^data:image\/[\w.+-]+;base64$/i.test(dataURL.slice(0, comma))) return null
  try {
    return Buffer.from(dataURL.slice(comma + 1), 'base64')
  } catch {
    return null
  }
}

/** PNG 头中的物理像素尺寸；未知格式返回 null。 */
function pngSize(data: Buffer): { width: number; height: number } | null {
  if (data.length < 24 || data.readUInt32BE(0) !== 0x89504e47 || data.readUInt32BE(4) !== 0x0d0a1a0a) {
    return null
  }
  return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
}

export function languageForTarget(targetLang: AppSettings['translation']['targetLang']): OcrLanguage {
  if (targetLang === 'en') return 'zh-Hans'
  if (targetLang === 'zh') return 'en-US'
  return 'auto'
}

function tesseractLanguage(language: OcrLanguage): string {
  if (language === 'zh-Hans') return 'chi_sim'
  if (language === 'en-US') return 'eng'
  return TESS_LANG_STR
}

export function pageSegmentationMode(data: Buffer | null): PSM {
  const size = data ? pngSize(data) : null
  if (!size || size.width <= 0 || size.height <= 0) return '3' as PSM
  const ratio = size.width / size.height
  if (ratio >= 3.2 && size.height <= 240) return '7' as PSM
  if (ratio >= 1.6 && size.height <= 900) return '6' as PSM
  return '3' as PSM
}

/** Tesseract 在中文字符之间常插入伪空格，翻译前应恢复自然文本。 */
export function normalizeOcrText(value: string): string {
  const lines = value
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter(Boolean)
  return lines
    .join('\n')
    .replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '$1')
    .replace(/([\u3400-\u9fff])\s+([，。！？：；、）》】”’])/g, '$1$2')
    .replace(/([（《【“‘])\s+([\u3400-\u9fff])/g, '$1$2')
    .trim()
}

// ─── 路径解析 ──────────────────────────────────────────────

/**
 * 将 asar 虚拟路径转为对应的解包真实路径。
 * 例：/foo/app.asar/node_modules/x → /foo/app.asar.unpacked/node_modules/x
 * 若不含 .asar/ 则原样返回。
 */
function asarToUnpacked(p: string): string {
  const idx = p.indexOf('.asar' + __separator)
  return idx >= 0 ? p.slice(0, idx + 5) + '.unpacked' + p.slice(idx + 5) : p
}
const __separator = __dirname.includes('/') ? '/' : '\\'

/**
 * 解析 tesseract.js 的 worker 脚本路径，返回绝对文件系统路径。
 *
 * 关键约束（打包后）：
 *   - OCR 子进程（worker_threads / DOM Worker）只能加载**真实磁盘文件**，
 *     不能加载 app.asar 内部的虚拟路径，否则会抛
 *     "Only absolute URLs are supported" 或 "MODULE_NOT_FOUND"。
 *     因此这里只接受 app.asar.unpacked 下的真实文件。
 *   - Node worker_threads 接收绝对路径字符串；file:// 字符串会被当成普通文件名。
 */
function resolveWorkerPath(): string {
  const rel = join('node_modules', 'tesseract.js', 'src', 'worker-script', 'node', 'index.js')
  const candidates: string[] = []

  // 1) 打包态首选：app.asar.unpacked（resourcesPath 下，必然是真实文件）
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'app.asar.unpacked', rel))
  }

  // 2) 由 app.getAppPath() 推导 unpacked（app.asar → app.asar.unpacked）
  try {
    const appPath = app.getAppPath()
    if (appPath) {
      const unpacked = appPath.replace(/app\.asar$/, 'app.asar.unpacked')
      candidates.push(join(unpacked, rel))
    }
  } catch {
    /* app.getAppPath 在极少数上下文可能不可用，忽略 */
  }

  // 3) require.resolve 兜底（自动处理 pnpm 实体路径与 asar/unpacked）
  try {
    candidates.push(
      asarToUnpacked(require.resolve('tesseract.js/src/worker-script/node/index.js'))
    )
  } catch {
    /* ignore */
  }

  // 4) 开发态相对 __dirname 回退
  candidates.push(join(__dirname, '..', '..', rel))

  for (const c of candidates) {
    // 必须指向真实文件，且不能是 app.asar 虚拟路径
    if (existsSync(c) && !c.includes('.asar' + __separator)) {
      // worker_threads 在 Node 主进程里接收的是**绝对路径字符串**或 URL 对象；
      // 传 "file://..." 字符串反而会被当成文件名而报错（"Wrap file:// URLs with new URL()"）。
      console.log('[SnipMate] OCR workerPath =', c)
      return c
    }
  }

  throw new Error(
    '[SnipMate] 无法定位 tesseract.js worker 脚本（需要真实已解包文件）。\n' +
    '请确认 electron-builder.yml 的 asarUnpack 已包含 tesseract.js 与 tesseract.js-core。'
  )
}

/**
 * 计算 tessdata 目录（打包资源 → 开发态 → 回退）
 */
function resolveTessdataDir(): string {
  const candidates: string[] = []
  if (process.resourcesPath) {
    candidates.push(join(process.resourcesPath, 'resources', 'tessdata'))
  }
  try {
    const appPath = app.getAppPath()
    if (appPath) candidates.push(join(appPath, 'resources', 'tessdata'))
  } catch {
    /* app.getAppPath 在单测或极少数启动阶段可能不可用，继续走开发态路径 */
  }
  candidates.push(join(__dirname, '..', '..', 'resources', 'tessdata'))

  for (const c of candidates) {
    if (existsSync(c)) return c
  }
  return candidates[candidates.length - 1]
}

/**
 * 确保 userData/tessdata 下存在 Tesseract 只读缓存。
 *
 * Tesseract 固定从 cachePath 读取 `${lang}.traineddata`，随后会检查 gzip magic
 * 并在内存中解压。因此这里保留压缩内容，只把目标文件名改为 .traineddata：
 * 既绕开 Electron 把本地 langPath 误当 URL 的问题，也不增加磁盘占用。
 */
async function ensureTessData(): Promise<string> {
  const bundled = resolveTessdataDir()
  const dest = join(app.getPath('userData'), 'tessdata')
  await mkdir(dest, { recursive: true })

  for (const lang of TESS_LANGS) {
    const gz = join(bundled, `${lang}.traineddata.gz`)
    const out = join(dest, `${lang}.traineddata`)
    if (!existsSync(gz)) {
      throw new Error(`OCR 语言包缺失：${gz}\n请先运行 "pnpm fetch:tessdata" 下载语言包。`)
    }

    // 只复用与随包资源大小一致的缓存。大小不一致通常意味着上次复制被中断，
    // 或者用户升级后语言包版本变化，需要从可信的 bundled 文件重新原子替换。
    try {
      const [sourceStat, cacheStat] = await Promise.all([stat(gz), stat(out)])
      if (sourceStat.size === cacheStat.size) continue
    } catch {
      // 缓存不存在或无法 stat 时，走下面的原子复制路径。
    }

    // 原子落盘：应用在首次复制中途退出时，不会留下会被误判为有效缓存的残缺文件。
    const temp = `${out}.${process.pid}.tmp`
    try {
      await copyFile(gz, temp)
      // Windows 上 rename 不能总是覆盖已有目标；目标是可重建的本地缓存，
      // 且 temp 已经完整写入，因此即使进程此刻退出，下次启动仍会重新复制。
      await unlink(out).catch(() => undefined)
      await rename(temp, out)
    } catch (e) {
      await unlink(temp).catch(() => undefined)
      throw e
    }
  }
  return dest
}

// ─── TranslationService ─────────────────────────────────────

function fail(source: string, error: string, to: string): TranslateResult {
  return { source, target: '', from: '', to, error }
}

export class TranslationService {
  private worker: TessWorker | null = null
  private initPromise: Promise<TessWorker> | null = null
  private busy: Promise<TranslateResult> = Promise.resolve({ source: '', target: '', from: '', to: '', error: '' })

  constructor(private readonly getSettings: () => AppSettings) {}

  /** 懒初始化 Tesseract worker（单例 + 串行化） */
  private ensureWorker(): Promise<TessWorker> {
    if (this.worker) return Promise.resolve(this.worker)

    if (!this.initPromise) {
      this.initPromise = (async (): Promise<TessWorker> => {
        const cachePath = await ensureTessData()
        const workerPath = resolveWorkerPath()
        // 动态加载避免应用启动时同步解析 Tesseract 及其依赖，截图热路径不承担 OCR 成本。
        const { createWorker } = await import('tesseract.js')

        console.log('[SnipMate] 初始化 OCR worker:', { cachePath, workerPath })

        let initialized = false
        let rejectWorkerError!: (reason: Error) => void
        const workerError = new Promise<never>((_resolve, reject) => {
          rejectWorkerError = reject
        })
        let timeoutId: ReturnType<typeof setTimeout> | undefined
        const timeout = new Promise<never>((_resolve, reject) => {
          timeoutId = setTimeout(() => {
            reject(new Error(`OCR 初始化超时（${OCR_INIT_TIMEOUT_MS / 1000} 秒）`))
          }, OCR_INIT_TIMEOUT_MS)
        })

        const createPromise = createWorker(TESS_LANG_STR, 1, {
          workerPath,
          cachePath,
          cacheMethod: 'readOnly',
          errorHandler: (e: unknown) => {
            const error = new Error(errMsg(e))
            console.error('[SnipMate] OCR worker 错误:', error)
            if (!initialized) rejectWorkerError(error)
          }
        })

        try {
          this.worker = await Promise.race([createPromise, workerError, timeout])
          initialized = true
          return this.worker
        } finally {
          if (timeoutId) clearTimeout(timeoutId)
        }
      })().catch((e) => {
        this.initPromise = null
        throw e
      })
    }
    return this.initPromise
  }

  async translateImage(dataURL: string): Promise<TranslateResult> {
    const run = this.busy.then(() => this.doTranslate(dataURL))
    this.busy = run.catch(() => ({ source: '', target: '', from: '', to: '', error: '' }))
    return run
  }

  private async doTranslate(dataURL: string): Promise<TranslateResult> {
    const settings = this.getSettings().translation
    const targetLang = settings.targetLang ?? 'zh'
    const ocrLanguage = languageForTarget(targetLang)
    const imageBuffer = decodeDataUrl(dataURL)

    // 1) OCR
    let source: string
    try {
      // macOS Vision 对中文 UI 文本的字形和抗锯齿处理明显优于通用 OCR，
      // 且只传入当前源语言，避免中英文模型互相竞争。旧版 helper 或其他平台
      // 返回 null 时继续使用 Tesseract，不改变跨平台能力。
      const nativeSource = process.platform === 'darwin' && imageBuffer
        ? await recognizeMacText(imageBuffer, ocrLanguage)
        : null
      const normalizedNativeSource = nativeSource === null ? '' : normalizeOcrText(nativeSource)
      if (normalizedNativeSource) {
        source = normalizedNativeSource
      } else {
        const worker = await this.ensureWorker()
        if (typeof worker.reinitialize === 'function') {
          await worker.reinitialize(tesseractLanguage(ocrLanguage), 1)
        }
        if (typeof worker.setParameters === 'function') {
          await worker.setParameters({
            tessedit_pageseg_mode: pageSegmentationMode(imageBuffer),
            preserve_interword_spaces: '0',
            user_defined_dpi: '300'
          })
        }
        const { data } = await worker.recognize(dataURL)
        source = normalizeOcrText(data.text ?? '')
      }
    } catch (e) {
      return fail('', `OCR 失败：${errMsg(e)}`, targetLang)
    }

    if (!source) {
      return { source: '', target: '', from: '', to: targetLang, error: '未在图片中识别到文字' }
    }

    // 2) 翻译
    return this.translateText(source, { ...settings, targetLang })
  }

  private async translateText(text: string, settings: TranslationSettings): Promise<TranslateResult> {
    const { appId, appKey } = settings.baidu
    const to = settings.targetLang ?? 'zh'

    if (!appId || !appKey) {
      return { source: text, target: '', from: '', to, error: 'NO_BAIDU_KEY' }
    }

    const params = buildBaiduQuery(text, settings)

    try {
      const res = await fetch(BAIDU_TRANSLATE_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body: params,
        signal: AbortSignal.timeout(TRANSLATE_TIMEOUT_MS)
      })
      if (!res.ok) {
        const status = `${res.status}${res.statusText ? ` ${res.statusText}` : ''}`
        throw new Error(`HTTP ${status}`)
      }

      const json = (await res.json()) as {
        error_code?: string | number
        error_msg?: string
        from?: string
        trans_result?: { src: string; dst: string }[]
      }

      if (json.error_code) {
        return { source: text, target: '', from: '', to, error: `百度翻译错误 ${json.error_code}：${json.error_msg ?? ''}` }
      }

      const target = (json.trans_result ?? []).map((t) => t.dst).join('\n')
      if (!target) {
        return { source: text, target: '', from: json.from ?? '', to, error: '百度翻译未返回译文' }
      }
      return { source: text, target, from: json.from ?? '', to, error: '' }
    } catch (e) {
      return { source: text, target: '', from: '', to, error: `翻译请求失败：${errMsg(e)}` }
    }
  }

  dispose(): void {
    void this.worker?.terminate()
    this.worker = null
    this.initPromise = null
  }
}
