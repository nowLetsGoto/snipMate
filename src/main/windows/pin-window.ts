/**
 * 贴图窗工厂：无边框置顶浮动窗（多实例），加载后推送 pin:init 初始状态。
 */
import { BrowserWindow, screen } from 'electron'
import { IPC } from '../../shared/ipc'
import type { PinCreatePayload, PinWindowState, Rect } from '../../shared/types'
import { PRELOAD_PATH, loadRenderer } from './manager'

const MIN_PIN_SIZE = 40

/** 计算贴图窗初始 bounds（DIP）：物理尺寸 ÷ scaleFactor，默认落在光标所在屏中心 */
function computeBounds(payload: PinCreatePayload): Rect {
  const width = Math.max(MIN_PIN_SIZE, Math.round(payload.size.width / payload.scaleFactor))
  const height = Math.max(MIN_PIN_SIZE, Math.round(payload.size.height / payload.scaleFactor))
  if (payload.position) {
    return { x: Math.round(payload.position.x), y: Math.round(payload.position.y), width, height }
  }
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  return {
    x: Math.round(display.bounds.x + (display.bounds.width - width) / 2),
    y: Math.round(display.bounds.y + (display.bounds.height - height) / 2),
    width,
    height
  }
}

export function createPinWindow(
  payload: PinCreatePayload,
  windowId: string
): { win: BrowserWindow; state: PinWindowState } {
  const bounds = computeBounds(payload)
  const win = new BrowserWindow({
    ...bounds,
    show: false,
    frame: false,
    transparent: true,
    resizable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: true,
    minWidth: MIN_PIN_SIZE,
    minHeight: MIN_PIN_SIZE,
    alwaysOnTop: true,
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  win.setAlwaysOnTop(true, 'floating')
  // 锁定宽高比：边缘拖拽缩放时图像不变形
  win.setAspectRatio(bounds.width / bounds.height)

  const state: PinWindowState = {
    windowId,
    bounds,
    opacity: 1,
    alwaysOnTop: true,
    dataURL: payload.dataURL,
    shapes: []
  }

  win.webContents.on('did-finish-load', () => {
    win.webContents.send(IPC.PinInit, state)
    win.showInactive()
  })

  loadRenderer(win, 'pin', {
    windowId,
    scaleFactor: String(payload.scaleFactor)
  })

  return { win, state }
}
