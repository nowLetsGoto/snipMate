/**
 * selectionForCursor / toLocalPoint / screenRectOf 纯函数测试。
 *
 * 这些函数是「跨多屏实时跟随」渲染层的核心：主进程广播 capture:cursor
 * （全局 DIP 光标 + 光标所在显示器 id），各遮罩窗统一调用 selectionForCursor
 * 重算本屏选区。光标不在本屏的窗必须返回 null（隐藏选区）。
 *
 * 所有函数均为纯函数（无 DOM / React 依赖），坐标系约定见 cursor-utils.ts。
 */
import { describe, expect, it } from 'vitest'
import type { Point, Rect } from '../src/shared/types'
import {
  screenRectOf,
  selectionForCursor,
  toLocalPoint
} from '../src/renderer/capture/cursor-utils'

// ---------- 测试固定数据 ----------

/** 主屏：全局 DIP 原点 (0,0) */
const PRIMARY_BOUNDS: Rect = { x: 0, y: 0, width: 1920, height: 1080 }
/** 右侧副屏：原点 (1920,0) */
const RIGHT_SECONDARY_BOUNDS: Rect = { x: 1920, y: 0, width: 1920, height: 1080 }
/** 左侧副屏：原点 (-1920,0)，验证负坐标也能正确换算 */
const LEFT_SECONDARY_BOUNDS: Rect = { x: -1920, y: 0, width: 1920, height: 1080 }
/** 更远副屏：原点 (2560,0)，验证任意非零原点偏移都能正确换算 */
const FAR_SECONDARY_BOUNDS: Rect = { x: 2560, y: 0, width: 1440, height: 900 }

/** 主屏内的两个窗口：一个常规窗口，一个顶部任务栏条 */
const PRIMARY_WINDOWS: Rect[] = [
  { x: 100, y: 100, width: 800, height: 600 },
  { x: 0, y: 0, width: 1920, height: 40 }
]

// ---------- toLocalPoint ----------

describe('toLocalPoint — 全局 DIP → display-relative DIP', () => {
  it('主屏（原点 0,0）下坐标不变', () => {
    const p: Point = { x: 400, y: 300 }
    expect(toLocalPoint(p, PRIMARY_BOUNDS)).toEqual({ x: 400, y: 300 })
  })

  it('右侧副屏：减去全局原点 x 偏移', () => {
    const p: Point = { x: 1920 + 250, y: 300 }
    expect(toLocalPoint(p, RIGHT_SECONDARY_BOUNDS)).toEqual({ x: 250, y: 300 })
  })

  it('左侧副屏（原点为负）：加上偏移后回到正坐标', () => {
    const p: Point = { x: -1920 + 50, y: 200 }
    expect(toLocalPoint(p, LEFT_SECONDARY_BOUNDS)).toEqual({ x: 50, y: 200 })
  })

  it('更远副屏（原点 2560）：减去任意非零全局原点偏移', () => {
    const p: Point = { x: 2560 + 400, y: 300 }
    expect(toLocalPoint(p, FAR_SECONDARY_BOUNDS)).toEqual({ x: 400, y: 300 })
  })

  it('不修改入参（纯函数）', () => {
    const p: Point = { x: 2000, y: 500 }
    const before = { ...p }
    toLocalPoint(p, RIGHT_SECONDARY_BOUNDS)
    expect(p).toEqual(before)
  })
})

// ---------- screenRectOf ----------

describe('screenRectOf — 由显示器 bounds 推出 display-relative 全屏矩形', () => {
  it('主屏：原点归零，宽高保留', () => {
    expect(screenRectOf(PRIMARY_BOUNDS)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 })
  })

  it('右侧副屏：同样归一化为原点 0,0', () => {
    expect(screenRectOf(RIGHT_SECONDARY_BOUNDS)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 })
  })

  it('左侧副屏（负原点）：结果仍为原点 0,0，不受全局原点影响', () => {
    expect(screenRectOf(LEFT_SECONDARY_BOUNDS)).toEqual({ x: 0, y: 0, width: 1920, height: 1080 })
  })
})

// ---------- selectionForCursor ----------

describe('selectionForCursor — 跨屏光标 → 本屏选区', () => {
  it('本窗 displayId 未知（undefined）→ null（交由整屏回退路径）', () => {
    const result = selectionForCursor(
      { x: 400, y: 300 },
      1, // cursorDisplayId
      undefined, // windowDisplayId
      PRIMARY_BOUNDS,
      PRIMARY_WINDOWS
    )
    expect(result).toBeNull()
  })

  it('光标所在显示器 ≠ 本窗显示器 → null（光标不在本屏，隐藏选区）', () => {
    // 本窗是主屏(id:1)，但光标实际在右侧副屏(id:2)
    const result = selectionForCursor(
      { x: 1920 + 100, y: 200 }, // 副屏全局坐标
      2, // cursorDisplayId（副屏）
      1, // windowDisplayId（主屏）
      PRIMARY_BOUNDS,
      PRIMARY_WINDOWS
    )
    expect(result).toBeNull()
  })

  it('光标与本窗同屏，命中一个窗口 → 返回该窗口矩形', () => {
    const result = selectionForCursor(
      { x: 300, y: 350 }, // 主屏局部命中 window[0]
      1,
      1,
      PRIMARY_BOUNDS,
      PRIMARY_WINDOWS
    )
    // window[0] = { x:100, y:100, width:800, height:600 }，点 (300,350) 命中它
    expect(result).toEqual({ x: 100, y: 100, width: 800, height: 600 })
  })

  it('光标与本窗同屏，未命中任何窗口 → 返回整屏', () => {
    const result = selectionForCursor(
      { x: 1000, y: 800 }, // 主屏内但避开 taskbar(0..40) 与 win[0]
      1,
      1,
      PRIMARY_BOUNDS,
      PRIMARY_WINDOWS
    )
    expect(result).toEqual({ x: 0, y: 0, width: 1920, height: 1080 })
  })

  it('右侧副屏：使用全局坐标换算局部坐标后再命中窗口', () => {
    // 副屏内窗口位于局部 (100,100,800,600) → 全局 (2020,100)-(2820,700)
    const secondaryWindows: Rect[] = [{ x: 100, y: 100, width: 800, height: 600 }]
    const result = selectionForCursor(
      { x: 1920 + 300, y: 350 }, // 全局坐标 = 副屏局部 (300,350)
      2,
      2,
      RIGHT_SECONDARY_BOUNDS,
      secondaryWindows
    )
    expect(result).toEqual({ x: 100, y: 100, width: 800, height: 600 })
  })

  it('左侧副屏（负原点）：负全局坐标也能正确换算', () => {
    const secondaryWindows: Rect[] = [{ x: 50, y: 50, width: 400, height: 300 }]
    const result = selectionForCursor(
      { x: -1920 + 100, y: 120 }, // 全局坐标 = 副屏局部 (100,120)
      -1,
      -1,
      LEFT_SECONDARY_BOUNDS,
      secondaryWindows
    )
    expect(result).toEqual({ x: 50, y: 50, width: 400, height: 300 })
  })

  it('更远副屏（原点 2560）：任意非零偏移下全局坐标换算局部坐标后命中窗口', () => {
    const secondaryWindows: Rect[] = [{ x: 100, y: 100, width: 800, height: 600 }]
    const result = selectionForCursor(
      { x: 2560 + 300, y: 350 }, // 全局坐标 = 副屏局部 (300,350)
      3,
      3,
      FAR_SECONDARY_BOUNDS,
      secondaryWindows
    )
    expect(result).toEqual({ x: 100, y: 100, width: 800, height: 600 })
  })

  it('重叠窗口 → 返回并集包围盒', () => {
    const overlapping: Rect[] = [
      { x: 100, y: 100, width: 400, height: 400 },
      { x: 300, y: 300, width: 400, height: 400 }
    ]
    // 点 (350, 350) 同时命中两个 → 并集 {x:100,y:100,width:600,height:600}
    const result = selectionForCursor(
      { x: 350, y: 350 },
      1,
      1,
      PRIMARY_BOUNDS,
      overlapping
    )
    expect(result).toEqual({ x: 100, y: 100, width: 600, height: 600 })
  })

  it('windows 数组顺序无关（交换后仍得同一并集）', () => {
    const a: Rect[] = [
      { x: 100, y: 100, width: 400, height: 400 },
      { x: 300, y: 300, width: 400, height: 400 }
    ]
    const b: Rect[] = [a[1], a[0]]
    const pa = selectionForCursor({ x: 350, y: 350 }, 1, 1, PRIMARY_BOUNDS, a)
    const pb = selectionForCursor({ x: 350, y: 350 }, 1, 1, PRIMARY_BOUNDS, b)
    expect(pa).toEqual(pb)
  })

  it('不修改入参 windows / displayBounds（纯函数）', () => {
    const windows: Rect[] = [{ x: 100, y: 100, width: 400, height: 400 }]
    const bounds: Rect = { ...PRIMARY_BOUNDS }
    const windowsBefore = JSON.stringify(windows)
    const boundsBefore = JSON.stringify(bounds)
    selectionForCursor({ x: 200, y: 200 }, 1, 1, bounds, windows)
    expect(JSON.stringify(windows)).toBe(windowsBefore)
    expect(JSON.stringify(bounds)).toBe(boundsBefore)
  })

  it('光标在同屏但 windows 为空 → 整屏', () => {
    const result = selectionForCursor({ x: 500, y: 500 }, 1, 1, PRIMARY_BOUNDS, [])
    expect(result).toEqual({ x: 0, y: 0, width: 1920, height: 1080 })
  })
})
