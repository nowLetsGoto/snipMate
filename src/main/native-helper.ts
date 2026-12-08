import { constants, accessSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { app } from 'electron'
import type { Rect } from '../shared/types'
import type { CaptureScrollDirectionResult } from '../shared/ipc'
import type { RawWindow } from './window-detect-utils'

const ADDON_NAME = 'snipmate-native.node'

interface MacNativeAddon {
  listWindows: () => RawWindow[]
  captureDisplay: (displayId: number) => Buffer
  captureDisplayAsync?: (displayId: number) => Promise<Buffer>
  /** macOS Vision OCR；失败时由翻译服务回退到 Tesseract。 */
  recognizeTextAsync?: (image: Buffer, language: 'zh-Hans' | 'en-US' | 'auto') => Promise<string>
  /**
   * 从指定 Electron 原生窗口之下抓取显示器内容。
   * 仅新版 macOS helper 提供；旧的已安装 helper 会自然降级。
   */
  captureDisplayBelowWindow?: (displayId: number, nativeWindowHandle: Buffer) => Buffer
  captureDisplayBelowWindowAsync?: (
    displayId: number,
    nativeWindowHandle: Buffer
  ) => Promise<Buffer>
  /** rect 为全局显示器逻辑坐标（DIP），由主进程从显示器原点及物理像素换算。 */
  captureRegionBelowWindowAsync?: (
    displayId: number,
    nativeWindowHandle: Buffer,
    x: number,
    y: number,
    width: number,
    height: number
  ) => Promise<Buffer>
  /** true 仅表示系统滚轮事件已提交，目标是否滚动由后续截图帧确认；up=true 投递向上滚轮。 */
  sendScrollAt?: (x: number, y: number, pixels: number, targetPid?: number, up?: boolean) => boolean
  /** 监听全局真实滚轮，仅读方向，不改变/拦截事件。 */
  startScrollMonitor?: () => boolean
  stopScrollMonitor?: () => void
  getScrollDirection?: () => CaptureScrollDirectionResult
  /** 按全局 DIP 点查找最上层应用 PID；返回 0 表示没有可用窗口。 */
  getScrollTargetPid?: (x: number, y: number) => number
  /** 静默查询辅助功能信任状态，不弹系统授权框。 */
  isAccessibilityTrusted?: () => boolean
}

let resolvedAddon: MacNativeAddon | null | undefined

/** packaged 走 extraResources，dev 直接读项目 resources。 */
export function macNativeAddonPath(): string {
  const resourcesDir = app.isPackaged
    ? join(process.resourcesPath, 'resources')
    : join(app.getAppPath(), 'resources')
  return join(resourcesDir, 'bin', ADDON_NAME)
}

export function loadMacNativeAddon(): MacNativeAddon | null {
  if (process.platform !== 'darwin') return null
  if (resolvedAddon !== undefined) return resolvedAddon
  try {
    const path = macNativeAddonPath()
    accessSync(path, constants.R_OK)
    const require = createRequire(__filename)
    resolvedAddon = require(path) as MacNativeAddon
  } catch {
    resolvedAddon = null
  }
  return resolvedAddon
}

export function hasMacNativeAddon(): boolean {
  return loadMacNativeAddon() !== null
}

/** 在全局显示器逻辑坐标（DIP）投递滚轮（默认向下，up=true 向上）；未投递时必须抛错。 */
export function sendMacScrollAt(
  x: number,
  y: number,
  pixels: number,
  targetPid?: number,
  up = false
): void {
  if (process.platform !== 'darwin') throw new Error('自动滚动截图仅支持 macOS')
  const sendScroll = loadMacNativeAddon()?.sendScrollAt
  if (typeof sendScroll !== 'function') throw new Error('macOS 原生滚动组件不可用，请重新构建原生组件')
  if (sendScroll(x, y, pixels, targetPid, up) !== true) throw new Error('macOS 滚轮事件未成功提交')
}

/** 启动只读滚轮监听；旧组件/无权限时返回 false，手动拼接退回无方向证据。 */
export function startMacScrollMonitor(): boolean {
  if (process.platform !== 'darwin') return false
  const start = loadMacNativeAddon()?.startScrollMonitor
  if (typeof start !== 'function') return false
  try {
    return start()
  } catch {
    return false
  }
}

export function stopMacScrollMonitor(): void {
  try {
    loadMacNativeAddon()?.stopScrollMonitor?.()
  } catch {
    // 会话结束/应用退出时，清理监听失败不应阻断关闭流程。
  }
}

/** 在主进程按真实屏幕点定位滚轮目标，避免渲染层窗口列表过滤近全屏窗口。 */
export function getMacScrollTargetPid(x: number, y: number): number | null {
  const resolve = loadMacNativeAddon()?.getScrollTargetPid
  if (typeof resolve !== 'function') return null
  try {
    const pid = resolve(x, y)
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

export function getMacScrollDirection(): CaptureScrollDirectionResult {
  const getDirection = loadMacNativeAddon()?.getScrollDirection
  if (typeof getDirection !== 'function') return { direction: null, sequence: 0 }
  try {
    const result = getDirection()
    const direction =
      result.direction === 'forward' || result.direction === 'reverse' ? result.direction : null
    return {
      direction,
      sequence: Number.isSafeInteger(result.sequence) && result.sequence >= 0 ? result.sequence : 0
    }
  } catch {
    return { direction: null, sequence: 0 }
  }
}

/**
 * 使用 macOS Vision 识别图片文字。
 * 返回 null 表示当前平台/旧版 helper 不支持或 Vision 执行失败，调用方应回退。
 */
export async function recognizeMacText(
  image: Buffer,
  language: 'zh-Hans' | 'en-US' | 'auto'
): Promise<string | null> {
  try {
    const recognize = loadMacNativeAddon()?.recognizeTextAsync
    if (!recognize) return null
    return await recognize(image, language)
  } catch (error) {
    console.warn('[SnipMate] macOS Vision OCR failed, falling back to Tesseract:', error)
    return null
  }
}

/** 辅助功能是否信任当前进程；旧组件/非 macOS 视为 true（不阻断既有降级路径）。 */
export function isMacAccessibilityTrusted(): boolean {
  if (process.platform !== 'darwin') return true
  const query = loadMacNativeAddon()?.isAccessibilityTrusted
  if (typeof query !== 'function') return true
  try {
    return query() === true
  } catch {
    return true
  }
}

/** 新版 helper 是否支持直接编码窗口下方的选区，而非完整显示器。 */
export function canCaptureMacRegionBelowWindow(): boolean {
  return typeof loadMacNativeAddon()?.captureRegionBelowWindowAsync === 'function'
}

/** 新版 helper 是否支持在可见遮罩窗下方无闪烁抓屏。 */
export function canCaptureMacDisplayBelowWindow(): boolean {
  return typeof loadMacNativeAddon()?.captureDisplayBelowWindowAsync === 'function'
}

export function listMacWindows(): RawWindow[] | null {
  try {
    return loadMacNativeAddon()?.listWindows() ?? null
  } catch {
    return null
  }
}

export async function captureMacDisplay(displayId: number): Promise<Buffer | null> {
  try {
    return (await loadMacNativeAddon()?.captureDisplayAsync?.(displayId)) ?? null
  } catch {
    return null
  }
}

/**
 * 抓取指定原生窗口之下的显示器内容。
 *
 * 滚动截图的全屏透明遮罩窗本身包含选区边框和右侧预览。如果每一帧都靠
 * `setOpacity(0)` 排除它，界面会按采样周期闪烁。CoreGraphics 的
 * `OnScreenBelowWindow` 可以直接排除该窗口，UI 因而保持稳定可见。
 */
export async function captureMacDisplayBelowWindow(
  displayId: number,
  nativeWindowHandle: Buffer
): Promise<Buffer | null> {
  try {
    const addon = loadMacNativeAddon()
    if (addon?.captureDisplayBelowWindowAsync) {
      return await addon.captureDisplayBelowWindowAsync(displayId, nativeWindowHandle)
    }
    return null
  } catch {
    return null
  }
}

/** 抓取指定遮罩窗下方的全局 DIP 矩形；失败返回 null 触发干净全屏回退。 */
export async function captureMacRegionBelowWindow(
  displayId: number,
  nativeWindowHandle: Buffer,
  rect: Rect
): Promise<Buffer | null> {
  try {
    return (await loadMacNativeAddon()?.captureRegionBelowWindowAsync?.(
      displayId,
      nativeWindowHandle,
      rect.x,
      rect.y,
      rect.width,
      rect.height
    )) ?? null
  } catch (error) {
    console.warn('[capture] macOS 原生选区捕获失败，回退全屏路径:', error)
    return null
  }
}
