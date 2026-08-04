/**
 * CaptureInitData 契约测试：验证 createCaptureWindow 在 did-finish-load 时
 * 始终通过 capture:init-data 通道推送包含 windows + cursor 字段的初始化数据。
 *
 * electron 走 tests/stubs 替身（BrowserWindow / screen），
 * 与 window-manager-pins.test.ts 同一策略：直接引 stub 路径保证 typecheck:test 安全。
 */
import { beforeEach, describe, expect, it } from 'vitest'
import { BrowserWindow } from './stubs/electron'
import { IPC } from '../src/shared/ipc'
import { createCaptureWindow, type CaptureWindowContext } from '../src/main/windows/capture-window'
import type { CaptureFrame, CaptureInitData, CaptureMode } from '../src/shared/types'

/** 构造一个最小合法 frame（物理像素 dataURL + display 信息） */
function makeFrame(): CaptureFrame {
  return {
    displayId: 1,
    dataURL: 'data:image/png;base64,iVBOR',
    display: {
      id: 1,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 2
    },
    capturedAt: Date.now()
  }
}

const MODE: CaptureMode = 'region'
const WINDOW_ID = 'capture:1'

/**
 * 辅助：创建 capture 窗口并触发 did-finish-load，返回 stub 捕获到的第一条 send。
 * createCaptureWindow 内部会 loadRenderer（stub 里 loadURL 返回 resolved promise），
 * 然后我们在 webContents 上手动 emit 'did-finish-load' 以驱动 initData 推送。
 */
function triggerInitData(
  ctx: CaptureWindowContext
): { channel: string; payload: CaptureInitData } {
  const win = createCaptureWindow(makeFrame(), MODE, WINDOW_ID, ctx)
  win.webContents.emit('did-finish-load')
  const sent = (win.webContents as unknown as { sent: { channel: string; payload: unknown }[] })
    .sent
  expect(sent.length).toBeGreaterThanOrEqual(1)
  const init = sent.find((s) => s.channel === IPC.CaptureInitData)
  expect(init).toBeDefined()
  return init as { channel: string; payload: CaptureInitData }
}

describe('createCaptureWindow — CaptureInitData 契约', () => {
  beforeEach(() => {
    BrowserWindow.instances.length = 0
  })

  it('空权限回退场景：windows=[] 且 cursor=null 时 initData 形状正确', () => {
    const ctx: CaptureWindowContext = { windows: [], cursor: null }
    const { channel, payload } = triggerInitData(ctx)

    expect(channel).toBe(IPC.CaptureInitData)
    expect(payload.mode).toBe(MODE)
    expect(payload.frame).toBeDefined()
    expect(payload.windows).toEqual([])
    expect(payload.cursor).toBeNull()
  })

  it('有窗口探测结果 + 光标值时 initData 形状正确', () => {
    const ctx: CaptureWindowContext = {
      windows: [
        { x: 10, y: 20, width: 800, height: 600 },
        { x: 0, y: 0, width: 1920, height: 40 }
      ],
      cursor: { x: 500, y: 300 }
    }
    const { payload } = triggerInitData(ctx)

    expect(payload.windows).toHaveLength(2)
    expect(payload.windows).toEqual(ctx.windows)
    expect(payload.cursor).toEqual({ x: 500, y: 300 })
  })

  it('initData 始终携带 windows 数组字段（不为 undefined）', () => {
    const ctx: CaptureWindowContext = { windows: [], cursor: null }
    const { payload } = triggerInitData(ctx)

    expect(Array.isArray(payload.windows)).toBe(true)
    expect(payload.windows).toBeDefined()
  })

  it('initData 始终携带 cursor 字段（不为 undefined）', () => {
    const ctx: CaptureWindowContext = { windows: [], cursor: { x: 0, y: 0 } }
    const { payload } = triggerInitData(ctx)

    expect(payload.cursor).toBeDefined()
    expect(payload.cursor).not.toBeUndefined()
  })

  it('windows 数组内容原样透传（引用一致性）', () => {
    const rects = [
      { x: 100, y: 100, width: 500, height: 400 },
      { x: 200, y: 200, width: 300, height: 200 }
    ]
    const ctx: CaptureWindowContext = { windows: rects, cursor: null }
    const { payload } = triggerInitData(ctx)

    expect(payload.windows).toBe(rects)
  })

  it('cursor=null 原样透传（不变形为 undefined）', () => {
    const ctx: CaptureWindowContext = { windows: [], cursor: null }
    const { payload } = triggerInitData(ctx)

    expect(payload.cursor).toBeNull()
  })

  it('frame 字段原样透传（引用一致性）', () => {
    const frame = makeFrame()
    const ctx: CaptureWindowContext = { windows: [], cursor: null }
    const win = createCaptureWindow(frame, MODE, WINDOW_ID, ctx)
    win.webContents.emit('did-finish-load')
    const sent = (win.webContents as unknown as { sent: { channel: string; payload: unknown }[] })
      .sent
    const init = sent.find((s) => s.channel === IPC.CaptureInitData)!
    const payload = init.payload as CaptureInitData

    expect(payload.frame).toBe(frame)
  })
})
