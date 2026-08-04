/**
 * 截图遮罩窗工厂：每个显示器一个全屏无边框透明窗，
 * 渲染层用冻结的全屏帧做底图（蒙版/框选/标注全在渲染层完成）。
 *
 * 性能约定（窗池化）：
 *  遮罩窗在 app ready 时按显示器预创建并保持隐藏（见 WindowManager.ensureCapturePool），
 *  F1 时只做 show + 重发 init-data，把 BrowserWindow 创建 / HTML+JS 加载 / React 挂载
 *  这 300~800ms 的开销从热路径上彻底移除。预创建走 autoInit:false + autoShow:false。
 */
import { BrowserWindow } from 'electron'
import { IPC } from '../../shared/ipc'
import type { CaptureFrame, CaptureInitData, CaptureMode, Point, Rect } from '../../shared/types'
import { PRELOAD_PATH, loadRenderer } from './manager'

/** 截图窗初始化上下文（功能 C）：窗口探测结果 + 光标位置 */
export interface CaptureWindowContext {
  /** display-relative DIP 窗口矩形集合（空数组 = 回退整屏） */
  windows: Rect[]
  /**
   * display-relative DIP 光标位置。
   * null 有两层含义（渲染层一致处理为「本屏无选区」）：
   *   - 主进程未取到光标；
   *   - 光标不在本显示器上（多屏预置窗）。
   */
  cursor: Point | null
}

/** 遮罩窗创建选项（窗池化用） */
export interface CaptureWindowOptions {
  /**
   * did-finish-load 时是否自动推送 init-data。
   * 默认 true；预创建窗池传 false（此时 frame 只是占位，真正的帧要等 F1）。
   */
  autoInit?: boolean
  /** did-finish-load 时是否 show + focus。默认 true；非光标屏 / 预创建窗传 false */
  autoShow?: boolean
  /** 渲染层加载完成回调（WindowManager 据此冲刷排队中的 init-data） */
  onReady?: (windowId: string) => void
}

export function createCaptureWindow(
  frame: CaptureFrame,
  mode: CaptureMode,
  windowId: string,
  ctx: CaptureWindowContext,
  options: CaptureWindowOptions = {}
): BrowserWindow {
  const { autoInit = true, autoShow = true, onReady } = options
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
      sandbox: false,
      // 窗池化：隐藏期间不降频，保证 show 后首帧与 rAF 立即可用
      backgroundThrottling: false
    }
  })

  // 盖住 Dock/菜单栏层级
  win.setAlwaysOnTop(true, 'screen-saver')
  if (process.platform === 'darwin') {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  }
  // 精确重设 bounds（部分平台创建时会被约束）
  win.setBounds(bounds)

  win.webContents.on('did-finish-load', () => {
    if (autoInit) {
      const initData: CaptureInitData = {
        mode,
        frame,
        windows: ctx.windows,
        cursor: ctx.cursor
      }
      win.webContents.send(IPC.CaptureInitData, initData)
    }
    if (autoShow) {
      win.show()
      win.focus()
    }
    // 必须最后调用：WindowManager 可能在此回调里冲刷排队的 init-data / show
    onReady?.(windowId)
  })

  loadRenderer(win, 'capture', {
    windowId,
    displayId: String(frame.displayId),
    scaleFactor: String(scaleFactor)
  })

  return win
}
