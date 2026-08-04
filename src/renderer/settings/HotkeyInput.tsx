/**
 * 快捷键录制输入控件：聚焦后按下组合键生成 Electron accelerator 字符串。
 * Backspace/Delete 清空；Esc 退出录制。
 *
 * 安全约束：非 F1–F24 主键必须带 Ctrl/Command/Alt 修饰键，否则拒绝录制并提示，
 * 避免注册全局快捷键后吞掉系统中该按键的所有输入。
 */
import React, { useCallback, useState } from 'react'
import { buildAccelerator, keyToAccelerator } from './hotkey-utils'

export interface HotkeyInputProps {
  value: string
  onChange: (accelerator: string) => void
  placeholder?: string
}

const IS_MAC = navigator.platform.toUpperCase().includes('MAC')

export function HotkeyInput({ value, onChange, placeholder = '未设置' }: HotkeyInputProps): React.JSX.Element {
  const [recording, setRecording] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const startRecording = useCallback((): void => {
    setError(null)
    setRecording(true)
  }, [])

  const stopRecording = useCallback((): void => {
    setRecording(false)
  }, [])

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLButtonElement>): void => {
      if (!recording) return
      e.preventDefault()
      e.stopPropagation()

      if (e.key === 'Escape') {
        setError(null)
        setRecording(false)
        return
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        setError(null)
        onChange('')
        setRecording(false)
        return
      }

      const mainKey = keyToAccelerator(e.key)
      if (!mainKey) return

      const result = buildAccelerator(
        mainKey,
        { metaKey: e.metaKey, ctrlKey: e.ctrlKey, altKey: e.altKey, shiftKey: e.shiftKey },
        IS_MAC
      )
      if (!result.ok) {
        // 拒绝录制：保持录制态让用户直接重按，并给出原因
        setError(result.reason)
        return
      }

      setError(null)
      onChange(result.accelerator)
      setRecording(false)
    },
    [recording, onChange]
  )

  return (
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        className={`h-8 min-w-[140px] rounded-ctrl border px-3 text-left text-xs transition-colors duration-150 ${
          error
            ? 'border-danger bg-paper text-danger'
            : recording
              ? 'border-accent bg-accent-soft text-accent'
              : 'border-gray-200 bg-paper text-ink hover:border-primary'
        }`}
        onClick={startRecording}
        onKeyDown={handleKeyDown}
        onBlur={stopRecording}
      >
        {recording ? '按下快捷键…（Backspace 清空）' : value || <span className="text-ink-disabled">{placeholder}</span>}
      </button>
      {error && <span className="max-w-[220px] text-[11px] leading-4 text-danger">{error}</span>}
    </div>
  )
}
