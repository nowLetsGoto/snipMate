import { describe, expect, it } from 'vitest'
import type { Rect } from '../src/shared/types'
import { ScrollStartGate } from '../src/renderer/capture/scroll-start-gate'

const REGION: Rect = { x: 20, y: 30, width: 640, height: 480 }

describe('ScrollStartGate', () => {
  it('占位帧时缓存选区，首个真实帧到达后只放行一次', () => {
    const gate = new ScrollStartGate()

    expect(gate.request(REGION, '')).toBeNull()
    expect(gate.take('')).toBeNull()
    expect(gate.take('data:image/png;base64,REAL')).toBe(REGION)
    expect(gate.take('data:image/png;base64,REAL')).toBeNull()
  })

  it('等待期间再次确认时以最后一次选区为准', () => {
    const gate = new ScrollStartGate()
    const latest: Rect = { x: 80, y: 90, width: 320, height: 240 }

    gate.request(REGION, '')
    gate.request(latest, '')

    expect(gate.take('data:image/png;base64,REAL')).toBe(latest)
  })

  it('Esc 或卸载清理后，迟到的真实帧不能启动滚动截图', () => {
    const gate = new ScrollStartGate()

    gate.request(REGION, '')
    gate.clear()

    expect(gate.take('data:image/png;base64,LATE')).toBeNull()
  })

  it('确认时已有真实帧则立即放行且不留下待启动项', () => {
    const gate = new ScrollStartGate()

    expect(gate.request(REGION, 'data:image/png;base64,READY')).toBe(REGION)
    expect(gate.take('data:image/png;base64,READY')).toBeNull()
  })
})
