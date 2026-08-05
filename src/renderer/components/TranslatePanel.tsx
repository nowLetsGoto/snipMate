/**
 * 译文面板：贴图右侧独立面板，展示 OCR 原文 + 译文，可分别复制。
 * - loading：识别并翻译中（含 OCR 进度）
 * - NO_BAIDU_KEY：未配置密钥，引导去设置
 * - 其他 error：展示错误信息
 * 不破坏原图；onMouseDown 阻止冒泡，避免拖动贴图窗。
 */
import { useState, type ReactNode } from 'react'
import type { TranslateResult } from '@shared/types'
import { TOKENS, TRANSLATE_TARGET_LANGS } from '@shared/constants'

export type TranslatePanelResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

interface TranslatePanelProps {
  loading: boolean
  result: TranslateResult | null
  /** 相对于贴图窗口左侧的 DIP 偏移。 */
  left: number
  /** 相对于贴图窗口顶部的 DIP 偏移。 */
  top: number
  width: number
  height: number
  onResizeStart?: (edge: TranslatePanelResizeEdge, event: React.PointerEvent<HTMLSpanElement>) => void
  onClose: () => void
  onOpenSettings: () => void
}

/** 复制按钮：点击复制文本，1.2s 内显示"已复制" */
function CopyButton({ text, label }: { text: string; label: string }): ReactNode {
  const [copied, setCopied] = useState(false)
  const onClick = (): void => {
    if (!text) return
    void navigator.clipboard?.writeText(text).then(
      () => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1200)
      },
      () => undefined
    )
  }
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={!text}
      className="rounded-ctrl px-2 py-0.5 text-[11px] font-medium transition-colors disabled:opacity-40"
      style={{ background: 'rgba(255,255,255,0.12)', color: copied ? TOKENS.primary : '#fff' }}
    >
      {copied ? '已复制' : label}
    </button>
  )
}

function Block({ title, value, onCopy }: { title: string; value: string; onCopy: string }): ReactNode {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center justify-between">
        <span className="text-[11px] font-medium text-white/70">{title}</span>
        <CopyButton text={value} label={onCopy} />
      </div>
      <textarea
        readOnly
        value={value}
        rows={Math.min(6, Math.max(2, value.split('\n').length))}
        className="max-h-40 w-full resize-none overflow-y-auto rounded-ctrl bg-black/20 p-2 text-xs leading-5 text-white outline-none"
        style={{ userSelect: 'text' }}
      />
    </div>
  )
}

export function TranslatePanel({
  loading,
  result,
  left,
  top,
  width,
  height,
  onResizeStart,
  onClose,
  onOpenSettings
}: TranslatePanelProps): React.JSX.Element {
  const targetLabel = result?.to
    ? TRANSLATE_TARGET_LANGS.find((language) => language.code === result.to)?.label ?? result.to
    : ''

  return (
    <div
      data-translate-panel="true"
      className="absolute left-0 top-0 z-30 flex min-h-0 flex-col rounded-card text-white"
      style={{
        left,
        top,
        width,
        height,
        background: 'rgba(45,55,72,0.94)',
        boxShadow: '0 4px 16px rgba(0,0,0,0.22)'
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      {onResizeStart &&
        (
          [
            ['n', 'left-2 right-2 -top-1 h-2', 'ns-resize'],
            ['s', 'bottom-1 left-2 right-2 h-2', 'ns-resize'],
            ['e', 'right-1 top-2 bottom-2 w-2', 'ew-resize'],
            ['w', 'left-1 top-2 bottom-2 w-2', 'ew-resize'],
            ['ne', 'right-1 -top-1 h-3 w-3', 'nesw-resize'],
            ['nw', 'left-1 -top-1 h-3 w-3', 'nwse-resize'],
            ['se', 'bottom-1 right-1 h-3 w-3', 'nwse-resize'],
            ['sw', 'bottom-1 left-1 h-3 w-3', 'nesw-resize']
          ] as const
        ).map(([edge, className, cursor]) => (
          <span
            key={edge}
            aria-hidden="true"
            className={`absolute z-40 ${className}`}
            style={{ cursor }}
            onPointerDown={(event) => onResizeStart(edge, event)}
          />
        ))}

      {/* 头部 */}
      <div className="flex shrink-0 items-center justify-between px-3 pb-1 pt-2">
        <span className="text-xs font-semibold">翻译</span>
        <button
          type="button"
          title="关闭"
          onClick={onClose}
          className="flex h-5 w-5 items-center justify-center rounded-ctrl text-white/70 transition-colors hover:bg-white/15"
        >
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      </div>

      {/* 内容 */}
      <div
        data-translate-scroll="true"
        className="min-h-0 flex-1 space-y-2 overflow-y-auto overscroll-contain px-3 pb-3"
      >
        {loading && (
          <div className="flex items-center gap-2 py-3 text-xs text-white/80">
            <span
              className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-white/30"
              style={{ borderTopColor: TOKENS.primary }}
            />
            正在识别并翻译…
          </div>
        )}

        {!loading && result?.error === 'NO_BAIDU_KEY' && (
          <div className="space-y-2 py-1">
            <p className="text-xs leading-5 text-white/85">
              尚未配置翻译密钥。SnipMate 使用百度翻译（免费额度），
              需在「设置 → 翻译」中填写 AppID 与密钥。
            </p>
            <button
              type="button"
              onClick={onOpenSettings}
              className="rounded-ctrl px-3 py-1.5 text-xs font-medium text-white"
              style={{ background: TOKENS.primary }}
            >
              去设置
            </button>
          </div>
        )}

        {!loading && result && result.error && result.error !== 'NO_BAIDU_KEY' && (
          <div className="py-1">
            <p className="text-xs leading-5" style={{ color: TOKENS.danger }}>
              {result.error}
            </p>
          </div>
        )}

        {!loading && result && !result.error && (
          <div className="space-y-2">
            {result.source && (
              <Block title="原文" value={result.source} onCopy="复制原文" />
            )}
            {result.target && (
              <Block title={targetLabel ? `译文（${targetLabel}）` : '译文'} value={result.target} onCopy="复制译文" />
            )}
            {!result.source && !result.target && (
              <p className="py-1 text-xs text-white/70">未在图片中识别到文字。</p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
