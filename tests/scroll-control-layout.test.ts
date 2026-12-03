import { describe, expect, it } from 'vitest'
import {
  AUTO_SCROLL_BUTTON_GAP,
  AUTO_SCROLL_BUTTON_MAX_HEIGHT,
  resolveAutoScrollButtonLayout
} from '../src/renderer/capture/scroll-control-layout'

describe('自动滚动按钮布局', () => {
  it('常规空间使用最大高度，按钮在选区下方', () => {
    const layout = resolveAutoScrollButtonLayout(700, 900)
    expect(layout.top).toBe(700 + AUTO_SCROLL_BUTTON_GAP)
    expect(layout.top).toBeGreaterThan(700)
    expect(layout.height).toBe(AUTO_SCROLL_BUTTON_MAX_HEIGHT)
  })

  it('选区贴近屏幕底部时压缩高度，但 top 仍在绿色边界下方', () => {
    const layout = resolveAutoScrollButtonLayout(870, 900)
    expect(layout.top).toBe(872)
    expect(layout.top).toBeGreaterThan(870)
    expect(layout.height).toBe(26)
    expect(layout.top + layout.height).toBeLessThanOrEqual(900)
  })

  it('极窄底部空间也不回退到选区内部', () => {
    const layout = resolveAutoScrollButtonLayout(880, 900)
    expect(layout.top).toBe(882)
    expect(layout.top).toBeGreaterThan(880)
    expect(layout.height).toBeGreaterThanOrEqual(18)
  })
})
