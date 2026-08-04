/**
 * 选区几何纯函数测试：归一化 + 8 向调整。
 */
import { describe, expect, it } from 'vitest'
import { applyResize, clamp, handlePos, normalize } from '../src/renderer/capture/selection-utils'
import type { Rect } from '../src/shared/types'

const BASE: Rect = { x: 100, y: 100, width: 200, height: 100 }

describe('clamp', () => {
  it('区间内原样返回', () => {
    expect(clamp(5, 0, 10)).toBe(5)
  })

  it('低于下界取下界，高于上界取上界', () => {
    expect(clamp(-3, 0, 10)).toBe(0)
    expect(clamp(99, 0, 10)).toBe(10)
  })
})

describe('normalize', () => {
  it('正向矩形保持不变', () => {
    expect(normalize(BASE)).toEqual(BASE)
  })

  it('负宽翻转 x', () => {
    expect(normalize({ x: 300, y: 100, width: -200, height: 100 })).toEqual(BASE)
  })

  it('负高翻转 y', () => {
    expect(normalize({ x: 100, y: 200, width: 200, height: -100 })).toEqual(BASE)
  })

  it('双负翻转两轴', () => {
    expect(normalize({ x: 300, y: 200, width: -200, height: -100 })).toEqual(BASE)
  })

  it('零尺寸不产生负值', () => {
    expect(normalize({ x: 10, y: 10, width: 0, height: 0 })).toEqual({
      x: 10,
      y: 10,
      width: 0,
      height: 0
    })
  })
})

describe('applyResize', () => {
  it('east 手柄只改宽度', () => {
    expect(applyResize(BASE, 'e', 50, 999)).toEqual({ x: 100, y: 100, width: 250, height: 100 })
  })

  it('west 手柄同时改 x 与宽度', () => {
    expect(applyResize(BASE, 'w', 50, 0)).toEqual({ x: 150, y: 100, width: 150, height: 100 })
  })

  it('north 手柄同时改 y 与高度', () => {
    expect(applyResize(BASE, 'n', 0, 30)).toEqual({ x: 100, y: 130, width: 200, height: 70 })
  })

  it('south 手柄只改高度', () => {
    expect(applyResize(BASE, 's', 999, 40)).toEqual({ x: 100, y: 100, width: 200, height: 140 })
  })

  it('se 角手柄同时改宽高', () => {
    expect(applyResize(BASE, 'se', 20, 30)).toEqual({ x: 100, y: 100, width: 220, height: 130 })
  })

  it('nw 角手柄同时改 x/y/宽/高', () => {
    expect(applyResize(BASE, 'nw', 20, 30)).toEqual({ x: 120, y: 130, width: 180, height: 70 })
  })

  it('拖拽越过对边时自动翻转（不产生负尺寸）', () => {
    const r = applyResize(BASE, 'e', -300, 0)
    expect(r.width).toBe(100)
    expect(r.x).toBe(0)
  })

  it('n 手柄向下越过底边同样翻转', () => {
    const r = applyResize(BASE, 'n', 0, 150)
    expect(r.height).toBe(50)
    expect(r.y).toBe(200)
  })

  it('零位移保持原选区', () => {
    expect(applyResize(BASE, 'se', 0, 0)).toEqual(BASE)
  })
})

describe('handlePos', () => {
  it('四角落在选区顶点', () => {
    expect(handlePos('nw', BASE)).toEqual({ x: 100, y: 100 })
    expect(handlePos('se', BASE)).toEqual({ x: 300, y: 200 })
  })

  it('四边中点取中心坐标', () => {
    expect(handlePos('n', BASE)).toEqual({ x: 200, y: 100 })
    expect(handlePos('w', BASE)).toEqual({ x: 100, y: 150 })
  })
})

// ---------- 第 2 轮回归补充 ----------

describe('applyResize · 第 2 轮补充：剩余角手柄与不变量', () => {
  // 第 1 轮只覆盖了 nw / se 两个角，ne / sw 的 x/y 轴混合方向最容易写反符号
  it('ne 角只改 y 与宽高（x 不动）', () => {
    expect(applyResize(BASE, 'ne', 20, 30)).toEqual({
      x: 100,
      y: 130,
      width: 220,
      height: 70
    })
  })

  it('sw 角只改 x 与宽高（y 不动）', () => {
    expect(applyResize(BASE, 'sw', 20, 30)).toEqual({
      x: 120,
      y: 100,
      width: 180,
      height: 130
    })
  })

  it('单轴手柄不污染另一轴', () => {
    const e = applyResize(BASE, 'e', 40, 500)
    expect({ y: e.y, height: e.height }).toEqual({ y: BASE.y, height: BASE.height })
    const s = applyResize(BASE, 's', 500, 40)
    expect({ x: s.x, width: s.width }).toEqual({ x: BASE.x, width: BASE.width })
  })

  it('任意方向与位移下宽高恒非负（归一化不变量）', () => {
    const dirs = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const
    for (const dir of dirs) {
      for (const d of [-500, -1, 0, 1, 500]) {
        const r = applyResize(BASE, dir, d, d)
        expect(r.width).toBeGreaterThanOrEqual(0)
        expect(r.height).toBeGreaterThanOrEqual(0)
      }
    }
  })

  it('不修改传入的原选区对象（纯函数）', () => {
    const orig: Rect = { x: 100, y: 100, width: 200, height: 100 }
    applyResize(orig, 'nw', 50, 50)
    expect(orig).toEqual({ x: 100, y: 100, width: 200, height: 100 })
  })

  it('w 手柄越过右边界翻转，x 落在原右边界上', () => {
    const r = applyResize(BASE, 'w', 250, 0)
    expect(r).toEqual({ x: 300, y: 100, width: 50, height: 100 })
  })
})

describe('normalize · 第 2 轮补充', () => {
  it('负宽零高只翻转 x 轴', () => {
    expect(normalize({ x: 50, y: 20, width: -30, height: 0 })).toEqual({
      x: 20,
      y: 20,
      width: 30,
      height: 0
    })
  })

  it('不修改入参（纯函数）', () => {
    const r: Rect = { x: 300, y: 200, width: -200, height: -100 }
    normalize(r)
    expect(r).toEqual({ x: 300, y: 200, width: -200, height: -100 })
  })
})

describe('clamp · 第 2 轮补充', () => {
  it('恰好等于边界时原样返回', () => {
    expect(clamp(0, 0, 10)).toBe(0)
    expect(clamp(10, 0, 10)).toBe(10)
  })

  // 退化区间（min > max）在窗口极窄时可能出现，例如 clamp(x, 8, screenW - 90)。
  // 实现为 Math.min(max, Math.max(min, v))，故 max 最终胜出——固化该行为防止回归。
  it('min 大于 max 时以 max 收口', () => {
    expect(clamp(5, 10, 0)).toBe(0)
  })
})
