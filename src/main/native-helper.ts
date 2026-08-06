import { constants, accessSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { app } from 'electron'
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
