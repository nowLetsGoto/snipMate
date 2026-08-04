/**
 * 取色窗工厂：光标所在显示器上的全屏透明置顶窗（单实例），
 * 加载后推送 capture:init-data（复用截图帧结构）。
 */
import { BrowserWindow } from 'electron'
import { IPC } from '../../shared/ipc'
import type { CaptureFrame, CaptureInitData } from '../../shared/types'
import { PRELOAD_PATH, loadRenderer } from './manager'

export function createPickerWindow(frame: CaptureFrame, windowId: string): BrowserWindow {
  const { bounds, scaleFactor } = frame.display
  const win = new BrowserWindow({
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    enableLargerThanScreen: true,
    alwaysOnTop: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  win.setAlwaysOnTop(true, 'screen-saver')
  if (process.platform === 'darwin') {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  }
  win.setBounds(bounds)

  win.webContents.on('did-finish-load', () => {
    const initData: CaptureInitData = { mode: 'region', frame, windows: [], cursor: null }
    win.webContents.send(IPC.CaptureInitData, initData)
    win.show()
    win.focus()
  })

  loadRenderer(win, 'picker', {
    windowId,
    displayId: String(frame.displayId),
    scaleFactor: String(scaleFactor)
  })

  return win
}
