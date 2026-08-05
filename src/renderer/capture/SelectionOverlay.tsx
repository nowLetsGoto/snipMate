/**
 * 蒙版 + 框选交互层：拖拽新建选区、8 向调整；scroll 阶段仅画虚线边框。
 * 坐标为窗口内 DIP（遮罩窗全屏覆盖单个显示器）。
 *
 * 功能 C 扩展：
 *  - onInteractionStart：mousedown 时通知调用方关闭自动跟随
 *  - 自动跟随的光标来源不再是本组件的 mousemove（鼠标移出本屏后本屏窗收不到事件、
 *    多屏必然失跟），改由主进程轮询广播 capture:cursor 统一驱动，见 CaptureApp。
 *  - clickBehavior='confirm-current'：autoFollow 阶段单击不销毁预选区，而是确认当前选区
 *  - 选区内部 mousedown → 拖出更小子选区（Snipaste 行为），
 *    取代原"移动原框"分支（若需移动原框以后补 alt+drag）
 */
import React, { useCallback, useEffect, useRef, useState } from 'react'
import type { Point, Rect } from '@shared/types'
import { TOKENS } from '@shared/constants'
import type { HandleDir } from './selection-utils'
import {
  applyResize,
  clamp,
  containsPoint,
  handlePos,
  normalize,
  resolveDragIntent
} from './selection-utils'

type DragState =
  | { type: 'create'; originX: number; originY: number; insideSel: boolean; baseSel: Rect | null }
  | { type: 'resize'; handle: HandleDir; startX: number; startY: number; orig: Rect }

const HANDLE_DIRS: HandleDir[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']

/** 边框拖拽带半宽（px）：每条边带跨边框内外各 EDGE，总宽 2*EDGE，便于抓取 */
const EDGE = 6

const HANDLE_CURSORS: Record<HandleDir, string> = {
  nw: 'nwse-resize',
  se: 'nwse-resize',
  ne: 'nesw-resize',
  sw: 'nesw-resize',
  n: 'ns-resize',
  s: 'ns-resize',
  e: 'ew-resize',
  w: 'ew-resize'
}

export interface SelectionOverlayProps {
  /** 屏幕（窗口）DIP 尺寸 */
  screenWidth: number
  screenHeight: number
  selection: Rect | null
  onSelectionChange: (r: Rect | null) => void
  /** 首次框选完成（mouseup） */
  onSelectionConfirmed: (r: Rect) => void
  /** 双击选区内部：确认当前（含预设）选区。未提供则不响应 */
  onSelectionDoubleClick?: (r: Rect) => void
  /** 功能 C：mousedown 时通知调用方（关闭自动跟随） */
  onInteractionStart?: () => void
  /**
   * 功能 C：autoFollow 阶段为 'confirm-current' —— 点击空白处不销毁预选区，
   * 而是确认当前 selection（autoFollow 已经把它定位到光标下的窗口了）。
   * 默认 'default'：点击空白处 → 全屏选区。
   */
  clickBehavior?: 'default' | 'confirm-current'
  /** false：标注/滚动阶段，不再响应框选与调整 */
  interactive: boolean
  /** 是否显示 40% 黑色蒙版（scroll 捕获阶段关闭） */
  showMask: boolean
  /** scroll 阶段虚线边框样式 */
  dashed?: boolean
  /** 是否显示选区尺寸；滚动采集时关闭，避免徽标进入选区画面。 */
  showBadge?: boolean
}

export function SelectionOverlay(props: SelectionOverlayProps): React.JSX.Element {
  const {
    screenWidth,
    screenHeight,
    selection,
    onSelectionChange,
    onSelectionConfirmed,
    onSelectionDoubleClick,
    onInteractionStart,
    clickBehavior = 'default',
    interactive,
    showMask,
    dashed = false,
    showBadge = true
  } = props

  const [drag, setDrag] = useState<DragState | null>(null)
  const dragRef = useRef<DragState | null>(null)
  dragRef.current = drag
  const selRef = useRef<Rect | null>(selection)
  selRef.current = selection
  /** mouseup 时的鼠标位置（mousemove 中持续更新） */
  const lastPointRef = useRef<Point>({ x: 0, y: 0 })

  // 拖拽期间挂 window 级监听
  useEffect(() => {
    if (!drag) return

    const onMove = (e: MouseEvent): void => {
      const d = dragRef.current
      if (!d) return
      const mx = clamp(e.clientX, 0, screenWidth)
      const my = clamp(e.clientY, 0, screenHeight)
      lastPointRef.current = { x: mx, y: my }
      if (d.type === 'create') {
        onSelectionChange(
          normalize({ x: d.originX, y: d.originY, width: mx - d.originX, height: my - d.originY })
        )
      } else {
        onSelectionChange(applyResize(d.orig, d.handle, mx - d.startX, my - d.startY))
      }
    }

    const onUp = (): void => {
      const d = dragRef.current
      const cur = lastPointRef.current
      setDrag(null)
      if (!d) return
      if (d.type === 'resize') return // resize 路径不由本函数裁决
      const sel = selRef.current
      // 用纯函数裁决 mouseup
      const intent = resolveDragIntent(
        { x: d.originX, y: d.originY },
        cur,
        d.baseSel,
        sel,
        d.insideSel ? 'inside-sel' : 'outside-sel',
        clickBehavior,
        screenWidth,
        screenHeight
      )
      if (intent.action === 'keep') return
      if (intent.action === 'confirm') {
        // 若 currentSel 与 newSel 不是同一引用，sync 一次（修正 mousemove 抖动）
        if (intent.newSel !== sel) onSelectionChange(intent.newSel)
        onSelectionConfirmed(intent.newSel)
        return
      }
      // fullscreen
      onSelectionChange(intent.newSel)
      onSelectionConfirmed(intent.newSel)
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [drag, onSelectionChange, onSelectionConfirmed, screenWidth, screenHeight, clickBehavior])

  const startCreate = useCallback(
    (e: React.MouseEvent): void => {
      if (!interactive || e.button !== 0) return
      // 功能 C：通知调用方关闭自动跟随
      onInteractionStart?.()
      const cur = selRef.current
      const insideSel = !!cur && containsPoint(cur, { x: e.clientX, y: e.clientY })
      // outside-sel：清空 sel 进入"自由框选"（保持原行为）
      // inside-sel：保留 sel 视觉，延迟到 mouseup 决定
      if (!insideSel) onSelectionChange(null)
      lastPointRef.current = { x: e.clientX, y: e.clientY }
      setDrag({ type: 'create', originX: e.clientX, originY: e.clientY, insideSel, baseSel: cur })
    },
    [interactive, onSelectionChange, onInteractionStart]
  )

  const startResize = useCallback(
    (dir: HandleDir) =>
      (e: React.MouseEvent): void => {
        if (!interactive || !selection || e.button !== 0) return
        e.stopPropagation()
        lastPointRef.current = { x: e.clientX, y: e.clientY }
        setDrag({ type: 'resize', handle: dir, startX: e.clientX, startY: e.clientY, orig: selection })
      },
    [interactive, selection]
  )

  const maskColor = 'rgba(0,0,0,0.4)'
  const sel = selection

  return (
    <div
      className="absolute inset-0"
      style={{ cursor: interactive ? 'crosshair' : 'default' }}
      onMouseDown={startCreate}
    >
      {/* 蒙版：无选区时全屏，有选区时四块围合 */}
      {showMask &&
        (sel ? (
          <>
            <div className="absolute" style={{ left: 0, top: 0, width: screenWidth, height: sel.y, background: maskColor }} />
            <div className="absolute" style={{ left: 0, top: sel.y + sel.height, width: screenWidth, height: Math.max(0, screenHeight - sel.y - sel.height), background: maskColor }} />
            <div className="absolute" style={{ left: 0, top: sel.y, width: sel.x, height: sel.height, background: maskColor }} />
            <div className="absolute" style={{ left: sel.x + sel.width, top: sel.y, width: Math.max(0, screenWidth - sel.x - sel.width), height: sel.height, background: maskColor }} />
          </>
        ) : (
          <div className="absolute inset-0" style={{ background: maskColor }} />
        ))}

      {/* 选区边框 + 子选区拖拽区 + 手柄 + 尺寸徽标 */}
      {sel && (
        <>
          <div
            className="absolute"
            style={{
              left: sel.x,
              top: sel.y,
              width: sel.width,
              height: sel.height,
              border: dashed ? 'none' : `1.5px solid ${TOKENS.primary}`,
              outline: dashed ? `2px dashed ${TOKENS.primary}` : 'none',
              boxShadow: showMask ? '0 0 0 1px rgba(255,255,255,0.35) inset' : 'none',
              // 选区内部已变成"拖出子选区"语义，cursor 与外层保持一致
              cursor: interactive ? 'crosshair' : 'default'
            }}
            onMouseDown={startCreate}
            onDoubleClick={(e) => {
              // 双击预设/已有选区即确认（框内 mousedown 走 create 且父层 root div
              // 与本 div 都接到事件，但 create 内已统一处理 insideSel，行为一致）
              if (!interactive || !onSelectionDoubleClick) return
              e.stopPropagation()
              onSelectionDoubleClick(sel)
            }}
          />

          {/* 四条边带：边框任意位置均可按下拖拽缩放（中点/角点把手在其之上优先命中） */}
          {interactive && (
            <>
              <div
                className="absolute"
                style={{
                  left: sel.x,
                  top: sel.y - EDGE,
                  width: sel.width,
                  height: 2 * EDGE,
                  cursor: 'ns-resize'
                }}
                onMouseDown={(e) => {
                  e.stopPropagation()
                  startResize('n')(e)
                }}
              />
              <div
                className="absolute"
                style={{
                  left: sel.x,
                  top: sel.y + sel.height - EDGE,
                  width: sel.width,
                  height: 2 * EDGE,
                  cursor: 'ns-resize'
                }}
                onMouseDown={(e) => {
                  e.stopPropagation()
                  startResize('s')(e)
                }}
              />
              <div
                className="absolute"
                style={{
                  left: sel.x - EDGE,
                  top: sel.y,
                  width: 2 * EDGE,
                  height: sel.height,
                  cursor: 'ew-resize'
                }}
                onMouseDown={(e) => {
                  e.stopPropagation()
                  startResize('w')(e)
                }}
              />
              <div
                className="absolute"
                style={{
                  left: sel.x + sel.width - EDGE,
                  top: sel.y,
                  width: 2 * EDGE,
                  height: sel.height,
                  cursor: 'ew-resize'
                }}
                onMouseDown={(e) => {
                  e.stopPropagation()
                  startResize('e')(e)
                }}
              />
            </>
          )}

          {interactive &&
            HANDLE_DIRS.map((dir) => {
              const p = handlePos(dir, sel)
              return (
                <div
                  key={dir}
                  className="absolute rounded-sm bg-white"
                  style={{
                    left: p.x - 4,
                    top: p.y - 4,
                    width: 8,
                    height: 8,
                    border: `1.5px solid ${TOKENS.primary}`,
                    cursor: HANDLE_CURSORS[dir]
                  }}
                  onMouseDown={startResize(dir)}
                />
              )
            })}

          {/* 尺寸徽标 */}
          {showBadge && (
            <div
              className="absolute rounded-ctrl bg-ink/80 px-2 py-0.5 text-xs text-white"
              style={{
                left: clamp(sel.x, 4, screenWidth - 90),
                top: sel.y > 28 ? sel.y - 26 : sel.y + 6
              }}
            >
              {Math.round(sel.width)} × {Math.round(sel.height)}
            </div>
          )}
        </>
      )}
    </div>
  )
}
