/**
 * 窗口探测服务（副作用层）：CoreGraphics 原生调用、平台分支、execFile 兜底、超时、预热。
 * 纯解析/换算逻辑一律下沉到 window-detect-utils.ts。
 * 硬约定：listWindows() 永不 reject、永不抛出，任何异常路径一律返回 []。
 */
import { execFile } from 'node:child_process'
import { app, screen, systemPreferences } from 'electron'
import type { Display } from 'electron'
import type { Rect } from '../shared/types'
import {
  WINDOW_DETECT_MAX_BUFFER,
  WINDOW_DETECT_TIMEOUT_MS
} from '../shared/constants'
import { MAC_LIST_WINDOWS_JXA, WIN_LIST_WINDOWS_PS } from './scripts/window-scripts'
import {
  normalizeToDisplay,
  parseDetectorOutput,
  resolveCoordSpace,
  scaleWindows
} from './window-detect-utils'
import type { RawWindow } from './window-detect-utils'
import { hasMacNativeAddon, listMacWindows } from './native-helper'

export interface WindowDetectorOptions {
  /** 默认 WINDOW_DETECT_TIMEOUT_MS */
  timeoutMs?: number
  /** 默认 [app.getName(), 'Electron', 'SnipMate'] */
  excludeApps?: string[]
}

function defaultExcludeApps(): string[] {
  try {
    return [app.getName(), 'Electron', 'SnipMate']
  } catch {
    return ['Electron', 'SnipMate']
  }
}

export class WindowDetector {
  private readonly timeoutMs: number
  private readonly excludeApps: string[]
  private warmed = false
  /** 最近一次成功枚举得到的全局 DIP 窗口；供 F1 热路径同步读取。 */
  private cachedWindows: RawWindow[] | null = null
  /** 合并预热、当前屏和多屏预取的并发枚举，避免重复启动外部解释器。 */
  private refreshPromise: Promise<RawWindow[]> | null = null
  /** 当前外部枚举进程的取消信号；Esc 时用于停止与下一次 F1 竞争。 */
  private refreshAbort: AbortController | null = null

  constructor(opts?: WindowDetectorOptions) {
    this.timeoutMs = opts?.timeoutMs ?? WINDOW_DETECT_TIMEOUT_MS
    this.excludeApps = opts?.excludeApps ?? defaultExcludeApps()
  }

  /**
   * 探测前置门禁（同步、无副作用、不弹窗）：
   *  - darwin: 优先使用主进程内 CoreGraphics，缺失时才回退辅助功能权限
   *  - win32:  true
   *  - 其他:   false
   * 无权限时 listWindows 直接短路返回 []，不浪费 800ms。
   */
  hasPermission(): boolean {
    if (process.platform === 'darwin') {
      // CoreGraphics 助手不需要辅助功能权限；已有屏幕录制权限即可枚举窗口。
      if (hasMacNativeAddon()) return true
      try {
        return systemPreferences.isTrustedAccessibilityClient(false)
      } catch {
        return false
      }
    }
    if (process.platform === 'win32') return true
    return false
  }

  /**
   * 枚举与 display 相交的应用窗口。
   * 返回 display-relative DIP 矩形数组；任何异常路径一律返回 []。
   */
  async listWindows(display: Display): Promise<Rect[]> {
    try {
      if (!this.hasPermission()) return []
      const cached = this.getCachedWindows(display)
      if (cached) {
        // stale-while-revalidate：调用方立即拿缓存，刷新在后台更新下一次定位。
        void this.refreshGlobalWindows()
        return cached
      }
      return this.refreshWindows(display)
    } catch {
      return []
    }
  }

  /**
   * 同步读取启动预热/上次刷新缓存，并换算为指定显示器的相对 DIP。
   * null 表示尚无缓存；[] 表示已知没有可用窗口或当前无辅助功能权限。
   */
  getCachedWindows(display: Display): Rect[] | null {
    if (!this.hasPermission()) return []
    // 原生 CoreGraphics 调用是同步毫秒级：预热 Promise 尚未落盘时同步补一次，
    // 保证用户启动后立即按 F1 也不会短暂回退为整屏。
    if (this.cachedWindows === null && process.platform === 'darwin') {
      const native = listMacWindows()
      if (native) this.cachedWindows = native
    }
    if (this.cachedWindows === null) return null
    return this.normalizeForDisplay(this.cachedWindows, display)
  }

  /** 强制请求一份新枚举；并发调用共享同一个外部进程。任何失败均回退到旧缓存/空数组。 */
  async refreshWindows(display: Display): Promise<Rect[]> {
    try {
      if (!this.hasPermission()) return []
      const raw = await this.refreshGlobalWindows()
      return this.normalizeForDisplay(raw, display)
    } catch {
      return this.getCachedWindows(display) ?? []
    }
  }

  /**
   * 预热：fire-and-forget 枚举一次，吃掉外部解释器的冷启动开销。
   * macOS 可在 app ready 前调用；若当时 Electron API 或权限尚不可用，
   * 不提前锁死 warmed，ready 后的兜底调用仍能重试。
   */
  warmUp(): void {
    if (this.warmed) return
    if (!this.hasPermission()) return
    this.warmed = true
    void this.refreshGlobalWindows()
  }

  /**
   * 取消尚在运行的窗口枚举子进程。保留上一份好缓存，不影响即时定位。
   */
  cancelRefresh(): void {
    this.refreshAbort?.abort()
  }

  /**
   * 枚举一次全局窗口并缓存；预热/F1/多显示器同时调用时复用同一 Promise。
   * 外部进程失败时保留上一份好缓存，避免瞬时超时让选区退回整屏。
   */
  private refreshGlobalWindows(): Promise<RawWindow[]> {
    if (this.refreshPromise) return this.refreshPromise

    const controller = new AbortController()
    this.refreshAbort = controller
    const refresh = this.detectGlobalWindows(controller.signal)
      .then((windows) => {
        this.cachedWindows = windows
        return windows
      })
      .catch(() => this.cachedWindows ?? [])

    this.refreshPromise = refresh
    void refresh.finally(() => {
      if (this.refreshPromise === refresh) this.refreshPromise = null
      if (this.refreshAbort === controller) this.refreshAbort = null
    })
    return refresh
  }

  private async detectGlobalWindows(signal: AbortSignal): Promise<RawWindow[]> {
    let raw: RawWindow[]
    if (process.platform === 'darwin') {
      raw = await this.runMac(signal)
    } else if (process.platform === 'win32') {
      raw = await this.runWin(signal)
    } else {
      return []
    }
    return this.toGlobalDip(raw)
  }

  private normalizeForDisplay(raw: RawWindow[], display: Display): Rect[] {
    return normalizeToDisplay(raw, display.bounds, { excludeApps: this.excludeApps })
  }

  /** mac：优先使用 CoreGraphics，失败时执行 JXA */
  private runMac(signal: AbortSignal): Promise<RawWindow[]> {
    const native = listMacWindows()
    if (native) return Promise.resolve(native)
    return this.exec('osascript', ['-l', 'JavaScript', '-e', MAC_LIST_WINDOWS_JXA], signal).then(
      (stdout) => parseDetectorOutput(stdout)
    )
  }

  /** win：powershell 执行 UIAutomation 内联脚本 */
  private runWin(signal: AbortSignal): Promise<RawWindow[]> {
    return this.exec('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      WIN_LIST_WINDOWS_PS
    ], signal).then((stdout) => parseDetectorOutput(stdout))
  }

  /** 坐标空间归一：raw（脚本原生）→ globalDip */
  private toGlobalDip(raw: RawWindow[]): RawWindow[] {
    if (raw.length === 0) return raw
    if (process.platform === 'darwin') return raw // AX points ≡ Electron DIP
    if (process.platform === 'win32') {
      const displays = screen.getAllDisplays()
      const displaysDip: Rect[] = displays.map((d) => d.bounds)
      const primary = screen.getPrimaryDisplay()
      const space = resolveCoordSpace(raw, displaysDip, primary.scaleFactor)
      if (space === 'physical') return scaleWindows(raw, 1 / primary.scaleFactor)
      return raw
    }
    return raw
  }

  /** 统一子进程调用：只信 stdout，忽略 stderr；超时/非零退出 reject（由 listWindows 兜 []） */
  private exec(cmd: string, args: string[], signal: AbortSignal): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(
        cmd,
        args,
        {
          timeout: this.timeoutMs,
          killSignal: 'SIGKILL',
          maxBuffer: WINDOW_DETECT_MAX_BUFFER,
          windowsHide: true,
          signal,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }
        },
        (error, stdout) => {
          if (error) {
            reject(error)
          } else {
            resolve(stdout)
          }
        }
      )
    })
  }
}

/** 单例：主进程编排层直接引用 */
export const windowDetector = new WindowDetector()
