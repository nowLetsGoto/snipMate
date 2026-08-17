/**
 * 默认设置与设计令牌的 JS 侧常量（与 tailwind.config.ts 令牌保持一致）。
 */
import type { AppSettings, TranslationSettings, TranslateTargetLang } from './types'

// ---------- 设计令牌（供 Konva / canvas 等无法用 Tailwind 类名处使用） ----------

export const TOKENS = {
  primary: '#5BC8B5',
  accent: '#7AA2F7',
  pikachuYellow: '#F6CF26',
  danger: '#F28B82',
  ink: '#2D3748',
  inkSecondary: '#718096',
  paper: '#FFFFFF',
  mist: '#F6F8F9',
  /** 遮罩层黑色蒙版透明度 */
  maskOpacity: 0.4
} as const

/** 标注调色板（工具条色板） */
export const ANNOTATION_COLORS: readonly string[] = [
  '#F28B82', // 柔红（默认）
  '#5BC8B5', // 薄荷绿
  '#7AA2F7', // 雾蓝
  '#F6C177', // 暖黄
  '#2D3748', // 墨色
  '#FFFFFF' // 白
]

/** 可选描边粗细 */
export const STROKE_WIDTHS: readonly number[] = [2, 4, 6]

/** 马赛克块大小（物理像素） */
export const MOSAIC_BLOCK = 12

/** 文字标注默认字号（DIP） */
export const DEFAULT_FONT_SIZE = 18

/** 取色历史上限 */
export const COLOR_HISTORY_LIMIT = 12

/** 贴图透明度范围 */
export const PIN_OPACITY_MIN = 0.2
export const PIN_OPACITY_MAX = 1

/** 贴图滚轮缩放步进 */
export const PIN_ZOOM_STEP = 0.1

/** 框选最小有效尺寸（DIP），小于视为"点击" */
export const MIN_SELECTION_SIZE = 4

// ---------- 窗口探测（功能 C：F1 按窗口自动定位） ----------

/** 外部脚本硬超时（ms）；超时即视为失败回退整屏 */
export const WINDOW_DETECT_TIMEOUT_MS = 800
/** 宽或高小于此值（DIP）的窗口丢弃：菜单栏图标、tooltip、输入法候选框等碎片窗 */
export const WINDOW_DETECT_MIN_SIZE = 40
/** 面积覆盖显示器比例 ≥ 此值的窗口丢弃：桌面/壁纸窗、全屏窗（避免并集被撑成整屏） */
export const WINDOW_DETECT_MAX_COVERAGE = 0.98
/** 脚本 stdout 最大缓冲（字节） */
export const WINDOW_DETECT_MAX_BUFFER = 1024 * 1024

// ---------- 光标轮询（跨屏实时跟随） ----------

/**
 * 主进程光标轮询周期（ms）。
 * 遮罩窗打开期间用 screen.getCursorScreenPoint() 轮询，驱动：
 *  1. 屏内移动：广播 capture:cursor，渲染层实时重算选区；
 *  2. 跨屏移动：hide 全部遮罩 + show 目标屏遮罩并重发 init-data。
 * 16ms ≈ 60fps，与渲染层 rAF 节流同频，既跟手又不过量占用主进程。
 */
export const CURSOR_POLL_MS = 16

// ---------- 贴图（功能 A / B） ----------

/** 捏合灵敏度：factor = 1 - deltaY * PIN_PINCH_STEP */
export const PIN_PINCH_STEP = 0.01
/** 单次 wheel 事件允许的最大缩放比例变化（防止 deltaY 异常值导致跳变） */
export const PIN_PINCH_MAX_STEP = 0.25
/** 贴图主题色描边环宽度（DIP） */
export const PIN_BORDER_WIDTH = 2

// ---------- 窗口 id 规则 ----------

export const WINDOW_ID = {
  capturePrefix: 'capture:',
  pinPrefix: 'pin:',
  picker: 'picker',
  settings: 'settings',
  capture(displayId: number): string {
    return `${this.capturePrefix}${displayId}`
  },
  pin(nano: string): string {
    return `${this.pinPrefix}${nano}`
  }
} as const

// ---------- 默认设置 ----------

/** 翻译相关默认配置 */
export const DEFAULT_TRANSLATION: TranslationSettings = {
  provider: 'baidu',
  baidu: { appId: '', appKey: '' },
  targetLang: 'zh'
}

/** 百度翻译开放平台通用翻译端点（免费额度，需 AppID + 密钥） */
export const BAIDU_TRANSLATE_ENDPOINT = 'https://fanyi-api.baidu.com/api/trans/vip/translate'

/** 目标语言可选项（与设置面板下拉一致） */
export const TRANSLATE_TARGET_LANGS: { code: TranslateTargetLang; label: string }[] = [
  { code: 'zh', label: '中文' },
  { code: 'en', label: 'English' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'ru', label: 'Русский' },
  { code: 'es', label: 'Español' }
]

export const DEFAULT_SETTINGS: AppSettings = {
  hotkeys: {
    capture: 'F1',
    pin: 'F3',
    picker: '',
    closePin: 'F4',
    scroll: 'F5'
  },
  colorFormat: 'hex',
  launchAtLogin: false,
  annotation: {
    color: '#F28B82',
    strokeWidth: 4
  },
  colorHistory: [],
  translation: DEFAULT_TRANSLATION
}
