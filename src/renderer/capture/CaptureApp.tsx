/**
 * 截图遮罩流程编排：框选 → 标注 →（复制 / 保存 / 贴图）；scroll 模式：框选 → 逐帧捕获 → 拼接导出。
 * 每个显示器一个遮罩窗实例，选区不跨显示器。
 *
 * 窗池化后的两层结构（重要）：
 *   - CaptureApp：常驻壳层。遮罩窗不再随取消而销毁，而是隐藏复用，因此本层只订阅
 *     capture:init-data，并用「显示器 id + 帧时间戳」做 key 强制重挂载 CaptureSession，
 *     保证每次 F1 都拿到全新的选区 / 标注 / 滚动状态，杜绝上次会话的状态残留。
 *     同一会话内跨屏来回切换时帧时间戳不变 → 不重挂载 → 不重复解码底图。
 *   - CaptureSession：单次截图会话的全部交互与状态。
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AnnotationStyle,
  AnnotationTool,
  CaptureInitData,
  Rect
} from '@shared/types'
import type { CaptureCursorPayload } from '@shared/ipc'
import { DEFAULT_SETTINGS } from '@shared/constants'
import { AnnotationCanvas } from '@renderer/components/AnnotationCanvas'
import { AnnotationToolbar } from '@renderer/components/AnnotationToolbar'
import { exportComposite, useAnnotations } from '@renderer/components/useAnnotations'
import { ScrollCapturePanel } from './ScrollCapturePanel'
import { SelectionOverlay } from './SelectionOverlay'
import { StitchEngine, cropFrameToRegion } from './stitch'
import { selectionForPoint } from './selection-utils'
import { screenRectOf, selectionForCursor } from './cursor-utils'

type Phase = 'select' | 'annotate' | 'scroll'

const TOOLBAR_WIDTH = 600
const TOOLBAR_HEIGHT = 48

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

/** 生成默认保存文件名：SnipMate_20250731_093012.png */
function defaultFileName(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `SnipMate_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`
}

function loadImageSize(dataURL: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const img = new Image()
    img.onload = (): void => resolve({ width: img.naturalWidth, height: img.naturalHeight })
    img.onerror = (): void => reject(new Error('图片加载失败'))
    img.src = dataURL
  })
}

/**
 * 遮罩窗壳层：订阅 init-data，按会话 key 重挂载 CaptureSession。
 * 未收到 init-data（预创建的隐藏池窗）时渲染空白占位，不做任何交互。
 */
export function CaptureApp(): React.JSX.Element {
  const ctx = useMemo(() => window.snip.getWindowContext(), [])
  const [init, setInit] = useState<CaptureInitData | null>(null)

  useEffect(() => {
    const offInit = window.snip.onCaptureInit((d) => {
      if (d.frame.displayId === ctx.displayId) setInit(d)
    })
    const offReset = window.snip.onCaptureReset(() => setInit(null))
    return () => {
      offInit()
      offReset()
    }
  }, [ctx.displayId])

  if (!init) {
    return <div className="h-screen w-screen" />
  }

  return (
    <CaptureSession
      key={`${init.frame.displayId}-${init.frame.capturedAt}`}
      init={init}
      displayId={ctx.displayId}
      fallbackScaleFactor={ctx.scaleFactor}
    />
  )
}

interface CaptureSessionProps {
  init: CaptureInitData
  /** 本遮罩窗所在显示器 id（URL query 注入） */
  displayId: number | undefined
  /** init 尚未提供时的 scaleFactor 兜底（URL query 注入） */
  fallbackScaleFactor: number
}

function CaptureSession({
  init,
  displayId,
  fallbackScaleFactor
}: CaptureSessionProps): React.JSX.Element {
  const screenRect = useMemo(() => screenRectOf(init.frame.display.bounds), [init])

  // 功能 C：初始选区 —— 光标屏用命中窗口的矩形；非光标屏（cursor=null）无选区，
  // 等光标真正移入本屏时由 capture:cursor 广播驱动出现。
  const [selection, setSelection] = useState<Rect | null>(() =>
    init.cursor === null ? null : selectionForPoint(init.cursor, init.windows, screenRect)
  )
  // 业界常见流程：F1 先进入窗口自动跟随，单击 / Enter 后再进入标注。
  const [phase, setPhase] = useState<Phase>('select')
  const [confirmed, setConfirmed] = useState(false)
  const [activeTool, setActiveTool] = useState<AnnotationTool | null>(null)
  const [style, setStyle] = useState<AnnotationStyle>({
    stroke: DEFAULT_SETTINGS.annotation.color,
    strokeWidth: DEFAULT_SETTINGS.annotation.strokeWidth
  })
  const [busy, setBusy] = useState(false)
  // 滚动截图状态
  const [frameCount, setFrameCount] = useState(0)
  const [longResult, setLongResult] = useState<string | null>(null)

  // 底图解码就绪标记：选区跟随阶段也可以先接收 Enter/F3，就绪后补跑
  const [baseReady, setBaseReady] = useState(false)
  const baseReadyRef = useRef(false)
  /** 底图未就绪时暂存的出口动作，就绪后自动补跑（避免静默无反应） */
  const pendingActionRef = useRef<'copy' | 'pin' | 'save' | null>(null)
  const [pendingAction, setPendingAction] = useState(false)

  const annotations = useAnnotations()
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null)
  /** 空闲 Canvas 尚未构建时，导出动作可用它立即触发。 */
  const prepareBaseCanvasRef = useRef<(() => void) | null>(null)
  const stitchRef = useRef<StitchEngine>(new StitchEngine())

  // 功能 C：自动跟随状态机
  // 初始：true（光标移动时跟随窗口选区）；任何 mousedown 后永久 false
  const [autoFollow, setAutoFollow] = useState(true)
  const autoFollowRef = useRef(autoFollow)
  autoFollowRef.current = autoFollow
  // rAF 节流标记
  const hoverRafRef = useRef(false)
  /** 最近一次 capture:cursor 广播（rAF 回调从 ref 读取，保证永远消费最新值） */
  const cursorRef = useRef<CaptureCursorPayload | null>(null)
  // 缓存 init 数据供光标广播重新计算
  const initRef = useRef<CaptureInitData>(init)
  initRef.current = init

  const scaleFactor = init.frame.display.scaleFactor || fallbackScaleFactor
  const screenW = screenRect.width
  const screenH = screenRect.height

  // ---------- 初始化：读取默认标注样式 ----------

  useEffect(() => {
    void window.snip.getSettings().then((s) => {
      setStyle({ stroke: s.annotation.color, strokeWidth: s.annotation.strokeWidth })
    })
  }, [])

  // 同一会话内被重新激活（跨屏切回本屏）：init 引用变化但 key 不变，不重挂载，
  // 仅在仍处于自动跟随时按新的 cursor 重算一次选区（手动框选过则保留用户结果）。
  useEffect(() => {
    // 跨屏切换时窗体曾被 hide()，Chromium 会丢弃挂起的 requestAnimationFrame，
    // 导致 hoverRafRef 永久停留在 true，从而让后续所有 capture:cursor 广播在
    // `if (hoverRafRef.current) return` 处提前返回 —— 自动跟随在本屏永久失效、
    // 选区不再跟随光标。重新激活时强制清掉这个遗留标记。
    hoverRafRef.current = false
    if (!autoFollowRef.current) return
    setSelection(init.cursor === null ? null : selectionForPoint(init.cursor, init.windows, screenRect))
  }, [init, screenRect])

  // 功能 C + 跨屏跟随：主进程 16ms 轮询广播光标 → 实时重算选区（rAF 节流）。
  // 光标不在本屏时选区置空；手动交互（mousedown）后停止跟随。
  useEffect(() => {
    return window.snip.onCaptureCursor((payload) => {
      if (!autoFollowRef.current) return
      cursorRef.current = payload
      if (hoverRafRef.current) return
      hoverRafRef.current = true
      requestAnimationFrame(() => {
        hoverRafRef.current = false
        if (!autoFollowRef.current) return
        const latest = cursorRef.current
        const d = initRef.current
        if (!latest) return
        setSelection(
          selectionForCursor(
            latest.point,
            latest.displayId,
            displayId,
            d.frame.display.bounds,
            d.windows
          )
        )
      })
    })
  }, [displayId])

  // 功能 C：任何手动交互（mousedown）后永久关闭自动跟随
  const handleInteractionStart = useCallback((): void => {
    setAutoFollow(false)
  }, [])

  // 冻结帧 → 物理像素底图 canvas（裁剪/马赛克/合成取样源）
  useEffect(() => {
    if (!init.frame.dataURL) return
    let cancelled = false
    let prepared = false
    let idleId: number | null = null
    const img = new Image()
    img.decoding = 'async'
    img.onload = (): void => {
      const prepare = (): void => {
        if (cancelled || prepared) return
        prepared = true
        if (idleId !== null) window.cancelIdleCallback(idleId)
        idleId = null
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        canvas.getContext('2d')?.drawImage(img, 0, 0)
        baseCanvasRef.current = canvas
        baseReadyRef.current = true
        setBaseReady(true)
      }
      prepareBaseCanvasRef.current = prepare
      if (pendingActionRef.current) {
        prepare()
      } else {
        // 先完成底图和选区首帧，再在渲染器空闲时分配大 Canvas。
        idleId = window.requestIdleCallback(prepare, { timeout: 180 })
      }
    }
    img.src = init.frame.dataURL
    return () => {
      cancelled = true
      img.onload = null
      if (idleId !== null) window.cancelIdleCallback(idleId)
      prepareBaseCanvasRef.current = null
      baseCanvasRef.current = null
    }
  }, [init.frame.dataURL])

  // ---------- 出口动作 ----------

  const composite = useCallback(async (): Promise<string | null> => {
    if (!selection || !baseCanvasRef.current) return null
    return exportComposite(baseCanvasRef.current, selection, scaleFactor, annotations.shapes)
  }, [selection, scaleFactor, annotations.shapes])

  const doCopy = useCallback(async (): Promise<void> => {
    const dataURL = await composite()
    if (!dataURL) return
    await window.snip.copyImage(dataURL)
    window.snip.cancelCapture()
  }, [composite])

  const doSave = useCallback(async (): Promise<void> => {
    const dataURL = await composite()
    if (!dataURL) return
    // 主进程会先收起遮罩窗再弹保存对话框
    void window.snip.saveImage(dataURL, defaultFileName())
  }, [composite])

  const doPin = useCallback(async (): Promise<void> => {
    if (!selection) return
    const dataURL = await composite()
    if (!dataURL) return
    await window.snip.createPin({
      dataURL,
      size: {
        width: Math.round(selection.width * scaleFactor),
        height: Math.round(selection.height * scaleFactor)
      },
      scaleFactor,
      position: {
        x: init.frame.display.bounds.x + selection.x,
        y: init.frame.display.bounds.y + selection.y
      }
    })
    window.snip.cancelCapture()
  }, [init, selection, scaleFactor, composite])

  const doCancel = useCallback((): void => {
    // 丢弃解码窗口期内暂存的出口动作，避免 Esc 后底图就绪时又被补跑
    pendingActionRef.current = null
    setPendingAction(false)
    window.snip.cancelCapture()
  }, [])

  // ---------- 框选确认 ----------

  const handleConfirmed = useCallback(
    (r: Rect): void => {
      setConfirmed(true)
      if (init.mode === 'scroll') {
        setPhase('scroll')
        stitchRef.current.reset()
        setFrameCount(0)
        // 穿透鼠标：让用户滚动下层页面（控制条悬停时恢复接管）
        window.snip.setIgnoreMouseEvents(true)
      } else {
        setPhase('annotate')
      }
      void r
    },
    [init.mode]
  )

  // ---------- 键盘 / 全局快捷键 ----------

  const doCopyRef = useRef(doCopy)
  const doPinRef = useRef(doPin)
  const doSaveRef = useRef(doSave)
  const handleConfirmedRef = useRef(handleConfirmed)
  doCopyRef.current = doCopy
  doPinRef.current = doPin
  doSaveRef.current = doSave
  handleConfirmedRef.current = handleConfirmed

  /** 出口动作统一入口：底图未解码完时先暂存，就绪后自动补跑 */
  const requestExport = useCallback((action: 'copy' | 'pin' | 'save'): void => {
    if (!baseReadyRef.current) {
      pendingActionRef.current = action
      setPendingAction(true)
      prepareBaseCanvasRef.current?.()
      return
    }
    if (action === 'copy') void doCopyRef.current()
    else if (action === 'pin') void doPinRef.current()
    else void doSaveRef.current()
  }, [])

  // 底图就绪 → 补跑用户在解码窗口期内触发的出口动作
  useEffect(() => {
    if (!baseReady) return
    const action = pendingActionRef.current
    if (!action) return
    pendingActionRef.current = null
    setPendingAction(false)
    if (action === 'copy') void doCopyRef.current()
    else if (action === 'pin') void doPinRef.current()
    else void doSaveRef.current()
  }, [baseReady])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        doCancel()
        return
      }
      // 未确认时（scroll 模式的预选框）：Enter 确认当前选区
      if (!confirmed) {
        if (e.key === 'Enter' && selection) {
          e.preventDefault()
          handleConfirmedRef.current(selection)
        }
        return
      }
      if (e.key === 'Enter') {
        e.preventDefault()
        requestExport('copy')
      } else if (e.key === 'F3') {
        e.preventDefault()
        requestExport('pin')
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        annotations.undo()
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c') {
        e.preventDefault()
        requestExport('copy')
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [confirmed, selection, doCancel, annotations, requestExport])

  // 全局 F3 被主进程拦截时的转发（遮罩打开期间，仅可见遮罩窗收得到）
  useEffect(() => {
    return window.snip.onCaptureHotkey((p) => {
      if (p.action === 'pin' && confirmed && selection) {
        requestExport('pin')
      }
    })
  }, [confirmed, selection, requestExport])

  // ---------- 滚动截图 ----------

  const regionPhysical = useMemo((): Rect | null => {
    if (!selection) return null
    return {
      x: selection.x * scaleFactor,
      y: selection.y * scaleFactor,
      width: selection.width * scaleFactor,
      height: selection.height * scaleFactor
    }
  }, [selection, scaleFactor])

  const scrollCapture = useCallback(async (): Promise<void> => {
    if (!regionPhysical || busy) return
    setBusy(true)
    try {
      const frame = await window.snip.grabFrame(init.frame.displayId)
      const imageData = await cropFrameToRegion(frame.dataURL, regionPhysical)
      stitchRef.current.appendFrame(imageData)
      setFrameCount(stitchRef.current.frameCount)
    } catch (err) {
      console.error('[scroll] 抓帧失败：', err)
    } finally {
      setBusy(false)
    }
  }, [init, regionPhysical, busy])

  const scrollFinish = useCallback((): void => {
    try {
      const dataURL = stitchRef.current.exportLong()
      setLongResult(dataURL)
      window.snip.setIgnoreMouseEvents(false)
    } catch (err) {
      console.error('[scroll] 拼接失败：', err)
    }
  }, [])

  const scrollRestart = useCallback((): void => {
    stitchRef.current.reset()
    setFrameCount(0)
    setLongResult(null)
    window.snip.setIgnoreMouseEvents(true)
  }, [])

  const scrollCopy = useCallback(async (): Promise<void> => {
    if (!longResult) return
    await window.snip.copyImage(longResult)
    window.snip.cancelCapture()
  }, [longResult])

  const scrollSave = useCallback((): void => {
    if (!longResult) return
    void window.snip.saveImage(longResult, defaultFileName())
  }, [longResult])

  const scrollPin = useCallback(async (): Promise<void> => {
    if (!longResult || !selection) return
    const size = await loadImageSize(longResult)
    await window.snip.createPin({
      dataURL: longResult,
      size,
      scaleFactor,
      position: {
        x: init.frame.display.bounds.x + selection.x,
        y: init.frame.display.bounds.y + selection.y
      }
    })
    window.snip.cancelCapture()
  }, [longResult, init, selection, scaleFactor])

  // ---------- 布局计算 ----------

  const toolbarStyle = useMemo((): React.CSSProperties => {
    if (!selection) return { display: 'none' }
    const below = selection.y + selection.height + 12
    const top =
      below + TOOLBAR_HEIGHT < screenH ? below : Math.max(8, selection.y - TOOLBAR_HEIGHT - 12)
    const left = clamp(
      selection.x + selection.width - TOOLBAR_WIDTH,
      8,
      Math.max(8, screenW - TOOLBAR_WIDTH - 8)
    )
    return { position: 'absolute', left, top, zIndex: 30 }
  }, [selection, screenW, screenH])

  const scrollPanelStyle = useMemo((): React.CSSProperties => {
    if (!selection) return { display: 'none' }
    const below = selection.y + selection.height + 12
    const top = below + 80 < screenH ? below : Math.max(8, selection.y - 92)
    return { left: clamp(selection.x, 8, Math.max(8, screenW - 480)), top, zIndex: 30 }
  }, [selection, screenW, screenH])

  // 标注开始（选择了工具或已有图形）后锁定选区
  const selectionInteractive =
    phase !== 'scroll' && !longResult && activeTool === null && annotations.shapes.length === 0

  return (
    <div className="relative h-screen w-screen overflow-hidden">
      {/* 冻结全屏帧底图（scroll 捕获阶段隐藏，透出实时屏幕） */}
      {phase !== 'scroll' && init.frame.dataURL && (
        <img
          src={init.frame.dataURL}
          alt=""
          draggable={false}
          decoding="async"
          className="absolute inset-0 h-full w-full"
          style={{ zIndex: 0 }}
        />
      )}

      <div className="absolute inset-0" style={{ zIndex: 10 }}>
        <SelectionOverlay
          screenWidth={screenW}
          screenHeight={screenH}
          selection={selection}
          onSelectionChange={setSelection}
          onSelectionConfirmed={handleConfirmed}
          onSelectionDoubleClick={(r) => {
            if (!confirmed) handleConfirmed(r)
          }}
          onInteractionStart={handleInteractionStart}
          clickBehavior={autoFollow && !confirmed ? 'confirm-current' : 'default'}
          interactive={selectionInteractive}
          showMask={phase !== 'scroll'}
          dashed={phase === 'scroll'}
        />
      </div>

      {/* 标注画布：覆盖选区 */}
      {phase === 'annotate' && selection && (
        <div
          className="absolute"
          style={{
            left: selection.x,
            top: selection.y,
            zIndex: 20,
            pointerEvents: activeTool ? 'auto' : 'none'
          }}
        >
          <AnnotationCanvas
            width={selection.width}
            height={selection.height}
            shapes={annotations.shapes}
            activeTool={activeTool}
            style={style}
            scaleFactor={scaleFactor}
            baseCanvas={baseCanvasRef.current}
            baseOffset={{ x: selection.x, y: selection.y }}
            onAddShape={annotations.addShape}
            onUpdateShape={annotations.updateShape}
            onRemoveShape={annotations.removeShape}
          />
        </div>
      )}

      {/* 标注工具条 */}
      {phase === 'annotate' && selection && (
        <div style={toolbarStyle}>
          <AnnotationToolbar
            activeTool={activeTool}
            onToolChange={setActiveTool}
            style={style}
            onStyleChange={setStyle}
            canUndo={annotations.canUndo}
            onUndo={annotations.undo}
            onCopy={() => requestExport('copy')}
            onPin={() => requestExport('pin')}
            onSave={() => requestExport('save')}
            onCancel={doCancel}
          />
        </div>
      )}

      {/* 滚动截图控制条 */}
      {phase === 'scroll' && selection && (
        <ScrollCapturePanel
          frameCount={frameCount}
          busy={busy}
          finished={longResult !== null}
          onCapture={() => void scrollCapture()}
          onFinish={scrollFinish}
          onCancel={doCancel}
          onCopy={() => void scrollCopy()}
          onSave={scrollSave}
          onPin={() => void scrollPin()}
          onRestart={scrollRestart}
          panelStyle={scrollPanelStyle}
        />
      )}

      {/* 首次进入提示：未确认前始终可见（预选后 selection 恒非空，不能再用 !selection 判断） */}
      {phase === 'select' && !confirmed && (
        <div
          className="pointer-events-none absolute left-1/2 top-8 -translate-x-1/2 rounded-card bg-ink/80 px-4 py-2 text-sm text-white shadow-soft"
          style={{ zIndex: 30 }}
        >
          {init.mode === 'scroll'
            ? '框选滚动截图区域'
            : autoFollow
              ? '移动鼠标定位窗口 · 单击确认 · 拖拽手动框选'
              : '拖拽框选区域'}{' '}
          ·{' '}
          {selection ? 'Enter / 双击确认当前框' : '单击全屏'} · Esc 取消
        </div>
      )}

      {/* 底图解码中：用户已触发出口动作，就绪后自动补跑（避免静默无反应） */}
      {pendingAction && !baseReady && (
        <div
          className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 rounded-card bg-ink/80 px-4 py-2 text-sm text-white shadow-soft"
          style={{ zIndex: 40 }}
        >
          画面准备中…
        </div>
      )}
    </div>
  )
}
