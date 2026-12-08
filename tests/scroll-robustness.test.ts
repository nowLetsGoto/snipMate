/**
 * 滚动截图真实场景回归：固定栏稀疏动态像素（闪烁光标/徽标）、平滑滚动
 * 动画未收敛（实际位移≠滚轮先验）、固定栏漏检后确认的追溯修复、固定栏
 * 中途出现。目标：长图不丢行、不重复盖横带、不多出空白。
 */
import { describe, expect, it } from 'vitest'
import {
  StitchEngine,
  findBottomFixedRows,
  findScrollAlignment
} from '../src/renderer/capture/stitch'
import { installFakeDocument, makeFrame } from './helpers/fake-canvas'

const W = 64
const H = 120
const BAR = 20

/** 高对比唯一正文行：murmur 终混哈希（雪崩效应），任意错误位移都产生大误差。
 * 注意不能用乘法哈希取顶字节：它分段线性，某些偏移差值极小会制造假候选。 */
function contentSeed(documentY: number): number {
  let h = Math.imul(documentY ^ 0x9e3779b9, 0x85ebca6b)
  h ^= h >>> 13
  h = Math.imul(h, 0xc2b2ae35)
  h ^= h >>> 16
  const v = h >>> 24
  return v | (v << 8) | (v << 16)
}

/**
 * 聊天页帧：正文 + 底部固定输入栏。
 * cursorOn 控制输入栏内 3 像素光标；dirtyBarRows 让指定栏行带离群像素，
 * 用于构造「软匹配行占比过高 → 漏检」的帧对。
 */
function chatFrame(
  offset: number,
  options: { cursorOn?: boolean; barRows?: number; dirtyBarRows?: number[] } = {}
): ImageData {
  const { cursorOn = false, barRows = BAR, dirtyBarRows = [] } = options
  const barStart = H - barRows
  const frame = makeFrame(W, H, (y) =>
    y < barStart ? contentSeed(offset + y) : 0x334400 + (y - barStart)
  )
  // 输入栏首行图标边缘：固定栏的布局证据。
  for (let x = 4; x < 60; x++) {
    const i = (barStart * W + x) * 4
    frame.data[i] = 20
    frame.data[i + 1] = 20
    frame.data[i + 2] = 20
  }
  // 闪烁光标：栏内第 10 行的 3 个像素。
  for (let x = 30; x < 33; x++) {
    const i = ((barStart + 10) * W + x) * 4
    const v = cursorOn ? 255 : 0x33
    frame.data[i] = v
    frame.data[i + 1] = v
    frame.data[i + 2] = v
  }
  // 指定栏行带少量离群像素（如徽标动画），每行 3 像素。
  for (const row of dirtyBarRows) {
    for (let x = 50; x < 53; x++) {
      const i = ((barStart + row) * W + x) * 4
      frame.data[i] = 200
      frame.data[i + 1] = 200
      frame.data[i + 2] = 200
    }
  }
  return frame
}

/** 无底栏的纯正文帧（输入栏中途才出现的场景）。 */
function plainFrame(offset: number, height = H): ImageData {
  return makeFrame(W, height, (y) => contentSeed(offset + y))
}

describe('固定栏稀疏动态像素', () => {
  it('输入栏内闪烁光标不再让整条底栏漏检', () => {
    const prev = chatFrame(0, { cursorOn: true })
    const next = chatFrame(30, { cursorOn: false })
    expect(findBottomFixedRows(prev, next)).toBe(BAR)
  })

  it('整片缓慢变化的区域（滚动条/进度条）仍不被误判为固定栏', () => {
    const prev = makeFrame(W, 80, (y) => (y < 75 ? 0xfdfdfd : 0xfafafa))
    const next = makeFrame(W, 80, (y) => (y < 75 ? 0xfdfdfd : 0xfafafa))
    for (let y = 0; y < 80; y++) {
      const i = (y * W + 1) * 4
      prev.data[i] = y
      next.data[i] = y + 20
    }
    expect(findBottomFixedRows(prev, next)).toBe(0)
  })

  it('光标闪烁的聊天页长图逐像素完整：无横带、不丢行', () => {
    const fake = installFakeDocument()
    const e = new StitchEngine()
    const offsets = [0, 30, 60, 90]
    offsets.forEach((offset, index) => {
      expect(e.appendFrame(chatFrame(offset, { cursorOn: index % 2 === 0 }))).toBe('added')
    })
    expect(e.outputHeight).toBe(H + 90)
    e.exportLong()
    const expected = chatFrame(0, { cursorOn: false })
    const ideal = makeFrame(W, H + 90, (y) =>
      y < H + 90 - BAR ? contentSeed(y) : 0x334400 + (y - (H + 90 - BAR))
    )
    // 用最终帧的栏像素覆盖理想图尾部（光标最终态）。
    ideal.data.set(expected.data.subarray((H - BAR) * W * 4), (H + 90 - BAR) * W * 4)
    expect(fake.created[0].pixels).toEqual(ideal.data)
    fake.restore()
  })
})

describe('滚轮先验只仲裁、不否决像素证据', () => {
  it('平滑动画未收敛：先验 100 实际 60，严格证据直接采纳真实位移', () => {
    const prev = makeFrame(W, H, (y) => contentSeed(y))
    const next = makeFrame(W, H, (y) => contentSeed(y + 60))
    const match = findScrollAlignment(prev, next, 100, null, 'forward')
    expect(match?.direction).toBe('forward')
    expect(match?.delta).toBe(60)
  })

  it('带噪声的容错通道：容差外候选凭近乎完美的像素证据被采纳', () => {
    const delta = 43
    const prev = makeFrame(W, H, (y) => contentSeed(y))
    const next = makeFrame(W, H, (y) => contentSeed(y + delta))
    // 轻微抓帧噪声让严格哈希失效，只能走容错评分。
    for (let y = 0; y < H; y += 3) {
      const i = (y * W + 5) * 4
      next.data[i] = Math.min(255, next.data[i] + 1)
    }
    const match = findScrollAlignment(prev, next, 100, null, 'forward')
    expect(match?.delta).toBe(delta)
  })

  it('动画位移拼接成长图后内容完整无折叠', () => {
    const e = new StitchEngine()
    expect(e.appendFrame(makeFrame(W, H, (y) => contentSeed(y)))).toBe('added')
    // 每步先验 100，实际动画只滚了 60：仍须按真实 60 追加。
    expect(
      e.appendFrame(makeFrame(W, H, (y) => contentSeed(y + 60)), 100, null, 'forward')
    ).toBe('added')
    expect(
      e.appendFrame(makeFrame(W, H, (y) => contentSeed(y + 120)), 100, null, 'forward')
    ).toBe('added')
    expect(e.outputHeight).toBe(H + 120)
  })
})

describe('虚拟化占位帧与向上回滚恢复', () => {
  /** 宽蓝色气泡正文：墨水横跨大部分宽度，行哈希随文档行唯一。 */
  function bubbleFrame(offset: number, height = 160): ImageData {
    const width = 200
    const frame = makeFrame(width, height, () => 0xffffff)
    for (let y = 0; y < height; y++) {
      const docY = offset + y
      for (let x = 8; x < 192; x++) {
        const i = (y * width + x) * 4
        const text = docY % 6 < 3 && x >= 20 && x < 180 && (x + docY) % 7 < 4
        // 背景蓝加非周期微扰，避免行哈希周期重复产生多候选。
        const tint = docY % 11
        const v = text ? 0x30 : 0xdc
        frame.data[i] = v
        frame.data[i + 1] = text ? 0x30 : 0xe9
        frame.data[i + 2] = text ? 0x30 : 0xfb - tint
      }
    }
    return frame
  }

  /** 占位帧：头部与参照真实重叠，尾部是纯白 + 窄高附件缩略图岛。 */
  function placeholderFrame(reference: ImageData): ImageData {
    const width = reference.width
    const height = reference.height
    const frame = makeFrame(width, height, () => 0xffffff)
    frame.data.set(reference.data.subarray(100 * width * 4, 160 * width * 4), 0)
    for (let y = 60; y < height; y++) {
      for (let x = 10; x < 40; x++) {
        const i = (y * width + x) * 4
        const v = 0x80 + (y % 7)
        frame.data[i] = v
        frame.data[i + 1] = v
        frame.data[i + 2] = v
      }
    }
    return frame
  }

  it('未渲染占位帧整帧拒绝，不 bake 空白，真实帧随后完整续采', () => {
    const fake = installFakeDocument()
    const e = new StitchEngine()
    const reference = bubbleFrame(0)
    expect(e.appendFrame(reference)).toBe('added')
    expect(e.appendFrame(placeholderFrame(reference))).toBe('no-overlap')
    expect(e.outputHeight).toBe(160)
    expect(e.frameCount).toBe(1)
    expect(e.appendFrame(bubbleFrame(100))).toBe('added')
    expect(e.outputHeight).toBe(260)
    e.exportLong()
    expect(fake.created[0].pixels).toEqual(bubbleFrame(0, 260).data)
    fake.restore()
  })

  it('消息间纯空白间隔是真实内容，不被占位校验误拒', () => {
    const e = new StitchEngine()
    const reference = bubbleFrame(0)
    expect(e.appendFrame(reference)).toBe('added')
    const gap = makeFrame(200, 160, (y) => 0xffffff)
    gap.data.set(reference.data.subarray(60 * 200 * 4, 160 * 200 * 4), 0)
    expect(e.appendFrame(gap)).toBe('added')
    expect(e.outputHeight).toBe(220)
  })

  /** 重复消息模板（周期 48）+ 窄标记列；噪声只落在重叠区。 */
  function repeatedFrame(offset: number, height = 96, noisy = false): ImageData {
    const width = 64
    const frame = makeFrame(width, height, (y) => {
      const line = (offset + y) % 48
      return line > 4 && line < 30 ? 0xe9dcba : 0xffffff
    })
    for (let y = 0; y < height; y++) {
      const messageId = Math.floor((offset + y) / 48)
      const i = (y * width + 1) * 4
      frame.data[i] = 50 + messageId * 47
      frame.data[i + 1] = 20 + messageId * 13
      frame.data[i + 2] = 70 + messageId * 19
      if (noisy && y >= 10) {
        const j = (y * width + 5) * 4
        frame.data[j] = Math.min(255, frame.data[j] + 1)
      }
    }
    return frame
  }

  it('重复模板上向上回滚：恢复探测以最小位移仲裁，能恢复并向顶部续采', () => {
    const fake = installFakeDocument()
    const e = new StitchEngine()
    expect(e.appendFrame(repeatedFrame(96))).toBe('added')
    // 无方向/步长证据的恢复探测：真实向上位移 10，重复模板另有向下 38 的假候选。
    expect(e.appendFrame(repeatedFrame(86, 96, true), null, null, null, true)).toBe('added')
    expect(e.lastScrollDirection).toBe('reverse')
    expect(e.outputHeight).toBe(96 + 10)
    e.exportLong()
    expect(fake.created[0].pixels).toEqual(repeatedFrame(86, 96 + 10).data)
    fake.restore()
  })
})

describe('慢速滚动与静止噪声', () => {
  const W = 64
  const H = 96
  /** 带 ±1 抓帧噪声的高对比正文（严格哈希失效，只能走容错通道）；
   * phase 控制噪声位置，模拟真实抗锯齿抖动的非确定性。 */
  function noisyFrame(offset: number, phase = 0): ImageData {
    const frame = makeFrame(W, H, (y) => contentSeed(offset + y))
    for (let y = 0; y < H; y++) {
      if ((y + phase) % 3 !== 0) continue
      const i = (y * W + 5) * 4
      frame.data[i] = Math.min(255, frame.data[i] + 1)
    }
    return frame
  }

  it('每帧只滑 2 像素也逐帧续采，不暂停不丢行', () => {
    const e = new StitchEngine()
    for (let offset = 0; offset <= 12; offset += 2) {
      expect(e.appendFrame(noisyFrame(offset, offset)), `位移 ${offset}`).toBe('added')
    }
    expect(e.outputHeight).toBe(H + 12)
  })

  it('静止页面的抓帧噪声判 duplicate，不触发断层暂停', () => {
    const e = new StitchEngine()
    expect(e.appendFrame(noisyFrame(0, 0))).toBe('added')
    expect(e.appendFrame(noisyFrame(0, 1))).toBe('duplicate')
    expect(e.outputHeight).toBe(H)
  })

  it('纯白页面的稀疏噪声也不伪造微小位移', () => {
    const e = new StitchEngine()
    const blank = (phase: number): ImageData => {
      const frame = makeFrame(W, H, () => 0xffffff)
      for (let y = 0; y < H; y += 2) {
        for (let x = 0; x < W; x += 3) {
          if ((x * 7 + y * 11 + phase) % 79 === 0) {
            const i = (y * W + x) * 4
            frame.data[i] = 254
          }
        }
      }
      return frame
    }
    expect(e.appendFrame(blank(0))).toBe('added')
    expect(e.appendFrame(blank(1))).not.toBe('added')
    expect(e.outputHeight).toBe(H)
  })
})

describe('向上自动采集闭环', () => {
  it('带步长先验逐帧向顶部扩展，长图逐像素完整且底栏只一份', () => {
    const fake = installFakeDocument()
    const e = new StitchEngine()
    const offsets = [120, 90, 60, 30, 0]
    for (const offset of offsets) {
      expect(
        e.appendFrame(chatFrame(offset), 30, null, 'reverse'),
        `位移 ${offset}`
      ).not.toBe('no-overlap')
    }
    expect(e.outputHeight).toBe(H + 120)
    e.exportLong()
    const ideal = makeFrame(W, H + 120, (y) =>
      y < H + 120 - BAR ? contentSeed(y) : 0x334400 + (y - (H + 120 - BAR))
    )
    ideal.data.set(chatFrame(0).data.subarray((H - BAR) * W * 4), (H + 120 - BAR) * W * 4)
    expect(fake.created[0].pixels).toEqual(ideal.data)
    fake.restore()
  })
})

describe('固定栏漏检后确认的追溯修复', () => {
  it('首对帧因栏内动画漏检、后续确认后，长图仍逐像素完整', () => {
    const fake = installFakeDocument()
    const height = 240
    const barStart = height - BAR
    const tallFrame = (offset: number, dirty: boolean): ImageData => {
      const frame = makeFrame(W, height, (y) =>
        y < barStart ? contentSeed(offset + y) : 0x334400 + (y - barStart)
      )
      for (let x = 4; x < 60; x++) {
        const i = (barStart * W + x) * 4
        frame.data[i] = 20
        frame.data[i + 1] = 20
        frame.data[i + 2] = 20
      }
      // 首帧 8/20 栏行带离群像素 → 软匹配占比 0.4 > 0.2 → 漏检。
      if (dirty) {
        for (const row of [2, 4, 6, 8, 10, 12, 14, 16]) {
          for (let x = 50; x < 53; x++) {
            const i = ((barStart + row) * W + x) * 4
            frame.data[i] = 200
            frame.data[i + 1] = 200
            frame.data[i + 2] = 200
          }
        }
      }
      return frame
    }
    const e = new StitchEngine()
    expect(e.appendFrame(tallFrame(0, true))).toBe('added')
    expect(e.appendFrame(tallFrame(30, false))).toBe('added')
    expect(e.appendFrame(tallFrame(60, false))).toBe('added')
    expect(e.outputHeight).toBe(height + 60)
    e.exportLong()
    const ideal = tallFrame(0, false)
    const expected = makeFrame(W, height + 60, (y) =>
      y < height + 60 - BAR ? contentSeed(y) : 0x334400 + (y - (height + 60 - BAR))
    )
    expected.data.set(ideal.data.subarray(barStart * W * 4), (height + 60 - BAR) * W * 4)
    expect(fake.created[0].pixels).toEqual(expected.data)
    fake.restore()
  })

  it('输入栏中途才出现：首帧正文不被误裁，底栏只保留一份', () => {
    const fake = installFakeDocument()
    const barRows = 6
    const e = new StitchEngine()
    expect(e.appendFrame(plainFrame(0))).toBe('added')
    expect(e.appendFrame(chatFrame(30, { barRows }))).toBe('added')
    expect(e.appendFrame(chatFrame(60, { barRows }))).toBe('added')
    expect(e.outputHeight).toBe(H + 60)
    e.exportLong()
    const barStart = H - barRows
    const expected = makeFrame(W, H + 60, (y) =>
      y < H + 60 - barRows ? contentSeed(y) : 0x334400 + (y - (H + 60 - barRows))
    )
    const finalBar = chatFrame(60, { barRows })
    expected.data.set(finalBar.data.subarray(barStart * W * 4), (H + 60 - barRows) * W * 4)
    expect(fake.created[0].pixels).toEqual(expected.data)
    fake.restore()
  })
})