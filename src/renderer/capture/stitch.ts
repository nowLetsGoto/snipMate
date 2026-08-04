/**
 * 滚动长截图拼接引擎（P1 手动逐帧方案）。
 * 算法：逐行像素哈希，自底部向上滑动窗口比对，找相邻帧最大重叠行数。
 * 纯函数式接口，供未来全自动滚动截图（P2）复用。
 */
import type { Rect } from '@shared/types'

/** 最小可信重叠行数（低于此值视为无重叠） */
const MIN_OVERLAP_ROWS = 12
/** 行哈希采样步长（每 4 个像素取 1 个） */
const SAMPLE_STEP = 4

interface StitchFrame {
  data: ImageData
  rowHashes: Uint32Array
}

/** FNV-1a 风格逐行哈希（按步长采样 RGBA） */
export function computeRowHashes(img: ImageData): Uint32Array {
  const { width, height, data } = img
  const hashes = new Uint32Array(height)
  for (let y = 0; y < height; y++) {
    let hash = 0x811c9dc5
    const rowStart = y * width * 4
    for (let x = 0; x < width; x += SAMPLE_STEP) {
      const i = rowStart + x * 4
      // 合并 RGB（忽略 alpha）
      const px = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]
      hash ^= px
      hash = Math.imul(hash, 0x01000193)
    }
    hashes[y] = hash >>> 0
  }
  return hashes
}

/**
 * 求 prev 尾部与 next 头部的最大重叠行数（0 = 无重叠）。
 * 从最大可能重叠自上而下扫描，行哈希全等才算命中。
 */
export function findOverlapRows(
  prevHashes: Uint32Array,
  nextHashes: Uint32Array
): number {
  const maxK = Math.min(prevHashes.length, nextHashes.length)
  for (let k = maxK; k >= MIN_OVERLAP_ROWS; k--) {
    let match = true
    const prevStart = prevHashes.length - k
    for (let r = 0; r < k; r++) {
      if (prevHashes[prevStart + r] !== nextHashes[r]) {
        match = false
        break
      }
    }
    if (match) return k
  }
  return 0
}

/** 从全屏帧 dataURL 裁出选区（物理像素）的 ImageData */
export async function cropFrameToRegion(dataURL: string, regionPhysical: Rect): Promise<ImageData> {
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image()
    el.onload = (): void => resolve(el)
    el.onerror = (): void => reject(new Error('帧图片加载失败'))
    el.src = dataURL
  })
  const w = Math.max(1, Math.round(regionPhysical.width))
  const h = Math.max(1, Math.round(regionPhysical.height))
  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建裁剪画布')
  ctx.drawImage(img, Math.round(regionPhysical.x), Math.round(regionPhysical.y), w, h, 0, 0, w, h)
  return ctx.getImageData(0, 0, w, h)
}

export class StitchEngine {
  private frames: StitchFrame[] = []

  get frameCount(): number {
    return this.frames.length
  }

  reset(): void {
    this.frames = []
  }

  /**
   * 追加一帧（选区 ImageData）。
   * @returns 'added' 正常追加 | 'duplicate' 与上一帧完全重复（已忽略）
   */
  appendFrame(frame: ImageData): 'added' | 'duplicate' {
    const rowHashes = computeRowHashes(frame)
    const last = this.frames[this.frames.length - 1]
    if (last) {
      const overlap = findOverlapRows(last.rowHashes, rowHashes)
      if (overlap === frame.height && frame.height === last.data.height) {
        return 'duplicate'
      }
    }
    this.frames.push({ data: frame, rowHashes })
    return 'added'
  }

  /** 相邻帧重叠检测（对外暴露，供调试/复用） */
  findOverlap(prev: ImageData, next: ImageData): number {
    return findOverlapRows(computeRowHashes(prev), computeRowHashes(next))
  }

  /** 拼接导出长图 PNG dataURL（物理像素） */
  exportLong(): string {
    if (this.frames.length === 0) {
      throw new Error('尚未捕获任何帧')
    }
    const width = this.frames[0].data.width

    // 逐对计算重叠，得到每帧的粘贴 y 偏移
    const offsets: number[] = [0]
    let totalHeight = this.frames[0].data.height
    for (let i = 1; i < this.frames.length; i++) {
      const prev = this.frames[i - 1]
      const cur = this.frames[i]
      const overlap = findOverlapRows(prev.rowHashes, cur.rowHashes)
      const y = offsets[i - 1] + prev.data.height - overlap
      offsets.push(y)
      totalHeight = Math.max(totalHeight, y + cur.data.height)
    }

    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = totalHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建拼接画布')
    for (let i = 0; i < this.frames.length; i++) {
      ctx.putImageData(this.frames[i].data, 0, offsets[i])
    }
    return canvas.toDataURL('image/png')
  }
}
