/**
 * 滚动长截图拼接引擎。三条核心原则：
 * 1. 像素证据高于一切先验：滚轮步长只用于多候选歧义仲裁，绝不否决
 *    逐像素证明的真实位移（平滑滚动动画未收敛时实际位移常小于步长）。
 * 2. 固定栏（导航/输入栏）不参与滚动坐标系：检测容忍光标等稀疏动态像素，
 *    配置逐帧对跟随，漏检后确认时追溯修复已追加条带，不产生横带也不丢行。
 * 3. 无可信重叠绝不硬拼：返回 no-overlap 由上层暂停/恢复探测，保证长图
 *    内容完整、不重复、不断层。
 *
 * 自动采集不能依赖逐行像素完全相等：光标、文本抗锯齿、视频都会让严格哈希
 * 失效。行哈希保留作快速通道与调试/单测 API，容错通道用亮度 profile 评分。
 */
import type { Rect } from '@shared/types'

const MIN_OVERLAP_ROWS = 12
const MIN_OVERLAP_RATIO = 0.16
// 严格行匹配必须覆盖每个像素：稀疏采样会漏掉窄文字/标记，
// 从而把不同消息卡片误判为整屏静止或把正文当成固定栏。
const SAMPLE_STEP = 1
const COLUMN_SAMPLES = 48
const PROFILE_COLUMNS = 48
const PROFILE_ROW_STEP = 3
const MIN_SCROLL_ROWS = 6
const MAX_ALIGNMENT_SCORE = 18
const MIN_ALIGNMENT_COVERAGE = 0.68
// 容错通道允许 1px 起的微小位移（慢滑不应暂停）；但小于 MIN_SCROLL_ROWS
// 的候选与噪声难区分，必须近乎完美的像素证据才采纳。
const TINY_DELTA_SCORE_LIMIT = MAX_ALIGNMENT_SCORE / 2
const TINY_DELTA_COVERAGE_LIMIT = 0.92
const MIN_FEATURE_TEXTURE = 1.5
const MATCHED_FEATURE_DIFFERENCE = 12
const MIN_BOTTOM_FIXED_ROWS = 3
const MAX_BOTTOM_FIXED_RATIO = 0.25
const MAX_BOTTOM_FIXED_ROW_DIFFERENCE = 2.5
const MAX_FIXED_PIXEL_DIFFERENCE = 12
const FIXED_EDGE_CONTRAST = 14
// 固定栏里允许少量“离群像素”（闪烁光标、未读徽标）；但整片区域都在缓慢
// 变化（滚动条、进度条）时软匹配行占比过高，不能误认为固定栏。
const FIXED_OUTLIER_PIXEL_RATIO = 0.01
const MAX_SOFT_FIXED_ROW_RATIO = 0.2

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

/**
 * 标记“有内容”的行：与页面主背景色明显不同的像素才算文字/图标。
 * 纯白或纯背景色行不能单独证明滚动位移，否则会把接缝切进文字行。
 */
function buildRowInkMask(frame: ImageData): Uint8Array {
  const { width, height, data } = frame
  const sampleStep = Math.max(1, Math.floor(width / 800))
  const backgroundCounts = new Map<number, number>()
  for (let y = 0; y < height; y += sampleStep * 4) {
    for (let x = 0; x < width; x += sampleStep * 4) {
      const index = (y * width + x) * 4
      const key = (data[index] << 16) | (data[index + 1] << 8) | data[index + 2]
      backgroundCounts.set(key, (backgroundCounts.get(key) ?? 0) + 1)
    }
  }
  let background = 0xffffff
  let backgroundCount = -1
  for (const [key, count] of backgroundCounts) {
    if (count > backgroundCount) {
      background = key
      backgroundCount = count
    }
  }
  const bgR = (background >> 16) & 0xff
  const bgG = (background >> 8) & 0xff
  const bgB = background & 0xff

  const mask = new Uint8Array(height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x += sampleStep) {
      const index = (y * width + x) * 4
      const difference =
        Math.abs(data[index] - bgR) +
        Math.abs(data[index + 1] - bgG) +
        Math.abs(data[index + 2] - bgB)
      if (difference > 30) {
        mask[y] = 1
        break
      }
    }
  }
  return mask
}

function strictMatchHasEvidence(
  prevInk: Uint8Array,
  nextInk: Uint8Array,
  prevStart: number,
  nextStart: number,
  overlap: number
): boolean {
  let informativeRows = 0
  for (let row = 0; row < overlap; row++) {
    if (prevInk[prevStart + row] || nextInk[nextStart + row]) informativeRows++
  }
  return informativeRows >= Math.max(1, Math.min(4, Math.round(overlap * 0.1)))
}

function withinPreferredDelta(delta: number, preferredDeltas: number[]): boolean {
  if (preferredDeltas.length === 0) return true
  return distanceToPreferred(delta, preferredDeltas) <= Math.max(12, Math.min(...preferredDeltas) * 0.3)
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

/** 固定边缘行匹配分级：exact=全部像素静止；soft=仅少量离群像素；none=随内容移动。 */
type FixedRowMatch = 'exact' | 'soft' | 'none'

/**
 * 固定边缘是屏幕位置未动的像素，不可用全行平均稀释掉窄消息。
 * 输入栏里的闪烁光标/徽标只占几个像素，允许它们作为离群点存在，
 * 否则一个光标就能让整条固定栏漏检，进而被反复盖进长图遮挡正文。
 */
function classifyFixedRow(prev: ImageData, next: ImageData, y: number): FixedRowMatch {
  const outlierBudget = Math.max(4, Math.floor(prev.width * FIXED_OUTLIER_PIXEL_RATIO))
  let outliers = 0
  let difference = 0
  let inlierChannels = 0
  for (let x = 0; x < prev.width; x++) {
    const i = (y * prev.width + x) * 4
    let pixelOutlier = false
    for (let channel = 0; channel < 3; channel++) {
      const delta = Math.abs(prev.data[i + channel] - next.data[i + channel])
      if (delta > MAX_FIXED_PIXEL_DIFFERENCE) pixelOutlier = true
      else {
        difference += delta
        inlierChannels++
      }
    }
    if (pixelOutlier && ++outliers > outlierBudget) return 'none'
  }
  if (inlierChannels === 0) return 'none'
  if (difference / inlierChannels > MAX_BOTTOM_FIXED_ROW_DIFFERENCE) return 'none'
  return outliers === 0 ? 'exact' : 'soft'
}

/**
 * 大片纯色留白在相邻帧也可能完全相同，但它并非固定工具栏。
 * 只在区域本身有图标/线条，或整条横向边界有足够色彩对比时才裁掉固定边缘。
 */
function hasFixedEdgeEvidence(frame: ImageData, first: number, last: number): boolean {
  const { width, height, data } = frame
  const step = Math.max(1, Math.floor(width / 96))
  let internalEdges = 0
  for (let y = first; y < last; y += 2) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4
      const right = (y * width + Math.min(x + step, width - 1)) * 4
      const below = (Math.min(y + 1, last - 1) * width + x) * 4
      if (
        Math.abs(pixelLuma(data, i) - pixelLuma(data, right)) > FIXED_EDGE_CONTRAST ||
        Math.abs(pixelLuma(data, i) - pixelLuma(data, below)) > FIXED_EDGE_CONTRAST
      ) {
        if (++internalEdges >= 3) return true
      }
    }
  }

  const boundary = first === 0 ? last : first - 1
  const inner = first === 0 ? last - 1 : first
  if (boundary < 0 || boundary >= height || inner < 0 || inner >= height) return false
  let contrastColumns = 0
  let sampledColumns = 0
  for (let x = 0; x < width; x += step) {
    const outside = (boundary * width + x) * 4
    const inside = (inner * width + x) * 4
    if (Math.abs(pixelLuma(data, outside) - pixelLuma(data, inside)) > FIXED_EDGE_CONTRAST) {
      contrastColumns++
    }
    sampledColumns++
  }
  return contrastColumns >= sampledColumns / 3
}

/**
 * 从视口顶/底边缘向内扫描连续固定区域（导航栏、表头、输入栏、状态栏）。
 * 该区域不能随每一帧重复追加，否则会在长图中形成横带并遮断正文。
 * 只在区域本身有图标/线条证据时才裁掉，避免把大片纯色留白误判为固定栏。
 */
function findFixedEdgeRows(prev: ImageData, next: ImageData, edge: 'top' | 'bottom'): number {
  if (prev.width !== next.width || prev.height !== next.height) return 0
  const maxRows = Math.min(
    Math.floor(prev.height * MAX_BOTTOM_FIXED_RATIO),
    Math.max(0, prev.height - MIN_OVERLAP_ROWS)
  )
  let rows = 0
  let softRows = 0
  for (let offset = 0; offset < maxRows; offset++) {
    const y = edge === 'top' ? offset : prev.height - 1 - offset
    const match = classifyFixedRow(prev, next, y)
    if (match === 'none') break
    rows++
    if (match === 'soft') softRows++
  }
  if (rows < MIN_BOTTOM_FIXED_ROWS) return 0
  if (softRows > Math.max(1, Math.floor(rows * MAX_SOFT_FIXED_ROW_RATIO))) return 0
  const first = edge === 'top' ? 0 : prev.height - rows
  const last = edge === 'top' ? rows : prev.height
  return hasFixedEdgeEvidence(prev, first, last) ? rows : 0
}

/** 检测相邻帧中保持在视口底部原位的连续区域（状态栏、输入栏、固定页脚等）。 */
export function findBottomFixedRows(prev: ImageData, next: ImageData): number {
  return findFixedEdgeRows(prev, next, 'bottom')
}

/** 检测保持在视口顶部原位的连续固定区域（导航栏、表头等）。 */
export function findTopFixedRows(prev: ImageData, next: ImageData): number {
  return findFixedEdgeRows(prev, next, 'top')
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

/** 自动滚轮的步长在 DIP/物理像素之间可能存在 Retina 比例歧义。 */
function normalizedPreferredDeltas(
  primary: number | null,
  alternate: number | null
): number[] {
  return [
    ...new Set(
      [primary, alternate]
        .filter((value): value is number => value !== null && Number.isFinite(value) && value > 0)
        .map((value) => Math.round(value))
    )
  ]
}

function distanceToPreferred(delta: number, preferredDeltas: number[]): number {
  if (preferredDeltas.length === 0) return 0
  return Math.min(...preferredDeltas.map((preferred) => Math.abs(delta - preferred)))
}

/** 排序时优先相信物理像素步长；DIP 步长仅在主候选不存在时作为备选。 */
function preferredRankScore(delta: number, preferredDeltas: number[]): number {
  if (preferredDeltas.length === 0) return 0
  const primaryDistance = Math.abs(delta - preferredDeltas[0])
  return primaryDistance * 1000 + distanceToPreferred(delta, preferredDeltas)
}

function betterAlignment(
  candidate: ScrollAlignment,
  current: ScrollAlignment | null,
  preferredDeltas: number[],
  preferMinimalDelta = false
): boolean {
  if (!current) return true
  // 恢复探测假设用户正在滚回断点附近：位移越小越可信；
  // 正常模式则优先相信物理像素步长先验。
  const penaltyOf = (alignment: ScrollAlignment): number => {
    if (preferMinimalDelta) return alignment.delta * 0.015
    if (preferredDeltas.length === 0) return 0
    return Math.abs(alignment.delta - preferredDeltas[0]) * 0.015
  }
  const candidateScore = candidate.score + (1 - candidate.coverage) * 25 + penaltyOf(candidate)
  const currentScore = current.score + (1 - current.coverage) * 25 + penaltyOf(current)
  return candidateScore < currentScore - 0.05
}

function findDirectionalAlignment(
  prevFrame: ImageData,
  nextFrame: ImageData,
  prev: FrameProfile,
  next: FrameProfile,
  direction: 'forward' | 'reverse',
  preferredDeltas: number[],
  topFixedRows: number,
  bottomFixedRows: number,
  preferMinimalDelta = false
): ScrollAlignment | null {
  const prevHeight = prevFrame.height - topFixedRows - bottomFixedRows
  const nextHeight = nextFrame.height - topFixedRows - bottomFixedRows
  const maxOverlap = Math.min(prevHeight, nextHeight)
  const minOverlap = minimumAlignmentRows(maxOverlap)
  if (maxOverlap < minOverlap) return null
  let best: ScrollAlignment | null = null

  for (let overlap = maxOverlap - 1; overlap >= minOverlap; overlap--) {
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
    // 滚轮步长先验只用于歧义仲裁，不做硬否决：平滑滚动动画未收敛时
    // 真实位移常小于步长，硬否决会把接缝推向容差内的错误候选。
    // 容差外候选与微小位移候选都必须像素证据近乎完美才允许采纳。
    const withinPrior = withinPreferredDelta(delta, preferredDeltas)
    const strictEvidence = !withinPrior || delta < MIN_SCROLL_ROWS
    const scoreLimit = strictEvidence ? TINY_DELTA_SCORE_LIMIT : MAX_ALIGNMENT_SCORE
    const coverageLimit = strictEvidence ? TINY_DELTA_COVERAGE_LIMIT : MIN_ALIGNMENT_COVERAGE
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
      measured.coverage >= coverageLimit &&
      measured.score <= scoreLimit &&
      betterAlignment(candidate, best, preferredDeltas, preferMinimalDelta)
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
  preferredDelta: number | null = null,
  alternateDelta: number | null = null,
  preferredDirection: 'forward' | 'reverse' | null = null,
  preferMinimalDelta = false
): ScrollAlignment | null {
  const preferredDeltas = normalizedPreferredDeltas(preferredDelta, alternateDelta)
  if (prev.width !== next.width) return null
  if (prev.height !== next.height || prev.height < MIN_OVERLAP_ROWS + MIN_SCROLL_ROWS) return null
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
    preferredDeltas,
    preferredDirection,
    0,
    0,
    preferMinimalDelta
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
    preferredDeltas,
    preferredDirection,
    topFixedRows,
    bottomFixedRows,
    preferMinimalDelta
  )
  if (!withoutFixedEdges) return regular
  if (!regular) return withoutFixedEdges

  // 固定边缘逐像素静止且有布局证据：它不属于滚动坐标系，必须优先按
  // 可滚动正文对齐。带固定栏的页面若拿整帧分数直接比，固定栏的低误差
  // 会稀释正文接缝错位，使固定栏在长图里每隔一帧重复遮住消息。
  return withoutFixedEdges
}

function findScrollAlignmentWithFixedEdges(
  prev: ImageData,
  next: ImageData,
  prevHashes: Uint32Array,
  nextHashes: Uint32Array,
  getProfiles: () => ProfilePair,
  preferredDeltas: number[],
  preferredDirection: 'forward' | 'reverse' | null,
  topFixedRows: number,
  bottomFixedRows: number,
  preferMinimalDelta = false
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
  let inkMasks: [Uint8Array, Uint8Array] | null = null
  const getInkMasks = (): [Uint8Array, Uint8Array] => {
    inkMasks ??= [buildRowInkMask(prev), buildRowInkMask(next)]
    return inkMasks
  }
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
    for (const overlap of candidates) {
      if (overlap < minOverlap || overlap >= Math.min(prevScrollableHeight, nextScrollableHeight)) continue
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
  if (strictMatches.length === 1) {
    const only = strictMatches[0]
    const [prevInk, nextInk] = getInkMasks()
    const prevStart =
      topFixedRows + (only.direction === 'forward' ? prevScrollableHeight - only.overlap : 0)
    const nextStart =
      topFixedRows + (only.direction === 'forward' ? 0 : nextScrollableHeight - only.overlap)
    const hasEvidence = strictMatchHasEvidence(
      prevInk,
      nextInk,
      prevStart,
      nextStart,
      only.overlap
    )
    // 纯空白行形成的唯一候选没有内容证据；手动模式必须暂停，
    // 自动模式则继续用已知滚轮步长尝试容错对齐。
    if (!hasEvidence && preferredDeltas.length === 0) return null
    // 唯一严格候选是逐像素级别的位移证明：只要有内容证据就直接采纳。
    // 步长先验仅在多候选时用于歧义仲裁，不能否决真实位移。
    if (hasEvidence) return only
  }
  if (strictMatches.length > 1) {
    // 恢复探测：用户正滚回断点附近，真实位移必小。重复模板产生多个
    // 像素级候选时取最小位移，避免缺方向证据而永久暂停。
    if (preferMinimalDelta) {
      const ranked = [...strictMatches].sort((a, b) => a.delta - b.delta)
      const runnerUp = ranked[1]
      if (!runnerUp || runnerUp.delta - ranked[0].delta > Math.max(4, ranked[0].delta * 0.5)) {
        return ranked[0]
      }
    }
    // 完全重复的消息/卡片可能在 24、48、72px 等多个位置同分；同一组画面
    // 也可能同时匹配“向下”和“向上”两个方向。没有滚轮方向证据时，
    // 绝不能猜方向并把内容重复追加到另一侧。
    if (preferredDirection === null) return null
    const directional = strictMatches.filter((candidate) => candidate.direction === preferredDirection)
    if (directional.length === 0) return null
    // Retina 下同时允许 DIP 与物理像素两种步长，但必须显著优于第二候选。
    if (preferredDeltas.length === 0) return null
    const ranked = directional.sort(
      (a, b) =>
        preferredRankScore(a.delta, preferredDeltas) -
        preferredRankScore(b.delta, preferredDeltas)
    )
    if (ranked.length === 1) {
      return withinPreferredDelta(ranked[0].delta, preferredDeltas) ? ranked[0] : null
    }
    const firstDistance = distanceToPreferred(ranked[0].delta, preferredDeltas)
    const secondDistance = distanceToPreferred(ranked[1].delta, preferredDeltas)
    const firstScore = preferredRankScore(ranked[0].delta, preferredDeltas)
    const secondScore = preferredRankScore(ranked[1].delta, preferredDeltas)
    const toleranceBase = Math.min(...preferredDeltas)
    const margin = Math.max(4, toleranceBase * 0.12)
    if (
      firstDistance <= Math.max(12, toleranceBase * 0.3) &&
      (secondDistance - firstDistance > margin || secondScore - firstScore > margin * 1000)
    ) {
      return ranked[0]
    }
    return null
  }
  const [prevProfile, nextProfile] = getProfiles()
  const forward = findDirectionalAlignment(
    prev,
    next,
    prevProfile,
    nextProfile,
    'forward',
    preferredDeltas,
    topFixedRows,
    bottomFixedRows,
    preferMinimalDelta
  )
  const reverse = findDirectionalAlignment(
    prev,
    next,
    prevProfile,
    nextProfile,
    'reverse',
    preferredDeltas,
    topFixedRows,
    bottomFixedRows,
    preferMinimalDelta
  )
  if (preferredDirection === 'forward') return forward
  if (preferredDirection === 'reverse') return reverse
  if (!reverse) return forward
  if (!forward) return reverse
  const forwardQuality = forward.score + (1 - forward.coverage) * 25
  const reverseQuality = reverse.score + (1 - reverse.coverage) * 25
  // 恢复探测且正反证据相当：重复模板下质量分无法区分方向，
  // 改用最小位移假设仲裁，否则向上回滚会被误判向下而永远不恢复。
  if (preferMinimalDelta && Math.abs(forwardQuality - reverseQuality) <= 2) {
    return forward.delta <= reverse.delta ? forward : reverse
  }
  return reverseQuality + 1 < forwardQuality ? reverse : forward
}

function loadFrameImage(dataURL: string): Promise<HTMLImageElement> {
  return new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image()
    el.onload = (): void => resolve(el)
    el.onerror = (): void => reject(new Error('帧图片加载失败'))
    el.src = dataURL
  })
}

/** 从全屏帧 dataURL 裁出选区（物理像素）的 ImageData。 */
export async function cropFrameToRegion(dataURL: string, regionPhysical: Rect): Promise<ImageData> {
  const img = await loadFrameImage(dataURL)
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

/**
 * 解码原生层已经裁好的选区帧。尺寸必须与物理选区完全一致，
 * 否则说明不同显示器/缩放的 ROI 映射错位，宁可丢弃也不能缩放拉伸后拼接。
 */
export async function decodeRegionFrame(
  dataURL: string,
  expectedWidth: number,
  expectedHeight: number
): Promise<ImageData> {
  const img = await loadFrameImage(dataURL)
  const width = Math.round(expectedWidth)
  const height = Math.round(expectedHeight)
  if (img.naturalWidth !== width || img.naturalHeight !== height) {
    throw new Error(
      `选区帧尺寸不匹配：期望 ${width}x${height}，实际 ${img.naturalWidth}x${img.naturalHeight}`
    )
  }
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建选区帧画布')
  ctx.drawImage(img, 0, 0)
  return ctx.getImageData(0, 0, width, height)
}

/**
 * 静止页面的抓帧噪声（抗锯齿/压缩抖动）应判 duplicate 而非断层：
 * 变化像素占比与平均误差都极小 ⇒ 没有发生滚动。真实微小位移会
 * 改变全部墨水边缘像素，占比远超阈值，不会被误吞；被误吞的极稀疏
 * 内容也会随位移累积超过阈值后正常续采，不丢行。
 */
function framesNearIdentical(prev: ImageData, next: ImageData): boolean {
  if (prev.width !== next.width || prev.height !== next.height) return false
  let changed = 0
  let sampled = 0
  let difference = 0
  for (let y = 0; y < prev.height; y++) {
    // 棋盘采样：奇偶行错开，保证单列/单行的真实变化不会被采样缝隙漏掉。
    for (let x = y % 2; x < prev.width; x += 2) {
      const i = (y * prev.width + x) * 4
      let pixelChanged = false
      for (let channel = 0; channel < 3; channel++) {
        const delta = Math.abs(prev.data[i + channel] - next.data[i + channel])
        difference += delta
        if (delta > 12) pixelChanged = true
      }
      if (pixelChanged) changed++
      sampled++
    }
  }
  return sampled > 0 && changed / sampled <= 0.005 && difference / (sampled * 3) <= 1.5
}

/**
 * 虚拟化列表/布局跳变的未渲染占位签名：新增区域几乎全是同色空白，
 * 且墨水集中在一个窄而高的孤立岛（悬空的附件缩略图）。真实新内容
 * （气泡、正文）的墨水横跨大部分宽度；纯空白间隔则没有墨水岛。
 * 三个条件同时成立才拒绝，避免误伤真实内容。
 */
function isPlaceholderStrip(frame: ImageData, sourceTop: number, sourceBottom: number): boolean {
  const rows = sourceBottom - sourceTop
  if (rows < 24) return false
  const { width, data } = frame
  const step = Math.max(1, Math.floor(width / 96))
  const counts = new Map<number, number>()
  let sampled = 0
  for (let y = sourceTop; y < sourceBottom; y += 2) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4
      const key = (data[i] << 16) | (data[i + 1] << 8) | data[i + 2]
      counts.set(key, (counts.get(key) ?? 0) + 1)
      sampled++
    }
  }
  let background = 0xffffff
  let backgroundCount = -1
  for (const [key, count] of counts) {
    if (count > backgroundCount) {
      background = key
      backgroundCount = count
    }
  }
  // 空白占比不足 80%：是正常图文内容，不是占位。
  if (sampled === 0 || backgroundCount / sampled < 0.8) return false
  const bgR = (background >> 16) & 0xff
  const bgG = (background >> 8) & 0xff
  const bgB = background & 0xff
  const columnInk = new Uint8Array(width)
  let inkRows = 0
  for (let y = sourceTop; y < sourceBottom; y++) {
    let rowInk = false
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4
      if (
        Math.abs(data[i] - bgR) + Math.abs(data[i + 1] - bgG) + Math.abs(data[i + 2] - bgB) >
        30
      ) {
        columnInk[x] = 1
        rowInk = true
      }
    }
    if (rowInk) inkRows++
  }
  let inkColumns = 0
  for (let x = 0; x < width; x++) inkColumns += columnInk[x]
  return inkRows >= rows * 0.5 && inkColumns <= width * 0.35
}

export class StitchEngine {
  /** 按真实长内容坐标排序的未重叠条带。 */
  private strips: StitchStrip[] = []
  private fixedTop: StitchStrip | null = null
  private fixedBottom: StitchStrip | null = null
  private lastCaptured: CapturedViewport | null = null
  private lastDelta: number | null = null
  private lastDirection: 'forward' | 'reverse' | null = null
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

  /** 最近一个可信拼接帧的真实位移，供自动滚动确认/到底判断。 */
  get lastScrollDelta(): number | null {
    return this.lastDelta
  }

  get lastScrollDirection(): 'forward' | 'reverse' | null {
    return this.lastDirection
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
    this.lastDirection = null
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

  /**
   * 固定栏配置跟随每一帧对的真实检测：栏可能在会话中途出现/消失
   * （自动隐藏工具栏、滚动到底才出现的输入栏）。首对帧确立文档原点
   * 并裁剪首帧；之后若底栏被确认增长，追溯修复已追加的条带，
   * 保证长图不产生横带也不丢正文行。
   */
  private updateFixedEdges(
    match: ScrollAlignment,
    initialFrame: ImageData,
    frame: ImageData
  ): void {
    if (!this.fixedEdgesConfigured) {
      this.configureFixedEdges(match, initialFrame)
      return
    }
    const previousBottom = this.bottomFixedRows
    this.topFixedRows = Math.max(0, Math.min(match.topFixedRows, frame.height - 1))
    this.bottomFixedRows = Math.max(
      0,
      Math.min(match.bottomFixedRows, frame.height - this.topFixedRows - 1)
    )
    if (this.bottomFixedRows > previousBottom) {
      this.repairBottomGrowth(previousBottom, frame)
    }
  }

  /**
   * 底栏在早期帧对被漏检（如光标闪烁）、后续才确认时的追溯修复：
   * 按旧配置追加的条带尾部混入了底栏像素，且下一条带因覆盖被虚增
   * 而跳过了等量正文。条带保存着完整帧数据，因此可以原地裁掉尾部
   * 底栏、把下一条带的顶部扩展回被跳过的正文，文档坐标同步收缩。
   * 条带尾部本来就是正文（输入栏中途才出现）时保持原样，避免误裁。
   */
  private repairBottomGrowth(previousBottom: number, frame: ImageData): void {
    const growth = this.bottomFixedRows - previousBottom
    let fill = 0
    let trimmedLast = false
    for (const strip of this.strips) {
      if (fill > 0) {
        strip.sourceTop -= fill
        strip.documentTop -= fill
        fill = 0
      }
      trimmedLast =
        strip.sourceBottom === strip.data.height - previousBottom &&
        this.endsWithFixedBar(strip.data, frame)
      if (trimmedLast) {
        strip.sourceBottom -= growth
        fill = growth
      }
    }
    if (trimmedLast) this.contentBottom -= growth
  }

  /** 条带所属帧的尾部是否就是当前确认的固定底栏（容忍光标等稀疏像素）。 */
  private endsWithFixedBar(stripFrame: ImageData, frame: ImageData): boolean {
    for (let y = frame.height - this.bottomFixedRows; y < frame.height; y++) {
      if (classifyFixedRow(stripFrame, frame, y) === 'none') return false
    }
    return true
  }

  /**
   * preferredDelta 来自自动滚轮的已知步长（物理像素），alternateDelta 为
   * Retina 下可能的 DIP 步长，preferredDirection 来自滚轮/自动滚动方向。
   * 手动模式不传方向或步长；重复内容同时匹配正反方向时宁可暂停，
   * 也不能猜一个方向把内容重复追加到另一侧。
   * preferMinimalDelta 仅供暂停恢复探测：用户正滚回断点附近，
   * 以最小位移假设仲裁重复模板的多候选，保证向上回滚能恢复。
   */
  appendFrame(
    frame: ImageData,
    preferredDelta: number | null = null,
    alternateDelta: number | null = null,
    preferredDirection: 'forward' | 'reverse' | null = null,
    preferMinimalDelta = false
  ): AppendFrameResult {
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
    // 静止页面的抓帧噪声：不暂停、不追加，仅更新参照帧。
    if (framesNearIdentical(last.data, frame)) {
      this.lastCaptured = { data: frame, documentTop: last.documentTop }
      return 'duplicate'
    }
    const match = findScrollAlignment(
      last.data,
      frame,
      preferredDelta,
      alternateDelta,
      preferredDirection,
      preferMinimalDelta
    )
    if (!match) return 'no-overlap'
    if (match.delta === 0) {
      this.lastCaptured = { data: frame, documentTop: last.documentTop }
      return 'duplicate'
    }

    this.updateFixedEdges(match, last.data, frame)
    const contentSourceTop = this.topFixedRows
    const contentSourceBottom = frame.height - this.bottomFixedRows
    const contentHeight = contentSourceBottom - contentSourceTop
    if (contentHeight <= 0) return 'no-overlap'

    const nextDocumentTop =
      last.documentTop + (match.direction === 'forward' ? match.delta : -match.delta)
    const visibleTop = nextDocumentTop
    const visibleBottom = nextDocumentTop + contentHeight
    // 先算出即将写入的顶/底新条带，占位校验通过后才提交，
    // 保证被拒绝的帧不会污染参照帧与长图。
    const topStrip =
      visibleTop < this.contentTop
        ? {
            sourceTop: contentSourceTop,
            sourceBottom: contentSourceTop + (Math.min(visibleBottom, this.contentTop) - visibleTop),
            documentTop: visibleTop
          }
        : null
    const bottomStrip =
      visibleBottom > this.contentBottom
        ? {
            sourceTop: contentSourceTop + (Math.max(visibleTop, this.contentBottom) - visibleTop),
            sourceBottom: contentSourceBottom,
            documentTop: Math.max(visibleTop, this.contentBottom)
          }
        : null
    if (
      (topStrip &&
        topStrip.sourceBottom > topStrip.sourceTop &&
        isPlaceholderStrip(frame, topStrip.sourceTop, topStrip.sourceBottom)) ||
      (bottomStrip &&
        bottomStrip.sourceBottom > bottomStrip.sourceTop &&
        isPlaceholderStrip(frame, bottomStrip.sourceTop, bottomStrip.sourceBottom))
    ) {
      // 重叠区真实但新增区是未渲染占位：追加会把空白 bake 进长图并
      // 跳过真实正文。整帧拒绝、参照不动，等恢复探测拿真实帧续采。
      return 'no-overlap'
    }
    let addedTop = false
    let addedBottom = false

    if (topStrip && topStrip.sourceBottom > topStrip.sourceTop) {
      this.strips.unshift({ data: frame, ...topStrip })
      this.contentTop = visibleTop
      addedTop = true
    }

    if (bottomStrip && bottomStrip.sourceBottom > bottomStrip.sourceTop) {
      this.strips.push({ data: frame, ...bottomStrip })
      this.contentBottom = visibleBottom
      addedBottom = true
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
    this.lastDirection = match.direction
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
