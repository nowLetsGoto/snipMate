/**
 * SettingsStore：electron-store 封装（主进程单点读写）+ 开机自启 + 取色历史。
 */
import { app } from 'electron'
import Store from 'electron-store'
import { COLOR_HISTORY_LIMIT, DEFAULT_SETTINGS } from '../shared/constants'
import type { AppSettings, ColorSample } from '../shared/types'

export class SettingsStore {
  private readonly store: Store<AppSettings>

  constructor() {
    this.store = new Store<AppSettings>({
      name: 'settings',
      defaults: DEFAULT_SETTINGS
    })
  }

  /** 读取完整设置（与默认值深合并，保证字段完备） */
  get(): AppSettings {
    const raw = this.store.store
    return {
      ...DEFAULT_SETTINGS,
      ...raw,
      hotkeys: { ...DEFAULT_SETTINGS.hotkeys, ...(raw.hotkeys ?? {}) },
      annotation: { ...DEFAULT_SETTINGS.annotation, ...(raw.annotation ?? {}) },
      translation: {
        ...DEFAULT_SETTINGS.translation,
        ...(raw.translation ?? {}),
        baidu: { ...DEFAULT_SETTINGS.translation.baidu, ...(raw.translation?.baidu ?? {}) }
      },
      colorHistory: Array.isArray(raw.colorHistory) ? raw.colorHistory : []
    }
  }

  /** 深合并写入，返回合并后的完整设置 */
  set(patch: Partial<AppSettings>): AppSettings {
    const cur = this.get()
    const next: AppSettings = {
      ...cur,
      ...patch,
      hotkeys: { ...cur.hotkeys, ...(patch.hotkeys ?? {}) },
      annotation: { ...cur.annotation, ...(patch.annotation ?? {}) },
      translation: {
        ...cur.translation,
        ...(patch.translation ?? {}),
        baidu: { ...cur.translation.baidu, ...(patch.translation?.baidu ?? {}) }
      }
    }
    this.store.store = next
    if (patch.launchAtLogin !== undefined) {
      this.applyLaunchAtLogin()
    }
    return next
  }

  /** 应用开机自启设置 */
  applyLaunchAtLogin(): void {
    // 开发模式下写 LoginItem 会指向 electron 可执行文件，无意义且有副作用
    if (!app.isPackaged) return
    app.setLoginItemSettings({ openAtLogin: this.get().launchAtLogin })
  }

  /** 追加取色历史（按 hex 去重，最多 COLOR_HISTORY_LIMIT 个） */
  pushColorHistory(sample: ColorSample): void {
    const cur = this.get()
    const rest = cur.colorHistory.filter((c) => c.hex !== sample.hex)
    const history = [sample, ...rest].slice(0, COLOR_HISTORY_LIMIT)
    this.store.set('colorHistory', history)
  }
}
