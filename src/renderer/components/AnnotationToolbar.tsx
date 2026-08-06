/**
 * 胶囊标注工具条：撤销 · 7 类工具 · 色板/粗细 · 滚动截图/导出。
 * compact 模式（pin 再标注）：只显示工具 + 撤销 + 完成/取消。
 */
import React from 'react'
import type { AnnotationStyle, AnnotationTool } from '@shared/types'
import { ANNOTATION_COLORS, STROKE_WIDTHS, TOKENS } from '@shared/constants'
import type { TranslationDirection } from '@renderer/translation-direction'
import { TranslationDirectionButton } from './TranslationDirectionButton'

// ---------- 线性图标（stroke 1.5，圆角端点） ----------

export type IconName =
  | 'undo'
  | 'rect'
  | 'ellipse'
  | 'arrow'
  | 'pen'
  | 'text'
  | 'mosaic'
  | 'eraser'
  | 'scroll'
  | 'translate'
  | 'copy'
  | 'pin'
  | 'save'
  | 'close'
  | 'check'

export function Icon({ name }: { name: IconName }): React.JSX.Element {
  const common = {
    width: 18,
    height: 18,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const
  }
  switch (name) {
    case 'undo':
      return (
        <svg {...common}>
          <path d="M9 14 4 9l5-5" />
          <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
        </svg>
      )
    case 'rect':
      return (
        <svg {...common}>
          <rect x="4" y="6" width="16" height="12" rx="2" />
        </svg>
      )
    case 'ellipse':
      return (
        <svg {...common}>
          <ellipse cx="12" cy="12" rx="8" ry="6" />
        </svg>
      )
    case 'arrow':
      return (
        <svg {...common}>
          <path d="M5 19 19 5" />
          <path d="M11 5h8v8" />
        </svg>
      )
    case 'pen':
      return (
        <svg {...common}>
          <path d="M12 19c-3 1.5-6 1.5-8 0 2-4 4-11 9-13 2.5-1 5 1.5 4 4-1.2 3-5 7-5 9Z" />
        </svg>
      )
    case 'text':
      return (
        <svg {...common}>
          <path d="M5 6V4h14v2" />
          <path d="M12 4v16" />
          <path d="M9 20h6" />
        </svg>
      )
    case 'mosaic':
      return (
        <svg {...common}>
          <rect x="4" y="4" width="16" height="16" rx="2" />
          <path d="M9.33 4v16M14.66 4v16M4 9.33h16M4 14.66h16" />
        </svg>
      )
    case 'eraser':
      return (
        <svg {...common}>
          <path d="m4 15 7-7 8 8-4 4H8l-4-4Z" />
          <path d="m11 8 4-4 5 5-4 4" />
          <path d="M8 20h12" />
        </svg>
      )
    case 'scroll':
      return (
        <svg {...common}>
          <rect x="5" y="3" width="14" height="18" rx="2" />
          <path d="M9 7h6" />
          <path d="M12 10v7" />
          <path d="m9 14 3 3 3-3" />
        </svg>
      )
    case 'translate':
      return (
        <svg {...common}>
          <path d="M5 5h8M9 3v2c0 4-2 7-5 9M5 9c1.4 2.2 3.2 3.8 5.4 4.9" />
          <path d="m14 13 4-4 4 4M18 9v12" />
        </svg>
      )
    case 'copy':
      return (
        <svg {...common}>
          <rect x="9" y="9" width="11" height="11" rx="2" />
          <path d="M5 15H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v1" transform="translate(2 0)" />
        </svg>
      )
    case 'pin':
      return (
        <svg {...common}>
          <path d="M12 17v5" />
          <path d="M8 3h8l-1 7 3 3H6l3-3-1-7Z" />
        </svg>
      )
    case 'save':
      return (
        <svg {...common}>
          <path d="M12 3v12" />
          <path d="m7 10 5 5 5-5" />
          <path d="M4 21h16" />
        </svg>
      )
    case 'close':
      return (
        <svg {...common}>
          <path d="m6 6 12 12M18 6 6 18" />
        </svg>
      )
    case 'check':
      return (
        <svg {...common}>
          <path d="m5 13 5 5L20 7" />
        </svg>
      )
    default:
      return <svg {...common} />
  }
}

// ---------- 工具条 ----------

const TOOLS: { tool: AnnotationTool; icon: IconName; label: string }[] = [
  { tool: 'rect', icon: 'rect', label: '矩形' },
  { tool: 'ellipse', icon: 'ellipse', label: '椭圆' },
  { tool: 'arrow', icon: 'arrow', label: '箭头' },
  { tool: 'pen', icon: 'pen', label: '画笔' },
  { tool: 'text', icon: 'text', label: '文字' },
  { tool: 'mosaic', icon: 'mosaic', label: '马赛克' },
  { tool: 'eraser', icon: 'eraser', label: '橡皮擦' }
]

export interface AnnotationToolbarProps {
  activeTool: AnnotationTool | null
  onToolChange: (t: AnnotationTool | null) => void
  style: AnnotationStyle
  onStyleChange: (s: AnnotationStyle) => void
  canUndo: boolean
  onUndo: () => void
  /** region 模式出口 */
  onScrollCapture?: () => void
  onTranslate?: () => void
  translateDirection?: TranslationDirection
  onTranslateDirectionToggle?: () => void
  onCopy?: () => void
  onPin?: () => void
  onSave?: () => void
  onCancel?: () => void
  /** compact（pin 再标注）模式出口 */
  compact?: boolean
  onDone?: () => void
}

function Divider(): React.JSX.Element {
  return <div className="mx-1 h-5 w-px bg-mist" />
}

export function AnnotationToolbar(props: AnnotationToolbarProps): React.JSX.Element {
  const {
    activeTool,
    onToolChange,
    style,
    onStyleChange,
    canUndo,
    onUndo,
    onScrollCapture,
    onTranslate,
    translateDirection = 'en-zh',
    onTranslateDirectionToggle,
    onCopy,
    onPin,
    onSave,
    onCancel,
    compact = false,
    onDone
  } = props

  return (
    <div className="capsule select-none" onMouseDown={(e) => e.stopPropagation()}>
      {/* 撤销 */}
      <button
        type="button"
        className={`tool-btn ${canUndo ? '' : 'cursor-not-allowed opacity-40'}`}
        title="撤销 (Ctrl+Z)"
        disabled={!canUndo}
        onClick={onUndo}
      >
        <Icon name="undo" />
      </button>

      <Divider />

      {/* 7 类工具 */}
      {TOOLS.map(({ tool, icon, label }) => (
        <button
          key={tool}
          type="button"
          className={`tool-btn ${activeTool === tool ? 'tool-btn-active' : ''}`}
          title={label}
          onClick={() => onToolChange(activeTool === tool ? null : tool)}
        >
          <Icon name={icon} />
        </button>
      ))}

      <Divider />

      {/* 色板 */}
      <div className="flex items-center gap-1 px-0.5">
        {ANNOTATION_COLORS.map((color) => (
          <button
            key={color}
            type="button"
            title={color}
            className="h-4 w-4 rounded-full border transition-transform duration-150 hover:scale-110"
            style={{
              background: color,
              borderColor: color === '#FFFFFF' ? '#E2E8F0' : color,
              boxShadow: style.stroke === color ? `0 0 0 2px ${TOKENS.accent}` : 'none'
            }}
            onClick={() => onStyleChange({ ...style, stroke: color })}
          />
        ))}
      </div>

      {/* 粗细 */}
      <div className="flex items-center gap-1 px-1">
        {STROKE_WIDTHS.map((w) => (
          <button
            key={w}
            type="button"
            title={`粗细 ${w}px`}
            className={`flex h-6 w-6 items-center justify-center rounded-ctrl transition-colors duration-150 ${
              style.strokeWidth === w ? 'bg-accent-soft' : 'hover:bg-mist'
            }`}
            onClick={() => onStyleChange({ ...style, strokeWidth: w })}
          >
            <span
              className="rounded-full"
              style={{
                width: w + 2,
                height: w + 2,
                background: style.strokeWidth === w ? TOKENS.accent : TOKENS.inkSecondary
              }}
            />
          </button>
        ))}
      </div>

      <Divider />

      {compact ? (
        <>
          <button type="button" className="tool-btn text-primary" title="完成" onClick={onDone}>
            <Icon name="check" />
          </button>
          <button type="button" className="tool-btn text-danger" title="取消" onClick={onCancel}>
            <Icon name="close" />
          </button>
        </>
      ) : (
        <>
          <button type="button" className="tool-btn" title="滚动截图" onClick={onScrollCapture}>
            <Icon name="scroll" />
          </button>
          {onTranslateDirectionToggle ? (
            <TranslationDirectionButton
              direction={translateDirection}
              onTranslate={() => onTranslate?.()}
              onToggle={onTranslateDirectionToggle}
            />
          ) : (
            <button type="button" className="tool-btn" title="直接翻译" onClick={onTranslate}>
              <Icon name="translate" />
            </button>
          )}
          <button type="button" className="tool-btn" title="复制 (Ctrl+C / Enter)" onClick={onCopy}>
            <Icon name="copy" />
          </button>
          <button type="button" className="tool-btn text-primary" title="贴图 (F3)" onClick={onPin}>
            <Icon name="pin" />
          </button>
          <button type="button" className="tool-btn" title="保存" onClick={onSave}>
            <Icon name="save" />
          </button>
          <button type="button" className="tool-btn text-danger" title="取消 (Esc)" onClick={onCancel}>
            <Icon name="close" />
          </button>
        </>
      )}
    </div>
  )
}
