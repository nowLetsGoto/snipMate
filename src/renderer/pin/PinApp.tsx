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
import { TranslatePanel } from '@renderer/components/TranslatePanel'
import { exportComposite, useAnnotations } from '@renderer/components/useAnnotations'
import {
  shouldZoomPinFromWheel,
  zoomBoundsAroundCenter,
  type ZoomBounds
} from './zoom-utils'

type PinMode = 'view' | 'annotate'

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
  /** 只接收最后一次翻译请求，避免连续点击后旧响应覆盖新结果。 */
  const translateRequestRef = useRef(0)
  /** 当前底图 dataURL 引用（供右键/按钮触发翻译时读取最新值） */
  const pinDataUrlRef = useRef<string | null>(null)
  useEffect(() => {
    pinDataUrlRef.current = pin?.dataURL ?? null
  }, [pin])
  const windowSize = useWindowSize()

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
    return naturalRef.current.width / Math.max(1, window.innerWidth)
  }, [])

  const copyComposite = useCallback(async (): Promise<void> => {
    if (!baseCanvasRef.current) return
    const sf = displayScale()
    const dataURL = await exportComposite(
      baseCanvasRef.current,
      { x: 0, y: 0, width: window.innerWidth, height: window.innerHeight },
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
        width: window.innerWidth,
        height: window.innerHeight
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
          width: window.innerWidth,
          height: window.innerHeight
        }
        // 滚轮 / 双指捏合（wheel 带 ctrlKey）统一以贴图中心缩放。
        // factor = 1 - deltaY * PIN_PINCH_STEP，钳到 [1-MAX_STEP, 1+MAX_STEP]
        let factor = 1 - a.y * PIN_PINCH_STEP
        factor = Math.max(1 - PIN_PINCH_MAX_STEP, Math.min(1 + PIN_PINCH_MAX_STEP, factor))
        const width = Math.max(40, Math.round(current.width * factor))
        const height = Math.max(40, Math.round(width * current.height / Math.max(1, current.width)))
        const centered = zoomBoundsAroundCenter(current, { width, height })
        zoomBoundsRef.current = { ...centered.position, ...centered.size }
        zoomPendingCountRef.current += 1
        const markZoomComplete = (): void => {
          zoomPendingCountRef.current = Math.max(0, zoomPendingCountRef.current - 1)
        }
        void window.snip.updatePin(pin.windowId, centered).then(markZoomComplete, () => {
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
  }, [pin, mode])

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
      className="relative h-screen w-screen overflow-hidden rounded-pin"
      style={{
        boxShadow: '0 4px 16px rgba(0,0,0,0.08)',
        border: `${PIN_BORDER_WIDTH}px solid ${TOKENS.primary}`,
        boxSizing: 'border-box',
        cursor: annotating ? 'default' : 'grab'
      }}
      onMouseDown={handleDragStart}
      onDoubleClick={() => {
        // 双击贴图任意区域快速关闭（包括翻译面板和标注画布）。
        closeSelf()
      }}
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
          width={windowSize.width}
          height={windowSize.height}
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

      {/* 译文面板（OCR 识别 + 翻译结果，叠加显示，不破坏原图） */}
      {translate.open && (
        <TranslatePanel
          loading={translate.loading}
          result={translate.result}
          onClose={() => {
            translateRequestRef.current += 1
            setTranslate((t) => ({ ...t, open: false, loading: false }))
          }}
          onOpenSettings={() => {
            translateRequestRef.current += 1
            setTranslate((t) => ({ ...t, open: false }))
            window.snip.openSettings()
          }}
        />
      )}
    </div>
  )
}
