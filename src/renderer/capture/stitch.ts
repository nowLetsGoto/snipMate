/**
 * 滚动长截图拼接引擎。
 *
 * 自动采集不能依赖逐行像素完全相等：光标、文本抗锯齿、视频和固定导航栏都会
 * 让严格哈希失效。这里保留行哈希作为调试/单测 API，实际追加使用稀疏像素采样、
 * 顶部固定区域规避和容错评分寻找相邻帧重叠。
 */
import type { Rect } from '@shared/types'

const MIN_OVERLAP_ROWS = 12
const MIN_OVERLAP_RATIO = 0.16
const SAMPLE_STEP = 4
const COLUMN_SAMPLES = 48
const PROFILE_COLUMNS = 48
const PROFILE_ROW_STEP = 3
const MIN_SCROLL_ROWS = 6
const MAX_ALIGNMENT_SCORE = 18
const MIN_ALIGNMENT_COVERAGE = 0.68
const MIN_FEATURE_TEXTURE = 1.5
const MATCHED_FEATURE_DIFFERENCE = 12
const MIN_BOTTOM_FIXED_ROWS = 3
const MAX_BOTTOM_FIXED_RATIO = 0.25
const MAX_BOTTOM_FIXED_ROW_DIFFERENCE = 2.5

export type AppendFrameResult = 'added' | 'duplicate' | 'no-overlap' | 'reverse'

export interface ScrollAlignment {
  overlap: number
  delta: number
  direction: 'forward' | 'reverse'
  score: number
  coverage: number
  /** 相邻帧中保持在同一屏幕位置的顶部固定区域。 */
  topFixedRows: number
  /** 相邻帧中保持在同一屏幕位置的底部固定区域。 */
  bottomFixedRows: number
}

interface StitchStrip {
  data: ImageData
  sourceTop: number
  sourceBottom: number
  documentTop: number
}

interface CapturedViewport {
  data: ImageData
  /** 视口中第一个可滚动内容像素在长内容坐标中的位置。 */
  documentTop: number
}

/** FNV-1a 风格逐行哈希（按步长采样 RGBA）。 */
export function computeRowHashes(img: ImageData): Uint32Array {
  const { width, height, data } = img
  const hashes = new Uint32Array(height)
  for (let y = 0; y < height; y++) {
    let hash = 0x811c9dc5
    const rowStart = y * width * 4
    for (let x = 0; x < width; x += SAMPLE_STEP) {
      const i = rowStart + x * 4
      const px = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]
      hash ^= px
      hash = Math.imul(hash, 0x01000193)
    }
    hashes[y] = hash >>> 0
  }
  return hashes
}

/** 严格行哈希重叠检测，保留给诊断和确定性测试使用。 */
export function findOverlapRows(
  prevHashes: Uint32Array,
  nextHashes: Uint32Array
): number {
  return findStrictOverlapCandidates(prevHashes, nextHashes)[0] ?? 0
}

function findStrictOverlapCandidates(
  prevHashes: Uint32Array,
  nextHashes: Uint32Array
): number[] {
  const maxK = Math.min(prevHashes.length, nextHashes.length)
  const matches: number[] = []
  for (let k = maxK; k >= MIN_OVERLAP_ROWS; k--) {
    let match = true
    const prevStart = prevHashes.length - k
    for (let r = 0; r < k; r++) {
      if (prevHashes[prevStart + r] !== nextHashes[r]) {
        match = false
        break
      }
    }
    if (match) matches.push(k)
  }
  return matches
}

function minimumAlignmentRows(height: number): number {
  return Math.max(
    MIN_OVERLAP_ROWS,
    Math.min(height - MIN_SCROLL_ROWS, Math.round(height * MIN_OVERLAP_RATIO))
  )
}

function pixelLuma(data: Uint8ClampedArray, index: number): number {
  return data[index] * 0.299 + data[index + 1] * 0.587 + data[index + 2] * 0.114
}

function rowDifference(prev: ImageData, prevY: number, next: ImageData, nextY: number): number {
  const width = Math.min(prev.width, next.width)
  const step = Math.max(1, Math.floor(width / COLUMN_SAMPLES))
  let difference = 0
  let channels = 0
  for (let x = Math.floor(step / 2); x < width; x += step) {
    const prevIndex = (prevY * prev.width + x) * 4
    const nextIndex = (nextY * next.width + x) * 4
    difference += Math.abs(prev.data[prevIndex] - next.data[nextIndex])
    difference += Math.abs(prev.data[prevIndex + 1] - next.data[nextIndex + 1])
    difference += Math.abs(prev.data[prevIndex + 2] - next.data[nextIndex + 2])
    channels += 3
  }
  return channels === 0 ? 255 : difference / channels
}

/**
 * 检测相邻帧中保持在视口底部原位的连续区域（状态栏、横向滚动条、固定页脚等）。
 * 该区域不能随每一帧重复追加，否则会在长图中形成横带并遮断正文。
 */
export function findBottomFixedRows(prev: ImageData, next: ImageData): number {
  if (prev.width !== next.width || prev.height !== next.height) return 0
  const maxRows = Math.min(
    Math.floor(prev.height * MAX_BOTTOM_FIXED_RATIO),
    Math.max(0, prev.height - MIN_OVERLAP_ROWS)
  )
  let rows = 0
  for (let offset = 1; offset <= maxRows; offset++) {
    const y = prev.height - offset
    if (rowDifference(prev, y, next, y) > MAX_BOTTOM_FIXED_ROW_DIFFERENCE) break
    rows++
  }
  return rows >= MIN_BOTTOM_FIXED_ROWS ? rows : 0
}

/** 检测保持在视口顶部原位的连续固定区域（导航栏、表头等）。 */
export function findTopFixedRows(prev: ImageData, next: ImageData): number {
  if (prev.width !== next.width || prev.height !== next.height) return 0
  const maxRows = Math.min(
    Math.floor(prev.height * MAX_BOTTOM_FIXED_RATIO),
    Math.max(0, prev.height - MIN_OVERLAP_ROWS)
  )
  let rows = 0
  for (let y = 0; y < maxRows; y++) {
    if (rowDifference(prev, y, next, y) > MAX_BOTTOM_FIXED_ROW_DIFFERENCE) break
    rows++
  }
  return rows >= MIN_BOTTOM_FIXED_ROWS ? rows : 0
}

interface FrameProfile {
  values: Float32Array
  texture: Float32Array
  energy: Float32Array
  columns: number
}

type ProfilePair = [FrameProfile, FrameProfile]

/**
 * 将一帧压缩成亮度块和局部纹理。代码编辑器的大面积纯色背景纹理为 0，
 * 文字、边缘和语法颜色才参与后续对齐，避免背景主导匹配结果。
 */
function buildProfile(frame: ImageData): FrameProfile {
  const columns = Math.min(PROFILE_COLUMNS, Math.max(1, frame.width))
  const values = new Float32Array(frame.height * columns)
  const texture = new Float32Array(frame.height * columns)
  const energy = new Float32Array(frame.height)
  for (let y = 0; y < frame.height; y++) {
    for (let column = 0; column < columns; column++) {
      const startX = Math.floor((column * frame.width) / columns)
      const endX = Math.max(startX + 1, Math.floor(((column + 1) * frame.width) / columns))
      const step = Math.max(1, Math.floor((endX - startX) / 4))
      let total = 0
      let samples = 0
      for (let x = startX; x < endX; x += step) {
        total += pixelLuma(frame.data, (y * frame.width + x) * 4)
        samples++
      }
      values[y * columns + column] = samples === 0 ? 0 : total / samples
    }
  }

  for (let y = 0; y < frame.height; y++) {
    let rowEnergy = 0
    for (let column = 0; column < columns; column++) {
      const index = y * columns + column
      const value = values[index]
      const left = column > 0 ? Math.abs(value - values[index - 1]) : 0
      const right = column + 1 < columns ? Math.abs(value - values[index + 1]) : 0
      const above = y > 0 ? Math.abs(value - values[index - columns]) : 0
      const below = y + 1 < frame.height ? Math.abs(value - values[index + columns]) : 0
      const localTexture = Math.max(left, right, above, below)
      texture[index] = localTexture
      rowEnergy += localTexture
    }
    energy[y] = rowEnergy / columns
  }
  return { values, texture, energy, columns }
}

function alignmentScore(
  prevFrame: ImageData,
  nextFrame: ImageData,
  prev: FrameProfile,
  next: FrameProfile,
  overlap: number,
  direction: 'forward' | 'reverse',
  topFixedRows: number,
  bottomFixedRows: number
): { score: number; coverage: number; information: number } {
  const prevHeight = prev.values.length / prev.columns - topFixedRows - bottomFixedRows
  const nextHeight = next.values.length / next.columns - topFixedRows - bottomFixedRows
  const prevStart = topFixedRows + (direction === 'forward' ? prevHeight - overlap : 0)
  const nextStart = topFixedRows + (direction === 'forward' ? 0 : nextHeight - overlap)
  // 顶部固定导航通常不随正文移动；反向匹配则对称忽略下一帧底部固定区域。
  const edge =
    topFixedRows > 0
      ? 0
      : Math.min(Math.round(nextHeight * 0.09), Math.floor(overlap / 4))
  const first = nextStart + edge
  const last = nextStart + overlap
  const stride = Math.max(1, PROFILE_ROW_STEP)
  let weightedError = 0
  let totalWeight = 0
  let matchedWeight = 0
  let rawWeightedError = 0
  let rawTotalWeight = 0
  let rawMatchedWeight = 0
  let sampledRows = 0
  let information = 0

  for (let nextY = first; nextY < last; nextY += stride) {
    const relative = nextY - nextStart
    const prevY = direction === 'forward' ? prevStart + relative : prevStart + relative
    if (prevY < 0 || prevY >= prev.values.length / prev.columns) continue
    const prevOffset = prevY * prev.columns
    const nextOffset = nextY * next.columns
    let rowWeight = 0
    for (let column = 0; column < Math.min(prev.columns, next.columns); column++) {
      const prevIndex = prevOffset + column
      const nextIndex = nextOffset + column
      const localTexture = Math.max(prev.texture[prevIndex], next.texture[nextIndex])
      if (localTexture < MIN_FEATURE_TEXTURE) continue
      const weight = 1 + Math.min(6, localTexture / 10)
      const error = Math.abs(prev.values[prevIndex] - next.values[nextIndex])
      weightedError += error * weight
      totalWeight += weight
      information += weight
      rowWeight += weight
      if (error <= MATCHED_FEATURE_DIFFERENCE) matchedWeight += weight
    }
    if (rowWeight > 0) {
      const rawError = rowDifference(prevFrame, prevY, nextFrame, nextY)
      rawWeightedError += rawError * rowWeight
      rawTotalWeight += rowWeight
      if (rawError <= MATCHED_FEATURE_DIFFERENCE) rawMatchedWeight += rowWeight
    }
    sampledRows++
  }

  const featureScore = totalWeight === 0 ? 255 : weightedError / totalWeight
  const rawScore = rawTotalWeight === 0 ? 255 : rawWeightedError / rawTotalWeight
  const featureCoverage = totalWeight === 0 ? 0 : matchedWeight / totalWeight
  const rawCoverage = rawTotalWeight === 0 ? 0 : rawMatchedWeight / rawTotalWeight
  return {
    score: Math.max(featureScore, rawScore),
    coverage: Math.min(featureCoverage, rawCoverage),
    information: sampledRows === 0 ? 0 : information / sampledRows
  }
}

function betterAlignment(
  candidate: ScrollAlignment,
  current: ScrollAlignment | null,
  preferredDelta: number | null
): boolean {
  if (!current) return true
  const candidatePenalty = preferredDelta === null ? 0 : Math.abs(candidate.delta - preferredDelta) * 0.015
  const currentPenalty = preferredDelta === null ? 0 : Math.abs(current.delta - preferredDelta) * 0.015
  const candidateScore = candidate.score + (1 - candidate.coverage) * 25 + candidatePenalty
  const currentScore = current.score + (1 - current.coverage) * 25 + currentPenalty
  return candidateScore < currentScore - 0.05
}

function findDirectionalAlignment(
  prevFrame: ImageData,
  nextFrame: ImageData,
  prev: FrameProfile,
  next: FrameProfile,
  direction: 'forward' | 'reverse',
  preferredDelta: number | null,
  topFixedRows: number,
  bottomFixedRows: number
): ScrollAlignment | null {
  const prevHeight = prevFrame.height - topFixedRows - bottomFixedRows
  const nextHeight = nextFrame.height - topFixedRows - bottomFixedRows
  const maxOverlap = Math.min(prevHeight, nextHeight)
  const minOverlap = minimumAlignmentRows(maxOverlap)
  if (maxOverlap < minOverlap) return null
  let best: ScrollAlignment | null = null

  for (let overlap = maxOverlap - MIN_SCROLL_ROWS; overlap >= minOverlap; overlap--) {
    const delta = Math.max(0, (direction === 'forward' ? prevHeight : nextHeight) - overlap)
    const measured = alignmentScore(
      prevFrame,
      nextFrame,
      prev,
      next,
      overlap,
      direction,
      topFixedRows,
      bottomFixedRows
    )
    const candidate: ScrollAlignment = {
      overlap,
      delta,
      direction,
      score: measured.score,
      coverage: measured.coverage,
      topFixedRows,
      bottomFixedRows
    }
    if (
      measured.information >= 1 &&
      measured.coverage >= MIN_ALIGNMENT_COVERAGE &&
      measured.score <= MAX_ALIGNMENT_SCORE &&
      betterAlignment(candidate, best, preferredDelta)
    ) {
      best = candidate
    }
  }
  return best
}

/**
 * 容错重叠检测。返回 0 表示没有足够可信的连续内容，不应把该帧硬接到长图。
 */
export function findTolerantOverlapRows(prev: ImageData, next: ImageData): number {
  const match = findScrollAlignment(prev, next)
  return match?.direction === 'forward' ? match.overlap : 0
}

export function findScrollAlignment(
  prev: ImageData,
  next: ImageData,
  preferredDelta: number | null = null
): ScrollAlignment | null {
  if (prev.width !== next.width) return null
  const prevHashes = computeRowHashes(prev)
  const nextHashes = computeRowHashes(next)
  if (
    prev.height === next.height &&
    prevHashes.length === nextHashes.length &&
    prevHashes.every((hash, index) => hash === nextHashes[index])
  ) {
    return {
      overlap: prev.height,
      delta: 0,
      direction: 'forward',
      score: 0,
      coverage: 1,
      topFixedRows: 0,
      bottomFixedRows: 0
    }
  }

  let profiles: ProfilePair | null = null
  const getProfiles = (): ProfilePair => {
    profiles ??= [buildProfile(prev), buildProfile(next)]
    return profiles
  }
  const regular = findScrollAlignmentWithFixedEdges(
    prev,
    next,
    prevHashes,
    nextHashes,
    getProfiles,
    preferredDelta,
    0,
    0
  )
  const topFixedRows = findTopFixedRows(prev, next)
  const bottomFixedRows = findBottomFixedRows(prev, next)
  if (topFixedRows === 0 && bottomFixedRows === 0) return regular
  const withoutFixedEdges = findScrollAlignmentWithFixedEdges(
    prev,
    next,
    prevHashes,
    nextHashes,
    getProfiles,
    preferredDelta,
    topFixedRows,
    bottomFixedRows
  )
  if (!withoutFixedEdges) return regular
  if (!regular) return withoutFixedEdges

  const regularQuality = regular.score + (1 - regular.coverage) * 25
  const fixedQuality = withoutFixedEdges.score + (1 - withoutFixedEdges.coverage) * 25
  // 固定边缘检测要求从视口边界开始连续稳定；在此基础上，去除固定区后的
  // 对齐只要不弱于整帧对齐，就优先使用正文坐标，避免固定栏造成 1px 偏移。
  return fixedQuality <= regularQuality ? withoutFixedEdges : regular
}

function findScrollAlignmentWithFixedEdges(
  prev: ImageData,
  next: ImageData,
  prevHashes: Uint32Array,
  nextHashes: Uint32Array,
  getProfiles: () => ProfilePair,
  preferredDelta: number | null,
  topFixedRows: number,
  bottomFixedRows: number
): ScrollAlignment | null {
  const prevScrollableHeight = prev.height - topFixedRows - bottomFixedRows
  const nextScrollableHeight = next.height - topFixedRows - bottomFixedRows
  const minOverlap = minimumAlignmentRows(
    Math.min(prevScrollableHeight, nextScrollableHeight)
  )
  // 静态页面的连续正文通常可以得到严格行匹配。优先使用它，避免低分辨率
  // profile 在纯色/重复列表中把相似区域误认为滚动位移。
  const prevContentHashes = prevHashes.slice(topFixedRows, prev.height - bottomFixedRows)
  const nextContentHashes = nextHashes.slice(topFixedRows, next.height - bottomFixedRows)
  const strictForward = findStrictOverlapCandidates(
    prevContentHashes,
    nextContentHashes
  )
  const strictReverse = findStrictOverlapCandidates(
    nextContentHashes,
    prevContentHashes
  )
  const strictMatches: ScrollAlignment[] = []
  const addStrictMatch = (
    candidates: number[],
    direction: 'forward' | 'reverse'
  ): void => {
    const overlap = candidates[0] ?? 0
    if (
      candidates.length === 1 &&
      overlap >= minOverlap &&
      overlap < Math.min(prevScrollableHeight, nextScrollableHeight)
    ) {
      strictMatches.push({
        overlap,
        delta: Math.max(0, prevScrollableHeight - overlap),
        direction,
        score: 0,
        coverage: 1,
        topFixedRows,
        bottomFixedRows
      })
    }
  }
  addStrictMatch(strictForward, 'forward')
  addStrictMatch(strictReverse, 'reverse')
  if (strictMatches.length === 1) return strictMatches[0]
  if (strictMatches.length === 2 && preferredDelta !== null) {
    return strictMatches.reduce((best, candidate) =>
      Math.abs(candidate.delta - preferredDelta) < Math.abs(best.delta - preferredDelta)
        ? candidate
        : best
    )
  }
  const [prevProfile, nextProfile] = getProfiles()
  const forward = findDirectionalAlignment(
    prev,
    next,
    prevProfile,
    nextProfile,
    'forward',
    preferredDelta,
    topFixedRows,
    bottomFixedRows
  )
  const reverse = findDirectionalAlignment(
    prev,
    next,
    prevProfile,
    nextProfile,
    'reverse',
    preferredDelta,
    topFixedRows,
    bottomFixedRows
  )
  if (!reverse) return forward
  if (!forward) return reverse
  const forwardQuality = forward.score + (1 - forward.coverage) * 25
  const reverseQuality = reverse.score + (1 - reverse.coverage) * 25
  return reverseQuality + 1 < forwardQuality ? reverse : forward
}

/** 从全屏帧 dataURL 裁出选区（物理像素）的 ImageData。 */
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
  /** 按真实长内容坐标排序的未重叠条带。 */
  private strips: StitchStrip[] = []
  private fixedTop: StitchStrip | null = null
  private fixedBottom: StitchStrip | null = null
  private lastCaptured: CapturedViewport | null = null
  private lastDelta: number | null = null
  private acceptedFrames = 0
  private width = 0
  private contentTop = 0
  private contentBottom = 0
  private topFixedRows = 0
  private bottomFixedRows = 0
  private fixedEdgesConfigured = false

  get frameCount(): number {
    return this.acceptedFrames
  }

  get outputWidth(): number {
    return this.width
  }

  get outputHeight(): number {
    const fixedTopHeight = this.fixedTop
      ? this.fixedTop.sourceBottom - this.fixedTop.sourceTop
      : 0
    const contentHeight = this.strips.reduce(
      (height, strip) => height + strip.sourceBottom - strip.sourceTop,
      0
    )
    const fixedBottomHeight = this.fixedBottom
      ? this.fixedBottom.sourceBottom - this.fixedBottom.sourceTop
      : 0
    return fixedTopHeight + contentHeight + fixedBottomHeight
  }

  reset(): void {
    this.strips = []
    this.fixedTop = null
    this.fixedBottom = null
    this.lastCaptured = null
    this.lastDelta = null
    this.acceptedFrames = 0
    this.width = 0
    this.contentTop = 0
    this.contentBottom = 0
    this.topFixedRows = 0
    this.bottomFixedRows = 0
    this.fixedEdgesConfigured = false
  }

  private configureFixedEdges(match: ScrollAlignment, initialFrame: ImageData): void {
    if (this.fixedEdgesConfigured) return
    this.fixedEdgesConfigured = true
    const top = Math.max(0, Math.min(match.topFixedRows, initialFrame.height - 1))
    const bottom = Math.max(
      0,
      Math.min(match.bottomFixedRows, initialFrame.height - top - 1)
    )
    this.topFixedRows = top
    this.bottomFixedRows = bottom

    const initial = this.strips[0]
    if (!initial) return
    initial.sourceTop = top
    initial.sourceBottom = initialFrame.height - bottom
    initial.documentTop = 0
    this.contentTop = 0
    this.contentBottom = initial.sourceBottom - initial.sourceTop
    if (top > 0) {
      this.fixedTop = {
        data: initialFrame,
        sourceTop: 0,
        sourceBottom: top,
        documentTop: Number.NEGATIVE_INFINITY
      }
    }
    if (bottom > 0) {
      this.fixedBottom = {
        data: initialFrame,
        sourceTop: initialFrame.height - bottom,
        sourceBottom: initialFrame.height,
        documentTop: Number.POSITIVE_INFINITY
      }
    }
  }

  appendFrame(frame: ImageData): AppendFrameResult {
    const last = this.lastCaptured
    if (!last) {
      this.width = frame.width
      this.strips = [{ data: frame, sourceTop: 0, sourceBottom: frame.height, documentTop: 0 }]
      this.lastCaptured = { data: frame, documentTop: 0 }
      this.contentTop = 0
      this.contentBottom = frame.height
      this.acceptedFrames = 1
      return 'added'
    }
    const match = findScrollAlignment(last.data, frame, this.lastDelta)
    if (!match) return 'no-overlap'
    if (match.delta === 0) {
      this.lastCaptured = { data: frame, documentTop: last.documentTop }
      return 'duplicate'
    }

    this.configureFixedEdges(match, last.data)
    const contentSourceTop = this.topFixedRows
    const contentSourceBottom = frame.height - this.bottomFixedRows
    const contentHeight = contentSourceBottom - contentSourceTop
    if (contentHeight <= 0) return 'no-overlap'

    const nextDocumentTop =
      last.documentTop + (match.direction === 'forward' ? match.delta : -match.delta)
    const visibleTop = nextDocumentTop
    const visibleBottom = nextDocumentTop + contentHeight
    let addedTop = false
    let addedBottom = false

    if (visibleTop < this.contentTop) {
      const uncoveredBottom = Math.min(visibleBottom, this.contentTop)
      if (uncoveredBottom > visibleTop) {
        this.strips.unshift({
          data: frame,
          sourceTop: contentSourceTop,
          sourceBottom: contentSourceTop + (uncoveredBottom - visibleTop),
          documentTop: visibleTop
        })
        this.contentTop = visibleTop
        addedTop = true
      }
    }

    if (visibleBottom > this.contentBottom) {
      const uncoveredTop = Math.max(visibleTop, this.contentBottom)
      if (visibleBottom > uncoveredTop) {
        this.strips.push({
          data: frame,
          sourceTop: contentSourceTop + (uncoveredTop - visibleTop),
          sourceBottom: contentSourceBottom,
          documentTop: uncoveredTop
        })
        this.contentBottom = visibleBottom
        addedBottom = true
      }
    }

    if (addedTop && this.topFixedRows > 0) {
      this.fixedTop = {
        data: frame,
        sourceTop: 0,
        sourceBottom: this.topFixedRows,
        documentTop: Number.NEGATIVE_INFINITY
      }
    }
    if (addedBottom && this.bottomFixedRows > 0) {
      this.fixedBottom = {
        data: frame,
        sourceTop: contentSourceBottom,
        sourceBottom: frame.height,
        documentTop: Number.POSITIVE_INFINITY
      }
    }

    this.lastCaptured = { data: frame, documentTop: nextDocumentTop }
    this.lastDelta = match.delta
    if (!addedTop && !addedBottom) return 'duplicate'
    this.acceptedFrames++
    return 'added'
  }

  findOverlap(prev: ImageData, next: ImageData): number {
    return findTolerantOverlapRows(prev, next)
  }

  /** 将完整长图绘制到指定 Canvas；用于实时预览，避免反复 PNG 编码。 */
  renderToCanvas(canvas: HTMLCanvasElement): void {
    if (this.strips.length === 0) throw new Error('尚未捕获任何帧')
    canvas.width = this.outputWidth
    canvas.height = this.outputHeight
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('无法创建拼接画布')

    let outputBottom = 0
    const ordered = [
      ...(this.fixedTop ? [this.fixedTop] : []),
      ...[...this.strips].sort((a, b) => a.documentTop - b.documentTop),
      ...(this.fixedBottom ? [this.fixedBottom] : [])
    ]
    ordered.forEach((strip) => {
      const rows = strip.sourceBottom - strip.sourceTop
      if (rows <= 0) return
      if (strip.sourceTop === 0 && rows === strip.data.height) {
        ctx.putImageData(strip.data, 0, outputBottom)
        outputBottom += rows
        return
      }
      // dirty rectangle 的目标位置为 (dx + dirtyX, dy + dirtyY)。将 dy
      // 减去 sourceTop，确保有效条带严格从 outputBottom 写到画布最后一行。
      ctx.putImageData(
        strip.data,
        0,
        outputBottom - strip.sourceTop,
        0,
        strip.sourceTop,
        strip.data.width,
        rows
      )
      outputBottom += rows
    })
  }

  exportLong(): string {
    if (this.strips.length === 0) throw new Error('尚未捕获任何帧')
    const canvas = document.createElement('canvas')
    this.renderToCanvas(canvas)
    return canvas.toDataURL('image/png')
  }
}
