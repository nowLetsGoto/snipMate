/**
 * ShortcutManager：全局快捷键注册 / 重注册 / 冲突降级提示。
 * 注册失败时系统通知提示，功能仍可从托盘菜单触发（降级可用）。
 */
import { Notification, globalShortcut } from 'electron'
import type { AppSettings } from '../shared/types'

export interface ShortcutActions {
  /** F1：区域截图 */
  startRegionCapture: () => void
  /** F3：遮罩打开时转发给遮罩窗贴图；否则从剪贴板贴图 */
  pinHotkey: () => void
  /** 取色（默认未绑定快捷键） */
  openPicker: () => void
  /** F4：关闭最近创建的贴图窗 */
  closeTopPin: () => void
  /** F5：滚动截图 */
  startScrollCapture: () => void
}

export interface RegisterResult {
  ok: boolean
  failed: { action: string; accelerator: string }[]
}

export class ShortcutManager {
  constructor(private readonly actions: ShortcutActions) {}

  /** 按当前设置注册全部快捷键 */
  registerAll(settings: AppSettings): RegisterResult {
    globalShortcut.unregisterAll()
    const failed: RegisterResult['failed'] = []
    const entries: { action: string; accelerator: string; handler: () => void }[] = [
      { action: '截图', accelerator: settings.hotkeys.capture, handler: this.actions.startRegionCapture },
      { action: '贴图', accelerator: settings.hotkeys.pin, handler: this.actions.pinHotkey },
      { action: '取色', accelerator: settings.hotkeys.picker, handler: this.actions.openPicker },
      { action: '关闭贴图', accelerator: settings.hotkeys.closePin, handler: this.actions.closeTopPin },
      { action: '滚动截图', accelerator: settings.hotkeys.scroll, handler: this.actions.startScrollCapture }
    ]
    for (const { action, accelerator, handler } of entries) {
      if (!accelerator) continue
      let ok = false
      try {
        ok = globalShortcut.register(accelerator, handler)
      } catch {
        ok = false
      }
      if (!ok) failed.push({ action, accelerator })
    }
    if (failed.length > 0 && Notification.isSupported()) {
      const detail = failed.map((f) => `${f.action}（${f.accelerator}）`).join('、')
      new Notification({
        title: 'SnipMate 快捷键注册失败',
        body: `${detail} 可能被其他应用占用，可在设置中修改；功能仍可从托盘菜单使用。`
      }).show()
    }
    return { ok: failed.length === 0, failed }
  }

  /** 设置变更后重注册 */
  reRegister(settings: AppSettings): RegisterResult {
    return this.registerAll(settings)
  }

  unregisterAll(): void {
    globalShortcut.unregisterAll()
  }
}
