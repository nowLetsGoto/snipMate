/**
 * 截图遮罩流程编排：框选 → 标注 →（滚动截图 / 复制 / 保存 / 贴图）。
 * 每个显示器一个遮罩窗实例，选区不跨显示器。
 *
 * 窗池化后的两层结构（重要）：
 *   - CaptureApp：常驻壳层。遮罩窗不再随取消而销毁，而是隐藏复用，因此本层只订阅
 *     capture:init-data，并用「显示器 id + 帧时间戳」做 key 强制重挂载 CaptureSession，
 *     保证每次 F1 都拿到全新的选区 / 标注 / 滚动状态，杜绝上次会话的状态残留。
 *     同一会话内跨屏来回切换时帧时间戳不变 → 不重挂载 → 不重复解码底图。
 *   - CaptureSession：单次截图会话的全部交互与状态。
 */
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type {
  AnnotationStyle,
  AnnotationTool,
  CaptureInitData,
  Rect,
  TranslateResult
} from '@shared/types'
import type { CaptureCursorPayload } from '@shared/ipc'
import { DEFAULT_SETTINGS } from '@shared/constants'
import { AnnotationCanvas } from '@renderer/components/AnnotationCanvas'
import { AnnotationToolbar } from '@renderer/components/AnnotationToolbar'
import { TranslatePanel } from '@renderer/components/TranslatePanel'
import { exportComposite, useAnnotations } from '@renderer/components/useAnnotations'
import { ScrollCapturePanel, type ScrollCaptureStatus } from './ScrollCapturePanel'
import { SelectionOverlay } from './SelectionOverlay'
import { scheduleCapturePresented } from './presentation-ack'
import { ScrollStartGate } from './scroll-start-gate'
import { AutoScrollPacer, formatAutoScrollError } from './auto-scroll-pacer'
import { resolveAutoScrollButtonLayout } from './scroll-control-layout'
import {
  StitchEngine,
  cropFrameToRegion,
  decodeRegionFrame,
  type AppendFrameResult
} from './stitch'
import { findScrollTargetPid, selectionForPoint } from './selection-utils'
import { screenRectOf, selectionForCursor } from './cursor-utils'
import { useTranslationDirection } from '../translation-direction'

type Phase = 'select' | 'annotate' | 'scroll'
/** null 表示会话已换代；error 表示抓帧/解码失败。 */
type ScrollCaptureOutcome = AppendFrameResult | 'error' | null

interface AutoScrollPlan {
  /** 系统滚轮投递点：显示器相对 DIP。 */
  x: number
  y: number
  /** 每个匀速 tick 投递的 DIP 步长（小步高频）。 */
  pixels: number
  /** 一个抓帧间隔内的预期物理位移，作为拼接的硬先验。 */
  preferredDelta: number
  /** 选区所属应用 PID；没有窗口元数据时为 null，由原生层走 HID 回退。 */
  targetPid: number | null
}

// 工具条包含滚动截图 + 直接翻译两个出口；定位时预留完整宽度，避免新按钮
// 被选区右侧屏幕边界裁掉。
const TOOLBAR_WIDTH = 780
const TOOLBAR_HEIGHT = 48
/** 只抓选区后可以把人工滚动采样频率从 420ms 提高到约 9fps。 */
const SCROLL_CAPTURE_INTERVAL = 110
const SCROLL_PAUSED_PROBE_INTERVAL = 180
const SCROLL_PREVIEW_MAX_WIDTH = 220
const SCROLL_PREVIEW_MIN_WIDTH = 120
const SCROLL_TOOLBAR_WIDTH = 174
const SCROLL_TOOLBAR_HEIGHT = 44
const SCROLL_UI_GAP = 12
const AUTO_SCROLL_SETTLE_MS = 140
/** 匀速滚轮 tick 间隔：小步高频投递，页面观感为连续匀速滚动。 */
const AUTO_SCROLL_TICK_MS = 40
/** 匀速速度：每秒滚过 1.1 个选区高度；抓帧间隔内位移≈12%，重叠充足。 */
const AUTO_SCROLL_VIEWPORTS_PER_SECOND = 1.1
const SCROLL_DIRECTION_HINT_TTL_MS = 1500
const AUTO_SCROLL_BUTTON_WIDTH = 188
const DIRECT_TRANSLATE_PANEL_WIDTH = 320
const DIRECT_TRANSLATE_PANEL_MIN_HEIGHT = 180
const DIRECT_TRANSLATE_PANEL_MAX_HEIGHT = 720
const DIRECT_TRANSLATE_PANEL_GAP = 12

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v))
}

/** 生成默认保存文件名：SnipMate_20250731_093012.png */
function defaultFileName(): string {
  const d = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `SnipMate_${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.png`
}

/**
 * 遮罩窗壳层：订阅 init-data，按会话 key 重挂载 CaptureSession。
 * 未收到 init-data（预创建的隐藏池窗）时渲染空白占位，不做任何交互。
 */
export function CaptureApp(): React.JSX.Element {
  const ctx = useMemo(() => window.snip.getWindowContext(), [])
  const [init, setInit] = useState<CaptureInitData | null>(null)
  const presentationDisplayId = init?.frame.displayId
  const presentationCapturedAt = init?.frame.capturedAt
  const presentationId = init?.presentationId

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

  // 与当前会话 token 绑定：只有 React 已把定位层提交到 DOM，并且
  // Chromium 真正跨过两个合成帧后才通知主进程。更换 token / Esc reset
  // 会通过 layout-effect cleanup 取消旧回调，不会让上一轮 F1 误解锁下一轮。
  useLayoutEffect(() => {
    if (
      presentationDisplayId === undefined ||
      presentationCapturedAt === undefined ||
      presentationId === undefined
    ) {
      return
    }
    return scheduleCapturePresented(
      { displayId: presentationDisplayId, capturedAt: presentationCapturedAt, presentationId },
      (payload) => window.snip.notifyCapturePresented(payload)
    )
  }, [presentationDisplayId, presentationCapturedAt, presentationId])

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
  const { direction: translateDirection, toggleDirection: toggleTranslateDirection } =
    useTranslationDirection()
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
  const [exporting, setExporting] = useState(false)
  const [frameCount, setFrameCount] = useState(0)
  const [previewVersion, setPreviewVersion] = useState(0)
  const [outputSize, setOutputSize] = useState({ width: 0, height: 0 })
  const [scrollStatus, setScrollStatus] = useState<ScrollCaptureStatus>('starting')
  /** 定时器闭包读取的最新状态：暂停后把采集切换为恢复探测。 */
  const scrollStatusRef = useRef<ScrollCaptureStatus>(scrollStatus)
  const [autoScrollActive, setAutoScrollActive] = useState(false)
  /** 当前自动采集方向：forward=向下、reverse=向上；两个小按钮各自开关。 */
  const [autoScrollDirection, setAutoScrollDirection] = useState<'forward' | 'reverse'>('forward')
  const autoScrollDirectionRef = useRef<'forward' | 'reverse'>('forward')
  const [autoScrollNotice, setAutoScrollNotice] = useState<string | null>(null)
  const autoScrollRef = useRef(false)
  const autoScrollGenerationRef = useRef(0)
  const autoScrollPlanRef = useRef<AutoScrollPlan | null>(null)
  const autoScrollPacerRef = useRef(new AutoScrollPacer())
  const scrollDirectionSequenceRef = useRef(0)
  const scrollDirectionHintRef = useRef<'forward' | 'reverse' | null>(null)
  const scrollDirectionHintAtRef = useRef(0)
  const [translate, setTranslate] = useState<{
    open: boolean
    loading: boolean
    result: TranslateResult | null
  }>({ open: false, loading: false, result: null })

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
  const selectionRef = useRef<Rect | null>(selection)
  selectionRef.current = selection
  const scrollStartGateRef = useRef<ScrollStartGate>(new ScrollStartGate())
  const scrollGenerationRef = useRef(0)
  const capturePromiseRef = useRef<Promise<ScrollCaptureOutcome> | null>(null)
  const exportingRef = useRef(false)
  const translateRequestRef = useRef(0)
  const translatePendingRef = useRef(false)
  const phaseRef = useRef<Phase>(phase)
  phaseRef.current = phase

  /** 状态写入的唯一入口，避免定时器/自动循环闭包读到旧状态。 */
  const updateScrollStatus = useCallback((status: ScrollCaptureStatus): void => {
    scrollStatusRef.current = status
    setScrollStatus(status)
  }, [])

  /** 统一停止自动滚动：增加代次以取消在途滚轮与抓帧，并清理步长先验。 */
  const finishAutoScroll = useCallback(
    (notice: string | null, status: ScrollCaptureStatus | null): void => {
      if (autoScrollRef.current) {
        autoScrollRef.current = false
        autoScrollGenerationRef.current += 1
        setAutoScrollActive(false)
      }
      autoScrollPacerRef.current.reset()
      setAutoScrollNotice(notice)
      if (status !== null) updateScrollStatus(status)
    },
    [updateScrollStatus]
  )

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
      // 光标位置始终记录：悬停门控与自动跟随都依赖最新值。
      cursorRef.current = payload
      if (!autoFollowRef.current) return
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
    autoFollowRef.current = false
    setAutoFollow(false)
  }, [])

  // 冻结帧 → 物理像素底图 canvas（裁剪/马赛克/合成取样源）
  useEffect(() => {
    if (!init.frame.dataURL) return
    let cancelled = false
    let prepared = false
    const img = new Image()
    img.decoding = 'async'
    img.onload = (): void => {
      const prepare = (): void => {
        if (cancelled || prepared) return
        prepared = true
        const canvas = document.createElement('canvas')
        canvas.width = img.naturalWidth
        canvas.height = img.naturalHeight
        canvas.getContext('2d')?.drawImage(img, 0, 0)
        baseCanvasRef.current = canvas
        baseReadyRef.current = true
        setBaseReady(true)
      }
      prepareBaseCanvasRef.current = prepare
      // 定位阶段只显示冻结图，不分配 Retina 全屏 Canvas。用户确认进入标注或
      // 触发复制/贴图/翻译时才创建，避免 F1→Esc 循环产生大对象和 GC 抖动。
      if (pendingActionRef.current || phaseRef.current === 'annotate') prepare()
    }
    img.src = init.frame.dataURL
    return () => {
      cancelled = true
      img.onload = null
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

  /** 直接翻译当前选区，不创建贴图窗口。结果复用贴图翻译面板。 */
  const translateSelection = useCallback(async (): Promise<void> => {
    if (!selection) return
    const requestId = ++translateRequestRef.current
    setTranslate({ open: true, loading: true, result: null })

    if (!baseReadyRef.current) {
      translatePendingRef.current = true
      prepareBaseCanvasRef.current?.()
      return
    }

    try {
      const dataURL = await composite()
      if (!dataURL) throw new Error('截图内容尚未准备完成')
      const result = await window.snip.translateImage(dataURL)
      if (requestId === translateRequestRef.current) {
        setTranslate({ open: true, loading: false, result })
      }
    } catch (error) {
      if (requestId !== translateRequestRef.current) return
      const message = error instanceof Error ? error.message : String(error)
      setTranslate({
        open: true,
        loading: false,
        result: { source: '', target: '', from: '', to: '', error: `翻译失败：${message}` }
      })
    }
  }, [composite, selection])

  useEffect(() => {
    if (!baseReady || !translatePendingRef.current) return
    translatePendingRef.current = false
    void translateSelection()
  }, [baseReady, translateSelection])

  const closeTranslate = useCallback((): void => {
    translateRequestRef.current++
    translatePendingRef.current = false
    setTranslate((current) => ({ ...current, open: false, loading: false }))
  }, [])

  const doCancel = useCallback((): void => {
    // 丢弃解码窗口期内暂存的出口动作，避免 Esc 后底图就绪时又被补跑
    finishAutoScroll(null, null)
    pendingActionRef.current = null
    setPendingAction(false)
    scrollStartGateRef.current.clear()
    scrollGenerationRef.current++
    exportingRef.current = false
    closeTranslate()
    window.snip.setIgnoreMouseEvents(false)
    window.snip.cancelCapture()
  }, [closeTranslate, finishAutoScroll])

  // ---------- 滚动截图 ----------

  const physicalRegionFor = useCallback(
    (region: Rect): Rect => ({
      x: region.x * scaleFactor,
      y: region.y * scaleFactor,
      width: region.width * scaleFactor,
      height: region.height * scaleFactor
    }),
    [scaleFactor]
  )

  const regionPhysical = useMemo((): Rect | null => {
    return selection ? physicalRegionFor(selection) : null
  }, [selection, physicalRegionFor])

  const scrollLayout = useMemo(() => {
    if (!selection) {
      return {
        previewStyle: { display: 'none' } as React.CSSProperties,
        toolbarStyle: { display: 'none' } as React.CSSProperties,
        autoControlStyle: { display: 'none' } as React.CSSProperties,
        hideOverlayForCapture: true
      }
    }

    const rightSpace = screenW - (selection.x + selection.width) - SCROLL_UI_GAP - 8
    const leftSpace = selection.x - SCROLL_UI_GAP - 8
    const canUseRight = rightSpace >= SCROLL_PREVIEW_MIN_WIDTH
    const canUseLeft = leftSpace >= SCROLL_PREVIEW_MIN_WIDTH
    const availableSide = canUseRight ? rightSpace : canUseLeft ? leftSpace : screenW - 16
    const previewWidth = Math.min(
      SCROLL_PREVIEW_MAX_WIDTH,
      Math.max(80, Math.min(availableSide, screenW - 16))
    )
    const previewLeft = canUseRight
      ? selection.x + selection.width + SCROLL_UI_GAP
      : canUseLeft
        ? selection.x - SCROLL_UI_GAP - previewWidth
        : screenW - previewWidth - 8
    const previewHeight = Math.min(screenH - 16, Math.max(180, selection.height))
    const previewTop = clamp(selection.y, 8, Math.max(8, screenH - previewHeight - 8))
    const toolbarHeight = SCROLL_TOOLBAR_HEIGHT
    const below = selection.y + selection.height + SCROLL_UI_GAP
    const above = selection.y - SCROLL_UI_GAP - toolbarHeight
    const toolbarTop =
      below + toolbarHeight <= screenH - 8
        ? below
        : above >= 8
          ? above
          : clamp(selection.y + selection.height - toolbarHeight - 8, 8, screenH - toolbarHeight - 8)
    const toolbarLeft = clamp(
      selection.x + selection.width - SCROLL_TOOLBAR_WIDTH,
      8,
      Math.max(8, screenW - SCROLL_TOOLBAR_WIDTH - 8)
    )

    // 自动滚动入口固定在选区底部中央；若与导出工具条同排，自动左移避让。
    // top 始终从绿色下边界往下算，屏幕贴底时只压缩高度，不回退到选区内。
    const autoLayout = resolveAutoScrollButtonLayout(
      selection.y + selection.height,
      screenH
    )
    const autoTop = autoLayout.top
    const preferredAutoLeft = clamp(
      selection.x + selection.width / 2 - AUTO_SCROLL_BUTTON_WIDTH / 2,
      8,
      Math.max(8, screenW - AUTO_SCROLL_BUTTON_WIDTH - 8)
    )
    const overlapsToolbar =
      autoTop < toolbarTop + toolbarHeight &&
      autoTop + autoLayout.height > toolbarTop &&
      preferredAutoLeft < toolbarLeft + SCROLL_TOOLBAR_WIDTH &&
      preferredAutoLeft + AUTO_SCROLL_BUTTON_WIDTH > toolbarLeft
    const autoLeft = overlapsToolbar
      ? clamp(
          toolbarLeft - AUTO_SCROLL_BUTTON_WIDTH - 8,
          8,
          Math.max(8, screenW - AUTO_SCROLL_BUTTON_WIDTH - 8)
        )
      : preferredAutoLeft
    return {
      previewStyle: {
        left: previewLeft,
        top: previewTop,
        width: previewWidth,
        height: previewHeight,
        zIndex: 30
      } as React.CSSProperties,
      toolbarStyle: { left: toolbarLeft, top: toolbarTop, zIndex: 30 } as React.CSSProperties,
      autoControlStyle: {
        left: autoLeft,
        top: autoTop,
        width: AUTO_SCROLL_BUTTON_WIDTH,
        height: autoLayout.height,
        zIndex: 35
      } as React.CSSProperties,
      // 滚动算法必须比较真实屏幕内容；遮罩边框、状态徽标或预览控件不能进入任何帧。
      hideOverlayForCapture: true
    }
  }, [selection, screenW, screenH])

  const scrollLayoutRef = useRef(scrollLayout)
  scrollLayoutRef.current = scrollLayout

  /**
   * 悬停门控：鼠标在选区内或自动按钮上才运行自动采集；移出即暂停滚轮与
   * 抓帧（模式保持武装），移入自动恢复，避免用户离开时页面失控滚动。
   * 无光标证据时不阻断（兼容旧 preload 无广播的场景）。
   */
  const isHoverInsideCaptureZone = useCallback((): boolean => {
    const cursor = cursorRef.current
    const sel = selectionRef.current
    if (!cursor || !sel) return true
    const bounds = initRef.current.frame.display.bounds
    const x = cursor.point.x - bounds.x
    const y = cursor.point.y - bounds.y
    const inSelection =
      x >= sel.x && x <= sel.x + sel.width && y >= sel.y && y <= sel.y + sel.height
    const ctl = scrollLayoutRef.current.autoControlStyle
    const left = typeof ctl.left === 'number' ? ctl.left : 0
    const top = typeof ctl.top === 'number' ? ctl.top : 0
    const width = typeof ctl.width === 'number' ? ctl.width : 0
    const height = typeof ctl.height === 'number' ? ctl.height : 0
    const inControl = x >= left && x <= left + width && y >= top && y <= top + height
    return inSelection || inControl
  }, [])

  /**
   * 匀速自动滚动计划：速度 = 1.1 个选区高度/秒，拆成 40ms 的小步滚轮；
   * 抓帧间隔（110ms）内预期位移≈12% 选区高，保留≈88% 可匹配重叠。
   * 投递点在选区中心，避免把滚轮交给固定侧栏或浮层。向下/向上共用同一计划。
   */
  const autoScrollPlan = useMemo<AutoScrollPlan | null>(() => {
    if (!selection || !regionPhysical) return null
    const speedPhysical = regionPhysical.height * AUTO_SCROLL_VIEWPORTS_PER_SECOND
    const tickDIP = (speedPhysical / scaleFactor) * (AUTO_SCROLL_TICK_MS / 1000)
    const center = {
      x: selection.x + selection.width / 2,
      y: selection.y + selection.height / 2
    }
    return {
      x: clamp(center.x, 0, Math.max(0, screenW - 1)),
      y: clamp(center.y, 0, Math.max(0, screenH - 1)),
      pixels: clamp(Math.round(tickDIP), 1, 220),
      preferredDelta: Math.max(
        1,
        Math.round(speedPhysical * (SCROLL_CAPTURE_INTERVAL / 1000))
      ),
      targetPid: findScrollTargetPid(center, init.windows)
    }
  }, [selection, regionPhysical, screenW, screenH, scaleFactor, init.windows])
  autoScrollPlanRef.current = autoScrollPlan

  const directTranslateLayout = useMemo(() => {
    if (!selection) return null
    const width = Math.min(DIRECT_TRANSLATE_PANEL_WIDTH, Math.max(180, screenW - 16))
    const height = Math.min(
      screenH - 16,
      Math.max(DIRECT_TRANSLATE_PANEL_MIN_HEIGHT, Math.min(selection.height, DIRECT_TRANSLATE_PANEL_MAX_HEIGHT))
    )
    const rightLeft = selection.x + selection.width + DIRECT_TRANSLATE_PANEL_GAP
    const leftLeft = selection.x - DIRECT_TRANSLATE_PANEL_GAP - width
    const canUseRight = rightLeft + width <= screenW - 8
    const canUseLeft = leftLeft >= 8
    const left = canUseRight ? rightLeft : canUseLeft ? leftLeft : screenW - width - 8
    const top = clamp(selection.y, 8, Math.max(8, screenH - height - 8))
    return { left, top, width, height }
  }, [selection, screenW, screenH])

  const toggleAutoScroll = useCallback(
    (direction: 'forward' | 'reverse'): void => {
      if (autoScrollRef.current) {
        // 再点同方向 = 停止；点另一方向 = 换向重启（代次递增取消在途滚轮）。
        if (autoScrollDirectionRef.current === direction) {
          finishAutoScroll(null, 'waiting')
          return
        }
        finishAutoScroll(null, null)
      }
      if (phaseRef.current !== 'scroll' || !autoScrollPlan || !regionPhysical || exportingRef.current) {
        return
      }
      if (stitchRef.current.frameCount === 0) {
        setAutoScrollNotice('首帧尚未准备完成，请稍候再启动自动滚动')
        return
      }
      if (scrollStatusRef.current === 'paused') {
        setAutoScrollNotice('请先滚回中断处，再启动自动滚动')
        return
      }
      if (scrollStatusRef.current === 'error') {
        setAutoScrollNotice('抓帧失败，请重新开始滚动截图')
        return
      }
      // 静默预检辅助功能：旧授权记录的签名要求与当前包不匹配时（覆盖安装后
      // 常见），给出应用内引导，绝不触发系统授权弹窗；原生层同样静默。
      void (async () => {
        const perms = await window.snip.getPermissionStatus()
        if (!perms.accessibility) {
          setAutoScrollNotice(
            '辅助功能授权与当前版本不匹配：请在系统设置 → 隐私与安全性 → 辅助功能中删除旧 SnipMate 条目，再重新勾选 /Applications/SnipMate.app（一次性操作，之后同证书包可复用）'
          )
          return
        }
        if (autoScrollRef.current) return
        autoScrollDirectionRef.current = direction
        setAutoScrollDirection(direction)
        autoScrollPacerRef.current.reset()
        autoScrollRef.current = true
        autoScrollGenerationRef.current += 1
        setAutoScrollActive(true)
        setAutoScrollNotice(null)
        updateScrollStatus('auto')
      })()
    },
    [autoScrollPlan, regionPhysical, finishAutoScroll, updateScrollStatus]
  )

  const syncStitchState = useCallback((): void => {
    const engine = stitchRef.current
    setFrameCount(engine.frameCount)
    setOutputSize({ width: engine.outputWidth, height: engine.outputHeight })
    setPreviewVersion((version) => version + 1)
  }, [])

  /**
   * 解码一帧并追加到拼接引擎，只负责「像素 → 长图」。
   * 返回 null 表示会话已换代（Esc / 重新开始），调用方不应再更新任何状态。
   * cropped=true 时原生层已经只返回选区；否则按物理选区从干净全屏帧裁剪。
   */
  const appendScrollFrame = useCallback(
    async (
      dataURL: string,
      region: Rect,
      generation: number,
      cropped: boolean,
      preferredDelta: number | null,
      preferredDirection: 'forward' | 'reverse' | null,
      preferMinimalDelta = false
    ): Promise<AppendFrameResult | null> => {
      const imageData = cropped
        ? await decodeRegionFrame(dataURL, region.width, region.height)
        : await cropFrameToRegion(dataURL, region)
      if (scrollGenerationRef.current !== generation) return null
      // CGEvent 的滚轮步长在不同 macOS/Retina 缩放路径下可能表现为 DIP
      // 或物理像素；同时把两种步长交给拼接器，从实际帧中选出唯一可信位移。
      const alternateDelta =
        preferredDelta !== null && scaleFactor > 1
          ? Math.round(preferredDelta / scaleFactor)
          : null
      const result = stitchRef.current.appendFrame(
        imageData,
        preferredDelta,
        alternateDelta,
        preferredDirection,
        preferMinimalDelta
      )
      if (result === 'added') syncStitchState()
      return result
    },
    [scaleFactor, syncStitchState]
  )

  /**
   * 拼接结果 → 采集状态（状态流转的唯一出口）。
   *
   * no-overlap 说明相邻帧之间已没有可信重叠（用户滚动过快），此时绝不能继续硬拼：
   * 引擎不会更新参照帧，长图停在最后一个可信位置。之后定时器改为「恢复探测」，
   * 用户滚回中断处时帧会重新与参照帧对齐，自动恢复追加，保证长图内容完整、
   * 不重复、不断层。自动滚动遇到断层/错误则立即停下来，避免继续盲发滚轮。
   */
  const settleScrollStatus = useCallback(
    (result: AppendFrameResult | 'error'): void => {
      if (result === 'error') {
        if (autoScrollRef.current) finishAutoScroll('抓帧失败，自动滚动已停止', 'error')
        else updateScrollStatus('error')
        return
      }
      // 暂停探测只有真正新增内容才解除暂停。duplicate/no-overlap 都保持
      // paused，避免状态在 paused/waiting 间反复切换造成提示闪烁。
      if (scrollStatusRef.current === 'paused' && result !== 'added') {
        if (result === 'no-overlap' && !autoScrollRef.current) updateScrollStatus('paused')
        return
      }
      if (result === 'no-overlap') {
        if (autoScrollRef.current) finishAutoScroll('相邻帧没有可信重叠，自动滚动已停止', 'paused')
        else updateScrollStatus('paused')
        return
      }
      if (result === 'reverse' && autoScrollRef.current && autoScrollDirectionRef.current === 'forward') {
        finishAutoScroll('检测到向上滚动，自动滚动已停止', 'paused')
        return
      }
      updateScrollStatus(autoScrollRef.current ? 'auto' : 'waiting')
    },
    [finishAutoScroll, updateScrollStatus]
  )

  const beginScrollCapture = useCallback(
    (region: Rect): void => {
      const readyRegion = scrollStartGateRef.current.request(region, init.frame.dataURL)
      if (!readyRegion) {
        // F1 的占位 init 允许 dataURL 为空；先锁定选区，等同一会话的真实帧回填。
        autoFollowRef.current = false
        setAutoFollow(false)
        setConfirmed(true)
        return
      }

      finishAutoScroll(null, null)
      scrollDirectionSequenceRef.current = 0
      scrollDirectionHintRef.current = null
      scrollDirectionHintAtRef.current = 0
      // 工具栏进入滚动截图不会触发 CaptureStart(mode='scroll')，
      // 这里显式让主进程重建只读滚轮监听，保证向上滚动有 reverse 证据。
      void window.snip.getScrollDirection(true).catch(() => {})
      const generation = ++scrollGenerationRef.current
      stitchRef.current.reset()
      capturePromiseRef.current = null
      exportingRef.current = false
      annotations.reset()
      setSelection(readyRegion)
      setConfirmed(true)
      setAutoFollow(false)
      setActiveTool(null)
      phaseRef.current = 'scroll'
      setPhase('scroll')
      setBusy(true)
      setExporting(false)
      setFrameCount(0)
      setPreviewVersion(0)
      setOutputSize({ width: 0, height: 0 })
      updateScrollStatus('starting')
      closeTranslate()
      window.snip.setIgnoreMouseEvents(true)

      const initial = (async (): Promise<ScrollCaptureOutcome> => {
        try {
          const result = await appendScrollFrame(
            init.frame.dataURL,
            physicalRegionFor(readyRegion),
            generation,
            false,
            null,
            null
          )
          if (result !== null) settleScrollStatus(result)
          return result
        } catch (error) {
          if (scrollGenerationRef.current === generation) {
            console.error('[scroll] 首帧裁剪失败：', error)
            settleScrollStatus('error')
            return 'error'
          }
          return null
        } finally {
          if (scrollGenerationRef.current === generation) setBusy(false)
        }
      })()
      capturePromiseRef.current = initial
      void initial.finally(() => {
        if (capturePromiseRef.current === initial) capturePromiseRef.current = null
      })
    },
    [
      annotations,
      appendScrollFrame,
      settleScrollStatus,
      closeTranslate,
      finishAutoScroll,
      init.frame.dataURL,
      physicalRegionFor,
      updateScrollStatus
    ]
  )

  // 占位帧期间已确认的滚动选区，在真实冻结帧回填后自动且仅启动一次。
  useEffect(() => {
    const pendingRegion = scrollStartGateRef.current.take(init.frame.dataURL)
    if (pendingRegion) beginScrollCapture(pendingRegion)
  }, [init.frame.dataURL, beginScrollCapture])

  /**
   * 只采集选区帧：macOS 原生窗口下方 ROI 优先，旧组件自动回退干净全屏帧。
   * 暂停期间自动降级为「恢复探测」：仍抓帧判断用户是否回到中断处，但不改写长图。
   * force 仅供导出前使用：忽略导出锁，保证长图包含按下快捷键瞬间的画面。
   * settleRetries：断层时先等待平滑滚动动画收敛再重抓，避免把「动画没滚完」
   * 误判为「滚动过快」；重试耗尽仍断层才交给状态机暂停。
   */
  const captureScrollFrame = useCallback(
    (
      options: {
        force?: boolean
        preferredDelta?: number | null
        preferredDirection?: 'forward' | 'reverse' | null
        settleRetries?: number
      } = {}
    ): Promise<ScrollCaptureOutcome> => {
      const {
        force = false,
        preferredDelta = null,
        preferredDirection = null,
        settleRetries = 0
      } = options
      const active = capturePromiseRef.current
      if (active) return active
      if (
        phaseRef.current !== 'scroll' ||
        !regionPhysical ||
        (exportingRef.current && !force)
      ) {
        return Promise.resolve(null)
      }

      const generation = scrollGenerationRef.current
      const probe = scrollStatusRef.current === 'paused'
      const auto = autoScrollRef.current
      const capture = (async (): Promise<ScrollCaptureOutcome> => {
        if (!probe) {
          setBusy(true)
          if (!auto) updateScrollStatus('capturing')
        }
        try {
          // 单次「抓帧 → 方向证据 → 追加」；重试与首次共用同一先验，不重复逻辑。
          const attempt = async (): Promise<AppendFrameResult | null> => {
            const frame = await window.snip.grabScrollRegion(
              init.frame.displayId,
              init.frame.capturedAt,
              regionPhysical
            )
            let directionHint = preferredDirection
            // 暂停恢复不绑定当前滚轮方向：用户可能向上或向下回到断层，
            // 由拼接器双向寻找唯一可信接缝，避免反向回滚永远对不上。
            if (directionHint === null && !probe) {
              try {
                const latest = await window.snip.getScrollDirection()
                if (latest.sequence < scrollDirectionSequenceRef.current) {
                  // 原生监听被重建，旧序号与旧方向都不能继续复用。
                  scrollDirectionSequenceRef.current = latest.sequence
                  scrollDirectionHintRef.current = null
                  scrollDirectionHintAtRef.current = 0
                }
                if (latest.sequence > scrollDirectionSequenceRef.current) {
                  scrollDirectionSequenceRef.current = latest.sequence
                  scrollDirectionHintRef.current = latest.direction
                  scrollDirectionHintAtRef.current = Date.now()
                }
                if (Date.now() - scrollDirectionHintAtRef.current <= SCROLL_DIRECTION_HINT_TTL_MS) {
                  directionHint = scrollDirectionHintRef.current
                }
              } catch {
                // 旧 preload / 无监听权限时没有方向证据，拼接器会拒绝歧义候选。
                directionHint = null
              }
            }
            return await appendScrollFrame(
              frame.dataURL,
              regionPhysical,
              generation,
              frame.cropped,
              preferredDelta,
              directionHint,
              // 暂停恢复探测：用户正滚回断点附近，用最小位移假设仲裁
              // 重复模板的多候选，保证向上回滚也能恢复续采。
              probe
            )
          }
          let result = await attempt()
          for (let retry = 0; retry < settleRetries && result === 'no-overlap'; retry++) {
            await new Promise((resolve) => window.setTimeout(resolve, AUTO_SCROLL_SETTLE_MS))
            if (scrollGenerationRef.current !== generation) return null
            result = await attempt()
          }
          if (result !== null) settleScrollStatus(result)
          return result
        } catch (error) {
          if (scrollGenerationRef.current === generation) {
            console.error('[scroll] 自动抓帧失败：', error)
            settleScrollStatus('error')
            return 'error'
          }
          return null
        } finally {
          if (!probe && scrollGenerationRef.current === generation) setBusy(false)
        }
      })()
      capturePromiseRef.current = capture
      void capture.finally(() => {
        if (capturePromiseRef.current === capture) capturePromiseRef.current = null
      })
      return capture
    },
    [
      appendScrollFrame,
      settleScrollStatus,
      init.frame.capturedAt,
      init.frame.displayId,
      regionPhysical,
      updateScrollStatus
    ]
  )

  // 抓帧采样：手动/自动共用一个定时器（单飞抓帧天然互斥）。
  // 自动模式带方向与步长先验，结果交 pacer 决策；悬停门控未通过时跳过本轮。
  const captureInterval =
    scrollStatus === 'paused' ? SCROLL_PAUSED_PROBE_INTERVAL : SCROLL_CAPTURE_INTERVAL
  useEffect(() => {
    if (phase !== 'scroll') return
    const timer = window.setInterval(() => {
      if (!autoScrollRef.current) {
        void captureScrollFrame()
        return
      }
      if (!isHoverInsideCaptureZone()) return
      const mode = autoScrollDirectionRef.current
      const before = {
        outputHeight: stitchRef.current.outputHeight,
        frameCount: stitchRef.current.frameCount
      }
      void captureScrollFrame({
        preferredDelta: autoScrollPlanRef.current?.preferredDelta ?? null,
        preferredDirection: mode,
        // 平滑滚动动画可能还没滚完：先等收敛重抓，再判定是否真断层。
        settleRetries: 1
      }).then((outcome) => {
        if (!autoScrollRef.current || outcome === null) return
        const decision = autoScrollPacerRef.current.observe({
          result: outcome,
          before,
          after: {
            outputHeight: stitchRef.current.outputHeight,
            frameCount: stitchRef.current.frameCount
          },
          direction: stitchRef.current.lastScrollDirection,
          mode
        })
        if (decision.action === 'pause') {
          finishAutoScroll(decision.reason, outcome === 'error' ? 'error' : 'paused')
        } else if (decision.action === 'complete') {
          finishAutoScroll(decision.reason, 'completed')
        }
      })
    }, captureInterval)
    return () => window.clearInterval(timer)
  }, [phase, captureInterval, captureScrollFrame, finishAutoScroll, isHoverInsideCaptureZone])

  /**
   * 匀速滚轮 tick：与抓帧解耦，每 40ms 投递一小步，页面连续匀速滚动；
   * 抓帧独立按 110ms 验证重叠，断层/反向/连续静止由 pacer 停止整体。
   * 悬停门控：鼠标移出选区与自动按钮即停发滚轮，移入自动恢复。
   */
  useEffect(() => {
    if (!autoScrollActive || phase !== 'scroll') return
    const generation = autoScrollGenerationRef.current
    const timer = window.setInterval(() => {
      if (
        !autoScrollRef.current ||
        autoScrollGenerationRef.current !== generation ||
        exportingRef.current ||
        !isHoverInsideCaptureZone()
      ) {
        return
      }
      const plan = autoScrollPlanRef.current
      if (!plan) return
      void window.snip
        .scrollCaptureAt(
          init.frame.displayId,
          init.frame.capturedAt,
          plan.x,
          plan.y,
          plan.pixels,
          plan.targetPid ?? undefined,
          autoScrollDirectionRef.current === 'reverse'
        )
        .catch((error) => {
          if (autoScrollRef.current && autoScrollGenerationRef.current === generation) {
            console.error('[scroll] 自动滚动失败：', error)
            finishAutoScroll(formatAutoScrollError(error) || '自动滚动不可用', 'error')
          }
        })
    }, AUTO_SCROLL_TICK_MS)
    return () => window.clearInterval(timer)
  }, [
    autoScrollActive,
    phase,
    init.frame.displayId,
    init.frame.capturedAt,
    finishAutoScroll,
    isHoverInsideCaptureZone
  ])

  useEffect(() => {
    return () => {
      autoScrollRef.current = false
      autoScrollGenerationRef.current++
      scrollStartGateRef.current.clear()
      scrollGenerationRef.current++
      exportingRef.current = false
      window.snip.setIgnoreMouseEvents(false)
    }
  }, [])

  const exportScrollImage = useCallback(async (): Promise<string | null> => {
    if (stitchRef.current.frameCount === 0 || exportingRef.current) return null
    // 导出是终态动作，先停掉自动滚轮，避免导出期间继续改变下层页面。
    if (autoScrollRef.current) finishAutoScroll(null, 'waiting')
    exportingRef.current = true
    setExporting(true)
    await captureScrollFrame({ force: true, settleRetries: 1 })
    if (stitchRef.current.frameCount === 0) return null
    return stitchRef.current.exportLong()
  }, [captureScrollFrame, finishAutoScroll])

  const scrollCopy = useCallback(async (): Promise<void> => {
    try {
      const dataURL = await exportScrollImage()
      if (!dataURL) return
      await window.snip.copyImage(dataURL)
      window.snip.setIgnoreMouseEvents(false)
      window.snip.cancelCapture()
    } catch (error) {
      console.error('[scroll] 复制失败：', error)
      exportingRef.current = false
      setExporting(false)
      updateScrollStatus('error')
    }
  }, [exportScrollImage, updateScrollStatus])

  const scrollSave = useCallback(async (): Promise<void> => {
    try {
      const dataURL = await exportScrollImage()
      if (!dataURL) return
      window.snip.setIgnoreMouseEvents(false)
      await window.snip.saveImage(dataURL, defaultFileName())
    } catch (error) {
      console.error('[scroll] 保存失败：', error)
      exportingRef.current = false
      setExporting(false)
      updateScrollStatus('error')
    }
  }, [exportScrollImage, updateScrollStatus])

  const scrollPin = useCallback(async (): Promise<void> => {
    if (!selection) return
    try {
      const dataURL = await exportScrollImage()
      if (!dataURL) return
      const naturalWidth = stitchRef.current.outputWidth / scaleFactor
      const naturalHeight = stitchRef.current.outputHeight / scaleFactor
      const fit = Math.min(1, (screenW * 0.6) / naturalWidth, (screenH * 0.8) / naturalHeight)
      await window.snip.createPin({
        dataURL,
        size: {
          width: Math.max(40, Math.round(naturalWidth * fit)),
          height: Math.max(40, Math.round(naturalHeight * fit))
        },
        scaleFactor,
        position: {
          x: init.frame.display.bounds.x + selection.x,
          y: init.frame.display.bounds.y + selection.y
        }
      })
      window.snip.setIgnoreMouseEvents(false)
      window.snip.cancelCapture()
    } catch (error) {
      console.error('[scroll] 贴图失败：', error)
      exportingRef.current = false
      setExporting(false)
      updateScrollStatus('error')
    }
  }, [
    selection,
    exportScrollImage,
    scaleFactor,
    screenW,
    screenH,
    init.frame.display.bounds,
    updateScrollStatus
  ])

  const renderScrollPreview = useCallback((canvas: HTMLCanvasElement): void => {
    stitchRef.current.renderToCanvas(canvas)
  }, [])

  // ---------- 框选确认 ----------

  const handleConfirmed = useCallback(
    (region: Rect): void => {
      setConfirmed(true)
      if (init.mode === 'scroll') beginScrollCapture(region)
      else {
        phaseRef.current = 'annotate'
        setPhase('annotate')
        prepareBaseCanvasRef.current?.()
      }
    },
    [init.mode, beginScrollCapture]
  )

  // ---------- 键盘 / 全局快捷键 ----------

  const doCopyRef = useRef(doCopy)
  const doPinRef = useRef(doPin)
  const doSaveRef = useRef(doSave)
  const scrollCopyRef = useRef(scrollCopy)
  const scrollPinRef = useRef(scrollPin)
  const handleConfirmedRef = useRef(handleConfirmed)
  doCopyRef.current = doCopy
  doPinRef.current = doPin
  doSaveRef.current = doSave
  scrollCopyRef.current = scrollCopy
  scrollPinRef.current = scrollPin
  handleConfirmedRef.current = handleConfirmed

  /** 普通截图出口统一入口：底图未解码完时先暂存，就绪后自动补跑。 */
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

  /** F3 快捷贴图：锁定按键瞬间的自动定位框，首帧未就绪时沿用出口排队机制。 */
  const pinCurrentSelection = useCallback((): void => {
    if (!selection) return
    autoFollowRef.current = false
    setAutoFollow(false)
    setConfirmed(true)
    if (phaseRef.current === 'scroll') void scrollPinRef.current()
    else requestExport('pin')
  }, [selection, requestExport])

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
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        doCancel()
        return
      }
      if (!confirmed) {
        if (event.key === 'F3' && selection) {
          event.preventDefault()
          pinCurrentSelection()
        } else if (event.key === 'Enter' && selection) {
          event.preventDefault()
          handleConfirmedRef.current(selection)
        }
        return
      }

      const copyRequested =
        event.key === 'Enter' ||
        ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c')
      if (phaseRef.current === 'scroll') {
        if (copyRequested) {
          event.preventDefault()
          void scrollCopyRef.current()
        } else if (event.key === 'F3') {
          event.preventDefault()
          void scrollPinRef.current()
        }
        return
      }

      if (copyRequested) {
        event.preventDefault()
        requestExport('copy')
      } else if (event.key === 'F3') {
        event.preventDefault()
        requestExport('pin')
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        annotations.undo()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [confirmed, selection, doCancel, annotations, pinCurrentSelection, requestExport])

  useEffect(() => {
    return window.snip.onCaptureHotkey((payload) => {
      if (payload.action !== 'pin' || !selection) return
      pinCurrentSelection()
    })
  }, [selection, pinCurrentSelection])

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

  // 标注开始（选择了工具或已有图形）后锁定选区
  const selectionInteractive =
    phase !== 'scroll' && activeTool === null && annotations.shapes.length === 0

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
          showBadge={phase !== 'scroll'}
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
            onScrollCapture={() => beginScrollCapture(selection)}
            onTranslate={() => void translateSelection()}
            translateDirection={translateDirection}
            onTranslateDirectionToggle={() => void toggleTranslateDirection()}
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
          exporting={exporting}
          status={scrollStatus}
          previewVersion={previewVersion}
          outputSize={outputSize}
          renderPreview={renderScrollPreview}
          onCancel={doCancel}
          onCopy={() => void scrollCopy()}
          onSave={() => void scrollSave()}
          onPin={() => void scrollPin()}
          autoScrollActive={autoScrollActive}
          autoScrollDirection={autoScrollDirection}
          onToggleAutoScroll={toggleAutoScroll}
          previewStyle={scrollLayout.previewStyle}
          toolbarStyle={scrollLayout.toolbarStyle}
          autoControlStyle={scrollLayout.autoControlStyle}
        />
      )}

      {/* 暂停提示：长图停在最后一个可信位置，用户滚回中断处后会自动续采 */}
      {phase === 'scroll' && scrollStatus === 'paused' && (
        <div
          className="pointer-events-none absolute left-1/2 top-8 -translate-x-1/2 whitespace-nowrap rounded-card bg-danger px-4 py-2 text-sm text-white shadow-soft"
          style={{ zIndex: 36 }}
        >
          滚动过快，已暂停采集 · 请回到中断处再继续，未采到的画面不会硬拼
        </div>
      )}

      {/* 自动滚动的到底/权限/错误提示；暂停已有更醒目的红色提示，避免重复堆叠。 */}
      {phase === 'scroll' && autoScrollNotice && scrollStatus !== 'paused' && (
        <div
          className={`absolute left-1/2 top-8 flex max-w-[80vw] -translate-x-1/2 items-center gap-3 rounded-card px-4 py-2 text-center text-sm text-white shadow-soft ${
            scrollStatus === 'error' || /辅助功能/.test(autoScrollNotice ?? '')
              ? 'pointer-events-auto bg-danger'
              : 'pointer-events-none bg-ink/80'
          }`}
          style={{ zIndex: 36 }}
        >
          <span>{autoScrollNotice}</span>
          {/辅助功能/.test(autoScrollNotice ?? '') && (
            <button
              type="button"
              className="shrink-0 rounded bg-white/20 px-2 py-1 text-xs font-medium hover:bg-white/30"
              onClick={() => window.snip.openAccessibilityPrivacy()}
            >
              打开系统设置
            </button>
          )}
        </div>
      )}

      {phase === 'annotate' && translate.open && directTranslateLayout && (
        <TranslatePanel
          left={directTranslateLayout.left}
          top={directTranslateLayout.top}
          width={directTranslateLayout.width}
          height={directTranslateLayout.height}
          loading={translate.loading}
          result={translate.result}
          onClose={closeTranslate}
          onOpenSettings={() => {
            closeTranslate()
            window.snip.openSettings()
          }}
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
