/**
 * 跨屏光标 → 选区的纯函数（无 DOM / React 依赖，便于单测）。
 *
 * 背景：多屏场景下遮罩窗只能收到「本窗内」的 mousemove，鼠标移出本屏后本屏窗失跟。
 * 因此改由主进程按 CURSOR_POLL_MS 轮询 screen.getCursorScreenPoint() 并广播
 * capture:cursor（全局虚拟桌面 DIP 坐标 + 光标所在显示器 id），各遮罩窗统一消费。
 *
 * 坐标系约定：
 *   - globalPoint：全局虚拟桌面 DIP（可能为负，如主屏左侧的副屏）
 *   - displayBounds：本窗所在显示器的全局 DIP 矩形
 *   - 返回值：display-relative DIP（与 selectionForPoint / SelectionOverlay 一致）
 */
import type { Point, Rect } from '@shared/types'
import { selectionForPoint } from './selection-utils'

/** 全局 DIP 坐标 → 指定显示器的 display-relative DIP 坐标 */
export function toLocalPoint(globalPoint: Point, displayBounds: Rect): Point {
  return {
    x: globalPoint.x - displayBounds.x,
    y: globalPoint.y - displayBounds.y
  }
}

/** 由显示器 bounds 推出 display-relative 的全屏矩形（原点恒为 0,0） */
export function screenRectOf(displayBounds: Rect): Rect {
  return { x: 0, y: 0, width: displayBounds.width, height: displayBounds.height }
}

/**
 * 根据一次 capture:cursor 广播，算出「本遮罩窗」应显示的选区。
 *
 * 规则（顺序即优先级）：
 *   1. 本窗 displayId 未知（query 未注入）           → null（不猜，交由整屏回退路径）
 *   2. 光标所在显示器 ≠ 本窗显示器                    → null（光标不在本屏，隐藏选区）
 *   3. 否则                                          → selectionForPoint(局部光标, windows, 整屏)
 *
 * 不变量：返回 null 或一个落在本屏 screenRect 内的合法矩形；与 windows 顺序无关；不修改入参。
 *
 * @param globalPoint      主进程广播的全局 DIP 光标位置
 * @param cursorDisplayId  光标当前所在显示器 id
 * @param windowDisplayId  本遮罩窗所在显示器 id（WindowContext.displayId，可能 undefined）
 * @param displayBounds    本遮罩窗所在显示器的全局 DIP bounds
 * @param windows          本屏 display-relative DIP 窗口矩形集合
 */
export function selectionForCursor(
  globalPoint: Point,
  cursorDisplayId: number,
  windowDisplayId: number | undefined,
  displayBounds: Rect,
  windows: Rect[]
): Rect | null {
  if (windowDisplayId === undefined) return null
  if (cursorDisplayId !== windowDisplayId) return null
  return selectionForPoint(toLocalPoint(globalPoint, displayBounds), windows, screenRectOf(displayBounds))
}
