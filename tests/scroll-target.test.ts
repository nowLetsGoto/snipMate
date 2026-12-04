import { describe, expect, it } from 'vitest'
import { findScrollTargetPid } from '../src/renderer/capture/selection-utils'
import type { WindowRect } from '../src/shared/types'

const point = { x: 100, y: 100 }
const window = (x: number, y: number, width: number, height: number, pid?: number): WindowRect => ({
  x, y, width, height, pid
})

describe('自动滚动目标 PID 选择', () => {
  it('命中多个窗口时选择面积最小且带 PID 的目标应用', () => {
    expect(
      findScrollTargetPid(point, [
        window(0, 0, 1000, 800, 1),
        window(50, 50, 300, 300, 42),
        window(80, 80, 100, 100, 99)
      ])
    ).toBe(99)
  })

  it('忽略没有 PID 或非法 PID 的窗口，保留可用回退', () => {
    expect(
      findScrollTargetPid(point, [
        window(0, 0, 1000, 800),
        window(50, 50, 300, 300, 0),
        window(60, 60, 200, 200, 7)
      ])
    ).toBe(7)
  })

  it('中心点不在任何带 PID 窗口内时返回 null', () => {
    expect(findScrollTargetPid(point, [window(300, 300, 100, 100, 42)])).toBeNull()
    expect(findScrollTargetPid(point, [window(0, 0, 1000, 800)])).toBeNull()
  })
})
