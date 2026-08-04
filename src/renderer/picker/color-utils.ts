/**
 * 取色器颜色格式化纯函数（无 DOM 依赖，便于单测）。
 */

export interface RGB {
  r: number
  g: number
  b: number
}

/** 单通道数值 → 两位大写十六进制（越界值钳制到 0–255） */
function channelToHex(n: number): string {
  const v = Math.min(255, Math.max(0, Math.round(n)))
  return v.toString(16).padStart(2, '0').toUpperCase()
}

/** RGB → `#RRGGBB`（大写） */
export function toHex(rgb: RGB): string {
  return `#${channelToHex(rgb.r)}${channelToHex(rgb.g)}${channelToHex(rgb.b)}`
}

/** RGB → `rgb(r, g, b)` */
export function toRgbString(rgb: RGB): string {
  const c = (n: number): number => Math.min(255, Math.max(0, Math.round(n)))
  return `rgb(${c(rgb.r)}, ${c(rgb.g)}, ${c(rgb.b)})`
}
