/**
 * 标注纯函数测试：矩形归一化 + 马赛克贴片生成（canvas 走替身，验证尺寸/降采样计算）。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { createMosaicPatch, hitTestAnnotation, normalizeRectPoints } from '../src/renderer/components/useAnnotations'
import { MOSAIC_BLOCK } from '../src/shared/constants'
import { createFakeCanvas, installFakeDocument } from './helpers/fake-canvas'

describe('normalizeRectPoints', () => {
  it('正向拖拽保持不变', () => {
    expect(normalizeRectPoints([10, 20, 30, 40])).toEqual([10, 20, 30, 40])
  })

  it('向左拖拽（负宽）翻转 x 与宽度', () => {
    expect(normalizeRectPoints([100, 20, -30, 40])).toEqual([70, 20, 30, 40])
  })

  it('向上拖拽（负高）翻转 y 与高度', () => {
    expect(normalizeRectPoints([10, 100, 30, -40])).toEqual([10, 60, 30, 40])
  })

  it('左上方向拖拽同时翻转两轴', () => {
    expect(normalizeRectPoints([100, 100, -30, -40])).toEqual([70, 60, 30, 40])
  })

  it('零宽高不产生 NaN / 负值', () => {
    expect(normalizeRectPoints([5, 5, 0, 0])).toEqual([5, 5, 0, 0])
  })

  it('points 缺省时按 0 兜底（不抛异常）', () => {
    expect(normalizeRectPoints([])).toEqual([0, 0, 0, 0])
    expect(normalizeRectPoints([7])).toEqual([7, 0, 0, 0])
    expect(normalizeRectPoints([7, 8])).toEqual([7, 8, 0, 0])
  })

  it('小数坐标原样保留（不提前取整，避免累积误差）', () => {
    expect(normalizeRectPoints([1.5, 2.5, -1.5, 3.25])).toEqual([0, 2.5, 1.5, 3.25])
  })
})

describe('hitTestAnnotation（橡皮擦命中）', () => {
  const style = { stroke: '#F28B82', strokeWidth: 4 }

  it('命中矩形边框与马赛克区域，避开远处点击', () => {
    const rect = { id: 'r', tool: 'rect' as const, style, points: [10, 20, 40, 30] }
    const mosaic = { id: 'm', tool: 'mosaic' as const, style, points: [100, 100, 20, 20], mosaicDataURL: 'data:image/png' }
    expect(hitTestAnnotation(rect, { x: 10, y: 35 })).toBe(true)
    expect(hitTestAnnotation(rect, { x: 200, y: 200 })).toBe(false)
    expect(hitTestAnnotation(mosaic, { x: 110, y: 110 })).toBe(true)
  })

  it('命中画笔/箭头线段与文字区域', () => {
    const pen = { id: 'p', tool: 'pen' as const, style, points: [0, 0, 40, 40] }
    const arrow = { id: 'a', tool: 'arrow' as const, style, points: [50, 50, 90, 50] }
    const text = { id: 't', tool: 'text' as const, style: { ...style, fontSize: 20 }, points: [100, 100], text: 'Hello' }
    expect(hitTestAnnotation(pen, { x: 20, y: 22 })).toBe(true)
    expect(hitTestAnnotation(arrow, { x: 70, y: 56 })).toBe(true)
    expect(hitTestAnnotation(text, { x: 125, y: 112 })).toBe(true)
    expect(hitTestAnnotation(text, { x: 200, y: 200 })).toBe(false)
  })
})

describe('createMosaicPatch', () => {
  let fake: ReturnType<typeof installFakeDocument> | null = null

  afterEach(() => {
    fake?.restore()
    fake = null
  })

  const base = (w: number, h: number): HTMLCanvasElement =>
    createFakeCanvas(w, h) as unknown as HTMLCanvasElement

  it('scaleFactor=1 时输出画布尺寸等于选区尺寸', () => {
    fake = installFakeDocument()
    const url = createMosaicPatch(base(1000, 800), { x: 10, y: 20, width: 120, height: 60 }, { x: 0, y: 0 }, 1)
    const [small, out] = fake.created
    expect(small.width).toBe(Math.ceil(120 / MOSAIC_BLOCK))
    expect(small.height).toBe(Math.ceil(60 / MOSAIC_BLOCK))
    expect(out.width).toBe(120)
    expect(out.height).toBe(60)
    expect(url).toContain('data:image/png')
  })

  it('scaleFactor=2 时按物理像素放大源区域', () => {
    fake = installFakeDocument()
    createMosaicPatch(base(2000, 1600), { x: 10, y: 20, width: 100, height: 50 }, { x: 5, y: 5 }, 2)
    const [small, out] = fake.created
    expect(out.width).toBe(200)
    expect(out.height).toBe(100)
    expect(small.width).toBe(Math.ceil(200 / MOSAIC_BLOCK))
    expect(small.height).toBe(Math.ceil(100 / MOSAIC_BLOCK))
  })

  it('baseOffset 参与源坐标换算（取样点 = (offset+rect)*scale）', () => {
    fake = installFakeDocument()
    createMosaicPatch(base(2000, 1600), { x: 10, y: 20, width: 100, height: 50 }, { x: 30, y: 40 }, 2)
    const small = fake.created[0]
    const [sx, sy] = small.ctx.drawImageCalls[0].args
    expect(sx).toBe((30 + 10) * 2)
    expect(sy).toBe((40 + 20) * 2)
  })

  it('选区超出底图右下边界时被裁剪到底图内', () => {
    fake = installFakeDocument()
    createMosaicPatch(base(200, 150), { x: 150, y: 100, width: 200, height: 200 }, { x: 0, y: 0 }, 1)
    const out = fake.created[1]
    expect(out.width).toBe(50)
    expect(out.height).toBe(50)
  })

  it('选区完全在底图之外返回 null', () => {
    fake = installFakeDocument()
    expect(
      createMosaicPatch(base(200, 150), { x: 400, y: 400, width: 50, height: 50 }, { x: 0, y: 0 }, 1)
    ).toBeNull()
  })

  it('零尺寸选区返回 null', () => {
    fake = installFakeDocument()
    expect(
      createMosaicPatch(base(200, 150), { x: 10, y: 10, width: 0, height: 0 }, { x: 0, y: 0 }, 1)
    ).toBeNull()
  })

  it('极小选区仍生成至少 1×1 的降采样画布（不产生 0 尺寸 canvas）', () => {
    fake = installFakeDocument()
    createMosaicPatch(base(200, 150), { x: 0, y: 0, width: 3, height: 3 }, { x: 0, y: 0 }, 1)
    const small = fake.created[0]
    expect(small.width).toBeGreaterThanOrEqual(1)
    expect(small.height).toBeGreaterThanOrEqual(1)
  })

  it('放大回原尺寸时关闭插值平滑（保证块状马赛克效果）', () => {
    fake = installFakeDocument()
    createMosaicPatch(base(1000, 800), { x: 0, y: 0, width: 100, height: 100 }, { x: 0, y: 0 }, 1)
    expect(fake.created[1].ctx.imageSmoothingEnabled).toBe(false)
  })
})
