/** 贴图缩放的几何计算（坐标均为窗口 DIP）。 */

export interface ZoomBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface ZoomSize {
  width: number
  height: number
}

export interface PinWheelIntent {
  /** wheel 起点是否位于翻译面板的可滚动内容区 */
  insideTranslateScroll: boolean
  /** Ctrl/Command + wheel；macOS 触控板捏合也会以 ctrlKey=true 上报 */
  zoomModifier: boolean
}

/**
 * 翻译内容区的普通滚轮优先滚动文字；加修饰键/捏合时则缩放贴图。
 * 面板头部和图片区没有内容滚动冲突，保持原有滚轮缩放行为。
 */
export function shouldZoomPinFromWheel(intent: PinWheelIntent): boolean {
  return intent.zoomModifier || !intent.insideTranslateScroll
}

/**
 * 计算以贴图中心为锚点的缩放后窗口位置。
 * 尺寸变化时将左上角反向移动半个尺寸差，保证窗口中心保持不动。
 */
export function zoomBoundsAroundCenter(
  current: ZoomBounds,
  nextSize: ZoomSize
): { position: { x: number; y: number }; size: ZoomSize } {
  return {
    position: {
      x: current.x + (current.width - nextSize.width) / 2,
      y: current.y + (current.height - nextSize.height) / 2
    },
    size: nextSize
  }
}
