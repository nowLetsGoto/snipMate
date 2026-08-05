/**
 * 贴图窗口：无边框置顶展示 + 悬停控制条 + 滚轮 / 双指捏合缩放贴图内容 + 右键原生菜单 + 再标注。
 * 透明度由悬停控制条上的滑块调节（不再占用 Ctrl+滚轮 / 双指捏合）。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AnnotationStyle, AnnotationTool, PinWindowState, TranslateResult } from '@shared/types'
import {
  DEFAULT_SETTINGS,
  PIN_BORDER_WIDTH,
  PIN_PINCH_MAX_STEP,
  PIN_PINCH_STEP,
  TOKENS
} from '@shared/constants'
import { AnnotationCanvas } from '@renderer/components/AnnotationCanvas'
import { AnnotationToolbar } from '@renderer/components/AnnotationToolbar'
import { TranslatePanel, type TranslatePanelResizeEdge } from '@renderer/components/TranslatePanel'
import { exportComposite, useAnnotations } from '@renderer/components/useAnnotations'
import {
  shouldZoomPinFromWheel,
  zoomBoundsAroundCenter,
  type ZoomBounds
} from './zoom-utils'

type PinMode = 'view' | 'annotate'

/** 译文面板不参与贴图缩放，主窗口额外为它预留这段 DIP 宽度。 */
const TRANSLATE_PANEL_WIDTH = 320
const TRANSLATE_PANEL_GAP = 12
const TRANSLATE_PANEL_MIN_WIDTH = 220
const TRANSLATE_PANEL_MAX_WIDTH = 640
const TRANSLATE_PANEL_MIN_HEIGHT = 160
const TRANSLATE_PANEL_MAX_HEIGHT = 900

interface TranslatePanelRect {
  /** 相对图片右边缘的横向间距。 */
  x: number
  /** 相对贴图窗口顶部的纵向位置。 */
  y: number
  width: number
  height: number
}

function useWindowSize(): { width: number; height: number } {
  const [size, setSize] = useState({ width: window.innerWidth, height: window.innerHeight })
  useEffect(() => {
    const onResize = (): void => setSize({ width: window.innerWidth, height: window.innerHeight })
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  return size
}

export function PinApp(): React.JSX.Element {
  const ctx = useMemo(() => window.snip.getWindowContext(), [])
  const [pin, setPin] = useState<PinWindowState | null>(null)
  const [mode, setMode] = useState<PinMode>('view')
  const [hover, setHover] = useState(false)
  const [opacity, setOpacity] = useState(1)
  const [activeTool, setActiveTool] = useState<AnnotationTool | null>('rect')
  const [style, setStyle] = useState<AnnotationStyle>({ ...DEFAULT_SETTINGS.annotation, stroke: DEFAULT_SETTINGS.annotation.color })
  /** 译文面板状态 */
  const [translate, setTranslate] = useState<{
    open: boolean
    loading: boolean
    result: TranslateResult | null
  }>({ open: false, loading: false, result: null })
  /** 译文展开时，左侧图片视口保持原尺寸，避免底图被额外面板宽度拉伸。 */
  const [imageViewport, setImageViewport] = useState({
    width: window.innerWidth,
    height: window.innerHeight
  })
  const imageViewportRef = useRef(imageViewport)
  const previousImageViewportRef = useRef(imageViewport)
  const restoreTranslateWindowRef = useRef(false)
  const [translatePanelRect, setTranslatePanelRect] = useState<TranslatePanelRect>(() => ({
    x: TRANSLATE_PANEL_GAP,
    y: 0,
    width: TRANSLATE_PANEL_WIDTH,
    height: Math.min(620, Math.max(TRANSLATE_PANEL_MIN_HEIGHT, Math.round(window.innerHeight * 0.8)))
  }))
  const translatePanelRectRef = useRef(translatePanelRect)
  const panelResizeRef = useRef<{
    edge: TranslatePanelResizeEdge
    startX: number
    startY: number
    rect: TranslatePanelRect
  } | null>(null)
  const panelResizeCleanupRef = useRef<(() => void) | null>(null)
  /** 只接收最后一次翻译请求，避免连续点击后旧响应覆盖新结果。 */
  const translateRequestRef = useRef(0)
  /** 当前底图 dataURL 引用（供右键/按钮触发翻译时读取最新值） */
  const pinDataUrlRef = useRef<string | null>(null)
  useEffect(() => {
    pinDataUrlRef.current = pin?.dataURL ?? null
  }, [pin])
  const windowSize = useWindowSize()

  // 普通状态下跟随用户手动调整的贴图尺寸；关闭译文时等待窗口恢复后再吸收新尺寸。
  useEffect(() => {
    if (translate.open) return
    const current = imageViewportRef.current
    if (restoreTranslateWindowRef.current && windowSize.width > current.width) return
    restoreTranslateWindowRef.current = false
    const next = { width: windowSize.width, height: windowSize.height }
    imageViewportRef.current = next
    setImageViewport(next)
  }, [translate.open, windowSize])

  useEffect(() => {
    translatePanelRectRef.current = translatePanelRect
  }, [translatePanelRect])

  // 贴图缩放时按相同比例调整译文面板，保持两块内容的视觉比例；面板手动调整不会触发此逻辑。
  useEffect(() => {
    const previous = previousImageViewportRef.current
    previousImageViewportRef.current = imageViewport
    if (!translate.open || previous.width <= 0 || previous.height <= 0) return
    if (previous.width === imageViewport.width && previous.height === imageViewport.height) return
    const widthScale = imageViewport.width / previous.width
    const heightScale = imageViewport.height / previous.height
    const current = translatePanelRectRef.current
    const next = {
      ...current,
      width: Math.min(TRANSLATE_PANEL_MAX_WIDTH, Math.max(TRANSLATE_PANEL_MIN_WIDTH, Math.round(current.width * widthScale))),
      height: Math.min(TRANSLATE_PANEL_MAX_HEIGHT, Math.max(TRANSLATE_PANEL_MIN_HEIGHT, Math.round(current.height * heightScale)))
    }
    translatePanelRectRef.current = next
    setTranslatePanelRect(next)
  }, [imageViewport, translate.open])

  // 译文面板必须在 BrowserWindow 边界内，打开时扩宽窗口，关闭时恢复到原贴图尺寸。
  useEffect(() => {
    if (!pin) return
    if (!translate.open && !restoreTranslateWindowRef.current) return
    if (panelResizeRef.current) return
    const image = imageViewportRef.current
    const panel = translatePanelRectRef.current
    const width = translate.open ? image.width + panel.x + panel.width : image.width
    const height = translate.open ? Math.max(image.height, panel.y + panel.height) : image.height
    if (translate.open) restoreTranslateWindowRef.current = true
    if (Math.abs(window.innerWidth - width) < 2 && Math.abs(window.innerHeight - height) < 2) return
    void window.snip.updatePin(pin.windowId, { size: { width, height } })
  }, [pin, translate.open, imageViewport.width, imageViewport.height, translatePanelRect])

  const annotations = useAnnotations()
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const naturalRef = useRef({ width: 1, height: 1 })
  // 手动拖拽（app-region: drag 会吞掉滚轮/右键事件，故不使用）
  const dragRef = useRef<{ sx: number; sy: number; wx: number; wy: number } | null>(null)
  const rafPendingRef = useRef(false)

  // ---------- 初始化 ----------

  useEffect(() => {
    const offInit = window.snip.onPinInit((s) => {
      setPin(s)
      setOpacity(s.opacity)
      annotations.reset(s.shapes)
    })
    void window.snip.getSettings().then((s) => {
      setStyle({ stroke: s.annotation.color, strokeWidth: s.annotation.strokeWidth })
    })
    return offInit
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // 底图 canvas（物理像素）：合成 / 马赛克取样源
  useEffect(() => {
    if (!pin) return
    const img = new Image()
    img.onload = (): void => {
      naturalRef.current = { width: img.naturalWidth, height: img.naturalHeight }
      const canvas = document.createElement('canvas')
      canvas.width = img.naturalWidth
      canvas.height = img.naturalHeight
      canvas.getContext('2d')?.drawImage(img, 0, 0)
      baseCanvasRef.current = canvas
    }
    img.src = pin.dataURL
  }, [pin])

  // ---------- 合成与复制 ----------

  /** 当前显示尺寸下的 DIP → 物理像素倍率 */
  const displayScale = useCallback((): number => {
    return naturalRef.current.width / Math.max(1, imageViewportRef.current.width)
  }, [])

  const copyComposite = useCallback(async (): Promise<void> => {
    if (!baseCanvasRef.current) return
    const sf = displayScale()
    const dataURL = await exportComposite(
      baseCanvasRef.current,
      {
        x: 0,
        y: 0,
        width: imageViewportRef.current.width,
        height: imageViewportRef.current.height
      },
      sf,
      annotations.shapes
    )
    await window.snip.copyImage(dataURL)
  }, [annotations.shapes, displayScale])

  const copyCompositeRef = useRef(copyComposite)
  copyCompositeRef.current = copyComposite

  /** 触发翻译：识别图中文字并翻译 */
  const handleTranslate = useCallback((): void => {
    const dataURL = pinDataUrlRef.current
    if (!dataURL) return
    const requestId = ++translateRequestRef.current
    setTranslate({ open: true, loading: true, result: null })
    void window.snip
      .translateImage(dataURL)
      .then((res) => {
        if (requestId !== translateRequestRef.current) return
        setTranslate({ open: true, loading: false, result: res })
      })
      .catch((e: unknown) => {
        if (requestId !== translateRequestRef.current) return
        const message = e instanceof Error ? e.message : String(e)
        setTranslate({
          open: true,
          loading: false,
          result: { source: '', target: '', from: '', to: '', error: `翻译失败：${message}` }
        })
      })
  }, [])

  // 主进程事件：右键菜单"复制" / "标注" / "翻译"
  useEffect(() => {
    const offCopy = window.snip.onPinRequestCopy(() => {
      void copyCompositeRef.current()
    })
    const offAnnotate = window.snip.onReAnnotate(() => {
      setMode('annotate')
    })
    const offTranslate = window.snip.onTranslate(() => {
      handleTranslate()
    })
    return () => {
      offCopy()
      offAnnotate()
      offTranslate()
    }
  }, [handleTranslate])

  // ---------- 交互 ----------

  // 滚轮 / 双指捏合缩放贴图内容（原生非被动监听 + rAF 合并）
  const wheelRafRef = useRef<number | null>(null)
  const wheelAccRef = useRef<{ x: number; y: number } | null>(null)
  /** 最近一次已提交/计划提交的窗口几何，避免 resize IPC 尚未回写时重复使用旧尺寸。 */
  const zoomBoundsRef = useRef<ZoomBounds | null>(null)
  const zoomPendingCountRef = useRef(0)

  useEffect(() => {
    if (!pin) {
      zoomBoundsRef.current = null
      return
    }
    const syncBounds = (): void => {
      // 没有待处理的缩放帧时，吸收用户手动调整窗口尺寸后的真实 bounds。
      if (wheelRafRef.current !== null || zoomPendingCountRef.current > 0) return
      zoomBoundsRef.current = {
        x: window.screenX,
        y: window.screenY,
        width: imageViewportRef.current.width,
        height: imageViewportRef.current.height
      }
    }
    syncBounds()
    window.addEventListener('resize', syncBounds)
    return () => window.removeEventListener('resize', syncBounds)
  }, [pin])

  useEffect(() => {
    if (!pin) return
    const onWheel = (e: WheelEvent): void => {
      if (mode === 'annotate') return
      const target = e.target instanceof Element ? e.target : null
      const useForZoom = shouldZoomPinFromWheel({
        insideTranslateScroll: Boolean(target?.closest('[data-translate-scroll]')),
        zoomModifier: e.ctrlKey || e.metaKey
      })
      // 可滚动译文区保留普通 wheel；Ctrl/Command + wheel 或触控板捏合仍缩放贴图。
      if (!useForZoom) return
      // 非被动监听 → 可以阻止页面滚动/缩放
      e.preventDefault()
      // 合并本帧内的多次 wheel 事件
      const acc = wheelAccRef.current ?? { x: 0, y: 0 }
      acc.x += e.deltaX
      acc.y += e.deltaY
      wheelAccRef.current = acc
      if (wheelRafRef.current !== null) return
      wheelRafRef.current = requestAnimationFrame(() => {
        wheelRafRef.current = null
        const a = wheelAccRef.current
        wheelAccRef.current = null
        if (!a || !pin) return
        const current = zoomBoundsRef.current ?? {
          x: window.screenX,
          y: window.screenY,
          width: imageViewportRef.current.width,
          height: imageViewportRef.current.height
        }
        // 滚轮 / 双指捏合（wheel 带 ctrlKey）统一以贴图中心缩放。
        // factor = 1 - deltaY * PIN_PINCH_STEP，钳到 [1-MAX_STEP, 1+MAX_STEP]
        let factor = 1 - a.y * PIN_PINCH_STEP
        factor = Math.max(1 - PIN_PINCH_MAX_STEP, Math.min(1 + PIN_PINCH_MAX_STEP, factor))
        const width = Math.max(40, Math.round(current.width * factor))
        const height = Math.max(40, Math.round(width * current.height / Math.max(1, current.width)))
        const centered = zoomBoundsAroundCenter(current, { width, height })
        const nextImage = { width: centered.size.width, height: centered.size.height }
        imageViewportRef.current = nextImage
        setImageViewport(nextImage)
        // zoomBoundsRef 始终只保存贴图视口；翻译面板属于窗口外框，不能参与下一次缩放基准。
        const panel = translatePanelRectRef.current
        const panelWindowWidth = translate.open ? panel.x + panel.width : 0
        const panelWindowHeight = translate.open ? panel.y + panel.height : 0
        zoomBoundsRef.current = {
          ...centered.position,
          ...nextImage
        }
        zoomPendingCountRef.current += 1
        const markZoomComplete = (): void => {
          zoomPendingCountRef.current = Math.max(0, zoomPendingCountRef.current - 1)
        }
        void window.snip
          .updatePin(pin.windowId, {
            position: centered.position,
            size: {
              width: translate.open ? nextImage.width + panelWindowWidth : nextImage.width,
              height: translate.open ? Math.max(nextImage.height, panelWindowHeight) : nextImage.height
            }
          })
          .then(markZoomComplete, () => {
            zoomBoundsRef.current = null
            markZoomComplete()
          })
      })
    }
    window.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      window.removeEventListener('wheel', onWheel)
      if (wheelRafRef.current !== null) {
        cancelAnimationFrame(wheelRafRef.current)
        wheelRafRef.current = null
      }
      wheelAccRef.current = null
    }
  }, [pin, mode, translate.open])

  // ---------- 手动拖拽窗口 ----------

  const handleDragStart = useCallback(
    (e: React.MouseEvent): void => {
      if (mode === 'annotate' || e.button !== 0) return
      // 拖动会改变窗口中心，下一次缩放应重新读取真实位置。
      zoomBoundsRef.current = null
      dragRef.current = { sx: e.screenX, sy: e.screenY, wx: window.screenX, wy: window.screenY }
    },
    [mode]
  )

  useEffect(() => {
    const onMove = (e: MouseEvent): void => {
      const d = dragRef.current
      if (!d || !pin || rafPendingRef.current) return
      rafPendingRef.current = true
      const x = d.wx + (e.screenX - d.sx)
      const y = d.wy + (e.screenY - d.sy)
      requestAnimationFrame(() => {
        rafPendingRef.current = false
        if (dragRef.current) {
          void window.snip.updatePin(pin.windowId, { position: { x, y } })
        }
      })
    }
    const onUp = (): void => {
      dragRef.current = null
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [pin])

  const handleContextMenu = useCallback(
    (e: React.MouseEvent): void => {
      e.preventDefault()
      if (pin && mode === 'view') {
        window.snip.showPinContextMenu(pin.windowId)
      }
    },
    [pin, mode]
  )

  const handleOpacityInput = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>): void => {
      if (!pin) return
      const next = Number(e.target.value) / 100
      setOpacity(next)
      void window.snip.updatePin(pin.windowId, { opacity: next })
    },
    [pin]
  )

  const finishAnnotate = useCallback((): void => {
    if (!pin) return
    void window.snip.updatePin(pin.windowId, { shapes: annotations.shapes })
    // 同步本地基线：否则下次"取消标注"会回滚到初始快照，丢失本次已确认的标注
    setPin((p) => (p ? { ...p, shapes: annotations.shapes } : p))
    setMode('view')
  }, [pin, annotations.shapes])

  const cancelAnnotate = useCallback((): void => {
    annotations.reset(pin?.shapes ?? [])
    setMode('view')
  }, [annotations, pin])

  const closeSelf = useCallback((): void => {
    if (pin) window.snip.closePin(pin.windowId)
  }, [pin])

  const closeTranslate = useCallback((): void => {
    translateRequestRef.current += 1
    restoreTranslateWindowRef.current = true
    setTranslate((t) => ({ ...t, open: false, loading: false }))
  }, [])

  const handlePanelResizeStart = useCallback(
    (edge: TranslatePanelResizeEdge, event: React.PointerEvent<HTMLSpanElement>): void => {
      event.preventDefault()
      event.stopPropagation()
      event.currentTarget.setPointerCapture(event.pointerId)
      panelResizeCleanupRef.current?.()

      const start = translatePanelRectRef.current
      panelResizeRef.current = {
        edge,
        startX: event.clientX,
        startY: event.clientY,
        rect: start
      }
      // 先给拖拽方向预留最大空间，避免指针刚到窗口边缘就无法继续调整。
      if (pin && translate.open) {
        const reserveWidth = imageViewportRef.current.width + start.x + (edge.includes('e') || edge.includes('w') ? TRANSLATE_PANEL_MAX_WIDTH : start.width)
        const reserveHeight = Math.max(
          imageViewportRef.current.height,
          start.y + (edge.includes('n') || edge.includes('s') ? TRANSLATE_PANEL_MAX_HEIGHT : start.height)
        )
        void window.snip.updatePin(pin.windowId, { size: { width: reserveWidth, height: reserveHeight } })
      }

      const onMove = (moveEvent: PointerEvent): void => {
        const active = panelResizeRef.current
        if (!active) return
        const dx = moveEvent.clientX - active.startX
        const dy = moveEvent.clientY - active.startY
        const { edge: activeEdge, rect: initial } = active
        const right = initial.x + initial.width
        const bottom = initial.y + initial.height
        let x = initial.x
        let y = initial.y
        let width = initial.width
        let height = initial.height

        if (activeEdge.includes('w')) {
          const requestedX = initial.x + dx
          if (requestedX < 4) {
            x = 4
            width = Math.min(TRANSLATE_PANEL_MAX_WIDTH, Math.max(TRANSLATE_PANEL_MIN_WIDTH, initial.width - dx))
          } else {
            x = Math.min(right - TRANSLATE_PANEL_MIN_WIDTH, requestedX)
            width = right - x
          }
        } else if (activeEdge.includes('e')) {
          width = Math.min(TRANSLATE_PANEL_MAX_WIDTH, Math.max(TRANSLATE_PANEL_MIN_WIDTH, initial.width + dx))
        }
        if (activeEdge.includes('n')) {
          const requestedY = initial.y + dy
          if (requestedY < 0) {
            y = 0
            height = Math.min(TRANSLATE_PANEL_MAX_HEIGHT, Math.max(TRANSLATE_PANEL_MIN_HEIGHT, initial.height - dy))
          } else {
            y = Math.min(bottom - TRANSLATE_PANEL_MIN_HEIGHT, requestedY)
            height = bottom - y
          }
        } else if (activeEdge.includes('s')) {
          height = Math.min(TRANSLATE_PANEL_MAX_HEIGHT, Math.max(TRANSLATE_PANEL_MIN_HEIGHT, initial.height + dy))
        }

        const next = { x, y, width, height }
        translatePanelRectRef.current = next
        setTranslatePanelRect(next)
      }
      const onUp = (): void => {
        const finalRect = translatePanelRectRef.current
        panelResizeRef.current = null
        panelResizeCleanupRef.current?.()
        if (pin && translate.open) {
          void window.snip.updatePin(pin.windowId, {
            size: {
              width: imageViewportRef.current.width + finalRect.x + finalRect.width,
              height: Math.max(imageViewportRef.current.height, finalRect.y + finalRect.height)
            }
          })
        }
      }
      const cleanup = (): void => {
        window.removeEventListener('pointermove', onMove)
        window.removeEventListener('pointerup', onUp)
        if (panelResizeCleanupRef.current === cleanup) panelResizeCleanupRef.current = null
      }
      panelResizeCleanupRef.current = cleanup
      window.addEventListener('pointermove', onMove)
      window.addEventListener('pointerup', onUp)
    },
    [pin, translate.open]
  )

  useEffect(() => {
    return () => panelResizeCleanupRef.current?.()
  }, [])

  // ---------- Esc 关闭/取消 ----------

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return
      if (mode === 'annotate') {
        cancelAnnotate()
      } else if (mode === 'view') {
        closeSelf()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mode, cancelAnnotate, closeSelf])

  if (!pin) {
    return <div className="h-screen w-screen" />
  }

  const annotating = mode === 'annotate'

  return (
    <div
      className="relative h-screen w-screen overflow-visible"
    >
      <div
        className="absolute left-0 top-0 overflow-hidden rounded-pin"
        style={{
          width: imageViewport.width,
          height: imageViewport.height,
          boxShadow: '0 4px 16px rgba(0,0,0,0.08)',
          border: `${PIN_BORDER_WIDTH}px solid ${TOKENS.primary}`,
          boxSizing: 'border-box',
          cursor: annotating ? 'default' : 'grab'
        }}
        onMouseDown={handleDragStart}
        onDoubleClick={closeSelf}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onContextMenu={handleContextMenu}
      >
        <img
          src={pin.dataURL}
          alt=""
          draggable={false}
          className="pointer-events-none absolute inset-0 h-full w-full rounded-pin"
        />

      {/* 已保存的追加标注（视图模式静态渲染） + 标注模式画布 */}
      <div
        className="absolute inset-0"
        style={{ pointerEvents: annotating ? 'auto' : 'none' }}
      >
        <AnnotationCanvas
          width={imageViewport.width}
          height={imageViewport.height}
          shapes={annotations.shapes}
          activeTool={annotating ? activeTool : null}
          style={style}
          scaleFactor={displayScale()}
          baseCanvas={baseCanvasRef.current}
          baseOffset={{ x: 0, y: 0 }}
          onAddShape={annotations.addShape}
          onUpdateShape={annotations.updateShape}
          onRemoveShape={annotations.removeShape}
        />
      </div>

      {/* 悬停控制条（视图模式） */}
      {!annotating && (
        <div
          className="absolute left-0 right-0 top-0 flex items-center justify-end gap-1 px-2 py-1.5 transition-opacity duration-200"
          style={{
            opacity: hover ? 1 : 0,
            background: 'linear-gradient(to bottom, rgba(45,55,72,0.45), transparent)'
          }}
          onMouseDown={(e) => e.stopPropagation()}
        >
          <input
            type="range"
            min={20}
            max={100}
            value={Math.round(opacity * 100)}
            onChange={handleOpacityInput}
            title="透明度"
            className="mr-1 h-1 w-16 cursor-pointer accent-white"
          />
          <button
            type="button"
            title="复制"
            className="flex h-6 w-6 items-center justify-center rounded-ctrl text-white transition-colors hover:bg-white/20"
            onClick={() => void copyComposite()}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <rect x="9" y="9" width="11" height="11" rx="2" />
              <path d="M7 15H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v1" />
            </svg>
          </button>
          <button
            type="button"
            title="标注"
            className="flex h-6 w-6 items-center justify-center rounded-ctrl text-white transition-colors hover:bg-white/20"
            onClick={() => setMode('annotate')}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M17 3a2.8 2.8 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />
            </svg>
          </button>
          <button
            type="button"
            title="翻译"
            className="flex h-6 w-6 items-center justify-center rounded-ctrl text-white transition-colors hover:bg-white/20"
            onClick={handleTranslate}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none">
              <path d="M12.87 15.07l-2.54-2.51.03-.03c1.74-1.94 2.98-4.17 3.71-6.53H17V4h-7V2H8v2H1v2h11.17C11.5 7.92 10.44 9.75 9 11.35c-.93-1.03-1.7-2.16-2.31-3.41l-2.04.57C6.57 10.74 8.14 13.05 10.4 14.87l-5.09 5.02L4 19l5-5 3.11 3.11.76-1.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z" />
            </svg>
          </button>
          <button
            type="button"
            title="关闭"
            className="flex h-6 w-6 items-center justify-center rounded-ctrl text-white transition-colors hover:bg-danger/80"
            onClick={closeSelf}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <path d="m6 6 12 12M18 6 6 18" />
            </svg>
          </button>
        </div>
      )}

      {/* 再标注模式工具条（底部居中） */}
      {annotating && (
        <div className="absolute bottom-2 left-1/2 -translate-x-1/2" style={{ zIndex: 40 }}>
          <AnnotationToolbar
            compact
            activeTool={activeTool}
            onToolChange={setActiveTool}
            style={style}
            onStyleChange={setStyle}
            canUndo={annotations.canUndo}
            onUndo={annotations.undo}
            onDone={finishAnnotate}
            onCancel={cancelAnnotate}
          />
        </div>
      )}

      </div>

      {/* 译文面板独占右侧空间，不覆盖贴图。 */}
      {translate.open && (
        <TranslatePanel
          left={imageViewport.width + translatePanelRect.x}
          top={translatePanelRect.y}
          width={translatePanelRect.width}
          height={translatePanelRect.height}
          onResizeStart={handlePanelResizeStart}
          loading={translate.loading}
          result={translate.result}
          onClose={closeTranslate}
          onOpenSettings={() => {
            closeTranslate()
            window.snip.openSettings()
          }}
        />
      )}
    </div>
  )
}
