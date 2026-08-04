/**
 * 截图首开性能契约：窗口枚举不得重新进入 F1 阻塞热路径；异步校准窗口矩形时，
 * WindowManager 必须保留遮罩窗已有（或尚在排队）的显隐意图。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { IPC } from '../src/shared/ipc'
import { WINDOW_ID } from '../src/shared/constants'
import type { CaptureFrame, CaptureInitData, Rect } from '../src/shared/types'
import type { CaptureWindowContext } from '../src/main/windows/capture-window'
import { WindowManager } from '../src/main/windows/manager'
import { BrowserWindow, screen } from './stubs/electron'
import type { FakeDisplay } from './stubs/electron'

const DISPLAY: FakeDisplay = {
  id: 1,
  bounds: { x: 0, y: 0, width: 1440, height: 900 },
  size: { width: 1440, height: 900 },
  scaleFactor: 2
}

const INITIAL_WINDOWS: Rect[] = [{ x: 10, y: 20, width: 400, height: 300 }]
const FRESH_WINDOWS: Rect[] = [{ x: 80, y: 90, width: 700, height: 500 }]

function frameOf(display: FakeDisplay): CaptureFrame {
  return {
    displayId: display.id,
    dataURL: 'data:image/png;base64,iVBOR',
    display: {
      id: display.id,
      bounds: { ...display.bounds },
      scaleFactor: display.scaleFactor
    },
    capturedAt: 1234
  }
}

function stubWindow(manager: WindowManager): BrowserWindow {
  return manager.get(WINDOW_ID.capture(DISPLAY.id)) as unknown as BrowserWindow
}

function sentInitData(win: BrowserWindow): CaptureInitData[] {
  return win.webContents.sent
    .filter((entry) => entry.channel === IPC.CaptureInitData)
    .map((entry) => entry.payload as CaptureInitData)
}

function findStartCapture(sourceFile: ts.SourceFile): ts.FunctionDeclaration {
  let match: ts.FunctionDeclaration | undefined
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name?.text === 'startCapture') {
      match = node
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  if (!match) throw new Error('src/main/index.ts 中未找到 startCapture')
  return match
}

describe('WindowManager.refreshCaptureContext 显隐状态回归', () => {
  let manager: WindowManager

  beforeEach(() => {
    BrowserWindow.instances = []
    screen.__setDisplays([DISPLAY])
    manager = new WindowManager()
    manager.ensureCapturePool()
  })

  it('活动遮罩已可见时，即使刷新上下文 cursor=null 也保持可见', () => {
    const win = stubWindow(manager)
    win.webContents.emit('did-finish-load')
    const frame = frameOf(DISPLAY)
    manager.createCaptureWindows('region', [frame], [
      { windows: INITIAL_WINDOWS, cursor: { x: 100, y: 100 } }
    ])
    expect(win.isVisible()).toBe(true)

    const callsBeforeRefresh = win.calls.length
    const refreshed = manager.refreshCaptureContext(DISPLAY.id, {
      windows: FRESH_WINDOWS,
      cursor: null
    })

    expect(refreshed).toBe(true)
    expect(win.isVisible()).toBe(true)
    expect(win.calls.slice(callsBeforeRefresh)).toEqual(['show', 'focus'])
    const latest = sentInitData(win).at(-1)
    expect(latest?.frame).toBe(frame)
    expect(latest?.windows).toEqual(FRESH_WINDOWS)
    expect(latest?.cursor).toBeNull()
  })

  it('渲染器未就绪且 show=true 正在排队时，刷新后仍会显示并使用最新上下文', () => {
    const win = stubWindow(manager)
    const frame = frameOf(DISPLAY)
    manager.createCaptureWindows('region', [frame], [
      { windows: INITIAL_WINDOWS, cursor: { x: 100, y: 100 } }
    ])
    expect(win.isVisible()).toBe(false)

    const refreshed = manager.refreshCaptureContext(DISPLAY.id, {
      windows: FRESH_WINDOWS,
      cursor: null
    })
    expect(refreshed).toBe(false)
    expect(win.isVisible()).toBe(false)

    win.webContents.emit('did-finish-load')

    expect(win.isVisible()).toBe(true)
    expect(win.calls.slice(-2)).toEqual(['show', 'focus'])
    expect(sentInitData(win)).toHaveLength(1)
    const latest = sentInitData(win)[0]
    expect(latest?.frame).toBe(frame)
    expect(latest?.windows).toEqual(FRESH_WINDOWS)
    expect(latest?.cursor).toBeNull()
  })

  it('隐藏遮罩的 show=false 正在排队时，刷新上下文不会意外把它显示出来', () => {
    const win = stubWindow(manager)
    manager.createCaptureWindows('region', [frameOf(DISPLAY)], [
      { windows: INITIAL_WINDOWS, cursor: null }
    ])

    manager.refreshCaptureContext(DISPLAY.id, {
      windows: FRESH_WINDOWS,
      cursor: { x: 120, y: 130 }
    })
    win.webContents.emit('did-finish-load')

    expect(win.isVisible()).toBe(false)
    expect(win.calls).not.toContain('show')
    expect(sentInitData(win)[0]?.windows).toEqual(FRESH_WINDOWS)
  })

  it('会话结束时通知常驻渲染器释放上一张全屏图', () => {
    const win = stubWindow(manager)
    win.webContents.emit('did-finish-load')
    manager.createCaptureWindows('region', [frameOf(DISPLAY)], [
      { windows: INITIAL_WINDOWS, cursor: { x: 100, y: 100 } }
    ])

    manager.endCaptureSession()

    expect(win.webContents.sent).toContainEqual({ channel: IPC.CaptureReset, payload: null })
    expect(win.isVisible()).toBe(false)
  })

  it('首帧返回前全透明聚焦遮罩窗，主进程可直接用 Escape 取消', () => {
    const win = stubWindow(manager)
    const cancel = vi.fn()
    const preventDefault = vi.fn()
    manager.setCaptureCancelHandler(cancel)

    expect(manager.armCaptureWindow(DISPLAY.id)).toBe(true)
    expect(win.isVisible()).toBe(true)
    expect(win.opacity).toBe(0)

    win.webContents.emit(
      'before-input-event',
      { preventDefault },
      { type: 'keyDown', key: 'Escape' }
    )
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
  })
})

describe('F1 热路径源码契约', () => {
  it('macOS 窗口探测在 app ready 前预热，ready 后优先创建窗池且不启动有害的捕获预热', () => {
    const filePath = resolve(process.cwd(), 'src/main/index.ts')
    const sourceText = readFileSync(filePath, 'utf8')
    const readyIndex = sourceText.indexOf('app.whenReady()')
    const earlyDetectorWarmUp = sourceText.indexOf('windowDetector.warmUp()')
    const ensurePool = sourceText.indexOf('windowManager.ensureCapturePool()', readyIndex)
    const trayInit = sourceText.indexOf('trayController.init()', readyIndex)

    expect(readyIndex).toBeGreaterThan(-1)
    expect(earlyDetectorWarmUp).toBeGreaterThan(-1)
    expect(earlyDetectorWarmUp).toBeLessThan(readyIndex)
    expect(sourceText).not.toContain('captureService.warmUp()')
    expect(ensurePool).toBeGreaterThan(readyIndex)
    expect(trayInit).toBeGreaterThan(ensurePool)
  })

  it('startCapture 只等待屏幕帧，窗口刷新与副屏预取位于首屏 show 之后', () => {
    const filePath = resolve(process.cwd(), 'src/main/index.ts')
    const sourceText = readFileSync(filePath, 'utf8')
    const sourceFile = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true)
    const startCapture = findStartCapture(sourceFile)
    const awaits: ts.AwaitExpression[] = []

    const visit = (node: ts.Node): void => {
      if (ts.isAwaitExpression(node)) awaits.push(node)
      ts.forEachChild(node, visit)
    }
    visit(startCapture)

    const awaitedExpressions = awaits.map((node) => node.expression.getText(sourceFile))
    expect(awaitedExpressions).toContain('ensureScreenPermission()')
    expect(awaitedExpressions).toContain('captureService.grabDisplay(display.id)')
    expect(awaitedExpressions.some((text) => text.includes('windowDetector'))).toBe(false)
    expect(awaitedExpressions.some((text) => text.startsWith('Promise.all('))).toBe(false)

    const bodyText = startCapture.body?.getText(sourceFile) ?? ''
    const grabIndex = bodyText.indexOf('captureService.grabDisplay(display.id)')
    const showIndex = bodyText.indexOf('windowManager.createCaptureWindows(')
    const refreshIndex = bodyText.indexOf('scheduleWindowContextRefresh(')
    const prefetchIndex = bodyText.indexOf('scheduleOtherDisplayPrefetch(')
    expect(grabIndex).toBeGreaterThan(-1)
    expect(showIndex).toBeGreaterThan(grabIndex)
    expect(refreshIndex).toBeGreaterThan(showIndex)
    expect(prefetchIndex).toBeGreaterThan(showIndex)
    expect(bodyText).toContain('windowManager.armCaptureWindow(display.id)')
    expect(bodyText).toContain('seq === captureSeq')
  })
})
