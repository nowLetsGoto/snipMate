/**
 * shared 层契约测试：IPC 通道常量、窗口 id 规则、默认设置合法性、设计令牌。
 */
import { describe, expect, it } from 'vitest'
import { IPC } from '../src/shared/ipc'
import {
  ANNOTATION_COLORS,
  COLOR_HISTORY_LIMIT,
  DEFAULT_SETTINGS,
  MIN_SELECTION_SIZE,
  MOSAIC_BLOCK,
  PIN_OPACITY_MAX,
  PIN_OPACITY_MIN,
  PIN_ZOOM_STEP,
  STROKE_WIDTHS,
  TOKENS,
  WINDOW_ID
} from '../src/shared/constants'

const HEX_RE = /^#[0-9A-Fa-f]{6}$/
/** Electron accelerator：允许空串（未绑定）、Fn 键、或 修饰键+按键 组合 */
const ACCELERATOR_RE =
  /^(F([1-9]|1[0-9]|2[0-4])|((CommandOrControl|CmdOrCtrl|Command|Cmd|Control|Ctrl|Alt|Option|AltGr|Shift|Super|Meta)\+)+([A-Za-z0-9]|F([1-9]|1[0-9]|2[0-4])|Plus|Space|Tab|Backspace|Delete|Insert|Return|Enter|Up|Down|Left|Right|Home|End|PageUp|PageDown|Escape|Esc))$/

describe('IPC 通道常量', () => {
  const entries = Object.entries(IPC)

  it('所有通道值唯一（无重复字符串）', () => {
    const values = entries.map(([, v]) => v)
    const dup = values.filter((v, i) => values.indexOf(v) !== i)
    expect(dup).toEqual([])
    expect(new Set(values).size).toBe(values.length)
  })

  it('所有通道遵循「域:动作」命名规范', () => {
    for (const [key, value] of entries) {
      expect(value, `${key} 命名不合规: ${value}`).toMatch(/^[a-z]+:[a-z][a-z-]*$/)
    }
  })

  it('通道域仅限已定义的 7 个域', () => {
    const domains = new Set(entries.map(([, v]) => v.split(':')[0]))
    expect([...domains].sort()).toEqual([
      'app',
      'capture',
      'export',
      'picker',
      'pin',
      'settings',
      'translate'
    ])
  })

  it('通道数量与设计一致（新增/删除通道需同步更新契约）', () => {
    // 26 → 29：新增翻译域 3 个通道——
    //  PinTranslate('pin:translate') 右键菜单触发渲染层打开译文面板、
    //  AppOpenSettings('app:open-settings') 引导用户去设置填百度密钥、
    //  TranslateImage('translate:image') 主进程 OCR + 翻译。
    expect(entries.length).toBe(30)
  })
})

describe('WINDOW_ID 规则', () => {
  it('capture(displayId) 生成 capture:{id}', () => {
    expect(WINDOW_ID.capture(12345)).toBe('capture:12345')
    expect(WINDOW_ID.capture(0)).toBe('capture:0')
    expect(WINDOW_ID.capture(-1)).toBe('capture:-1')
  })

  it('pin(nano) 生成 pin:{nano}', () => {
    expect(WINDOW_ID.pin('abc12345')).toBe('pin:abc12345')
  })

  it('生成的 id 以对应前缀开头（listByPrefix / closeByPrefix 依赖此约定）', () => {
    expect(WINDOW_ID.capture(7).startsWith(WINDOW_ID.capturePrefix)).toBe(true)
    expect(WINDOW_ID.pin('x').startsWith(WINDOW_ID.pinPrefix)).toBe(true)
  })

  it('单例窗口 id 不会被前缀匹配误伤', () => {
    expect(WINDOW_ID.picker.startsWith(WINDOW_ID.pinPrefix)).toBe(false)
    expect(WINDOW_ID.settings.startsWith(WINDOW_ID.capturePrefix)).toBe(false)
    expect(WINDOW_ID.picker).not.toBe(WINDOW_ID.settings)
  })

  it('四类窗口 id 互不冲突', () => {
    const ids = [WINDOW_ID.capture(1), WINDOW_ID.pin('a'), WINDOW_ID.picker, WINDOW_ID.settings]
    expect(new Set(ids).size).toBe(4)
  })
})

describe('DEFAULT_SETTINGS 合法性', () => {
  it('字段齐全', () => {
    expect(Object.keys(DEFAULT_SETTINGS).sort()).toEqual(
      ['annotation', 'colorFormat', 'colorHistory', 'hotkeys', 'launchAtLogin', 'translation'].sort()
    )
  })

  it('快捷键均为合法 Electron accelerator（空串表示未绑定）', () => {
    for (const [action, acc] of Object.entries(DEFAULT_SETTINGS.hotkeys)) {
      if (acc === '') continue
      expect(acc, `${action} 快捷键不合法: ${acc}`).toMatch(ACCELERATOR_RE)
    }
  })

  it('默认快捷键与 PRD 一致：截图 F1 / 贴图 F3 / 取色未绑定 / 关闭贴图 F4 / 滚动截图 F5', () => {
    expect(DEFAULT_SETTINGS.hotkeys.capture).toBe('F1')
    expect(DEFAULT_SETTINGS.hotkeys.pin).toBe('F3')
    expect(DEFAULT_SETTINGS.hotkeys.picker).toBe('')
    expect(DEFAULT_SETTINGS.hotkeys.closePin).toBe('F4')
    expect(DEFAULT_SETTINGS.hotkeys.scroll).toBe('F5')
  })

  it('已绑定的快捷键互不重复（避免注册冲突）', () => {
    const bound = Object.values(DEFAULT_SETTINGS.hotkeys).filter(Boolean)
    expect(new Set(bound).size).toBe(bound.length)
  })

  it('标注默认色为合法 HEX 且在调色板内', () => {
    expect(DEFAULT_SETTINGS.annotation.color).toMatch(HEX_RE)
    expect(ANNOTATION_COLORS).toContain(DEFAULT_SETTINGS.annotation.color)
  })

  it('标注默认粗细在可选档位内', () => {
    expect(STROKE_WIDTHS).toContain(DEFAULT_SETTINGS.annotation.strokeWidth)
  })

  it('颜色格式为 hex / rgb 之一，取色历史初始为空数组', () => {
    expect(['hex', 'rgb']).toContain(DEFAULT_SETTINGS.colorFormat)
    expect(DEFAULT_SETTINGS.colorHistory).toEqual([])
  })

  it('launchAtLogin 默认关闭', () => {
    expect(DEFAULT_SETTINGS.launchAtLogin).toBe(false)
  })
})

describe('设计令牌与数值常量', () => {
  it('TOKENS 中的颜色均为合法 6 位 HEX', () => {
    for (const [key, value] of Object.entries(TOKENS)) {
      if (typeof value !== 'string') continue
      expect(value, `TOKENS.${key} 非法: ${value}`).toMatch(HEX_RE)
    }
  })

  it('遮罩透明度在 (0,1) 区间', () => {
    expect(TOKENS.maskOpacity).toBeGreaterThan(0)
    expect(TOKENS.maskOpacity).toBeLessThan(1)
  })

  it('调色板颜色均为合法 HEX 且无重复', () => {
    for (const c of ANNOTATION_COLORS) expect(c).toMatch(HEX_RE)
    expect(new Set(ANNOTATION_COLORS).size).toBe(ANNOTATION_COLORS.length)
  })

  it('描边档位为递增正整数', () => {
    expect(STROKE_WIDTHS.length).toBeGreaterThan(0)
    STROKE_WIDTHS.forEach((w, i) => {
      expect(w).toBeGreaterThan(0)
      if (i > 0) expect(w).toBeGreaterThan(STROKE_WIDTHS[i - 1])
    })
  })

  it('贴图透明度上下限与缩放步进合理', () => {
    expect(PIN_OPACITY_MIN).toBeGreaterThan(0)
    expect(PIN_OPACITY_MIN).toBeLessThan(PIN_OPACITY_MAX)
    expect(PIN_OPACITY_MAX).toBe(1)
    expect(PIN_ZOOM_STEP).toBeGreaterThan(0)
    expect(PIN_ZOOM_STEP).toBeLessThan(1)
  })

  it('马赛克块 / 最小选区 / 历史上限为正整数', () => {
    for (const v of [MOSAIC_BLOCK, MIN_SELECTION_SIZE, COLOR_HISTORY_LIMIT]) {
      expect(Number.isInteger(v)).toBe(true)
      expect(v).toBeGreaterThan(0)
    }
  })
})
