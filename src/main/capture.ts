/**
 * CaptureService：macOS 原生 CoreGraphics 优先，screencapture / desktopCapturer 兜底，
 * 以及 macOS 屏幕录制权限检测。
 * 帧为物理像素尺寸（thumbnailSize = display.size × scaleFactor）。
 */
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { desktopCapturer, screen, systemPreferences } from 'electron'
import type { Display } from 'electron'
import type { CaptureFrame, DisplayInfo, PermissionState, Rect } from '../shared/types'
import {
  canCaptureMacDisplayBelowWindow,
  canCaptureMacRegionBelowWindow,
  captureMacDisplay,
  captureMacDisplayBelowWindow,
  captureMacRegionBelowWindow
} from './native-helper'

function toDisplayInfo(display: Display): DisplayInfo {
  return {
    id: display.id,
    bounds: {
      x: display.bounds.x,
      y: display.bounds.y,
      width: display.bounds.width,
      height: display.bounds.height
    },
    scaleFactor: display.scaleFactor
  }
}

/** 只读 PNG 签名 + IHDR 宽高，不解码像素。 */
function pngSize(buffer: Buffer): { width: number; height: number } {
  if (
    buffer.length < 24 ||
    buffer[0] !== 0x89 ||
    buffer.subarray(1, 4).toString('ascii') !== 'PNG'
  ) {
    throw new Error('原生截屏未返回有效 PNG')
  }
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

interface CaptureWorkRequest {
  kind: 'below-window' | 'region-below-window' | 'display'
  display: Display
  nativeWindowHandle?: Buffer
  regionPhysical?: Rect
  signal?: AbortSignal
  resolve: (result: CaptureAttemptResult) => void
  settled: boolean
  onAbort?: () => void
}

interface CaptureWorkLane {
  running: CaptureWorkRequest | null
  pending: CaptureWorkRequest | null
}

export type CaptureAttemptResult =
  | { status: 'captured'; frame: CaptureFrame; cropped?: true }
  | { status: 'unavailable' }
  | { status: 'cancelled' }

const CAPTURE_UNAVAILABLE: CaptureAttemptResult = { status: 'unavailable' }
const CAPTURE_CANCELLED: CaptureAttemptResult = { status: 'cancelled' }
const CAPTURE_SHUTDOWN_ERROR = '截图服务正在退出'

export class CaptureService {
  private readonly nativeMacCapture: boolean
  /**
   * 同显示器同一时刻只允许一份全分辨率捕获。
   * ESC 作废一轮会话时 Electron 并不能中断已进入系统的 getSources，
   * 下一轮 F1 复用这份在途 Promise，避免两份高分辨率 PNG 同时编码。
   */
  private readonly inFlightByDisplay = new Map<number, Promise<CaptureFrame>>()
  /**
   * WindowServer 是进程级共享资源，且捕获进入 CoreGraphics 后无法强制取消。
   * 全进程因此只运行一份会话抓屏（含 below-window 与兼容兜底），
   * 等待槽只保留最新请求，避免快速 F1 / Esc / 跨屏把 WindowServer 塞满。
   */
  private readonly captureWorkLane: CaptureWorkLane = {
    running: null,
    pending: null
  }
  /** app 退出必须等 native async work 真正完成，不能只等已取消的 JS promise。 */
  private readonly captureIdleWaiters = new Set<() => void>()
  /** 一旦进入退出屏障便永久停止接收新抓屏，封闭 idle 检查后的重新入队竞态。 */
  private shuttingDown = false

  constructor(options: { nativeMacCapture?: boolean } = {}) {
    this.nativeMacCapture = options.nativeMacCapture ?? process.platform === 'darwin'
  }

  /** 屏幕录制权限状态（非 macOS 视为 granted） */
  checkPermission(): PermissionState {
    if (process.platform !== 'darwin') return 'granted'
    return systemPreferences.getMediaAccessStatus('screen') as PermissionState
  }

  hasActiveCaptureWork(): boolean {
    return (
      this.captureWorkLane.running !== null ||
      this.captureWorkLane.pending !== null ||
      this.inFlightByDisplay.size > 0
    )
  }

  waitForCaptureIdle(): Promise<void> {
    if (!this.hasActiveCaptureWork()) return Promise.resolve()
    return new Promise((resolve) => {
      this.captureIdleWaiters.add(resolve)
    })
  }

  isShuttingDown(): boolean {
    return this.shuttingDown
  }

  /**
   * 原子关闭抓屏入口并返回真正的 native idle 屏障。
   * 正在执行的 CoreGraphics 调用不能强制取消，但其 JS 结果立即作废；等待槽直接清空，
   * 此后所有入口均拒绝新工作，因此 idle 一旦成立就不会再次反弹。
   */
  beginShutdown(): Promise<void> {
    if (!this.shuttingDown) {
      this.shuttingDown = true
      const lane = this.captureWorkLane
      const pending = lane.pending
      lane.pending = null
      if (pending) this.settleCaptureWork(pending, CAPTURE_CANCELLED)
      if (lane.running) this.settleCaptureWork(lane.running, CAPTURE_CANCELLED)
      this.resolveCaptureIdleWaiters()
    }
    return this.waitForCaptureIdle()
  }

  /** 能否在保持定位层可见的同时抓取其下方真实屏幕。 */
  supportsCaptureBelowWindow(): boolean {
    return this.nativeMacCapture && process.platform === 'darwin' && canCaptureMacDisplayBelowWindow()
  }

  /** 按显示器 id 截一帧全屏（物理像素） */
  grabDisplay(displayId: number): Promise<CaptureFrame> {
    if (this.shuttingDown) return Promise.reject(new Error(CAPTURE_SHUTDOWN_ERROR))
    const display =
      screen.getAllDisplays().find((d) => d.id === displayId) ?? screen.getPrimaryDisplay()
    const existing = this.inFlightByDisplay.get(display.id)
    if (existing) return existing

    const capture = this.grabForDisplay(display)
    this.inFlightByDisplay.set(display.id, capture)
    const clear = (): void => {
      if (this.inFlightByDisplay.get(display.id) === capture) {
        this.inFlightByDisplay.delete(display.id)
      }
      this.resolveCaptureIdleWaiters()
    }
    // then 的成功/失败分支都消化回调结果，不生成额外的 unhandled rejection。
    void capture.then(clear, clear)
    return capture
  }

  /**
   * macOS 专用：截取位于 Electron 全屏遮罩窗之下的内容。
   *
   * 常规滚动采样不能再通过把整个遮罩窗调为透明来避开自身 UI：这会令
   * 选区与右侧预览每隔一帧闪烁。原生 helper 能定位 BrowserWindow 的
   * NSView，并用 CGWindowList 直接从该窗口下方取图。没有新版 helper 或
   * 不支持的平台返回 unavailable，由调用方走兼容降级路径。
   */
  async grabDisplayBelowWindow(
    displayId: number,
    nativeWindowHandle: Buffer,
    signal?: AbortSignal
  ): Promise<CaptureAttemptResult> {
    if (!this.nativeMacCapture || process.platform !== 'darwin') {
      return CAPTURE_UNAVAILABLE
    }
    return this.enqueueCaptureWork('below-window', displayId, signal, nativeWindowHandle)
  }

  /** 仅对选区做原生 PNG 编码；旧 addon 或尺寸不匹配由上层回退干净全屏帧。 */
  grabRegionBelowWindow(
    displayId: number,
    nativeWindowHandle: Buffer,
    regionPhysical: Rect,
    signal?: AbortSignal
  ): Promise<CaptureAttemptResult> {
    if (
      !this.nativeMacCapture ||
      process.platform !== 'darwin' ||
      !canCaptureMacRegionBelowWindow()
    ) {
      return Promise.resolve(CAPTURE_UNAVAILABLE)
    }
    return this.enqueueCaptureWork('region-below-window', displayId, signal, nativeWindowHandle, regionPhysical)
  }

  /** 会话兼容抓屏也必须进入同一全局通道，不能绕过单飞。 */
  grabDisplayForSession(
    displayId: number,
    signal?: AbortSignal
  ): Promise<CaptureAttemptResult> {
    return this.enqueueCaptureWork('display', displayId, signal)
  }

  /** 逐屏截取所有显示器的全屏帧 */
  async grabAllDisplays(): Promise<CaptureFrame[]> {
    const displays = screen.getAllDisplays()
    const frames: CaptureFrame[] = []
    for (const display of displays) {
      frames.push(await this.grabDisplay(display.id))
    }
    return frames
  }

  /** 仅截取光标所在显示器（单次 getSources，避免逐屏捕获的 O(N²) 开销） */
  async grabCursorDisplay(): Promise<CaptureFrame> {
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    return this.grabDisplay(display.id)
  }

  private async grabForDisplay(display: Display): Promise<CaptureFrame> {
    this.assertCaptureEnabled()
    if (this.nativeMacCapture && process.platform === 'darwin') {
      try {
        return await this.grabNativeMac(display)
      } catch (error) {
        if (this.shuttingDown) throw error
        console.warn('[capture] macOS 原生捕获失败，回退 desktopCapturer：', error)
      }
    }
    this.assertCaptureEnabled()
    return this.grabWithDesktopCapturer(display)
  }

  private enqueueCaptureWork(
    kind: CaptureWorkRequest['kind'],
    displayId: number,
    signal?: AbortSignal,
    nativeWindowHandle?: Buffer,
    regionPhysical?: Rect
  ): Promise<CaptureAttemptResult> {
    if (this.shuttingDown || signal?.aborted) return Promise.resolve(CAPTURE_CANCELLED)
    const display =
      screen.getAllDisplays().find((item) => item.id === displayId) ?? screen.getPrimaryDisplay()

    return new Promise<CaptureAttemptResult>((resolve) => {
      const request: CaptureWorkRequest = {
        kind,
        display,
        nativeWindowHandle,
        regionPhysical,
        signal,
        resolve,
        settled: false
      }
      const lane = this.captureWorkLane
      request.onAbort = (): void => {
        if (lane.pending === request) lane.pending = null
        this.settleCaptureWork(request, CAPTURE_CANCELLED)
      }
      signal?.addEventListener('abort', request.onAbort, { once: true })

      if (!lane.running) {
        this.startCaptureWork(request)
        return
      }
      const superseded = lane.pending
      lane.pending = request
      if (superseded) this.settleCaptureWork(superseded, CAPTURE_CANCELLED)
    })
  }

  private startCaptureWork(request: CaptureWorkRequest): void {
    this.captureWorkLane.running = request
    void this.runCaptureWork(request)
  }

  private async runCaptureWork(request: CaptureWorkRequest): Promise<void> {
    let result = CAPTURE_UNAVAILABLE
    try {
      if (!this.shuttingDown && !request.settled && !request.signal?.aborted) {
        if (request.kind === 'display') {
          const frame = await this.grabDisplay(request.display.id)
          if (!this.shuttingDown && !request.settled && !request.signal?.aborted) {
            result = { status: 'captured', frame }
          }
        } else if (request.kind === 'region-below-window') {
          const region = request.regionPhysical!
          const scale = request.display.scaleFactor
          const bounds = request.display.bounds
          const nativePng = await captureMacRegionBelowWindow(
            request.display.id,
            request.nativeWindowHandle!,
            {
              x: bounds.x + region.x / scale,
              y: bounds.y + region.y / scale,
              width: region.width / scale,
              height: region.height / scale
            }
          )
          // 原生任务不可中断；取消后不做同步 Base64 转换。
          if (!this.shuttingDown && !request.settled && !request.signal?.aborted && nativePng) {
            const size = pngSize(nativePng)
            if (size.width !== region.width || size.height !== region.height) {
              throw new Error(
                `选区映射尺寸不匹配：期望 ${region.width}x${region.height}，实际 ${size.width}x${size.height}`
              )
            }
            result = {
              status: 'captured',
              cropped: true,
              frame: {
                displayId: request.display.id,
                dataURL: `data:image/png;base64,${nativePng.toString('base64')}`,
                display: toDisplayInfo(request.display),
                capturedAt: Date.now()
              }
            }
          }
        } else {
          const startedAt = performance.now()
          const nativePng = await captureMacDisplayBelowWindow(
            request.display.id,
            request.nativeWindowHandle!
          )

          // CoreGraphics 本身不可取消。会话失效后直接丢弃原始 PNG，
          // 尤其不要再做全屏 Buffer -> Base64 的同步转换。
          if (
            !this.shuttingDown &&
            !request.settled &&
            !request.signal?.aborted &&
            nativePng
          ) {
            result = {
              status: 'captured',
              frame: this.frameFromPng(
                request.display,
                nativePng,
                startedAt,
                'coregraphics-below-window'
              )
            }
          }
        }
      }
    } catch (error) {
      if (!request.settled && !request.signal?.aborted) {
        console.warn(
          request.kind === 'below-window'
            ? '[capture] macOS 窗口下方捕获失败，回退兼容路径:'
            : request.kind === 'region-below-window'
              ? '[capture] macOS 选区捕获尺寸不符，回退全屏路径:'
              : '[capture] 兼容捕获失败:',
          error
        )
      }
    } finally {
      this.settleCaptureWork(request, result)
      const lane = this.captureWorkLane
      lane.running = null

      const next = lane.pending
      lane.pending = null
      if (!this.shuttingDown && next && !next.settled && !next.signal?.aborted) {
        this.startCaptureWork(next)
      } else if (next) {
        this.settleCaptureWork(next, CAPTURE_CANCELLED)
      }
      this.resolveCaptureIdleWaiters()
    }
  }

  private settleCaptureWork(
    request: CaptureWorkRequest,
    result: CaptureAttemptResult
  ): void {
    if (request.settled) return
    request.settled = true
    if (request.onAbort) request.signal?.removeEventListener('abort', request.onAbort)
    request.resolve(result)
  }

  private resolveCaptureIdleWaiters(): void {
    if (this.hasActiveCaptureWork()) return
    for (const resolve of this.captureIdleWaiters) resolve()
    this.captureIdleWaiters.clear()
  }

  /**
   * macOS 原生 worker 内用 CoreGraphics 编码 PNG，避免阻塞 Electron 主事件循环；
   * 无法加载原生模块时回退到 screencapture。Electron 的主屏与 screencapture -D 1 对齐，其余屏幕沿 getAllDisplays 顺序编号。
   * PNG IHDR 尺寸必须与目标显示器物理像素一致，否则抛出并走 Electron 兜底。
   */
  private async grabNativeMac(display: Display): Promise<CaptureFrame> {
    const startedAt = performance.now()
    const nativePng = await captureMacDisplay(display.id)
    this.assertCaptureEnabled()
    if (nativePng) {
      return this.frameFromPng(display, nativePng, startedAt, 'coregraphics')
    }

    const displays = screen.getAllDisplays()
    const primary = screen.getPrimaryDisplay()
    const ordered = [primary, ...displays.filter((item) => item.id !== primary.id)]
    const displayIndex = ordered.findIndex((item) => item.id === display.id)
    if (displayIndex < 0) throw new Error(`未找到显示器 ${display.id} 的原生编号`)

    const filePath = join(tmpdir(), `snipmate-capture-${process.pid}-${randomUUID()}.png`)
    try {
      await new Promise<void>((resolve, reject) => {
        execFile(
          '/usr/sbin/screencapture',
          ['-x', '-D', String(displayIndex + 1), filePath],
          { timeout: 3000, killSignal: 'SIGKILL', windowsHide: true },
          (error) => (error ? reject(error) : resolve())
        )
      })
      const png = await readFile(filePath)
      return this.frameFromPng(display, png, startedAt, 'screencapture')
    } finally {
      await unlink(filePath).catch(() => undefined)
    }
  }

  private frameFromPng(
    display: Display,
    png: Buffer,
    startedAt: number,
    backend: 'coregraphics' | 'coregraphics-below-window' | 'screencapture'
  ): CaptureFrame {
    const capturedAt = performance.now()
    const expectedWidth = Math.round(display.bounds.width * display.scaleFactor)
    const expectedHeight = Math.round(display.bounds.height * display.scaleFactor)
    const size = pngSize(png)
    if (size.width !== expectedWidth || size.height !== expectedHeight) {
      throw new Error(
        `显示器映射尺寸不匹配：期望 ${expectedWidth}x${expectedHeight}，实际 ${size.width}x${size.height}`
      )
    }
    const dataURL = `data:image/png;base64,${png.toString('base64')}`
    const encodedAt = performance.now()
    if (process.env['SNIPMATE_CAPTURE_PERF'] === '1') {
      console.info(
        `[capture:perf] display=${display.id} native=${backend} ` +
          `capture=${(capturedAt - startedAt).toFixed(1)}ms ` +
          `base64=${(encodedAt - capturedAt).toFixed(1)}ms total=${(encodedAt - startedAt).toFixed(1)}ms`
      )
    }
    return {
      displayId: display.id,
      dataURL,
      display: toDisplayInfo(display),
      capturedAt: Date.now()
    }
  }

  private async grabWithDesktopCapturer(display: Display): Promise<CaptureFrame> {
    this.assertCaptureEnabled()
    const captureStartedAt = performance.now()
    const thumbnailSize = {
      width: Math.round(display.bounds.width * display.scaleFactor),
      height: Math.round(display.bounds.height * display.scaleFactor)
    }
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize
    })
    this.assertCaptureEnabled()
    const sourcesReadyAt = performance.now()
    // display_id 匹配优先；部分平台 display_id 为空时按显示器顺序兜底
    const displays = screen.getAllDisplays()
    const index = displays.findIndex((d) => d.id === display.id)
    const source =
      sources.find((s) => s.display_id === String(display.id)) ??
      sources[index >= 0 && index < sources.length ? index : 0]
    if (!source) {
      throw new Error(`无法获取显示器 ${display.id} 的屏幕源（请检查屏幕录制权限）`)
    }
    const dataURL = source.thumbnail.toDataURL()
    const encodedAt = performance.now()
    if (process.env['SNIPMATE_CAPTURE_PERF'] === '1') {
      console.info(
        `[capture:perf] display=${display.id} sources=${(sourcesReadyAt - captureStartedAt).toFixed(1)}ms ` +
          `png=${(encodedAt - sourcesReadyAt).toFixed(1)}ms total=${(encodedAt - captureStartedAt).toFixed(1)}ms`
      )
    }
    return {
      displayId: display.id,
      dataURL,
      display: toDisplayInfo(display),
      capturedAt: Date.now()
    }
  }

  private assertCaptureEnabled(): void {
    if (this.shuttingDown) throw new Error(CAPTURE_SHUTDOWN_ERROR)
  }
}
