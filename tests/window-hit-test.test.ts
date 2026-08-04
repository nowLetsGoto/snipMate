/**
 * selectionForPoint 及几何纯函数单测（功能 C 核心）。
 */
import { describe, it, expect } from 'vitest'
import {
  containsPoint,
  unionRects,
  intersectRect,
  roundRect,
  selectionForPoint
} from '../src/renderer/capture/selection-utils'
import type { Point, Rect } from '../src/shared/types'

const SCREEN: Rect = { x: 0, y: 0, width: 1440, height: 900 }

describe('containsPoint', () => {
  it('点在矩形内', () => {
    expect(containsPoint({ x: 0, y: 0, width: 100, height: 100 }, { x: 50, y: 50 })).toBe(true)
  })
  it('点在边界上（含边界）', () => {
    expect(containsPoint({ x: 0, y: 0, width: 100, height: 100 }, { x: 100, y: 100 })).toBe(true)
  })
  it('点在矩形外', () => {
    expect(containsPoint({ x: 0, y: 0, width: 100, height: 100 }, { x: 101, y: 50 })).toBe(false)
  })
})

describe('unionRects', () => {
  it('空数组返回 null', () => {
    expect(unionRects([])).toBeNull()
  })
  it('两矩形并集', () => {
    const a = { x: 0, y: 0, width: 100, height: 100 }
    const b = { x: 50, y: 50, width: 100, height: 100 }
    expect(unionRects([a, b])).toEqual({ x: 0, y: 0, width: 150, height: 150 })
  })
})

describe('intersectRect', () => {
  it('有交集', () => {
    const a = { x: 0, y: 0, width: 100, height: 100 }
    const b = { x: 50, y: 50, width: 100, height: 100 }
    expect(intersectRect(a, b)).toEqual({ x: 50, y: 50, width: 50, height: 50 })
  })
  it('无交集返回 null', () => {
    const a = { x: 0, y: 0, width: 100, height: 100 }
    const b = { x: 200, y: 200, width: 100, height: 100 }
    expect(intersectRect(a, b)).toBeNull()
  })
})

describe('roundRect', () => {
  it('四分量取整', () => {
    expect(roundRect({ x: 1.4, y: 2.6, width: 3.1, height: 4.5 })).toEqual({
      x: 1,
      y: 3,
      width: 3,
      height: 5
    })
  })
})

describe('selectionForPoint', () => {
  it('point 为 null → 整屏', () => {
    expect(selectionForPoint(null, [], SCREEN)).toEqual(SCREEN)
  })

  it('无窗口命中 → 整屏', () => {
    const p: Point = { x: 500, y: 500 }
    const wins = [{ x: 0, y: 0, width: 100, height: 100 }]
    expect(selectionForPoint(p, wins, SCREEN)).toEqual(SCREEN)
  })

  it('windows 为空数组 → 整屏', () => {
    expect(selectionForPoint({ x: 500, y: 500 }, [], SCREEN)).toEqual(SCREEN)
  })

  it('命中单个窗口 → 该窗口', () => {
    const win = { x: 100, y: 100, width: 400, height: 300 }
    expect(selectionForPoint({ x: 200, y: 200 }, [win], SCREEN)).toEqual(win)
  })

  it('边界点命中（含边界）', () => {
    const win = { x: 100, y: 100, width: 400, height: 300 }
    // 右下角边界点
    expect(selectionForPoint({ x: 500, y: 400 }, [win], SCREEN)).toEqual(win)
  })

  it('命中多个重叠窗口 → 并集包围盒', () => {
    const a = { x: 100, y: 100, width: 400, height: 300 }
    const b = { x: 300, y: 200, width: 400, height: 300 }
    // 光标在重叠区
    // 并集包围盒：x=100,y=100, 右边 max(500,700)=700, 下边 max(400,500)=500
    // → width=600, height=400
    const result = selectionForPoint({ x: 350, y: 250 }, [a, b], SCREEN)
    expect(result).toEqual({ x: 100, y: 100, width: 600, height: 400 })
  })

  it('并集超出屏幕被裁剪', () => {
    const a = { x: -100, y: -100, width: 1600, height: 1100 }
    const b = { x: 200, y: 200, width: 400, height: 300 }
    // 光标在 b 内（也在 a 内 → 命中两个）
    const result = selectionForPoint({ x: 300, y: 300 }, [a, b], SCREEN)
    // 并集 = (-100,-100,1700,1100) 裁剪到 (0,0,1440,900)
    expect(result).toEqual(SCREEN)
  })

  it('命中结果过小退整屏', () => {
    // 一个极小但 >= MIN_SELECTION_SIZE(4) 的窗口会被命中
    const tiny = { x: 500, y: 500, width: 5, height: 5 }
    const result = selectionForPoint({ x: 502, y: 502 }, [tiny], SCREEN)
    // 5 >= 4，不过小 → 返回 tiny
    expect(result).toEqual(tiny)
    // 裁剪到 < 4 的情况：窗口 3x3
    const tooSmall = { x: 500, y: 500, width: 3, height: 3 }
    expect(selectionForPoint({ x: 501, y: 501 }, [tooSmall], SCREEN)).toEqual(SCREEN)
  })

  it('顺序无关性：打乱 windows 数组结果不变', () => {
    const a = { x: 100, y: 100, width: 400, height: 300 }
    const b = { x: 300, y: 200, width: 400, height: 300 }
    const c = { x: 50, y: 50, width: 200, height: 200 }
    const p = { x: 350, y: 250 }
    // 光标在 a 和 b 的重叠区，但不在 c 内
    const r1 = selectionForPoint(p, [a, b, c], SCREEN)
    const r2 = selectionForPoint(p, [c, b, a], SCREEN)
    const r3 = selectionForPoint(p, [b, a, c], SCREEN)
    expect(r1).toEqual(r2)
    expect(r2).toEqual(r3)
  })

  it('结果恒为整数', () => {
    const win = { x: 100, y: 100, width: 401, height: 301 }
    const result = selectionForPoint({ x: 200, y: 200 }, [win], SCREEN)
    expect(Number.isInteger(result.x)).toBe(true)
    expect(Number.isInteger(result.y)).toBe(true)
    expect(Number.isInteger(result.width)).toBe(true)
    expect(Number.isInteger(result.height)).toBe(true)
  })

  it('结果恒落在 screenRect 内', () => {
    const win = { x: -100, y: -100, width: 500, height: 500 }
    const result = selectionForPoint({ x: 50, y: 50 }, [win], SCREEN)
    expect(result.x).toBeGreaterThanOrEqual(SCREEN.x)
    expect(result.y).toBeGreaterThanOrEqual(SCREEN.y)
    expect(result.x + result.width).toBeLessThanOrEqual(SCREEN.x + SCREEN.width)
    expect(result.y + result.height).toBeLessThanOrEqual(SCREEN.y + SCREEN.height)
  })
})
