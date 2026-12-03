import { beforeEach, describe, expect, it, vi } from 'vitest'
import { CaptureService } from '../src/main/capture'
import type { CaptureFrame } from '../src/shared/types'
import { desktopCapturer, screen, SECONDARY_DISPLAY } from './stubs/electron'

const nativeMocks = vi.hoisted(() => ({
  canCaptureMacDisplayBelowWindow: vi.fn(() => true),
  canCaptureMacRegionBelowWindow: vi.fn(() => true),
  captureMacDisplay: vi.fn(async () => null),
  captureMacRegionBelowWindow: vi.fn<
    (displayId: number, nativeWindowHandle: Buffer, rect: { x: number; y: number; width: number; height: number }) => Promise<Buffer | null>
  >(),
  captureMacDisplayBelowWindow: vi.fn<
    (displayId: number, nativeWindowHandle: Buffer) => Promise<Buffer | null>
  >()
}))

vi.mock('../src/main/native-helper', () => nativeMocks)

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function png(width: number, height: number): Buffer {
  const buffer = Buffer.alloc(24)
  buffer[0] = 0x89
  buffer.write('PNG', 1, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

function frame(displayId = 1): CaptureFrame {
  return {
    displayId,
    dataURL: 'data:image/png;base64,frame',
    display: {
      id: displayId,
      bounds: { x: 0, y: 0, width: 1920, height: 1080 },
      scaleFactor: 2
    },
    capturedAt: 1
  }
}

describe('CaptureService 屏幕捕获调度', () => {
  beforeEach(() => {
    desktopCapturer.calls.length = 0
    screen.__resetDisplays()
    nativeMocks.captureMacDisplayBelowWindow.mockReset()
    nativeMocks.captureMacRegionBelowWindow.mockReset()
    nativeMocks.canCaptureMacRegionBelowWindow.mockReturnValue(true)
  })

  it('同显示器并发截帧共享一次系统捕获和 PNG 编码', async () => {
    const service = new CaptureService({ nativeMacCapture: false })

    expect(service.supportsCaptureBelowWindow()).toBe(false)
    await expect(
      service.grabDisplayBelowWindow(1, Buffer.from('unsupported'))
    ).resolves.toEqual({ status: 'unavailable' })

    const first = service.grabDisplay(1)
    const second = service.grabDisplay(1)

    expect(second).toBe(first)
    const [a, b] = await Promise.all([first, second])
    expect(a).toBe(b)
    expect(desktopCapturer.calls).toHaveLength(1)
    expect(desktopCapturer.calls[0]).toMatchObject({
      types: ['screen'],
      thumbnailSize: { width: 3840, height: 2160 }
    })
  })

  it('Retina 副屏区域按全局 DIP 原点采集，原生 PNG 尺寸匹配才返回 cropped', async () => {
    const secondaryRetina = { ...SECONDARY_DISPLAY, scaleFactor: 2 }
    screen.__setDisplays([screen.getPrimaryDisplay(), secondaryRetina])
    nativeMocks.captureMacRegionBelowWindow.mockResolvedValueOnce(png(410, 306))
    const service = new CaptureService({ nativeMacCapture: true })
    const region = { x: 15, y: 20, width: 410, height: 306 }
    const result = await service.grabRegionBelowWindow(2, Buffer.from('window'), region)

    expect(nativeMocks.captureMacRegionBelowWindow).toHaveBeenCalledWith(
      2, Buffer.from('window'), {
        x: secondaryRetina.bounds.x + 15 / secondaryRetina.scaleFactor,
        y: secondaryRetina.bounds.y + 20 / secondaryRetina.scaleFactor,
        width: 410 / secondaryRetina.scaleFactor,
        height: 306 / secondaryRetina.scaleFactor
      }
    )
    expect(result).toMatchObject({ status: 'captured', cropped: true, frame: { displayId: 2 } })
    expect(nativeMocks.captureMacDisplayBelowWindow).not.toHaveBeenCalled()
  })

  it('选区 PNG 宽高不符时返回 unavailable 而非错误尺寸图，旧 addon 不入队', async () => {
    const service = new CaptureService({ nativeMacCapture: true })
    const region = { x: 10, y: 11, width: 100, height: 80 }
    nativeMocks.captureMacRegionBelowWindow.mockResolvedValueOnce(png(200, 80))
    await expect(service.grabRegionBelowWindow(1, Buffer.from('window'), region))
      .resolves.toEqual({ status: 'unavailable' })

    nativeMocks.canCaptureMacRegionBelowWindow.mockReturnValue(false)
    await expect(service.grabRegionBelowWindow(1, Buffer.from('old-addon'), region))
      .resolves.toEqual({ status: 'unavailable' })
    expect(nativeMocks.captureMacRegionBelowWindow).toHaveBeenCalledOnce()
  })

  it('选区与旧式全屏请求共享串行通道，取消后不编码旧选区图', async () => {
    const oldWork = deferred<Buffer | null>()
    const newWork = deferred<Buffer | null>()
    nativeMocks.captureMacRegionBelowWindow.mockImplementationOnce(() => oldWork.promise)
    nativeMocks.captureMacDisplayBelowWindow.mockImplementationOnce(() => newWork.promise)
    const service = new CaptureService({ nativeMacCapture: true })
    const controller = new AbortController()
    const oldPng = png(100, 80)
    const encode = vi.spyOn(oldPng, 'toString')
    const region = service.grabRegionBelowWindow(
      1, Buffer.from('region'), { x: 10, y: 10, width: 100, height: 80 }, controller.signal
    )
    controller.abort()
    await expect(region).resolves.toEqual({ status: 'cancelled' })
    const full = service.grabDisplayBelowWindow(1, Buffer.from('full'))
    expect(nativeMocks.captureMacDisplayBelowWindow).not.toHaveBeenCalled()

    oldWork.resolve(oldPng)
    await vi.waitFor(() => expect(nativeMocks.captureMacDisplayBelowWindow).toHaveBeenCalledOnce())
    expect(encode).not.toHaveBeenCalledWith('base64')
    newWork.resolve(png(3840, 2160))
    await expect(full).resolves.toMatchObject({ status: 'captured', frame: { displayId: 1 } })
  })

  it('全局原生捕获最多运行一个任务，跨屏等待槽只保留最新请求', async () => {
    screen.__setDisplays([screen.getPrimaryDisplay(), SECONDARY_DISPLAY])
    const firstNative = deferred<Buffer | null>()
    const latestNative = deferred<Buffer | null>()
    nativeMocks.captureMacDisplayBelowWindow
      .mockImplementationOnce(() => firstNative.promise)
      .mockImplementationOnce(() => latestNative.promise)
    const service = new CaptureService({ nativeMacCapture: true })

    const first = service.grabDisplayBelowWindow(1, Buffer.from('first'))
    const superseded = service.grabDisplayBelowWindow(1, Buffer.from('superseded'))
    const latest = service.grabDisplayBelowWindow(2, Buffer.from('latest'))

    expect(nativeMocks.captureMacDisplayBelowWindow).toHaveBeenCalledTimes(1)
    await expect(superseded).resolves.toEqual({ status: 'cancelled' })

    firstNative.resolve(png(3840, 2160))
    await expect(first).resolves.toMatchObject({
      status: 'captured',
      frame: { displayId: 1 }
    })
    expect(nativeMocks.captureMacDisplayBelowWindow).toHaveBeenCalledTimes(2)
    expect(nativeMocks.captureMacDisplayBelowWindow).toHaveBeenLastCalledWith(
      2,
      Buffer.from('latest')
    )

    latestNative.resolve(png(1440, 900))
    await expect(latest).resolves.toMatchObject({
      status: 'captured',
      frame: { displayId: 2 }
    })
  })

  it('不同显示器共享全局捕获通道，原生任务严格串行运行', async () => {
    screen.__setDisplays([screen.getPrimaryDisplay(), SECONDARY_DISPLAY])
    const primaryNative = deferred<Buffer | null>()
    const secondaryNative = deferred<Buffer | null>()
    nativeMocks.captureMacDisplayBelowWindow
      .mockImplementationOnce(() => primaryNative.promise)
      .mockImplementationOnce(() => secondaryNative.promise)
    const service = new CaptureService({ nativeMacCapture: true })

    const primary = service.grabDisplayBelowWindow(1, Buffer.from('primary'))
    const secondary = service.grabDisplayBelowWindow(2, Buffer.from('secondary'))

    expect(nativeMocks.captureMacDisplayBelowWindow).toHaveBeenCalledTimes(1)
    expect(nativeMocks.captureMacDisplayBelowWindow).toHaveBeenLastCalledWith(
      1,
      Buffer.from('primary')
    )

    primaryNative.resolve(png(3840, 2160))
    await expect(primary).resolves.toMatchObject({
      status: 'captured',
      frame: { displayId: 1 }
    })
    expect(nativeMocks.captureMacDisplayBelowWindow).toHaveBeenCalledTimes(2)
    expect(nativeMocks.captureMacDisplayBelowWindow).toHaveBeenLastCalledWith(
      2,
      Buffer.from('secondary')
    )

    secondaryNative.resolve(png(1440, 900))
    await expect(secondary).resolves.toMatchObject({
      status: 'captured',
      frame: { displayId: 2 }
    })
  })

  it('取消运行中的请求会立即返回，并在原生 PNG 返回后跳过 Base64', async () => {
    const staleNative = deferred<Buffer | null>()
    const freshNative = deferred<Buffer | null>()
    nativeMocks.captureMacDisplayBelowWindow
      .mockImplementationOnce(() => staleNative.promise)
      .mockImplementationOnce(() => freshNative.promise)
    const stalePng = png(3840, 2160)
    const encode = vi.spyOn(stalePng, 'toString')
    const controller = new AbortController()
    const service = new CaptureService({ nativeMacCapture: true })

    const stale = service.grabDisplayBelowWindow(1, Buffer.from('stale'), controller.signal)
    controller.abort()
    await expect(stale).resolves.toEqual({ status: 'cancelled' })

    const fresh = service.grabDisplayBelowWindow(1, Buffer.from('fresh'))
    staleNative.resolve(stalePng)
    await vi.waitFor(() => {
      expect(nativeMocks.captureMacDisplayBelowWindow).toHaveBeenCalledTimes(2)
    })
    expect(encode).not.toHaveBeenCalledWith('base64')

    freshNative.resolve(png(3840, 2160))
    await expect(fresh).resolves.toMatchObject({
      status: 'captured',
      frame: { displayId: 1 }
    })
  })

  it('退出等待器在已取消的原生任务真正完成前保持阻塞', async () => {
    const nativeWork = deferred<Buffer | null>()
    nativeMocks.captureMacDisplayBelowWindow.mockImplementationOnce(() => nativeWork.promise)
    const controller = new AbortController()
    const service = new CaptureService({ nativeMacCapture: true })

    const request = service.grabDisplayBelowWindow(
      1,
      Buffer.from('native-work'),
      controller.signal
    )
    expect(service.hasActiveCaptureWork()).toBe(true)

    controller.abort()
    await expect(request).resolves.toEqual({ status: 'cancelled' })

    let idle = false
    const captureIdle = service.waitForCaptureIdle().then(() => {
      idle = true
    })
    await Promise.resolve()
    expect(idle).toBe(false)
    expect(service.hasActiveCaptureWork()).toBe(true)

    nativeWork.resolve(png(3840, 2160))
    await captureIdle
    expect(idle).toBe(true)
    expect(service.hasActiveCaptureWork()).toBe(false)
  })

  it('退出屏障原子拒绝新任务、清空等待槽，并只等待正在执行的 native 工作', async () => {
    const nativeWork = deferred<Buffer | null>()
    nativeMocks.captureMacDisplayBelowWindow.mockImplementationOnce(() => nativeWork.promise)
    const service = new CaptureService({ nativeMacCapture: true })

    const running = service.grabDisplayBelowWindow(1, Buffer.from('running'))
    const queued = service.grabDisplayBelowWindow(1, Buffer.from('queued'))
    const captureIdle = service.beginShutdown()

    expect(service.isShuttingDown()).toBe(true)
    await expect(running).resolves.toEqual({ status: 'cancelled' })
    await expect(queued).resolves.toEqual({ status: 'cancelled' })
    await expect(
      service.grabDisplayBelowWindow(1, Buffer.from('after-shutdown'))
    ).resolves.toEqual({ status: 'cancelled' })
    await expect(service.grabDisplay(1)).rejects.toThrow('截图服务正在退出')
    expect(nativeMocks.captureMacDisplayBelowWindow).toHaveBeenCalledOnce()

    let idle = false
    void captureIdle.then(() => {
      idle = true
    })
    await Promise.resolve()
    expect(idle).toBe(false)

    nativeWork.resolve(png(3840, 2160))
    await captureIdle
    expect(idle).toBe(true)
    expect(service.hasActiveCaptureWork()).toBe(false)
  })

  it('兼容抓屏与 below-window 共享全局通道，Esc 后不会并发新原生任务', async () => {
    const fallbackWork = deferred<CaptureFrame>()
    const nextNative = deferred<Buffer | null>()
    nativeMocks.captureMacDisplayBelowWindow.mockImplementationOnce(() => nextNative.promise)
    const service = new CaptureService({ nativeMacCapture: true })
    const grabDisplay = vi.spyOn(service, 'grabDisplay').mockReturnValue(fallbackWork.promise)
    const controller = new AbortController()

    const staleFallback = service.grabDisplayForSession(1, controller.signal)
    expect(grabDisplay).toHaveBeenCalledOnce()
    controller.abort()
    await expect(staleFallback).resolves.toEqual({ status: 'cancelled' })

    const next = service.grabDisplayBelowWindow(1, Buffer.from('next'))
    expect(nativeMocks.captureMacDisplayBelowWindow).not.toHaveBeenCalled()

    fallbackWork.resolve(frame())
    await vi.waitFor(() => {
      expect(nativeMocks.captureMacDisplayBelowWindow).toHaveBeenCalledOnce()
    })
    nextNative.resolve(png(3840, 2160))
    await expect(next).resolves.toMatchObject({
      status: 'captured',
      frame: { displayId: 1 }
    })
    grabDisplay.mockRestore()
  })

  // ---------- 区域抓屏（grabRegionBelowWindow）边界 ----------

  it('未启用原生捕获时区域抓屏直接返回 unavailable，不入原生队列', async () => {
    const service = new CaptureService({ nativeMacCapture: false })

    await expect(
      service.grabRegionBelowWindow(1, Buffer.from('window'), { x: 10, y: 11, width: 100, height: 80 })
    ).resolves.toEqual({ status: 'unavailable' })
    expect(nativeMocks.captureMacRegionBelowWindow).not.toHaveBeenCalled()
  })

  it('非 darwin 平台即使启用原生捕获也拒绝区域抓屏', async () => {
    const original = process.platform
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    try {
      const service = new CaptureService({ nativeMacCapture: true })

      await expect(
        service.grabRegionBelowWindow(1, Buffer.from('window'), { x: 10, y: 11, width: 100, height: 80 })
      ).resolves.toEqual({ status: 'unavailable' })
      expect(nativeMocks.captureMacRegionBelowWindow).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', { value: original, configurable: true })
    }
  })

  it('原生选区返回 null 或无效 PNG 时降级为 unavailable，不向上抛错', async () => {
    const service = new CaptureService({ nativeMacCapture: true })
    const region = { x: 10, y: 11, width: 100, height: 80 }

    nativeMocks.captureMacRegionBelowWindow.mockResolvedValueOnce(null)
    await expect(service.grabRegionBelowWindow(1, Buffer.from('window'), region))
      .resolves.toEqual({ status: 'unavailable' })

    // 非法 PNG 会在 pngSize 抛错，runCaptureWork 应吞掉并保持 unavailable
    nativeMocks.captureMacRegionBelowWindow.mockResolvedValueOnce(Buffer.from('not-a-png'))
    await expect(service.grabRegionBelowWindow(1, Buffer.from('window'), region))
      .resolves.toEqual({ status: 'unavailable' })
    expect(nativeMocks.captureMacRegionBelowWindow).toHaveBeenCalledTimes(2)
  })

  it('尺寸匹配的区域 PNG 返回完整 CaptureFrame 与正确 base64 dataURL', async () => {
    const service = new CaptureService({ nativeMacCapture: true })
    const region = { x: 10, y: 11, width: 100, height: 80 }
    const pngBuffer = png(100, 80)
    nativeMocks.captureMacRegionBelowWindow.mockResolvedValueOnce(pngBuffer)

    const result = await service.grabRegionBelowWindow(1, Buffer.from('window'), region)
    expect(result).toMatchObject({
      status: 'captured',
      cropped: true,
      frame: {
        displayId: 1,
        dataURL: `data:image/png;base64,${pngBuffer.toString('base64')}`,
        display: { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }
      }
    })
    if (result.status === 'captured') {
      expect(result.frame.dataURL.startsWith('data:image/png;base64,')).toBe(true)
      expect(Number.isFinite(result.frame.capturedAt)).toBe(true)
    }
  })

  it('全屏 / below-window 捕获结果不带 cropped 标记', async () => {
    const service = new CaptureService({ nativeMacCapture: true })
    nativeMocks.captureMacDisplayBelowWindow.mockResolvedValueOnce(png(3840, 2160))

    const result = await service.grabDisplayBelowWindow(1, Buffer.from('window'))
    expect(result).toMatchObject({ status: 'captured' })
    if (result.status === 'captured') {
      expect('cropped' in result).toBe(false)
    }
  })
})
