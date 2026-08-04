/**
 * 标注 reducer 测试：撤销栈需覆盖新增 / 修改 / 删除（P2 缺陷回归）。
 */
import { describe, expect, it } from 'vitest'
import {
  annotationsReducer,
  type AnnotationsState
} from '../src/renderer/components/useAnnotations'
import type { AnnotationShape } from '../src/shared/types'

function shape(id: string, text = ''): AnnotationShape {
  return {
    id,
    tool: 'text',
    points: [0, 0],
    style: { stroke: '#F28B82', strokeWidth: 4 },
    text
  }
}

const EMPTY: AnnotationsState = { shapes: [], history: [] }

describe('annotationsReducer · add', () => {
  it('追加图形并压入变更前快照', () => {
    const s = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    expect(s.shapes).toHaveLength(1)
    expect(s.history).toEqual([[]])
  })

  it('连续新增累积撤销栈', () => {
    let s = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    s = annotationsReducer(s, { type: 'add', shape: shape('b') })
    expect(s.shapes.map((x) => x.id)).toEqual(['a', 'b'])
    expect(s.history).toHaveLength(2)
  })

  it('不修改原状态对象（纯函数）', () => {
    const before: AnnotationsState = { shapes: [], history: [] }
    annotationsReducer(before, { type: 'add', shape: shape('a') })
    expect(before.shapes).toEqual([])
    expect(before.history).toEqual([])
  })
})

describe('annotationsReducer · update', () => {
  it('【P2 回归】修改文字会压入撤销栈', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a', '原文') })
    const s1 = annotationsReducer(s0, { type: 'update', id: 'a', patch: { text: '改后' } })
    expect(s1.shapes[0].text).toBe('改后')
    expect(s1.history).toHaveLength(2)
  })

  it('【P2 回归】修改后撤销可还原为原文', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a', '原文') })
    const s1 = annotationsReducer(s0, { type: 'update', id: 'a', patch: { text: '改后' } })
    const s2 = annotationsReducer(s1, { type: 'undo' })
    expect(s2.shapes[0].text).toBe('原文')
  })

  it('目标 id 不存在时状态不变且不污染撤销栈', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    const s1 = annotationsReducer(s0, { type: 'update', id: 'zzz', patch: { text: 'x' } })
    expect(s1).toBe(s0)
  })
})

describe('annotationsReducer · remove', () => {
  it('【P2 回归】删除会压入撤销栈', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    const s1 = annotationsReducer(s0, { type: 'remove', id: 'a' })
    expect(s1.shapes).toHaveLength(0)
    expect(s1.history).toHaveLength(2)
  })

  it('【P2 回归】删除后撤销可恢复图形', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a', '内容') })
    const s1 = annotationsReducer(s0, { type: 'remove', id: 'a' })
    const s2 = annotationsReducer(s1, { type: 'undo' })
    expect(s2.shapes.map((x) => x.id)).toEqual(['a'])
    expect(s2.shapes[0].text).toBe('内容')
  })

  it('删除不存在的 id 状态不变', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    expect(annotationsReducer(s0, { type: 'remove', id: 'zzz' })).toBe(s0)
  })
})

describe('annotationsReducer · undo', () => {
  it('空栈时撤销无副作用', () => {
    expect(annotationsReducer(EMPTY, { type: 'undo' })).toBe(EMPTY)
  })

  it('多次撤销逐层回退到初始态', () => {
    let s = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    s = annotationsReducer(s, { type: 'add', shape: shape('b') })
    s = annotationsReducer(s, { type: 'undo' })
    expect(s.shapes.map((x) => x.id)).toEqual(['a'])
    s = annotationsReducer(s, { type: 'undo' })
    expect(s.shapes).toEqual([])
    expect(s.history).toEqual([])
  })

  it('混合操作序列的撤销顺序正确', () => {
    let s = annotationsReducer(EMPTY, { type: 'add', shape: shape('a', 'v1') })
    s = annotationsReducer(s, { type: 'update', id: 'a', patch: { text: 'v2' } })
    s = annotationsReducer(s, { type: 'add', shape: shape('b') })
    s = annotationsReducer(s, { type: 'undo' }) // 撤销新增 b
    expect(s.shapes.map((x) => x.id)).toEqual(['a'])
    s = annotationsReducer(s, { type: 'undo' }) // 撤销文字修改
    expect(s.shapes[0].text).toBe('v1')
  })

  it('【P2 回归】单次操作只压一层栈（无 StrictMode 双压）', () => {
    const s = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    expect(s.history).toHaveLength(1)
    expect(annotationsReducer(s, { type: 'undo' }).shapes).toEqual([])
  })
})

// ---------- 第 2 轮回归补充 ----------

describe('annotationsReducer · 第 2 轮补充：快照语义与不可变性', () => {
  it('update 的 patch 只覆盖指定字段，其余字段保留', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a', '原文') })
    const s1 = annotationsReducer(s0, { type: 'update', id: 'a', patch: { text: '改后' } })
    expect(s1.shapes[0]).toMatchObject({
      id: 'a',
      tool: 'text',
      points: [0, 0],
      style: { stroke: '#F28B82', strokeWidth: 4 },
      text: '改后'
    })
  })

  it('update 只影响目标图形，其余图形保持引用不变', () => {
    let s = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    s = annotationsReducer(s, { type: 'add', shape: shape('b') })
    const untouched = s.shapes[0]
    const next = annotationsReducer(s, { type: 'update', id: 'b', patch: { text: 'x' } })
    expect(next.shapes[0]).toBe(untouched)
    expect(next.shapes[1]).not.toBe(s.shapes[1])
  })

  it('压入撤销栈的是变更前的原数组引用（快照而非副本漂移）', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    const before = s0.shapes
    const s1 = annotationsReducer(s0, { type: 'add', shape: shape('b') })
    expect(s1.history[s1.history.length - 1]).toBe(before)
  })

  it('undo 恢复的数组与变更前快照严格相等', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    const s1 = annotationsReducer(s0, { type: 'remove', id: 'a' })
    expect(annotationsReducer(s1, { type: 'undo' }).shapes).toBe(s0.shapes)
  })

  it('update / remove 均不原地修改旧状态', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a', 'v1') })
    const snapshotLen = s0.shapes.length
    annotationsReducer(s0, { type: 'update', id: 'a', patch: { text: 'v2' } })
    annotationsReducer(s0, { type: 'remove', id: 'a' })
    expect(s0.shapes).toHaveLength(snapshotLen)
    expect(s0.shapes[0].text).toBe('v1')
    expect(s0.history).toHaveLength(1)
  })

  it('reset 后 undo 无法跨越重置边界（撤销栈已清空）', () => {
    let s = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    s = annotationsReducer(s, { type: 'reset', shapes: [shape('x')] })
    const after = annotationsReducer(s, { type: 'undo' })
    expect(after).toBe(s)
    expect(after.shapes.map((i) => i.id)).toEqual(['x'])
  })

  it('未知 action 返回原状态引用', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    // @ts-expect-error 故意传入非法 action 校验 default 分支
    expect(annotationsReducer(s0, { type: 'unknown' })).toBe(s0)
  })

  it('删除多图形中的一个只移除目标', () => {
    let s = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    s = annotationsReducer(s, { type: 'add', shape: shape('b') })
    s = annotationsReducer(s, { type: 'add', shape: shape('c') })
    const next = annotationsReducer(s, { type: 'remove', id: 'b' })
    expect(next.shapes.map((i) => i.id)).toEqual(['a', 'c'])
  })
})

describe('annotationsReducer · reset', () => {
  it('重置为给定图形集并清空撤销栈', () => {
    let s = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    s = annotationsReducer(s, { type: 'reset', shapes: [shape('x'), shape('y')] })
    expect(s.shapes.map((i) => i.id)).toEqual(['x', 'y'])
    expect(s.history).toEqual([])
  })

  it('重置为空清空全部状态', () => {
    const s0 = annotationsReducer(EMPTY, { type: 'add', shape: shape('a') })
    const s1 = annotationsReducer(s0, { type: 'reset', shapes: [] })
    expect(s1).toEqual({ shapes: [], history: [] })
  })
})
