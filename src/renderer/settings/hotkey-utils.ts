/**
 * 快捷键录制纯逻辑：DOM 按键名 → Electron accelerator，以及修饰键合法性校验。
 *
 * 安全约束（P1）：非 F1–F24 主键必须至少携带一个 Ctrl / Command / Alt 修饰键，
 * 否则注册为全局快捷键后会吞掉系统中该按键的所有输入（如单独的 "A"）。
 * Shift 不计入有效修饰键——Shift+A 仍等价于占用字母键。
 */

/** DOM 特殊键名 → Electron accelerator 主键名 */
const SPECIAL_KEY_MAP: Record<string, string> = {
  ' ': 'Space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Enter: 'Enter',
  Tab: 'Tab',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  '=': 'Plus',
  '-': '-',
  '`': '`',
  '[': '[',
  ']': ']',
  ';': ';',
  "'": "'",
  ',': ',',
  '.': '.',
  '/': '/',
  '\\': '\\'
}

/** 纯修饰键（不可单独作为主键） */
const MODIFIER_KEYS = ['Control', 'Shift', 'Alt', 'Meta']

/** 录制时读取的修饰键状态 */
export interface HotkeyModifiers {
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
}

/** accelerator 构建结果：成功返回字符串，失败返回可直接展示的中文原因 */
export type AcceleratorResult =
  | { ok: true; accelerator: string }
  | { ok: false; reason: string }

/**
 * DOM KeyboardEvent.key → Electron accelerator 主键名。
 * @returns 主键名；纯修饰键或不支持的按键返回 null
 */
export function keyToAccelerator(key: string): string | null {
  if (MODIFIER_KEYS.includes(key)) return null
  if (/^F([1-9]|1[0-9]|2[0-4])$/.test(key)) return key
  if (/^[a-zA-Z]$/.test(key)) return key.toUpperCase()
  if (/^[0-9]$/.test(key)) return key
  return SPECIAL_KEY_MAP[key] ?? null
}

/** 主键是否为功能键 F1–F24（此类键允许无修饰键单独注册） */
export function isFunctionKey(mainKey: string): boolean {
  return /^F([1-9]|1[0-9]|2[0-4])$/.test(mainKey)
}

/**
 * 主键 + 修饰键 → Electron accelerator，并做全局快捷键安全校验。
 * @param mainKey keyToAccelerator 的输出
 * @param mods 修饰键状态
 * @param isMac 是否 macOS（决定 Meta 映射为 Command）
 */
export function buildAccelerator(
  mainKey: string,
  mods: HotkeyModifiers,
  isMac: boolean
): AcceleratorResult {
  const parts: string[] = []
  if (mods.metaKey && isMac) parts.push('Command')
  if (mods.ctrlKey) parts.push('Control')
  if (mods.altKey) parts.push('Alt')
  if (mods.shiftKey) parts.push('Shift')

  // Shift 不算有效修饰键：Shift+A 依然会占用字母 A 的全局输入
  const hasStrongModifier = (mods.metaKey && isMac) || mods.ctrlKey || mods.altKey
  if (!isFunctionKey(mainKey) && !hasStrongModifier) {
    return {
      ok: false,
      reason: `「${[...parts, mainKey].join('+')}」缺少修饰键，需搭配 ${
        isMac ? 'Command' : 'Ctrl'
      } / Alt，或改用 F1–F24`
    }
  }

  parts.push(mainKey)
  return { ok: true, accelerator: parts.join('+') }
}
