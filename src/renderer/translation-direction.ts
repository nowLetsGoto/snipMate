import { useCallback, useEffect, useRef, useState } from 'react'
import type { AppSettings, TranslateTargetLang } from '@shared/types'

export type TranslationDirection = 'zh-en' | 'en-zh'

/** 按当前目标语言显示中英方向；翻译按钮只在中英文之间切换。 */
export function directionForTarget(targetLang: TranslateTargetLang): TranslationDirection {
  return targetLang === 'en' ? 'zh-en' : 'en-zh'
}

export function targetForDirection(direction: TranslationDirection): 'zh' | 'en' {
  return direction === 'zh-en' ? 'en' : 'zh'
}

/**
 * 统一管理翻译方向，并监听设置窗口 / 其他窗口的实时修改。
 * setSettings 使用完整 translation 对象，避免覆盖用户已保存的百度密钥。
 */
export function useTranslationDirection(): {
  direction: TranslationDirection
  toggleDirection: () => Promise<void>
} {
  const [targetLang, setTargetLang] = useState<TranslateTargetLang>('zh')
  const settingsRef = useRef<AppSettings | null>(null)

  const applySettings = useCallback((settings: AppSettings): void => {
    settingsRef.current = settings
    setTargetLang(settings.translation.targetLang)
  }, [])

  useEffect(() => {
    let active = true
    void window.snip.getSettings().then((settings) => {
      if (active) applySettings(settings)
    })
    const offChanged = window.snip.onSettingsChanged((settings) => {
      if (active) applySettings(settings)
    })
    return () => {
      active = false
      offChanged()
    }
  }, [applySettings])

  const toggleDirection = useCallback(async (): Promise<void> => {
    const current = settingsRef.current ?? (await window.snip.getSettings())
    const currentDirection = directionForTarget(current.translation.targetLang)
    const nextTarget = targetForDirection(currentDirection === 'zh-en' ? 'en-zh' : 'zh-en')
    const nextTranslation = { ...current.translation, targetLang: nextTarget }
    const optimistic = { ...current, translation: nextTranslation }
    applySettings(optimistic)
    try {
      const saved = await window.snip.setSettings({ translation: nextTranslation })
      applySettings(saved)
    } catch (error) {
      applySettings(current)
      console.error('[translation] 切换目标语言失败:', error)
    }
  }, [applySettings])

  return { direction: directionForTarget(targetLang), toggleDirection }
}
