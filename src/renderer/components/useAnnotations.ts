/**
 * 标注引擎 hook：shapes 状态 + 撤销栈 + 马赛克生成 + 导出合成。
 * capture 遮罩与 pin 再标注复用。
 *
 * 坐标约定：shape.points 为相对标注画布左上角的 DIP 坐标；
 * 导出时统一乘 scaleFactor 变换到物理像素。
 */
import { useCallback, useMemo, useReducer } from 'react'
import type { AnnotationShape, Rect } from '@shared/types'
import { MOSAIC_BLOCK } from '@shared/constants'

export interface AnnotationsApi {
  shapes: AnnotationShape[]
  addShape: (s: AnnotationShape) => void
  updateShape: (id: string, patch: Partial<AnnotationShape>) => void
  removeShape: (id: string) => void
  undo: () => void
  canUndo: boolean
  /** 重置为给定图形集（清空撤销栈） */
  reset: (shapes?: AnnotationShape[]) => void
}

/** 标注状态：当前图形集 + 撤销栈（每项为一次变更前的完整快照） */
export interface AnnotationsState {
  shapes: AnnotationShape[]
  history: AnnotationShape[][]
}

export type AnnotationsAction =
  | { type: 'add'; shape: AnnotationShape }
  | { type: 'update'; id: string; patch: Partial<AnnotationShape> }
  | { type: 'remove'; id: string }
  | { type: 'undo' }
  | { type: 'reset'; shapes: AnnotationShape[] }

/**
 * 标注状态归约器（纯函数，可独立单测）。
 * 用 reducer 而非 setState 嵌套更新，避免 StrictMode 下 updater 被重放导致撤销栈双压。
 * 新增 / 修改 / 删除均记录快照，满足"文字标注修改与删除可 Ctrl+Z"的验收要求。
 */
export function annotationsReducer(
  state: AnnotationsState,
  action: AnnotationsAction
): AnnotationsState {
  switch (action.type) {
    case 'add':
      return {
        shapes: [...state.shapes, action.shape],
        history: [...state.history, state.shapes]
      }
    case 'update': {
      const target = state.shapes.find((s) => s.id === action.id)
      // 目标不存在：不产生状态变化，也不污染撤销栈
      if (!target) return state
      return {
        shapes: state.shapes.map((s) => (s.id === action.id ? { ...s, ...action.patch } : s)),
        history: [...state.history, state.shapes]
      }
    }
    case 'remove': {
      if (!state.shapes.some((s) => s.id === action.id)) return state
      return {
        shapes: state.shapes.filter((s) => s.id !== action.id),
        history: [...state.history, state.shapes]
      }
    }
    case 'undo': {
      if (state.history.length === 0) return state
      return {
        shapes: state.history[state.history.length - 1],
        history: state.history.slice(0, -1)
      }
    }
    case 'reset':
      return { shapes: action.shapes, history: [] }
    default:
      return state
  }
}

export function useAnnotations(initial: AnnotationShape[] = []): AnnotationsApi {
  const [state, dispatch] = useReducer(annotationsReducer, { shapes: initial, history: [] })

  const addShape = useCallback((s: AnnotationShape): void => {
    dispatch({ type: 'add', shape: s })
  }, [])

  const updateShape = useCallback((id: string, patch: Partial<AnnotationShape>): void => {
    dispatch({ type: 'update', id, patch })
  }, [])

  const removeShape = useCallback((id: string): void => {
    dispatch({ type: 'remove', id })
  }, [])

  const undo = useCallback((): void => {
    dispatch({ type: 'undo' })
  }, [])

  const reset = useCallback((next: AnnotationShape[] = []): void => {
    dispatch({ type: 'reset', shapes: next })
  }, [])

  return useMemo(
    () => ({
      shapes: state.shapes,
      addShape,
      updateShape,
      removeShape,
      undo,
      canUndo: state.history.length > 0,
      reset
    }),
    [state.shapes, state.history.length, addShape, updateShape, removeShape, undo, reset]
  )
}

// ---------- 纯函数工具 ----------

/** 归一化 [x,y,w,h]：负宽高翻转为正 */
export function normalizeRectPoints(points: number[]): [number, number, number, number] {
  const [x = 0, y = 0, w = 0, h = 0] = points
  return [w < 0 ? x + w : x, h < 0 ? y + h : y, Math.abs(w), Math.abs(h)]
}

type AnnotationPoint = { x: number; y: number }

function distanceToSegment(point: AnnotationPoint, ax: number, ay: number, bx: number, by: number): number {
  const dx = bx - ax
  const dy = by - ay
  if (dx === 0 && dy === 0) return Math.hypot(point.x - ax, point.y - ay)
  const t = Math.max(0, Math.min(1, ((point.x - ax) * dx + (point.y - ay) * dy) / (dx * dx + dy * dy)))
  return Math.hypot(point.x - (ax + t * dx), point.y - (ay + t * dy))
}

function distanceToPolyline(points: number[], point: AnnotationPoint): number {
  let distance = Number.POSITIVE_INFINITY
  for (let i = 0; i + 3 < points.length; i += 2) {
    distance = Math.min(distance, distanceToSegment(point, points[i], points[i + 1], points[i + 2], points[i + 3]))
  }
  return distance
}

/** 判断橡皮擦点击是否命中一个标注图形（从上到下由调用方决定优先级）。 */
export function hitTestAnnotation(shape: AnnotationShape, point: AnnotationPoint, tolerance = 8): boolean {
  const padding = tolerance + Math.max(0, shape.style.strokeWidth / 2)
  switch (shape.tool) {
    case 'rect':
    case 'mosaic': {
      const [x, y, width, height] = normalizeRectPoints(shape.points)
      return point.x >= x - padding && point.x <= x + width + padding && point.y >= y - padding && point.y <= y + height + padding
    }
    case 'ellipse': {
      const [x, y, width, height] = normalizeRectPoints(shape.points)
      if (width === 0 || height === 0) return false
      const rx = width / 2
      const ry = height / 2
      const dx = point.x - (x + rx)
      const dy = point.y - (y + ry)
      return (dx / (rx + padding)) ** 2 + (dy / (ry + padding)) ** 2 <= 1
    }
    case 'pen':
    case 'arrow':
      return distanceToPolyline(shape.points, point) <= padding
    case 'text': {
      const [x = 0, y = 0] = shape.points
      const fontSize = shape.style.fontSize ?? 18
      const lines = (shape.text ?? '').split('\n')
      const width = Math.max(1, ...lines.map((line) => line.length * fontSize * 0.65))
      const height = Math.max(fontSize, lines.length * fontSize * 1.3)
      return point.x >= x - padding && point.x <= x + width + padding && point.y >= y - padding && point.y <= y + height + padding
    }
    default:
      return false
  }
}

/**
 * 生成马赛克贴片：从源图（物理像素 canvas）取选区像素块化。
 * @param base 源图 canvas（物理像素）
 * @param rectLocal 画布内 DIP 矩形
 * @param offset 画布在源图上的 DIP 偏移
 * @param scaleFactor DIP → 物理像素倍率
 * @returns PNG dataURL（物理像素尺寸），源区域无效时返回 null
 */
export function createMosaicPatch(
  base: HTMLCanvasElement,
  rectLocal: Rect,
  offset: { x: number; y: number },
  scaleFactor: number
): string | null {
  const sx = Math.max(0, Math.round((offset.x + rectLocal.x) * scaleFactor))
  const sy = Math.max(0, Math.round((offset.y + rectLocal.y) * scaleFactor))
  const sw = Math.min(base.width - sx, Math.round(rectLocal.width * scaleFactor))
  const sh = Math.min(base.height - sy, Math.round(rectLocal.height * scaleFactor))
  if (sw <= 0 || sh <= 0) return null

  const smallW = Math.max(1, Math.ceil(sw / MOSAIC_BLOCK))
  const smallH = Math.max(1, Math.ceil(sh / MOSAIC_BLOCK))

  const small = document.createElement('canvas')
  small.width = smallW
  small.height = smallH
  const smallCtx = small.getContext('2d')
  if (!smallCtx) return null
  smallCtx.drawImage(base, sx, sy, sw, sh, 0, 0, smallW, smallH)

  const out = document.createElement('canvas')
  out.width = sw
  out.height = sh
  const outCtx = out.getContext('2d')
  if (!outCtx) return null
  outCtx.imageSmoothingEnabled = false
  outCtx.drawImage(small, 0, 0, smallW, smallH, 0, 0, sw, sh)
  return out.toDataURL('image/png')
}

function loadImage(dataURL: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = (): void => resolve(img)
    img.onerror = (): void => reject(new Error('图片加载失败'))
    img.src = dataURL
  })
}

/** 单个图形绘制到 canvas 上下文（ctx 已 scale 到 DIP 坐标系） */
function drawShapeToCtx(
  ctx: CanvasRenderingContext2D,
  shape: AnnotationShape,
  images: Map<string, HTMLImageElement>
): void {
  const { stroke, strokeWidth, fontSize } = shape.style
  ctx.strokeStyle = stroke
  ctx.fillStyle = stroke
  ctx.lineWidth = strokeWidth
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'

  switch (shape.tool) {
    case 'rect': {
      const [x, y, w, h] = normalizeRectPoints(shape.points)
      ctx.strokeRect(x, y, w, h)
      break
    }
    case 'ellipse': {
      const [x, y, w, h] = normalizeRectPoints(shape.points)
      ctx.beginPath()
      ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2)
      ctx.stroke()
      break
    }
    case 'pen': {
      const pts = shape.points
      if (pts.length < 4) break
      ctx.beginPath()
      ctx.moveTo(pts[0], pts[1])
      for (let i = 2; i < pts.length; i += 2) {
        ctx.lineTo(pts[i], pts[i + 1])
      }
      ctx.stroke()
      break
    }
    case 'arrow': {
      const pts = shape.points
      if (pts.length < 4) break
      const x1 = pts[0]
      const y1 = pts[1]
      const x2 = pts[pts.length - 2]
      const y2 = pts[pts.length - 1]
      ctx.beginPath()
      ctx.moveTo(x1, y1)
      ctx.lineTo(x2, y2)
      ctx.stroke()
      // 箭头头部（实心三角）
      const angle = Math.atan2(y2 - y1, x2 - x1)
      const headLen = 6 + strokeWidth * 2.5
      const spread = Math.PI / 7
      ctx.beginPath()
      ctx.moveTo(x2, y2)
      ctx.lineTo(x2 - headLen * Math.cos(angle - spread), y2 - headLen * Math.sin(angle - spread))
      ctx.lineTo(x2 - headLen * Math.cos(angle + spread), y2 - headLen * Math.sin(angle + spread))
      ctx.closePath()
      ctx.fill()
      break
    }
    case 'text': {
      const [x = 0, y = 0] = shape.points
      const size = fontSize ?? 18
      const text = shape.text ?? ''
      if (!text) break
      ctx.font = `500 ${size}px Inter, "PingFang SC", "Microsoft YaHei", sans-serif`
      ctx.textBaseline = 'top'
      const lines = text.split('\n')
      lines.forEach((line, i) => {
        ctx.fillText(line, x, y + i * size * 1.3)
      })
      break
    }
    case 'mosaic': {
      if (!shape.mosaicDataURL) break
      const img = images.get(shape.id)
      if (!img) break
      const [x, y, w, h] = normalizeRectPoints(shape.points)
      ctx.drawImage(img, x, y, w, h)
      break
    }
    default:
      break
  }
}

/**
 * 导出合成图：底图选区裁剪（物理像素）+ 标注绘制。
 * @param base 底图 canvas（物理像素）
 * @param region 底图上的 DIP 选区（标注画布覆盖的区域）
 * @param scaleFactor DIP → 物理像素倍率
 * @param shapes 标注图形（画布局部 DIP 坐标）
 * @returns PNG dataURL（物理像素尺寸）
 */
export async function exportComposite(
  base: HTMLCanvasElement,
  region: Rect,
  scaleFactor: number,
  shapes: AnnotationShape[]
): Promise<string> {
  const outW = Math.max(1, Math.round(region.width * scaleFactor))
  const outH = Math.max(1, Math.round(region.height * scaleFactor))
  const out = document.createElement('canvas')
  out.width = outW
  out.height = outH
  const ctx = out.getContext('2d')
  if (!ctx) throw new Error('无法创建导出画布')

  // 底图裁剪
  ctx.drawImage(
    base,
    Math.round(region.x * scaleFactor),
    Math.round(region.y * scaleFactor),
    outW,
    outH,
    0,
    0,
    outW,
    outH
  )

  // 预加载马赛克贴片
  const images = new Map<string, HTMLImageElement>()
  await Promise.all(
    shapes
      .filter((s) => s.tool === 'mosaic' && s.mosaicDataURL)
      .map(async (s) => {
        images.set(s.id, await loadImage(s.mosaicDataURL as string))
      })
  )

  // DIP 坐标系绘制标注
  ctx.save()
  ctx.scale(scaleFactor, scaleFactor)
  for (const shape of shapes) {
    drawShapeToCtx(ctx, shape, images)
  }
  ctx.restore()

  return out.toDataURL('image/png')
}
