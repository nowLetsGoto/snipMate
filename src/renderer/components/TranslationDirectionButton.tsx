import { useEffect, useRef } from 'react'
import type { TranslationDirection } from '@renderer/translation-direction'

const DOUBLE_CLICK_DELAY_MS = 220

interface TranslationDirectionButtonProps {
  direction: TranslationDirection
  onTranslate: () => void
  onToggle: () => void
  className?: string
}

/** 单击翻译、双击切换方向；延迟单击以避免双击同时触发两次翻译。 */
export function TranslationDirectionButton({
  direction,
  onTranslate,
  onToggle,
  className = 'tool-btn'
}: TranslationDirectionButtonProps): React.JSX.Element {
  const clickTimerRef = useRef<number | null>(null)

  const clearClickTimer = (): void => {
    if (clickTimerRef.current === null) return
    window.clearTimeout(clickTimerRef.current)
    clickTimerRef.current = null
  }

  useEffect(() => clearClickTimer, [])

  const label = direction === 'zh-en' ? '中/英' : '英/中'
  const handleClick = (): void => {
    if (clickTimerRef.current !== null) {
      clearClickTimer()
      return
    }
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null
      onTranslate()
    }, DOUBLE_CLICK_DELAY_MS)
  }

  const handleDoubleClick = (): void => {
    clearClickTimer()
    onToggle()
  }

  return (
    <button
      type="button"
      className={className}
      title={`${label}：单击翻译，双击切换`}
      aria-label={`${label}，单击翻译，双击切换方向`}
      onClick={handleClick}
      onDoubleClick={handleDoubleClick}
    >
      <span className="text-[10px] font-semibold leading-none">{label}</span>
    </button>
  )
}
