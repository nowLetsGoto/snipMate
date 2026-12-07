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

/** 模拟白底聊天页：左侧头像/消息气泡，右侧大片空白，头尾可有固定工具栏。 */
function makeChatViewport(
  width: number,
  height: number,
  scrollTop: number,
  fixedTop = 0,
  fixedBottom = 0,
  noise = false
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    const inHeader = y < fixedTop
    const inFooter = y >= height - fixedBottom
    const docY = scrollTop + y - fixedTop
    const message = Math.floor(docY / 48)
    const line = ((docY % 48) + 48) % 48
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4
      let red = 255
      let green = 255
      let blue = 255
      if (inHeader || inFooter) {
        // 固定栏有少量文字/边框，不依赖整屏纯色刚好相等。
        if ((inHeader && (y === fixedTop - 1 || (x < 48 && y > 6 && y < 14))) ||
            (inFooter && (y === height - fixedBottom || (x < 92 && y > height - fixedBottom + 5)))) {
          red = 171
          green = 183
          blue = 199
        }
      } else if (x >= 9 && x < 28 && line >= 4 && line < 23) {
        red = 55 + (message * 37) % 140
        green = 86 + (message * 31) % 130
        blue = 130 + (message * 17) % 100
      } else if (x >= 42 && x < 240 + (message % 3) * 15 && line >= 2 && line < 34) {
        red = 215
        green = 230
        blue = 255
        if (line >= 9 && line < 25 && (x + message * 13) % 11 < 4) {
          red = 55 + (message * 19) % 65
          green = 75 + (message * 7) % 75
          blue = 110 + (message * 23) % 75
        }
      } else if (line === 44 && x < 280) {
        red = 235
        green = 237
        blue = 241
      }
      if (noise && (x * 7 + y * 11) % 79 === 0) red = Math.max(0, red - 1)
      data[index] = red
      data[index + 1] = green
      data[index + 2] = blue
      data[index + 3] = 255
    }
  }
  return { width, height, data, colorSpace: 'srgb' } as unknown as ImageData
}

/** 构造同时能向下、向上匹配的帧对，复现向上滚动被误判为向下的接缝。 */
function makeDirectionAmbiguousPair(): {
  prev: ImageData
  next: ImageData
  forwardDelta: number
  reverseDelta: number
} {
  const height = 60
  const a = Array.from({ length: 18 }, (_, i) => 0x100000 + i * 17)
  const b = Array.from({ length: 30 }, (_, i) => 0x200000 + i * 13)
  const c = Array.from({ length: 12 }, (_, i) => 0x300000 + i * 19)
  const d = Array.from({ length: 12 }, (_, i) => 0x400000 + i * 23)
  const prev = makeFrame(W, height, (y) =>
    y < 18 ? a[y] : y < 30 ? c[y - 18] : b[y - 30]
  )
  const next = makeFrame(W, height, (y) =>
    y < 30 ? b[y] : y < 42 ? d[y - 30] : a[y - 42]
  )
  return { prev, next, forwardDelta: 30, reverseDelta: 42 }
}

/** 两屏中消息模板一模一样，仅一个窄色条标识其消息序号，模拟重复聊天卡片。 */
function makeRepeatedMessageViewport(scrollTop: number, height = 80): ImageData {
  const width = 64
  const frame = makeFrame(width, height, (y) => {
    const line = (scrollTop + y) % 40
    return line > 4 && line < 30 ? 0xe9dcba : 0xffffff
  })
  for (let y = 0; y < height; y++) {
    const messageId = Math.floor((scrollTop + y) / 40)
    const index = (y * width + 1) * 4
    frame.data[index] = 50 + messageId * 47
    frame.data[index + 1] = 20 + messageId * 13
    frame.data[index + 2] = 70 + messageId * 19
  }
  return frame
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
    const prev = makeFrame(W, height, (y) => (y < fixedRows ? 0x445500 + y * 120 : 1000 + y))
    const next = makeFrame(W, height, (y) => (y < fixedRows ? 0x445500 + y * 120 : 9000 + y))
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

  it('滚动过快的帧被丢弃后，回到中断处仍能继续拼接且不重复、不断层', () => {
    const e = new StitchEngine()
    const H = 40
    const ov = 12
    const first = makeFrame(W, H, (y) => 1000 + y)
    const jumped = makeFrame(W, H, (y) => 900000 + y * 31)
    // 用户滚回中断处：头部与最后一个可信帧的尾部重叠 ov 行
    const back = makeFrame(W, H, (y) => (y < ov ? 1000 + (H - ov) + y : 5000 + y))

    expect(e.appendFrame(first)).toBe('added')
    // 滚动过快：无可信重叠的帧不进入长图，参照帧保持不动
    expect(e.appendFrame(jumped)).toBe('no-overlap')
    expect(e.frameCount).toBe(1)
    // 回到中断处后自动续采：只追加未见过的行
    expect(e.appendFrame(back)).toBe('added')
    expect(e.frameCount).toBe(2)
    expect(e.outputHeight).toBe(H + (H - ov))
  })

  it('暂停后从上方回到断层，无方向证据也能恢复顶部拼接', () => {
    const e = new StitchEngine()
    const width = 160
    const height = 120
    const delta = 40
    const middle = makeCodeViewport(width, height, delta * 2, 0)
    const jumped = makeCodeViewport(width, height, delta * 5, 1)
    const upper = makeCodeViewport(width, height, delta, 1)

    expect(e.appendFrame(middle)).toBe('added')
    expect(e.appendFrame(jumped)).toBe('no-overlap')
    expect(e.frameCount).toBe(1)
    // 暂停探测不传方向：即使用户向上回到断层，也应识别为 reverse 并续采。
    expect(e.appendFrame(upper)).toBe('added')
    expect(e.outputHeight).toBe(height + delta)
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

  it('高清视口有轻微抗锯齿噪声时仍能跟上连续滚动', () => {
    const width = 480
    const height = 640
    const delta = 168
    const e = new StitchEngine()
    expect(e.appendFrame(makeCodeViewport(width, height, 0, 0))).toBe('added')
    expect(e.appendFrame(makeCodeViewport(width, height, delta, 1))).toBe('added')
    expect(e.appendFrame(makeCodeViewport(width, height, delta * 2, 0))).toBe('added')
    expect(e.outputHeight).toBe(height + delta * 2)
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

  it('纯空白行形成的唯一严格候选不能覆盖已知滚轮步长', () => {
    const height = 100
    const delta = 20
    const white = 0xffffff
    const isBlank = (y: number): boolean => (y >= 20 && y < 32) || y >= 88
    const prev = makeFrame(W, height, (y) => (isBlank(y) ? white : 1000 + y * 37))
    const next = makeFrame(W, height, (y) => {
      if (y >= height - delta) return 7000 + y
      const docY = y + delta
      return isBlank(docY) ? white : 1000 + docY * 37
    })
    // 正确重叠区域加入 1 级蓝色噪声：严格哈希失效，但容错评分仍应找到真实步长。
    for (let y = 0; y < height - delta; y++) {
      const index = (y * W + 2) * 4
      next.data[index + 2] = Math.min(255, next.data[index + 2] + 1)
    }

    const match = findScrollAlignment(prev, next, delta, null, 'forward')
    expect(match?.direction).toBe('forward')
    expect(match?.delta).toBe(delta)

    // 手动滚动没有滚轮步长，只能靠方向；同样不能被空白行带到错误接缝。
    const manual = findScrollAlignment(prev, next, null, null, 'forward')
    expect(manual === null || manual.delta === delta).toBe(true)

    const engine = new StitchEngine()
    expect(engine.appendFrame(prev)).toBe('added')
    expect(engine.appendFrame(next, delta, null, 'forward')).toBe('added')
    expect(engine.outputHeight).toBe(height + delta)
  })

  it('向上滚动遇到同分正反候选时无方向证据不追加，有 reverse 证据才追加到顶部', () => {
    const { prev, next, forwardDelta, reverseDelta } = makeDirectionAmbiguousPair()

    expect(findScrollAlignment(prev, next, forwardDelta)?.direction).toBeUndefined()
    const reverse = findScrollAlignment(prev, next, forwardDelta, null, 'reverse')
    expect(reverse?.direction).toBe('reverse')
    expect(reverse?.delta).toBe(reverseDelta)
    const forward = findScrollAlignment(prev, next, forwardDelta, null, 'forward')
    expect(forward?.direction).toBe('forward')
    expect(forward?.delta).toBe(forwardDelta)

    const e = new StitchEngine()
    expect(e.appendFrame(prev)).toBe('added')
    // 没有方向证据时宁可暂停，也不能把向上滚动重复追加到下方。
    expect(e.appendFrame(next, forwardDelta, null, null)).toBe('no-overlap')
    expect(e.outputHeight).toBe(60)
    // 明确知道用户向上滚动后，才把新内容接到顶部。
    expect(e.appendFrame(next, forwardDelta, null, 'reverse')).toBe('added')
    expect(e.outputHeight).toBe(60 + reverseDelta)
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

  it('重复消息模板有多个同分位移且新内容出现时，不可猜测接缝', () => {
    const height = 96
    const first = makeFrame(64, height, (y) => (y % 24 < 8 ? 0xddeeff : 0xffffff))
    const next = makeFrame(64, height, (y) =>
      y < 48 ? (y % 24 < 8 ? 0xddeeff : 0xffffff) : 0x223344 + y
    )
    const e = new StitchEngine()
    expect(e.appendFrame(first)).toBe('added')
    expect(e.appendFrame(next)).toBe('no-overlap')
    expect(e.outputHeight).toBe(height)
  })

  it('真实滚动只有少量新像素时不能被重复样式误判为旧帧', () => {
    const e = new StitchEngine()
    const height = 96
    const width = 64
    const first = makeRepeatedMessageViewport(0, height)
    expect(e.appendFrame(first)).toBe('added')
    expect(e.appendFrame(makeRepeatedMessageViewport(4, height))).toBe('added')
    expect(e.outputHeight).toBe(height + 4)
  })

  it('高分辨率白底聊天视口带轻微抓帧噪声，仍识别真实位移', () => {
    const width = 600
    const height = 900
    const delta = 215
    const before = makeChatViewport(width, height, 0)
    const after = makeChatViewport(width, height, delta, 0, 0, true)
    const match = findScrollAlignment(before, after)
    expect(match?.direction).toBe('forward')
    expect(match?.delta).toBe(delta)
  })

  it('模拟白底聊天页快速/慢速混合滚动，长图逐像素连续且不重复消息', () => {
    fake = installFakeDocument()
    const width = 320
    const height = 176
    const offsets = [0, 8, 29, 72, 96, 129, 171, 217, 264]
    const e = new StitchEngine()
    for (const offset of offsets) {
      expect(e.appendFrame(makeChatViewport(width, height, offset)), `位移 ${offset}`).not.toBe('no-overlap')
    }
    expect(e.outputHeight).toBe(height + offsets.at(-1)!)
    e.exportLong()
    const actual = fake.created[0]
    expect(actual.height).toBe(height + offsets.at(-1)!)
    expect(actual.pixels).toEqual(makeChatViewport(width, actual.height, 0).data)
  })

  it('模拟白底聊天页向上滚动，长图逐像素连续且不重复消息', () => {
    fake = installFakeDocument()
    const width = 320
    const height = 176
    const offsets = [264, 217, 171, 129, 96, 72, 29, 8, 0]
    const e = new StitchEngine()
    for (const offset of offsets) {
      expect(
        e.appendFrame(makeChatViewport(width, height, offset), null, null, 'reverse'),
        `位移 ${offset}`
      ).not.toBe('no-overlap')
    }
    expect(e.outputHeight).toBe(height + offsets[0])
    e.exportLong()
    const actual = fake.created[0]
    expect(actual.height).toBe(height + offsets[0])
    expect(actual.pixels).toEqual(makeChatViewport(width, actual.height, 0).data)
  })

  it('长消息中的嵌入图片跨多帧滚动时完整保留', () => {
    fake = installFakeDocument()
    const width = 320
    const height = 120
    const imageStart = 40
    const imageEnd = 260
    const viewport = (scrollTop: number, frameHeight = height): ImageData =>
      makeFrame(width, frameHeight, (y) => {
        const docY = scrollTop + y
        if (docY >= imageStart && docY < imageEnd) return 0x224466 + (docY - imageStart)
        return docY % 14 < 2 ? 0xdddddd : 0xffffff
      })
    const offsets = [0, 26, 61, 97, 132]
    const e = new StitchEngine()
    for (const offset of offsets) {
      expect(e.appendFrame(viewport(offset)), `位移 ${offset}`).not.toBe('no-overlap')
    }
    expect(e.outputHeight).toBe(height + offsets.at(-1)!)
    e.exportLong()
    expect(fake.created[0].pixels).toEqual(
      viewport(0, fake.created[0].height).data
    )
  })

  it('跳过嵌入图片中段后回到断层，能完整回填图片下半部', () => {
    fake = installFakeDocument()
    const width = 320
    const height = 120
    const imageStart = 40
    const imageEnd = 260
    const viewport = (scrollTop: number, frameHeight = height): ImageData =>
      makeFrame(width, frameHeight, (y) => {
        const docY = scrollTop + y
        if (docY >= imageStart && docY < imageEnd) return 0x224466 + (docY - imageStart)
        return docY % 14 < 2 ? 0xdddddd : 0xffffff
      })
    const e = new StitchEngine()
    expect(e.appendFrame(viewport(0))).toBe('added')
    expect(e.appendFrame(viewport(140))).toBe('no-overlap')
    expect(e.appendFrame(viewport(80))).toBe('added')
    expect(e.appendFrame(viewport(110))).toBe('added')
    expect(e.appendFrame(viewport(150))).toBe('added')
    e.exportLong()
    expect(fake.created[0].pixels).toEqual(
      viewport(0, fake.created[0].height).data
    )
  })

  it('模拟带顶栏和底栏的聊天页：滚动正文不能被固定区域重复遮盖', () => {
    fake = installFakeDocument()
    const width = 320
    const height = 176
    const fixedTop = 14
    const fixedBottom = 18
    const offsets = [0, 21, 52, 89, 123, 154]
    const e = new StitchEngine()
    for (const offset of offsets) {
      expect(e.appendFrame(makeChatViewport(width, height, offset, fixedTop, fixedBottom))).not.toBe('no-overlap')
    }
    expect(e.outputHeight).toBe(height + offsets.at(-1)!)
    e.exportLong()
    const actual = fake.created[0]
    expect(actual.pixels).toEqual(makeChatViewport(width, actual.height, 0, fixedTop, fixedBottom).data)
  })

  it('固定导航栏与正文混排时正文不在每一帧重复，像素与预期文档一致', () => {
    fake = installFakeDocument()
    const width = 320
    const height = 176
    const fixedTop = 14
    const fixedBottom = 18
    const offsets = [0, 21, 52, 89]
    const e = new StitchEngine()
    for (const offset of offsets) {
      expect(e.appendFrame(makeChatViewport(width, height, offset, fixedTop, fixedBottom))).toBe('added')
    }
    e.exportLong()
    expect(e.outputHeight).toBe(height + offsets.at(-1)!)
    expect(fake.created[0].pixels).toEqual(makeChatViewport(width, height + offsets.at(-1)!, 0, fixedTop, fixedBottom).data)
  })

  it('正文仅少量横向细节变化，不可把空白边缘截为固定栏', () => {
    const first = makeFrame(64, 80, (y) => y < 75 ? 0xfdfdfd : 0xfafafa)
    const next = makeFrame(64, 80, (y) => y < 75 ? 0xfdfdfd : 0xfafafa)
    for (let y = 0; y < 80; y++) {
      const index = (y * 64 + 1) * 4
      first.data[index] = y
      next.data[index] = y + 20
    }
    expect(findTopFixedRows(first, next)).toBe(0)
    expect(findBottomFixedRows(first, next)).toBe(0)
  })

  it('重复样式消息的变化落在稀疏采样之外时，不可误判整屏静止', () => {
    fake = installFakeDocument()
    const e = new StitchEngine()
    expect(e.appendFrame(makeRepeatedMessageViewport(0))).toBe('added')
    expect(e.appendFrame(makeRepeatedMessageViewport(40))).toBe('added')
    expect(e.outputHeight).toBe(120)
    e.exportLong()
    expect(fake.created[0].pixels).toEqual(makeRepeatedMessageViewport(0, 120).data)
  })
})
