/**
 * 快捷键录制纯逻辑测试：按键映射 + 全局快捷键修饰键安全校验（P1 缺陷回归）。
 */
import { describe, expect, it } from 'vitest'
import {
  buildAccelerator,
  isFunctionKey,
  keyToAccelerator
} from '../src/renderer/settings/hotkey-utils'
import type { HotkeyModifiers } from '../src/renderer/settings/hotkey-utils'

const NO_MODS: HotkeyModifiers = {
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false
}

function mods(patch: Partial<HotkeyModifiers>): HotkeyModifiers {
  return { ...NO_MODS, ...patch }
}

describe('keyToAccelerator', () => {
  it('字母键统一大写', () => {
    expect(keyToAccelerator('a')).toBe('A')
    expect(keyToAccelerator('Z')).toBe('Z')
  })

  it('数字键原样返回', () => {
    expect(keyToAccelerator('0')).toBe('0')
    expect(keyToAccelerator('7')).toBe('7')
  })

  it('功能键 F1–F24 原样返回', () => {
    expect(keyToAccelerator('F1')).toBe('F1')
    expect(keyToAccelerator('F12')).toBe('F12')
    expect(keyToAccelerator('F24')).toBe('F24')
  })

  it('F25 等越界功能键不被识别', () => {
    expect(keyToAccelerator('F25')).toBeNull()
    expect(keyToAccelerator('F0')).toBeNull()
  })

  it('纯修饰键不作为主键', () => {
    expect(keyToAccelerator('Control')).toBeNull()
    expect(keyToAccelerator('Shift')).toBeNull()
    expect(keyToAccelerator('Alt')).toBeNull()
    expect(keyToAccelerator('Meta')).toBeNull()
  })

  it('方向键与空格映射为 Electron 名称', () => {
    expect(keyToAccelerator('ArrowUp')).toBe('Up')
    expect(keyToAccelerator('ArrowRight')).toBe('Right')
    expect(keyToAccelerator(' ')).toBe('Space')
  })

  it('等号映射为 Plus，其余符号原样', () => {
    expect(keyToAccelerator('=')).toBe('Plus')
    expect(keyToAccelerator('-')).toBe('-')
    expect(keyToAccelerator('/')).toBe('/')
  })

  it('不支持的按键返回 null', () => {
    expect(keyToAccelerator('Dead')).toBeNull()
    expect(keyToAccelerator('中')).toBeNull()
  })
})

describe('isFunctionKey', () => {
  it('识别 F1–F24', () => {
    expect(isFunctionKey('F1')).toBe(true)
    expect(isFunctionKey('F24')).toBe(true)
  })

  it('普通键不是功能键', () => {
    expect(isFunctionKey('A')).toBe(false)
    expect(isFunctionKey('Space')).toBe(false)
  })
})

describe('buildAccelerator 安全校验', () => {
  it('【P1 回归】无修饰键的单字母被拒绝', () => {
    const r = buildAccelerator('A', NO_MODS, true)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('缺少修饰键')
  })

  it('【P1 回归】仅 Shift 不算有效修饰键', () => {
    const r = buildAccelerator('A', mods({ shiftKey: true }), true)
    expect(r.ok).toBe(false)
  })

  it('功能键允许无修饰键单独注册', () => {
    const r = buildAccelerator('F1', NO_MODS, true)
    expect(r).toEqual({ ok: true, accelerator: 'F1' })
  })

  it('Command + 字母在 macOS 通过', () => {
    const r = buildAccelerator('A', mods({ metaKey: true }), true)
    expect(r).toEqual({ ok: true, accelerator: 'Command+A' })
  })

  it('非 macOS 忽略 Meta，单独 Meta+A 被拒绝', () => {
    const r = buildAccelerator('A', mods({ metaKey: true }), false)
    expect(r.ok).toBe(false)
  })

  it('Ctrl / Alt 均为有效修饰键', () => {
    expect(buildAccelerator('A', mods({ ctrlKey: true }), false)).toEqual({
      ok: true,
      accelerator: 'Control+A'
    })
    expect(buildAccelerator('A', mods({ altKey: true }), false)).toEqual({
      ok: true,
      accelerator: 'Alt+A'
    })
  })

  it('多修饰键按 Command→Control→Alt→Shift 固定顺序拼接', () => {
    const r = buildAccelerator(
      'S',
      mods({ metaKey: true, ctrlKey: true, altKey: true, shiftKey: true }),
      true
    )
    expect(r).toEqual({ ok: true, accelerator: 'Command+Control+Alt+Shift+S' })
  })

  it('Shift 可作为附加修饰键与 Ctrl 组合', () => {
    const r = buildAccelerator('A', mods({ ctrlKey: true, shiftKey: true }), false)
    expect(r).toEqual({ ok: true, accelerator: 'Control+Shift+A' })
  })

  it('拒绝原因中包含用户按下的完整组合，便于定位', () => {
    const r = buildAccelerator('A', mods({ shiftKey: true }), true)
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.reason).toContain('Shift+A')
  })
})

// ---------- 第 2 轮回归补充：非字母主键的裸键拒绝路径 ----------

describe('buildAccelerator · 第 2 轮补充边界', () => {
  // 裸 Enter / Space / 方向键若被注册为全局快捷键，危害等同裸字母键，
  // 第 1 轮仅验证了字母键，此处补齐其余非功能键主键的拒绝路径。
  it.each(['Space', 'Enter', 'Up', 'Down', 'Left', 'Right', 'Tab', 'Home', 'PageUp'])(
    '裸特殊键 %s 被拒绝',
    (mainKey) => {
      expect(buildAccelerator(mainKey, NO_MODS, true).ok).toBe(false)
    }
  )

  it.each(['0', '5', '9'])('裸数字键 %s 被拒绝', (mainKey) => {
    expect(buildAccelerator(mainKey, NO_MODS, false).ok).toBe(false)
  })

  it.each(['Space', 'Enter', 'Up', '7', 'Plus'])('%s 搭配 Ctrl 后放行', (mainKey) => {
    expect(buildAccelerator(mainKey, mods({ ctrlKey: true }), false)).toEqual({
      ok: true,
      accelerator: `Control+${mainKey}`
    })
  })

  it('功能键叠加修饰键仍然放行且顺序正确', () => {
    expect(buildAccelerator('F5', mods({ ctrlKey: true, shiftKey: true }), false)).toEqual({
      ok: true,
      accelerator: 'Control+Shift+F5'
    })
    expect(buildAccelerator('F12', mods({ metaKey: true }), true)).toEqual({
      ok: true,
      accelerator: 'Command+F12'
    })
  })

  it('拒绝提示按平台给出可用修饰键（mac 提 Command，非 mac 提 Ctrl）', () => {
    const macR = buildAccelerator('A', NO_MODS, true)
    expect(macR.ok).toBe(false)
    if (!macR.ok) {
      expect(macR.reason).toContain('Command')
      expect(macR.reason).not.toContain('Ctrl')
    }
    const winR = buildAccelerator('A', NO_MODS, false)
    expect(winR.ok).toBe(false)
    if (!winR.ok) expect(winR.reason).toContain('Ctrl')
  })

  it('非 mac 下 Meta+Shift 组合仍被拒绝（Meta 不计入且 Shift 不算强修饰键）', () => {
    expect(buildAccelerator('A', mods({ metaKey: true, shiftKey: true }), false).ok).toBe(false)
  })

  it('mac 下 Meta 计入强修饰键，Command+Shift 组合放行', () => {
    expect(buildAccelerator('A', mods({ metaKey: true, shiftKey: true }), true)).toEqual({
      ok: true,
      accelerator: 'Command+Shift+A'
    })
  })

  it('成功结果不携带 reason 字段，失败结果不携带 accelerator 字段', () => {
    const ok = buildAccelerator('F1', NO_MODS, true)
    const fail = buildAccelerator('A', NO_MODS, true)
    expect(ok).not.toHaveProperty('reason')
    expect(fail).not.toHaveProperty('accelerator')
  })
})
