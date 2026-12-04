/**
 * window-detect-utils 纯函数单测。
 * 不 import electron / node:*，vitest node 环境直接运行。
 */
import { describe, it, expect } from 'vitest'
import {
  parseDetectorOutput,
  resolveCoordSpace,
  scaleWindows,
  normalizeToDisplay
} from '../src/main/window-detect-utils'
import type { RawWindow } from '../src/main/window-detect-utils'
import type { Rect } from '../src/shared/types'

describe('parseDetectorOutput', () => {
  it('解析合法 JSON 数组', () => {
    const stdout = '[{"app":"Safari","x":0,"y":25,"w":1440,"h":875}]'
    const out = parseDetectorOutput(stdout)
    expect(out).toHaveLength(1)
    expect(out[0]).toEqual({ app: 'Safari', x: 0, y: 25, w: 1440, h: 875 })
  })

  it('解析多元素数组', () => {
    const stdout =
      '[{"app":"Safari","x":0,"y":25,"w":1440,"h":875},{"app":"Code","x":200,"y":100,"w":900,"h":700}]'
    const out = parseDetectorOutput(stdout)
    expect(out).toHaveLength(2)
  })

  it('容忍 PowerShell 单元素顶层对象', () => {
    const stdout = '{"app":"Safari","x":0,"y":25,"w":1440,"h":875}'
    const out = parseDetectorOutput(stdout)
    expect(out).toHaveLength(1)
    expect(out[0].app).toBe('Safari')
  })

  it('空字符串返回空数组', () => {
    expect(parseDetectorOutput('')).toEqual([])
  })

  it('只有空白返回空数组', () => {
    expect(parseDetectorOutput('   \n  ')).toEqual([])
  })

  it('非 JSON 返回空数组', () => {
    expect(parseDetectorOutput('not json')).toEqual([])
  })

  it('字段缺失的元素被跳过', () => {
    const stdout = '[{"app":"A","x":0,"y":0}]'
    expect(parseDetectorOutput(stdout)).toEqual([])
  })

  it('NaN / Infinity 字段被跳过', () => {
    const stdout = '[{"app":"A","x":NaN,"y":0,"w":100,"h":100}]'
    expect(parseDetectorOutput(stdout)).toEqual([])
  })

  it('app 字段缺失时默认空字符串', () => {
    const stdout = '[{"x":0,"y":0,"w":100,"h":100}]'
    const out = parseDetectorOutput(stdout)
    expect(out).toHaveLength(1)
    expect(out[0].app).toBe('')
  })

  it('前后空白被 trim', () => {
    const stdout = '\n  [{"app":"A","x":1,"y":2,"w":3,"h":4}]  \n'
    expect(parseDetectorOutput(stdout)).toHaveLength(1)
  })
})

describe('resolveCoordSpace', () => {
  const display1440: Rect = { x: 0, y: 0, width: 1440, height: 900 }

  it('空数组返回 dip', () => {
    expect(resolveCoordSpace([], [display1440], 2)).toBe('dip')
  })

  it('primaryScale <= 1 返回 dip', () => {
    const raw: RawWindow[] = [{ app: 'A', x: 0, y: 0, w: 1440, h: 900 }]
    expect(resolveCoordSpace(raw, [display1440], 1)).toBe('dip')
  })

  it('raw 与显示区一致时判为 dip', () => {
    const raw: RawWindow[] = [{ app: 'A', x: 0, y: 0, w: 1440, h: 900 }]
    expect(resolveCoordSpace(raw, [display1440], 2)).toBe('dip')
  })

  it('raw 是物理像素（2x）时判为 physical', () => {
    // 物理像素 2880×1800，除以 2 后是 1440×900 与显示器吻合
    const raw: RawWindow[] = [{ app: 'A', x: 0, y: 0, w: 2880, h: 1800 }]
    expect(resolveCoordSpace(raw, [display1440], 2)).toBe('physical')
  })
})

describe('scaleWindows', () => {
  it('整体缩放并保留 app', () => {
    const raw: RawWindow[] = [{ app: 'A', x: 100, y: 50, w: 200, h: 100 }]
    const out = scaleWindows(raw, 0.5)
    expect(out[0]).toEqual({ app: 'A', x: 50, y: 25, w: 100, h: 50 })
  })
})

describe('normalizeToDisplay', () => {
  const disp: Rect = { x: 0, y: 0, width: 1440, height: 900 }

  it('排除 excludeApps', () => {
    const raw: RawWindow[] = [
      { app: 'SnipMate', x: 0, y: 0, w: 200, h: 200 },
      { app: 'Safari', x: 0, y: 0, w: 200, h: 200 }
    ]
    const out = normalizeToDisplay(raw, disp, { excludeApps: ['SnipMate', 'Electron'] })
    expect(out).toHaveLength(1)
    expect(out[0].x).toBe(0)
  })

  it('宽高 <= 0 被过滤', () => {
    const raw: RawWindow[] = [
      { app: 'A', x: 0, y: 0, w: 0, h: 100 },
      { app: 'B', x: 0, y: 0, w: 100, h: -50 }
    ]
    expect(normalizeToDisplay(raw, disp)).toEqual([])
  })

  it('与显示器无交集被过滤', () => {
    const raw: RawWindow[] = [{ app: 'A', x: 2000, y: 2000, w: 200, h: 200 }]
    expect(normalizeToDisplay(raw, disp)).toEqual([])
  })

  it('跨屏窗口被裁剪到显示器内', () => {
    const raw: RawWindow[] = [{ app: 'A', x: -200, y: -200, w: 500, h: 500 }]
    const out = normalizeToDisplay(raw, disp)
    expect(out).toHaveLength(1)
    // 裁剪后：(-200,-200,500,500) 与 (0,0,1440,900) 交集 = (0,0,300,300)
    expect(out[0]).toEqual({ x: 0, y: 0, width: 300, height: 300 })
  })

  it('副屏负坐标窗口正确平移', () => {
    const subDisp: Rect = { x: -1920, y: 0, width: 1920, height: 1080 }
    const raw: RawWindow[] = [{ app: 'A', x: -1920, y: 100, w: 800, h: 600 }]
    const out = normalizeToDisplay(raw, subDisp)
    expect(out).toHaveLength(1)
    expect(out[0]).toEqual({ x: 0, y: 100, width: 800, height: 600 })
  })

  it('小于 minSize 被过滤', () => {
    const raw: RawWindow[] = [{ app: 'A', x: 0, y: 0, w: 30, h: 30 }]
    expect(normalizeToDisplay(raw, disp)).toEqual([])
  })

  it('近全屏窗口被过滤（maxCoverage）', () => {
    const raw: RawWindow[] = [{ app: 'A', x: 0, y: 0, w: 1430, h: 895 }]
    // 1430*895 / (1440*900) = 0.987 > 0.98
    expect(normalizeToDisplay(raw, disp)).toEqual([])
  })

  it('去重', () => {
    const raw: RawWindow[] = [
      { app: 'A', x: 0, y: 0, w: 200, h: 200 },
      { app: 'B', x: 0, y: 0, w: 200, h: 200 }
    ]
    expect(normalizeToDisplay(raw, disp)).toHaveLength(1)
  })

  it('保留原生窗口 PID 与 windowId 供自动滚轮定向投递', () => {
    const raw: RawWindow[] = [
      { app: 'WPS', pid: 42, windowId: 9001, x: 10, y: 20, w: 300, h: 400 }
    ]
    const out = normalizeToDisplay(raw, disp)
    expect(out[0]).toMatchObject({
      x: 10,
      y: 20,
      width: 300,
      height: 400,
      pid: 42,
      windowId: 9001
    })
  })

  it('结果为整数', () => {
    const raw: RawWindow[] = [{ app: 'A', x: 10.4, y: 20.6, w: 100.3, h: 200.7 }]
    const out = normalizeToDisplay(raw, disp)
    expect(out).toHaveLength(1)
    expect(Number.isInteger(out[0].x)).toBe(true)
    expect(Number.isInteger(out[0].y)).toBe(true)
    expect(Number.isInteger(out[0].width)).toBe(true)
    expect(Number.isInteger(out[0].height)).toBe(true)
  })
})
