/**
 * 选区拖拽终点裁决（resolveDragIntent）单元测试。
 *
 * 设计：
 *   - SelectionOverlay 的 mouseup 逻辑被抽取为纯函数 resolveDragIntent，
 *     便于覆盖所有 Snipaste 风格分支（pure click、sub-sel drag、fullscreen 兜底）。
 *   - 不引入 @testing-library —— 走纯函数方案。
 *
 * 覆盖矩阵（与功能 C 任务清单对齐）：
 *   ① sel 内 mousedown → mousemove 拖出 50×50 → mouseup
 *   ② sel 内 click（无拖动）→ default 模式 keep / confirm-current 模式 confirm
 *   ③ sel 外 mousedown → 拖出 100×100
 *   ④ 8 把手柄 resize 仍正常（由 applyResize 覆盖 + resolveDragIntent('on-handle') 守门）
 *   ⑤ 拖拽距离 > 阈值但归一化后 < MIN_SELECTION_SIZE → 退整屏 / confirm-current 回退
 *   ⑥ 顺序无关 / 纯函数不变量
 */
import { describe, expect, it } from 'vitest'
import {
  applyResize,
  resolveDragIntent
} from '../src/renderer/capture/selection-utils'
import { MIN_SELECTION_SIZE } from '../src/shared/constants'
import type { Point, Rect } from '../src/shared/types'

const SCREEN_W = 1920
const SCREEN_H = 1080
const SCREEN: Rect = { x: 0, y: 0, width: SCREEN_W, height: SCREEN_H }

const BASE_SEL: Rect = { x: 200, y: 200, width: 600, height: 400 }

describe('resolveDragIntent · 功能 C：sel 内拖出子选区', () => {
  it('① sel 内 mousedown → mousemove 拖出 50×50 → mouseup：confirm 子选区', () => {
    // 起点在 sel 中心 (500, 400)，向右下拖 50×50
    const start: Point = { x: 500, y: 400 }
    const current: Point = { x: 550, y: 450 }
    const subSel: Rect = { x: 500, y: 400, width: 50, height: 50 }

    const intent = resolveDragIntent(
      start,
      current,
      BASE_SEL,
      subSel, // currentSel !== baseSel → 实际拖拽
      'inside-sel',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'confirm', newSel: subSel })
  })

  it('①b 子选区尺寸刚好等于 MIN_SELECTION_SIZE：仍视为有效', () => {
    const start: Point = { x: 500, y: 400 }
    const current: Point = { x: 500 + MIN_SELECTION_SIZE, y: 400 + MIN_SELECTION_SIZE }
    const subSel: Rect = {
      x: start.x,
      y: start.y,
      width: MIN_SELECTION_SIZE,
      height: MIN_SELECTION_SIZE
    }
    // currentSel !== baseSel → 实际拖拽（即使位移很小，sel 已被 mousemove 改写）
    const intent = resolveDragIntent(
      start,
      current,
      BASE_SEL,
      subSel,
      'inside-sel',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent.action).toBe('confirm')
    if (intent.action === 'confirm') {
      expect(intent.newSel).toEqual(subSel)
    }
  })

  it('② sel 内 click（无拖动）+ default → keep（不破坏预选区）', () => {
    const start: Point = { x: 500, y: 400 }
    const current: Point = { x: 500, y: 400 } // 无位移
    const intent = resolveDragIntent(
      start,
      current,
      BASE_SEL,
      BASE_SEL, // 未拖动 → currentSel === baseSel
      'inside-sel',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'keep' })
  })

  it('②b sel 内 click（mousemove 写了 1px 抖动但 baseSel === currentSel）+ default → keep', () => {
    // 实际场景：mousemove 写入了新 rect 但经过 normalize 与 baseSel 完全相同 → keep
    const start: Point = { x: 500, y: 400 }
    const current: Point = { x: 501, y: 400 }
    const intent = resolveDragIntent(
      start,
      current,
      BASE_SEL,
      BASE_SEL, // mousemove 没真正改写（normalize 后等于 baseSel）
      'inside-sel',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'keep' })
  })

  it('②c sel 内 click + confirm-current → confirm(baseSel)（Snipaste 单击预选区即确认）', () => {
    const start: Point = { x: 500, y: 400 }
    const current: Point = { x: 500, y: 400 }
    const intent = resolveDragIntent(
      start,
      current,
      BASE_SEL,
      BASE_SEL,
      'inside-sel',
      'confirm-current',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'confirm', newSel: BASE_SEL })
  })

  it('⑤ sel 内拖拽距离 > 阈值但子选区 < MIN_SELECTION_SIZE（纯水平 5px 拖动）→ 退整屏', () => {
    // dx=5, dy=0 → mousemove 写入的 subSel height=0 < MIN
    const start: Point = { x: 500, y: 400 }
    const current: Point = { x: 505, y: 400 }
    const subSel: Rect = { x: 500, y: 400, width: 5, height: 0 }
    const intent = resolveDragIntent(
      start,
      current,
      BASE_SEL,
      subSel, // currentSel !== baseSel → 视为拖拽过
      'inside-sel',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'fullscreen', newSel: SCREEN })
  })

  it('⑤b 同上但 clickBehavior=confirm-current → 回退 confirm(baseSel)', () => {
    const start: Point = { x: 500, y: 400 }
    const current: Point = { x: 505, y: 400 }
    const subSel: Rect = { x: 500, y: 400, width: 5, height: 0 }
    const intent = resolveDragIntent(
      start,
      current,
      BASE_SEL,
      subSel,
      'inside-sel',
      'confirm-current',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'confirm', newSel: BASE_SEL })
  })
})

describe('resolveDragIntent · sel 外自由框选（与原 create 路径一致）', () => {
  it('③ sel 外 mousedown → 拖出 100×100 → mouseup：confirm 子选区', () => {
    // 起点在 sel 外（屏幕右下角），向左上拖 100×100
    const start: Point = { x: 1500, y: 900 }
    const current: Point = { x: 1400, y: 800 }
    const subSel: Rect = { x: 1400, y: 800, width: 100, height: 100 }
    const intent = resolveDragIntent(
      start,
      current,
      BASE_SEL, // baseSel 在 outside-sel 模式下不被裁决逻辑使用
      subSel,
      'outside-sel',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'confirm', newSel: subSel })
  })

  it('③b 负方向拖拽（向左上）→ normalize 后方向翻转，confirm 子选区', () => {
    const start: Point = { x: 1500, y: 900 }
    const current: Point = { x: 1400, y: 800 }
    // mousemove 实际写入的 subSel 已经被调用方 normalize 过
    const normalizedSub: Rect = { x: 1400, y: 800, width: 100, height: 100 }
    const intent = resolveDragIntent(
      start,
      current,
      null,
      normalizedSub,
      'outside-sel',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'confirm', newSel: normalizedSub })
  })

  it('sel 外 click（currentSel=null）+ default → fullscreen', () => {
    const start: Point = { x: 1500, y: 900 }
    const current: Point = { x: 1500, y: 900 }
    const intent = resolveDragIntent(
      start,
      current,
      BASE_SEL,
      null, // outside-sel + 无 drag → onSelectionChange(null) 已清空
      'outside-sel',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'fullscreen', newSel: SCREEN })
  })

  it('sel 外拖拽 subSel < MIN_SELECTION_SIZE + default → fullscreen', () => {
    const start: Point = { x: 500, y: 500 }
    const current: Point = { x: 502, y: 500 }
    const subSel: Rect = { x: 500, y: 500, width: 2, height: 0 }
    const intent = resolveDragIntent(
      start,
      current,
      null,
      subSel,
      'outside-sel',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'fullscreen', newSel: SCREEN })
  })
})

describe('resolveDragIntent · on-handle 守门 + 8 把手柄 resize 链路', () => {
  it('on-handle 模式 → keep（由独立 resize 路径处理）', () => {
    const intent = resolveDragIntent(
      { x: 200, y: 200 }, // nw 角手柄中心
      { x: 220, y: 230 },
      BASE_SEL,
      { x: 220, y: 230, width: 580, height: 370 },
      'on-handle',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'keep' })
  })

  it('8 把手柄 resize 链路：applyResize(ne, dx, dy) 计算正确（SelectionOverlay 仅透传）', () => {
    // SelectionOverlay 的 resize 路径不调 resolveDragIntent —— 直接 applyResize 后
    // 由 mouseup 自然结束（无 onSelectionConfirmed）。这里固化 applyResize 的输出
    // 防止 Snipaste 重构破坏 resize 几何。
    const resized = applyResize(BASE_SEL, 'ne', 20, 30)
    expect(resized).toEqual({ x: 200, y: 230, width: 620, height: 370 })
  })

  it('se 手柄：仅 x/y 不动，宽高变化', () => {
    const resized = applyResize(BASE_SEL, 'se', 50, -20)
    expect(resized).toEqual({ x: 200, y: 200, width: 650, height: 380 })
  })

  it('nw 手柄：x/y/宽高同时变化', () => {
    const resized = applyResize(BASE_SEL, 'nw', 30, 40)
    expect(resized).toEqual({ x: 230, y: 240, width: 570, height: 360 })
  })
})

describe('resolveDragIntent · 不变量与边界', () => {
  it('纯函数：不修改入参', () => {
    const start: Point = { x: 500, y: 400 }
    const current: Point = { x: 550, y: 450 }
    const subSel: Rect = { x: 500, y: 400, width: 50, height: 50 }
    const startSnap = { ...start }
    const currentSnap = { ...current }
    const subSelSnap = { ...subSel, width: 50, height: 50 }
    const baseSelSnap = { ...BASE_SEL }
    resolveDragIntent(
      start,
      current,
      BASE_SEL,
      subSel,
      'inside-sel',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(start).toEqual(startSnap)
    expect(current).toEqual(currentSnap)
    expect(subSel).toEqual(subSelSnap)
    expect(BASE_SEL).toEqual(baseSelSnap)
  })

  it('结果始终为合法 DragIntent 联合类型（never null）', () => {
    const cases: Array<Parameters<typeof resolveDragIntent>> = [
      // inside-sel click
      [{ x: 0, y: 0 }, { x: 0, y: 0 }, BASE_SEL, BASE_SEL, 'inside-sel', 'default', SCREEN_W, SCREEN_H],
      // inside-sel drag subSel
      [{ x: 0, y: 0 }, { x: 10, y: 10 }, BASE_SEL, { x: 0, y: 0, width: 10, height: 10 }, 'inside-sel', 'default', SCREEN_W, SCREEN_H],
      // outside-sel drag subSel
      [{ x: 0, y: 0 }, { x: 100, y: 100 }, null, { x: 0, y: 0, width: 100, height: 100 }, 'outside-sel', 'default', SCREEN_W, SCREEN_H],
      // outside-sel click + null sel
      [{ x: 0, y: 0 }, { x: 0, y: 0 }, null, null, 'outside-sel', 'default', SCREEN_W, SCREEN_H]
    ]
    for (const args of cases) {
      const intent = resolveDragIntent(...args)
      expect(['confirm', 'fullscreen', 'keep']).toContain(intent.action)
    }
  })

  it('baseSel === currentSel（引用相等）→ 视为纯 click（inside-sel + default）', () => {
    const sel: Rect = { x: 100, y: 100, width: 200, height: 200 }
    const intent = resolveDragIntent(
      { x: 150, y: 150 },
      { x: 150, y: 150 },
      sel,
      sel, // 同一引用
      'inside-sel',
      'default',
      SCREEN_W,
      SCREEN_H
    )
    expect(intent).toEqual({ action: 'keep' })
  })
})
