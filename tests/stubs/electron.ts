/**
 * electron 模块的最小替身。
 * 覆盖 SettingsStore 用到的 app API，以及 WindowManager 用到的
 * BrowserWindow / screen，使主进程窗口注册表逻辑（贴图窗生命周期、
 * closeTopPin 等）可在 node 环境下被单元测试。
 */
export const app = {
  isPackaged: false,
  loginItemSettings: { openAtLogin: false } as { openAtLogin: boolean },
  getPath(name: string): string {
    return `/tmp/${name}`
  },
  setLoginItemSettings(settings: { openAtLogin: boolean }): void {
    app.loginItemSettings = settings
  }
}

export const Notification = {
  isSupported(): boolean {
    return false
  }
}

/** desktopCapturer 替身：覆盖 CaptureService 的轻量预热和截帧调用。 */
export const desktopCapturer = {
  calls: [] as Record<string, unknown>[],
  getSources(options: Record<string, unknown>): Promise<unknown[]> {
    desktopCapturer.calls.push(options)
    return Promise.resolve([
      {
        display_id: '1',
        thumbnail: { toDataURL: () => 'data:image/png;base64,stub' }
      }
    ])
  }
}

export const systemPreferences = {
  getMediaAccessStatus: (): string => 'granted',
  isTrustedAccessibilityClient: (): boolean => true
}

const shortcutHandlers = new Map<string, () => void>()
export const globalShortcut = {
  register(accelerator: string, handler: () => void): boolean {
    if (shortcutHandlers.has(accelerator)) return false
    shortcutHandlers.set(accelerator, handler)
    return true
  },
  unregister(accelerator: string): void {
    shortcutHandlers.delete(accelerator)
  },
  unregisterAll(): void {
    shortcutHandlers.clear()
  },
  isRegistered(accelerator: string): boolean {
    return shortcutHandlers.has(accelerator)
  },
  __trigger(accelerator: string): void {
    shortcutHandlers.get(accelerator)?.()
  },
  __reset(): void {
    shortcutHandlers.clear()
  }
}

// ---------- BrowserWindow / screen 替身 ----------

type Listener = (...args: unknown[]) => void

/** 极简事件发射器（替代 EventEmitter，避免引入 node:events 类型噪音） */
class Emitter {
  private readonly listeners = new Map<string, Listener[]>()

  on(event: string, fn: Listener): this {
    const arr = this.listeners.get(event) ?? []
    arr.push(fn)
    this.listeners.set(event, arr)
    return this
  }

  emit(event: string, ...args: unknown[]): void {
    for (const fn of this.listeners.get(event) ?? []) fn(...args)
  }
}

class FakeWebContents extends Emitter {
  /** 记录 send 过的 IPC，便于断言 */
  readonly sent: { channel: string; payload: unknown }[] = []
  readonly executedScripts: string[] = []

  send(channel: string, payload: unknown): void {
    this.sent.push({ channel, payload })
  }

  executeJavaScript(script: string): Promise<unknown> {
    this.executedScripts.push(script)
    return Promise.resolve(true)
  }
}

/** BrowserWindow 替身：destroy() 同步触发 'closed'，与 Electron 行为一致 */
export class BrowserWindow extends Emitter {
  /** 本进程内创建过的全部实例（测试可重置） */
  static instances: BrowserWindow[] = []
  /** 当前聚焦窗（测试可控：setFocusedWindow 设置，默认无聚焦） */
  private static focused: BrowserWindow | null = null

  static fromWebContents(contents: unknown): BrowserWindow | null {
    return BrowserWindow.instances.find((win) => win.webContents === contents) ?? null
  }

  /**
   * 测试辅助：指定当前聚焦窗，传 null 表示无聚焦窗。
   * 入参放宽为 unknown：被测代码（src/main）是按真实 electron 类型编译的，
   * WindowManager.get() 返回 Electron.BrowserWindow，与本 stub 类结构不同名，
   * 收窄类型会导致 typecheck:test 报 TS2345。运行时两者本就是同一对象。
   */
  static setFocusedWindow(win: unknown): void {
    BrowserWindow.focused = (win as BrowserWindow | null) ?? null
  }

  /** 与 Electron 一致：无聚焦窗或聚焦窗已销毁时返回 null */
  static getFocusedWindow(): BrowserWindow | null {
    const win = BrowserWindow.focused
    if (!win || win.isDestroyed()) return null
    return win
  }

  readonly webContents = new FakeWebContents()
  readonly options: Record<string, unknown>
  private destroyed = false
  opacity = 1
  visible = false
  focusable = true
  /**
   * 鼠标穿透状态（setIgnoreMouseEvents 的最后一次入参）。
   * 透明遮罩窗一旦为 true 就会吞掉全部鼠标事件（框选彻底失效），
   * 跨屏重激活相关用例需要断言它在 show 时恒为 false。
   */
  ignoreMouseEvents = false
  /** 当前 bounds（setBounds 写入），跨屏重激活用例据此断言窗位被修正到目标屏 */
  bounds: { x: number; y: number; width: number; height: number } = {
    x: 0,
    y: 0,
    width: 0,
    height: 0
  }
  /** 关键调用时序（'show' | 'hide' | 'focus' | 'ignoreMouse:false' ...），用于断言顺序 */
  readonly calls: string[] = []

  constructor(options: Record<string, unknown> = {}) {
    super()
    this.options = options
    const o = options as { x?: number; y?: number; width?: number; height?: number }
    this.bounds = {
      x: o.x ?? 0,
      y: o.y ?? 0,
      width: o.width ?? 0,
      height: o.height ?? 0
    }
    BrowserWindow.instances.push(this)
  }

  destroy(): void {
    if (this.destroyed) return
    this.destroyed = true
    if (BrowserWindow.focused === this) BrowserWindow.focused = null
    this.emit('closed')
  }

  isDestroyed(): boolean {
    return this.destroyed
  }

  setAlwaysOnTop(): void {}
  setAspectRatio(): void {}
  setFocusable(focusable: boolean): void {
    this.focusable = focusable
    this.calls.push(`focusable:${String(focusable)}`)
  }
  setBounds(b?: { x?: number; y?: number; width?: number; height?: number }): void {
    if (!b) return
    this.bounds = {
      x: b.x ?? this.bounds.x,
      y: b.y ?? this.bounds.y,
      width: b.width ?? this.bounds.width,
      height: b.height ?? this.bounds.height
    }
    this.calls.push('setBounds')
  }
  getBounds(): { x: number; y: number; width: number; height: number } {
    return { ...this.bounds }
  }
  getNativeWindowHandle(): Buffer {
    return Buffer.alloc(8)
  }
  setVisibleOnAllWorkspaces(): void {}
  setIgnoreMouseEvents(ignore: boolean): void {
    this.ignoreMouseEvents = ignore
    this.calls.push(`ignoreMouse:${String(ignore)}`)
  }
  isVisible(): boolean {
    return this.visible && !this.destroyed
  }
  setOpacity(v: number): void {
    this.opacity = v
  }
  show(): void {
    this.visible = true
    this.calls.push('show')
  }
  showInactive(): void {
    this.visible = true
    this.calls.push('showInactive')
  }
  hide(): void {
    this.visible = false
    this.calls.push('hide')
  }
  focus(): void {
    BrowserWindow.focused = this
    this.calls.push('focus')
  }
  loadURL(): Promise<void> {
    return Promise.resolve()
  }
  loadFile(): Promise<void> {
    return Promise.resolve()
  }
}

export interface FakeDisplay {
  id: number
  bounds: { x: number; y: number; width: number; height: number }
  size: { width: number; height: number }
  scaleFactor: number
}

const PRIMARY_DISPLAY: FakeDisplay = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  size: { width: 1920, height: 1080 },
  scaleFactor: 2
}

/** 副屏（测试可通过 screen.__setDisplays 启用，用于多屏窗池 / 跨屏切换用例） */
export const SECONDARY_DISPLAY: FakeDisplay = {
  id: 2,
  bounds: { x: 1920, y: 0, width: 1440, height: 900 },
  size: { width: 1440, height: 900 },
  scaleFactor: 1
}

let displays: FakeDisplay[] = [PRIMARY_DISPLAY]

export const screen = {
  getCursorScreenPoint: () => ({ x: 0, y: 0 }),
  getDisplayNearestPoint: () => displays[0]!,
  getAllDisplays: (): FakeDisplay[] => displays,
  getPrimaryDisplay: (): FakeDisplay => PRIMARY_DISPLAY,
  on(): void {},
  /** 测试辅助：设置当前显示器列表 */
  __setDisplays(next: FakeDisplay[]): void {
    displays = next
  },
  /** 测试辅助：恢复默认单显示器 */
  __resetDisplays(): void {
    displays = [PRIMARY_DISPLAY]
  }
}

export default {
  app,
  Notification,
  BrowserWindow,
  screen,
  desktopCapturer,
  systemPreferences,
  globalShortcut
}
