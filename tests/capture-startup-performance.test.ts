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
    const refreshCalls = win.calls.slice(callsBeforeRefresh)
    // 纯数据刷新不应再触碰 NSWindow 的焦点/透明度/鼠标状态。
    expect(refreshCalls).toEqual([])
    expect(win.opacity).toBe(1)
    expect(win.ignoreMouseEvents).toBe(false)
    expect(win.focusable).toBe(true)
    const latest = sentInitData(win).at(-1)
    expect(latest?.frame).toBe(frame)
    expect(latest?.windows).toEqual(FRESH_WINDOWS)
    expect(latest?.cursor).toBeNull()
  })

  it('渲染器未就绪且 show=true 正在排队时，刷新后仍会显示并使用最新上下文', async () => {
    const win = stubWindow(manager)
    const frame = frameOf(DISPLAY)
    manager.createCaptureWindows('region', [frame], [
      { windows: INITIAL_WINDOWS, cursor: { x: 100, y: 100 } }
    ])
    expect(win.isVisible()).toBe(false)
    expect(manager.isCaptureWindowReady(DISPLAY.id)).toBe(false)
    const ready = manager.waitForCaptureWindowReady(DISPLAY.id)

    const refreshed = manager.refreshCaptureContext(DISPLAY.id, {
      windows: FRESH_WINDOWS,
      cursor: null
    })
    expect(refreshed).toBe(false)
    expect(win.isVisible()).toBe(false)

    win.webContents.emit('did-finish-load')
    await ready

    expect(manager.isCaptureWindowReady(DISPLAY.id)).toBe(true)
    expect(win.isVisible()).toBe(true)
    expect(win.calls).toContain('showInactive')
    expect(win.calls.at(-1)).toBe('focus')
    expect(win.opacity).toBe(1)
    expect(win.ignoreMouseEvents).toBe(false)
    expect(win.focusable).toBe(true)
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

    expect(win.isVisible()).toBe(true)
    expect(manager.hasVisibleCaptureWindows()).toBe(false)
    expect(win.opacity).toBe(0)
    expect(win.ignoreMouseEvents).toBe(true)
    expect(win.focusable).toBe(false)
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
    expect(manager.hasVisibleCaptureWindows()).toBe(false)
    expect(win.isVisible()).toBe(true)
    expect(win.opacity).toBe(0)
    expect(win.ignoreMouseEvents).toBe(true)
    expect(win.focusable).toBe(false)
    expect(win.calls).not.toContain('hide')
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

  it('启动完成前对截图窗做透明双帧预绘制，结束后保持透明常驻', async () => {
    const win = stubWindow(manager)
    const prepared = manager.prepareCapturePool()

    win.webContents.emit('did-finish-load')
    await prepared

    expect(win.webContents.executedScripts.at(-1)).toContain('requestAnimationFrame')
    expect(win.calls).toContain('showInactive')
    expect(win.calls).not.toContain('hide')
    expect(win.isVisible()).toBe(true)
    expect(win.opacity).toBe(0)
    expect(win.ignoreMouseEvents).toBe(true)
    expect(win.focusable).toBe(false)
  })

  it('新版原生路径先显示透明定位层，再补真实帧且不中断窗口显隐', () => {
    const win = stubWindow(manager)
    win.webContents.emit('did-finish-load')
    const placeholder = manager.showCapturePlaceholder(
      'region',
      DISPLAY,
      { windows: INITIAL_WINDOWS, cursor: { x: 100, y: 100 } },
      5678
    )

    expect(placeholder.dataURL).toBe('')
    expect(placeholder.capturedAt).toBe(5678)
    expect(win.isVisible()).toBe(true)
    expect(sentInitData(win).at(-1)?.frame).toBe(placeholder)

    const callsBeforeRefresh = win.calls.length
    const fresh = { ...placeholder, dataURL: 'data:image/png;base64,FRESH' }
    expect(
      manager.refreshCaptureFrame('region', fresh, {
        windows: FRESH_WINDOWS,
        cursor: { x: 120, y: 130 }
      })
    ).toBe(true)

    expect(win.isVisible()).toBe(true)
    expect(win.calls.slice(callsBeforeRefresh)).not.toContain('hide')
    const latest = sentInitData(win).at(-1)
    expect(latest?.frame.dataURL).toContain('FRESH')
    expect(latest?.frame.capturedAt).toBe(5678)
    expect(latest?.windows).toEqual(FRESH_WINDOWS)
  })

  it('副屏占位只写入会话缓存，不提前发 IPC 或激活窗口', () => {
    const win = stubWindow(manager)
    win.webContents.emit('did-finish-load')
    const sentBefore = win.webContents.sent.length

    const placeholder = manager.seedCapturePlaceholder('region', DISPLAY, 7890)

    expect(placeholder.dataURL).toBe('')
    expect(placeholder.capturedAt).toBe(7890)
    expect(win.webContents.sent).toHaveLength(sentBefore)
    expect(manager.hasVisibleCaptureWindows()).toBe(false)
    expect(win.isVisible()).toBe(true)
    expect(win.opacity).toBe(0)
    expect(win.ignoreMouseEvents).toBe(true)
  })

  it('呈现门闩只接受当前活动窗口的完全匹配 token', async () => {
    const win = stubWindow(manager)
    win.webContents.emit('did-finish-load')
    const capturedAt = 9012
    manager.showCapturePlaceholder(
      'region',
      DISPLAY,
      { windows: INITIAL_WINDOWS, cursor: { x: 100, y: 100 } },
      capturedAt
    )
    const presentationId = sentInitData(win).at(-1)?.presentationId
    expect(presentationId).toEqual(expect.any(Number))
    const presented = manager.waitForCapturePresentation(DISPLAY.id, capturedAt)

    expect(
      manager.resolveCapturePresentation(win as unknown as Electron.BrowserWindow, {
        displayId: DISPLAY.id,
        capturedAt: capturedAt - 1,
        presentationId: presentationId!
      })
    ).toBe(false)
    expect(
      manager.resolveCapturePresentation(win as unknown as Electron.BrowserWindow, {
        displayId: DISPLAY.id,
        capturedAt,
        presentationId: presentationId! + 1
      })
    ).toBe(false)
    expect(
      manager.resolveCapturePresentation(win as unknown as Electron.BrowserWindow, {
        displayId: DISPLAY.id,
        capturedAt,
        presentationId: presentationId!
      })
    ).toBe(true)
    await expect(presented).resolves.toBe(true)
  })

  it('真实帧或窗口矩形刷新不更换激活 token，不会取消正在等待的 ACK', async () => {
    const win = stubWindow(manager)
    win.webContents.emit('did-finish-load')
    const capturedAt = 9123
    const placeholder = manager.showCapturePlaceholder(
      'region',
      DISPLAY,
      { windows: INITIAL_WINDOWS, cursor: { x: 100, y: 100 } },
      capturedAt
    )
    const presentationId = sentInitData(win).at(-1)?.presentationId
    expect(presentationId).toEqual(expect.any(Number))
    const presented = manager.waitForCapturePresentation(DISPLAY.id, capturedAt)

    manager.refreshCaptureContext(DISPLAY.id, {
      windows: FRESH_WINDOWS,
      cursor: { x: 120, y: 130 }
    })
    manager.refreshCaptureFrame(
      'region',
      { ...placeholder, dataURL: 'data:image/png;base64,FRESH' },
      { windows: FRESH_WINDOWS, cursor: { x: 120, y: 130 } }
    )

    const refreshed = sentInitData(win).slice(-2)
    expect(refreshed.map((init) => init.presentationId)).toEqual([
      presentationId,
      presentationId
    ])
    expect(
      manager.resolveCapturePresentation(win as unknown as Electron.BrowserWindow, {
        displayId: DISPLAY.id,
        capturedAt,
        presentationId: presentationId!
      })
    ).toBe(true)
    await expect(presented).resolves.toBe(true)
  })

  it('Esc 结束会话会立即释放尚未回执的呈现等待', async () => {
    const win = stubWindow(manager)
    win.webContents.emit('did-finish-load')
    const capturedAt = 3456
    manager.showCapturePlaceholder(
      'region',
      DISPLAY,
      { windows: INITIAL_WINDOWS, cursor: { x: 100, y: 100 } },
      capturedAt
    )
    const presentationId = sentInitData(win).at(-1)?.presentationId
    expect(presentationId).toEqual(expect.any(Number))
    const presented = manager.waitForCapturePresentation(DISPLAY.id, capturedAt)
    const sessionSignal = manager.getCaptureSessionSignal(
      win as unknown as Electron.BrowserWindow,
      DISPLAY.id,
      capturedAt
    )
    expect(sessionSignal?.aborted).toBe(false)

    manager.endCaptureSession()

    await expect(presented).resolves.toBe(false)
    expect(sessionSignal?.aborted).toBe(true)
    expect(
      manager.resolveCapturePresentation(win as unknown as Electron.BrowserWindow, {
        displayId: DISPLAY.id,
        capturedAt,
        presentationId: presentationId!
      })
    ).toBe(false)
  })

  it('渲染器丢失 ACK 时 watchdog 只取消会话，不会超时放行抓屏', async () => {
    vi.useFakeTimers()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const win = stubWindow(manager)
      win.webContents.emit('did-finish-load')
      const cancel = vi.fn(() => manager.endCaptureSession())
      manager.setCaptureCancelHandler(cancel)
      const capturedAt = 4567
      manager.showCapturePlaceholder(
        'region',
        DISPLAY,
        { windows: INITIAL_WINDOWS, cursor: { x: 100, y: 100 } },
        capturedAt
      )
      const presented = manager.waitForCapturePresentation(DISPLAY.id, capturedAt)

      await vi.advanceTimersByTimeAsync(751)

      expect(cancel).toHaveBeenCalledOnce()
      await expect(presented).resolves.toBe(false)
      expect(manager.hasVisibleCaptureWindows()).toBe(false)
    } finally {
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('定位层 renderer 崩溃时立即取消会话并重建该屏常驻窗', () => {
    const win = stubWindow(manager)
    win.webContents.emit('did-finish-load')
    const cancel = vi.fn(() => manager.endCaptureSession())
    manager.setCaptureCancelHandler(cancel)
    manager.showCapturePlaceholder(
      'region',
      DISPLAY,
      { windows: INITIAL_WINDOWS, cursor: { x: 100, y: 100 } },
      5678
    )

    win.webContents.emit('render-process-gone')

    expect(cancel).toHaveBeenCalledOnce()
    expect(win.isDestroyed()).toBe(true)
    expect(manager.hasVisibleCaptureWindows()).toBe(false)
    expect(stubWindow(manager)).not.toBe(win)
    expect(manager.isCaptureWindowReady(DISPLAY.id)).toBe(false)
  })
})

describe('F1 热路径源码契约', () => {
  it('macOS 窗口探测在 app ready 前预热，ready 后优先创建窗池且不启动有害的捕获预热', () => {
    const filePath = resolve(process.cwd(), 'src/main/index.ts')
    const sourceText = readFileSync(filePath, 'utf8')
    const readyIndex = sourceText.indexOf('app.whenReady()')
    const earlyDetectorWarmUp = sourceText.indexOf('windowDetector.warmUp()')
    const preparePool = sourceText.indexOf('await windowManager.prepareCapturePool()', readyIndex)
    const trayInit = sourceText.indexOf('trayController.init()', readyIndex)
    const shortcutInit = sourceText.indexOf('shortcutManager.registerAll(', readyIndex)

    expect(readyIndex).toBeGreaterThan(-1)
    expect(earlyDetectorWarmUp).toBeGreaterThan(-1)
    expect(earlyDetectorWarmUp).toBeLessThan(readyIndex)
    expect(sourceText).not.toContain('captureService.warmUp()')
    expect(preparePool).toBeGreaterThan(readyIndex)
    expect(trayInit).toBeGreaterThan(preparePool)
    expect(shortcutInit).toBeGreaterThan(trayInit)
  })

  it('startCapture 在等待真实帧前先显示定位层，副屏只登记占位不预取像素', () => {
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
    expect(awaitedExpressions.some((text) => text.includes('captureService.grabDisplayForSession'))).toBe(
      true
    )
    expect(awaitedExpressions.some((text) => text.includes('windowDetector'))).toBe(false)
    expect(awaitedExpressions.some((text) => text.startsWith('Promise.all('))).toBe(false)

    const bodyText = startCapture.body?.getText(sourceFile) ?? ''
    const supportIndex = bodyText.indexOf('captureService.supportsCaptureBelowWindow()')
    const placeholderIndex = bodyText.indexOf('windowManager.showCapturePlaceholder(')
    const readyWaitIndex = bodyText.indexOf('windowManager.waitForCaptureWindowReady(')
    const presentationWaitIndex = bodyText.indexOf('windowManager.waitForCapturePresentation(')
    const visibleGrabIndex = bodyText.indexOf('grabBehindVisibleCapture(')
    const grabIndex = bodyText.indexOf('captureService.grabDisplayForSession(')
    const showIndex = bodyText.indexOf('windowManager.createCaptureWindows(')
    const refreshIndex = bodyText.indexOf('scheduleWindowContextRefresh(')
    const seedIndex = bodyText.indexOf('seedOtherDisplayPlaceholders(')
    expect(supportIndex).toBeGreaterThan(-1)
    expect(presentationWaitIndex).toBeGreaterThan(supportIndex)
    expect(placeholderIndex).toBeGreaterThan(supportIndex)
    expect(readyWaitIndex).toBeGreaterThan(placeholderIndex)
    expect(presentationWaitIndex).toBeGreaterThan(placeholderIndex)
    expect(presentationWaitIndex).toBeGreaterThan(readyWaitIndex)
    expect(visibleGrabIndex).toBeGreaterThan(placeholderIndex)
    expect(grabIndex).toBeGreaterThan(-1)
    expect(showIndex).toBeGreaterThan(grabIndex)
    expect(refreshIndex).toBeGreaterThan(showIndex)
    expect(seedIndex).toBeGreaterThan(placeholderIndex)
    expect(bodyText).toContain('windowManager.armCaptureWindow(display.id)')
    expect(bodyText).toContain('seq === captureSeq')
    expect(sourceText).not.toContain('scheduleOtherDisplayPrefetch(')
    expect(sourceText).not.toContain('prefetchOtherDisplays(')
    expect(sourceText).toContain('freezeDisplayOnDemand(display, seq, mode, signal, presentation)')
    expect(bodyText).toContain('if (!presented) return')
  })

  it('Esc 作废的旧抓帧在异步返回后不能再隐藏新会话', () => {
    const filePath = resolve(process.cwd(), 'src/main/index.ts')
    const sourceText = readFileSync(filePath, 'utf8')
    const functionStart = sourceText.indexOf('async function grabBehindVisibleCapture(')
    const functionEnd = sourceText.indexOf('\n  /**\n   * 截图编排', functionStart)
    const bodyText = sourceText.slice(functionStart, functionEnd)
    const nativeAwait = bodyText.indexOf('await captureService.grabDisplayBelowWindow(')
    const staleGuardAfterNative = bodyText.indexOf(
      'if (seq !== captureSeq || signal.aborted) return null',
      nativeAwait
    )
    const supersededGuard = bodyText.indexOf(
      "if (cleanCapture.status === 'cancelled') return null",
      nativeAwait
    )
    const opacityMutation = bodyText.indexOf('windowManager.setCaptureWindowsOpacity(0)')

    expect(nativeAwait).toBeGreaterThan(-1)
    expect(staleGuardAfterNative).toBeGreaterThan(nativeAwait)
    expect(supersededGuard).toBeGreaterThan(staleGuardAfterNative)
    expect(opacityMutation).toBeGreaterThan(supersededGuard)
    expect(opacityMutation).toBeGreaterThan(staleGuardAfterNative)
    expect(bodyText.match(/signal\.aborted/g)?.length).toBeGreaterThanOrEqual(4)
    expect(sourceText).toContain('if (!fresh || seq !== captureSeq) return')
    expect(sourceText).toContain('captureAbortController?.abort()')
  })

  it('F3 在选区尚未确认时也锁定当前定位框并直接走贴图出口', () => {
    const sourceText = readFileSync(
      resolve(process.cwd(), 'src/renderer/capture/CaptureApp.tsx'),
      'utf8'
    )
    expect(sourceText).toContain("if (event.key === 'F3' && selection)")
    expect(sourceText).toContain("if (payload.action !== 'pin' || !selection) return")
    expect(sourceText).not.toContain("payload.action !== 'pin' || !confirmed || !selection")
    expect(sourceText).toContain("else requestExport('pin')")
    expect(sourceText).toContain('autoFollowRef.current = false')
  })

  it('副屏预取的 CoreGraphics/PNG 工作不允许同步阻塞主线程', () => {
    const captureSource = readFileSync(resolve(process.cwd(), 'src/main/capture.ts'), 'utf8')
    const helperSource = readFileSync(resolve(process.cwd(), 'src/main/native-helper.ts'), 'utf8')
    expect(captureSource).toContain('await captureMacDisplay(display.id)')
    expect(helperSource).toContain('captureDisplayAsync?: (displayId: number) => Promise<Buffer>')
    expect(helperSource).not.toContain('return loadMacNativeAddon()?.captureDisplay(displayId)')
  })

  it('退出前等待已取消的原生抓屏真正完成，避免 N-API 回调撞上 V8 teardown', () => {
    const sourceText = readFileSync(resolve(process.cwd(), 'src/main/index.ts'), 'utf8')
    const beforeQuitStart = sourceText.indexOf("app.on('before-quit'")
    const willQuitStart = sourceText.indexOf("app.on('will-quit'", beforeQuitStart)
    const bodyText = sourceText.slice(beforeQuitStart, willQuitStart)

    const preventQuit = bodyText.indexOf('event.preventDefault()')
    const stopNewCapture = bodyText.indexOf('captureService.beginShutdown()')
    const cancelCapture = bodyText.indexOf('endCapture()')
    const awaitNativeIdle = bodyText.indexOf('captureIdle.then(')
    const allowQuit = bodyText.lastIndexOf('app.quit()')
    expect(preventQuit).toBeGreaterThan(-1)
    expect(stopNewCapture).toBeGreaterThan(preventQuit)
    expect(cancelCapture).toBeGreaterThan(stopNewCapture)
    expect(awaitNativeIdle).toBeGreaterThan(cancelCapture)
    expect(allowQuit).toBeGreaterThan(awaitNativeIdle)
    expect(bodyText).toContain('if (quitBarrierPassed) return')
    expect(bodyText).toContain('quitBarrierPassed = true')
  })

  it('原生异步完成回调对 cancelled 和 N-API 创建失败使用安全分支', () => {
    const sourceText = readFileSync(
      resolve(process.cwd(), 'native/macos/SnipMateNativeAddon.m'),
      'utf8'
    )
    const completeStart = sourceText.indexOf('static void completeCapture(')
    const queueStart = sourceText.indexOf('static napi_value queueCapture(', completeStart)
    const completeBody = sourceText.slice(completeStart, queueStart)

    expect(completeBody).toContain('env == NULL || status == napi_cancelled')
    expect(completeBody).toContain('cleanupCaptureWork(env, job)')
    expect(completeBody).toContain('rejectCaptureWork(')
    expect(completeBody).not.toContain('napi_create_external_buffer')
    expect(sourceText).toContain(
      'if (napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &message) != napi_ok) return;'
    )
    expect(sourceText).toContain(
      'if (napi_create_error(env, NULL, message, &error) != napi_ok) return;'
    )
  })

  it('定位阶段不再空闲分配 Retina 全屏 Canvas', () => {
    const sourceText = readFileSync(
      resolve(process.cwd(), 'src/renderer/capture/CaptureApp.tsx'),
      'utf8'
    )
    expect(sourceText).not.toContain('requestIdleCallback(prepare')
    expect(sourceText).toContain("phaseRef.current === 'annotate'")
    expect(sourceText).toContain('prepareBaseCanvasRef.current?.()')
  })
})
