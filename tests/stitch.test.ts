/**
 * 滚动长截图拼接引擎单元测试。
 * 覆盖：行哈希、重叠检测（有/无/不足阈值/完全重复）、StitchEngine 帧管理与导出偏移。
 */
import { afterEach, describe, expect, it } from 'vitest'
import { StitchEngine, computeRowHashes, findOverlapRows } from '../src/renderer/capture/stitch'
import { installFakeDocument, makeFrame } from './helpers/fake-canvas'

/** 源码常量：MIN_OVERLAP_ROWS = 12（低于此值视为无重叠） */
const MIN_OVERLAP_ROWS = 12
const W = 8

describe('computeRowHashes', () => {
  it('哈希数组长度等于图像高度', () => {
    const img = makeFrame(W, 20, (y) => y + 1)
    expect(computeRowHashes(img).length).toBe(20)
  })

  it('内容相同的行产生相同哈希，不同内容的行产生不同哈希', () => {
    const img = makeFrame(W, 4, (y) => (y === 0 || y === 2 ? 0x112233 : 0x445566))
    const h = computeRowHashes(img)
    expect(h[0]).toBe(h[2])
    expect(h[1]).toBe(h[3])
    expect(h[0]).not.toBe(h[1])
  })

  it('哈希为无符号 32 位整数', () => {
    const img = makeFrame(W, 30, (y) => y * 7919 + 13)
    for (const v of computeRowHashes(img)) {
      expect(v).toBeGreaterThanOrEqual(0)
      expect(v).toBeLessThanOrEqual(0xffffffff)
      expect(Number.isInteger(v)).toBe(true)
    }
  })

  it('高度为 0 时返回空数组（不抛异常）', () => {
    expect(computeRowHashes(makeFrame(W, 0, () => 1)).length).toBe(0)
  })
})

describe('findOverlapRows', () => {
  /** 造一对帧：next 的前 overlap 行 == prev 的末 overlap 行 */
  function pair(height: number, overlap: number): [Uint32Array, Uint32Array] {
    const prev = makeFrame(W, height, (y) => 1000 + y)
    // prev 末 overlap 行的 seed 为 1000+(height-overlap) .. 1000+height-1
    const next = makeFrame(W, height, (y) =>
      y < overlap ? 1000 + (height - overlap + y) : 5000 + y
    )
    return [computeRowHashes(prev), computeRowHashes(next)]
  }

  it('检出典型重叠行数', () => {
    const [a, b] = pair(40, 15)
    expect(findOverlapRows(a, b)).toBe(15)
  })

  it('完全无重叠返回 0', () => {
    const a = computeRowHashes(makeFrame(W, 30, (y) => 100 + y))
    const b = computeRowHashes(makeFrame(W, 30, (y) => 900000 + y * 31))
    expect(findOverlapRows(a, b)).toBe(0)
  })

  it('完全相同的两帧返回全高（overlap === height）', () => {
    const f = makeFrame(W, 25, (y) => y * 3 + 1)
    const h = computeRowHashes(f)
    expect(findOverlapRows(h, h)).toBe(25)
  })

  it('重叠不足 MIN_OVERLAP_ROWS 时视为无重叠（返回 0）', () => {
    const [a, b] = pair(40, MIN_OVERLAP_ROWS - 1)
    expect(findOverlapRows(a, b)).toBe(0)
  })

  it('恰好等于 MIN_OVERLAP_ROWS 的重叠可被检出（边界包含）', () => {
    const [a, b] = pair(40, MIN_OVERLAP_ROWS)
    expect(findOverlapRows(a, b)).toBe(MIN_OVERLAP_ROWS)
  })

  it('任一侧为空时返回 0', () => {
    const a = computeRowHashes(makeFrame(W, 20, (y) => y))
    const empty = new Uint32Array(0)
    expect(findOverlapRows(a, empty)).toBe(0)
    expect(findOverlapRows(empty, a)).toBe(0)
  })

  it('两帧高度不同也能正确检出重叠', () => {
    const prev = makeFrame(W, 40, (y) => 1000 + y)
    // next 高 25，其前 20 行 = prev 末 20 行
    const next = makeFrame(W, 25, (y) => (y < 20 ? 1000 + 20 + y : 7000 + y))
    expect(findOverlapRows(computeRowHashes(prev), computeRowHashes(next))).toBe(20)
  })
})

describe('StitchEngine', () => {
  let fake: ReturnType<typeof installFakeDocument> | null = null

  afterEach(() => {
    fake?.restore()
    fake = null
  })

  it('初始状态帧数为 0，导出抛错', () => {
    const e = new StitchEngine()
    expect(e.frameCount).toBe(0)
    expect(() => e.exportLong()).toThrow(/尚未捕获任何帧/)
  })

  it('追加首帧返回 added', () => {
    const e = new StitchEngine()
    expect(e.appendFrame(makeFrame(W, 30, (y) => y + 1))).toBe('added')
    expect(e.frameCount).toBe(1)
  })

  it('与上一帧完全重复的帧被判定为 duplicate 且不入栈', () => {
    const e = new StitchEngine()
    const f = makeFrame(W, 30, (y) => y + 1)
    expect(e.appendFrame(f)).toBe('added')
    expect(e.appendFrame(makeFrame(W, 30, (y) => y + 1))).toBe('duplicate')
    expect(e.frameCount).toBe(1)
  })

  it('部分重叠的帧正常入栈', () => {
    const e = new StitchEngine()
    e.appendFrame(makeFrame(W, 40, (y) => 1000 + y))
    expect(e.appendFrame(makeFrame(W, 40, (y) => (y < 15 ? 1025 + y : 6000 + y)))).toBe('added')
    expect(e.frameCount).toBe(2)
  })

  it('reset 清空所有帧', () => {
    const e = new StitchEngine()
    e.appendFrame(makeFrame(W, 30, (y) => y + 1))
    e.reset()
    expect(e.frameCount).toBe(0)
  })

  it('findOverlap 暴露的实例方法与纯函数结果一致', () => {
    const e = new StitchEngine()
    const prev = makeFrame(W, 40, (y) => 1000 + y)
    const next = makeFrame(W, 40, (y) => (y < 18 ? 1022 + y : 6000 + y))
    expect(e.findOverlap(prev, next)).toBe(
      findOverlapRows(computeRowHashes(prev), computeRowHashes(next))
    )
    expect(e.findOverlap(prev, next)).toBe(18)
  })

  it('单帧导出：长图高度 = 该帧高度，偏移 0', () => {
    fake = installFakeDocument()
    const e = new StitchEngine()
    e.appendFrame(makeFrame(W, 30, (y) => y + 1))
    const url = e.exportLong()
    const canvas = fake.created[0]
    expect(canvas.width).toBe(W)
    expect(canvas.height).toBe(30)
    expect(canvas.ctx.putImageDataCalls).toEqual([{ width: W, height: 30, dx: 0, dy: 0 }])
    expect(url).toContain('data:image/png')
  })

  it('两帧有重叠：总高度 = h1 + h2 - overlap，第二帧偏移正确', () => {
    fake = installFakeDocument()
    const e = new StitchEngine()
    const overlap = 15
    e.appendFrame(makeFrame(W, 40, (y) => 1000 + y))
    e.appendFrame(makeFrame(W, 40, (y) => (y < overlap ? 1000 + (40 - overlap) + y : 6000 + y)))
    e.exportLong()
    const canvas = fake.created[0]
    expect(canvas.height).toBe(40 + 40 - overlap)
    expect(canvas.ctx.putImageDataCalls.map((c) => c.dy)).toEqual([0, 40 - overlap])
  })

  it('两帧无重叠：总高度 = h1 + h2（直接顺接）', () => {
    fake = installFakeDocument()
    const e = new StitchEngine()
    e.appendFrame(makeFrame(W, 30, (y) => 100 + y))
    e.appendFrame(makeFrame(W, 30, (y) => 900000 + y * 31))
    e.exportLong()
    const canvas = fake.created[0]
    expect(canvas.height).toBe(60)
    expect(canvas.ctx.putImageDataCalls.map((c) => c.dy)).toEqual([0, 30])
  })

  it('三帧链式重叠的累计偏移正确', () => {
    fake = installFakeDocument()
    const e = new StitchEngine()
    const H = 40
    const ov = 12
    // f1: seed 1000+y ; f2 头 ov 行接 f1 尾 ; f3 头 ov 行接 f2 尾
    const f1 = makeFrame(W, H, (y) => 1000 + y)
    const f2 = makeFrame(W, H, (y) => (y < ov ? 1000 + (H - ov) + y : 2000 + y))
    const f3 = makeFrame(W, H, (y) => (y < ov ? 2000 + (H - ov) + y : 3000 + y))
    expect(e.appendFrame(f1)).toBe('added')
    expect(e.appendFrame(f2)).toBe('added')
    expect(e.appendFrame(f3)).toBe('added')
    e.exportLong()
    const canvas = fake.created[0]
    expect(canvas.ctx.putImageDataCalls.map((c) => c.dy)).toEqual([0, H - ov, (H - ov) * 2])
    expect(canvas.height).toBe(H * 3 - ov * 2)
  })
})
