/**
 * 跨屏重激活回归测试（electron 走 tests/stubs 替身）。
 *
 * 背景：副屏无法自由截图 / 拖拽选区不跟随鼠标。
 * 根因在 WindowManager.switchActiveDisplay —— 它曾无差别 hideCaptureWindows()
 * 后再 show 目标窗，于是目标副屏窗在同一轮事件循环里经历
 * hide() → setBounds() → show()。主屏走 createCaptureWindows 热路径（只 show、
 * 从不先 hide），只有跨屏路径触发这次「隐藏再显示」，正是「只有副屏坏」的不对称点。
 * macOS 上对 frame:false + transparent + alwaysOnTop('screen-saver') 的窗口做
 * orderOut→orderIn 往返，窗口会「可见但不再接收鼠标事件」，表现为副屏能自动定位
 * 选区（init-data 驱动，纯渲染）但手动拖拽收不到 mousedown/mousemove。
 *
 * 修复：跨屏时 hideCaptureWindows(displayId) 跳过目标窗，使其从不隐藏、规避 hide→show
 * 往返。本文件断言这一不变量，并兼顾「渲染层未就绪时如实返回 false、让光标轮询重试」。
 *
 * 约定同 window-manager-pins.test.ts：BrowserWindow 直接从 stub 导入（类型安全且
 * 运行时与 vitest 的 electron 别名解析到同一模块实例）。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { BrowserWindow, screen, SECONDARY_DISPLAY } from './stubs/electron'
import type { FakeDisplay } from './stubs/electron'
import { WindowManager } from '../src/main/windows/manager'
import { WINDOW_ID } from '../src/shared/constants'
import type { CaptureFrame, CaptureInitData } from '../src/shared/types'
import type { CaptureWindowContext } from '../src/main/windows/capture-window'

const PRIMARY: FakeDisplay = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  size: { width: 1920, height: 1080 },
  scaleFactor: 2
}

/** 由 FakeDisplay 构造与主流程一致的 CaptureFrame（display-relative 坐标系） */
function frameOf(d: FakeDisplay): CaptureFrame {
  return {
    displayId: d.id,
    dataURL: '',
    display: { id: d.id, bounds: { ...d.bounds }, scaleFactor: d.scaleFactor },
    capturedAt: 0
  }
}

/** 取出被 stub 替身的 BrowserWindow 实例（manager.get 返回真实 electron 类型，需转型） */
function stubWin(wm: WindowManager, displayId: number): BrowserWindow {
  return wm.get(WINDOW_ID.capture(displayId)) as unknown as BrowserWindow
}

/** 模拟渲染层 did-finish-load：触发 createCaptureWindow 内注册的 onReady → markCaptureReady */
function markReady(win: BrowserWindow): void {
  win.webContents.emit('did-finish-load')
}

function latestInit(win: BrowserWindow): CaptureInitData {
  const init = win.webContents.sent
    .filter((entry) => entry.channel === 'capture:init-data')
    .at(-1)?.payload as CaptureInitData | undefined
  if (!init) throw new Error('遮罩窗未收到 capture:init-data')
  return init
}

/** 两个显示器：主屏 + 副屏（起源点 x:1920，用于验证窗位被修正到副屏几何） */
function withDualScreens(wm: WindowManager): void {
  screen.__setDisplays([PRIMARY, SECONDARY_DISPLAY])
  wm.ensureCapturePool()
}

describe('WindowManager.switchActiveDisplay 跨屏重激活（副屏交互失效回归）', () => {
  let wm: WindowManager

  beforeEach(() => {
    BrowserWindow.instances = []
    wm = new WindowManager()
    screen.__setDisplays([PRIMARY, SECONDARY_DISPLAY])
  })

  it('渲染层就绪：目标副屏窗在跨屏切换中从不隐藏（规避 hide→show 丢鼠标事件）', () => {
    withDualScreens(wm)
    // 两个渲染层都已 did-finish-load → 均就绪
    for (const win of BrowserWindow.instances) markReady(win)

    // 模拟 F1 会话：主屏有光标（激活），副屏预置（无光标）
    const frames = [frameOf(PRIMARY), frameOf(SECONDARY_DISPLAY)]
    const ctxs: CaptureWindowContext[] = [
      { windows: [], cursor: { x: 10, y: 10 } },
      { windows: [], cursor: null }
    ]
    wm.createCaptureWindows('region', frames, ctxs)

    const primary = stubWin(wm, 1)
    const secondary = stubWin(wm, 2)
    expect(primary.isVisible()).toBe(true) // 会话开始时主屏激活
    expect(primary.opacity).toBe(1)
    expect(secondary.isVisible()).toBe(true) // 副屏 ordered-in 常驻
    expect(secondary.opacity).toBe(0)
    expect(secondary.ignoreMouseEvents).toBe(true)

    // 记录切换前副屏调用时序，仅校验本轮新增调用
    const before = secondary.calls.length

    // 光标移到副屏 → 跨屏重激活
    const ok = wm.switchActiveDisplay(2, { windows: [], cursor: { x: 100, y: 100 } })

    const switchCalls = secondary.calls.slice(before)

    // 核心不变量：目标窗绝不能被先 hide 再 show（否则 macOS 上丢鼠标事件）
    expect(switchCalls).not.toContain('hide')
    // 跨屏后副屏只恢复可聚焦/鼠标交互并 focus，全程无 hide/show。
    expect(switchCalls).toEqual([
      'setBounds',
      'focusable:true',
      'ignoreMouse:false',
      'focus'
    ])
    // 透明置顶窗不得处于鼠标穿透态，否则手动框选收不到 mousemove
    expect(secondary.ignoreMouseEvents).toBe(false)
    // 窗位必须被修正到副屏真实几何（含副屏原点偏移）
    expect(secondary.bounds).toEqual({ x: 1920, y: 0, width: 1440, height: 900 })
    // 切换结果：副屏激活，主屏仍 ordered-in 但透明且穿透。
    expect(secondary.isVisible()).toBe(true)
    expect(secondary.opacity).toBe(1)
    expect(primary.isVisible()).toBe(true)
    expect(primary.opacity).toBe(0)
    expect(primary.ignoreMouseEvents).toBe(true)
    expect(ok).toBe(true)
  })

  it('渲染层就绪：被切走的原主屏被透明停放且不再 orderOut', () => {
    withDualScreens(wm)
    for (const win of BrowserWindow.instances) markReady(win)

    const frames = [frameOf(PRIMARY), frameOf(SECONDARY_DISPLAY)]
    const ctxs: CaptureWindowContext[] = [
      { windows: [], cursor: { x: 10, y: 10 } },
      { windows: [], cursor: null }
    ]
    wm.createCaptureWindows('region', frames, ctxs)

    const primary = stubWin(wm, 1)
    const before = primary.calls.length

    wm.switchActiveDisplay(2, { windows: [], cursor: { x: 100, y: 100 } })

    const switchCalls = primary.calls.slice(before)
    expect(switchCalls).not.toContain('hide')
    expect(switchCalls).not.toContain('show')
    expect(switchCalls).toContain('ignoreMouse:true')
    expect(switchCalls).toContain('focusable:false')
    expect(primary.isVisible()).toBe(true)
    expect(primary.opacity).toBe(0)
    expect(primary.ignoreMouseEvents).toBe(true)
    expect(primary.focusable).toBe(false)
  })

  it('同一会话跨屏切回会生成新 presentationId，旧 ACK 不能解锁新抓屏', async () => {
    withDualScreens(wm)
    for (const win of BrowserWindow.instances) markReady(win)

    const frames = [frameOf(PRIMARY), frameOf(SECONDARY_DISPLAY)]
    wm.createCaptureWindows('region', frames, [
      { windows: [], cursor: { x: 10, y: 10 } },
      { windows: [], cursor: null }
    ])

    const primary = stubWin(wm, PRIMARY.id)
    const secondary = stubWin(wm, SECONDARY_DISPLAY.id)
    const firstPrimaryId = latestInit(primary).presentationId!
    const firstPrimaryPresentation = wm.waitForCapturePresentation(PRIMARY.id, 0)

    expect(
      wm.switchActiveDisplay(SECONDARY_DISPLAY.id, {
        windows: [],
        cursor: { x: 100, y: 100 }
      })
    ).toBe(true)
    await expect(firstPrimaryPresentation).resolves.toBe(false)

    const secondaryId = latestInit(secondary).presentationId!
    const secondaryPresentation = wm.waitForCapturePresentation(SECONDARY_DISPLAY.id, 0)
    expect(
      wm.resolveCapturePresentation(secondary as unknown as Electron.BrowserWindow, {
        displayId: SECONDARY_DISPLAY.id,
        capturedAt: 0,
        presentationId: secondaryId
      })
    ).toBe(true)
    await expect(secondaryPresentation).resolves.toBe(true)

    expect(
      wm.switchActiveDisplay(PRIMARY.id, { windows: [], cursor: { x: 20, y: 20 } })
    ).toBe(true)
    const secondPrimaryId = latestInit(primary).presentationId!
    expect(secondPrimaryId).not.toBe(firstPrimaryId)
    const secondPrimaryPresentation = wm.waitForCapturePresentation(PRIMARY.id, 0)

    expect(
      wm.resolveCapturePresentation(primary as unknown as Electron.BrowserWindow, {
        displayId: PRIMARY.id,
        capturedAt: 0,
        presentationId: firstPrimaryId
      })
    ).toBe(false)
    expect(
      wm.resolveCapturePresentation(primary as unknown as Electron.BrowserWindow, {
        displayId: PRIMARY.id,
        capturedAt: 0,
        presentationId: secondPrimaryId
      })
    ).toBe(true)
    await expect(secondPrimaryPresentation).resolves.toBe(true)
  })

  it('渲染层未就绪：跨屏切换如实返回 false（让光标轮询重试），且目标窗仍不被隐藏', () => {
    withDualScreens(wm)
    // 注意：此处不调用 markReady —— 副屏渲染层尚未 did-finish-load

    const frames = [frameOf(PRIMARY), frameOf(SECONDARY_DISPLAY)]
    const ctxs: CaptureWindowContext[] = [
      { windows: [], cursor: { x: 10, y: 10 } },
      { windows: [], cursor: null }
    ]
    wm.createCaptureWindows('region', frames, ctxs)

    const secondary = stubWin(wm, 2)
    const before = secondary.calls.length

    // 光标移到副屏，但副屏渲染层还没就绪
    const ok = wm.switchActiveDisplay(2, { windows: [], cursor: { x: 100, y: 100 } })

    const switchCalls = secondary.calls.slice(before)
    // 次生病：若恒返回 true，调用方会把 activeDisplayId 推到副屏并停止重试 → 副屏整场不可见。
    // 正确语义：未真正显示就返回 false，光标轮询下一轮再试。
    expect(ok).toBe(false)
    // 即便排队未显示，目标窗也绝不能经历 hide（修复不变量在就绪/未就绪两条路径都成立）
    expect(switchCalls).not.toContain('hide')
    expect(switchCalls).not.toContain('show')
    expect(secondary.isVisible()).toBe(false)
  })

  it('无缓存帧的显示器：switchActiveDisplay 直接返回 false 且不触碰任何窗', () => {
    withDualScreens(wm)
    for (const win of BrowserWindow.instances) markReady(win)

    // 不调用 createCaptureWindows → captureFrames 为空，显示器 2 没有会话帧
    const ok = wm.switchActiveDisplay(2, { windows: [], cursor: { x: 100, y: 100 } })
    expect(ok).toBe(false)

    const secondary = stubWin(wm, 2)
    // 仅预创建的池窗透明常驻，跨屏不应激活它。
    expect(secondary.isVisible()).toBe(true)
    expect(secondary.opacity).toBe(0)
    expect(secondary.ignoreMouseEvents).toBe(true)
  })
})
