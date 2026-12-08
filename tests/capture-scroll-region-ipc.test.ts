/**
 * IPC.CaptureScrollRegion 的边界与回退契约测试。
 *
 * 覆盖主进程 handler（src/main/ipc.ts）从会话校验、物理像素选区校验、
 * 原生选区抓屏，到三级回退（干净全屏 / 隐藏遮罩兼容全屏）的每条分支，
 * 以及 window.snip.grabScrollRegion 的返回类型契约。
 * 渲染层裁剪与 stitching 不在本文件范围内（由 stitch.test.ts 覆盖）。
 */
import { beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest'
import { IPC } from '../src/shared/ipc'
import type { CaptureScrollRegionResult, SnipAPI } from '../src/shared/ipc'
import { IpcRouter } from '../src/main/ipc'
import type { IpcRouterDeps } from '../src/main/ipc'
import type { CaptureAttemptResult } from '../src/main/capture'
import type { CaptureFrame, Rect } from '../src/shared/types'

const ipcMocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  fromWebContents: vi.fn(),
  getAllDisplays: vi.fn(),
  sendScrollAt: vi.fn(),
  startScrollMonitor: vi.fn(),
  stopScrollMonitor: vi.fn(),
  getScrollDirection: vi.fn(),
  getScrollTargetPid: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: ipcMocks.fromWebContents },
  Menu: { buildFromTemplate: vi.fn() },
  app: { getPath: vi.fn(() => '/tmp') },
  clipboard: { writeImage: vi.fn(), writeText: vi.fn() },
  dialog: { showSaveDialog: vi.fn() },
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      ipcMocks.handlers.set(channel, handler)
    }),
    on: vi.fn()
  },
  nativeImage: { createFromDataURL: vi.fn() },
  screen: { getAllDisplays: ipcMocks.getAllDisplays },
  shell: { openExternal: vi.fn() }
}))

vi.mock('../src/main/native-helper', () => ({
  sendMacScrollAt: ipcMocks.sendScrollAt,
  startMacScrollMonitor: ipcMocks.startScrollMonitor,
  stopMacScrollMonitor: ipcMocks.stopScrollMonitor,
  getMacScrollDirection: ipcMocks.getScrollDirection,
  getMacScrollTargetPid: ipcMocks.getScrollTargetPid
}))

const DISPLAY = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  scaleFactor: 2
}
/** 物理像素边界 = DIP × scaleFactor = 3840 × 2160 */
const PHYSICAL_WIDTH = DISPLAY.bounds.width * DISPLAY.scaleFactor
const PHYSICAL_HEIGHT = DISPLAY.bounds.height * DISPLAY.scaleFactor

const REGION_DATA_URL = 'data:image/png;base64,region'
const CLEAN_DATA_URL = 'data:image/png;base64,clean'
const FALLBACK_DATA_URL = 'data:image/png;base64,fallback'
const VALID_REGION: Rect = { x: 2, y: 3, width: 20, height: 30 }

function captureFrame(dataURL: string, display = DISPLAY): CaptureFrame {
  return {
    displayId: display.id,
    dataURL,
    display: {
      id: display.id,
      bounds: { ...display.bounds },
      scaleFactor: display.scaleFactor
    },
    capturedAt: 42
  }
}

function validPayload(regionPhysical: Rect = VALID_REGION): {
  displayId: number
  capturedAt: number
  regionPhysical: Rect
} {
  return { displayId: DISPLAY.id, capturedAt: 42, regionPhysical }
}

interface RouterOptions {
  /** 会话是否有效；传函数可在抓屏过程中动态失效。 */
  session?: boolean | (() => boolean)
  /** 会话 AbortSignal；传 null 模拟信号缺失。 */
  signal?: AbortSignal | null
  /** 覆盖 fromWebContents 的返回值；传 null 模拟找不到遮罩窗。 */
  captureWindow?: unknown | null
  destroyed?: boolean
  displays?: unknown[]
}

function createRouter(options: RouterOptions = {}) {
  const session = options.session ?? true
  const isCurrentCaptureSession = vi.fn(() =>
    typeof session === 'function' ? session() : session
  )
  const signal =
    options.signal === undefined ? new AbortController().signal : options.signal
  const getCaptureSessionSignal = vi.fn(() => signal)
  const captureWindow =
    options.captureWindow === undefined
      ? {
          isDestroyed: vi.fn(() => options.destroyed ?? false),
          getNativeWindowHandle: vi.fn(() => Buffer.from('native-window'))
        }
      : options.captureWindow
  const windowManager = {
    isCurrentCaptureSession,
    getCaptureSessionSignal,
    setCaptureWindowsOpacity: vi.fn()
  }
  const captureService = {
    grabRegionBelowWindow: vi.fn(async (): Promise<CaptureAttemptResult> => ({
      status: 'captured',
      cropped: true,
      frame: captureFrame(REGION_DATA_URL)
    })),
    grabDisplayBelowWindow: vi.fn(async (): Promise<CaptureAttemptResult> => ({
      status: 'unavailable'
    })),
    grabDisplayForSession: vi.fn(async (): Promise<CaptureAttemptResult> => ({
      status: 'unavailable'
    }))
  }
  const router = new IpcRouter({
    captureService,
    windowManager,
    settingsStore: {},
    shortcutManager: {},
    trayController: {},
    translationService: {},
    actions: { startCapture: vi.fn(), openPicker: vi.fn(), endCapture: vi.fn() }
  } as unknown as IpcRouterDeps)
  router.registerHandlers()
  ipcMocks.fromWebContents.mockReturnValue(captureWindow)
  ipcMocks.getAllDisplays.mockReturnValue(options.displays ?? [DISPLAY])

  const invoke = (payload: unknown): unknown => {
    const handler = ipcMocks.handlers.get(IPC.CaptureScrollRegion)
    if (!handler) throw new Error('CaptureScrollRegion handler was not registered')
    return handler({ sender: {} }, payload)
  }
  return { invoke, captureService, windowManager, getCaptureSessionSignal }
}

function expectNoCapture(
  captureService: ReturnType<typeof createRouter>['captureService']
): void {
  expect(captureService.grabRegionBelowWindow).not.toHaveBeenCalled()
  expect(captureService.grabDisplayBelowWindow).not.toHaveBeenCalled()
  expect(captureService.grabDisplayForSession).not.toHaveBeenCalled()
}

describe('grabScrollRegion 接口类型契约', () => {
  it('SnipAPI.grabScrollRegion 返回 Promise<CaptureScrollRegionResult>', () => {
    expectTypeOf<ReturnType<SnipAPI['grabScrollRegion']>>().toEqualTypeOf<
      Promise<CaptureScrollRegionResult>
    >()
  })

  it('CaptureScrollRegionResult 由 dataURL 与 cropped 组成', () => {
    expectTypeOf<CaptureScrollRegionResult>().toEqualTypeOf<{
      dataURL: string
      cropped: boolean
    }>()
  })
})

describe('自动滚轮目标与方向 IPC', () => {
  beforeEach(() => {
    ipcMocks.handlers.clear()
    ipcMocks.fromWebContents.mockReset()
    ipcMocks.getAllDisplays.mockReset()
    ipcMocks.sendScrollAt.mockReset()
    ipcMocks.startScrollMonitor.mockReset().mockReturnValue(true)
    ipcMocks.stopScrollMonitor.mockReset()
    ipcMocks.getScrollDirection.mockReset().mockReturnValue({ direction: 'reverse', sequence: 7 })
    ipcMocks.getScrollTargetPid.mockReset().mockReturnValue(0)
  })

  it('CaptureScrollAt 把 targetPid 与显示器内 DIP 坐标传给原生层', () => {
    createRouter()
    const handler = ipcMocks.handlers.get(IPC.CaptureScrollAt)
    expect(handler).toBeDefined()
    handler!({
      sender: {}
    }, {
      displayId: 1,
      capturedAt: 42,
      x: 10,
      y: 20,
      pixels: 30,
      targetPid: 123
    })
    expect(ipcMocks.sendScrollAt).toHaveBeenCalledWith(10, 20, 30, 123, false)
  })

  it('CaptureScrollAt up=true 时向原生层传递向上滚轮标志', () => {
    createRouter()
    const handler = ipcMocks.handlers.get(IPC.CaptureScrollAt)
    handler!(
      { sender: {} },
      { displayId: 1, capturedAt: 42, x: 10, y: 20, pixels: 30, targetPid: 123, up: true }
    )
    expect(ipcMocks.sendScrollAt).toHaveBeenCalledWith(10, 20, 30, 123, true)
  })

  it('CaptureScrollAt 拒绝非布尔 up', () => {
    createRouter()
    const handler = ipcMocks.handlers.get(IPC.CaptureScrollAt)
    expect(() =>
      handler!(
        { sender: {} },
        { displayId: 1, capturedAt: 42, x: 10, y: 20, pixels: 30, up: 'yes' as unknown as boolean }
      )
    ).toThrow()
    expect(ipcMocks.sendScrollAt).not.toHaveBeenCalled()
  })

  it('主进程按全局屏幕点解析目标 PID，并优先于渲染层提示', () => {
    createRouter()
    ipcMocks.getScrollTargetPid.mockReturnValue(77)
    const handler = ipcMocks.handlers.get(IPC.CaptureScrollAt)
    handler!(
      { sender: {} },
      { displayId: 1, capturedAt: 42, x: 10, y: 20, pixels: 30, targetPid: 123 }
    )
    expect(ipcMocks.getScrollTargetPid).toHaveBeenCalledWith(10, 20)
    expect(ipcMocks.sendScrollAt).toHaveBeenCalledWith(10, 20, 30, 77, false)
  })

  it.each([0, -1, 1.5, Number.NaN])('拒绝非法 targetPid=%s', (targetPid) => {
    createRouter()
    const handler = ipcMocks.handlers.get(IPC.CaptureScrollAt)
    expect(() =>
      handler!({
        sender: {}
      }, {
        displayId: 1,
        capturedAt: 42,
        x: 10,
        y: 20,
        pixels: 30,
        targetPid
      })
    ).toThrow()
    expect(ipcMocks.sendScrollAt).not.toHaveBeenCalled()
  })

  it('CaptureStart 为滚动会话重置并启动方向监听', async () => {
    createRouter()
    const handler = ipcMocks.handlers.get(IPC.CaptureStart)
    expect(handler).toBeDefined()
    await handler!({ sender: {} }, { mode: 'scroll' })
    expect(ipcMocks.stopScrollMonitor).toHaveBeenCalled()
    expect(ipcMocks.startScrollMonitor).toHaveBeenCalled()
  })

  it('CaptureScrollDirection 返回真实滚轮方向与序号', () => {
    createRouter()
    const handler = ipcMocks.handlers.get(IPC.CaptureScrollDirection)
    expect(handler).toBeDefined()
    expect(handler!()).toEqual({ direction: 'reverse', sequence: 7 })
  })

  it('CaptureScrollDirection(reset=true) 重建只读滚轮监听', () => {
    createRouter()
    const handler = ipcMocks.handlers.get(IPC.CaptureScrollDirection)
    expect(handler).toBeDefined()
    expect(handler!(undefined, true)).toEqual({ direction: 'reverse', sequence: 7 })
    expect(ipcMocks.stopScrollMonitor).toHaveBeenCalled()
    expect(ipcMocks.startScrollMonitor).toHaveBeenCalled()
  })
})

describe('CaptureScrollRegion IPC 边界', () => {
  beforeEach(() => {
    ipcMocks.handlers.clear()
    ipcMocks.fromWebContents.mockReset()
    ipcMocks.getAllDisplays.mockReset()
    ipcMocks.sendScrollAt.mockReset()
    ipcMocks.startScrollMonitor.mockReset().mockReturnValue(true)
    ipcMocks.stopScrollMonitor.mockReset()
    ipcMocks.getScrollDirection.mockReset().mockReturnValue({ direction: 'reverse', sequence: 7 })
    ipcMocks.getScrollTargetPid.mockReset().mockReturnValue(0)
  })

  // ---------- 会话 / 载荷守卫 ----------

  describe('会话与载荷守卫', () => {
    it.each([
      ['payload 缺失', undefined],
      ['payload 为 null', null],
      ['payload 非对象', 'bad-payload'],
      ['payload 为空对象', {}]
    ])('拒绝%s，且不触发任何抓屏', async (_name, payload) => {
      const { invoke, captureService } = createRouter()

      await expect(invoke(payload)).rejects.toThrow('截图会话已结束')
      expectNoCapture(captureService)
    })

    it.each([
      ['displayId 为小数', { displayId: 1.5, capturedAt: 42, regionPhysical: VALID_REGION }],
      ['displayId 为 NaN', { displayId: Number.NaN, capturedAt: 42, regionPhysical: VALID_REGION }],
      ['displayId 为 Infinity', { displayId: Number.POSITIVE_INFINITY, capturedAt: 42, regionPhysical: VALID_REGION }],
      ['displayId 为字符串', { displayId: '1', capturedAt: 42, regionPhysical: VALID_REGION }],
      ['capturedAt 为小数', { displayId: 1, capturedAt: 1.5, regionPhysical: VALID_REGION }],
      ['capturedAt 为 NaN', { displayId: 1, capturedAt: Number.NaN, regionPhysical: VALID_REGION }],
      ['capturedAt 为 Infinity', { displayId: 1, capturedAt: Number.POSITIVE_INFINITY, regionPhysical: VALID_REGION }],
      ['capturedAt 为字符串', { displayId: 1, capturedAt: '42', regionPhysical: VALID_REGION }]
    ])('拒绝%s（会话令牌必须是安全整数）', async (_name, payload) => {
      const { invoke, captureService } = createRouter()

      await expect(invoke(payload)).rejects.toThrow('截图会话已结束')
      expectNoCapture(captureService)
    })

    it('fromWebContents 找不到遮罩窗时拒绝', async () => {
      const { invoke, captureService } = createRouter({ captureWindow: null })

      await expect(invoke(validPayload())).rejects.toThrow('截图会话已结束')
      expectNoCapture(captureService)
    })

    it('遮罩窗已销毁时拒绝', async () => {
      const { invoke, captureService } = createRouter({ destroyed: true })

      await expect(invoke(validPayload())).rejects.toThrow('截图会话已结束')
      expectNoCapture(captureService)
    })

    it('会话令牌不再匹配当前会话时拒绝', async () => {
      const { invoke, captureService } = createRouter({ session: false })

      await expect(invoke(validPayload())).rejects.toThrow('截图会话已结束')
      expectNoCapture(captureService)
    })

    it('缺失会话 AbortSignal 时拒绝', async () => {
      const { invoke, captureService } = createRouter({ signal: null })

      await expect(invoke(validPayload())).rejects.toThrow('截图会话已结束')
      expectNoCapture(captureService)
    })
  })

  // ---------- 显示器 / 选区合法性 ----------

  describe('显示器与选区合法性', () => {
    it('找不到目标显示器时拒绝', async () => {
      const { invoke, captureService } = createRouter({ displays: [] })

      await expect(invoke(validPayload())).rejects.toThrow('无效的显示器物理像素选区')
      expectNoCapture(captureService)
    })

    it.each([
      ['region 缺失', undefined],
      ['region 为 null', null],
      ['region 为字符串', 'region'],
      ['region 为数字', 7],
      ['region 为数组', []],
      ['region 缺字段', {}],
      ['region 字段为字符串', { x: '0', y: 0, width: 20, height: 30 }]
    ])('拒绝%s选区且不启动原生抓屏', async (_name, regionPhysical) => {
      const { invoke, captureService } = createRouter()

      await expect(
        invoke({ displayId: 1, capturedAt: 42, regionPhysical })
      ).rejects.toThrow()
      expectNoCapture(captureService)
    })

    it.each([
      ['负 x', { x: -1, y: 0, width: 1, height: 1 }],
      ['负 y', { x: 0, y: -1, width: 1, height: 1 }],
      ['零宽', { x: 0, y: 0, width: 0, height: 1 }],
      ['零高', { x: 0, y: 0, width: 1, height: 0 }],
      ['负宽', { x: 0, y: 0, width: -10, height: 1 }],
      ['右侧越界', { x: PHYSICAL_WIDTH - 1, y: 0, width: 2, height: 1 }],
      ['底部越界', { x: 0, y: PHYSICAL_HEIGHT - 1, width: 1, height: 2 }],
      ['非有限坐标', { x: Number.NaN, y: 0, width: 1, height: 1 }],
      ['x 为 Infinity', { x: Number.POSITIVE_INFINITY, y: 0, width: 1, height: 1 }],
      ['width 为 -Infinity', { x: 0, y: 0, width: Number.NEGATIVE_INFINITY, height: 1 }],
      ['height 为 Infinity', { x: 0, y: 0, width: 1, height: Number.POSITIVE_INFINITY }],
      ['取整后宽度为零', { x: 0, y: 0, width: 0.4, height: 1 }],
      ['取整后右侧越界', { x: PHYSICAL_WIDTH - 0.5, y: 0, width: 0.5, height: 1 }]
    ])('拒绝%s选区且不启动原生抓屏', async (_name, regionPhysical) => {
      const { invoke, captureService } = createRouter()

      await expect(
        invoke({ displayId: 1, capturedAt: 42, regionPhysical })
      ).rejects.toThrow()
      expectNoCapture(captureService)
    })

    it('按显示器 scaleFactor 换算物理像素边界（scaleFactor=1）', async () => {
      const nonRetina = {
        id: 3,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1
      }
      const { invoke, captureService } = createRouter({ displays: [nonRetina] })

      // 物理边界为 1920×1080，右下角单像素合法
      await expect(
        invoke({
          displayId: 3,
          capturedAt: 42,
          regionPhysical: { x: 1919, y: 1079, width: 1, height: 1 }
        })
      ).resolves.toEqual({ dataURL: REGION_DATA_URL, cropped: true })
      expect(captureService.grabRegionBelowWindow).toHaveBeenCalledWith(
        3,
        Buffer.from('native-window'),
        { x: 1919, y: 1079, width: 1, height: 1 },
        expect.any(AbortSignal)
      )
    })

    it('scaleFactor=1 时按 1920 物理宽度拒绝越界选区', async () => {
      const nonRetina = {
        id: 3,
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1
      }
      const { invoke, captureService } = createRouter({ displays: [nonRetina] })

      await expect(
        invoke({
          displayId: 3,
          capturedAt: 42,
          regionPhysical: { x: 1919, y: 0, width: 2, height: 1 }
        })
      ).rejects.toThrow('选区必须在当前显示器物理像素边界内')
      expectNoCapture(captureService)
    })
  })

  // ---------- 原生区域抓屏成功：cropped=true ----------

  describe('原生区域抓屏成功（cropped=true）', () => {
    it.each([
      ['左上角单像素', { x: 0, y: 0, width: 1, height: 1 }],
      ['右下角单像素', { x: PHYSICAL_WIDTH - 1, y: PHYSICAL_HEIGHT - 1, width: 1, height: 1 }],
      ['整屏选区', { x: 0, y: 0, width: PHYSICAL_WIDTH, height: PHYSICAL_HEIGHT }]
    ])('接受显示器边界内的%s选区', async (_name, regionPhysical) => {
      const { invoke, captureService } = createRouter()

      await expect(
        invoke({ displayId: 1, capturedAt: 42, regionPhysical })
      ).resolves.toEqual({ dataURL: REGION_DATA_URL, cropped: true })
      expect(captureService.grabRegionBelowWindow).toHaveBeenCalledWith(
        1,
        Buffer.from('native-window'),
        regionPhysical,
        expect.any(AbortSignal)
      )
      // 成功路径不得触发任何回退或遮罩透明度切换
      expect(captureService.grabDisplayBelowWindow).not.toHaveBeenCalled()
      expect(captureService.grabDisplayForSession).not.toHaveBeenCalled()
    })

    it('将有效的分数物理像素选区取整后再交给后端', async () => {
      const { invoke, captureService } = createRouter()

      await expect(
        invoke({
          displayId: 1,
          capturedAt: 42,
          regionPhysical: { x: 0.49, y: 0.49, width: 1.01, height: 1.01 }
        })
      ).resolves.toEqual({ dataURL: REGION_DATA_URL, cropped: true })
      expect(captureService.grabRegionBelowWindow).toHaveBeenCalledWith(
        1,
        Buffer.from('native-window'),
        { x: 0, y: 0, width: 1, height: 1 },
        expect.any(AbortSignal)
      )
    })

    it('把当前会话 AbortSignal 原样传给后端', async () => {
      const signal = new AbortController().signal
      const { invoke, captureService } = createRouter({ signal })

      await invoke(validPayload())
      expect(captureService.grabRegionBelowWindow).toHaveBeenCalledWith(
        1,
        Buffer.from('native-window'),
        VALID_REGION,
        signal
      )
    })
  })

  // ---------- 回退链：cropped=false ----------

  describe('回退链（cropped=false 表示返回完整显示器帧）', () => {
    it('原生区域抓屏不可用时先回退到窗口下方干净全屏帧', async () => {
      const { invoke, captureService, windowManager } = createRouter()
      captureService.grabRegionBelowWindow.mockResolvedValue({ status: 'unavailable' })
      captureService.grabDisplayBelowWindow.mockResolvedValue({
        status: 'captured',
        frame: captureFrame(CLEAN_DATA_URL)
      })

      await expect(invoke(validPayload())).resolves.toEqual({
        dataURL: CLEAN_DATA_URL,
        cropped: false
      })
      expect(captureService.grabDisplayForSession).not.toHaveBeenCalled()
      expect(windowManager.setCaptureWindowsOpacity).not.toHaveBeenCalled()
    })

    it('干净全屏也不可用时隐藏遮罩后回退，并恢复遮罩', async () => {
      const { invoke, captureService, windowManager } = createRouter()
      captureService.grabRegionBelowWindow.mockResolvedValue({ status: 'unavailable' })
      captureService.grabDisplayForSession.mockResolvedValue({
        status: 'captured',
        frame: captureFrame(FALLBACK_DATA_URL)
      })

      await expect(invoke(validPayload())).resolves.toEqual({
        dataURL: FALLBACK_DATA_URL,
        cropped: false
      })
      expect(windowManager.setCaptureWindowsOpacity.mock.calls).toEqual([[0], [1]])
    })

    it('三级抓屏都不可用时抛「无法捕获当前显示器」并恢复遮罩', async () => {
      const { invoke, captureService, windowManager } = createRouter()
      captureService.grabRegionBelowWindow.mockResolvedValue({ status: 'unavailable' })
      // clean / fallback 默认均为 unavailable

      await expect(invoke(validPayload())).rejects.toThrow('无法捕获当前显示器')
      expect(windowManager.setCaptureWindowsOpacity.mock.calls).toEqual([[0], [1]])
    })

    it('区域抓屏被取消时直接拒绝且不进入任何回退', async () => {
      const { invoke, captureService, windowManager } = createRouter()
      captureService.grabRegionBelowWindow.mockResolvedValue({ status: 'cancelled' })

      await expect(invoke(validPayload())).rejects.toThrow(
        '本次滚动帧已被更新的抓屏请求替代'
      )
      expect(captureService.grabDisplayBelowWindow).not.toHaveBeenCalled()
      expect(captureService.grabDisplayForSession).not.toHaveBeenCalled()
      expect(windowManager.setCaptureWindowsOpacity).not.toHaveBeenCalled()
    })

    it('干净全屏抓屏被取消时直接拒绝且不隐藏遮罩', async () => {
      const { invoke, captureService, windowManager } = createRouter()
      captureService.grabRegionBelowWindow.mockResolvedValue({ status: 'unavailable' })
      captureService.grabDisplayBelowWindow.mockResolvedValue({ status: 'cancelled' })

      await expect(invoke(validPayload())).rejects.toThrow(
        '本次滚动帧已被更新的抓屏请求替代'
      )
      expect(captureService.grabDisplayForSession).not.toHaveBeenCalled()
      expect(windowManager.setCaptureWindowsOpacity).not.toHaveBeenCalled()
    })

    it('兼容全屏抓屏被取消时抛错且恢复遮罩', async () => {
      const { invoke, captureService, windowManager } = createRouter()
      captureService.grabRegionBelowWindow.mockResolvedValue({ status: 'unavailable' })
      captureService.grabDisplayForSession.mockResolvedValue({ status: 'cancelled' })

      await expect(invoke(validPayload())).rejects.toThrow(
        '本次滚动帧已被更新的抓屏请求替代'
      )
      expect(windowManager.setCaptureWindowsOpacity.mock.calls).toEqual([[0], [1]])
    })
  })

  // ---------- 会话中途失效 ----------

  describe('会话中途失效', () => {
    it('区域抓屏返回后会话失效则丢弃结果', async () => {
      let alive = true
      const { invoke, captureService } = createRouter({ session: () => alive })
      captureService.grabRegionBelowWindow.mockImplementation(async () => {
        alive = false
        return { status: 'captured', cropped: true, frame: captureFrame(REGION_DATA_URL) }
      })

      await expect(invoke(validPayload())).rejects.toThrow('截图会话已结束')
      expect(captureService.grabDisplayBelowWindow).not.toHaveBeenCalled()
    })

    it('干净全屏返回后会话失效则丢弃结果', async () => {
      let alive = true
      const { invoke, captureService } = createRouter({ session: () => alive })
      captureService.grabRegionBelowWindow.mockResolvedValue({ status: 'unavailable' })
      captureService.grabDisplayBelowWindow.mockImplementation(async () => {
        alive = false
        return { status: 'captured', frame: captureFrame(CLEAN_DATA_URL) }
      })

      await expect(invoke(validPayload())).rejects.toThrow('截图会话已结束')
      expect(captureService.grabDisplayForSession).not.toHaveBeenCalled()
    })

    it('隐藏遮罩等待期间会话失效会抛出，并恢复遮罩不透明度', async () => {
      let alive = true
      const { invoke, captureService, windowManager } = createRouter({
        session: () => alive
      })
      captureService.grabRegionBelowWindow.mockResolvedValue({ status: 'unavailable' })
      windowManager.setCaptureWindowsOpacity.mockImplementation((opacity: number) => {
        if (opacity === 0) alive = false
      })

      await expect(invoke(validPayload())).rejects.toThrow('截图会话已结束')
      expect(captureService.grabDisplayForSession).not.toHaveBeenCalled()
      // setOpacity(0) 与会话校验同处 try 内；即使 Esc / 新会话使 token 失效，
      // finally 仍必须把窗池恢复到可见状态。
      expect(windowManager.setCaptureWindowsOpacity.mock.calls).toEqual([[0], [1]])
    })
  })
})
