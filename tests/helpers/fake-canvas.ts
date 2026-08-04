/**
 * 极简 canvas / document 替身，用于在 node 环境验证依赖 canvas 的纯计算逻辑
 * （拼接偏移、马赛克降采样尺寸），不做真实像素渲染。
 */

export interface PutImageDataCall {
  width: number
  height: number
  dx: number
  dy: number
}

export interface DrawImageCall {
  args: number[]
}

export interface FakeContext {
  putImageDataCalls: PutImageDataCall[]
  drawImageCalls: DrawImageCall[]
  imageSmoothingEnabled: boolean
  putImageData(img: { width: number; height: number }, dx: number, dy: number): void
  drawImage(...args: unknown[]): void
  getImageData(x: number, y: number, w: number, h: number): { width: number; height: number; data: Uint8ClampedArray }
}

export interface FakeCanvas {
  width: number
  height: number
  ctx: FakeContext
  getContext(type: string): FakeContext | null
  toDataURL(type?: string): string
}

export function createFakeCanvas(width = 0, height = 0): FakeCanvas {
  const ctx: FakeContext = {
    putImageDataCalls: [],
    drawImageCalls: [],
    imageSmoothingEnabled: true,
    putImageData(img, dx, dy): void {
      ctx.putImageDataCalls.push({ width: img.width, height: img.height, dx, dy })
    },
    drawImage(...args: unknown[]): void {
      ctx.drawImageCalls.push({ args: args.slice(1).map(Number) })
    },
    getImageData(_x, _y, w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }
    }
  }
  const canvas: FakeCanvas = {
    width,
    height,
    ctx,
    getContext(): FakeContext | null {
      return ctx
    },
    toDataURL(): string {
      return `data:image/png;base64,FAKE(${canvas.width}x${canvas.height})`
    }
  }
  return canvas
}

/** 安装全局 document 替身；返回本次创建的所有 canvas 与卸载函数 */
export function installFakeDocument(): { created: FakeCanvas[]; restore: () => void } {
  const created: FakeCanvas[] = []
  const prev = (globalThis as Record<string, unknown>)['document']
  ;(globalThis as Record<string, unknown>)['document'] = {
    createElement(tag: string): FakeCanvas {
      if (tag !== 'canvas') throw new Error(`fake document 仅支持 canvas，收到 ${tag}`)
      const c = createFakeCanvas()
      created.push(c)
      return c
    }
  }
  return {
    created,
    restore(): void {
      ;(globalThis as Record<string, unknown>)['document'] = prev
    }
  }
}

/** 构造伪 ImageData：每行填充由 rowSeed(y) 决定的 RGB，便于制造可控的行哈希 */
export function makeFrame(
  width: number,
  height: number,
  rowSeed: (y: number) => number
): ImageData {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    const seed = rowSeed(y)
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      data[i] = seed & 0xff
      data[i + 1] = (seed >> 8) & 0xff
      data[i + 2] = (seed >> 16) & 0xff
      data[i + 3] = 255
    }
  }
  return { width, height, data, colorSpace: 'srgb' } as unknown as ImageData
}
