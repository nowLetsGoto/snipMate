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
import type { CaptureFrame, DisplayInfo, PermissionState } from '../shared/types'
import { captureMacDisplay, captureMacDisplayBelowWindow } from './native-helper'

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

export class CaptureService {
  private readonly nativeMacCapture: boolean
  /**
   * 同显示器同一时刻只允许一份全分辨率捕获。
   * ESC 作废一轮会话时 Electron 并不能中断已进入系统的 getSources，
   * 下一轮 F1 复用这份在途 Promise，避免两份高分辨率 PNG 同时编码。
   */
  private readonly inFlightByDisplay = new Map<number, Promise<CaptureFrame>>()

  constructor(options: { nativeMacCapture?: boolean } = {}) {
    this.nativeMacCapture = options.nativeMacCapture ?? process.platform === 'darwin'
  }

  /** 屏幕录制权限状态（非 macOS 视为 granted） */
  checkPermission(): PermissionState {
    if (process.platform !== 'darwin') return 'granted'
    return systemPreferences.getMediaAccessStatus('screen') as PermissionState
  }

  /** 按显示器 id 截一帧全屏（物理像素） */
  grabDisplay(displayId: number): Promise<CaptureFrame> {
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
   * 不支持的平台返回 null，由调用方走兼容降级路径。
   */
  grabDisplayBelowWindow(displayId: number, nativeWindowHandle: Buffer): CaptureFrame | null {
    if (!this.nativeMacCapture || process.platform !== 'darwin') return null
    const display =
      screen.getAllDisplays().find((item) => item.id === displayId) ?? screen.getPrimaryDisplay()
    const startedAt = performance.now()
    const nativePng = captureMacDisplayBelowWindow(display.id, nativeWindowHandle)
    if (!nativePng) return null
    try {
      return this.frameFromPng(display, nativePng, startedAt, 'coregraphics-below-window')
    } catch (error) {
      // 输出尺寸不匹配时不能把错误帧交给拼接器；交回 IPC 走现有的透明窗兜底。
      console.warn('[capture] macOS 窗口下方捕获失败，回退兼容路径：', error)
      return null
    }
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
    if (this.nativeMacCapture && process.platform === 'darwin') {
      try {
        return await this.grabNativeMac(display)
      } catch (error) {
        console.warn('[capture] macOS 原生捕获失败，回退 desktopCapturer：', error)
      }
    }
    return this.grabWithDesktopCapturer(display)
  }

  /**
   * macOS 主进程内 CoreGraphics 直接编码 PNG，避免子进程和 NativeImage.toDataURL() 二次编码；
   * 无法加载原生模块时回退到 screencapture。Electron 的主屏与 screencapture -D 1 对齐，其余屏幕沿 getAllDisplays 顺序编号。
   * PNG IHDR 尺寸必须与目标显示器物理像素一致，否则抛出并走 Electron 兜底。
   */
  private async grabNativeMac(display: Display): Promise<CaptureFrame> {
    const startedAt = performance.now()
    const nativePng = captureMacDisplay(display.id)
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
    const captureStartedAt = performance.now()
    const thumbnailSize = {
      width: Math.round(display.bounds.width * display.scaleFactor),
      height: Math.round(display.bounds.height * display.scaleFactor)
    }
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize
    })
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
}
