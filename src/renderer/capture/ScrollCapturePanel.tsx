/**
 * 滚动截图控制条（P1）：手动滚动 + 逐帧捕获 + 完成拼接。
 * 面板悬停时关闭鼠标穿透（可点击），离开后恢复穿透（可滚动下层页面）。
 */
import React, { useCallback } from 'react'

export interface ScrollCapturePanelProps {
  frameCount: number
  busy: boolean
  /** 已生成长图（进入导出态） */
  finished: boolean
  onCapture: () => void
  onFinish: () => void
  onCancel: () => void
  onCopy: () => void
  onSave: () => void
  onPin: () => void
  onRestart: () => void
  /** 面板定位（选区下方居中） */
  panelStyle: React.CSSProperties
}

export function ScrollCapturePanel(props: ScrollCapturePanelProps): React.JSX.Element {
  const {
    frameCount,
    busy,
    finished,
    onCapture,
    onFinish,
    onCancel,
    onCopy,
    onSave,
    onPin,
    onRestart,
    panelStyle
  } = props

  // 悬停面板 → 接管鼠标；离开 → 穿透给下层页面滚动
  const handleEnter = useCallback((): void => {
    window.snip.setIgnoreMouseEvents(false)
  }, [])
  const handleLeave = useCallback((): void => {
    if (!finished) {
      window.snip.setIgnoreMouseEvents(true)
    }
  }, [finished])

  return (
    <div
      className="absolute flex flex-col items-center gap-2"
      style={panelStyle}
      onMouseEnter={handleEnter}
      onMouseLeave={handleLeave}
    >
      <div className="capsule px-3 py-2">
        {finished ? (
          <>
            <span className="mr-1 text-xs text-ink-secondary">长图已拼接（{frameCount} 帧）</span>
            <button type="button" className="btn-primary !px-3 !py-1.5 text-xs" onClick={onCopy}>
              复制
            </button>
            <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" onClick={onSave}>
              保存
            </button>
            <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" onClick={onPin}>
              贴图
            </button>
            <button type="button" className="btn-secondary !px-3 !py-1.5 text-xs" onClick={onRestart}>
              重来
            </button>
            <button
              type="button"
              className="!px-3 !py-1.5 rounded-card text-xs font-medium text-danger transition-colors duration-150 hover:bg-danger-soft"
              onClick={onCancel}
            >
              取消
            </button>
          </>
        ) : (
          <>
            <span className="mr-1 text-xs text-ink-secondary">已捕获 {frameCount} 帧</span>
            <button
              type="button"
              className="btn-primary !px-3 !py-1.5 text-xs"
              disabled={busy}
              onClick={onCapture}
            >
              {busy ? '捕获中…' : '捕获'}
            </button>
            <button
              type="button"
              className="btn-secondary !px-3 !py-1.5 text-xs"
              disabled={frameCount === 0 || busy}
              onClick={onFinish}
            >
              完成拼接
            </button>
            <button
              type="button"
              className="!px-3 !py-1.5 rounded-card text-xs font-medium text-danger transition-colors duration-150 hover:bg-danger-soft"
              onClick={onCancel}
            >
              取消
            </button>
          </>
        )}
      </div>
      {!finished && (
        <div className="rounded-card bg-ink/80 px-3 py-1.5 text-xs text-white shadow-soft">
          在下层页面滚动内容后点「捕获」逐帧抓取，重叠区域将自动检测拼接
        </div>
      )}
    </div>
  )
}
