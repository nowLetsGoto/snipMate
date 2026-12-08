/** 滚动截图右侧实时预览 + 导出工具条。 */
import React, { useCallback, useEffect, useRef } from 'react'
import { Icon } from '@renderer/components/AnnotationToolbar'
import { TOKENS } from '@shared/constants'

export type ScrollCaptureStatus =
  | 'starting'
  | 'waiting'
  | 'capturing'
  /** 由系统滚轮小步驱动，每帧验证后才继续下一步。 */
  | 'auto'
  /** 连续多次滚轮未产生新增内容，判定已到页面底部。 */
  | 'completed'
  /** 帧间已无可信重叠（滚动过快）：停止追加，等待用户回到中断处自动续采。 */
  | 'paused'
  | 'error'

export interface ScrollCapturePanelProps {
  frameCount: number
  busy: boolean
  exporting: boolean
  status: ScrollCaptureStatus
  previewVersion: number
  outputSize: { width: number; height: number }
  renderPreview: (canvas: HTMLCanvasElement) => void
  onCancel: () => void
  onCopy: () => void
  onSave: () => void
  onPin: () => void
  /** 自动采集是否运行中（决定按钮高亮与停止文案）。 */
  autoScrollActive: boolean
  /** 选区底部自动采集方向：forward=向下、reverse=向上。 */
  autoScrollDirection: 'forward' | 'reverse'
  /** 选区底部双按钮：再点同方向停止，点另一方向换向重启。 */
  onToggleAutoScroll: (direction: 'forward' | 'reverse') => void
  previewStyle: React.CSSProperties
  toolbarStyle: React.CSSProperties
  autoControlStyle: React.CSSProperties
}

const STATUS_TEXT: Record<ScrollCaptureStatus, string> = {
  starting: '准备中',
  waiting: '等待滚动',
  capturing: '正在采集',
  auto: '自动滚动中',
  completed: '已到页面底部',
  paused: '已暂停采集',
  error: '采集失败'
}

/** 预览只需近实时；高频采集时避免每帧重绘整张长图阻塞抓帧与拼接。 */
const PREVIEW_THROTTLE_MS = 180

export function ScrollCapturePanel(props: ScrollCapturePanelProps): React.JSX.Element {
  const {
    frameCount,
    busy,
    exporting,
    status,
    previewVersion,
    outputSize,
    renderPreview,
    onCancel,
    onCopy,
    onSave,
    onPin,
    autoScrollActive,
    autoScrollDirection,
    onToggleAutoScroll,
    previewStyle,
    toolbarStyle,
    autoControlStyle
  } = props
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const lastPreviewAtRef = useRef(0)
  const pendingPreviewRef = useRef<number | null>(null)
  const canExport = frameCount > 0 && !exporting

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || frameCount === 0) return
    const draw = (): void => {
      pendingPreviewRef.current = null
      const current = canvasRef.current
      if (!current) return
      lastPreviewAtRef.current = performance.now()
      renderPreview(current)
    }
    const elapsed = performance.now() - lastPreviewAtRef.current
    if (elapsed >= PREVIEW_THROTTLE_MS) {
      draw()
      return
    }
    // 已排队一次最新预览即可；高频帧不应反复取消定时器而让预览永不刷新。
    if (pendingPreviewRef.current === null) {
      pendingPreviewRef.current = window.setTimeout(draw, PREVIEW_THROTTLE_MS - elapsed)
    }
  }, [frameCount, previewVersion, renderPreview])

  useEffect(() => {
    return () => {
      if (pendingPreviewRef.current !== null) {
        window.clearTimeout(pendingPreviewRef.current)
        pendingPreviewRef.current = null
      }
    }
  }, [])

  // ignoreMouseEvents(true, { forward:true }) 仍会转发 move；悬停 UI 时临时接管点击。
  const handleEnter = useCallback((): void => {
    window.snip.setIgnoreMouseEvents(false)
  }, [])
  const handleLeave = useCallback((): void => {
    window.snip.setIgnoreMouseEvents(true)
  }, [])

  return (
    <>
      <section
        className="absolute flex flex-col overflow-hidden rounded-card border border-white/70 bg-paper shadow-pop"
        style={previewStyle}
        onMouseEnter={handleEnter}
        onMouseLeave={handleLeave}
      >
        <header className="flex h-10 shrink-0 items-center justify-between border-b border-mist px-3">
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={`h-2 w-2 shrink-0 rounded-full ${
                status === 'error' || status === 'paused'
                  ? 'bg-danger'
                  : busy || status === 'auto'
                    ? 'animate-pulse bg-primary'
                    : 'bg-accent'
              }`}
            />
            <span className="truncate text-xs font-medium text-ink">
              {status === 'completed' && autoScrollDirection === 'reverse'
                ? '已到页面顶部'
                : STATUS_TEXT[status]}
            </span>
          </div>
          <span className="shrink-0 text-[11px] text-ink-secondary">{frameCount} 帧</span>
        </header>

        <div className="min-h-0 flex-1 overflow-auto bg-mist p-2">
          {frameCount === 0 ? (
            <div className="flex h-full min-h-24 items-center justify-center">
              <span className="h-5 w-5 animate-spin rounded-full border-2 border-accent/25 border-t-accent" />
            </div>
          ) : (
            <canvas
              ref={canvasRef}
              className="block h-auto w-full bg-white shadow-soft"
              aria-label="滚动截图实时预览"
            />
          )}
        </div>

        {outputSize.width > 0 && (
          <footer className="h-7 shrink-0 border-t border-mist px-3 text-right text-[10px] leading-7 text-ink-secondary">
            {outputSize.width} × {outputSize.height}
          </footer>
        )}
      </section>

      <div
        className="capsule absolute select-none"
        style={toolbarStyle}
        onMouseEnter={handleEnter}
        onMouseLeave={handleLeave}
        onMouseDown={(event) => event.stopPropagation()}
      >
        <button
          type="button"
          className={`tool-btn ${canExport ? '' : 'cursor-not-allowed opacity-40'}`}
          title="保存滚动截图"
          disabled={!canExport}
          onClick={onSave}
        >
          <Icon name="save" />
        </button>
        <button
          type="button"
          className={`tool-btn text-primary ${canExport ? '' : 'cursor-not-allowed opacity-40'}`}
          title="贴图"
          disabled={!canExport}
          onClick={onPin}
        >
          <Icon name="pin" />
        </button>
        <div className="mx-1 h-5 w-px bg-mist" />
        <button type="button" className="tool-btn text-danger" title="取消 (Esc)" onClick={onCancel}>
          <Icon name="close" />
        </button>
        <button
          type="button"
          className={`tool-btn ${canExport ? '' : 'cursor-not-allowed opacity-40'}`}
          style={{ color: TOKENS.pikachuYellow }}
          title="复制滚动截图 (Ctrl+C / Enter)"
          disabled={!canExport}
          onClick={onCopy}
        >
          <Icon name="check" />
        </button>
      </div>

      {/* 选区底部：向下/向上两个自动采集小按钮；再点同方向停止，点另一方向换向。 */}
      <div
        className="absolute flex select-none gap-1"
        style={autoControlStyle}
        onMouseEnter={handleEnter}
        onMouseLeave={handleLeave}
        onMouseDown={(event) => event.stopPropagation()}
      >
        {(['forward', 'reverse'] as const).map((direction) => {
          const active = autoScrollActive && autoScrollDirection === direction
          const label = direction === 'forward' ? '向下' : '向上'
          return (
            <button
              key={direction}
              type="button"
              className={`flex h-full flex-1 items-center justify-center gap-1 rounded-card border px-2 text-xs font-medium shadow-pop transition-colors ${
                active
                  ? 'border-primary bg-primary text-white'
                  : 'border-mist bg-paper text-ink hover:border-primary'
              } ${exporting ? 'cursor-not-allowed opacity-40' : ''}`}
              aria-pressed={active}
              title={active ? `停止${label}自动滚动截图` : `开始${label}自动滚动截图`}
              disabled={exporting}
              onClick={() => onToggleAutoScroll(direction)}
            >
              <span className={`inline-flex ${direction === 'reverse' ? 'rotate-180' : ''}`}>
                <Icon name="scroll" />
              </span>
              <span>{active ? `停止${label}` : `${label}采集`}</span>
              {active && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-white" />}
            </button>
          )
        })}
      </div>
    </>
  )
}
