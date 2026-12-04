/**
 * 窗口探测纯函数：脚本输出解析 / 坐标空间判定 / 缩放 / 按显示器归一化。
 * 本文件不得 import electron 或 node:*，保证 vitest node 环境可直接单测。
 * 坐标约定：RawWindow 为脚本原生坐标；normalizeToDisplay 输出 display-relative DIP。
 */
import type { Rect, WindowRect } from '../shared/types'
import {
  WINDOW_DETECT_MAX_COVERAGE,
  WINDOW_DETECT_MIN_SIZE
} from '../shared/constants'

/** 探测脚本统一输出条目（mac / win 共用），坐标为脚本原生坐标系 */
export interface RawWindow {
  /** 应用 / 进程名，用于排除自身窗口 */
  app: string
  /** 原生窗口所属进程；自动滚轮可据此定向投递，旧脚本来源没有该字段。 */
  pid?: number
  /** CoreGraphics 窗口 ID；用于诊断/去重，旧脚本来源没有该字段。 */
  windowId?: number
  x: number
  y: number
  w: number
  h: number
}

export type CoordSpace = 'dip' | 'physical'

export interface NormalizeOptions {
  /** 默认 WINDOW_DETECT_MIN_SIZE */
  minSize?: number
  /** 默认 WINDOW_DETECT_MAX_COVERAGE */
  maxCoverage?: number
  /** 排除的应用名（大小写不敏感、去空格后全等匹配） */
  excludeApps?: string[]
}

/** 是否为有限数 */
function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/**
 * 解析脚本 stdout。契约：stdout 为紧凑 JSON 数组，元素形如
 * {"app":"Safari","x":0,"y":25,"w":1440,"h":875}
 * 任何非法输入（空串 / 非 JSON / 非数组 / 元素字段缺失或非有限数）→ 返回 []（不抛异常）。
 * 容忍 PowerShell ConvertTo-Json 单元素时输出「顶层单对象」的情况。
 */
export function parseDetectorOutput(stdout: string): RawWindow[] {
  if (typeof stdout !== 'string') return []
  const trimmed = stdout.trim()
  if (trimmed === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return []
  }
  // PowerShell 单元素时输出对象而非数组，统一包成数组
  const list: unknown[] = Array.isArray(parsed) ? parsed : [parsed]
  const out: RawWindow[] = []
  for (const item of list) {
    if (typeof item !== 'object' || item === null) continue
    const w = item as Record<string, unknown>
    if (!isFiniteNum(w.x) || !isFiniteNum(w.y) || !isFiniteNum(w.w) || !isFiniteNum(w.h)) continue
    out.push({
      app: typeof w.app === 'string' ? w.app : '',
      ...(isFiniteNum(w.pid) ? { pid: w.pid } : {}),
      ...(isFiniteNum(w.windowId) ? { windowId: w.windowId } : {}),
      x: w.x,
      y: w.y,
      w: w.w,
      h: w.h
    })
  }
  return out
}

/** 两矩形相交面积（无交集返回 0） */
function intersectArea(a: Rect, b: Rect): number {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const w = Math.min(a.x + a.width, b.x + b.width) - x
  const h = Math.min(a.y + a.height, b.y + b.height) - y
  return w > 0 && h > 0 ? w * h : 0
}

/** 矩形集合并集对一组目标矩形的相交面积占比（0–1） */
function coverageRatio(raw: Rect[], targets: Rect[]): number {
  let hit = 0
  let total = 0
  for (const r of raw) {
    const area = r.width * r.height
    if (area <= 0) continue
    total += area
    let inter = 0
    for (const t of targets) {
      inter = Math.max(inter, intersectArea(r, t))
    }
    hit += Math.min(inter, area)
  }
  return total > 0 ? hit / total : 0
}

/**
 * 判定脚本返回值处于哪个坐标空间（仅 Windows 需要；mac 恒为 'dip'）。
 * 做法：分别按 raw 与 raw/primaryScale 两种解释，计算「与虚拟桌面 DIP 并集的相交面积占比」，取高者。
 * raw 为空数组时返回 'dip'。primaryScale <= 1 时直接返回 'dip'（无歧义）。
 */
export function resolveCoordSpace(
  raw: RawWindow[],
  displaysDip: Rect[],
  primaryScale: number
): CoordSpace {
  if (raw.length === 0 || primaryScale <= 1) return 'dip'
  const asIs: Rect[] = raw.map((r) => ({ x: r.x, y: r.y, width: r.w, height: r.h }))
  const scaled: Rect[] = raw.map((r) => ({
    x: r.x / primaryScale,
    y: r.y / primaryScale,
    width: r.w / primaryScale,
    height: r.h / primaryScale
  }))
  const asIsScore = coverageRatio(asIs, displaysDip)
  const scaledScore = coverageRatio(scaled, displaysDip)
  return scaledScore > asIsScore ? 'physical' : 'dip'
}

/** 整体缩放（用于 physical → dip 的简易换算路径），保留 app 字段 */
export function scaleWindows(raw: RawWindow[], factor: number): RawWindow[] {
  return raw.map((r) => ({
    app: r.app,
    ...(r.pid === undefined ? {} : { pid: r.pid }),
    ...(r.windowId === undefined ? {} : { windowId: r.windowId }),
    x: r.x * factor,
    y: r.y * factor,
    w: r.w * factor,
    h: r.h * factor
  }))
}

/** 规范化应用名用于排除匹配（去空格 + 小写） */
function normName(name: string): string {
  return name.replace(/\s+/g, '').toLowerCase()
}

/**
 * 全局 DIP 窗口列表 → 目标显示器的 display-relative DIP 矩形列表。
 * 流水线（顺序固定，便于单测逐段验证）：
 *   1. 过滤 excludeApps（自身进程窗口）
 *   2. 过滤非有限数 / 宽高 <= 0
 *   3. 与 displayBounds 求交，无交集丢弃（全程有符号运算，支持副屏负坐标）
 *   4. 平移到 display-relative：x -= displayBounds.x, y -= displayBounds.y
 *   5. 过滤 width < minSize || height < minSize
 *   6. 过滤 (width*height) / (displayBounds.width*displayBounds.height) >= maxCoverage
 *   7. roundRect 取整 + 按 (x,y,w,h) 去重
 * 返回顺序 = 输入顺序（稳定），但调用方不得依赖顺序语义。
 */
export function normalizeToDisplay(
  globalDip: RawWindow[],
  displayBounds: Rect,
  opts?: NormalizeOptions
): WindowRect[] {
  const minSize = opts?.minSize ?? WINDOW_DETECT_MIN_SIZE
  const maxCoverage = opts?.maxCoverage ?? WINDOW_DETECT_MAX_COVERAGE
  const exclude = new Set((opts?.excludeApps ?? []).map(normName))
  const dispArea = displayBounds.width * displayBounds.height
  const seen = new Set<string>()
  const out: WindowRect[] = []

  for (const r of globalDip) {
    if (exclude.has(normName(r.app))) continue
    if (!isFiniteNum(r.x) || !isFiniteNum(r.y) || !isFiniteNum(r.w) || !isFiniteNum(r.h)) continue
    if (r.w <= 0 || r.h <= 0) continue
    // 与显示器求交（有符号，支持副屏负坐标）
    const ix = Math.max(r.x, displayBounds.x)
    const iy = Math.max(r.y, displayBounds.y)
    const iw = Math.min(r.x + r.w, displayBounds.x + displayBounds.width) - ix
    const ih = Math.min(r.y + r.h, displayBounds.y + displayBounds.height) - iy
    if (iw <= 0 || ih <= 0) continue
    // 平移到 display-relative
    const rel: WindowRect = {
      x: Math.round(ix - displayBounds.x),
      y: Math.round(iy - displayBounds.y),
      width: Math.round(iw),
      height: Math.round(ih),
      ...(r.pid === undefined ? {} : { pid: r.pid }),
      ...(r.windowId === undefined ? {} : { windowId: r.windowId })
    }
    if (rel.width < minSize || rel.height < minSize) continue
    if (dispArea > 0 && (rel.width * rel.height) / dispArea >= maxCoverage) continue
    const key = `${rel.x},${rel.y},${rel.width},${rel.height}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(rel)
  }
  return out
}
