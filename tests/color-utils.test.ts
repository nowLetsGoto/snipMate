/**
 * 取色格式化纯函数测试。
 */
import { describe, expect, it } from 'vitest'
import { toHex, toRgbString } from '../src/renderer/picker/color-utils'

describe('toHex', () => {
  it('常规颜色转大写十六进制', () => {
    expect(toHex({ r: 91, g: 200, b: 181 })).toBe('#5BC8B5')
  })

  it('单位数通道补零', () => {
    expect(toHex({ r: 0, g: 5, b: 15 })).toBe('#00050F')
  })

  it('纯黑与纯白', () => {
    expect(toHex({ r: 0, g: 0, b: 0 })).toBe('#000000')
    expect(toHex({ r: 255, g: 255, b: 255 })).toBe('#FFFFFF')
  })

  it('越界值钳制到 0–255', () => {
    expect(toHex({ r: -10, g: 300, b: 128 })).toBe('#00FF80')
  })

  it('小数通道四舍五入', () => {
    expect(toHex({ r: 127.6, g: 0.4, b: 10.5 })).toBe('#80000B')
  })
})

describe('toRgbString', () => {
  it('输出标准 rgb() 格式', () => {
    expect(toRgbString({ r: 91, g: 200, b: 181 })).toBe('rgb(91, 200, 181)')
  })

  it('零值正常输出', () => {
    expect(toRgbString({ r: 0, g: 0, b: 0 })).toBe('rgb(0, 0, 0)')
  })

  it('越界值钳制', () => {
    expect(toRgbString({ r: -1, g: 256, b: 20 })).toBe('rgb(0, 255, 20)')
  })
})
