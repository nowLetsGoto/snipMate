/**
 * 滚动长截图拼接引擎单元测试。
 * 覆盖：行哈希、重叠检测（有/无/不足阈值/完全重复）、StitchEngine 帧管理与导出偏移。
 */
import { afterEach, describe, expect, it } from 'vitest'
import {
  StitchEngine,
  computeRowHashes,
  findBottomFixedRows,
  findOverlapRows,
  findScrollAlignment,
  findTopFixedRows,
  findTolerantOverlapRows
} from '../src/renderer/capture/stitch'
import { installFakeDocument, makeFrame } from './helpers/fake-canvas'

/** 源码常量：MIN_OVERLAP_ROWS = 12（低于此值视为无重叠） */
const MIN_OVERLAP_ROWS = 12
const W = 8

/** 深色代码编辑器视口：大面积背景 + 左侧稀疏彩色文本，并可注入截帧噪声。 */
function makeCodeViewport(
  width: number,
  height: number,
  scrollTop: number,
  noisePhase: number
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4)
  const colors = [0x7aa2f7, 0xbb9af7, 0x9ece6a, 0xe0af68, 0x7dcfff]
  for (let y = 0; y < height; y++) {
    const documentY = scrollTop + y
    const line = Math.floor(documentY / 10)
    const lineY = documentY % 10
    const indent = 8 + (line % 5) * 5
    const textLength = 32 + ((line * 17) % Math.max(1, width - indent - 34))
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4
      const noise = (x * 3 + y * 5 + noisePhase) % 11 === 0 ? noisePhase % 2 : 0
      let red = 30 + noise
      let green = 30 + noise
      let blue = 30 + noise
      const glyph = lineY >= 2 && lineY <= 7 && x >= indent && x < indent + textLength
      if (glyph && (x + line * 3) % 7 < 5) {
        const color = colors[(line + Math.floor((x - indent) / 18)) % colors.length]
        red = (color >> 16) & 0xff
        green = (color >> 8) & 0xff
        blue = color & 0xff
      }
      data[index] = red
      data[index + 1] = green
      data[index + 2] = blue
      data[index + 3] = 255
    }
  }
  return { width, height, data, colorSpace: 'srgb' } as unknown as ImageData
}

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

describe('findTolerantOverlapRows', () => {
  it('允许轻微像素噪声，不要求重叠行哈希完全一致', () => {
    const height = 80
    const overlap = 57
    const prev = makeFrame(W, height, (y) => 1000 + y * 17)
    const next = makeFrame(W, height, (y) =>
      y < overlap ? 1002 + (height - overlap + y) * 17 : 9000 + y * 31
    )
    expect(findTolerantOverlapRows(prev, next)).toBe(overlap)
  })

  it('忽略下一帧顶部固定栏，仍能匹配正文位移', () => {
    const height = 100
    const fixedHeader = 8
    const scrollDelta = 30
    const overlap = height - scrollDelta
    const prev = makeFrame(W, height, (y) => (y < fixedHeader ? 0x224466 : 1000 + y * 23))
    const next = makeFrame(W, height, (y) => {
      if (y < fixedHeader) return 0x6688aa
      return y < overlap ? 1000 + (y + scrollDelta) * 23 : 500000 + y * 29
    })
    expect(findTolerantOverlapRows(prev, next)).toBe(overlap)
  })

  it('无可信连续内容时返回 0', () => {
    const prev = makeFrame(W, 50, (y) => 1000 + y * 13)
    const next = makeFrame(W, 50, (y) => 900000 + y * 7919)
    expect(findTolerantOverlapRows(prev, next)).toBe(0)
  })

  it('深色代码编辑器存在轻微截帧噪声时仍得到真实滚动位移', () => {
    const width = 160
    const height = 120
    const delta = 43
    const prev = makeCodeViewport(width, height, 0, 0)
    const next = makeCodeViewport(width, height, delta, 1)
    expect(findTolerantOverlapRows(prev, next)).toBe(height - delta)
  })
})

describe('findBottomFixedRows', () => {
  it('识别相邻帧中保持原位的底部状态栏', () => {
    const height = 80
    const fixedRows = 8
    const prev = makeFrame(W, height, (y) => (y < height - fixedRows ? 1000 + y : 0x223300 + y))
    const next = makeFrame(W, height, (y) => (y < height - fixedRows ? 9000 + y : 0x223300 + y))
    expect(findBottomFixedRows(prev, next)).toBe(fixedRows)
  })

  it('不足三行的偶然相同像素不作为固定底栏', () => {
    const prev = makeFrame(W, 40, (y) => 1000 + y)
    const next = makeFrame(W, 40, (y) => (y >= 38 ? 1000 + y : 9000 + y))
    expect(findBottomFixedRows(prev, next)).toBe(0)
  })

  it('识别相邻帧中保持原位的顶部导航栏', () => {
    const height = 80
    const fixedRows = 7
    const prev = makeFrame(W, height, (y) => (y < fixedRows ? 0x445500 + y : 1000 + y))
    const next = makeFrame(W, height, (y) => (y < fixedRows ? 0x445500 + y : 9000 + y))
    expect(findTopFixedRows(prev, next)).toBe(fixedRows)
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
    expect(canvas.ctx.putImageDataCalls).toEqual([
      {
        width: W,
        height: 30,
        dx: 0,
        dy: 0,
        dirtyX: 0,
        dirtyY: 0,
        dirtyWidth: W,
        dirtyHeight: 30,
        destinationX: 0,
        destinationY: 0,
        destinationBottom: 30
      }
    ])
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

  it('两帧无可信重叠：拒绝硬拼，保留上一张完整结果', () => {
    fake = installFakeDocument()
    const e = new StitchEngine()
    expect(e.appendFrame(makeFrame(W, 30, (y) => 100 + y))).toBe('added')
    expect(e.appendFrame(makeFrame(W, 30, (y) => 900000 + y * 31))).toBe('no-overlap')
    expect(e.frameCount).toBe(1)
    e.exportLong()
    const canvas = fake.created[0]
    expect(canvas.height).toBe(30)
    expect(canvas.ctx.putImageDataCalls.map((c) => c.dy)).toEqual([0])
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

  it('真实文档在新位置包含相同代码时不会被全局去重误删', () => {
    const e = new StitchEngine()
    const H = 60
    const overlap = 20
    const first = makeFrame(W, H, (y) => 1000 + y)
    const second = makeFrame(W, H, (y) => (y < overlap ? 1040 + y : 5000 + y))
    // 第三帧确实向下滚动了 40 行；即使新位置的源码文本相同，也属于真实内容。
    const repeated = makeFrame(W, H, (y) => (y < overlap ? 5040 + y : 5020 + y - overlap))

    expect(e.appendFrame(first)).toBe('added')
    expect(e.appendFrame(second)).toBe('added')
    expect(e.appendFrame(repeated)).toBe('added')
    expect(e.frameCount).toBe(3)
    expect(e.outputHeight).toBe(H + (H - overlap) * 2)
  })

  it('滚动到底只剩一行新内容时仍完整保留该行', () => {
    fake = installFakeDocument()
    const e = new StitchEngine()
    const H = 40
    const first = makeFrame(W, H, (y) => 1000 + y)
    const last = makeFrame(W, H, (y) => (y < H - 1 ? 1001 + y : 9000))

    expect(e.appendFrame(first)).toBe('added')
    expect(e.appendFrame(last)).toBe('added')
    expect(e.outputHeight).toBe(H + 1)
    e.exportLong()
    const canvas = fake.created[0]
    expect(canvas.ctx.putImageDataCalls.at(-1)?.destinationBottom).toBe(canvas.height)
    expect(canvas.pixels.at(-1)).toBe(255)
  })

  it('底部固定栏只保留最终一份，正文连续且画满最后一行', () => {
    fake = installFakeDocument()
    const e = new StitchEngine()
    const H = 80
    const fixedRows = 8
    const scrollableRows = H - fixedRows
    const delta = 25
    const frame = (offset: number): ImageData =>
      makeFrame(W, H, (y) =>
        y < scrollableRows ? 1000 + offset + y : 0x334400 + (y - scrollableRows)
      )

    expect(e.appendFrame(frame(0))).toBe('added')
    expect(e.appendFrame(frame(delta))).toBe('added')
    expect(e.appendFrame(frame(delta * 2))).toBe('added')
    expect(e.outputHeight).toBe(scrollableRows + delta * 2 + fixedRows)

    e.exportLong()
    const canvas = fake.created[0]
    const calls = canvas.ctx.putImageDataCalls
    expect(calls.at(-1)?.destinationBottom).toBe(canvas.height)
    expect(calls.every((call, index) => index === 0 || call.destinationY === calls[index - 1].destinationBottom)).toBe(true)
    expect(canvas.pixels.at(-1)).toBe(255)
  })

  it('深色代码长内容连续滚动时不重复整屏且不产生空洞', () => {
    fake = installFakeDocument()
    const e = new StitchEngine()
    const width = 160
    const height = 120
    const delta = 43

    expect(e.appendFrame(makeCodeViewport(width, height, 0, 0))).toBe('added')
    expect(e.appendFrame(makeCodeViewport(width, height, delta, 1))).toBe('added')
    expect(e.appendFrame(makeCodeViewport(width, height, delta * 2, 0))).toBe('added')
    expect(e.outputHeight).toBe(height + delta * 2)

    e.exportLong()
    const canvas = fake.created[0]
    const calls = canvas.ctx.putImageDataCalls
    expect(calls).toHaveLength(3)
    expect(
      calls.every(
        (call, index) => index === 0 || call.destinationY === calls[index - 1].destinationBottom
      )
    ).toBe(true)
    expect(calls.at(-1)?.destinationBottom).toBe(canvas.height)
    expect(canvas.pixels.at(-1)).toBe(255)
  })

  it('代码页面未滚动但像素轻微波动时不会重复追加整屏', () => {
    const e = new StitchEngine()
    const first = makeCodeViewport(160, 120, 0, 0)
    const noisyStillFrame = makeCodeViewport(160, 120, 0, 1)

    expect(e.appendFrame(first)).toBe('added')
    expect(e.appendFrame(noisyStillFrame)).not.toBe('added')
    expect(e.frameCount).toBe(1)
    expect(e.outputHeight).toBe(120)
  })

  it('向上滚动时识别为 reverse 并按内容顺序向顶部扩展', () => {
    fake = installFakeDocument()
    const e = new StitchEngine()
    const width = 160
    const height = 120
    const delta = 40
    const middle = makeCodeViewport(width, height, delta * 2, 0)
    const upper = makeCodeViewport(width, height, delta, 1)
    const top = makeCodeViewport(width, height, 0, 0)

    expect(findScrollAlignment(middle, upper)?.direction).toBe('reverse')
    expect(e.appendFrame(middle)).toBe('added')
    expect(e.appendFrame(upper)).toBe('added')
    expect(e.appendFrame(top)).toBe('added')
    expect(e.outputHeight).toBe(height + delta * 2)

    e.exportLong()
    const canvas = fake.created[0]
    const calls = canvas.ctx.putImageDataCalls
    expect(calls.at(-1)?.destinationBottom).toBe(canvas.height)
    expect(
      calls.every(
        (call, index) => index === 0 || call.destinationY === calls[index - 1].destinationBottom
      )
    ).toBe(true)
  })

  it('在已经采集的区间内反向滚动不会重复写入，再越过顶部时继续扩展', () => {
    const e = new StitchEngine()
    const width = 160
    const height = 120
    const delta = 40

    expect(e.appendFrame(makeCodeViewport(width, height, delta * 2, 0))).toBe('added')
    expect(e.appendFrame(makeCodeViewport(width, height, delta * 3, 1))).toBe('added')
    expect(e.outputHeight).toBe(height + delta)
    expect(e.appendFrame(makeCodeViewport(width, height, delta * 2, 0))).toBe('duplicate')
    expect(e.outputHeight).toBe(height + delta)
    expect(e.appendFrame(makeCodeViewport(width, height, delta, 1))).toBe('added')
    expect(e.outputHeight).toBe(height + delta * 2)
  })

  it('带固定顶部和底部区域时双向滚动仍只保留各一份', () => {
    const e = new StitchEngine()
    const H = 100
    const fixedTop = 8
    const fixedBottom = 6
    const delta = 25
    const contentHeight = H - fixedTop - fixedBottom
    const frame = (offset: number): ImageData =>
      makeFrame(W, H, (y) => {
        if (y < fixedTop) return 0x334400 + y
        if (y >= H - fixedBottom) return 0x556600 + y
        return 1000 + offset + (y - fixedTop)
      })
    const middle = frame(delta)
    const upper = frame(0)
    const alignment = findScrollAlignment(middle, upper)

    expect(alignment?.direction).toBe('reverse')
    expect(alignment?.delta).toBe(delta)
    expect(alignment?.topFixedRows).toBe(fixedTop)
    expect(alignment?.bottomFixedRows).toBe(fixedBottom)
    expect(e.appendFrame(middle)).toBe('added')
    expect(e.appendFrame(upper)).toBe('added')
    expect(e.outputHeight).toBe(fixedTop + contentHeight + delta + fixedBottom)
  })
})
