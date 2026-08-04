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
const CAPTURE_OTHER_DISPLAY_PREFETCH_DELAY_MS = 500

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
  /** 会话序号：递增即作废进行中的后台预取，避免上一次会话的结果污染下一次 */
  let captureSeq = 0
  /** 光标轮询定时器（仅 region 模式启用，见 startCursorPoll 注释） */
  let cursorPollTimer: ReturnType<typeof setInterval> | null = null
  /** 当前激活（可见）的遮罩窗所在显示器 id */
  let activeDisplayId = -1
  /** 截帧完成前遮罩窗尚不可见，用独立门禁阻止重复快捷键并发启动。 */
  let captureStarting = false
  /** 首屏后的窗口缓存刷新；Esc/新 F1 可在它启动前取消。 */
  let windowRefreshTimer: ReturnType<typeof setTimeout> | null = null
  /** 副屏截帧预取；延后执行，不与首屏捕获争抢。 */
  let displayPrefetchTimer: ReturnType<typeof setTimeout> | null = null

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
   *  - 跨屏：hide 全部遮罩 + show 目标屏遮罩 + 重发 init-data（带实时光标）；
   *  - 屏内 + 跨屏：一律广播 capture:cursor，渲染层据此实时重算选区。
   * 之所以由主进程驱动而非渲染层 mousemove：鼠标移出本屏后本屏窗口收不到 mousemove，
   * 多屏场景必然失跟；主进程轮询是唯一可靠且跨屏一致的数据源。
   */
  function startCursorPoll(): void {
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
        // 目标屏尚未预取完成 → 保持当前激活窗，下一轮（16ms 后）再试，避免黑屏闪烁
        if (ctx && windowManager.switchActiveDisplay(display.id, ctx)) {
          activeDisplayId = display.id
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
    if (displayPrefetchTimer) {
      clearTimeout(displayPrefetchTimer)
      displayPrefetchTimer = null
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
    captureSeq += 1
    captureStarting = false
    captureCache.clear()
    activeDisplayId = -1
    windowManager.endCaptureSession()
  }

  windowManager.setCaptureCancelHandler(endCapture)

  /**
   * 后台预取其余显示器的帧与窗口矩形，并把对应遮罩窗预置为「已加载底图但隐藏」。
   * 与光标屏的热路径解耦：F1 不等它，跨屏时才用得上。
   */
  async function prefetchOtherDisplays(
    seq: number,
    mode: CaptureMode,
    activeId: number
  ): Promise<void> {
    for (const display of screen.getAllDisplays()) {
      if (seq !== captureSeq) return // 会话已结束/被新会话取代
      if (display.id === activeId || captureCache.has(display.id)) continue
      try {
        // 只做必需的屏幕捕获；窗口数据直接使用全局缓存，
        // 避免副屏预取再启一份 osascript/PowerShell 与截帧竞争。
        const frame = await captureService.grabDisplay(display.id)
        if (seq !== captureSeq) return
        const windows = windowDetector.getCachedWindows(display) ?? []
        captureCache.set(display.id, { frame, windows })
        // cursor=null → 该窗保持隐藏且无选区，等光标真正移入时再激活
        windowManager.createCaptureWindows(mode, [frame], [{ windows, cursor: null }])
      } catch (err) {
        console.warn(`[capture] 显示器 ${display.id} 预取失败：`, err)
      }
    }
  }

  function scheduleOtherDisplayPrefetch(seq: number, mode: CaptureMode, activeId: number): void {
    if (screen.getAllDisplays().length <= 1) return
    displayPrefetchTimer = setTimeout(() => {
      displayPrefetchTimer = null
      if (seq !== captureSeq) return
      void prefetchOtherDisplays(seq, mode, activeId)
    }, CAPTURE_OTHER_DISPLAY_PREFETCH_DELAY_MS)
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
   * 截图编排：权限门禁 → 同步快取光标+显示器 → 截帧完成即激活遮罩窗。
   * 窗口探测使用启动预热缓存，并在后台刷新；外部脚本的 800ms 超时不再位于 F1 热路径。
   * 若刷新结果晚于首帧，在用户仍处于自动跟随状态时由同一 frame 的 init-data 平滑校准。
   *
   * scroll 模式降级：不做跨屏跟随（选区确认后鼠标要去滚动下层页面，
   * 此时切窗会打断滚动），因此既不预取其他屏也不启动光标轮询，行为与改造前一致。
   */
  async function startCapture(mode: CaptureMode): Promise<void> {
    // 窗池化后注册表里恒有隐藏遮罩窗，防重入必须只看「可见」窗
    if (captureStarting || windowManager.hasVisibleCaptureWindows()) return
    captureStarting = true
    clearDeferredCaptureWork()
    let seq: number | null = null
    const captureStartedAt = performance.now()

    try {
      if (!(await ensureScreenPermission())) return

      // 同步快取 F1 瞬间的光标和显示器；定位语义不受后续异步操作期间移动影响。
      const cursorScreen = screen.getCursorScreenPoint()
      const display = screen.getDisplayNearestPoint(cursorScreen)
      const cursorRel: Point = {
        x: cursorScreen.x - display.bounds.x,
        y: cursorScreen.y - display.bounds.y
      }

      captureSeq += 1
      seq = captureSeq
      captureCache.clear()
      windowManager.armCaptureWindow(display.id)

      // F1 热路径只启动当前屏幕的实时截帧。外部窗口枚举和副屏预取
      // 均在首屏 show 后延迟调度，避免冷启动子进程/PNG 编码并发造成耗时抖动。
      const frame = await captureService.grabDisplay(display.id)
      if (seq !== captureSeq) return // 期间已被取消

      const windows = windowDetector.getCachedWindows(display) ?? []
      captureCache.set(display.id, { frame, windows })
      activeDisplayId = display.id
      windowManager.createCaptureWindows(mode, [frame], [{ windows, cursor: cursorRel }])
      if (process.env['SNIPMATE_CAPTURE_PERF'] === '1') {
        console.info(
          `[capture:perf] F1 display=${display.id} show=${(performance.now() - captureStartedAt).toFixed(1)}ms ` +
            `cachedWindows=${windows.length}`
        )
      }

      if (mode !== 'scroll') {
        startCursorPoll()
        scheduleOtherDisplayPrefetch(seq, mode, display.id)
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
    if (!(await ensureScreenPermission())) return
    const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint())
    const frame = await captureService.grabDisplay(display.id)
    windowManager.createPickerWindow(frame)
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
    await new Promise((resolve) => setTimeout(resolve, 1000))
    for (let i = 0; i < rounds; i += 1) {
      const startedAt = performance.now()
      await startCapture('region')
      const elapsed = performance.now() - startedAt
      if (!windowManager.hasVisibleCaptureWindows()) {
        console.error('[capture:benchmark] aborted: capture window was not shown')
        quit()
        return
      }
      samples.push(elapsed)
      await new Promise((resolve) => setTimeout(resolve, 100))
      endCapture()
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    const avg = samples.reduce((sum, value) => sum + value, 0) / samples.length
    console.info(
      `[capture:benchmark] samples=${samples.map((value) => value.toFixed(1)).join(',')}ms ` +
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

  void app.whenReady().then(() => {
    // 托盘应用：macOS 隐藏 Dock 图标
    if (process.platform === 'darwin') {
      app.dock?.hide()
    }

    ipcRouter.registerHandlers()

    // 只预热窗口枚举与遮罩渲染器。1×1 desktopCapturer 实测会占用数秒，
    // 用户若在它完成前按 F1 反而更慢，因此已移除该有害预热。
    windowDetector.warmUp()
    windowManager.ensureCapturePool()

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

  app.on('before-quit', () => {
    windowManager.isQuitting = true
    if (accessibilityPromptTimer) clearTimeout(accessibilityPromptTimer)
    shortcutManager.unregisterAll()
    translationService.dispose()
  })

  app.on('will-quit', () => {
    shortcutManager.unregisterAll()
    trayController.destroy()
  })
}
