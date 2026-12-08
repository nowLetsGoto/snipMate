/**
 * preload：contextBridge 暴露 window.snip API（渲染层触达主进程的唯一通道面）。
 * contextIsolation: true / nodeIntegration: false。
 */
import { contextBridge, ipcRenderer } from 'electron'
import { IPC } from '../shared/ipc'
import type {
  CaptureCursorPayload,
  CaptureHotkeyPayload,
  CapturePresentedPayload,
  CaptureScrollDirectionResult,
  CaptureScrollRegionResult,
  ExportSaveResult,
  PermissionStatusResult,
  PinCreateResult,
  PinUpdatePatch,
  SnipAPI,
  TranslateImagePayload
} from '../shared/ipc'
import type {
  AppSettings,
  CaptureFrame,
  CaptureInitData,
  CaptureMode,
  ColorSample,
  PinCreatePayload,
  PinWindowState,
  Rect,
  TranslateResult,
  WindowContext
} from '../shared/types'

/** 订阅 M→R 事件，返回退订函数 */
function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_e: Electron.IpcRendererEvent, payload: T): void => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: SnipAPI = {
  // ---------- 截图 ----------
  startCapture(mode: CaptureMode): Promise<void> {
    return ipcRenderer.invoke(IPC.CaptureStart, { mode })
  },
  grabFrame(displayId: number, capturedAt: number, hideOverlay = false): Promise<CaptureFrame> {
    return ipcRenderer.invoke(IPC.CaptureFrame, { displayId, capturedAt, hideOverlay })
  },
  grabScrollRegion(displayId: number, capturedAt: number, regionPhysical: Rect): Promise<CaptureScrollRegionResult> {
    return ipcRenderer.invoke(IPC.CaptureScrollRegion, { displayId, capturedAt, regionPhysical })
  },
  scrollCaptureAt(
    displayId: number,
    capturedAt: number,
    x: number,
    y: number,
    pixels: number,
    targetPid?: number,
    up?: boolean
  ): Promise<void> {
    return ipcRenderer.invoke(IPC.CaptureScrollAt, { displayId, capturedAt, x, y, pixels, targetPid, up })
  },
  getScrollDirection(reset = false): Promise<CaptureScrollDirectionResult> {
    return ipcRenderer.invoke(IPC.CaptureScrollDirection, reset)
  },
  cancelCapture(): void {
    ipcRenderer.send(IPC.CaptureCancel)
  },
  onCaptureInit(cb: (d: CaptureInitData) => void): () => void {
    return subscribe(IPC.CaptureInitData, cb)
  },
  notifyCapturePresented(payload: CapturePresentedPayload): void {
    ipcRenderer.send(IPC.CapturePresented, payload)
  },
  onCaptureReset(cb: () => void): () => void {
    return subscribe(IPC.CaptureReset, cb)
  },
  onCaptureHotkey(cb: (p: CaptureHotkeyPayload) => void): () => void {
    return subscribe(IPC.CaptureHotkey, cb)
  },
  onCaptureCursor(cb: (p: CaptureCursorPayload) => void): () => void {
    return subscribe(IPC.CaptureCursor, cb)
  },
  setIgnoreMouseEvents(ignore: boolean): void {
    ipcRenderer.send(IPC.CaptureSetIgnoreMouse, { ignore })
  },

  // ---------- 导出 ----------
  copyImage(dataURL: string): Promise<void> {
    return ipcRenderer.invoke(IPC.ExportCopy, { dataURL })
  },
  saveImage(dataURL: string, defaultName: string): Promise<ExportSaveResult> {
    return ipcRenderer.invoke(IPC.ExportSave, { dataURL, defaultName })
  },

  // ---------- 贴图 ----------
  createPin(p: PinCreatePayload): Promise<PinCreateResult> {
    return ipcRenderer.invoke(IPC.PinCreate, p)
  },
  updatePin(windowId: string, patch: PinUpdatePatch): Promise<void> {
    return ipcRenderer.invoke(IPC.PinUpdate, { windowId, patch })
  },
  closePin(windowId: string): void {
    void ipcRenderer.invoke(IPC.PinClose, { windowId })
  },
  showPinContextMenu(windowId: string): void {
    ipcRenderer.send(IPC.PinContextMenu, { windowId })
  },
  onPinInit(cb: (s: PinWindowState) => void): () => void {
    return subscribe(IPC.PinInit, cb)
  },
  onReAnnotate(cb: () => void): () => void {
    return subscribe(IPC.PinReAnnotate, cb)
  },
  onPinRequestCopy(cb: () => void): () => void {
    return subscribe(IPC.PinRequestCopy, cb)
  },
  onTranslate(cb: () => void): () => void {
    return subscribe(IPC.PinTranslate, cb)
  },

  // ---------- 取色 ----------
  openPicker(): Promise<void> {
    return ipcRenderer.invoke(IPC.PickerOpen)
  },
  submitColor(s: ColorSample): Promise<void> {
    return ipcRenderer.invoke(IPC.PickerPicked, s)
  },
  cancelPicker(): void {
    ipcRenderer.send(IPC.PickerCancel)
  },

  // ---------- 设置 ----------
  getSettings(): Promise<AppSettings> {
    return ipcRenderer.invoke(IPC.SettingsGet)
  },
  setSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
    return ipcRenderer.invoke(IPC.SettingsSet, patch)
  },
  onSettingsChanged(cb: (s: AppSettings) => void): () => void {
    return subscribe(IPC.SettingsChanged, cb)
  },

  // ---------- 权限 ----------
  getPermissionStatus(): Promise<PermissionStatusResult> {
    return ipcRenderer.invoke(IPC.AppPermissionStatus)
  },
  openScreenPrivacy(): void {
    ipcRenderer.send(IPC.AppOpenScreenPrivacy)
  },
  openAccessibilityPrivacy(): void {
    ipcRenderer.send(IPC.AppOpenAccessibilityPrivacy)
  },
  openSettings(): void {
    ipcRenderer.send(IPC.AppOpenSettings)
  },

  // ---------- 翻译 ----------
  translateImage(dataURL: string): Promise<TranslateResult> {
    return ipcRenderer.invoke(IPC.TranslateImage, { dataURL } satisfies TranslateImagePayload)
  },

  // ---------- 窗口上下文 ----------
  getWindowContext(): WindowContext {
    const params = new URLSearchParams(window.location.search)
    const displayIdRaw = params.get('displayId')
    return {
      windowId: params.get('windowId') ?? '',
      displayId: displayIdRaw !== null ? Number(displayIdRaw) : undefined,
      scaleFactor: Number(params.get('scaleFactor') ?? '1') || 1
    }
  }
}

contextBridge.exposeInMainWorld('snip', api)
