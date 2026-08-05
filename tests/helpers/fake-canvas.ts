/**
 * 极简 canvas / document 替身，用于在 node 环境验证依赖 canvas 的纯计算逻辑
 * （拼接偏移、最后一行写入、马赛克降采样尺寸），并模拟 putImageData 像素写入。
 */

export interface PutImageDataCall {
  width: number
  height: number
  dx: number
  dy: number
  dirtyX: number
  dirtyY: number
  dirtyWidth: number
  dirtyHeight: number
  destinationX: number
  destinationY: number
  destinationBottom: number
}

export interface DrawImageCall {
  args: number[]
}

export interface FakeContext {
  putImageDataCalls: PutImageDataCall[]
  drawImageCalls: DrawImageCall[]
  imageSmoothingEnabled: boolean
  putImageData(
    img: { width: number; height: number },
    dx: number,
    dy: number,
    dirtyX?: number,
    dirtyY?: number,
    dirtyWidth?: number,
    dirtyHeight?: number
  ): void
  drawImage(...args: unknown[]): void
  getImageData(x: number, y: number, w: number, h: number): { width: number; height: number; data: Uint8ClampedArray }
}

export interface FakeCanvas {
  width: number
  height: number
  pixels: Uint8ClampedArray
  ctx: FakeContext
  getContext(type: string): FakeContext | null
  toDataURL(type?: string): string
}

export function createFakeCanvas(width = 0, height = 0): FakeCanvas {
  let canvas: FakeCanvas
  const ctx: FakeContext = {
    putImageDataCalls: [],
    drawImageCalls: [],
    imageSmoothingEnabled: true,
    putImageData(img, dx, dy, dirtyX = 0, dirtyY = 0, dirtyWidth = img.width, dirtyHeight = img.height): void {
      const destinationX = dx + dirtyX
      const destinationY = dy + dirtyY
      ctx.putImageDataCalls.push({
        width: img.width,
        height: img.height,
        dx,
        dy,
        dirtyX,
        dirtyY,
        dirtyWidth,
        dirtyHeight,
        destinationX,
        destinationY,
        destinationBottom: destinationY + dirtyHeight
      })
      if (canvas.pixels.length !== canvas.width * canvas.height * 4) {
        canvas.pixels = new Uint8ClampedArray(canvas.width * canvas.height * 4)
      }
      const source = (img as { data?: Uint8ClampedArray }).data
      if (!source) return
      for (let sourceY = dirtyY; sourceY < dirtyY + dirtyHeight; sourceY++) {
        const targetY = dy + sourceY
        if (targetY < 0 || targetY >= canvas.height) continue
        for (let sourceX = dirtyX; sourceX < dirtyX + dirtyWidth; sourceX++) {
          const targetX = dx + sourceX
          if (targetX < 0 || targetX >= canvas.width) continue
          const sourceIndex = (sourceY * img.width + sourceX) * 4
          const targetIndex = (targetY * canvas.width + targetX) * 4
          canvas.pixels.set(source.subarray(sourceIndex, sourceIndex + 4), targetIndex)
        }
      }
    },
    drawImage(...args: unknown[]): void {
      ctx.drawImageCalls.push({ args: args.slice(1).map(Number) })
    },
    getImageData(_x, _y, w, h) {
      return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }
    }
  }
  canvas = {
    width,
    height,
    pixels: new Uint8ClampedArray(width * height * 4),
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
