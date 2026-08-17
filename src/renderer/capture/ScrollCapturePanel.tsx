/** 滚动截图右侧实时预览 + 导出工具条。 */
import React, { useCallback, useEffect, useRef } from 'react'
import { Icon } from '@renderer/components/AnnotationToolbar'
import { TOKENS } from '@shared/constants'

export type ScrollCaptureStatus =
  | 'starting'
  | 'waiting'
  | 'capturing'
  | 'no-overlap'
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
  previewStyle: React.CSSProperties
  toolbarStyle: React.CSSProperties
}

const STATUS_TEXT: Record<ScrollCaptureStatus, string> = {
  starting: '准备中',
  waiting: '等待滚动',
  capturing: '正在采集',
  'no-overlap': '滚动过快',
  error: '采集失败'
}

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
    previewStyle,
    toolbarStyle
  } = props
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const canExport = frameCount > 0 && !exporting

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || frameCount === 0) return
    renderPreview(canvas)
  }, [frameCount, previewVersion, renderPreview])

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
                status === 'error' || status === 'no-overlap'
                  ? 'bg-danger'
                  : busy
                    ? 'animate-pulse bg-primary'
                    : 'bg-accent'
              }`}
            />
            <span className="truncate text-xs font-medium text-ink">{STATUS_TEXT[status]}</span>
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
    </>
  )
}
