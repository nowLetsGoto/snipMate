import { describe, expect, it } from 'vitest'
import { directionForTarget, targetForDirection } from '../src/renderer/translation-direction'

describe('翻译方向按钮', () => {
  it('目标语言为英文时显示中文转英文', () => {
    expect(directionForTarget('en')).toBe('zh-en')
  })

  it('目标语言为中文时显示英文转中文', () => {
    expect(directionForTarget('zh')).toBe('en-zh')
  })

  it('方向切换始终同步到中英文目标语言', () => {
    expect(targetForDirection('zh-en')).toBe('en')
    expect(targetForDirection('en-zh')).toBe('zh')
  })
})
