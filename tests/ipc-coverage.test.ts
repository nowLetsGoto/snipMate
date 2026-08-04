/**
 * 主进程 / preload / shared 三方 IPC 契约的静态一致性测试（源码文本分析）。
 * 目的：漏注册通道、preload 未实现的 SnipAPI 方法、手写字符串通道名等问题在 CI 即暴露。
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { IPC } from '../src/shared/ipc'

const root = resolve(__dirname, '..')
const read = (p: string): string => readFileSync(resolve(root, p), 'utf8')

const mainIpcSrc = read('src/main/ipc.ts')
const preloadSrc = read('src/preload/index.ts')
const sharedIpcSrc = read('src/shared/ipc.ts')

/** IPC 常量名 → 通道字符串 */
const channelByKey = IPC as Record<string, string>

/** 从源码中抓取形如 `fnName(IPC.Xxx` 的常量名集合 */
function keysUsedIn(src: string, fnPattern: string): Set<string> {
  const re = new RegExp(`${fnPattern}\\s*\\(\\s*IPC\\.([A-Za-z0-9_]+)`, 'g')
  const out = new Set<string>()
  for (const m of src.matchAll(re)) out.add(m[1])
  return out
}

const mainHandled = new Set([
  ...keysUsedIn(mainIpcSrc, 'ipcMain\\.handle'),
  ...keysUsedIn(mainIpcSrc, 'ipcMain\\.on')
])
const rendererInvoked = keysUsedIn(preloadSrc, 'ipcRenderer\\.invoke')
const rendererSent = keysUsedIn(preloadSrc, 'ipcRenderer\\.send')
const rendererSubscribed = keysUsedIn(preloadSrc, 'subscribe')

describe('R→M 通道注册完整性', () => {
  it('源码解析有效（防止正则失配导致测试空跑）', () => {
    expect(mainHandled.size).toBeGreaterThanOrEqual(15)
    expect(rendererInvoked.size).toBeGreaterThanOrEqual(10)
    expect(rendererSent.size).toBeGreaterThanOrEqual(4)
    expect(rendererSubscribed.size).toBeGreaterThanOrEqual(5)
  })

  it('preload 中 invoke 的每个通道，主进程都有 ipcMain 处理器', () => {
    const missing = [...rendererInvoked].filter((k) => !mainHandled.has(k))
    expect(missing, `主进程缺少 handler 的通道: ${missing.join(', ')}`).toEqual([])
  })

  it('preload 中 send 的每个通道，主进程都有 ipcMain 处理器', () => {
    const missing = [...rendererSent].filter((k) => !mainHandled.has(k))
    expect(missing, `主进程缺少监听的通道: ${missing.join(', ')}`).toEqual([])
  })

  it('主进程注册的通道全部是 shared/ipc.ts 中定义的常量', () => {
    const unknown = [...mainHandled].filter((k) => !(k in channelByKey))
    expect(unknown, `使用了未定义的 IPC 常量: ${unknown.join(', ')}`).toEqual([])
  })

  it('shared 中定义的每个通道都被至少一侧使用（无死通道）', () => {
    const used = new Set([...mainHandled, ...rendererInvoked, ...rendererSent, ...rendererSubscribed])
    // M→R 单向通道由主进程 webContents.send 发出，需在其他主进程文件中检索
    const otherMainSrc = ['src/main/index.ts', 'src/main/windows/capture-window.ts', 'src/main/windows/pin-window.ts', 'src/main/windows/picker-window.ts']
      .map(read)
      .join('\n')
    const sentFromMain = new Set(
      [...otherMainSrc.matchAll(/IPC\.([A-Za-z0-9_]+)/g), ...mainIpcSrc.matchAll(/IPC\.([A-Za-z0-9_]+)/g)].map(
        (m) => m[1]
      )
    )
    const unused = Object.keys(channelByKey).filter((k) => !used.has(k) && !sentFromMain.has(k))
    expect(unused, `已定义但从未使用的通道: ${unused.join(', ')}`).toEqual([])
  })
})

describe('禁止手写字符串通道名', () => {
  const rendererFiles = [
    'src/preload/index.ts',
    'src/main/ipc.ts',
    'src/main/index.ts',
    'src/main/windows/manager.ts'
  ]

  it('主进程/preload 未在 ipcMain/ipcRenderer 调用中硬编码字符串通道', () => {
    const offenders: string[] = []
    for (const f of rendererFiles) {
      const src = read(f)
      const re = /(ipcMain\.(handle|on|once)|ipcRenderer\.(invoke|send|on|once))\s*\(\s*['"`]/g
      if (re.test(src)) offenders.push(f)
    }
    expect(offenders, `存在硬编码通道名的文件: ${offenders.join(', ')}`).toEqual([])
  })
})

describe('preload 的 SnipAPI 实现完整性', () => {
  /** 从 shared/ipc.ts 的 `export interface SnipAPI { ... }` 块提取方法名 */
  function snipApiMethods(): string[] {
    const start = sharedIpcSrc.indexOf('export interface SnipAPI {')
    expect(start, '未找到 SnipAPI 接口定义').toBeGreaterThan(-1)
    const body = sharedIpcSrc.slice(start)
    const end = body.indexOf('\n}')
    const block = body.slice(0, end)
    return [...block.matchAll(/^\s{2}([a-zA-Z][A-Za-z0-9]*)\s*\(/gm)].map((m) => m[1])
  }

  /** 从 preload 的 `const api: SnipAPI = { ... }` 块提取实现的键 */
  function preloadApiKeys(): string[] {
    const start = preloadSrc.indexOf('const api: SnipAPI = {')
    expect(start, '未找到 preload 的 api 对象').toBeGreaterThan(-1)
    const block = preloadSrc.slice(start)
    return [...block.matchAll(/^\s{2}([a-zA-Z][A-Za-z0-9]*)\s*\(/gm)].map((m) => m[1])
  }

  const declared = snipApiMethods()
  const implemented = preloadApiKeys()

  it('SnipAPI 声明的方法数量合理（防止解析失效导致空跑）', () => {
    expect(declared.length).toBeGreaterThanOrEqual(20)
  })

  it('SnipAPI 声明的每个方法都在 preload 中实现', () => {
    const missing = declared.filter((m) => !implemented.includes(m))
    expect(missing, `preload 未实现: ${missing.join(', ')}`).toEqual([])
  })

  it('preload 未暴露 SnipAPI 之外的多余方法', () => {
    const extra = implemented.filter((m) => !declared.includes(m))
    expect(extra, `preload 多余暴露: ${extra.join(', ')}`).toEqual([])
  })

  it('preload 通过 contextBridge 暴露且未开启 nodeIntegration 相关逃逸', () => {
    expect(preloadSrc).toContain("contextBridge.exposeInMainWorld('snip', api)")
    expect(preloadSrc).not.toMatch(/exposeInMainWorld\(\s*['"`](require|process|electron)['"`]/)
  })
})

describe('BrowserWindow 安全基线', () => {
  const winFiles = [
    'src/main/windows/capture-window.ts',
    'src/main/windows/pin-window.ts',
    'src/main/windows/picker-window.ts',
    'src/main/windows/settings-window.ts'
  ]

  it('所有窗口均启用 contextIsolation 且禁用 nodeIntegration', () => {
    for (const f of winFiles) {
      const src = read(f)
      expect(src, `${f} 未显式设置 contextIsolation`).toMatch(/contextIsolation:\s*true/)
      expect(src, `${f} 未显式禁用 nodeIntegration`).toMatch(/nodeIntegration:\s*false/)
      expect(src, `${f} 未挂载 preload`).toMatch(/preload:\s*PRELOAD_PATH/)
    }
  })
})
