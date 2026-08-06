import { describe, expect, it, vi } from 'vitest'
import type { CapturePresentedPayload } from '../src/shared/ipc'
import {
  scheduleCapturePresented,
  type PresentationFrameClock
} from '../src/renderer/capture/presentation-ack'

class ControlledFrameClock implements PresentationFrameClock {
  private nextId = 1
  private callbacks = new Map<number, FrameRequestCallback>()
  readonly cancelled: number[] = []

  requestAnimationFrame(callback: FrameRequestCallback): number {
    const id = this.nextId++
    this.callbacks.set(id, callback)
    return id
  }

  cancelAnimationFrame(handle: number): void {
    this.cancelled.push(handle)
    this.callbacks.delete(handle)
  }

  flushFrame(timestamp = 0): void {
    const callbacks = [...this.callbacks.values()]
    this.callbacks.clear()
    for (const callback of callbacks) callback(timestamp)
  }

  pendingCount(): number {
    return this.callbacks.size
  }
}

const TOKEN: CapturePresentedPayload = {
  displayId: 3,
  capturedAt: 1720000000123,
  presentationId: 7
}

describe('capture 定位层呈现回执', () => {
  it('严格在第二个 requestAnimationFrame 才回传当前会话 token', () => {
    const clock = new ControlledFrameClock()
    const notify = vi.fn()

    scheduleCapturePresented(TOKEN, notify, clock)
    expect(clock.pendingCount()).toBe(1)
    expect(notify).not.toHaveBeenCalled()

    clock.flushFrame(16)
    expect(clock.pendingCount()).toBe(1)
    expect(notify).not.toHaveBeenCalled()

    clock.flushFrame(32)
    expect(clock.pendingCount()).toBe(0)
    expect(notify).toHaveBeenCalledOnce()
    expect(notify).toHaveBeenCalledWith(TOKEN)
  })

  it('Esc 在第一帧前取消时不会发出旧会话回执', () => {
    const clock = new ControlledFrameClock()
    const notify = vi.fn()
    const cancel = scheduleCapturePresented(TOKEN, notify, clock)

    cancel()
    clock.flushFrame(16)
    clock.flushFrame(32)

    expect(notify).not.toHaveBeenCalled()
    expect(clock.cancelled).toEqual([1])
  })

  it('第一帧后被新 F1 token 替换时会取消已排队的第二帧', () => {
    const clock = new ControlledFrameClock()
    const notify = vi.fn()
    const cancel = scheduleCapturePresented(TOKEN, notify, clock)

    clock.flushFrame(16)
    cancel()
    clock.flushFrame(32)

    expect(notify).not.toHaveBeenCalled()
    expect(clock.cancelled).toEqual([2])
  })

  it('快照 token 不受调用方随后修改 payload 影响', () => {
    const clock = new ControlledFrameClock()
    const notify = vi.fn()
    const mutable = { ...TOKEN }

    scheduleCapturePresented(mutable, notify, clock)
    mutable.capturedAt += 1
    clock.flushFrame(16)
    clock.flushFrame(32)

    expect(notify).toHaveBeenCalledWith(TOKEN)
  })
})
