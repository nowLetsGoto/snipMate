/**
 * 自动滚动按钮必须贴在选区绿色下边界之外，不能因为屏幕底部空间不足
 * 回退到选区内部。空间不足时压缩按钮高度，而不是把 top 移到边界上方。
 */
export const AUTO_SCROLL_BUTTON_MAX_HEIGHT = 28
export const AUTO_SCROLL_BUTTON_MIN_HEIGHT = 18
export const AUTO_SCROLL_BUTTON_GAP = 2
const SCREEN_MARGIN = 2

export interface AutoScrollButtonLayout {
  /** 始终 >= 选区底部 + gap。 */
  top: number
  height: number
}

export function resolveAutoScrollButtonLayout(
  selectionBottom: number,
  screenHeight: number
): AutoScrollButtonLayout {
  const top = selectionBottom + AUTO_SCROLL_BUTTON_GAP
  const available = Math.max(0, screenHeight - top - SCREEN_MARGIN)
  return {
    top,
    height: Math.max(
      AUTO_SCROLL_BUTTON_MIN_HEIGHT,
      Math.min(AUTO_SCROLL_BUTTON_MAX_HEIGHT, available)
    )
  }
}
