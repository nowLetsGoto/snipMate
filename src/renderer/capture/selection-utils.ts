/**
 * 选区几何纯函数（无 DOM 依赖，便于单测）。
 * 坐标为窗口内 DIP。
 */
import type { Point, Rect, WindowRect } from '@shared/types'
import { MIN_SELECTION_SIZE } from '@shared/constants'

/** 8 向调整手柄方向 */
export type HandleDir = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w'

/** 数值钳制到 [min, max] */
export function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

/** 归一化矩形：负宽高翻转为正 */
export function normalize(r: Rect): Rect {
  return {
    x: r.width < 0 ? r.x + r.width : r.x,
    y: r.height < 0 ? r.y + r.height : r.y,
    width: Math.abs(r.width),
    height: Math.abs(r.height)
  }
}

/** 手柄在选区上的中心点位置 */
export function handlePos(dir: HandleDir, sel: Rect): { x: number; y: number } {
  const cx = sel.x + sel.width / 2
  const cy = sel.y + sel.height / 2
  const map: Record<HandleDir, { x: number; y: number }> = {
    nw: { x: sel.x, y: sel.y },
    n: { x: cx, y: sel.y },
    ne: { x: sel.x + sel.width, y: sel.y },
    e: { x: sel.x + sel.width, y: cy },
    se: { x: sel.x + sel.width, y: sel.y + sel.height },
    s: { x: cx, y: sel.y + sel.height },
    sw: { x: sel.x, y: sel.y + sel.height },
    w: { x: sel.x, y: cy }
  }
  return map[dir]
}

/** 按手柄方向应用位移，返回归一化后的选区 */
export function applyResize(orig: Rect, handle: HandleDir, dx: number, dy: number): Rect {
  let { x, y, width, height } = orig
  if (handle.includes('w')) {
    x += dx
    width -= dx
  }
  if (handle.includes('e')) {
    width += dx
  }
  if (handle.includes('n')) {
    y += dy
    height -= dy
  }
  if (handle.includes('s')) {
    height += dy
  }
  return normalize({ x, y, width, height })
}

/** 当前屏幕居中的默认选区（默认占屏 75%，可被设置覆盖）
 * @deprecated 功能 C 后不再用于初始选区；保留仅为兼容 tests/default-selection.test.ts */
export function defaultSelection(
  screenWidth: number,
  screenHeight: number,
  ratio = 0.75
): Rect {
  const w = Math.round(screenWidth * ratio)
  const h = Math.round(screenHeight * ratio)
  return {
    x: Math.round((screenWidth - w) / 2),
    y: Math.round((screenHeight - h) / 2),
    width: w,
    height: h
  }
}

// ---------- 功能 C：窗口命中测试 ----------

/** 点是否落在矩形内（含边界） */
export function containsPoint(r: Rect, p: Point): boolean {
  return p.x >= r.x && p.x <= r.x + r.width && p.y >= r.y && p.y <= r.y + r.height
}

/**
 * 找到选区中心所属的应用 PID。优先面积最小的命中窗口，避免把滚轮
 * 误投给全屏背景窗口；没有原生窗口元数据时返回 null，让后端走 HID 回退。
 */
export function findScrollTargetPid(center: Point, windows: WindowRect[]): number | null {
  const candidates = windows.filter(
    (window) =>
      containsPoint(window, center) &&
      typeof window.pid === 'number' &&
      Number.isSafeInteger(window.pid) &&
      window.pid > 0
  )
  candidates.sort(
    (a, b) => a.width * a.height - b.width * b.height
  )
  return candidates[0]?.pid ?? null
}

/** 多矩形并集包围盒；空数组返回 null */
export function unionRects(rects: Rect[]): Rect | null {
  if (rects.length === 0) return null
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  for (const r of rects) {
    if (r.x < minX) minX = r.x
    if (r.y < minY) minY = r.y
    if (r.x + r.width > maxX) maxX = r.x + r.width
    if (r.y + r.height > maxY) maxY = r.y + r.height
  }
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

/** 两矩形求交；无交集（含仅相切）返回 null */
export function intersectRect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x)
  const y = Math.max(a.y, b.y)
  const width = Math.min(a.x + a.width, b.x + b.width) - x
  const height = Math.min(a.y + a.height, b.y + b.height) - y
  if (width <= 0 || height <= 0) return null
  return { x, y, width, height }
}

/** 四个分量取整（避免半像素导致 canvas 采样模糊） */
export function roundRect(r: Rect): Rect {
  return {
    x: Math.round(r.x),
    y: Math.round(r.y),
    width: Math.round(r.width),
    height: Math.round(r.height)
  }
}

/**
 * 命中测试 + 选区计算（功能 C 的核心纯函数）。
 * screenRect 为当前显示器的 display-relative 全屏矩形 {x:0,y:0,width:W,height:H}。
 *
 * 规则（顺序即优先级）：
 *   1. point 为 null            → screenRect（整屏）
 *   2. windows 中无一命中 point → screenRect（整屏）
 *   3. 命中 1 个                → 该窗口矩形
 *   4. 命中 N>1 个（重叠区）     → 这 N 个的并集包围盒
 *   最后统一：与 screenRect 求交裁剪 → roundRect →
 *            宽或高 < MIN_SELECTION_SIZE 时退回 screenRect
 *
 * 不变量：结果恒非 null；恒落在 screenRect 内；与 windows 数组顺序无关。
 */
export function selectionForPoint(
  point: Point | null,
  windows: Rect[],
  screenRect: Rect
): Rect {
  // 规则 1
  if (point === null) return screenRect

  // 命中所有包含光标的窗口
  const hits: Rect[] = windows.filter((w) => containsPoint(w, point))

  // 规则 2
  if (hits.length === 0) return screenRect

  // 规则 3 & 4
  let sel: Rect
  if (hits.length === 1) {
    sel = hits[0]
  } else {
    const u = unionRects(hits)
    sel = u ?? screenRect
  }

  // 统一裁剪到屏内
  const clipped = intersectRect(sel, screenRect) ?? screenRect
  const rounded = roundRect(clipped)

  // 过小退整屏
  if (rounded.width < MIN_SELECTION_SIZE || rounded.height < MIN_SELECTION_SIZE) {
    return screenRect
  }
  return rounded
}

// ---------- 功能 C：drag 终点的纯函数裁决（Snipaste 风格子选区） ----------

/**
 * mousedown 命中点与现有 sel 的关系：
 *   - 'inside-sel'  点在 sel 矩形内（含边界）→ 拖出更小子选区
 *   - 'outside-sel' 点在 sel 外或 sel 不存在 → 自由框选（与原 create 路径一致）
 *   - 'on-handle'   点在 8 把手柄之一上 → 由独立 resize 路径处理（applyResize）
 */
export type DragMode = 'inside-sel' | 'outside-sel' | 'on-handle'

/**
 * mouseup 时根据本次拖拽上下文返回对父组件的统一指令。
 * 设计为纯函数（无 React/DOM 依赖）便于单元测试。
 *
 * 规则（功能 C 扩展 + Snipaste 参考行为）：
 *   inside-sel 模式：
 *     1. currentSel === baseSel（mousemove 未触发，纯 click，不破坏预选区）：
 *        - clickBehavior='default'         → 'keep'（保持 sel，不 confirm）
 *        - clickBehavior='confirm-current' → 'confirm'(baseSel)（Snipaste：单击预选区即确认）
 *     2. currentSel !== baseSel（实际拖拽）：
 *        - subSel 有效（>= MIN_SELECTION_SIZE）→ 'confirm'(subSel)（子选区替换）
 *        - subSel 无效（jitter 或单轴短拖）     → 退整屏（与 create 路径一致）
 *   outside-sel 模式（保持原 create 行为不变）：
 *     - currentSel 有效 → 'confirm'(currentSel)
 *     - currentSel 无效（null 或 < MIN_SELECTION_SIZE）：
 *         · clickBehavior='confirm-current' 且 currentSel 仍存在 → 'confirm'(currentSel)
 *         · 否则                                          → 'fullscreen'
 *   on-handle 模式：不由本函数处理，调用方走独立 resize 路径（applyResize）。
 *
 * "是否拖拽" 的判定：currentSel 与 baseSel 的矩形相等性（mousemove 每次都 normalize 写入）。
 * 这等价于"鼠标位移非零且产生了非平凡变化"，比纯距离阈值更鲁棒 —— 不会出现
 * 距离刚好等于阈值时该走 click 还是 drag 的边界争议。
 */
export type DragIntent =
  | { action: 'confirm'; newSel: Rect }
  | { action: 'fullscreen'; newSel: Rect }
  | { action: 'keep' }

/** 矩形相等性比较（null-safe） */
function rectsEqual(a: Rect | null, b: Rect | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height
}

/**
 * @param start         mousedown 时的光标位置（窗口内 DIP，本函数未使用——保留以备扩展）
 * @param current       mouseup 时的光标位置（窗口内 DIP，本函数未使用）
 * @param baseSel       mousedown 时的 sel 快照（用于 inside-sel click 时回退）
 * @param currentSel    父组件当前持有的 sel（mousemove 已写入的最新子选区）
 * @param mode          起点分类（'on-handle' 时本函数返回 'keep'，由调用方忽略）
 * @param clickBehavior autoFollow 阶段为 'confirm-current'，其余 'default'
 * @param screenWidth   窗口 DIP 宽
 * @param screenHeight  窗口 DIP 高
 */
export function resolveDragIntent(
  start: Point,
  current: Point,
  baseSel: Rect | null,
  currentSel: Rect | null,
  mode: DragMode,
  clickBehavior: 'default' | 'confirm-current',
  screenWidth: number,
  screenHeight: number
): DragIntent {
  // start / current 保留为入参，便于以后扩展（例如：基于位移的自适应阈值）
  void start
  void current
  // on-handle 由独立的 resize 路径处理
  if (mode === 'on-handle') return { action: 'keep' }

  const isValid = (r: Rect | null): boolean =>
    !!r && r.width >= MIN_SELECTION_SIZE && r.height >= MIN_SELECTION_SIZE
  const fullscreen: Rect = { x: 0, y: 0, width: screenWidth, height: screenHeight }

  if (mode === 'inside-sel') {
    // currentSel 仍为 baseSel（mousemove 未触发）→ 纯 click，不破坏预选区
    if (rectsEqual(currentSel, baseSel)) {
      if (clickBehavior === 'confirm-current' && baseSel) {
        return { action: 'confirm', newSel: baseSel }
      }
      return { action: 'keep' }
    }
    // 实际拖拽：subSel 即 currentSel（mousemove 已 normalize 写入）
    if (isValid(currentSel)) {
      return { action: 'confirm', newSel: currentSel! }
    }
    // 拖拽了但子选区过小（jitter / 单轴短拖）→ 兜底
    if (clickBehavior === 'confirm-current' && baseSel) {
      return { action: 'confirm', newSel: baseSel }
    }
    return { action: 'fullscreen', newSel: fullscreen }
  }

  // mode === 'outside-sel'：与原 create 路径语义一致
  if (isValid(currentSel)) {
    return { action: 'confirm', newSel: currentSel! }
  }
  if (clickBehavior === 'confirm-current' && currentSel) {
    return { action: 'confirm', newSel: currentSel }
  }
  return { action: 'fullscreen', newSel: fullscreen }
}
