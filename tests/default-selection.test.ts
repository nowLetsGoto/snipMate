/**
 * defaultSelection 测试：默认 75% 居中、自定义 ratio、小数取整。
 */
import { describe, expect, it } from 'vitest'
import { defaultSelection } from '../src/renderer/capture/selection-utils'

describe('defaultSelection', () => {
  it('普通屏默认 75% 居中', () => {
    expect(defaultSelection(1920, 1080)).toEqual({
      x: 240,
      y: 135,
      width: 1440,
      height: 810
    })
  })

  it('正方形屏同样居中', () => {
    expect(defaultSelection(1000, 1000)).toEqual({
      x: 125,
      y: 125,
      width: 750,
      height: 750
    })
  })

  it('自定义 ratio 生效', () => {
    expect(defaultSelection(1000, 800, 0.5)).toEqual({
      x: 250,
      y: 200,
      width: 500,
      height: 400
    })
  })

  it('ratio = 1 时铺满全屏', () => {
    expect(defaultSelection(1440, 900, 1)).toEqual({
      x: 0,
      y: 0,
      width: 1440,
      height: 900
    })
  })

  it('小数尺寸正确取整，且选区不超出屏幕', () => {
    // 1366 * 0.75 = 1024.5 → 1025；(1366 - 1025) / 2 = 170.5 → 171
    // 768 * 0.75 = 576；(768 - 576) / 2 = 96
    const rect = defaultSelection(1366, 768)
    expect(rect).toEqual({ x: 171, y: 96, width: 1025, height: 576 })
    expect(Number.isInteger(rect.x)).toBe(true)
    expect(Number.isInteger(rect.y)).toBe(true)
    expect(rect.x + rect.width).toBeLessThanOrEqual(1366)
    expect(rect.y + rect.height).toBeLessThanOrEqual(768)
  })

  it('奇数屏宽 ratio 0.7 取整正确', () => {
    // 1001 * 0.7 = 700.7 → 701；(1001 - 701) / 2 = 150
    expect(defaultSelection(1001, 601, 0.7)).toEqual({
      x: 150,
      y: 90,
      width: 701,
      height: 421
    })
  })

  it('常见分辨率 × 常见 ratio 全量不变量：整数、不出屏、居中误差 ≤ 1px', () => {
    const sizes: [number, number][] = [
      [1280, 720],
      [1366, 768],
      [1440, 900],
      [1920, 1080],
      [2560, 1440],
      [3440, 1440],
      [3840, 2160],
      [1001, 601], // 奇数
      [777, 333] // 奇数小屏
    ]
    const ratios = [0.5, 0.6, 0.75, 0.8, 0.9, 1]

    for (const [w, h] of sizes) {
      for (const r of ratios) {
        const rect = defaultSelection(w, h, r)
        const label = `${w}x${h}@${r}`

        // 全整数（避免半像素造成 canvas 采样模糊）
        expect(Number.isInteger(rect.x), `${label} x 非整数`).toBe(true)
        expect(Number.isInteger(rect.y), `${label} y 非整数`).toBe(true)
        expect(Number.isInteger(rect.width), `${label} width 非整数`).toBe(true)
        expect(Number.isInteger(rect.height), `${label} height 非整数`).toBe(true)

        // 不越界
        expect(rect.x, `${label} x 为负`).toBeGreaterThanOrEqual(0)
        expect(rect.y, `${label} y 为负`).toBeGreaterThanOrEqual(0)
        expect(rect.x + rect.width, `${label} 右边出屏`).toBeLessThanOrEqual(w)
        expect(rect.y + rect.height, `${label} 下边出屏`).toBeLessThanOrEqual(h)

        // 居中：选区中心与屏幕中心偏差 ≤ 1px（取整导致的容差）
        expect(Math.abs(rect.x + rect.width / 2 - w / 2), `${label} 水平不居中`).toBeLessThanOrEqual(1)
        expect(Math.abs(rect.y + rect.height / 2 - h / 2), `${label} 垂直不居中`).toBeLessThanOrEqual(1)
      }
    }
  })
})
