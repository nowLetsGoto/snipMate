/**
 * SettingsStore 单元测试（electron / electron-store 走 tests/stubs 替身）。
 * 覆盖：深合并读写、嵌套对象不被整体覆盖、取色历史去重与截断、开机自启副作用。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { SettingsStore } from '../src/main/settings'
import { COLOR_HISTORY_LIMIT, DEFAULT_SETTINGS } from '../src/shared/constants'
import type { ColorSample } from '../src/shared/types'
import { app } from './stubs/electron'

function sample(hex: string, at = Date.now()): ColorSample {
  return { hex, rgb: 'rgb(0, 0, 0)', format: 'hex', pickedAt: at }
}

describe('SettingsStore.get', () => {
  it('全新 store 返回默认设置', () => {
    expect(new SettingsStore().get()).toEqual(DEFAULT_SETTINGS)
  })

  it('返回值与 DEFAULT_SETTINGS 不是同一引用（防止默认值被意外污染）', () => {
    const s = new SettingsStore()
    const got = s.get()
    got.hotkeys.capture = 'F9'
    expect(DEFAULT_SETTINGS.hotkeys.capture).toBe('F1')
  })

  it('colorHistory 非数组时兜底为空数组', () => {
    const s = new SettingsStore()
    // 模拟磁盘上被写坏的配置
    ;(s as unknown as { store: { store: Record<string, unknown> } }).store.store = {
      ...DEFAULT_SETTINGS,
      colorHistory: 'corrupted'
    } as never
    expect(s.get().colorHistory).toEqual([])
  })

  it('老版本配置缺少 hotkeys.scroll 时自动补默认 F5（升级兼容）', () => {
    const s = new SettingsStore()
    // 模拟上一版本写入的配置：hotkeys 中没有 scroll 字段
    ;(s as unknown as { store: { store: Record<string, unknown> } }).store.store = {
      ...DEFAULT_SETTINGS,
      hotkeys: { capture: 'F1', pin: 'F3', picker: '', closePin: 'F4' }
    } as never
    const got = s.get()
    expect(got.hotkeys.scroll).toBe('F5')
    // 用户自定义的其余键不被默认值覆盖
    expect(got.hotkeys.capture).toBe('F1')
    expect(got.hotkeys.closePin).toBe('F4')
  })

  it('老版本配置已自定义 scroll 时不被默认值覆盖', () => {
    const s = new SettingsStore()
    ;(s as unknown as { store: { store: Record<string, unknown> } }).store.store = {
      ...DEFAULT_SETTINGS,
      hotkeys: { ...DEFAULT_SETTINGS.hotkeys, scroll: 'F8' }
    } as never
    expect(s.get().hotkeys.scroll).toBe('F8')
  })
})

describe('SettingsStore.set 深合并', () => {
  let store: SettingsStore

  beforeEach(() => {
    store = new SettingsStore()
  })

  it('仅改一个顶层字段，其余字段保持不变', () => {
    const next = store.set({ colorFormat: 'rgb' })
    expect(next.colorFormat).toBe('rgb')
    expect(next.hotkeys).toEqual(DEFAULT_SETTINGS.hotkeys)
    expect(next.annotation).toEqual(DEFAULT_SETTINGS.annotation)
  })

  it('部分更新 hotkeys 时未提供的键保留原值（不被整体覆盖）', () => {
    const next = store.set({ hotkeys: { capture: 'F2' } as never })
    expect(next.hotkeys).toEqual({ capture: 'F2', pin: 'F3', picker: '', closePin: 'F4', scroll: 'F5' })
  })

  it('部分更新 annotation 时未提供的键保留原值', () => {
    const next = store.set({ annotation: { color: '#5BC8B5' } as never })
    expect(next.annotation).toEqual({ color: '#5BC8B5', strokeWidth: 4 })
  })

  it('写入结果被持久化，后续 get 可读回', () => {
    store.set({ hotkeys: { picker: 'CommandOrControl+Shift+C' } as never, launchAtLogin: true })
    const got = store.get()
    expect(got.hotkeys.picker).toBe('CommandOrControl+Shift+C')
    expect(got.hotkeys.capture).toBe('F1')
    expect(got.launchAtLogin).toBe(true)
  })

  it('多次连续部分写入可叠加', () => {
    store.set({ hotkeys: { capture: 'F5' } as never })
    store.set({ hotkeys: { pin: 'F6' } as never })
    store.set({ annotation: { strokeWidth: 6 } as never })
    const got = store.get()
    expect(got.hotkeys).toEqual({ capture: 'F5', pin: 'F6', picker: '', closePin: 'F4', scroll: 'F5' })
    expect(got.annotation).toEqual({ color: '#F28B82', strokeWidth: 6 })
  })

  it('空补丁不改变任何内容', () => {
    const before = store.get()
    expect(store.set({})).toEqual(before)
  })

  it('可写入可选字段 saveDir', () => {
    expect(store.set({ saveDir: '/tmp/shots' }).saveDir).toBe('/tmp/shots')
  })

  it('set 返回值与随后 get 的结果一致', () => {
    const next = store.set({ colorFormat: 'rgb', annotation: { strokeWidth: 2 } as never })
    expect(store.get()).toEqual(next)
  })
})

describe('SettingsStore.pushColorHistory', () => {
  let store: SettingsStore

  beforeEach(() => {
    store = new SettingsStore()
  })

  it('新取色插入到队首', () => {
    store.pushColorHistory(sample('#111111'))
    store.pushColorHistory(sample('#222222'))
    expect(store.get().colorHistory.map((c) => c.hex)).toEqual(['#222222', '#111111'])
  })

  it('相同 hex 去重并提升到队首', () => {
    store.pushColorHistory(sample('#111111', 1))
    store.pushColorHistory(sample('#222222', 2))
    store.pushColorHistory(sample('#111111', 3))
    const hist = store.get().colorHistory
    expect(hist.map((c) => c.hex)).toEqual(['#111111', '#222222'])
    expect(hist[0].pickedAt).toBe(3)
  })

  it('超出上限时截断为 COLOR_HISTORY_LIMIT 条', () => {
    for (let i = 0; i < COLOR_HISTORY_LIMIT + 5; i++) {
      store.pushColorHistory(sample(`#${i.toString(16).padStart(6, '0')}`, i))
    }
    const hist = store.get().colorHistory
    expect(hist.length).toBe(COLOR_HISTORY_LIMIT)
    // 最新的在最前
    expect(hist[0].pickedAt).toBe(COLOR_HISTORY_LIMIT + 4)
  })

  it('写入历史不影响其他设置字段', () => {
    store.set({ colorFormat: 'rgb' })
    store.pushColorHistory(sample('#ABCDEF'))
    const got = store.get()
    expect(got.colorFormat).toBe('rgb')
    expect(got.hotkeys).toEqual(DEFAULT_SETTINGS.hotkeys)
  })
})

describe('SettingsStore.applyLaunchAtLogin', () => {
  it('开发模式（app.isPackaged=false）不写 LoginItem，避免污染系统', () => {
    app.isPackaged = false
    app.loginItemSettings = { openAtLogin: false }
    const store = new SettingsStore()
    store.set({ launchAtLogin: true })
    expect(app.loginItemSettings.openAtLogin).toBe(false)
  })

  it('打包模式下写入 LoginItem', () => {
    app.isPackaged = true
    app.loginItemSettings = { openAtLogin: false }
    const store = new SettingsStore()
    store.set({ launchAtLogin: true })
    expect(app.loginItemSettings.openAtLogin).toBe(true)
    app.isPackaged = false
  })
})
