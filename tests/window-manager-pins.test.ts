/**
 * WindowManager 贴图窗生命周期测试（electron 走 tests/stubs 替身）。
 * 重点覆盖 closeTopPin()：聚焦优先关闭、回退到最近创建、
 * 关闭后注册表无悬挂、连续关闭可逐个回退、无贴图时安全空转。
 *
 * 注意：BrowserWindow 直接从 stub 导入，而非从 'electron' 导入。
 * vitest 的 electron 别名只在运行时生效，tsc 仍会解析到真实 electron 类型，
 * 导致 stub 专有的测试辅助方法（setFocusedWindow）在 typecheck:test 下报错。
 * 直接引 stub 路径既类型安全，运行时又与别名解析到同一模块实例。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { BrowserWindow } from './stubs/electron'
import { WindowManager } from '../src/main/windows/manager'
import { WINDOW_ID } from '../src/shared/constants'
import type { PinCreatePayload } from '../src/shared/types'

function payload(tag: string): PinCreatePayload {
  return {
    dataURL: `data:image/png;base64,${tag}`,
    size: { width: 200, height: 100 },
    scaleFactor: 1,
    position: { x: 0, y: 0 }
  }
}

describe('WindowManager.closeTopPin', () => {
  let wm: WindowManager

  beforeEach(() => {
    wm = new WindowManager()
    // 聚焦态是 stub 上的静态字段，逐例重置避免跨用例串味
    BrowserWindow.setFocusedWindow(null)
  })

  it('无贴图窗时调用不抛错', () => {
    expect(() => wm.closeTopPin()).not.toThrow()
    expect(wm.pinCount()).toBe(0)
  })

  it('关闭的是最近创建的贴图窗，早先的保留', () => {
    const first = wm.createPinWindow(payload('a'))
    const second = wm.createPinWindow(payload('b'))
    expect(wm.pinCount()).toBe(2)

    wm.closeTopPin()

    expect(wm.get(second)).toBeUndefined()
    expect(wm.get(first)).toBeDefined()
    expect(wm.pinCount()).toBe(1)
  })

  it('连续调用按创建顺序逆序逐个关闭，直至清空', () => {
    const ids = [
      wm.createPinWindow(payload('a')),
      wm.createPinWindow(payload('b')),
      wm.createPinWindow(payload('c'))
    ]

    wm.closeTopPin()
    expect(wm.get(ids[2]!)).toBeUndefined()
    expect(wm.pinCount()).toBe(2)

    wm.closeTopPin()
    expect(wm.get(ids[1]!)).toBeUndefined()
    expect(wm.pinCount()).toBe(1)

    wm.closeTopPin()
    expect(wm.get(ids[0]!)).toBeUndefined()
    expect(wm.pinCount()).toBe(0)

    // 再多关一次也应安全
    expect(() => wm.closeTopPin()).not.toThrow()
  })

  it('窗口 closed 后 pinStates 同步清理（不留悬挂键导致 closeTopPin 空转）', () => {
    const first = wm.createPinWindow(payload('a'))
    const second = wm.createPinWindow(payload('b'))

    // 模拟用户点贴图上的「关闭」按钮 / 双击关闭：直接销毁窗口
    wm.get(second)?.destroy()
    expect(wm.getPinState(second)).toBeUndefined()

    // 此时 closeTopPin 应能命中仍存活的 first，而不是卡在已销毁的 second 上
    wm.closeTopPin()
    expect(wm.get(first)).toBeUndefined()
    expect(wm.pinCount()).toBe(0)
  })

  it('closeAllPins 后 pinStates 全部清理', () => {
    wm.createPinWindow(payload('a'))
    wm.createPinWindow(payload('b'))

    wm.closeAllPins()

    expect(wm.pinCount()).toBe(0)
    expect(() => wm.closeTopPin()).not.toThrow()
  })

  it('pinStates 末位残留已销毁窗时回退关闭次新的一张（防 F4 空转）', () => {
    // 模拟「'closed' 异步派发」的平台：窗口已销毁，但 pinStates 里仍残留其 key。
    // 倒序实现必须跳过悬挂键继续往前找，而不是取到末位后 get() 返回 undefined 就空转。
    const first = wm.createPinWindow(payload('a'))
    const stale = wm.createPinWindow(payload('b'))
    const staleState = wm.getPinState(stale)!

    wm.get(stale)?.destroy() // 同步清理掉了
    // 手动把悬挂键塞回末位，重建「未及时清理」的状态
    ;(wm as unknown as { pinStates: Map<string, unknown> }).pinStates.set(stale, staleState)
    expect(wm.getPinState(stale)).toBeDefined()

    wm.closeTopPin()

    // 应跳过已销毁的 stale，关掉仍存活的 first
    expect(wm.get(first)).toBeUndefined()
    expect(wm.pinCount()).toBe(0)
  })
})

describe('WindowManager.closeTopPin 聚焦优先', () => {
  let wm: WindowManager

  beforeEach(() => {
    wm = new WindowManager()
    BrowserWindow.setFocusedWindow(null)
  })

  it('聚焦的是旧贴图时关聚焦那张，而非最近创建的', () => {
    const first = wm.createPinWindow(payload('a'))
    const second = wm.createPinWindow(payload('b'))
    const third = wm.createPinWindow(payload('c'))

    // 用户点选了最早那张贴图，把它带到前台
    BrowserWindow.setFocusedWindow(wm.get(first)!)

    wm.closeTopPin()

    expect(wm.get(first)).toBeUndefined()
    expect(wm.get(second)).toBeDefined()
    expect(wm.get(third)).toBeDefined()
    expect(wm.pinCount()).toBe(2)
  })

  it('聚焦中间那张时精确关它，前后两张都保留', () => {
    const first = wm.createPinWindow(payload('a'))
    const second = wm.createPinWindow(payload('b'))
    const third = wm.createPinWindow(payload('c'))

    BrowserWindow.setFocusedWindow(wm.get(second)!)
    wm.closeTopPin()

    expect(wm.get(second)).toBeUndefined()
    expect(wm.get(first)).toBeDefined()
    expect(wm.get(third)).toBeDefined()
  })

  it('聚焦窗不是贴图（设置窗）时回退关最近创建，且不误关设置窗', () => {
    const first = wm.createPinWindow(payload('a'))
    const second = wm.createPinWindow(payload('b'))

    // 设置窗获得焦点：它不在 pinStates 里，不应被 closeTopPin 命中
    wm.showSettingsWindow()
    const settingsWin = wm.get(WINDOW_ID.settings)!
    BrowserWindow.setFocusedWindow(settingsWin)

    wm.closeTopPin()

    // 关掉的是最近创建的贴图，设置窗与早先贴图均存活
    expect(wm.get(second)).toBeUndefined()
    expect(wm.get(first)).toBeDefined()
    expect(settingsWin.isDestroyed()).toBe(false)
  })

  it('无聚焦窗时走回退分支，关最近创建的那张', () => {
    const first = wm.createPinWindow(payload('a'))
    const second = wm.createPinWindow(payload('b'))

    BrowserWindow.setFocusedWindow(null)
    wm.closeTopPin()

    expect(wm.get(second)).toBeUndefined()
    expect(wm.get(first)).toBeDefined()
  })

  it('聚焦贴图被关掉后，再按一次回退关最近创建的那张', () => {
    const first = wm.createPinWindow(payload('a'))
    const second = wm.createPinWindow(payload('b'))
    const third = wm.createPinWindow(payload('c'))

    BrowserWindow.setFocusedWindow(wm.get(first)!)
    wm.closeTopPin()
    expect(wm.get(first)).toBeUndefined()

    // destroy 后 stub 的聚焦态自动置空 → 第二次走回退，关最新的 third
    wm.closeTopPin()
    expect(wm.get(third)).toBeUndefined()
    expect(wm.get(second)).toBeDefined()
    expect(wm.pinCount()).toBe(1)
  })
})
