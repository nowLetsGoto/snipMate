/**
 * IPC 通道常量 + payload 类型映射 + preload 暴露的 SnipAPI 类型。
 * 硬约定：主/渲染两侧禁止手写字符串通道名，一律引用本文件常量。
 * 命名规范：`域:动作`。
 */
import type {
  AppSettings,
  CaptureFrame,
  CaptureInitData,
  CaptureMode,
  ColorSample,
  PermissionState,
  PinCreatePayload,
  PinWindowState,
  Point,
  Rect,
  TranslateResult,
  WindowContext
} from './types'

// ---------- 通道常量 ----------

export const IPC = {
  /** R→M invoke：截帧并打开遮罩窗 */
  CaptureStart: 'capture:start',
  /** R→M invoke：滚动截图自动抓帧 */
  CaptureFrame: 'capture:frame',
  /** R→M invoke：滚动截图只采集物理像素选区，失败时返回干净的全屏帧 */
  CaptureScrollRegion: 'capture:scroll-region',
  /** R→M invoke：向当前截图选区内的显示器位置提交向下滚轮事件 */
  CaptureScrollAt: 'capture:scroll-at',
  /** R→M invoke：读取全局真实滚轮方向，供向上/向下拼接消歧 */
  CaptureScrollDirection: 'capture:scroll-direction',
  /** R→M send：关闭所有遮罩窗 */
  CaptureCancel: 'capture:cancel',
  /** M→R send：会话已结束，常驻遮罩渲染器应释放上一张大图/Canvas */
  CaptureReset: 'capture:reset',
  /** M→R send：遮罩窗初始化数据（全屏帧 + 显示器信息） */
  CaptureInitData: 'capture:init-data',
  /** R→M send：当前会话的定位层已在 React 提交后完成两个合成帧 */
  CapturePresented: 'capture:presented',
  /**
   * M→R send（广播）：遮罩窗打开期间主进程按 CURSOR_POLL_MS 轮询到的全局光标位置。
   * 用于跨多屏实时跟随：渲染层据此重算选区（光标不在本屏则清空选区）。
   */
  CaptureCursor: 'capture:cursor',
  /** M→R send：遮罩窗打开期间全局快捷键转发（如 F3 贴图） */
  CaptureHotkey: 'capture:hotkey',
  /** R→M send：滚动截图阶段切换鼠标穿透（sender 窗口） */
  CaptureSetIgnoreMouse: 'capture:set-ignore-mouse',

  /** R→M invoke：写剪贴板 */
  ExportCopy: 'export:copy',
  /** R→M invoke：保存 PNG（系统对话框） */
  ExportSave: 'export:save',

  /** R→M invoke：创建贴图窗 */
  PinCreate: 'pin:create',
  /** R→M invoke：更新贴图窗状态 */
  PinUpdate: 'pin:update',
  /** R→M invoke：关闭指定贴图窗 */
  PinClose: 'pin:close',
  /** R→M invoke：隐藏全部贴图窗 */
  PinHideAll: 'pin:hide-all',
  /** R→M invoke：关闭全部贴图窗 */
  PinCloseAll: 'pin:close-all',
  /** R→M send：弹原生右键菜单 */
  PinContextMenu: 'pin:context-menu',
  /** M→R send：通知 pin 窗口进入标注态 */
  PinReAnnotate: 'pin:re-annotate',
  /** M→R send：贴图窗初始化状态 */
  PinInit: 'pin:init',
  /** M→R send：右键菜单"复制"→ 渲染层合成后回传 */
  PinRequestCopy: 'pin:request-copy',
  /** M→R send：右键菜单"翻译"→ 渲染层打开译文面板 */
  PinTranslate: 'pin:translate',

  /** R→M invoke：截帧 + 开取色窗 */
  PickerOpen: 'picker:open',
  /** R→M invoke：取色完成（写剪贴板 + 存历史 + 关窗） */
  PickerPicked: 'picker:picked',
  /** R→M send：取消取色 */
  PickerCancel: 'picker:cancel',

  /** R→M invoke：读取设置 */
  SettingsGet: 'settings:get',
  /** R→M invoke：写设置（主进程单点写 store + 重注册快捷键） */
  SettingsSet: 'settings:set',
  /** M→R send：设置变更广播 */
  SettingsChanged: 'settings:changed',

  /** R→M invoke：屏幕录制权限状态 */
  AppPermissionStatus: 'app:permission-status',
  /** R→M send：跳转系统隐私设置 */
  AppOpenScreenPrivacy: 'app:open-screen-privacy',
  /** R→M send：跳转 macOS 辅助功能设置，重新添加当前签名版本。 */
  AppOpenAccessibilityPrivacy: 'app:open-accessibility-privacy',
  /** R→M invoke：打开设置窗口（如翻译密钥未配置时引导） */
  AppOpenSettings: 'app:open-settings',

  /** R→M invoke：识别图片文字并翻译（OCR + 翻译后端） */
  TranslateImage: 'translate:image'
} as const

export type IpcChannel = (typeof IPC)[keyof typeof IPC]

// ---------- Payload 类型 ----------

export interface CaptureStartPayload {
  mode: CaptureMode
}

export interface CaptureFramePayload {
  displayId: number
  /** 发起请求的截图会话 token，防止旧滚动请求影响新 F1。 */
  capturedAt: number
  /** 预览/工具条压入选区时临时隐藏遮罩，避免 UI 被截入长图。 */
  hideOverlay?: boolean
}

export interface CaptureScrollRegionPayload {
  displayId: number
  /** 发起请求的活动截图会话 token。 */
  capturedAt: number
  /** 相对显示器原点的物理像素选区，而非通常的 DIP Rect。 */
  regionPhysical: Rect
}

export interface CaptureScrollRegionResult {
  dataURL: string
  /** true 表示 dataURL 仅包含 regionPhysical；false 表示完整显示器帧，由渲染层裁剪。 */
  cropped: boolean
}

export interface CaptureScrollAtPayload {
  displayId: number
  /** 发起请求的活动截图会话 token。 */
  capturedAt: number
  /** 本显示器内的逻辑坐标（DIP），由主进程换算为全局坐标。 */
  x: number
  y: number
  /** 滚动的像素步长，范围 1..1200。 */
  pixels: number
  /** 选区所属应用 PID；提供时用 CGEventPostToPid 定向投递，避免遮罩截获。 */
  targetPid?: number
  /** true 投递向上滚轮（向上自动采集）；默认向下。 */
  up?: boolean
}

export interface CaptureScrollDirectionResult {
  /** 最近一次真实滚轮方向：forward=向下、reverse=向上、null=没有方向证据。 */
  direction: 'forward' | 'reverse' | null
  /** 每次真实滚轮递增；用于识别新事件而不是复用旧方向。 */
  sequence: number
}

export interface CaptureHotkeyPayload {
  action: 'pin'
}

/**
 * 定位层呈现回执。capturedAt 在 placeholder 与后续真实帧之间保持不变，
 * 因此二者共同组成跨 IPC 的会话 token，旧会话回执不会解锁新会话抓屏。
 */
export interface CapturePresentedPayload {
  displayId: number
  capturedAt: number
  presentationId: number
}

/**
 * 主进程轮询到的光标状态（跨屏实时跟随）。
 * point 为「全局虚拟桌面 DIP」坐标——渲染层需自行减去本窗显示器 bounds 原点
 * 才能得到 display-relative 坐标（见 renderer/capture/cursor-utils.ts）。
 */
export interface CaptureCursorPayload {
  /** 全局虚拟桌面 DIP 坐标 */
  point: Point
  /** 光标当前所在显示器 id（≠ 本窗 displayId 表示光标已移出本屏） */
  displayId: number
}

export interface CaptureIgnoreMousePayload {
  ignore: boolean
}

export interface ExportCopyPayload {
  dataURL: string
}

export interface ExportSavePayload {
  dataURL: string
  defaultName: string
}

export interface ExportSaveResult {
  savedPath?: string
}

export interface PinCreateResult {
  windowId: string
}

/**
 * 贴图窗更新补丁。
 * size/position 独立于 bounds：渲染层不知道窗口的屏幕坐标，
 * 仅调尺寸时传 size（保持左上角不动），主进程负责合并。
 */
export interface PinUpdatePatch {
  opacity?: number
  alwaysOnTop?: boolean
  shapes?: PinWindowState['shapes']
  dataURL?: string
  /** DIP 尺寸，保持窗口左上角不动 */
  size?: { width: number; height: number }
  /** DIP 全局坐标 */
  position?: { x: number; y: number }
}

export interface PinUpdatePayload {
  windowId: string
  patch: PinUpdatePatch
}

export interface PinIdPayload {
  windowId: string
}

export interface PermissionStatusResult {
  screen: PermissionState
  /** 辅助功能是否信任当前进程；false 时自动滚动不可用，需引导重新授权。 */
  accessibility: boolean
}

export interface TranslateImagePayload {
  /** PNG dataURL（物理像素） */
  dataURL: string
}

// ---------- preload 暴露的渲染层 API ----------

export interface SnipAPI {
  // 截图
  startCapture(mode: CaptureMode): Promise<void>
  /** 滚动截图自动抓帧；仅 UI 与选区重叠时需要隐藏遮罩。 */
  grabFrame(displayId: number, capturedAt: number, hideOverlay?: boolean): Promise<CaptureFrame>
  /** regionPhysical 相对显示器、以物理像素计；cropped=false 时返回全屏供渲染层裁剪。 */
  grabScrollRegion(displayId: number, capturedAt: number, regionPhysical: Rect): Promise<CaptureScrollRegionResult>
  /** 在选区内的显示器相对 DIP 点滚动（默认向下，up=true 向上）；缺少 macOS 辅助功能权限时拒绝。 */
  scrollCaptureAt(
    displayId: number,
    capturedAt: number,
    x: number,
    y: number,
    pixels: number,
    targetPid?: number,
    up?: boolean
  ): Promise<void>
  /** 获取最近一次真实滚轮方向与序号；reset=true 时新建滚动会话并重置序号。 */
  getScrollDirection(reset?: boolean): Promise<CaptureScrollDirectionResult>
  cancelCapture(): void
  onCaptureInit(cb: (d: CaptureInitData) => void): () => void
  /** React 已提交当前 init-data，且随后已跨过两个 requestAnimationFrame。 */
  notifyCapturePresented(payload: CapturePresentedPayload): void
  onCaptureReset(cb: () => void): () => void
  onCaptureHotkey(cb: (p: CaptureHotkeyPayload) => void): () => void
  /** 跨屏实时跟随：主进程轮询广播的全局光标位置 */
  onCaptureCursor(cb: (p: CaptureCursorPayload) => void): () => void
  /** 滚动截图阶段：true=鼠标穿透到下层应用（forward hover） */
  setIgnoreMouseEvents(ignore: boolean): void

  // 导出
  copyImage(dataURL: string): Promise<void>
  saveImage(dataURL: string, defaultName: string): Promise<ExportSaveResult>

  // 贴图
  createPin(p: PinCreatePayload): Promise<PinCreateResult>
  updatePin(windowId: string, patch: PinUpdatePatch): Promise<void>
  closePin(windowId: string): void
  showPinContextMenu(windowId: string): void
  onPinInit(cb: (s: PinWindowState) => void): () => void
  onReAnnotate(cb: () => void): () => void
  onPinRequestCopy(cb: () => void): () => void
  /** 右键菜单"翻译"→ 打开译文面板 */
  onTranslate(cb: () => void): () => void

  // 取色
  openPicker(): Promise<void>
  submitColor(s: ColorSample): Promise<void>
  cancelPicker(): void

  // 设置
  getSettings(): Promise<AppSettings>
  setSettings(patch: Partial<AppSettings>): Promise<AppSettings>
  onSettingsChanged(cb: (s: AppSettings) => void): () => void

  // 权限
  getPermissionStatus(): Promise<PermissionStatusResult>
  openScreenPrivacy(): void
  openAccessibilityPrivacy(): void
  /** 打开设置窗口 */
  openSettings(): void

  // 翻译
  /** 识别图片文字并翻译，返回原文 + 译文 */
  translateImage(dataURL: string): Promise<TranslateResult>

  /** 解析 URL query 注入的窗口上下文 */
  getWindowContext(): WindowContext
}

declare global {
  interface Window {
    snip: SnipAPI
  }
}
