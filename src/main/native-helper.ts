import { constants, accessSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { app } from 'electron'
import type { RawWindow } from './window-detect-utils'

const ADDON_NAME = 'snipmate-native.node'

interface MacNativeAddon {
  listWindows: () => RawWindow[]
  captureDisplay: (displayId: number) => Buffer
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

export function listMacWindows(): RawWindow[] | null {
  try {
    return loadMacNativeAddon()?.listWindows() ?? null
  } catch {
    return null
  }
}

export function captureMacDisplay(displayId: number): Buffer | null {
  try {
    return loadMacNativeAddon()?.captureDisplay(displayId) ?? null
  } catch {
    return null
  }
}
