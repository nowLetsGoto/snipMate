import { beforeEach, describe, expect, it } from 'vitest'
import { CaptureService } from '../src/main/capture'
import { desktopCapturer } from './stubs/electron'

describe('CaptureService 屏幕捕获调度', () => {
  beforeEach(() => {
    desktopCapturer.calls.length = 0
  })

  it('同显示器并发截帧共享一次系统捕获和 PNG 编码', async () => {
    const service = new CaptureService({ nativeMacCapture: false })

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
})
