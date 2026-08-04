/**
 * 设置窗工厂：480×520 无边框圆角轻量窗（单例，关闭仅隐藏）。
 */
import { BrowserWindow } from 'electron'
import { PRELOAD_PATH, loadRenderer } from './manager'

const SETTINGS_WIDTH = 480
const SETTINGS_HEIGHT = 520

export function createSettingsWindow(
  windowId: string,
  isQuitting: () => boolean
): BrowserWindow {
  const win = new BrowserWindow({
    width: SETTINGS_WIDTH,
    height: SETTINGS_HEIGHT,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: false,
    hasShadow: true,
    center: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  win.on('ready-to-show', () => {
    win.show()
    win.focus()
  })

  // 单例策略：关闭仅隐藏（应用退出时放行）
  win.on('close', (e) => {
    if (!isQuitting()) {
      e.preventDefault()
      win.hide()
    }
  })

  loadRenderer(win, 'settings', { windowId, scaleFactor: '1' })

  return win
}
