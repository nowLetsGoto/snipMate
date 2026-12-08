/**
 * IpcRouter：全部 ipcMain 处理器（薄路由，调各模块）。
 */
import { dirname, join } from 'node:path'
import { writeFile } from 'node:fs/promises'
import { BrowserWindow, Menu, app, clipboard, dialog, ipcMain, nativeImage, screen, shell } from 'electron'
import { IPC } from '../shared/ipc'
import type {
  CaptureFramePayload,
  CaptureIgnoreMousePayload,
  CapturePresentedPayload,
  CaptureScrollAtPayload,
  CaptureScrollDirectionResult,
  CaptureScrollRegionPayload,
  CaptureScrollRegionResult,
  CaptureStartPayload,
  ExportCopyPayload,
  ExportSavePayload,
  ExportSaveResult,
  PermissionStatusResult,
  PinCreateResult,
  PinIdPayload,
  PinUpdatePayload,
  TranslateImagePayload
} from '../shared/ipc'
import type {
  AppSettings,
  CaptureFrame,
  ColorSample,
  PinCreatePayload,
  TranslateResult
} from '../shared/types'
import type { CaptureService } from './capture'
import {
  getMacScrollDirection,
  getMacScrollTargetPid,
  isMacAccessibilityTrusted,
  sendMacScrollAt,
  startMacScrollMonitor,
  stopMacScrollMonitor
} from './native-helper'
import type { SettingsStore } from './settings'
import type { ShortcutManager } from './shortcuts'
import type { TrayController } from './tray'
import type { TranslationService } from './translation'
import type { WindowManager } from './windows/manager'

export interface IpcRouterDeps {
  captureService: CaptureService
  windowManager: WindowManager
  settingsStore: SettingsStore
  shortcutManager: ShortcutManager
  trayController: TrayController
  translationService: TranslationService
  /** 编排动作（定义在 main/index.ts，避免循环依赖） */
  actions: {
    startCapture: (mode: 'region' | 'scroll') => Promise<void>
    openPicker: () => Promise<void>
    /** 结束截图会话：停光标轮询 + 隐藏（保留）遮罩窗池 */
    endCapture: () => void
  }
}

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

export class IpcRouter {
  constructor(private readonly deps: IpcRouterDeps) {}

  registerHandlers(): void {
    const {
      captureService,
      windowManager,
      settingsStore,
      shortcutManager,
      trayController,
      translationService,
      actions
    } = this.deps

    // ---------- 截图 ----------

    ipcMain.handle(IPC.CaptureStart, async (_e, payload: CaptureStartPayload) => {
      if (payload.mode === 'scroll') {
        // 每轮新会话重置序号与方向，避免上一轮“向上”残留到新一轮。
        stopMacScrollMonitor()
        startMacScrollMonitor()
      } else {
        stopMacScrollMonitor()
      }
      await actions.startCapture(payload.mode)
    })

    ipcMain.handle(IPC.CaptureFrame, async (event, payload: CaptureFramePayload) => {
      const captureWindow = BrowserWindow.fromWebContents(event.sender)
      const isCurrentSession = (): boolean =>
        !!captureWindow &&
        !captureWindow.isDestroyed() &&
        windowManager.isCurrentCaptureSession(
          captureWindow,
          payload.displayId,
          payload.capturedAt
        )
      if (!captureWindow || !isCurrentSession()) throw new Error('截图会话已结束')
      const captureSignal = windowManager.getCaptureSessionSignal(
        captureWindow,
        payload.displayId,
        payload.capturedAt
      )
      if (!captureSignal) throw new Error('截图会话已结束')
      const grabFallbackFrame = async (): Promise<CaptureFrame> => {
        const fallback = await captureService.grabDisplayForSession(
          payload.displayId,
          captureSignal
        )
        if (!isCurrentSession()) throw new Error('截图会话已结束')
        if (fallback.status === 'captured') return fallback.frame
        if (fallback.status === 'cancelled') {
          throw new Error('本次滚动帧已被更新的抓屏请求替代')
        }
        throw new Error('无法捕获当前显示器')
      }

      // macOS 正常路径：直接从这个全屏遮罩窗之下采集，既能排除选区/预览控件，
      // 又不必每 420ms 将整窗设为透明，避免用户看到界面周期性跳动。
      if (payload.hideOverlay) {
        const cleanCapture = await captureService.grabDisplayBelowWindow(
          payload.displayId,
          captureWindow.getNativeWindowHandle(),
          captureSignal
        )
        if (!isCurrentSession()) throw new Error('截图会话已结束')
        if (cleanCapture.status === 'captured') return cleanCapture.frame
        if (cleanCapture.status === 'cancelled') {
          throw new Error('本次滚动帧已被更新的抓屏请求替代')
        }
      }

      // 兼容降级：旧版 native helper / 非 macOS 平台仍使用原策略，优先保证
      // 长图内容不包含截图自身 UI。正式 macOS 包会在 build:native 后走上面的无闪烁路径。
      if (!payload.hideOverlay) {
        return grabFallbackFrame()
      }
      windowManager.setCaptureWindowsOpacity(0)
      await delay(32)
      if (!isCurrentSession()) throw new Error('截图会话已结束')
      try {
        return await grabFallbackFrame()
      } finally {
        if (isCurrentSession()) windowManager.setCaptureWindowsOpacity(1)
      }
    })

    ipcMain.handle(
      IPC.CaptureScrollRegion,
      async (event, payload: CaptureScrollRegionPayload): Promise<CaptureScrollRegionResult> => {
        const captureWindow = BrowserWindow.fromWebContents(event.sender)
        const isCurrentSession = (): boolean =>
          !!captureWindow &&
          !captureWindow.isDestroyed() &&
          !!payload &&
          Number.isSafeInteger(payload.displayId) &&
          Number.isSafeInteger(payload.capturedAt) &&
          windowManager.isCurrentCaptureSession(captureWindow, payload.displayId, payload.capturedAt)
        if (!isCurrentSession()) throw new Error('截图会话已结束')
        const captureSignal = windowManager.getCaptureSessionSignal(
          captureWindow!, payload.displayId, payload.capturedAt
        )
        if (!captureSignal) throw new Error('截图会话已结束')

        const display = screen.getAllDisplays().find((item) => item.id === payload.displayId)
        const region = payload.regionPhysical
        if (!display || !region || typeof region !== 'object') {
          throw new Error('无效的显示器物理像素选区')
        }
        const { x, y, width, height } = region
        const physicalWidth = Math.round(display.bounds.width * display.scaleFactor)
        const physicalHeight = Math.round(display.bounds.height * display.scaleFactor)
        if (
          !Number.isFinite(x) || !Number.isFinite(y) ||
          !Number.isFinite(width) || !Number.isFinite(height) ||
          x < 0 || y < 0 || width <= 0 || height <= 0 ||
          x + width > physicalWidth || y + height > physicalHeight
        ) {
          throw new Error('选区必须在当前显示器物理像素边界内')
        }
        const regionPhysical = {
          x: Math.round(x), y: Math.round(y),
          width: Math.round(width), height: Math.round(height)
        }
        if (
          regionPhysical.width < 1 || regionPhysical.height < 1 ||
          regionPhysical.x + regionPhysical.width > physicalWidth ||
          regionPhysical.y + regionPhysical.height > physicalHeight
        ) {
          throw new Error('选区取整后超出当前显示器物理像素边界')
        }
        const nativeWindowHandle = captureWindow!.getNativeWindowHandle()
        const regionCapture = await captureService.grabRegionBelowWindow(
          payload.displayId, nativeWindowHandle, regionPhysical, captureSignal
        )
        if (!isCurrentSession()) throw new Error('截图会话已结束')
        if (regionCapture.status === 'captured') {
          return { dataURL: regionCapture.frame.dataURL, cropped: true }
        }
        if (regionCapture.status === 'cancelled') {
          throw new Error('本次滚动帧已被更新的抓屏请求替代')
        }

        // 不支持或选区 PNG 尺寸异常：先尝试窗口下方的干净全屏帧。
        const cleanCapture = await captureService.grabDisplayBelowWindow(
          payload.displayId, nativeWindowHandle, captureSignal
        )
        if (!isCurrentSession()) throw new Error('截图会话已结束')
        if (cleanCapture.status === 'captured') {
          return { dataURL: cleanCapture.frame.dataURL, cropped: false }
        }
        if (cleanCapture.status === 'cancelled') {
          throw new Error('本次滚动帧已被更新的抓屏请求替代')
        }

        // 旧 addon / 非 macOS：遮罩全透明后才走既有全屏捕获，避免 UI 入画。
        // 一旦开始隐藏，无论等待期间会话是否失效、fallback 是否抛错，
        // 都必须恢复遮罩不透明度；否则复用的窗池会永久留在透明态。
        windowManager.setCaptureWindowsOpacity(0)
        try {
          await delay(32)
          if (!isCurrentSession()) throw new Error('截图会话已结束')
          const fallback = await captureService.grabDisplayForSession(
            payload.displayId, captureSignal
          )
          if (!isCurrentSession()) throw new Error('截图会话已结束')
          if (fallback.status === 'captured') {
            return { dataURL: fallback.frame.dataURL, cropped: false }
          }
          if (fallback.status === 'cancelled') {
            throw new Error('本次滚动帧已被更新的抓屏请求替代')
          }
          throw new Error('无法捕获当前显示器')
        } finally {
          windowManager.setCaptureWindowsOpacity(1)
        }
      }
    )

    ipcMain.handle(IPC.CaptureScrollAt, (event, payload: CaptureScrollAtPayload): void => {
      const captureWindow = BrowserWindow.fromWebContents(event.sender)
      if (
        !payload ||
        !captureWindow ||
        captureWindow.isDestroyed() ||
        !Number.isSafeInteger(payload.displayId) ||
        !Number.isSafeInteger(payload.capturedAt) ||
        !windowManager.isCurrentCaptureSession(captureWindow, payload.displayId, payload.capturedAt)
      ) {
        throw new Error('截图会话已结束')
      }
      if (process.platform !== 'darwin') throw new Error('自动滚动截图仅支持 macOS')

      const display = screen.getAllDisplays().find((item) => item.id === payload.displayId)
      const { x, y, pixels, targetPid, up } = payload
      if (
        !display ||
        !Number.isFinite(x) || !Number.isFinite(y) ||
        x < 0 || x >= display.bounds.width ||
        y < 0 || y >= display.bounds.height ||
        !Number.isFinite(pixels) || pixels < 1 || pixels > 1200 ||
        (up !== undefined && typeof up !== 'boolean') ||
        (targetPid !== undefined &&
          (!Number.isSafeInteger(targetPid) || targetPid <= 0 || targetPid > 2147483647))
      ) {
        throw new Error('滚动位置、目标应用或滚动步长不合法')
      }

      // Electron screen.bounds 与 CGEventSetLocation 均为全局显示器逻辑坐标（DIP）。
      // 渲染层窗口列表会过滤近全屏窗口；这里再按真实屏幕点定位一次 PID，
      // 确保滚轮进入 WPS 等目标应用，而不是被全屏遮罩吞掉。
      const globalX = display.bounds.x + x
      const globalY = display.bounds.y + y
      const nativePid = getMacScrollTargetPid(globalX, globalY)
      const resolvedPid = nativePid !== null && nativePid > 0 ? nativePid : targetPid
      sendMacScrollAt(globalX, globalY, pixels, resolvedPid, up === true)
    })

    ipcMain.handle(
      IPC.CaptureScrollDirection,
      (_e, reset?: boolean): CaptureScrollDirectionResult => {
        // 工具栏进入滚动截图不会走 CaptureStart(mode='scroll')，
        // 因此首次查询必须能显式启动/重置监听，否则向上滚动没有方向证据。
        if (reset === true) {
          stopMacScrollMonitor()
          startMacScrollMonitor()
        }
        return getMacScrollDirection()
      }
    )

    // 窗池化：取消只 hide 不 destroy，下次 F1 直接复用（秒开的关键）
    ipcMain.on(IPC.CaptureCancel, () => {
      stopMacScrollMonitor()
      actions.endCapture()
    })

    ipcMain.on(IPC.CapturePresented, (event, payload: CapturePresentedPayload) => {
      const senderWindow = BrowserWindow.fromWebContents(event.sender)
      if (senderWindow) windowManager.resolveCapturePresentation(senderWindow, payload)
    })

    ipcMain.on(IPC.CaptureSetIgnoreMouse, (e, payload: CaptureIgnoreMousePayload) => {
      const win = BrowserWindow.fromWebContents(e.sender)
      if (win) windowManager.setCaptureWindowIgnoreMouse(win, payload.ignore)
    })

    // ---------- 导出 ----------

    ipcMain.handle(IPC.ExportCopy, (_e, payload: ExportCopyPayload) => {
      const img = nativeImage.createFromDataURL(payload.dataURL)
      clipboard.writeImage(img)
    })

    ipcMain.handle(
      IPC.ExportSave,
      async (_e, payload: ExportSavePayload): Promise<ExportSaveResult> => {
        // 先收起遮罩窗（hide，保留窗池），避免置顶遮罩盖住系统保存对话框
        actions.endCapture()
        const settings = settingsStore.get()
        const defaultDir = settings.saveDir ?? app.getPath('downloads')
        const { canceled, filePath } = await dialog.showSaveDialog({
          title: '保存截图',
          defaultPath: join(defaultDir, payload.defaultName),
          filters: [{ name: 'PNG 图片', extensions: ['png'] }]
        })
        if (canceled || !filePath) return {}
        const img = nativeImage.createFromDataURL(payload.dataURL)
        await writeFile(filePath, img.toPNG())
        settingsStore.set({ saveDir: dirname(filePath) })
        return { savedPath: filePath }
      }
    )

    // ---------- 贴图 ----------

    ipcMain.handle(IPC.PinCreate, (_e, payload: PinCreatePayload): PinCreateResult => {
      const windowId = windowManager.createPinWindow(payload)
      trayController.rebuildMenu()
      return { windowId }
    })

    ipcMain.handle(IPC.PinUpdate, (_e, { windowId, patch }: PinUpdatePayload) => {
      const win = windowManager.get(windowId)
      if (!win) return
      if (patch.size) {
        const cur = win.getBounds()
        win.setBounds({
          x: cur.x,
          y: cur.y,
          width: Math.max(40, Math.round(patch.size.width)),
          height: Math.max(40, Math.round(patch.size.height))
        })
      }
      if (patch.position) {
        win.setPosition(Math.round(patch.position.x), Math.round(patch.position.y))
      }
      if (patch.opacity !== undefined) {
        win.setOpacity(Math.min(1, Math.max(0.2, patch.opacity)))
      }
      if (patch.alwaysOnTop !== undefined) {
        win.setAlwaysOnTop(patch.alwaysOnTop, 'floating')
      }
      windowManager.updatePinState(windowId, {
        ...(patch.opacity !== undefined ? { opacity: patch.opacity } : {}),
        ...(patch.alwaysOnTop !== undefined ? { alwaysOnTop: patch.alwaysOnTop } : {}),
        ...(patch.shapes ? { shapes: patch.shapes } : {}),
        ...(patch.dataURL ? { dataURL: patch.dataURL } : {}),
        bounds: win.getBounds()
      })
    })

    ipcMain.handle(IPC.PinClose, (_e, { windowId }: PinIdPayload) => {
      windowManager.get(windowId)?.destroy()
      trayController.rebuildMenu()
    })

    ipcMain.handle(IPC.PinHideAll, () => {
      windowManager.hideAllPins()
    })

    ipcMain.handle(IPC.PinCloseAll, () => {
      windowManager.closeAllPins()
      trayController.rebuildMenu()
    })

    ipcMain.on(IPC.PinContextMenu, (_e, { windowId }: PinIdPayload) => {
      const win = windowManager.get(windowId)
      if (!win) return
      const state = windowManager.getPinState(windowId)
      const menu = Menu.buildFromTemplate([
        { label: '复制', click: () => win.webContents.send(IPC.PinRequestCopy) },
        { label: '标注', click: () => win.webContents.send(IPC.PinReAnnotate) },
        {
          label: '置顶',
          type: 'checkbox',
          checked: state?.alwaysOnTop ?? true,
          click: (item) => {
            win.setAlwaysOnTop(item.checked, 'floating')
            windowManager.updatePinState(windowId, { alwaysOnTop: item.checked })
          }
        },
        { type: 'separator' },
        {
          label: '翻译',
          click: () => win.webContents.send(IPC.PinTranslate)
        },
        { type: 'separator' },
        {
          label: '关闭',
          click: () => {
            win.destroy()
            trayController.rebuildMenu()
          }
        }
      ])
      menu.popup({ window: win })
    })

    // ---------- 取色 ----------

    ipcMain.handle(IPC.PickerOpen, async () => {
      await actions.openPicker()
    })

    ipcMain.handle(IPC.PickerPicked, (_e, sample: ColorSample) => {
      clipboard.writeText(sample.format === 'hex' ? sample.hex : sample.rgb)
      settingsStore.pushColorHistory(sample)
      windowManager.closePickerWindow()
    })

    ipcMain.on(IPC.PickerCancel, () => {
      windowManager.closePickerWindow()
    })

    // ---------- 设置 ----------

    ipcMain.handle(IPC.SettingsGet, (): AppSettings => settingsStore.get())

    ipcMain.handle(IPC.SettingsSet, (_e, patch: Partial<AppSettings>): AppSettings => {
      const next = settingsStore.set(patch)
      if (patch.hotkeys) {
        shortcutManager.reRegister(next)
      }
      trayController.rebuildMenu()
      windowManager.broadcast(IPC.SettingsChanged, next)
      return next
    })

    // ---------- 权限 ----------

    ipcMain.handle(IPC.AppPermissionStatus, (): PermissionStatusResult => {
      return {
        screen: captureService.checkPermission(),
        accessibility: isMacAccessibilityTrusted()
      }
    })

    ipcMain.on(IPC.AppOpenScreenPrivacy, () => {
      if (process.platform === 'darwin') {
        void shell.openExternal(
          'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
        )
      }
    })

    ipcMain.on(IPC.AppOpenAccessibilityPrivacy, () => {
      if (process.platform === 'darwin') {
        void shell.openExternal(
          'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility'
        )
      }
    })

    ipcMain.on(IPC.AppOpenSettings, () => {
      windowManager.showSettingsWindow()
    })

    // ---------- 翻译 ----------

    ipcMain.handle(
      IPC.TranslateImage,
      (_e, payload: TranslateImagePayload): Promise<TranslateResult> => {
        return translationService.translateImage(payload.dataURL)
      }
    )
  }
}
