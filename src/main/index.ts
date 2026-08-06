/**
 * 主进程入口：app 生命周期、单实例锁、模块装配与动作编排。
 * 无主窗口，启动即常驻托盘。
 *
 * 单实例约定：未拿到锁的第二实例只调用 app.quit() 并立即返回，
 * 绝不执行任何装配逻辑（否则会重复建托盘、抢注快捷键并弹出误导性失败通知）。
 */
import { Notification, app, clipboard, dialog, screen, shell } from 'electron'
import { IPC } from '../shared/ipc'
import type { CaptureCursorPayload, CaptureHotkeyPayload } from '../shared/ipc'
import { CURSOR_POLL_MS } from '../shared/constants'
import type { CaptureFrame, CaptureMode, Point, Rect } from '../shared/types'
import type { CaptureWindowContext } from './windows/capture-window'
import { CaptureService } from './capture'
import { IpcRouter } from './ipc'
import { SettingsStore } from './settings'
import { ShortcutManager } from './shortcuts'
import { TrayController } from './tray'
import { TranslationService } from './translation'
import { WindowManager } from './windows/manager'
import { windowDetector } from './window-detector'

/** 首屏显示后再启动非关键工作，避免与全分辨率 PNG 编码争抢 CPU。 */
const CAPTURE_WINDOW_REFRESH_DELAY_MS = 120

// ---------- 单实例锁（Electron 官方模式：未获锁即退出，不做任何初始化） ----------

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  bootstrap()
}

/** 首实例装配：模块实例化 + 动作编排 + 生命周期绑定 */
function bootstrap(): void {
  // macOS 窗口枚举不依赖 screen API，尽可能与 Electron 启动并行，
  // 避免用户启动后立即按 F1 时才冷启动 osascript/JXA。
  if (process.platform === 'darwin') windowDetector.warmUp()

  const settingsStore = new SettingsStore()
  const captureService = new CaptureService()
  const windowManager = new WindowManager()
  const translationService = new TranslationService(() => settingsStore.get())

  // ---------- 截图会话状态（跨屏实时跟随） ----------

  /** 本次会话各显示器的冻结帧 + 窗口探测结果（跨屏切换时秒取，无需重截） */
  const captureCache = new Map<number, { frame: CaptureFrame; windows: Rect[] }>()
  /** 会话序号：递增即作废进行中的异步抓帧，避免旧结果污染新会话。 */
  let captureSeq = 0
  /** 光标轮询定时器（仅 region 模式启用，见 startCursorPoll 注释） */
  let cursorPollTimer: ReturnType<typeof setInterval> | null = null
  /** 当前激活（可见）的遮罩窗所在显示器 id */
  let activeDisplayId = -1
  /** 当前会话正在启动，用独立门禁阻止重复快捷键并发。 */
  let captureStarting = false
  /** 首屏后的窗口缓存刷新；Esc/新 F1 可在它启动前取消。 */
  let windowRefreshTimer: ReturnType<typeof setTimeout> | null = null
  /** 当前 F1 会话的取消信号；Esc 立即作废等待中的抓帧和编码。 */
  let captureAbortController: AbortController | null = null
  /** displayId -> 会话序号，防止旧 finally 误删新 F1 的冻结标记。 */
  const captureFreezePending = new Map<number, number>()

  function sameRects(a: Rect[], b: Rect[]): boolean {
    return (
      a.length === b.length &&
      a.every((rect, i) => {
        const other = b[i]
        return (
          !!other &&
          rect.x === other.x &&
          rect.y === other.y &&
          rect.width === other.width &&
          rect.height === other.height
        )
      })
    )
  }

  /** macOS 屏幕录制权限门禁：缺失时弹引导并返回 false */
  async function ensureScreenPermission(): Promise<boolean> {
    if (process.platform !== 'darwin') return true
    const status = captureService.checkPermission()
    if (status === 'granted') return true
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      message: 'SnipMate 需要"屏幕录制"权限',
      detail:
        '请在 系统设置 → 隐私与安全性 → 屏幕录制 中勾选 SnipMate，' +
        '授权后需重新启动应用才能生效。',
      buttons: ['打开系统设置', '取消'],
      defaultId: 0,
      cancelId: 1
    })
    if (response === 0) {
      void shell.openExternal(
        'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
      )
    }
    return false
  }

  /** macOS 辅助功能权限提示（仅一次，不阻塞） */
  let accessibilityPrompted = false
  let accessibilityPromptTimer: ReturnType<typeof setTimeout> | null = null
  function maybePromptAccessibility(): void {
    if (accessibilityPrompted) return
    accessibilityPrompted = true
    if (process.platform !== 'darwin') return
    if (windowDetector.hasPermission()) return
    // 首次缺少辅助功能权限时引导授权（非阻塞，不影响截图流程）
    void dialog.showMessageBox({
      type: 'info',
      message: 'SnipMate 需要"辅助功能"权限',
      detail:
        '用于按窗口智能定位选区。请在 系统设置 → 隐私与安全性 → 辅助功能 中勾选 SnipMate。' +
        '授权前截图功能正常使用，仅窗口定位暂时不可用。',
      buttons: ['打开系统设置', '稍后'],
      defaultId: 0,
      cancelId: 1
    }).then(({ response }) => {
      if (response === 0) {
        void shell.openExternal(
          'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
        )
      }
    })
  }

  /** 权限对话绝不进入 F1 热路径；截图忙时延后到下一个空闲时段。 */
  function scheduleAccessibilityPrompt(): void {
    if (process.platform !== 'darwin' || accessibilityPrompted || windowManager.isQuitting) return
    if (accessibilityPromptTimer) clearTimeout(accessibilityPromptTimer)
    accessibilityPromptTimer = setTimeout(() => {
      accessibilityPromptTimer = null
      if (captureStarting || windowManager.hasVisibleCaptureWindows()) {
        scheduleAccessibilityPrompt()
        return
      }
      maybePromptAccessibility()
    }, 1500)
  }

  /** 由缓存构建某屏的遮罩窗上下文；cursor 换算为该屏的 display-relative DIP */
  function buildCtxForDisplay(displayId: number, globalPoint: Point): CaptureWindowContext | null {
    const cached = captureCache.get(displayId)
    if (!cached) return null
    const { bounds } = cached.frame.display
    return {
      windows: cached.windows,
      cursor: { x: globalPoint.x - bounds.x, y: globalPoint.y - bounds.y }
    }
  }

  /**
   * 光标轮询：遮罩窗打开期间以 CURSOR_POLL_MS 为周期读取全局光标。
   *  - 跨屏：透明停放原窗、激活目标常驻窗并重发 init-data；
   *  - 屏内 + 跨屏：一律广播 capture:cursor，渲染层据此实时重算选区。
   * 之所以由主进程驱动而非渲染层 mousemove：鼠标移出本屏后本屏窗口收不到 mousemove，
   * 多屏场景必然失跟；主进程轮询是唯一可靠且跨屏一致的数据源。
   */
  function startCursorPoll(seq: number, mode: CaptureMode, signal: AbortSignal): void {
    stopCursorPoll()
    // startCapture 已记录真正显示出来的屏幕。等待截帧期间即使光标跨屏，也不能在这里
    // 直接覆盖，否则首轮 poll 会误以为目标屏已激活，从而永远不执行 switchActiveDisplay。
    if (activeDisplayId < 0) {
      activeDisplayId = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).id
    }
    cursorPollTimer = setInterval(() => {
      const point = screen.getCursorScreenPoint()
      const display = screen.getDisplayNearestPoint(point)
      if (display.id !== activeDisplayId) {
        const ctx = buildCtxForDisplay(display.id, point)
        if (ctx && windowManager.switchActiveDisplay(display.id, ctx)) {
          activeDisplayId = display.id
          const cached = captureCache.get(display.id)
          if (cached && !cached.frame.dataURL && !captureFreezePending.has(display.id)) {
            // IPC 回执最早也要等下一个渲染帧，因此在同一主进程调用栈
            // 中登记等待器不会错过回执。
            const presentation = windowManager.waitForCapturePresentation(
              display.id,
              cached.frame.capturedAt
            )
            void freezeDisplayOnDemand(display, seq, mode, signal, presentation)
          }
        }
      }
      const payload: CaptureCursorPayload = { point, displayId: display.id }
      windowManager.broadcastToCaptureWindows(IPC.CaptureCursor, payload)
    }, CURSOR_POLL_MS)
  }

  function stopCursorPoll(): void {
    if (cursorPollTimer) {
      clearInterval(cursorPollTimer)
      cursorPollTimer = null
    }
  }

  function clearDeferredCaptureWork(): void {
    if (windowRefreshTimer) {
      clearTimeout(windowRefreshTimer)
      windowRefreshTimer = null
    }
  }

  /**
   * 结束截图会话：停轮询 + 作废预取 + 隐藏（而非销毁）全部遮罩窗。
   * 窗池保留是 F1 秒开的关键——下次只需 show + 重发 init-data。
   */
  function endCapture(): void {
    stopCursorPoll()
    clearDeferredCaptureWork()
    windowDetector.cancelRefresh()
    captureAbortController?.abort()
    captureAbortController = null
    captureSeq += 1
    captureStarting = false
    captureFreezePending.clear()
    captureCache.clear()
    activeDisplayId = -1
    windowManager.endCaptureSession()
  }

  windowManager.setCaptureCancelHandler(endCapture)

  /** 其他屏只登记轻量占位帧；光标真正进入时才抓取像素。 */
  function seedOtherDisplayPlaceholders(
    mode: CaptureMode,
    activeId: number,
    capturedAt: number
  ): void {
    for (const display of screen.getAllDisplays()) {
      if (display.id === activeId || captureCache.has(display.id)) continue
      const windows = windowDetector.getCachedWindows(display) ?? []
      const frame = windowManager.seedCapturePlaceholder(mode, display, capturedAt)
      captureCache.set(display.id, { frame, windows })
    }
  }

  /**
   * 首屏已 show 后才刷新窗口矩形。一次全局枚举完成后，
   * 同步校准本会话已缓存的所有显示器，不更换冻结帧。
   */
  function scheduleWindowContextRefresh(
    seq: number,
    mode: CaptureMode,
    display: Electron.Display,
    cursorRel: Point
  ): void {
    windowRefreshTimer = setTimeout(() => {
      windowRefreshTimer = null
      if (seq !== captureSeq) return
      void windowDetector.refreshWindows(display).then((latestActive) => {
        if (seq !== captureSeq) return
        const point = screen.getCursorScreenPoint()
        const cursorDisplayId = screen.getDisplayNearestPoint(point).id

        for (const item of screen.getAllDisplays()) {
          const cached = captureCache.get(item.id)
          if (!cached) continue
          const latest =
            item.id === display.id
              ? latestActive
              : windowDetector.getCachedWindows(item) ?? cached.windows
          if (sameRects(cached.windows, latest)) continue
          captureCache.set(item.id, { frame: cached.frame, windows: latest })

          // 未进入过的副屏只保留主进程缓存，不提前唤醒其渲染会话。
          if (!cached.frame.dataURL && activeDisplayId !== item.id) continue

          const cursor =
            mode === 'scroll'
              ? item.id === display.id
                ? cursorRel
                : null
              : activeDisplayId === item.id && cursorDisplayId === item.id
                ? { x: point.x - item.bounds.x, y: point.y - item.bounds.y }
                : null
          windowManager.refreshCaptureContext(item.id, { windows: latest, cursor })
        }
      })
    }, CAPTURE_WINDOW_REFRESH_DELAY_MS)
  }

  /**
   * 定位层保持可见时抓取它下方的真实屏幕。新版 macOS helper 走无闪烁路径；
   * helper 不可用或异常时才短暂透明化遮罩，优先保证最终截图内容正确。
   */
  async function grabBehindVisibleCapture(
    displayId: number,
    seq: number,
    signal: AbortSignal
  ): Promise<CaptureFrame | null> {
    if (seq !== captureSeq || signal.aborted) return null

    const nativeHandle = windowManager.getCaptureWindowNativeHandle(displayId)
    if (nativeHandle) {
      const cleanCapture = await captureService.grabDisplayBelowWindow(
        displayId,
        nativeHandle,
        signal
      )
      // 旧会话在 await 期间可能已被 Esc 作废；不得继续改变新会话窗口透明度。
      if (seq !== captureSeq || signal.aborted) return null
      if (cleanCapture.status === 'captured') return cleanCapture.frame
      // 排队期间被更新的跨屏/F1 请求替代，不是原生能力失败；
      // 直接丢弃才能避免误走透明窗 + desktopCapturer 的昂贵兜底。
      if (cleanCapture.status === 'cancelled') return null
    }

    if (seq !== captureSeq || signal.aborted) return null
    windowManager.setCaptureWindowsOpacity(0)
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 32))
      if (seq !== captureSeq || signal.aborted) return null
      const fallback = await captureService.grabDisplayForSession(displayId, signal)
      if (seq !== captureSeq || signal.aborted) return null
      return fallback.status === 'captured' ? fallback.frame : null
    } finally {
      // Esc 后可能已有新一轮 F1，旧请求不能改动新会话的透明度。
      if (seq === captureSeq) windowManager.setCaptureWindowsOpacity(1)
    }
  }

  /** 光标首次进入占位屏后，在定位层呈现完成后按需补真实冻结帧。 */
  async function freezeDisplayOnDemand(
    display: Electron.Display,
    seq: number,
    mode: CaptureMode,
    signal: AbortSignal,
    presentation: Promise<boolean>
  ): Promise<void> {
    if (captureFreezePending.has(display.id)) return
    captureFreezePending.set(display.id, seq)
    try {
      const presented = await presentation
      if (seq !== captureSeq || signal.aborted || activeDisplayId !== display.id) return
      if (process.env['SNIPMATE_CAPTURE_PERF'] === '1') {
        console.info(
          `[capture:perf] on-demand-presentation display=${display.id} ` +
            `ack=${presented ? 'renderer' : 'cancelled'}`
        )
      }
      // 窗口已被 Esc 结束或跨屏停放，不得把“未呈现”当成超时降级
      // 继续占用 WindowServer。再次激活该屏时会生成新 presentationId。
      if (!presented) return
      const fresh = await grabBehindVisibleCapture(display.id, seq, signal)
      if (!fresh || seq !== captureSeq || signal.aborted) return
      const cached = captureCache.get(display.id)
      if (!cached) return
      const frame = { ...fresh, capturedAt: cached.frame.capturedAt }
      captureCache.set(display.id, { frame, windows: cached.windows })

      const point = screen.getCursorScreenPoint()
      const cursorDisplay = screen.getDisplayNearestPoint(point)
      const cursor =
        activeDisplayId === display.id && cursorDisplay.id === display.id
          ? { x: point.x - display.bounds.x, y: point.y - display.bounds.y }
          : null
      windowManager.refreshCaptureFrame(mode, frame, { windows: cached.windows, cursor })
    } catch (error) {
      if (seq === captureSeq && !signal.aborted) {
        console.warn(`[capture] 显示器 ${display.id} 按需冻结失败：`, error)
      }
    } finally {
      if (captureFreezePending.get(display.id) === seq) {
        captureFreezePending.delete(display.id)
      }
    }
  }

  /**
   * 截图编排：权限门禁 → 同步快取光标/窗口 → 立即显示透明定位层 → 异步补真实冻结帧。
   * 定位层不再等待整屏捕获、PNG 编码和 Base64，因此 F1 的可见反馈只包含同步系统调用
   * 与常驻 BrowserWindow 的状态切换；外部窗口枚举和其他屏像素捕获不进入热路径。
   *
   * scroll 模式降级：不做跨屏跟随（选区确认后鼠标要去滚动下层页面，
   * 此时切窗会打断滚动），因此不启动跨屏轮询，行为与改造前一致。
   */
  async function startCapture(mode: CaptureMode): Promise<void> {
    // 窗池化后注册表里恒有隐藏遮罩窗，防重入必须只看「可见」窗
    if (
      windowManager.isQuitting ||
      captureService.isShuttingDown() ||
      captureStarting ||
      windowManager.hasVisibleCaptureWindows()
    ) {
      return
    }
    captureStarting = true
    clearDeferredCaptureWork()
    let seq: number | null = null
    const captureStartedAt = performance.now()
    let locatedAt: number | null = null

    try {
      if (!(await ensureScreenPermission())) return
      if (windowManager.isQuitting || captureService.isShuttingDown()) return

      // 同步快取 F1 瞬间的光标和显示器；定位语义不受后续异步操作期间移动影响。
      const cursorScreen = screen.getCursorScreenPoint()
      const display = screen.getDisplayNearestPoint(cursorScreen)
      const cursorRel: Point = {
        x: cursorScreen.x - display.bounds.x,
        y: cursorScreen.y - display.bounds.y
      }

      captureSeq += 1
      seq = captureSeq
      captureAbortController?.abort()
      const controller = new AbortController()
      captureAbortController = controller
      captureCache.clear()
      const windows = windowDetector.getCachedWindows(display) ?? []
      const sessionCapturedAt = Date.now()
      const instantLocate = captureService.supportsCaptureBelowWindow()

      let frame: CaptureFrame
      if (instantLocate) {
        const placeholder = windowManager.showCapturePlaceholder(
          mode,
          display,
          { windows, cursor: cursorRel },
          sessionCapturedAt
        )
        captureCache.set(display.id, { frame: placeholder, windows })
        if (!windowManager.isCaptureWindowReady(display.id)) {
          // 显示器热插拔后用户可能在新 renderer 加载期间立即按 F1。
          // 只有这条罕见冷路径等待 ready；否则会得到 false waiter，
          // 窗口稍后虽显示但永远无人补入真实帧。
          await windowManager.waitForCaptureWindowReady(display.id)
          if (seq !== captureSeq || controller.signal.aborted) return
        }
        // WindowManager 在发送 init-data 前已创建本次激活的 promise，
        // show 返回后再取也不会错过极快的 renderer ACK。
        const presentation = windowManager.waitForCapturePresentation(
          display.id,
          sessionCapturedAt
        )
        if (mode !== 'scroll') {
          seedOtherDisplayPlaceholders(mode, display.id, sessionCapturedAt)
        }
        activeDisplayId = display.id
        locatedAt = performance.now()
        if (mode !== 'scroll') startCursorPoll(seq, mode, controller.signal)

        captureFreezePending.set(display.id, seq)
        const presentationStartedAt = performance.now()
        try {
          const presented = await presentation
          if (seq !== captureSeq || controller.signal.aborted) return
          if (process.env['SNIPMATE_CAPTURE_PERF'] === '1') {
            console.info(
              `[capture:perf] presentation display=${display.id} ` +
                `ack=${presented ? 'renderer' : 'cancelled'} ` +
                `wait=${(performance.now() - presentationStartedAt).toFixed(1)}ms`
            )
          }
          if (!presented) return
          const fresh = await grabBehindVisibleCapture(display.id, seq, controller.signal)
          if (!fresh || seq !== captureSeq) return
          frame = { ...fresh, capturedAt: sessionCapturedAt }
        } finally {
          if (captureFreezePending.get(display.id) === seq) {
            captureFreezePending.delete(display.id)
          }
        }
      } else {
        // 旧 helper / 非 macOS 平台保留原来的正确性优先路径。
        windowManager.armCaptureWindow(display.id)
        const fallback = await captureService.grabDisplayForSession(
          display.id,
          controller.signal
        )
        if (fallback.status === 'cancelled') return
        if (fallback.status !== 'captured') throw new Error('无法捕获当前显示器')
        frame = fallback.frame
      }
      if (seq !== captureSeq) return // 期间已被取消

      captureCache.set(display.id, { frame, windows })
      if (instantLocate) {
        const point = screen.getCursorScreenPoint()
        const currentDisplay = screen.getDisplayNearestPoint(point)
        const cursor =
          currentDisplay.id === display.id
            ? { x: point.x - display.bounds.x, y: point.y - display.bounds.y }
            : null
        windowManager.refreshCaptureFrame(mode, frame, { windows, cursor })
      } else {
        activeDisplayId = display.id
        windowManager.createCaptureWindows(mode, [frame], [{ windows, cursor: cursorRel }])
        if (mode !== 'scroll') {
          seedOtherDisplayPlaceholders(mode, display.id, sessionCapturedAt)
        }
        locatedAt = performance.now()
      }
      if (process.env['SNIPMATE_CAPTURE_PERF'] === '1') {
        console.info(
          `[capture:perf] F1 display=${display.id} locate=${((locatedAt ?? performance.now()) - captureStartedAt).toFixed(1)}ms ` +
            `frame=${(performance.now() - captureStartedAt).toFixed(1)}ms ` +
            `cachedWindows=${windows.length}`
        )
      }

      if (mode !== 'scroll') {
        if (!instantLocate) startCursorPoll(seq, mode, controller.signal)
      }
      scheduleWindowContextRefresh(seq, mode, display, cursorRel)
    } catch (err) {
      // 被 Esc/新会话作废的旧请求即使稍后 reject，也不得弹失败通知干扰新会话。
      if (seq !== null && seq !== captureSeq) return
      endCapture()
      console.error('[capture] 截帧失败：', err)
      if (Notification.isSupported()) {
        new Notification({ title: 'SnipMate 截图失败', body: String(err) }).show()
      }
    } finally {
      // 旧会话的 finally 可能晚于 Esc 后的新 F1，不能把新会话门禁误清。
      if (seq === null || seq === captureSeq) captureStarting = false
    }
  }

  /** 取色编排：光标所在显示器截帧 → 开取色窗 */
  async function openPicker(): Promise<void> {
    if (windowManager.isQuitting || captureService.isShuttingDown()) return
    if (!(await ensureScreenPermission())) return
    if (windowManager.isQuitting || captureService.isShuttingDown()) return
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const capture = await captureService.grabDisplayForSession(display.id)
    if (
      capture.status !== 'captured' ||
      windowManager.isQuitting ||
      captureService.isShuttingDown()
    ) {
      return
    }
    windowManager.createPickerWindow(capture.frame)
  }

  /** 从剪贴板贴图（全局 F3 / 托盘"贴图"） */
  function pinFromClipboard(): void {
    const img = clipboard.readImage()
    if (img.isEmpty()) {
      if (Notification.isSupported()) {
        new Notification({ title: 'SnipMate', body: '剪贴板中没有图片，先截一张吧（F1）' }).show()
      }
      return
    }
    const size = img.getSize()
    windowManager.createPinWindow({
      dataURL: img.toDataURL(),
      size: { width: size.width, height: size.height },
      scaleFactor: 1
    })
    trayController.rebuildMenu()
  }

  /**
   * 贴图快捷键：遮罩可见时转发给「可见」遮罩窗（渲染层走"选区→贴图"出口），否则剪贴板贴图。
   * 只发可见窗：隐藏池窗可能残留上次激活的选区，广播过去会重复贴图。
   */
  function pinHotkey(): void {
    if (windowManager.hasVisibleCaptureWindows()) {
      const payload: CaptureHotkeyPayload = { action: 'pin' }
      windowManager.broadcastToVisibleCaptureWindows(IPC.CaptureHotkey, payload)
      return
    }
    pinFromClipboard()
  }

  /** 关闭贴图快捷键：关掉最近创建的贴图窗并刷新托盘菜单 */
  function closeTopPin(): void {
    windowManager.closeTopPin()
    trayController.rebuildMenu()
  }

  function quit(): void {
    windowManager.isQuitting = true
    app.quit()
  }

  /** 仅显式设置环境变量时运行，用真实 Electron/系统截屏通道量化连续 F1 耗时。 */
  async function runCaptureBenchmark(): Promise<void> {
    const rounds = 6
    const samples: number[] = []
    const holdMs = Number(process.env['SNIPMATE_CAPTURE_BENCHMARK_HOLD_MS'] ?? 100)
    const gapMs = Number(process.env['SNIPMATE_CAPTURE_BENCHMARK_GAP_MS'] ?? 120)
    const cancelAfterMs = Number(process.env['SNIPMATE_CAPTURE_BENCHMARK_CANCEL_MS'] ?? 0)
    const pendingCaptures: Promise<void>[] = []
    for (let i = 0; i < rounds; i += 1) {
      const startedAt = performance.now()
      const capture = startCapture('region')
      if (cancelAfterMs <= 0) {
        await capture
      } else {
        // 压力模式：只等定位窗真正 visible，不等后台冻结帧，制造旧/新会话重叠。
        while (
          !windowManager.hasVisibleCaptureWindows() &&
          performance.now() - startedAt < 250
        ) {
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      }
      const elapsed = performance.now() - startedAt
      if (!windowManager.hasVisibleCaptureWindows()) {
        console.error('[capture:benchmark] aborted: capture window was not shown')
        quit()
        return
      }
      samples.push(elapsed)
      const waitBeforeCancel = cancelAfterMs > 0 ? cancelAfterMs : holdMs
      await new Promise((resolve) => setTimeout(resolve, waitBeforeCancel))
      endCapture()
      pendingCaptures.push(capture)
      await new Promise((resolve) => setTimeout(resolve, gapMs))
    }
    await Promise.all(pendingCaptures)
    const avg = samples.reduce((sum, value) => sum + value, 0) / samples.length
    console.info(
      `[capture:benchmark] mode=${cancelAfterMs > 0 ? 'rapid-cancel' : 'complete-frame'} ` +
        `samples=${samples.map((value) => value.toFixed(1)).join(',')}ms ` +
        `avg=${avg.toFixed(1)}ms min=${Math.min(...samples).toFixed(1)}ms ` +
        `max=${Math.max(...samples).toFixed(1)}ms`
    )
    quit()
  }

  const shortcutManager = new ShortcutManager({
    startRegionCapture: () => void startCapture('region'),
    pinHotkey,
    openPicker: () => void openPicker(),
    closeTopPin,
    startScrollCapture: () => void startCapture('scroll')
  })

  const trayController = new TrayController(settingsStore, windowManager, {
    startRegionCapture: () => void startCapture('region'),
    startScrollCapture: () => void startCapture('scroll'),
    pinFromClipboard,
    openPicker: () => void openPicker(),
    showSettings: () => windowManager.showSettingsWindow(),
    quit
  })

  const ipcRouter = new IpcRouter({
    captureService,
    windowManager,
    settingsStore,
    shortcutManager,
    trayController,
    translationService,
    actions: { startCapture, openPicker, endCapture }
  })

  // ---------- 生命周期 ----------

  void app.whenReady().then(async () => {
    const readyStartedAt = performance.now()
    // 托盘应用：macOS 隐藏 Dock 图标
    if (process.platform === 'darwin') {
      app.dock?.hide()
    }

    ipcRouter.registerHandlers()

    // 只预热窗口枚举与遮罩渲染器。1×1 desktopCapturer 实测会占用数秒，
    // 用户若在它完成前按 F1 反而更慢，因此已移除该有害预热。
    windowDetector.warmUp()
    await windowManager.prepareCapturePool()

    // 托盘出现和 F1 注册即代表工具已真正可用，不能早于截图窗首帧预绘制。
    trayController.init()
    settingsStore.applyLaunchAtLogin()

    // 显示器热插拔 / 分辨率变化：会话空闲时重建窗池（ensureCapturePool 内部幂等且自带会话门禁）
    screen.on('display-added', () => windowManager.ensureCapturePool())
    screen.on('display-removed', () => windowManager.ensureCapturePool())
    screen.on('display-metrics-changed', () => windowManager.ensureCapturePool())

    const result = shortcutManager.registerAll(settingsStore.get())
    if (!result.ok) {
      console.warn('[shortcuts] 部分快捷键注册失败：', result.failed)
    }
    if (process.env['SNIPMATE_CAPTURE_PERF'] === '1') {
      console.info(
        `[capture:perf] startup-ready total=${(performance.now() - readyStartedAt).toFixed(1)}ms`
      )
    }

    // 首次启动即提示 macOS 权限（不阻塞）
    if (process.platform === 'darwin' && captureService.checkPermission() !== 'granted') {
      void ensureScreenPermission()
    }

    if (
      process.env['SNIPMATE_CAPTURE_BENCHMARK'] === '1' &&
      captureService.checkPermission() === 'granted'
    ) {
      void runCaptureBenchmark()
    } else {
      scheduleAccessibilityPrompt()
    }
  })

  // 托盘常驻：所有窗口关闭不退出
  app.on('window-all-closed', () => {
    /* keep alive in tray */
  })

  app.on('second-instance', () => {
    windowManager.showSettingsWindow()
  })

  /**
   * Electron 的 app.quit() 不会等待 N-API async work。快速 Esc 后如果直接
   * 进入 V8 teardown，原生 complete callback 仍可能在回调队列中访问已销毁的
   * napi_env，表现为退出阶段 SIGSEGV。先取消逻辑会话，再等捕获 lane 和同屏
   * 在途 Promise 都真正归零，最后重入 app.quit() 放行退出。
   */
  let quitBarrierStarted = false
  let quitBarrierPassed = false
  let quitCleanupDone = false

  app.on('before-quit', (event) => {
    if (quitBarrierPassed) return
    event.preventDefault()
    if (quitBarrierStarted) return
    quitBarrierStarted = true
    windowManager.isQuitting = true
    const captureIdle = captureService.beginShutdown()

    if (accessibilityPromptTimer) clearTimeout(accessibilityPromptTimer)
    if (!quitCleanupDone) {
      quitCleanupDone = true
      try {
        shortcutManager.unregisterAll()
      } catch (error) {
        console.warn('[lifecycle] 注销快捷键失败:', error)
      }
      try {
        translationService.dispose()
      } catch (error) {
        console.warn('[lifecycle] 释放翻译服务失败:', error)
      }
    }
    try {
      endCapture()
    } catch (error) {
      console.warn('[lifecycle] 取消截图会话失败:', error)
    }

    void captureIdle.then(() => {
      quitBarrierPassed = true
      app.quit()
    })
  })

  app.on('will-quit', () => {
    shortcutManager.unregisterAll()
    trayController.destroy()
  })
}
