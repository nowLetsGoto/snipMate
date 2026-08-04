import { describe, expect, it } from 'vitest'
import {
  shouldZoomPinFromWheel,
  zoomBoundsAroundCenter
} from '../src/renderer/pin/zoom-utils'

describe('shouldZoomPinFromWheel', () => {
  it('翻译内容区普通滚轮用于滚动文字', () => {
    expect(
      shouldZoomPinFromWheel({ insideTranslateScroll: true, zoomModifier: false })
    ).toBe(false)
  })

  it('翻译内容区使用修饰键或触控板捏合时缩放贴图', () => {
    expect(
      shouldZoomPinFromWheel({ insideTranslateScroll: true, zoomModifier: true })
    ).toBe(true)
  })

  it('非翻译滚动区保持滚轮缩放', () => {
    expect(
      shouldZoomPinFromWheel({ insideTranslateScroll: false, zoomModifier: false })
    ).toBe(true)
  })
})

describe('zoomBoundsAroundCenter', () => {
  it('放大时保持贴图中心不动', () => {
    const next = zoomBoundsAroundCenter(
      { x: 100, y: 50, width: 200, height: 100 },
      { width: 300, height: 150 }
    )

    expect(next).toEqual({
      position: { x: 50, y: 25 },
      size: { width: 300, height: 150 }
    })
  })

  it('缩小时同样保持贴图中心不动', () => {
    const next = zoomBoundsAroundCenter(
      { x: 100, y: 50, width: 200, height: 100 },
      { width: 100, height: 50 }
    )

    expect(next.position).toEqual({ x: 150, y: 75 })
  })

  it('宽高非同比例时按各自尺寸差计算中心位置', () => {
    const next = zoomBoundsAroundCenter(
      { x: 10, y: 20, width: 100, height: 80 },
      { width: 150, height: 40 }
    )

    expect(next.position).toEqual({ x: -15, y: 40 })
  })
})
