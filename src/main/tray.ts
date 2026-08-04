/**
 * TrayController：托盘图标 + 菜单（截图/贴图/取色/滚动截图/贴图管理/设置/退出）。
 */
import { join } from 'node:path'
import { Menu, Tray, app, nativeImage } from 'electron'
import type { SettingsStore } from './settings'
import type { WindowManager } from './windows/manager'

export interface TrayActions {
  startRegionCapture: () => void
  startScrollCapture: () => void
  pinFromClipboard: () => void
  openPicker: () => void
  showSettings: () => void
  quit: () => void
}

/** 解析托盘图标路径（dev：项目根 resources/；packaged：extraResources） */
function resolveTrayIcon(): Electron.NativeImage {
  const dir = app.isPackaged
    ? join(process.resourcesPath, 'resources')
    : join(app.getAppPath(), 'resources')
  const img = nativeImage.createFromPath(join(dir, 'tray.png'))
  if (img.isEmpty()) {
    console.warn('[tray] 图标缺失，请运行 pnpm gen:icons')
    return nativeImage.createEmpty()
  }
  // 菜单栏/任务栏适配尺寸
  return img.resize({ width: 18, height: 18 })
}

export class TrayController {
  private tray: Tray | null = null

  constructor(
    private readonly settings: SettingsStore,
    private readonly windowManager: WindowManager,
    private readonly actions: TrayActions
  ) {}

  init(): void {
    this.tray = new Tray(resolveTrayIcon())
    this.tray.setToolTip('SnipMate · 截图贴图小工具')
    this.rebuildMenu()
    // Windows 左键单击也弹出菜单
    this.tray.on('click', () => {
      if (process.platform !== 'darwin') {
        this.tray?.popUpContextMenu()
      }
    })
  }

  /** 设置（快捷键）变更后重建菜单 */
  rebuildMenu(): void {
    if (!this.tray) return
    const s = this.settings.get()
    const hint = (acc: string): string => (acc ? ` (${acc})` : '')
    const menu = Menu.buildFromTemplate([
      { label: `截图${hint(s.hotkeys.capture)}`, click: () => this.actions.startRegionCapture() },
      { label: `贴图${hint(s.hotkeys.pin)}`, click: () => this.actions.pinFromClipboard() },
      { label: `屏幕取色${hint(s.hotkeys.picker)}`, click: () => this.actions.openPicker() },
      { label: '滚动截图', click: () => this.actions.startScrollCapture() },
      { type: 'separator' },
      {
        label: '隐藏全部贴图',
        enabled: this.windowManager.pinCount() > 0,
        click: () => {
          this.windowManager.hideAllPins()
          this.rebuildMenu()
        }
      },
      {
        label: '显示全部贴图',
        enabled: this.windowManager.pinCount() > 0,
        click: () => {
          this.windowManager.showAllPins()
          this.rebuildMenu()
        }
      },
      {
        label: '关闭全部贴图',
        enabled: this.windowManager.pinCount() > 0,
        click: () => {
          this.windowManager.closeAllPins()
          this.rebuildMenu()
        }
      },
      { type: 'separator' },
      { label: '设置…', click: () => this.actions.showSettings() },
      { label: '退出 SnipMate', click: () => this.actions.quit() }
    ])
    this.tray.setContextMenu(menu)
  }

  destroy(): void {
    this.tray?.destroy()
    this.tray = null
  }
}
