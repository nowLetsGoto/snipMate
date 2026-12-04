/**
 * SnipMate 全部共享类型定义（主进程 / preload / 渲染层共用）。
 * 坐标系约定：窗口/选区 Rect 一律 DIP（Electron 逻辑坐标）；图像数据一律物理像素。
 */

// ---------- 坐标与显示器 ----------

/** 矩形（DIP 坐标） */
export interface Rect {
  x: number
  y: number
  width: number
  height: number
}

/** 点（DIP 坐标） */
export interface Point {
  x: number
  y: number
}

/** 显示器信息 */
export interface DisplayInfo {
  /** Electron display.id */
  id: number
  /** DIP，全局虚拟桌面坐标 */
  bounds: Rect
  /** 物理像素 = DIP × scaleFactor */
  scaleFactor: number
}

// ---------- 截图 ----------

export type CaptureMode = 'region' | 'scroll'

/** 一帧全屏截图（物理像素） */
export interface CaptureFrame {
  displayId: number
  /** PNG base64 dataURL，物理像素尺寸 */
  dataURL: string
  display: DisplayInfo
  capturedAt: number
}

/** 用于滚动目标定位的窗口矩形；可选 PID 用于把滚轮直接投递给目标应用。 */
export interface WindowRect extends Rect {
  pid?: number
  windowId?: number
}

/** 遮罩窗初始化数据（主进程推送） */
export interface CaptureInitData {
  mode: CaptureMode
  /** 每次激活遮罩窗都递增，用于区分同一会话的多次跨屏呈现。 */
  presentationId?: number
  /** 本遮罩窗所在显示器的全屏帧 */
  frame: CaptureFrame
  /**
   * F1 瞬间枚举到的、与本显示器相交的应用窗口矩形集合。
   * 坐标系：display-relative DIP（已减 display.bounds.{x,y} 并裁剪到显示器内）。
   * 空数组含义（渲染层不区分原因，一律回退整屏）：
   *   无权限 / 脚本超时 / 解析失败 / 平台不支持 / 该屏确实没有应用窗口。
   * 顺序不保证 z-order —— 消费方算法必须与顺序无关。
   */
  windows: WindowRect[]
  /**
   * F1 按下瞬间的光标位置，display-relative DIP。
   * null 表示主进程未取到 → 渲染层直接整屏。
   */
  cursor: Point | null
}

/** 截图产出（裁剪 + 标注合成后） */
export interface CaptureResult {
  dataURL: string
  /** 相对该显示器的 DIP 选区 */
  region: Rect
  displayId: number
  scaleFactor: number
}

// ---------- 标注 ----------

export type AnnotationTool = 'rect' | 'ellipse' | 'arrow' | 'pen' | 'text' | 'mosaic' | 'eraser'

export interface AnnotationStyle {
  /** 描边颜色，默认取自 AppSettings.annotation.color */
  stroke: string
  /** 2 | 4 | 6 */
  strokeWidth: number
  /** text 专用 */
  fontSize?: number
}

export interface AnnotationShape {
  /** nanoid */
  id: string
  tool: AnnotationTool
  style: AnnotationStyle
  /** pen/arrow: 点序列 [x1,y1,x2,y2...]；rect/ellipse/mosaic: [x,y,w,h]；text: [x,y] */
  points: number[]
  /** text 专用 */
  text?: string
  /** mosaic 像素化结果贴片（PNG dataURL，物理像素） */
  mosaicDataURL?: string
}

// ---------- 贴图 ----------

export interface PinCreatePayload {
  dataURL: string
  /** 图像物理像素尺寸 */
  size: { width: number; height: number }
  scaleFactor: number
  /** DIP，全局虚拟桌面坐标；缺省 = 原选区位置 */
  position?: { x: number; y: number }
}

export interface PinWindowState {
  /** pin:{nanoid} */
  windowId: string
  bounds: Rect
  /** 0.2 – 1 */
  opacity: number
  alwaysOnTop: boolean
  dataURL: string
  /** 贴图再标注的追加图形 */
  shapes: AnnotationShape[]
}

// ---------- 取色 ----------

export type ColorFormat = 'hex' | 'rgb'

// ---------- 翻译 ----------

/** 翻译后端（当前仅百度，预留扩展） */
export type TranslateProvider = 'baidu'

/** 百度翻译开放平台配置（免费额度，需 AppID + 密钥） */
export interface BaiduConfig {
  appId: string
  appKey: string
}

/** 支持的目标语言（百度翻译子集） */
export type TranslateTargetLang = 'zh' | 'en' | 'ja' | 'ko' | 'fr' | 'de' | 'ru' | 'es'

/** 翻译设置 */
export interface TranslationSettings {
  provider: TranslateProvider
  baidu: BaiduConfig
  /** 目标语言，默认中文 */
  targetLang: TranslateTargetLang
}

/** 图片翻译结果：OCR 原文 + 译文 */
export interface TranslateResult {
  /** OCR 识别出的原文（多行） */
  source: string
  /** 译文 */
  target: string
  /** 百度检测到的源语言代码 */
  from: string
  /** 目标语言代码 */
  to: string
  /** 错误信息（无错误时为空字符串） */
  error?: string
}

export interface ColorSample {
  /** 如 "#5BC8B5" */
  hex: string
  /** 如 "rgb(91, 200, 181)" */
  rgb: string
  /** 本次复制所用格式 */
  format: ColorFormat
  pickedAt: number
}

// ---------- 设置 ----------

/**
 * 应用设置（type alias 而非 interface：满足 electron-store 的
 * Record<string, any> 泛型约束，形状与设计文档完全一致）
 */
export type AppSettings = {
  /** Electron accelerator，默认 F1 / F3 / 空（取色不预设）/ F4（关闭贴图）/ F5（滚动截图） */
  hotkeys: { capture: string; pin: string; picker: string; closePin: string; scroll: string }
  /** 默认 'hex' */
  colorFormat: ColorFormat
  launchAtLogin: boolean
  /** 默认 #F28B82 / 4 */
  annotation: { color: string; strokeWidth: number }
  /** 上次保存目录 */
  saveDir?: string
  /** 最近 12 个取色记录（P1） */
  colorHistory: ColorSample[]
  /** 翻译配置 */
  translation: TranslationSettings
  /** P2 预留 */
  theme?: 'light'
}

// ---------- 权限 / 窗口上下文 ----------

export type PermissionState =
  | 'granted'
  | 'denied'
  | 'restricted'
  | 'not-determined'
  | 'unknown'

/** 渲染层从 URL query 解析出的窗口上下文 */
export interface WindowContext {
  windowId: string
  displayId?: number
  scaleFactor: number
}
