# SnipMate 迭代系统设计 · 窗口感知截图 + 贴图交互改造

> 版本：v1.1（增量设计，基于已有 v1.0 架构）
> 范围：功能 A（贴图主题色边框）/ 功能 B（捏合放大 + Esc 关闭）/ 功能 C（F1 按光标所在应用窗口自动定位截图框）
> 约束：不重新设计整体架构；不新增运行时依赖；不新增 IPC 通道；不引入原生模块（native addon）

---

## Part A · 系统设计

### 1. 实现方案概述

#### 1.1 核心技术难点

| # | 难点 | 结论 |
|---|------|------|
| D1 | 跨平台枚举「打开的应用窗口」矩形，且不引入原生模块 | mac 走 `osascript`（JXA）+ System Events；win 走 `powershell` + UIAutomation；均通过 `node:child_process.execFile` 调用，输出 JSON |
| D2 | 外部脚本耗时不可控，会拖慢 F1 响应 | 与 `desktopCapturer` 截帧**并行**执行 + `execFile` 内建 `timeout: 800ms` 硬超时；超时/失败一律返回 `[]` 回退整屏 |
| D3 | 三套坐标系（AX points / Win 物理像素 / Electron DIP）对齐 | mac 直接是 DIP；win 用 `screen.screenToDipRect()` + **坐标空间自动判定纯函数**兜底；统一换算为 display-relative DIP |
| D4 | 权限缺失（mac 辅助功能）导致每次 F1 都白等 800ms | 用 `systemPreferences.isTrustedAccessibilityClient(false)` 做**非弹窗前置门禁**，无权限直接短路返回 `[]`，并在本次运行内只提示一次 |
| D5 | 「鼠标移动 → 选区跟随」与「用户手动拖拽」的交互仲裁 | 引入 `autoFollow` 状态机；任何手动 mousedown 一次性关闭自动跟随；单击语义从「全屏」改为「确认当前自动选区」 |
| D6 | 多窗口重叠时需要给出「两窗口之间的合并区域」 | 命中测试取**所有包含光标的窗口的并集包围盒**，再裁剪到显示器边界；算法与窗口顺序无关 |
| D7 | 贴图窗是 `transparent + hasShadow:false` 且尺寸严格等于图像，**外扩 box-shadow 会被窗口边界裁掉** | 采用 `inset` 主色描边环（视觉等价、零布局风险），并把 `pin-window` 的 `hasShadow` 打开以获得系统级投影 |
| D8 | macOS 捏合手势 = `ctrlKey` 的 wheel 事件，React 合成 `onWheel` 为 passive，无法 `preventDefault` 阻止页面缩放 | 改用 `ref + addEventListener('wheel', h, { passive: false })` 原生监听；缩放请求用 rAF 合流，避免高频 IPC |

#### 1.2 框架 / 依赖选型

- **不新增任何 npm 依赖**。窗口枚举全部走 Node 内置 `node:child_process` + 操作系统自带解释器（`osascript` / `powershell.exe`）。
- macOS 侧选 **JXA（`osascript -l JavaScript`）而非 AppleScript**：可直接 `JSON.stringify` 输出，免去 AppleScript 手工拼字符串的转义地狱，解析健壮性显著更高。
- Windows 侧选 **`powershell.exe -NoProfile -NonInteractive -Command`**：`-Command` 形式的内联脚本**不受执行策略（ExecutionPolicy）约束**，从根上规避企业环境策略拦截；配合 `windowsHide: true` 避免黑窗口闪烁。
- 架构模式沿用现状：主进程 = 服务层（Service/Manager）+ 编排层（index.ts）；渲染层 = 容器组件（App）+ 展示组件（Overlay）+ **纯函数模块**（utils）。
- 测试沿用 vitest（node 环境 + `tests/stubs/electron.ts` 替身），**所有新增逻辑的可测部分一律下沉为纯函数**。

#### 1.3 分层示意

```
┌──────────────── main ────────────────┐
│ index.ts (startCapture 编排)          │
│   ├─ CaptureService.grabDisplay()    │  ┐ Promise.all 并行
│   └─ WindowDetector.listWindows()    │  ┘
│         ├─ scripts/window-scripts.ts │ (脚本字符串常量)
│         ├─ child_process.execFile    │ (副作用，超时 800ms)
│         └─ window-detect-utils.ts    │ (纯函数：解析/坐标空间/归一化)
│   └─ WindowManager.createCaptureWindows(mode, frames, ctx)
│         └─ capture-window.ts → IPC capture:init-data
└──────────────────────────────────────┘
                   │ CaptureInitData { mode, frame, windows[], cursor }
                   ▼
┌────────────── renderer ──────────────┐
│ CaptureApp.tsx  (autoFollow 状态机)   │
│   └─ selection-utils.ts (命中测试纯函数)│
│   └─ SelectionOverlay.tsx (hover 上报 / 交互仲裁)
└──────────────────────────────────────┘
```

---

### 2. 文件列表（相对 `/Users/linanan/Desktop/截图插件`）

#### 2.1 新增

| 路径 | 职责 | 关联任务 |
|------|------|---------|
| `src/main/window-detector.ts` | 窗口探测服务（副作用层）：平台分支、`execFile` 调用、超时、权限门禁、预热 | T01 |
| `src/main/window-detect-utils.ts` | 窗口探测纯函数：脚本输出解析、坐标空间判定、缩放、按显示器归一化与过滤 | T01 |
| `src/main/scripts/window-scripts.ts` | JXA / PowerShell 脚本源码字符串常量（内联，避免打包后资源路径问题） | T01 |
| `tests/window-detect-utils.test.ts` | 解析 / 坐标换算 / 过滤 / 坐标空间判定 单测 | T01 |
| `tests/window-hit-test.test.ts` | `selectionForPoint` 及几何纯函数单测 | T02 |
| `tests/capture-init-contract.test.ts` | `CaptureInitData` 契约与 `createCaptureWindows` 挂载测试（走 electron stub） | T03 |

#### 2.2 修改

| 路径 | 改动摘要 | 关联任务 |
|------|---------|---------|
| `src/shared/types.ts` | 新增 `Point`；`CaptureInitData` 增 `windows: Rect[]` / `cursor: Point \| null` | T02 |
| `src/shared/constants.ts` | 新增 `WINDOW_DETECT_*` 探测常量（T01）；新增 `PIN_PINCH_*` / `PIN_BORDER_WIDTH`（T05） | T01 / T05 |
| `src/renderer/capture/selection-utils.ts` | 新增 `containsPoint` / `unionRects` / `intersectRect` / `roundRect` / `selectionForPoint`；`defaultSelection` 标记 `@deprecated`（保留，勿删，`tests/default-selection.test.ts` 依赖） | T02 |
| `src/main/index.ts` | `startCapture` 改为：先取 display + cursor 快照 → 并行截帧与窗口枚举 → 传 ctx；新增 `maybePromptAccessibility()`；`app.whenReady` 里 `windowDetector.warmUp()` | T03 |
| `src/main/windows/manager.ts` | `createCaptureWindows(mode, frames, ctx?)` 增第三参 `CaptureWindowContext` | T03 |
| `src/main/windows/capture-window.ts` | `createCaptureWindow(frame, mode, windowId, ctx)`，组装完整 `CaptureInitData` | T03 |
| `src/renderer/capture/CaptureApp.tsx` | init 选区改为命中测试结果；新增 `autoFollow` 状态机与 rAF 节流的 hover 重算 | T04 |
| `src/renderer/capture/SelectionOverlay.tsx` | 新增 `onHoverPoint` / `onInteractionStart` / `clickBehavior` 三个 prop；`create` 拖拽记录 `prevSel` 并延迟清空 | T04 |
| `src/renderer/pin/PinApp.tsx` | 主题色 inset 边框；wheel/pinch 统一缩放（移除 opacity-on-wheel）；原生非 passive wheel 监听 + rAF 合流；Esc 关闭 | T05 |
| `src/main/windows/pin-window.ts` | `hasShadow: false → true`（系统级投影，补足被裁剪的外投影） | T05 |

#### 2.3 明确不改动

- `src/shared/ipc.ts` —— **不新增 IPC 通道**（`tests/shared-contract.test.ts` 断言通道总数 = 25）。
- `src/preload/index.ts` —— 新字段随 `CaptureInitData` 透传，preload 无需改动。
- `src/main/capture.ts`、`src/main/shortcuts.ts`、`src/main/ipc.ts`、`electron.vite.config.ts`、`tsconfig*.json`、`package.json`。
- `AppSettings` **禁止新增字段** —— `tests/shared-contract.test.ts` 的「字段齐全」用例做的是 key 全等断言，加字段会红。辅助功能提示的「只提示一次」用主进程模块级内存变量实现。

---

### 3. 数据结构与接口

#### 3.1 类图

```mermaid
classDiagram
    %% ---------- shared ----------
    class Rect {
        +number x
        +number y
        +number width
        +number height
    }
    class Point {
        +number x
        +number y
    }
    class DisplayInfo {
        +number id
        +Rect bounds
        +number scaleFactor
    }
    class CaptureFrame {
        +number displayId
        +string dataURL
        +DisplayInfo display
        +number capturedAt
    }
    class CaptureInitData {
        +CaptureMode mode
        +CaptureFrame frame
        +Rect[] windows
        +PointOrNull cursor
    }
    class CaptureWindowContext {
        +Rect[] windows
        +PointOrNull cursor
    }

    %% ---------- main : 探测 ----------
    class RawWindow {
        +string app
        +number x
        +number y
        +number w
        +number h
    }
    class NormalizeOptions {
        +number minSize
        +number maxCoverage
        +string[] excludeApps
    }
    class WindowDetectUtils {
        <<module 纯函数>>
        +parseDetectorOutput(stdout: string) RawWindow[]
        +resolveCoordSpace(raw: RawWindow[], displaysDip: Rect[], primaryScale: number) CoordSpace
        +scaleWindows(raw: RawWindow[], factor: number) RawWindow[]
        +normalizeToDisplay(globalDip: RawWindow[], displayBounds: Rect, opts?: NormalizeOptions) Rect[]
    }
    class WindowDetector {
        -number timeoutMs
        -string[] excludeApps
        -boolean warmed
        +constructor(opts?: WindowDetectorOptions)
        +hasPermission() boolean
        +listWindows(display: Display) Promise~RectArray~
        +warmUp() void
        -runMac() Promise~RawWindowArray~
        -runWin() Promise~RawWindowArray~
        -exec(cmd: string, args: string[]) Promise~string~
    }
    class WindowScripts {
        <<module 常量>>
        +MAC_LIST_WINDOWS_JXA: string
        +WIN_LIST_WINDOWS_PS: string
    }

    %% ---------- main : 编排 ----------
    class CaptureService {
        +checkPermission() PermissionState
        +grabDisplay(displayId: number) Promise~CaptureFrame~
        +grabCursorDisplay() Promise~CaptureFrame~
    }
    class WindowManager {
        +createCaptureWindows(mode: CaptureMode, frames: CaptureFrame[], ctx?: CaptureWindowContext) void
        +hasCaptureWindows() boolean
        +closeTopPin() void
    }
    class MainOrchestrator {
        <<module src/main/index.ts>>
        +startCapture(mode: CaptureMode) Promise~void~
        +ensureScreenPermission() Promise~boolean~
        +maybePromptAccessibility() void
    }

    %% ---------- renderer ----------
    class SelectionUtils {
        <<module 纯函数>>
        +clamp(v, min, max) number
        +normalize(r: Rect) Rect
        +containsPoint(r: Rect, p: Point) boolean
        +unionRects(rects: Rect[]) RectOrNull
        +intersectRect(a: Rect, b: Rect) RectOrNull
        +roundRect(r: Rect) Rect
        +selectionForPoint(point: PointOrNull, windows: Rect[], screenRect: Rect) Rect
        +defaultSelection(w, h, ratio) Rect
    }
    class CaptureApp {
        -CaptureInitData init
        -RectOrNull selection
        -boolean autoFollow
        -Phase phase
        -boolean confirmed
        +onInit(d: CaptureInitData) void
        +handleHoverPoint(p: Point) void
        +stopAutoFollow() void
        +handleConfirmed(r: Rect) void
    }
    class SelectionOverlay {
        +RectOrNull selection
        +boolean interactive
        +ClickBehavior clickBehavior
        +onHoverPoint(p: Point) void
        +onInteractionStart() void
        +onSelectionChange(r: RectOrNull) void
        +onSelectionConfirmed(r: Rect) void
    }
    class PinApp {
        -PinWindowState pin
        -PinMode mode
        -number opacity
        +handleWheelNative(e: WheelEvent) void
        +flushZoom() void
        +closeSelf() void
        +handleKeyDown(e: KeyboardEvent) void
    }

    %% ---------- 关系 ----------
    CaptureInitData *-- CaptureFrame
    CaptureInitData *-- Rect : windows
    CaptureInitData *-- Point : cursor
    CaptureFrame *-- DisplayInfo
    DisplayInfo *-- Rect : bounds
    CaptureWindowContext *-- Rect
    CaptureWindowContext *-- Point

    WindowDetector ..> WindowDetectUtils : uses
    WindowDetector ..> WindowScripts : uses
    WindowDetector ..> RawWindow : produces
    WindowDetectUtils ..> NormalizeOptions : uses
    WindowDetectUtils ..> Rect : returns

    MainOrchestrator --> CaptureService
    MainOrchestrator --> WindowDetector
    MainOrchestrator --> WindowManager
    WindowManager ..> CaptureWindowContext
    WindowManager ..> CaptureInitData : builds

    CaptureApp ..> CaptureInitData : consumes
    CaptureApp ..> SelectionUtils : uses
    CaptureApp *-- SelectionOverlay
    PinApp ..> Rect
```

#### 3.2 共享类型扩展（`src/shared/types.ts`）

```ts
/** 点（DIP） */
export interface Point {
  x: number
  y: number
}

/** 遮罩窗初始化数据（主进程推送） */
export interface CaptureInitData {
  mode: CaptureMode
  frame: CaptureFrame
  /**
   * F1 瞬间枚举到的、与本显示器相交的应用窗口矩形集合。
   * 坐标系：display-relative DIP（已减 display.bounds.{x,y} 并裁剪到显示器内）。
   * 空数组含义（渲染层不区分，一律回退整屏）：
   *   无权限 / 脚本超时 / 解析失败 / 平台不支持 / 该屏确实没有应用窗口。
   * 顺序不保证 z-order —— 消费方算法必须与顺序无关。
   */
  windows: Rect[]
  /**
   * F1 按下瞬间的光标位置，display-relative DIP。
   * null 表示主进程未取到 → 渲染层直接整屏。
   */
  cursor: Point | null
}
```

> 决策说明：**扩展 `CaptureInitData` 而非 `CaptureFrame`**。`CaptureFrame` 是「一帧图像」的值对象，且被 `IPC.CaptureFrame`（滚动截图逐帧抓取）复用，往里塞窗口列表会污染语义并让每帧都携带无用数据。窗口列表是「一次截图会话」的上下文，属于 init 数据。

#### 3.3 新增常量（`src/shared/constants.ts`）

```ts
// ---------- 窗口探测（功能 C） ----------
/** 外部脚本硬超时（ms）；超时即视为失败回退整屏 */
export const WINDOW_DETECT_TIMEOUT_MS = 800
/** 宽或高小于此值（DIP）的窗口丢弃：菜单栏图标、tooltip、输入法候选框等碎片窗 */
export const WINDOW_DETECT_MIN_SIZE = 40
/** 面积覆盖显示器比例 ≥ 此值的窗口丢弃：桌面/壁纸窗、全屏窗（避免并集被撑成整屏） */
export const WINDOW_DETECT_MAX_COVERAGE = 0.98
/** 脚本 stdout 最大缓冲（字节） */
export const WINDOW_DETECT_MAX_BUFFER = 1024 * 1024

// ---------- 贴图（功能 A / B） ----------
/** 捏合灵敏度：factor = 1 - deltaY * PIN_PINCH_STEP */
export const PIN_PINCH_STEP = 0.01
/** 单次 wheel 事件允许的最大缩放比例变化（防止 deltaY 异常值导致跳变） */
export const PIN_PINCH_MAX_STEP = 0.25
/** 贴图主题色描边环宽度（DIP） */
export const PIN_BORDER_WIDTH = 2
```

> ⚠️ **不要**把颜色字符串加进 `TOKENS`：`tests/shared-contract.test.ts` 会遍历 `TOKENS` 的所有 string 值断言必须是 6 位 HEX。贴图边框直接复用已有的 `TOKENS.primary`。

#### 3.4 主进程 · 窗口探测纯函数（`src/main/window-detect-utils.ts`）

本文件**不得**引入 `electron` 或 `node:child_process`（保证 vitest node 环境可直接 import）。

```ts
import type { Rect } from '../shared/types'

/** 探测脚本统一输出条目（mac / win 共用），坐标为脚本原生坐标系 */
export interface RawWindow {
  /** 应用 / 进程名，用于排除自身窗口 */
  app: string
  x: number
  y: number
  w: number
  h: number
}

export type CoordSpace = 'dip' | 'physical'

export interface NormalizeOptions {
  /** 默认 WINDOW_DETECT_MIN_SIZE */
  minSize?: number
  /** 默认 WINDOW_DETECT_MAX_COVERAGE */
  maxCoverage?: number
  /** 排除的应用名（大小写不敏感、去空格后全等匹配） */
  excludeApps?: string[]
}

/**
 * 解析脚本 stdout。契约：stdout 为紧凑 JSON 数组，元素形如
 * {"app":"Safari","x":0,"y":25,"w":1440,"h":875}
 * 任何非法输入（空串 / 非 JSON / 非数组 / 元素字段缺失或非有限数）→ 返回 []（不抛异常）。
 * 允许 stdout 前后有空白与 JXA/PS 的多余换行。
 */
export function parseDetectorOutput(stdout: string): RawWindow[]

/**
 * 判定脚本返回值处于哪个坐标空间（仅 Windows 需要；mac 恒为 'dip'）。
 * 做法：分别按 raw 与 raw/primaryScale 两种解释，计算「与虚拟桌面 DIP 并集的相交面积占比」，取高者。
 * raw 为空数组时返回 'dip'。primaryScale <= 1 时直接返回 'dip'（无歧义）。
 */
export function resolveCoordSpace(
  raw: RawWindow[],
  displaysDip: Rect[],
  primaryScale: number
): CoordSpace

/** 整体缩放（用于 physical → dip 的简易换算路径），保留 app 字段 */
export function scaleWindows(raw: RawWindow[], factor: number): RawWindow[]

/**
 * 全局 DIP 窗口列表 → 目标显示器的 display-relative DIP 矩形列表。
 * 流水线（顺序固定，便于单测逐段验证）：
 *   1. 过滤 excludeApps（自身进程窗口）
 *   2. 过滤非有限数 / 宽高 <= 0
 *   3. 与 displayBounds 求交，无交集丢弃
 *   4. 平移到 display-relative：x -= displayBounds.x, y -= displayBounds.y
 *   5. 过滤 width < minSize || height < minSize
 *   6. 过滤 (width*height) / (displayBounds.width*displayBounds.height) >= maxCoverage
 *   7. roundRect 取整 + 按 (x,y,w,h) 去重
 * 返回顺序 = 输入顺序（稳定），但调用方不得依赖顺序语义。
 */
export function normalizeToDisplay(
  globalDip: RawWindow[],
  displayBounds: Rect,
  opts?: NormalizeOptions
): Rect[]
```

#### 3.5 主进程 · 窗口探测服务（`src/main/window-detector.ts`）

```ts
import type { Display } from 'electron'
import type { Rect } from '../shared/types'

export interface WindowDetectorOptions {
  /** 默认 WINDOW_DETECT_TIMEOUT_MS */
  timeoutMs?: number
  /** 默认 [app.getName(), 'Electron', 'SnipMate'] */
  excludeApps?: string[]
}

export class WindowDetector {
  constructor(opts?: WindowDetectorOptions)

  /**
   * 探测前置门禁（同步、无副作用、不弹窗）：
   *  - darwin: systemPreferences.isTrustedAccessibilityClient(false)
   *  - win32:  true
   *  - 其他:   false
   * 无权限时 listWindows 直接短路返回 []，不浪费 800ms。
   */
  hasPermission(): boolean

  /**
   * 枚举与 display 相交的应用窗口。
   * 返回 display-relative DIP 矩形数组；**任何异常路径（无权限/超时/非零退出/解析失败/平台不支持）
   * 一律返回 []，绝不 reject、绝不抛出** —— 调用方无需 try/catch。
   */
  listWindows(display: Display): Promise<Rect[]>

  /**
   * 预热：app ready 后 fire-and-forget 调用一次，吃掉解释器冷启动 / UIAutomation 程序集加载开销。
   * 内部有 warmed 标记，重复调用无副作用；失败静默。
   */
  warmUp(): void
}
```

**`listWindows` 内部流水线：**

```
1. if (!hasPermission()) return []
2. platform 分支：
     darwin → exec('osascript', ['-l','JavaScript','-e', MAC_LIST_WINDOWS_JXA])
     win32  → exec('powershell.exe', ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-Command', WIN_LIST_WINDOWS_PS])
     其他   → return []
   execFile options: { timeout, killSignal:'SIGKILL', maxBuffer, windowsHide:true,
                       env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined } }
3. raw = parseDetectorOutput(stdout)                       // 纯函数
4. 坐标空间归一 → globalDip:
     darwin: globalDip = raw                                // AX points ≡ Electron DIP
     win32 : space = resolveCoordSpace(raw, allDisplayBounds, primaryScale)
             space === 'dip' ? raw
                             : raw.map(r => screen.screenToDipRect(null, r))  // Windows-only API
5. rects = normalizeToDisplay(globalDip, display.bounds, { excludeApps })   // 纯函数
6. return rects
```

**脚本输出契约（`src/main/scripts/window-scripts.ts`）**

两个平台的脚本必须输出**同一种**紧凑 JSON：

```json
[{"app":"Safari","x":0,"y":25,"w":1440,"h":875},{"app":"Code","x":200,"y":100,"w":900,"h":700}]
```

- `MAC_LIST_WINDOWS_JXA`：JXA 脚本。`Application('System Events')` → 遍历 `processes.whose({visible:true})` → 每个 process 的 `windows()` 取 `position()` / `size()`，`app` 用 `process.name()`。整体包在 try/catch 中，异常时输出 `[]`。**必须以 `JSON.stringify(list)` 作为脚本最后一个表达式**（osascript 会打印最后表达式的值）。
- `WIN_LIST_WINDOWS_PS`：PowerShell 脚本。`Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes` → `[System.Windows.Automation.AutomationElement]::RootElement.FindAll(Children, TrueCondition)` → 取 `.Current.BoundingRectangle`（X/Y/Width/Height）与 `.Current.Name`/进程名 → `ConvertTo-Json -Compress -Depth 3`。**注意单元素时 `ConvertTo-Json` 会输出对象而非数组**，脚本内必须用 `@(...)` 强制数组包裹；`parseDetectorOutput` 也要容忍「顶层是单对象」的情况。

#### 3.6 渲染层 · 选区纯函数扩展（`src/renderer/capture/selection-utils.ts`）

```ts
import type { Point, Rect } from '@shared/types'

/** 点是否落在矩形内（含边界） */
export function containsPoint(r: Rect, p: Point): boolean

/** 多矩形并集包围盒；空数组返回 null */
export function unionRects(rects: Rect[]): Rect | null

/** 两矩形求交；无交集（含仅相切）返回 null */
export function intersectRect(a: Rect, b: Rect): Rect | null

/** 四个分量取整（避免半像素导致 canvas 采样模糊） */
export function roundRect(r: Rect): Rect

/**
 * 命中测试 + 选区计算（功能 C 的核心纯函数）。
 * screenRect 为当前显示器的 display-relative 全屏矩形 {x:0,y:0,width:W,height:H}。
 *
 * 规则（顺序即优先级）：
 *   1. point 为 null            → screenRect（整屏）
 *   2. windows 中无一命中 point → screenRect（整屏）        ← 「没有打开的应用窗口」场景
 *   3. 命中 1 个                → 该窗口矩形
 *   4. 命中 N>1 个（重叠区）     → 这 N 个的并集包围盒       ← 「两窗口之间的合并区域」需求
 *   最后统一：与 screenRect 求交裁剪 → roundRect →
 *            宽或高 < MIN_SELECTION_SIZE 时退回 screenRect
 *
 * 不变量：结果恒非 null；恒落在 screenRect 内；与 windows 数组顺序无关（幂等、可交换）。
 */
export function selectionForPoint(
  point: Point | null,
  windows: Rect[],
  screenRect: Rect
): Rect

/** @deprecated 功能 C 后不再用于初始选区；保留仅为兼容 tests/default-selection.test.ts */
export function defaultSelection(screenWidth: number, screenHeight: number, ratio?: number): Rect
```

#### 3.7 渲染层 · `SelectionOverlay` 接口扩展

```ts
export type ClickBehavior = 'fullscreen' | 'confirm-current'

export interface SelectionOverlayProps {
  // …… 现有 props 不变 ……

  /**
   * 非拖拽状态下鼠标在遮罩上移动时回调（窗口内 DIP）。
   * 仅在父层 autoFollow=true 时传入；父层负责 rAF 节流后重算选区。
   */
  onHoverPoint?: (p: Point) => void

  /**
   * 用户开始任何手动交互（create / move / resize 的 mousedown）时触发一次。
   * 父层据此永久关闭 autoFollow（尊重手动）。
   */
  onInteractionStart?: () => void

  /**
   * 「按下即抬起、位移 < MIN_SELECTION_SIZE」的单击语义：
   *  - 'fullscreen'（默认，兼容旧行为）：选中整屏并确认
   *  - 'confirm-current'：保留按下前的选区并确认它 ← autoFollow 期间必须用这个，
   *    否则一次单击会把自动定位到的窗口区域冲成整屏
   */
  clickBehavior?: ClickBehavior
}
```

**内部实现要点（给工程师）：**
1. `DragState` 的 `create` 分支增加 `prevSel: Rect | null`（记录 mousedown 前的选区）。
2. `startCreate` **不再无条件** `onSelectionChange(null)`；当 `clickBehavior === 'confirm-current'` 时保留原选区，等 `mousemove` 真正产生有效尺寸后再由 create 分支覆盖。
3. `onUp` 中 create 分支的「无效选区」兜底：
   - `clickBehavior === 'fullscreen'` → 维持现状（整屏 + 确认）
   - `clickBehavior === 'confirm-current'` → `onSelectionChange(d.prevSel)`（若为 null 才退整屏）+ `onSelectionConfirmed(...)`
4. `onHoverPoint` 挂在遮罩根 div 的 `onMouseMove`，且 `drag !== null` 时不触发。工具条 / 标注画布是根 div 的**兄弟节点**，鼠标移到其上不会冒泡进遮罩，天然不干扰。

#### 3.8 渲染层 · `CaptureApp` 状态机

新增状态：`const [autoFollow, setAutoFollow] = useState(false)`，另配 `autoFollowRef` 供事件回调读取最新值。

| 事件 | autoFollow 变化 | selection 变化 |
|------|----------------|---------------|
| 收到 `capture:init-data` | `true` | `selectionForPoint(init.cursor, init.windows, screenRect)` |
| `onHoverPoint(p)`（rAF 节流） | 不变 | `autoFollow` 为 true 时 → `selectionForPoint(p, …)` |
| `onInteractionStart()` | `false` | 不变 |
| `activeTool !== null` 或 `shapes.length > 0` | `false` | 不变 |
| `Enter` 确认 / 出口动作 | `false` | 不变 |
| `onSelectionConfirmed` | `false` | 不变 |

普通 `region` 和 `scroll` 都先进入 `select` 阶段：F1 后先自动跟随光标下窗口，Enter / 单击 / 双击确认后才进入标注或抓帧。

`screenRect` 记忆化：`useMemo(() => ({ x:0, y:0, width: screenW, height: screenH }), [screenW, screenH])`。

`windows` 直接用 `init.windows`（主进程已完成裁剪与归一，渲染层零换算）。

#### 3.9 渲染层 · `PinApp` 改动接口

```ts
// A. 主题色边框（替换现有 outline）
//    ⚠️ 贴图窗 transparent + 尺寸严格等于图像 → 外扩 box-shadow 会被窗口边界裁掉，
//       故必须用 inset；外投影交由 pin-window.ts 的 hasShadow:true（系统级）提供。
style={{
  boxShadow: [
    `inset 0 0 0 ${PIN_BORDER_WIDTH}px ${TOKENS.primary}`,
    'inset 0 0 0 3px rgba(255,255,255,0.55)'
  ].join(', '),
  // outline / outlineOffset 删除
}}

// B1. 缩放：plain wheel 与 pinch(ctrlKey) 统一走 scale，opacity-on-wheel 移除
//     必须用原生非 passive 监听，否则 ctrl+wheel 无法 preventDefault（会触发页面缩放）
useEffect(() => {
  const el = rootRef.current
  const onWheel = (e: WheelEvent) => { /* 见下 */ }
  el.addEventListener('wheel', onWheel, { passive: false })
  return () => el.removeEventListener('wheel', onWheel)
}, [...])

//     factor 计算：
//       pinch (e.ctrlKey || e.metaKey):
//         raw = 1 - e.deltaY * PIN_PINCH_STEP
//         factor = clamp(raw, 1 - PIN_PINCH_MAX_STEP, 1 + PIN_PINCH_MAX_STEP)
//       plain wheel:
//         factor = e.deltaY < 0 ? 1 + PIN_ZOOM_STEP : 1 - PIN_ZOOM_STEP
//     高频合流：把目标尺寸累积到 pendingSizeRef，一帧 flush 一次 updatePin

// B2. Esc 关闭（仅当前贴图窗聚焦时生效 —— renderer keydown 天然只在聚焦时触发）
useEffect(() => {
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== 'Escape') return
    e.preventDefault()
    if (mode === 'annotate') cancelAnnotate()   // 标注态先退标注，避免误删未保存标注
    else closeSelf()
  }
  window.addEventListener('keydown', onKey)
  return () => window.removeEventListener('keydown', onKey)
}, [mode, cancelAnnotate, closeSelf])
```

`opacity` 状态、悬停控制条上的透明度滑杆、`IPC.PinUpdate` 的 `opacity` 字段**全部保留**（那是显式控件，不是手势）；仅删除 wheel 分支里的 opacity 逻辑。默认值维持 `1`。

---

### 4. 程序调用流程

#### 4.1 主流程时序图（F1 → 窗口枚举 → init → 动态命中 → 确认）

```mermaid
sequenceDiagram
    actor U as 用户
    participant SM as ShortcutManager
    participant MO as main/index.startCapture
    participant SC as electron.screen
    participant CS as CaptureService
    participant WD as WindowDetector
    participant OS as osascript / powershell
    participant WU as window-detect-utils
    participant WM as WindowManager
    participant CW as capture-window
    participant CA as CaptureApp
    participant SU as selection-utils
    participant OV as SelectionOverlay

    U->>SM: 按下 F1
    SM->>MO: startCapture('region')
    MO->>WM: hasCaptureWindows()
    WM-->>MO: false（已开则直接 return）
    MO->>MO: await ensureScreenPermission()

    Note over MO,SC: F1 瞬间快照，后续 await 期间光标移动不影响
    MO->>SC: getCursorScreenPoint()
    SC-->>MO: cursorGlobal
    MO->>SC: getDisplayNearestPoint(cursorGlobal)
    SC-->>MO: display

    par 并行执行（窗口枚举耗时被截帧耗时吸收）
        MO->>CS: grabDisplay(display.id)
        CS-->>MO: CaptureFrame
    and
        MO->>WD: listWindows(display)
        WD->>WD: hasPermission()
        alt 无权限 / 平台非 mac / win
            WD-->>MO: []
        else 有权限
            WD->>OS: execFile(脚本, timeout=800ms, windowsHide)
            alt 超时 / 非零退出 / stderr 异常
                OS-->>WD: error
                WD-->>MO: []
            else 正常
                OS-->>WD: JSON stdout
                WD->>WU: parseDetectorOutput(stdout)
                WU-->>WD: RawWindow[]
                opt win32
                    WD->>WU: resolveCoordSpace(raw, displaysDip, primaryScale)
                    WU-->>WD: dip 或 physical
                    WD->>SC: screenToDipRect(null, r) （physical 时逐个换算）
                end
                WD->>WU: normalizeToDisplay(globalDip, display.bounds, {excludeApps})
                WU-->>WD: Rect[]（display-relative DIP，已裁剪/过滤/去重）
                WD-->>MO: Rect[]
            end
        end
    end

    MO->>MO: cursorRel = cursorGlobal - display.bounds
    MO->>MO: maybePromptAccessibility()（mac 且无权限，本次运行仅一次，不阻塞）
    MO->>WM: createCaptureWindows('region', [frame], {windows, cursor: cursorRel})
    WM->>CW: createCaptureWindow(frame, mode, windowId, ctx)
    CW->>CW: did-finish-load
    CW-->>CA: IPC capture:init-data { mode, frame, windows, cursor }

    CA->>SU: selectionForPoint(cursor, windows, screenRect)
    SU-->>CA: Rect（命中窗口 / 并集包围盒 / 整屏）
    CA->>CA: setSelection(rect); setAutoFollow(true)
    CA->>CA: region/scroll → select + autoFollow=true
    CA->>OV: render(selection, clickBehavior='confirm-current', onHoverPoint, onInteractionStart)

    loop 自动跟随（autoFollow === true 且未拖拽）
        U->>OV: mousemove
        OV-->>CA: onHoverPoint(p)
        CA->>CA: rAF 节流合流
        CA->>SU: selectionForPoint(p, windows, screenRect)
        SU-->>CA: Rect
        CA->>CA: setSelection(rect)
    end

    alt 单击确认自动区域
        U->>OV: mousedown
        OV-->>CA: onInteractionStart() → setAutoFollow(false)
        U->>OV: mouseup（位移 < MIN_SELECTION_SIZE）
        OV->>OV: clickBehavior='confirm-current' → 恢复 prevSel
        OV-->>CA: onSelectionConfirmed(prevSel)
    else 手动拖拽自定义选区
        U->>OV: mousedown + 拖拽 + mouseup
        OV-->>CA: onInteractionStart() → setAutoFollow(false)
        OV-->>CA: onSelectionChange(r) …… onSelectionConfirmed(r)
    end

    CA->>CA: region → 标注态；scroll → 抓帧态
```

#### 4.2 贴图交互时序图（功能 A / B）

```mermaid
sequenceDiagram
    actor U as 用户
    participant PW as pin-window(main)
    participant PA as PinApp(renderer)
    participant IPC as IPC pin:update
    participant WM as WindowManager

    PW->>PA: pin:init（hasShadow:true 已在窗口层开启系统投影）
    PA->>PA: render 容器 boxShadow = inset 主色环 + inset 白高光

    U->>PA: 触控板捏合（wheel + ctrlKey）
    PA->>PA: 原生 wheel(passive:false) → preventDefault()
    PA->>PA: factor = clamp(1 - deltaY*PIN_PINCH_STEP, ±PIN_PINCH_MAX_STEP)
    PA->>PA: pendingSize 累积 → requestAnimationFrame 合流
    PA->>IPC: updatePin(windowId, { size })
    IPC->>WM: setBounds（保持左上角与宽高比）

    U->>PA: 普通滚轮
    PA->>IPC: updatePin(windowId, { size: ±PIN_ZOOM_STEP })
    Note over PA: opacity 分支已移除；透明度仅由悬停滑杆显式控制

    U->>PA: 点击贴图使其聚焦，按 Esc
    alt mode === 'annotate'
        PA->>PA: cancelAnnotate()（保护未保存标注）
    else mode === 'view'
        PA->>IPC: closePin(windowId)
        IPC->>WM: 窗口 destroy + pinStates 清理 + 托盘菜单刷新
    end
```

---

### 5. 待明确事项 / 风险

| # | 事项 | 影响 | 当前决策 / 缓解 | 需要拍板？ |
|---|------|------|----------------|-----------|
| R1 | **mac 辅助功能权限 UX**：与屏幕录制是两套独立权限，用户大概率未授权 | 未授权时功能 C 退化为「整屏」，与旧行为相比只是没了 75% 预选 | `isTrustedAccessibilityClient(false)` 非弹窗探测 → 无权限直接短路（0ms 开销）；主进程模块级 `accessibilityPrompted` 标记，本次运行仅在首次 F1 时弹一次引导（`x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility`），**不阻塞截图流程** | 是：是否要弹？还是只在设置页放一个入口？（禁止加 AppSettings 字段） |
| R2 | **osascript 首次调用耗时**：System Events 枚举全部可见进程窗口，冷启动实测可达 1s+ | 超过 800ms 超时 → 首次 F1 必然回退整屏 | ①`warmUp()` 在 app ready 后预热一次；②与截帧并行，摊掉 200~300ms；③超时值定为常量便于调优。若实测仍不达标，备选方案：改用 `CGWindowListCopyWindowInfo` —— 但那需要原生模块，违反项目原则 | 是：若首次仍超时，接受「首次整屏、后续精准」还是提高超时到 1500ms？ |
| R3 | **Windows PowerShell 冷启动 + UIAutomation 程序集加载** | 同 R2 | `-NoProfile -NonInteractive` 跳过 profile 加载；`warmUp()` 预热；`-Command` 内联规避 ExecutionPolicy。若 UIAutomation 太慢，备选：`Add-Type -MemberDefinition` P/Invoke `EnumWindows`（更快但每次进程都要现编译 C#，反而更慢）→ 结论仍选 UIAutomation | 否（先按 UIAutomation 实现并实测） |
| R4 | **Windows DPI 坐标空间**：UIAutomation 返回物理像素，但 DPI-unaware 的 PowerShell 宿主可能返回被虚拟化的逻辑像素 | 高分屏下选区错位 | `resolveCoordSpace()` 自动判定（按与虚拟桌面的相交面积打分）+ `screen.screenToDipRect()` 精确换算；两种解释都对不上时 `normalizeToDisplay` 会全部过滤掉 → 自然回退整屏（安全失败） | 否 |
| R5 | **mac AX 坐标系与 Electron 一致性**：AX `position` 以主显示器左上角为原点、y 向下，与 Electron DIP 一致；但副屏在主屏**上方/左方**时会出现负坐标 | 负坐标窗口被误过滤 | `normalizeToDisplay` 全程用有符号运算，不做 `Math.max(0,…)` 早裁剪，只在平移后与 `{0,0,W,H}` 求交 —— 天然支持负坐标 | 否 |
| R6 | **并集策略争议**：光标同时落在「小对话框 + 其下大窗口」时，并集 = 大窗口，用户可能期望小对话框 | 少数场景不符直觉 | 按需求原文实现「并集」；用 `WINDOW_DETECT_MAX_COVERAGE` 先剔除近全屏窗，缓解最坏情况。若后续要改「取最小命中窗」，只需改 `selectionForPoint` 一个纯函数 + 单测 | 是：先按并集上线，收集反馈 |
| R7 | **贴图外投影被窗口边界裁剪** | 「浮起感」弱于预期 | inset 主色环（必做）+ `pin-window.ts` 的 `hasShadow: true`（系统级投影，做完需在 mac/win 双端目视验收）。**已否决**「窗口四周留透明 padding」方案：会连带改 `computeBounds` / `displayScale()` / `AnnotationCanvas` 偏移 / `exportComposite` 区域，回归面过大 | 是：`hasShadow:true` 是否接受（win 上可能与圆角叠加出现直角阴影） |
| R8 | **overlay mousemove 覆盖范围**：遮罩窗全屏覆盖单显示器且 `alwaysOnTop('screen-saver')` + `focus()`，理论上整屏 mousemove 都能收到 | 若某些平台/场景收不到，动态跟随失效 | 已确认 `scroll` 阶段才会 `setIgnoreMouseEvents(true)`；`select`/`annotate` 阶段不穿透。需要在 mac 全屏 App（Space）上做一次实机验证 | 否（验收项） |
| R9 | **`defaultSelection` 变为死代码** | 代码整洁度 | 保留并标 `@deprecated`（`tests/default-selection.test.ts` 7 个用例依赖它，删了要连带改测试）| 否 |
| R10 | **透明度滑杆去留**：需求说「不再支持改变亮度」，指的是手势 | —— | 保留悬停控制条的滑杆（显式控件），仅移除 wheel 手势分支 | 是：是否连滑杆一起去掉？ |

---

## Part B · 任务分解

### 6. 依赖包列表

**新增依赖：无（0 个）。**

| 能力 | 来源 | 说明 |
|------|------|------|
| 子进程调用 | `node:child_process`（Node 内置） | `execFile` 自带 `timeout` / `maxBuffer` / `windowsHide`，无需手写定时器 |
| macOS 窗口枚举 | 系统自带 `/usr/bin/osascript`（JXA + System Events） | 需辅助功能权限 |
| Windows 窗口枚举 | 系统自带 `powershell.exe`（UIAutomationClient / UIAutomationTypes） | Windows 自带程序集，无需安装 |
| DPI 换算 | `electron.screen.screenToDipRect()` | Windows-only API，Electron 30 已有 |
| 权限探测 | `electron.systemPreferences.isTrustedAccessibilityClient()` | macOS-only |

> 环境铁律提醒：所有 `pnpm` / `node` 命令必须以 `NODE_OPTIONS=` 前缀执行，例如
> `NODE_OPTIONS= pnpm test`、`NODE_OPTIONS= pnpm typecheck`、`NODE_OPTIONS= pnpm dev`。

---

### 7. 任务列表（按实现顺序）

#### T01 · 主进程窗口探测模块（mac JXA + win PowerShell + 超时回退）

- **优先级**：P0
- **依赖**：无（可与 T02、T05 并行）
- **源文件**：
  - 新增 `src/main/window-detect-utils.ts`
  - 新增 `src/main/window-detector.ts`
  - 新增 `src/main/scripts/window-scripts.ts`
  - 修改 `src/shared/constants.ts`（追加 `WINDOW_DETECT_*` 四个常量）
  - 新增 `tests/window-detect-utils.test.ts`
- **交付内容**：
  1. `window-detect-utils.ts` 四个纯函数（§3.4），**不得 import electron / node:child_process**。
  2. `window-scripts.ts` 两段脚本字符串，输出严格遵循 §3.5 的 JSON 契约；脚本内部自带 try/catch，异常输出 `[]`。
  3. `window-detector.ts`：平台分支、`hasPermission()` 门禁、`execFile` 超时、`warmUp()`；**`listWindows` 永不 reject**。
  4. 单测覆盖：合法 JSON / 空串 / 非 JSON / 顶层单对象 / 字段缺失 / NaN / 负坐标窗口 / 跨屏窗口裁剪 / 小于 minSize 过滤 / 近全屏过滤 / excludeApps 过滤 / 去重 / `resolveCoordSpace` 的 dip 与 physical 两种输入。
- **验收**：`NODE_OPTIONS= pnpm test` 全绿；`NODE_OPTIONS= pnpm typecheck` 无错。

#### T02 · 共享类型扩展 + 渲染层选区命中测试纯函数

- **优先级**：P0
- **依赖**：无（可与 T01、T05 并行）
- **源文件**：
  - 修改 `src/shared/types.ts`（新增 `Point`；`CaptureInitData` 增 `windows` / `cursor`）
  - 修改 `src/renderer/capture/selection-utils.ts`（新增 5 个纯函数，`defaultSelection` 标 `@deprecated`）
  - 新增 `tests/window-hit-test.test.ts`
- **交付内容**：
  1. 类型按 §3.2 定义，注释写清 `windows` 空数组语义与坐标系。
  2. `selectionForPoint` 严格按 §3.6 的 5 条规则实现。
  3. 单测覆盖：cursor 为 null / 无窗口 / 单窗口命中 / 边界点命中 / 多窗口重叠取并集 / 并集超出屏幕被裁剪 / 命中结果过小退整屏 / **顺序无关性（打乱 windows 数组结果不变）** / 整数不变量。
- **注意**：`CaptureInitData` 加必填字段后，`src/main/windows/capture-window.ts` 会立即类型报错——这是预期的，由 T03 修复。若想让 T02 独立可编译，可先在 capture-window 里临时填 `windows: [], cursor: null`。

#### T03 · 主进程接线：枚举窗口并挂载到 init 数据

- **优先级**：P0
- **依赖**：T01、T02
- **源文件**：
  - 修改 `src/main/index.ts`（`startCapture` 重写、`maybePromptAccessibility()`、`whenReady` 里 `warmUp()`）
  - 修改 `src/main/windows/manager.ts`（`createCaptureWindows` 增第三参）
  - 修改 `src/main/windows/capture-window.ts`（`createCaptureWindow` 增第四参，组装 `CaptureInitData`）
  - 新增 `tests/capture-init-contract.test.ts`
- **交付内容**：
  1. `startCapture` 新流程（§4.1）：**先同步快照 cursor 与 display**，再 `Promise.all([grabDisplay, listWindows])`。截帧失败仍走原有 Notification 分支；窗口枚举失败静默降级。
  2. `CaptureWindowContext` 类型（可放 `src/shared/types.ts` 或 manager 内导出），`createCaptureWindows` 第三参可选、默认 `{ windows: [], cursor: null }`（保护 `tests/window-manager-pins.test.ts` 等既有调用）。
  3. `maybePromptAccessibility()`：模块级 `let accessibilityPrompted = false`，**禁止写入 AppSettings**。
  4. 单测：用 `tests/stubs/electron.ts` 的 `BrowserWindow` 替身断言 `webContents.sent` 中 `capture:init-data` 的 payload 含正确的 `windows` / `cursor`。
- **注意**：`grabCursorDisplay()` 不再被 `startCapture` 调用（保留方法不删）；`tests/shared-contract.test.ts` 的「通道数量 = 25」必须仍为 25。

#### T04 · 渲染层动态命中 + 动态跟随

- **优先级**：P0
- **依赖**：T02（强）、T03（联调）
- **源文件**：
  - 修改 `src/renderer/capture/SelectionOverlay.tsx`（3 个新 prop + `prevSel` 逻辑，§3.7）
  - 修改 `src/renderer/capture/CaptureApp.tsx`（`autoFollow` 状态机 + rAF 节流 hover，§3.8）
- **交付内容**：
  1. 初始选区来自 `selectionForPoint(init.cursor, init.windows, screenRect)`，`defaultSelection` 调用点移除。
  2. `autoFollow` 生命周期严格按 §3.8 表格；`onHoverPoint` 必须 rAF 节流（每帧最多一次 setState）。
  3. `clickBehavior='confirm-current'`：autoFollow 期间单击 = 确认当前自动选区，**不得**冲成整屏。autoFollow 关闭后恢复 `'fullscreen'` 旧语义。
  4. region 和 scroll 都先显示自动跟随选区，确认后才进入后续阶段。
  5. 首次进入提示文案更新，例如：`移动鼠标自动识别窗口 · 单击确认 · 拖拽自定义 · Esc 取消`。
- **验收（手动）**：单屏无窗口 → 整屏；光标在单个窗口内 → 贴合该窗口；光标在两窗口重叠区 → 合并包围盒；移动鼠标选区跟随；开始拖拽后不再跟随；副屏按 F1 → 遮罩与识别都在副屏。

#### T05 · 贴图窗三项改造（主题色边框 + 捏合放大 + Esc 关闭）

- **优先级**：P1
- **依赖**：无（完全独立，可最先做或并行）
- **源文件**：
  - 修改 `src/renderer/pin/PinApp.tsx`
  - 修改 `src/main/windows/pin-window.ts`（`hasShadow: true`）
  - 修改 `src/shared/constants.ts`（追加 `PIN_PINCH_STEP` / `PIN_PINCH_MAX_STEP` / `PIN_BORDER_WIDTH`）
- **交付内容**：
  1. **功能 A**：容器 `boxShadow` 换成 inset 主色环 + inset 白高光，删除 `outline` / `outlineOffset`；`pin-window.ts` 开 `hasShadow`。
  2. **功能 B-1**：`onWheel` 合成事件改为 `ref + addEventListener('wheel', h, { passive: false })`；ctrl/meta wheel 与 plain wheel 统一走 `size` 缩放；`preventDefault()` 阻止页面缩放；rAF 合流后再 `updatePin`。**删除 wheel 中的 opacity 分支**（`PIN_OPACITY_MIN/MAX` 常量与滑杆保留，`shared-contract` 测试依赖这两个常量存在）。
  3. **功能 B-2**：`window` keydown 监听 Esc；`view` 模式 → `closeSelf()`，`annotate` 模式 → `cancelAnnotate()`。
  4. 缩放下限沿用 `MIN_PIN_SIZE = 40`，锁定宽高比逻辑不变。
- **验收（手动）**：贴图四周可见主色环且与桌面明显区分；触控板捏合平滑放大缩小、不触发页面缩放、不再改变透明度；普通滚轮仍按 10% 步进；点击贴图后按 Esc 立即关闭该张、其他贴图不受影响；标注态按 Esc 只退出标注。
- **回归**：F4（closeTopPin）、双击关闭、右键菜单、再标注、悬停滑杆调透明度均需复测。

---

### 8. 共享知识（跨文件硬约定）

1. **坐标系三段式**：
   - **全局 DIP**：`display.bounds` 所在的虚拟桌面坐标，原点 = 主显示器左上角，y 向下。mac AX `position` 与之等价；Windows 需经 `screen.screenToDipRect()` 换算。
   - **display-relative DIP**：`globalDip - display.bounds.{x,y}`，即遮罩窗窗口内坐标。**跨进程传给渲染层的 `windows` 与 `cursor` 一律是这个坐标系**，渲染层零换算。
   - **物理像素**：仅图像数据使用，= DIP × `scaleFactor`。
2. **`CaptureInitData.windows === []` 的唯一语义**：「没有可用的窗口信息」。渲染层**不得**区分具体原因（无权限 / 超时 / 解析失败 / 真的没窗口），一律回退整屏。
3. **`windows` 数组顺序无语义**（不保证 z-order），所有消费算法必须与顺序无关。
4. **`WindowDetector.listWindows()` 永不 reject、永不抛出**，异常路径统一返回 `[]`。调用方不写 `try/catch`。
5. **禁止新增 IPC 通道**：`tests/shared-contract.test.ts` 断言 `Object.entries(IPC).length === 25`。所有新数据走已有 `capture:init-data` 的类型扩展。
6. **禁止给 `AppSettings` 加字段**：同一测试文件的「字段齐全」用例是 key 全等断言。需要持久化的新开关请先与 team-lead 确认（要同步改测试）。
7. **禁止往 `TOKENS` 加非 HEX 字符串**：`shared-contract` 会遍历断言所有 string 值匹配 `/^#[0-9A-Fa-f]{6}$/`。
8. **纯函数下沉原则**：任何涉及几何 / 解析 / 换算的逻辑一律放进 `*-utils.ts`，不 import `electron`、不 import `node:*`，保证 vitest node 环境可直接 import 并单测。
9. **子进程调用统一姿势**：`execFile` + `{ timeout, killSignal:'SIGKILL', maxBuffer: WINDOW_DETECT_MAX_BUFFER, windowsHide: true }`；忽略 stderr；只信 stdout。
10. **Rect 单位恒为 DIP、恒为整数**（经 `roundRect`）；宽高恒 > 0（`normalize` / `intersectRect` 保证）。
11. **环境铁律**：所有 node/pnpm 命令前缀 `NODE_OPTIONS=`；包管理器只用 pnpm。
12. **`src/shared/constants.ts` 在 T01 与 T05 都会被修改** —— 两个任务并行时注意合并冲突，建议各自只在文件末尾按注释分区追加。

---

### 9. 任务依赖图

```mermaid
graph TD
    T01["T01 主进程窗口探测模块<br/>window-detector / detect-utils / scripts<br/>P0"]
    T02["T02 共享类型扩展 +<br/>selection-utils 命中测试纯函数<br/>P0"]
    T03["T03 主进程接线<br/>startCapture / manager / capture-window<br/>P0"]
    T04["T04 渲染层动态命中 + 动态跟随<br/>CaptureApp / SelectionOverlay<br/>P0"]
    T05["T05 贴图三项改造<br/>PinApp / pin-window / constants<br/>P1"]

    T01 --> T03
    T02 --> T03
    T02 --> T04
    T03 -.联调.-> T04

    style T01 fill:#5BC8B5,color:#fff
    style T02 fill:#5BC8B5,color:#fff
    style T03 fill:#7AA2F7,color:#fff
    style T04 fill:#7AA2F7,color:#fff
    style T05 fill:#F6C177,color:#2D3748
```

**并行建议**：`T01 ∥ T02 ∥ T05` 三条线可同时开工 → `T03` → `T04` → 整体联调。
**最短关键路径**：T02 → T03 → T04。

---

### 10. 与 team-lead 原始任务编号的映射

| 原编号 | 本设计 | 说明 |
|--------|--------|------|
| T01 主进程 window-detector | **T01** | 一致 |
| T02 类型扩展 + selection-utils 纯函数 | **T02** | 一致 |
| T03 startCapture 接线 | **T03** | 一致 |
| T04 渲染层动态命中 | **T04** | 一致 |
| T05 PinApp 三项改造 | **T05** | 一致 |
| T06 测试 | **并入 T01–T05 各自交付** | 遵循「任务数 ≤ 5」的分解硬约束；测试与实现同任务交付，避免「先写完再补测」导致的返工。各任务验收标准中已明确列出必须新增的测试文件与用例点 |
