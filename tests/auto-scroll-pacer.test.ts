/**
 * 用 mock 帧序列验证自动滚动闭环：小步滚动、短暂停顿、到底停止、
 * 过快断层暂停与回滚恢复，均不会盲发滚轮或把未验证的帧写入长图。
 */
import { describe, expect, it } from 'vitest'
import {
  AutoScrollPacer,
  formatAutoScrollError,
  type AutoScrollSnapshot
} from '../src/renderer/capture/auto-scroll-pacer'
import { StitchEngine } from '../src/renderer/capture/stitch'
import { makeFrame } from './helpers/fake-canvas'

const W = 8
const H = 96

function snapshot(engine: StitchEngine): AutoScrollSnapshot {
  return { outputHeight: engine.outputHeight, frameCount: engine.frameCount }
}

function documentFrame(offset: number): ImageData {
  return makeFrame(W, H, (y) => 1000 + (offset + y) * 17)
}

function repeatedFrame(offset: number): ImageData {
  return makeFrame(W, H, (y) =>
    (offset + y) % 24 < 8 ? 0xddeeff : 0xffffff
  )
}

function forwardFrame(offset: number, step: number): ImageData {
  return documentFrame(offset + step)
}

describe('AutoScrollPacer', () => {
  it('把辅助功能 IPC 错误转成可操作提示，不直接展示 remote method 前缀', () => {
    const message = formatAutoScrollError(
      new Error(
        "Error invoking remote method 'capture:scroll-at': Error: 需要在系统设置中授予辅助功能权限后重试滚动截图"
      )
    )
    expect(message).toContain('辅助功能')
    expect(message).toContain('系统设置')
    expect(message).not.toContain('remote method')
  })

  it('普通抓帧错误去掉 IPC 前缀但保留原因', () => {
    expect(
      formatAutoScrollError(new Error("Error invoking remote method 'capture:scroll-at': Error: 目标窗口已关闭"))
    ).toBe('目标窗口已关闭')
  })

  it('连续静止帧先放大步长重试，达到上限后判定到底', () => {
    const pacer = new AutoScrollPacer(4)
    const before = { outputHeight: H, frameCount: 1 }
    const after = { outputHeight: H, frameCount: 1 }
    const decisions = Array.from({ length: 4 }, () =>
      pacer.observe({ result: 'duplicate', before, after, direction: null })
    )
    expect(decisions.map((d) => d.action)).toEqual(['retry', 'retry', 'retry', 'complete'])
    expect(decisions[0].stepScale).toBeGreaterThan(1)
    expect(decisions[2].stepScale).toBeLessThanOrEqual(2)
  })

  it('断层、抓帧失败和反向滚动立即暂停', () => {
    const pacer = new AutoScrollPacer()
    const before = { outputHeight: H, frameCount: 1 }
    const after = { outputHeight: H, frameCount: 1 }
    expect(
      pacer.observe({ result: 'no-overlap', before, after, direction: null }).action
    ).toBe('pause')
    expect(
      pacer.observe({ result: 'error', before, after, direction: null }).action
    ).toBe('pause')
    expect(
      pacer.observe({ result: 'added', before, after, direction: 'reverse' }).action
    ).toBe('pause')
  })

  it('静止后恢复推进会清零停顿计数', () => {
    const pacer = new AutoScrollPacer(3)
    const idle = { outputHeight: H, frameCount: 1 }
    expect(pacer.observe({ result: 'duplicate', before: idle, after: idle, direction: null }).action).toBe('retry')
    expect(
      pacer.observe({
        result: 'added',
        before: idle,
        after: { outputHeight: H + 20, frameCount: 2 },
        direction: 'forward'
      }).action
    ).toBe('advance')
    expect(pacer.observe({ result: 'duplicate', before: idle, after: idle, direction: null }).action).toBe('retry')
    expect(pacer.observe({ result: 'duplicate', before: idle, after: idle, direction: null }).action).toBe('retry')
    expect(pacer.observe({ result: 'duplicate', before: idle, after: idle, direction: null }).action).toBe('complete')
  })

  it('用小步 mock 聊天页滚动得到连续长图，每步都经过帧验证', () => {
    const engine = new StitchEngine()
    const pacer = new AutoScrollPacer()
    const step = 18
    const actions: string[] = []
    let offset = 0

    expect(engine.appendFrame(documentFrame(offset))).toBe('added')
    for (let i = 0; i < 6; i++) {
      const before = snapshot(engine)
      const result = engine.appendFrame(forwardFrame(offset, step), step, null, 'forward')
      const after = snapshot(engine)
      const decision = pacer.observe({
        result,
        before,
        after,
        direction: engine.lastScrollDirection
      })
      actions.push(decision.action)
      offset += step
    }

    expect(actions).toEqual(Array(6).fill('advance'))
    expect(engine.outputHeight).toBe(H + step * 6)
  })

  it('过快滚动先暂停，回到断点后重新验证才继续追加', () => {
    const engine = new StitchEngine()
    const pacer = new AutoScrollPacer()
    expect(engine.appendFrame(documentFrame(0))).toBe('added')

    const beforeJump = snapshot(engine)
    const jumped = engine.appendFrame(
      makeFrame(W, H, (y) => 900000 + y * 31)
    )
    expect(jumped).toBe('no-overlap')
    expect(
      pacer.observe({
        result: jumped,
        before: beforeJump,
        after: snapshot(engine),
        direction: engine.lastScrollDirection
      }).action
    ).toBe('pause')
    expect(engine.outputHeight).toBe(H)

    pacer.reset()
    const beforeRecovery = snapshot(engine)
    const recovered = engine.appendFrame(forwardFrame(0, H - 18), H - 18, null, 'forward')
    const decision = pacer.observe({
      result: recovered,
      before: beforeRecovery,
      after: snapshot(engine),
      direction: engine.lastScrollDirection
    })
    expect(recovered).toBe('added')
    expect(decision.action).toBe('advance')
    expect(engine.outputHeight).toBe(H * 2 - 18)
  })

  it('Retina 物理/DIP 双步长候选同分时按物理步长选位移', () => {
    const engine = new StitchEngine()
    expect(engine.appendFrame(repeatedFrame(0))).toBe('added')
    const result = engine.appendFrame(
      makeFrame(W, H, (y) =>
        y < H - 24 ? (y % 24 < 8 ? 0xddeeff : 0xffffff) : 0x223344 + y
      ),
      48,
      24,
      'forward'
    )
    expect(result).toBe('added')
    expect(engine.lastScrollDelta).toBe(48)
    expect(engine.outputHeight).toBe(H + 48)
  })

  it('重复消息模板按已知滚轮步长选对位移，不会把旧消息重复写入长图', () => {
    const engine = new StitchEngine()
    const pacer = new AutoScrollPacer()
    expect(engine.appendFrame(repeatedFrame(0))).toBe('added')

    const before = snapshot(engine)
    const result = engine.appendFrame(
      makeFrame(W, H, (y) =>
        y < H - 24 ? (y % 24 < 8 ? 0xddeeff : 0xffffff) : 0x223344 + y
      ),
      24,
      null,
      'forward'
    )
    expect(result).toBe('added')
    expect(engine.outputHeight).toBe(H + 24)
    expect(
      pacer.observe({
        result,
        before,
        after: snapshot(engine),
        direction: engine.lastScrollDirection
      }).action
    ).toBe('advance')
  })
})

describe('向上自动采集模式', () => {
  it('向上位移确认增长则 advance，检测到向下滚动立即 pause', () => {
    const engine = new StitchEngine()
    const pacer = new AutoScrollPacer()
    expect(engine.appendFrame(documentFrame(96))).toBe('added')

    const before = snapshot(engine)
    const result = engine.appendFrame(documentFrame(96 - 18), 18, null, 'reverse')
    const decision = pacer.observe({
      result,
      before,
      after: snapshot(engine),
      direction: engine.lastScrollDirection,
      mode: 'reverse'
    })
    expect(result).toBe('added')
    expect(decision.action).toBe('advance')

    const beforeDown = snapshot(engine)
    const down = engine.appendFrame(documentFrame(96), 18, null, 'forward')
    const downDecision = pacer.observe({
      result: down,
      before: beforeDown,
      after: snapshot(engine),
      direction: engine.lastScrollDirection,
      mode: 'reverse'
    })
    expect(downDecision.action).toBe('pause')
    expect(downDecision.reason).toContain('向下')
  })

  it('向上模式连续静止判定到顶而非到底', () => {
    const pacer = new AutoScrollPacer()
    const still = { outputHeight: 100, frameCount: 1 }
    let decision = pacer.observe({
      result: 'duplicate',
      before: still,
      after: still,
      direction: null,
      mode: 'reverse'
    })
    for (let i = 0; i < 3; i++) {
      decision = pacer.observe({
        result: 'duplicate',
        before: still,
        after: still,
        direction: null,
        mode: 'reverse'
      })
    }
    expect(decision.action).toBe('complete')
    expect(decision.reason).toContain('顶部')
  })
})
