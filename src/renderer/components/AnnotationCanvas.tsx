/**
 * Konva 标注画布（capture 遮罩与 pin 再标注复用）。
 * 支持 7 类工具：rect / ellipse / arrow / pen / text / mosaic / eraser。
 * 文字：单击落点 → HTML textarea 覆盖编辑（Konva 官方模式）。
 * 马赛克：拖出矩形 → 从底图取样像素块化生成贴片。
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Arrow, Ellipse, Image as KonvaImage, Layer, Line, Rect as KonvaRect, Stage, Text } from 'react-konva'
import type Konva from 'konva'
import { nanoid } from 'nanoid'
import type { AnnotationShape, AnnotationStyle, AnnotationTool } from '@shared/types'
import { DEFAULT_FONT_SIZE, TOKENS } from '@shared/constants'
import { createMosaicPatch, hitTestAnnotation, normalizeRectPoints } from './useAnnotations'

export interface AnnotationCanvasProps {
  /** 画布尺寸（DIP） */
  width: number
  height: number
  shapes: AnnotationShape[]
  activeTool: AnnotationTool | null
  style: AnnotationStyle
  /** DIP → 物理像素倍率（马赛克取样用） */
  scaleFactor: number
  /** 马赛克取样源（物理像素 canvas），无马赛克需求可传 null */
  baseCanvas: HTMLCanvasElement | null
  /** 画布在源图上的 DIP 偏移 */
  baseOffset: { x: number; y: number }
  onAddShape: (s: AnnotationShape) => void
  onUpdateShape: (id: string, patch: Partial<AnnotationShape>) => void
  onRemoveShape: (id: string) => void
  className?: string
}

interface TextEditing {
  id: string
  x: number
  y: number
  fontSize: number
  color: string
}

/** 马赛克贴片图形（dataURL → HTMLImageElement 异步加载） */
function MosaicShape({ shape }: { shape: AnnotationShape }): React.JSX.Element | null {
  const [img, setImg] = useState<HTMLImageElement | null>(null)
  useEffect(() => {
    if (!shape.mosaicDataURL) return
    const el = new Image()
    el.onload = (): void => setImg(el)
    el.src = shape.mosaicDataURL
  }, [shape.mosaicDataURL])
  if (!img) return null
  const [x, y, w, h] = normalizeRectPoints(shape.points)
  return <KonvaImage image={img} x={x} y={y} width={w} height={h} listening={false} />
}

/** 渲染单个标注图形 */
function renderShape(shape: AnnotationShape, hiddenTextId: string | null): React.JSX.Element | null {
  const { stroke, strokeWidth, fontSize } = shape.style
  switch (shape.tool) {
    case 'rect': {
      const [x, y, w, h] = normalizeRectPoints(shape.points)
      return (
        <KonvaRect key={shape.id} x={x} y={y} width={w} height={h} stroke={stroke} strokeWidth={strokeWidth} cornerRadius={2} listening={false} />
      )
    }
    case 'ellipse': {
      const [x, y, w, h] = normalizeRectPoints(shape.points)
      return (
        <Ellipse key={shape.id} x={x + w / 2} y={y + h / 2} radiusX={w / 2} radiusY={h / 2} stroke={stroke} strokeWidth={strokeWidth} listening={false} />
      )
    }
    case 'arrow': {
      if (shape.points.length < 4) return null
      const pts = shape.points
      const flat = [pts[0], pts[1], pts[pts.length - 2], pts[pts.length - 1]]
      return (
        <Arrow key={shape.id} points={flat} stroke={stroke} fill={stroke} strokeWidth={strokeWidth} pointerLength={6 + strokeWidth * 2.5} pointerWidth={6 + strokeWidth * 2} lineCap="round" listening={false} />
      )
    }
    case 'pen':
      if (shape.points.length < 4) return null
      return (
        <Line key={shape.id} points={shape.points} stroke={stroke} strokeWidth={strokeWidth} lineCap="round" lineJoin="round" tension={0.4} listening={false} />
      )
    case 'text': {
      if (shape.id === hiddenTextId) return null
      const [x = 0, y = 0] = shape.points
      return (
        <Text key={shape.id} x={x} y={y} text={shape.text ?? ''} fontSize={fontSize ?? DEFAULT_FONT_SIZE} fontStyle="500" fontFamily='Inter, "PingFang SC", "Microsoft YaHei", sans-serif' fill={stroke} lineHeight={1.3} listening={false} />
      )
    }
    case 'mosaic':
      return <MosaicShape key={shape.id} shape={shape} />
    default:
      return null
  }
}

export function AnnotationCanvas(props: AnnotationCanvasProps): React.JSX.Element {
  const {
    width,
    height,
    shapes,
    activeTool,
    style,
    scaleFactor,
    baseCanvas,
    baseOffset,
    onAddShape,
    onUpdateShape,
    onRemoveShape,
    className
  } = props

  const [draft, setDraft] = useState<AnnotationShape | null>(null)
  const [editing, setEditing] = useState<TextEditing | null>(null)
  const drawingRef = useRef(false)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  useEffect(() => {
    if (editing) {
      // 延迟聚焦，等 textarea 挂载
      requestAnimationFrame(() => textareaRef.current?.focus())
    }
  }, [editing])

  const getPos = (e: Konva.KonvaEventObject<MouseEvent>): { x: number; y: number } | null => {
    const stage = e.target.getStage()
    const pos = stage?.getPointerPosition()
    return pos ? { x: pos.x, y: pos.y } : null
  }

  /** 提交文字编辑（空文本删除图形） */
  const commitText = useCallback((): void => {
    if (!editing) return
    const value = textareaRef.current?.value ?? ''
    if (value.trim() === '') {
      onRemoveShape(editing.id)
    } else {
      onUpdateShape(editing.id, { text: value })
    }
    setEditing(null)
  }, [editing, onRemoveShape, onUpdateShape])

  const handleMouseDown = (e: Konva.KonvaEventObject<MouseEvent>): void => {
    if (!activeTool) return
    if (editing) {
      commitText()
      return
    }
    const pos = getPos(e)
    if (!pos) return

    // 橡皮擦按下即删除命中的最上层图形，复用现有 removeShape/撤销栈。
    if (activeTool === 'eraser') {
      const hit = [...shapes].reverse().find((shape) => hitTestAnnotation(shape, pos))
      if (hit) onRemoveShape(hit.id)
      return
    }

    if (activeTool === 'text') {
      const shape: AnnotationShape = {
        id: nanoid(8),
        tool: 'text',
        style: { ...style, fontSize: DEFAULT_FONT_SIZE + (style.strokeWidth - 2) * 3 },
        points: [pos.x, pos.y],
        text: ''
      }
      onAddShape(shape)
      setEditing({
        id: shape.id,
        x: pos.x,
        y: pos.y,
        fontSize: shape.style.fontSize ?? DEFAULT_FONT_SIZE,
        color: style.stroke
      })
      return
    }

    drawingRef.current = true
    const isFreehand = activeTool === 'pen' || activeTool === 'arrow'
    setDraft({
      id: nanoid(8),
      tool: activeTool,
      style: { ...style },
      points: isFreehand ? [pos.x, pos.y] : [pos.x, pos.y, 0, 0]
    })
  }

  const handleMouseMove = (e: Konva.KonvaEventObject<MouseEvent>): void => {
    if (!drawingRef.current || !draft) return
    const pos = getPos(e)
    if (!pos) return
    if (draft.tool === 'pen') {
      setDraft({ ...draft, points: [...draft.points, pos.x, pos.y] })
    } else if (draft.tool === 'arrow') {
      setDraft({ ...draft, points: [draft.points[0], draft.points[1], pos.x, pos.y] })
    } else {
      // rect / ellipse / mosaic: [x, y, w, h]
      setDraft({
        ...draft,
        points: [draft.points[0], draft.points[1], pos.x - draft.points[0], pos.y - draft.points[1]]
      })
    }
  }

  const handleMouseUp = (): void => {
    if (!drawingRef.current || !draft) return
    drawingRef.current = false
    const shape = draft
    setDraft(null)

    // 过小的误触图形丢弃
    if (shape.tool === 'pen') {
      if (shape.points.length < 6) return
    } else if (shape.tool === 'arrow') {
      const [x1, y1, x2, y2] = shape.points
      if (Math.hypot((x2 ?? x1) - x1, (y2 ?? y1) - y1) < 4) return
    } else {
      const [, , w, h] = normalizeRectPoints(shape.points)
      if (w < 3 || h < 3) return
    }

    if (shape.tool === 'mosaic') {
      if (!baseCanvas) return
      const [x, y, w, h] = normalizeRectPoints(shape.points)
      const patch = createMosaicPatch(baseCanvas, { x, y, width: w, height: h }, baseOffset, scaleFactor)
      if (!patch) return
      onAddShape({ ...shape, points: [x, y, w, h], mosaicDataURL: patch })
      return
    }
    onAddShape(shape)
  }

  return (
    <div className={className} style={{ position: 'relative', width, height }}>
      <Stage
        width={width}
        height={height}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        style={{
          cursor:
            activeTool === 'text' ? 'text' : activeTool === 'eraser' ? 'cell' : activeTool ? 'crosshair' : 'default'
        }}
      >
        <Layer>
          {shapes.map((s) => renderShape(s, editing?.id ?? null))}
          {draft ? renderShape(draft, null) : null}
        </Layer>
      </Stage>

      {editing && (
        <textarea
          ref={textareaRef}
          defaultValue={shapes.find((s) => s.id === editing.id)?.text ?? ''}
          onBlur={commitText}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              commitText()
            }
            if (e.key === 'Escape') {
              e.stopPropagation()
              onRemoveShape(editing.id)
              setEditing(null)
            }
          }}
          placeholder="输入文字…"
          style={{
            position: 'absolute',
            left: editing.x,
            top: editing.y,
            minWidth: 120,
            maxWidth: Math.max(140, width - editing.x - 8),
            color: editing.color,
            fontSize: editing.fontSize,
            lineHeight: 1.3,
            fontWeight: 500,
            fontFamily: 'Inter, "PingFang SC", "Microsoft YaHei", sans-serif',
            background: 'rgba(255,255,255,0.06)',
            border: `1px dashed ${TOKENS.accent}`,
            borderRadius: 6,
            outline: 'none',
            padding: 2,
            resize: 'none',
            overflow: 'hidden'
          }}
          rows={1}
          onInput={(e) => {
            const el = e.currentTarget
            el.style.height = 'auto'
            el.style.height = `${el.scrollHeight}px`
          }}
        />
      )}
    </div>
  )
}
