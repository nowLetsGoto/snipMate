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
import type { CapturePresentedPayload } from '../../shared/ipc'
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
type CaptureDisplay = Pick<Display, 'id' | 'bounds' | 'scaleFactor'>

interface CapturePresentationState {
  displayId: number
  capturedAt: number
  presentationId: number
  promise: Promise<boolean>
  resolve: (presented: boolean) => void
  settled: boolean
  watchdog: ReturnType<typeof setTimeout>
}

/** 只用于异常恢复；超时必须取消会话，绝不放行抓屏。 */
const CAPTURE_PRESENTATION_WATCHDOG_MS = 750

function placeholderFrame(display: CaptureDisplay): CaptureFrame {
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
  /** 等待隐藏渲染器真正完成加载的启动门闩。 */
  private readonly captureReadyWaiters = new Map<string, Set<() => void>>()
  /** 已完成 WindowServer/GPU 首帧预绘制的遮罩窗 id。 */
  private readonly capturePrimed = new Set<string>()
  /** 渲染层尚未就绪时排队的 init-data（就绪后冲刷） */
  private readonly capturePending = new Map<
    string,
    { data: CaptureInitData; show: boolean; renewPresentation: boolean }
  >()
  /** 本次会话各显示器的冻结帧（跨屏重新激活时复用，无需重截） */
  private readonly captureFrames = new Map<number, CaptureFrame>()
  /** 本次会话的截图模式（跨屏重发 init-data 时沿用） */
  private captureMode: CaptureMode = 'region'
  /**
   * 逻辑截图会话状态。遮罩窗改为 ordered-in 常驻后 isVisible() 长期为 true，
   * 不再能用物理可见性判断 F1 会话是否进行中。
   */
  private captureSessionActive = false
  /** 会话级取消信号；滚动抓帧与 Esc/F1 生命周期绑定。 */
  private captureSessionAbortController: AbortController | null = null
  /** 当前唯一可交互的遮罩窗；其余屏始终保持全透明、鼠标穿透。 */
  private activeCaptureWindowId: string | null = null
  /** 每个常驻窗口当前激活的 React commit + 双合成帧回执。 */
  private readonly capturePresentationByWindow = new Map<string, CapturePresentationState>()
  /** 单调递增，确保同一会话跨屏切回时也会产生新的呈现令牌。 */
  private capturePresentationRevision = 0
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
        this.capturePrimed.delete(windowId)
        this.capturePending.delete(windowId)
        this.settleCapturePresentation(windowId, false)
        this.resolveCaptureReadyWaiters(windowId)
        if (this.activeCaptureWindowId === windowId) {
          this.abortCaptureSessionWork()
          this.activeCaptureWindowId = null
          this.captureSessionActive = false
        }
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
   * 返回目标窗口本次激活的呈现结果。applyCaptureInit 会在发送
   * init-data 前创建 promise，因此调用方可以在 show/switch 返回后安全取得，
   * 不会错过极快的 renderer ACK，也不需要用超时假定已呈现。
   */
  waitForCapturePresentation(displayId: number, capturedAt: number): Promise<boolean> {
    const windowId = WINDOW_ID.capture(displayId)
    const state = this.capturePresentationByWindow.get(windowId)
    if (
      !state ||
      !this.captureSessionActive ||
      this.activeCaptureWindowId !== windowId ||
      state.displayId !== displayId ||
      state.capturedAt !== capturedAt
    ) {
      return Promise.resolve(false)
    }
    return state.promise
  }

  /** 只接受当前活动遮罩窗对当前会话 token 的回执。 */
  resolveCapturePresentation(
    senderWindow: BrowserWindow,
    payload: CapturePresentedPayload
  ): boolean {
    if (
      !this.isCurrentCaptureSession(senderWindow, payload.displayId, payload.capturedAt) ||
      !Number.isSafeInteger(payload.presentationId)
    ) {
      return false
    }
    const windowId = WINDOW_ID.capture(payload.displayId)
    const state = this.capturePresentationByWindow.get(windowId)
    if (
      !state ||
      state.displayId !== payload.displayId ||
      state.capturedAt !== payload.capturedAt ||
      state.presentationId !== payload.presentationId
    ) {
      return false
    }
    return this.settleCapturePresentation(windowId, true)
  }

  /** 校验 IPC 发送窗口、显示器和会话 token 是否完全匹配当前活动截图。 */
  isCurrentCaptureSession(
    senderWindow: BrowserWindow,
    displayId: number,
    capturedAt: number
  ): boolean {
    if (!Number.isFinite(displayId) || !Number.isFinite(capturedAt)) return false
    const windowId = WINDOW_ID.capture(displayId)
    return (
      this.captureSessionActive &&
      this.activeCaptureWindowId === windowId &&
      this.get(windowId) === senderWindow &&
      this.captureFrames.get(displayId)?.capturedAt === capturedAt
    )
  }

  /** 当前滚动抓帧共享会话取消信号；伪造/过期 sender 无法取得。 */
  getCaptureSessionSignal(
    senderWindow: BrowserWindow,
    displayId: number,
    capturedAt: number
  ): AbortSignal | null {
    if (!this.isCurrentCaptureSession(senderWindow, displayId, capturedAt)) return null
    return this.captureSessionAbortController?.signal ?? null
  }

  /** 非活动/已取消窗的渲染器不得关闭鼠标穿透。 */
  setCaptureWindowIgnoreMouse(senderWindow: BrowserWindow, ignore: boolean): boolean {
    if (
      !this.captureSessionActive ||
      !this.activeCaptureWindowId ||
      this.get(this.activeCaptureWindowId) !== senderWindow
    ) {
      senderWindow.setIgnoreMouseEvents(true)
      return false
    }
    senderWindow.setIgnoreMouseEvents(ignore, { forward: true })
    return true
  }

  /**
   * 实时截帧前以全透明状态激活已预创建的遮罩窗。
   * 这样屏幕内容仍原样可见，但 before-input-event 已能在首帧返回前捕获 Escape。
   */
  armCaptureWindow(displayId: number): boolean {
    const windowId = WINDOW_ID.capture(displayId)
    const win = this.get(windowId)
    if (!win) return false
    const startedAt = performance.now()
    const display = screen.getAllDisplays().find((item) => item.id === displayId)
    if (display) win.setBounds({ ...display.bounds })
    const boundsAt = performance.now()
    this.activateCaptureSession(windowId)
    this.parkCaptureWindows(windowId)
    this.setCaptureWindowFocusable(win, true)
    win.setIgnoreMouseEvents(false)
    const mouseAt = performance.now()
    win.setOpacity(0)
    const opacityAt = performance.now()
    // prepareCapturePool 后窗口已 ordered-in；只在启动准备未完成的降级路径补一次 order-in。
    if (!win.isVisible()) win.showInactive()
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

  /** 注册表中是否存在遮罩窗（含透明停放的池窗）。 */
  hasCaptureWindows(): boolean {
    return this.listByPrefix(WINDOW_ID.capturePrefix).length > 0
  }

  isCaptureWindowReady(displayId: number): boolean {
    return this.captureReady.has(WINDOW_ID.capture(displayId))
  }

  /** 仅热插拔新屏的冷窗口需要等待；常规 F1 窗池始终已就绪。 */
  waitForCaptureWindowReady(displayId: number): Promise<void> {
    return this.waitForCaptureReady(WINDOW_ID.capture(displayId))
  }

  /**
   * 是否有截图会话进行中。
   * 保留旧方法名以稳定调用面；常驻池窗 isVisible() 为 true，这里必须读独立会话状态。
   */
  hasVisibleCaptureWindows(): boolean {
    return this.captureSessionActive
  }

  /**
   * 预创建遮罩窗池：为每个显示器建一个遮罩窗（加载 HTML/JS 但不发 init-data）。
   * 渲染层就绪后窗口以 opacity=0 + 鼠标穿透的状态常驻 ordered-in，
   * app ready 时调一次，显示器热插拔时再调即可；会话进行中时直接跳过。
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
        if (this.captureReady.has(windowId) && !this.captureSessionActive) {
          this.parkCaptureWindow(windowId, existing)
        }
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
   * 启动期准备截图窗池：HTML/React 加载完成后，以全透明、鼠标穿透状态预绘制
   * 两个合成帧。首次 F1 因而只做已有 NSWindow 的 show/focus，不再支付首次
   * WindowServer 注册、GPU surface 创建和 renderer 唤醒成本。
   */
  async prepareCapturePool(): Promise<void> {
    this.ensureCapturePool()
    const captureWindows = this.listByPrefix(WINDOW_ID.capturePrefix)
    await Promise.all(
      captureWindows.map(async ([windowId]) => {
        await this.waitForCaptureReady(windowId)
        await this.primeCaptureWindow(windowId)
      })
    )
  }

  /**
   * 开启/刷新遮罩窗（每个 frame 对应一个显示器，ctxs 与 frames 一一对应）。
   * ctx.cursor !== null 的那一屏即「光标屏」→ 激活 + focus；其余屏透明停放，
   * 供跨屏切换时秒进。已存在的池窗直接复用，不重建 BrowserWindow。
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
        // 统一走 manager 的「停放 / 激活」状态机，避免 factory 暗中 show。
        autoInit: false,
        autoShow: false,
        onReady: (id) => this.markCaptureReady(id)
      })
      this.bindCaptureEscape(win)
      this.register(windowId, win)
      this.applyCaptureInit(windowId, win, { mode, frame, ...ctx }, active)
    })
  }

  /**
   * F1 极速首屏：先用空底图显示当前屏的透明定位层，真实冻结帧随后补入。
   * capturedAt 是本次会话稳定 id，补帧时保持不变可避免 React 重挂载。
   */
  showCapturePlaceholder(
    mode: CaptureMode,
    display: CaptureDisplay,
    ctx: CaptureWindowContext,
    capturedAt: number
  ): CaptureFrame {
    const frame = { ...placeholderFrame(display), capturedAt }
    this.createCaptureWindows(mode, [frame], [ctx])
    return frame
  }

  /**
   * 只为非活动显示器登记轻量占位帧，不向渲染器发大图，也不改变窗口状态。
   * 光标真正进入该屏时，reactivateCaptureWindow 才发送 init-data 并激活。
   */
  seedCapturePlaceholder(
    mode: CaptureMode,
    display: CaptureDisplay,
    capturedAt: number
  ): CaptureFrame {
    this.captureMode = mode
    const frame = { ...placeholderFrame(display), capturedAt }
    this.captureFrames.set(display.id, frame)
    return frame
  }

  /** 更新真实冻结帧，同时保留遮罩窗当前（或排队中的）显隐意图。 */
  refreshCaptureFrame(
    mode: CaptureMode,
    frame: CaptureFrame,
    ctx: CaptureWindowContext
  ): boolean {
    this.captureMode = mode
    this.captureFrames.set(frame.displayId, frame)
    const windowId = WINDOW_ID.capture(frame.displayId)
    const win = this.get(windowId)
    if (!win) return false
    const show =
      this.capturePending.get(windowId)?.show ?? this.activeCaptureWindowId === windowId
    return this.applyCaptureInit(windowId, win, { mode, frame, ...ctx }, show, false)
  }

  /** 原生抓屏用的 NSView 句柄；仅由主进程内部传给可信 native helper。 */
  getCaptureWindowNativeHandle(displayId: number): Buffer | null {
    const win = this.get(WINDOW_ID.capture(displayId))
    if (!win) return null
    try {
      return win.getNativeWindowHandle()
    } catch {
      return null
    }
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
    if (!this.captureSessionActive || !this.captureFrames.has(displayId)) return false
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
    const show =
      this.capturePending.get(windowId)?.show ?? this.activeCaptureWindowId === windowId
    return this.applyCaptureInit(
      windowId,
      win,
      { mode: this.captureMode, frame, ...ctx },
      show,
      false
    )
  }

  /**
   * 透明停放遮罩窗（保留 ordered-in 合成面）。
   * @param exceptDisplayId 跨屏切换时保留目标窗为活动窗。
   */
  hideCaptureWindows(exceptDisplayId?: number): void {
    const keepId = exceptDisplayId === undefined ? null : WINDOW_ID.capture(exceptDisplayId)
    this.parkCaptureWindows(keepId)
    if (keepId === null) {
      this.abortCaptureSessionWork()
      this.captureSessionActive = false
      this.activeCaptureWindowId = null
    }
  }

  /** 结束截图会话：透明停放全部遮罩窗 + 丢弃本次会话数据。 */
  endCaptureSession(): void {
    // 先让 React 卸载会话，立即释放 Retina 全屏图与 Canvas。
    this.broadcastToCaptureWindows(IPC.CaptureReset, null)
    this.hideCaptureWindows()
    this.resolveAllCapturePresentations(false)
    this.capturePending.clear()
    this.captureFrames.clear()
  }

  /** 销毁全部遮罩窗（窗池一并回收；常规取消请用 endCaptureSession） */
  closeCaptureWindows(): void {
    this.abortCaptureSessionWork()
    this.captureSessionActive = false
    this.activeCaptureWindowId = null
    this.resolveAllCapturePresentations(false)
    this.capturePending.clear()
    this.captureFrames.clear()
    this.closeByPrefix(WINDOW_ID.capturePrefix)
  }

  /** 滚动截图抓帧时临时隐藏遮罩，避免把遮罩自身截进去 */
  setCaptureWindowsOpacity(opacity: number): void {
    if (!this.captureSessionActive || !this.activeCaptureWindowId) return
    this.get(this.activeCaptureWindowId)?.setOpacity(opacity)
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
    if (!this.captureSessionActive || !this.activeCaptureWindowId) return
    this.get(this.activeCaptureWindowId)?.webContents.send(channel, payload)
  }

  /** 渲染层就绪：标记 + 冲刷排队中的 init-data */
  private markCaptureReady(windowId: string): void {
    this.captureReady.add(windowId)
    this.resolveCaptureReadyWaiters(windowId)
    const pending = this.capturePending.get(windowId)
    if (!pending) {
      const idleWindow = this.get(windowId)
      if (idleWindow) this.parkCaptureWindow(windowId, idleWindow)
      return
    }
    this.capturePending.delete(windowId)
    const win = this.get(windowId)
    if (!win) return
    this.applyCaptureInit(
      windowId,
      win,
      pending.data,
      pending.show,
      pending.renewPresentation
    )
  }

  private waitForCaptureReady(windowId: string): Promise<void> {
    if (this.captureReady.has(windowId) || !this.get(windowId)) return Promise.resolve()
    return new Promise((resolve) => {
      const waiters = this.captureReadyWaiters.get(windowId) ?? new Set()
      waiters.add(resolve)
      this.captureReadyWaiters.set(windowId, waiters)
    })
  }

  private resolveCaptureReadyWaiters(windowId: string): void {
    const waiters = this.captureReadyWaiters.get(windowId)
    if (!waiters) return
    this.captureReadyWaiters.delete(windowId)
    for (const resolve of waiters) resolve()
  }

  private async primeCaptureWindow(windowId: string): Promise<void> {
    if (this.capturePrimed.has(windowId)) return
    const win = this.get(windowId)
    if (!win) return

    const startedAt = performance.now()
    win.setIgnoreMouseEvents(true)
    win.setOpacity(0)
    this.setCaptureWindowFocusable(win, false)
    win.showInactive()
    try {
      await win.webContents.executeJavaScript(
        'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))'
      )
    } finally {
      if (!win.isDestroyed()) {
        this.parkCaptureWindow(windowId, win)
      }
    }
    this.capturePrimed.add(windowId)
    if (process.env['SNIPMATE_CAPTURE_PERF'] === '1') {
      console.info(
        `[capture:perf] primed window=${windowId} total=${(performance.now() - startedAt).toFixed(1)}ms`
      )
    }
  }

  /**
   * 推送 init-data 并同步活动/停放状态；渲染层未就绪时排队。
   * @returns 渲染层已就绪且目标窗已激活时为 true。
   */
  private applyCaptureInit(
    windowId: string,
    win: BrowserWindow,
    data: CaptureInitData,
    show: boolean,
    renewPresentation = show
  ): boolean {
    if (!this.captureReady.has(windowId)) {
      this.capturePending.set(windowId, { data, show, renewPresentation })
      return false
    }
    if (show) {
      const currentPresentation = this.capturePresentationByWindow.get(windowId)
      const canReusePresentation =
        !renewPresentation &&
        this.captureSessionActive &&
        this.activeCaptureWindowId === windowId &&
        currentPresentation?.displayId === data.frame.displayId &&
        currentPresentation.capturedAt === data.frame.capturedAt

      if (canReusePresentation) {
        // 真实帧/窗口矩形是当前激活的数据更新，不是新的窗口呈现。
        // 保留原 presentationId，避免取消正在等待的双 rAF ACK。
        win.webContents.send(IPC.CaptureInitData, {
          ...data,
          presentationId: currentPresentation.presentationId
        })
        return true
      }

      this.activateCaptureSession(windowId)
      this.parkCaptureWindows(windowId)
      this.setCaptureWindowFocusable(win, true)
      win.setIgnoreMouseEvents(false)
      win.setOpacity(1)
      // 正常路径中窗口已常驻 ordered-in，不再每轮 orderOut/orderIn。
      if (!win.isVisible()) win.showInactive()
      const outgoing = this.beginCapturePresentation(windowId, data)
      win.webContents.send(IPC.CaptureInitData, outgoing)
      win.focus()
    } else {
      win.webContents.send(IPC.CaptureInitData, data)
      this.parkCaptureWindow(windowId, win)
    }
    return show
  }

  private parkCaptureWindows(exceptWindowId: string | null): void {
    for (const [windowId, win] of this.listByPrefix(WINDOW_ID.capturePrefix)) {
      if (windowId !== exceptWindowId) this.parkCaptureWindow(windowId, win)
    }
  }

  /** 保留 NSWindow 与 Chromium surface，但完全不影响桌面输入和视觉。 */
  private parkCaptureWindow(windowId: string, win: BrowserWindow): void {
    this.cancelCapturePresentation(windowId)
    if (win.isDestroyed()) return
    win.setOpacity(0)
    win.setIgnoreMouseEvents(true)
    this.setCaptureWindowFocusable(win, false)
    if (!win.isVisible()) win.showInactive()
  }

  private setCaptureWindowFocusable(win: BrowserWindow, focusable: boolean): void {
    win.setFocusable(focusable)
  }

  private activateCaptureSession(windowId: string): void {
    if (!this.captureSessionActive || !this.captureSessionAbortController) {
      this.abortCaptureSessionWork()
      this.captureSessionAbortController = new AbortController()
    }
    this.captureSessionActive = true
    this.activeCaptureWindowId = windowId
  }

  private abortCaptureSessionWork(): void {
    this.captureSessionAbortController?.abort()
    this.captureSessionAbortController = null
  }

  /** 先建立状态再发 IPC，从根本上消除 ACK 抢跑窗口。 */
  private beginCapturePresentation(windowId: string, data: CaptureInitData): CaptureInitData {
    this.cancelCapturePresentation(windowId)
    const presentationId = ++this.capturePresentationRevision
    let resolve!: (presented: boolean) => void
    const promise = new Promise<boolean>((done) => {
      resolve = done
    })
    let state!: CapturePresentationState
    const watchdog = setTimeout(() => {
      if (this.capturePresentationByWindow.get(windowId) !== state || state.settled) return
      this.settleCapturePresentation(windowId, false)
      if (this.captureSessionActive && this.activeCaptureWindowId === windowId) {
        console.warn(`[capture] 定位层呈现超时，已取消会话: ${windowId}`)
        this.captureCancelHandler?.()
      }
    }, CAPTURE_PRESENTATION_WATCHDOG_MS)
    watchdog.unref()
    state = {
      displayId: data.frame.displayId,
      capturedAt: data.frame.capturedAt,
      presentationId,
      promise,
      resolve,
      settled: false,
      watchdog
    }
    this.capturePresentationByWindow.set(windowId, state)
    return { ...data, presentationId }
  }

  private settleCapturePresentation(windowId: string, presented: boolean): boolean {
    const state = this.capturePresentationByWindow.get(windowId)
    if (!state || state.settled) return false
    state.settled = true
    clearTimeout(state.watchdog)
    state.resolve(presented)
    return true
  }

  private cancelCapturePresentation(windowId: string): void {
    this.settleCapturePresentation(windowId, false)
    this.capturePresentationByWindow.delete(windowId)
  }

  private resolveAllCapturePresentations(presented: boolean): void {
    for (const windowId of this.capturePresentationByWindow.keys()) {
      this.settleCapturePresentation(windowId, presented)
    }
    this.capturePresentationByWindow.clear()
  }

  private bindCaptureEscape(win: BrowserWindow): void {
    win.webContents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || input.key !== 'Escape') return
      event.preventDefault()
      this.captureCancelHandler?.()
    })
    win.webContents.on('render-process-gone', () => {
      this.recoverCaptureRenderer(win)
    })
    win.on('unresponsive', () => {
      this.recoverCaptureRenderer(win)
    })
  }

  /** 渲染器崩溃/卡死时取消 waiter 并重建常驻窗，下次 F1 不会永久被锁。 */
  private recoverCaptureRenderer(win: BrowserWindow): void {
    const entry = this.listByPrefix(WINDOW_ID.capturePrefix).find(([, item]) => item === win)
    if (!entry) return
    const [windowId] = entry
    this.captureReady.delete(windowId)
    this.capturePrimed.delete(windowId)
    this.capturePending.delete(windowId)
    this.cancelCapturePresentation(windowId)
    const wasActive = this.activeCaptureWindowId === windowId
    if (!win.isDestroyed()) win.destroy()
    if (wasActive) this.captureCancelHandler?.()
    if (!this.isQuitting) {
      void this.prepareCapturePool().catch((error: unknown) => {
        console.warn('[capture] 重建定位层失败:', error)
      })
    }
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
    for (const windowId of this.captureReadyWaiters.keys()) {
      this.resolveCaptureReadyWaiters(windowId)
    }
    this.capturePrimed.clear()
    this.capturePending.clear()
    this.captureFrames.clear()
  }
}
