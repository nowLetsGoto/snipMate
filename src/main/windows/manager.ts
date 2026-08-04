/**
 * WindowManager：窗口注册表 + 通用工厂入口。
 * windowId 规则：capture:{displayId} / pin:{nanoid} / picker / settings。
 */
import { join } from 'node:path'
import { BrowserWindow, screen } from 'electron'
import type { Display } from 'electron'
import { nanoid } from 'nanoid'
import { WINDOW_ID } from '../../shared/constants'
import { IPC } from '../../shared/ipc'
import type {
  CaptureFrame,
  CaptureInitData,
  CaptureMode,
  PinCreatePayload,
  PinWindowState
} from '../../shared/types'
import { createCaptureWindow } from './capture-window'
import type { CaptureWindowContext } from './capture-window'
import { createPinWindow } from './pin-window'
import { createPickerWindow } from './picker-window'
import { createSettingsWindow } from './settings-window'

export type RendererPage = 'capture' | 'pin' | 'picker' | 'settings'

/** preload 产物路径（out/main 与 out/preload 为兄弟目录） */
export const PRELOAD_PATH = join(__dirname, '../preload/index.js')

/** 加载渲染层入口（dev 走 vite server，prod 走本地文件），经 query 注入窗口上下文 */
export function loadRenderer(
  win: BrowserWindow,
  page: RendererPage,
  query: Record<string, string>
): void {
  const devServer = process.env['ELECTRON_RENDERER_URL']
  if (devServer) {
    const qs = new URLSearchParams(query).toString()
    void win.loadURL(`${devServer}/${page}/index.html?${qs}`)
  } else {
    void win.loadFile(join(__dirname, `../renderer/${page}/index.html`), { query })
  }
}

/** 遮罩窗池预创建用的空上下文（不可变，勿就地修改） */
const EMPTY_CAPTURE_CTX: CaptureWindowContext = { windows: [], cursor: null }

/**
 * 窗池预创建用的占位帧：display 信息真实、dataURL 为空串。
 * 渲染层在收到真正的 init-data 之前不会消费它（autoInit:false）。
 * 自行从 Display 构建而不复用 CaptureService，避免 manager → capture 的反向依赖。
 */
function placeholderFrame(display: Display): CaptureFrame {
  return {
    displayId: display.id,
    dataURL: '',
    display: {
      id: display.id,
      bounds: {
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height
      },
      scaleFactor: display.scaleFactor
    },
    capturedAt: 0
  }
}

export class WindowManager {
  private readonly windows = new Map<string, BrowserWindow>()
  /** pin 窗口状态注册表（再标注 shapes 等） */
  private readonly pinStates = new Map<string, PinWindowState>()
  /** app 退出中标记（settings 窗口 close→hide 需要放行） */
  isQuitting = false

  // ---------- 遮罩窗池状态 ----------

  /** 渲染层已 did-finish-load 的遮罩窗 id */
  private readonly captureReady = new Set<string>()
  /** 渲染层尚未就绪时排队的 init-data（就绪后冲刷） */
  private readonly capturePending = new Map<string, { data: CaptureInitData; show: boolean }>()
  /** 本次会话各显示器的冻结帧（跨屏重新激活时复用，无需重截） */
  private readonly captureFrames = new Map<number, CaptureFrame>()
  /** 本次会话的截图模式（跨屏重发 init-data 时沿用） */
  private captureMode: CaptureMode = 'region'
  /** 截帧开始到渲染层挂载期间的 Escape 取消回调。 */
  private captureCancelHandler: (() => void) | null = null

  // ---------- 注册表 ----------

  register(windowId: string, win: BrowserWindow): void {
    this.windows.set(windowId, win)
    win.on('closed', () => {
      // 仅当注册表中仍是本窗口时才清理：同 id 先 destroy 后 register（如取色窗重建）
      // 时旧窗的 closed 会晚于新窗注册触发，无条件删除会误删新窗。
      if (this.windows.get(windowId) === win) {
        this.windows.delete(windowId)
        this.pinStates.delete(windowId)
        this.captureReady.delete(windowId)
        this.capturePending.delete(windowId)
      }
    })
  }

  get(windowId: string): BrowserWindow | undefined {
    const win = this.windows.get(windowId)
    return win && !win.isDestroyed() ? win : undefined
  }

  listByPrefix(prefix: string): [string, BrowserWindow][] {
    return [...this.windows.entries()].filter(
      ([id, win]) => id.startsWith(prefix) && !win.isDestroyed()
    )
  }

  closeByPrefix(prefix: string): void {
    for (const [, win] of this.listByPrefix(prefix)) {
      win.destroy()
    }
  }

  /** 向所有存活窗口广播事件 */
  broadcast(channel: string, payload: unknown): void {
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) {
        win.webContents.send(channel, payload)
      }
    }
  }

  // ---------- 截图遮罩窗（窗池化） ----------

  setCaptureCancelHandler(handler: () => void): void {
    this.captureCancelHandler = handler
  }

  /**
   * 实时截帧前以全透明状态显示并聚焦已预创建的遮罩窗。
   * 这样屏幕内容仍原样可见，但 before-input-event 已能在首帧返回前捕获 Escape。
   */
  armCaptureWindow(displayId: number): boolean {
    const win = this.get(WINDOW_ID.capture(displayId))
    if (!win) return false
    const startedAt = performance.now()
    const display = screen.getAllDisplays().find((item) => item.id === displayId)
    if (display) win.setBounds({ ...display.bounds })
    const boundsAt = performance.now()
    win.setIgnoreMouseEvents(false)
    const mouseAt = performance.now()
    win.setOpacity(0)
    const opacityAt = performance.now()
    win.show()
    const showAt = performance.now()
    win.focus()
    const focusAt = performance.now()
    if (process.env['SNIPMATE_CAPTURE_PERF'] === '1') {
      console.info(
        `[capture:perf] arm display=${displayId} bounds=${(boundsAt - startedAt).toFixed(1)}ms ` +
          `mouse=${(mouseAt - boundsAt).toFixed(1)}ms opacity=${(opacityAt - mouseAt).toFixed(1)}ms ` +
          `show=${(showAt - opacityAt).toFixed(1)}ms focus=${(focusAt - showAt).toFixed(1)}ms`
      )
    }
    return true
  }

  /** 注册表中是否存在遮罩窗（含隐藏的池窗）。防重入判断请用 hasVisibleCaptureWindows */
  hasCaptureWindows(): boolean {
    return this.listByPrefix(WINDOW_ID.capturePrefix).length > 0
  }

  /** 是否有「可见」遮罩窗 —— 窗池化后这才是「截图会话进行中」的判据 */
  hasVisibleCaptureWindows(): boolean {
    return this.listByPrefix(WINDOW_ID.capturePrefix).some(([, win]) => win.isVisible())
  }

  /**
   * 预创建遮罩窗池：为每个显示器建一个隐藏遮罩窗（加载 HTML/JS 但不发 init-data）。
   * app ready 时调一次，显示器热插拔时再调即可；有可见遮罩窗（会话进行中）时直接跳过。
   * 幂等：已存在的窗只同步 bounds；显示器被拔出后其遗留窗会被销毁。
   */
  ensureCapturePool(): void {
    if (this.hasVisibleCaptureWindows()) return
    const displays = screen.getAllDisplays()
    const aliveIds = new Set(displays.map((d) => WINDOW_ID.capture(d.id)))

    // 显示器已拔出 → 销毁其遗留遮罩窗，避免注册表悬挂与坐标错位
    for (const [windowId, win] of this.listByPrefix(WINDOW_ID.capturePrefix)) {
      if (!aliveIds.has(windowId)) {
        this.captureFrames.delete(Number(windowId.slice(WINDOW_ID.capturePrefix.length)))
        win.destroy()
      }
    }

    for (const display of displays) {
      const windowId = WINDOW_ID.capture(display.id)
      const existing = this.get(windowId)
      if (existing) {
        // 分辨率 / 排布变化后同步窗位，保证下次 F1 精确覆盖整屏
        existing.setBounds({ ...display.bounds })
        continue
      }
      const win = createCaptureWindow(
        placeholderFrame(display),
        'region',
        windowId,
        EMPTY_CAPTURE_CTX,
        { autoInit: false, autoShow: false, onReady: (id) => this.markCaptureReady(id) }
      )
      this.bindCaptureEscape(win)
      this.register(windowId, win)
    }
  }

  /**
   * 开启/刷新遮罩窗（每个 frame 对应一个显示器，ctxs 与 frames 一一对应）。
   * ctx.cursor !== null 的那一屏即「光标屏」→ show + focus；其余屏保持隐藏（预置底图，
   * 供跨屏切换时秒进）。已存在的池窗直接复用（show + 重发 init-data），不重建 BrowserWindow。
   */
  createCaptureWindows(
    mode: CaptureMode,
    frames: CaptureFrame[],
    ctxs: CaptureWindowContext[]
  ): void {
    this.captureMode = mode
    frames.forEach((frame, i) => {
      const ctx = ctxs[i] ?? EMPTY_CAPTURE_CTX
      const windowId = WINDOW_ID.capture(frame.displayId)
      const active = ctx.cursor !== null
      this.captureFrames.set(frame.displayId, frame)

      const existing = this.get(windowId)
      if (existing) {
        existing.setBounds({ ...frame.display.bounds })
        this.applyCaptureInit(windowId, existing, { mode, frame, ...ctx }, active)
        return
      }
      const win = createCaptureWindow(frame, mode, windowId, ctx, {
        autoShow: active,
        onReady: (id) => this.markCaptureReady(id)
      })
      this.bindCaptureEscape(win)
      this.register(windowId, win)
    })
  }

  /**
   * 跨屏切换激活：隐藏「其余」遮罩窗 → 显示目标屏遮罩窗并重发 init-data（带实时光标）。
   *
   * 副屏交互失效的根因就在这里（务必保持 exceptDisplayId 语义）：
   * 早先实现无差别 hideCaptureWindows() 后再 show 目标窗，于是目标窗在同一轮事件循环里
   * 经历 hide() → setBounds() → show()。主屏走的是 createCaptureWindows 热路径（只 show、
   * 从不先 hide），只有跨屏路径会触发这次「隐藏再显示」——这正是「只有副屏坏」的不对称点。
   * macOS 上对 frame:false + transparent + alwaysOnTop('screen-saver') +
   * visibleOnAllWorkspaces 的窗口做 orderOut→orderIn 往返，窗口会「可见但不再接收鼠标事件」，
   * 表现为：副屏能自动定位选区（init-data 驱动，纯渲染），但按下拖拽收不到 mousedown/mousemove
   * —— 选区不跟随鼠标、无法自由截图。目标窗自始至终不隐藏即可彻底规避，同时消除跨屏闪烁。
   *
   * @returns 目标屏本次会话未缓存帧（预取尚未完成）或渲染层尚未就绪时返回 false，
   *          调用方（光标轮询）可下一轮再试。
   */
  switchActiveDisplay(displayId: number, ctx: CaptureWindowContext): boolean {
    if (!this.captureFrames.has(displayId)) return false
    this.hideCaptureWindows(displayId)
    return this.reactivateCaptureWindow(displayId, ctx)
  }

  /**
   * 重新激活某屏遮罩窗：复用本次会话已缓存的帧，show + 重发 init-data。
   * @returns 是否真正完成激活（窗口已显示）。渲染层未就绪时 init-data 只是排队，
   *          窗口并未显示，必须如实返回 false —— 否则调用方会把 activeDisplayId
   *          推进到该屏并停止重试，副屏将整场会话保持不可见（彻底无法截图）。
   */
  reactivateCaptureWindow(displayId: number, ctx: CaptureWindowContext): boolean {
    const frame = this.captureFrames.get(displayId)
    if (!frame) return false
    const windowId = WINDOW_ID.capture(displayId)
    const win = this.get(windowId)
    if (!win) return false
    // 跨屏重新激活时强制按本屏 bounds 重设窗位（含副屏原点偏移与不同 DPI）：
    // 窗池化的遮罩窗可能是在别的布局 / 缩放下 precreate 的，若不重设，
    // 透明窗在副屏上的实际位置会与显示区域错位，导致 e.clientX/Y 与副屏
    // 显示位置不一致 —— 手动框选（startCreate）在副屏「不跟随」鼠标。
    win.setBounds(frame.display.bounds)
    // 防御性复位鼠标穿透：无论本窗此前因何种状态（scroll 阶段 / 上次会话残留）
    // 是否处于 ignoreMouseEvents=true，重新成为活动截屏面都必须能接收 mousedown/
    // mousemove —— 这正是副屏失效的根因症状。setIgnoreMouseEvents 不触发
    // 显隐切换，不会重新引入 hide→show 往返（见 switchActiveDisplay 注释）。
    win.setIgnoreMouseEvents(false)
    return this.applyCaptureInit(windowId, win, { mode: this.captureMode, frame, ...ctx }, true)
  }

  /**
   * 刷新某屏的窗口定位上下文，但保持该遮罩窗当前（或排队中的）显隐状态。
   * 用于 F1 首帧显示后的异步窗口枚举结果，不能借 cursor=null 误隐藏当前窗口，
   * 也不能把后台预取窗意外 show 出来。
   */
  refreshCaptureContext(displayId: number, ctx: CaptureWindowContext): boolean {
    const frame = this.captureFrames.get(displayId)
    if (!frame) return false
    const windowId = WINDOW_ID.capture(displayId)
    const win = this.get(windowId)
    if (!win) return false
    const show = this.capturePending.get(windowId)?.show ?? win.isVisible()
    return this.applyCaptureInit(windowId, win, { mode: this.captureMode, frame, ...ctx }, show)
  }

  /**
   * 隐藏遮罩窗（保留窗池，不 destroy）。
   * @param exceptDisplayId 跳过该显示器的遮罩窗——跨屏切换时目标窗即将被 show，
   *        绝不能先 hide 再 show（见 switchActiveDisplay 注释）。
   */
  hideCaptureWindows(exceptDisplayId?: number): void {
    const keepId = exceptDisplayId === undefined ? null : WINDOW_ID.capture(exceptDisplayId)
    for (const [windowId, win] of this.listByPrefix(WINDOW_ID.capturePrefix)) {
      if (keepId !== null && windowId === keepId) continue
      // 复位透明窗的鼠标穿透：scroll 阶段曾 setIgnoreMouseEvents(true)，
      // 若会话被取消（Esc）而未复位，池窗会一直吞掉鼠标事件，导致后续 region
      // 框选在「点击拖拽」时收不到 mousemove —— 选区不跟随。隐藏即复位，最稳妥。
      win.setIgnoreMouseEvents(false)
      win.setOpacity(1)
      win.hide()
    }
  }

  /** 结束截图会话：隐藏全部遮罩窗 + 丢弃本次会话的帧缓存与排队 init-data（窗池保留） */
  endCaptureSession(): void {
    // 窗口只 hide 不 destroy；先让 React 卸载会话，立即释放 Retina 全屏图与 Canvas。
    this.broadcastToCaptureWindows(IPC.CaptureReset, null)
    this.hideCaptureWindows()
    this.capturePending.clear()
    this.captureFrames.clear()
  }

  /** 销毁全部遮罩窗（窗池一并回收；常规取消请用 endCaptureSession） */
  closeCaptureWindows(): void {
    this.capturePending.clear()
    this.captureFrames.clear()
    this.closeByPrefix(WINDOW_ID.capturePrefix)
  }

  /** 滚动截图抓帧时临时隐藏遮罩，避免把遮罩自身截进去 */
  setCaptureWindowsOpacity(opacity: number): void {
    for (const [, win] of this.listByPrefix(WINDOW_ID.capturePrefix)) {
      win.setOpacity(opacity)
    }
  }

  /** 广播给全部遮罩窗（含隐藏池窗）—— 光标轮询需要隐藏窗也能感知光标离开本屏 */
  broadcastToCaptureWindows(channel: string, payload: unknown): void {
    for (const [, win] of this.listByPrefix(WINDOW_ID.capturePrefix)) {
      win.webContents.send(channel, payload)
    }
  }

  /**
   * 仅广播给「可见」遮罩窗。
   * 快捷键转发（如 F3 贴图）必须走这里：隐藏窗可能仍持有上次激活时的选区，
   * 广播给它会导致同一次按键被多屏重复响应。
   */
  broadcastToVisibleCaptureWindows(channel: string, payload: unknown): void {
    for (const [, win] of this.listByPrefix(WINDOW_ID.capturePrefix)) {
      if (win.isVisible()) win.webContents.send(channel, payload)
    }
  }

  /** 渲染层就绪：标记 + 冲刷排队中的 init-data */
  private markCaptureReady(windowId: string): void {
    this.captureReady.add(windowId)
    const pending = this.capturePending.get(windowId)
    if (!pending) return
    this.capturePending.delete(windowId)
    const win = this.get(windowId)
    if (!win) return
    this.applyCaptureInit(windowId, win, pending.data, pending.show)
  }

  /**
   * 推送 init-data 并同步显隐；渲染层未就绪时排队，等 did-finish-load 后冲刷。
   * @returns 窗口是否真正可见（仅当渲染层已就绪且 show=true 时为 true；
   *          未就绪（排队）或仅隐藏时均为 false）。reactivateCaptureWindow 据此
   *          如实回报「本次是否完成激活」，避免调用方误判后停止重试。
   */
  private applyCaptureInit(
    windowId: string,
    win: BrowserWindow,
    data: CaptureInitData,
    show: boolean
  ): boolean {
    if (!this.captureReady.has(windowId)) {
      this.capturePending.set(windowId, { data, show })
      return false
    }
    win.webContents.send(IPC.CaptureInitData, data)
    if (show) {
      win.setOpacity(1)
      win.show()
      win.focus()
    } else {
      win.hide()
    }
    return show
  }

  private bindCaptureEscape(win: BrowserWindow): void {
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || input.key !== 'Escape') return
      event.preventDefault()
      this.captureCancelHandler?.()
    })
  }

  // ---------- 贴图窗 ----------

  /** 创建贴图窗，返回 windowId */
  createPinWindow(payload: PinCreatePayload): string {
    const windowId = WINDOW_ID.pin(nanoid(8))
    const { win, state } = createPinWindow(payload, windowId)
    this.register(windowId, win)
    this.pinStates.set(windowId, state)
    return windowId
  }

  getPinState(windowId: string): PinWindowState | undefined {
    return this.pinStates.get(windowId)
  }

  updatePinState(windowId: string, patch: Partial<PinWindowState>): void {
    const cur = this.pinStates.get(windowId)
    if (cur) {
      this.pinStates.set(windowId, { ...cur, ...patch })
    }
  }

  hideAllPins(): void {
    for (const [, win] of this.listByPrefix(WINDOW_ID.pinPrefix)) {
      win.hide()
    }
  }

  showAllPins(): void {
    for (const [, win] of this.listByPrefix(WINDOW_ID.pinPrefix)) {
      win.showInactive()
    }
  }

  closeAllPins(): void {
    this.closeByPrefix(WINDOW_ID.pinPrefix)
  }

  /**
   * 关闭「最上层」的贴图窗（全局「关闭贴图」快捷键触发）。
   * 1. 聚焦优先：当前聚焦窗若是贴图窗则关它（符合「关我正在看的那张」直觉）；
   *    聚焦的是非贴图窗（settings/picker）或无聚焦窗时不误关，走回退。
   * 2. 回退：倒序找第一个仍存活的贴图窗（即最近创建的那张）。跳过已销毁窗，
   *    即使某平台 'closed' 异步派发、pinStates 短暂残留死键也不会空转。
   */
  closeTopPin(): void {
    const ids = [...this.pinStates.keys()]
    const focused = BrowserWindow.getFocusedWindow()
    if (focused) {
      for (const id of ids) {
        const win = this.get(id)
        if (win && win === focused) {
          win.destroy()
          return
        }
      }
    }
    for (let i = ids.length - 1; i >= 0; i--) {
      const win = this.get(ids[i]!)
      if (win) {
        win.destroy()
        return
      }
    }
  }

  pinCount(): number {
    return this.listByPrefix(WINDOW_ID.pinPrefix).length
  }

  // ---------- 取色窗 ----------

  /** 创建取色窗（单实例；已存在则先销毁重建） */
  createPickerWindow(frame: CaptureFrame): void {
    this.get(WINDOW_ID.picker)?.destroy()
    const win = createPickerWindow(frame, WINDOW_ID.picker)
    this.register(WINDOW_ID.picker, win)
  }

  closePickerWindow(): void {
    this.get(WINDOW_ID.picker)?.destroy()
  }

  // ---------- 设置窗 ----------

  /** 设置窗单例：不存在则创建，存在则唤起 */
  showSettingsWindow(): void {
    const existing = this.get(WINDOW_ID.settings)
    if (existing) {
      existing.show()
      existing.focus()
      return
    }
    const win = createSettingsWindow(WINDOW_ID.settings, () => this.isQuitting)
    this.register(WINDOW_ID.settings, win)
  }

  /** 取当前光标所在显示器（贴图/取色默认落点） */
  static cursorDisplay(): Electron.Display {
    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
  }

  destroyAll(): void {
    for (const win of this.windows.values()) {
      if (!win.isDestroyed()) win.destroy()
    }
    this.windows.clear()
    this.pinStates.clear()
    this.captureReady.clear()
    this.capturePending.clear()
    this.captureFrames.clear()
  }
}
