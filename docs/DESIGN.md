# SnipMate 系统设计文档（System Design）

> 版本：v1.0 · 作者：高见远（架构师） · 依据：`docs/PRD.md` v0.1
> 项目根目录：`/Users/linanan/Desktop/截图插件` · 项目名：`snipmate` · 包管理器：pnpm

---

## Part A：系统设计

### 1. 实现方案与框架选型（Implementation Approach）

#### 1.1 核心技术难点

| # | 难点 | 方案 |
|---|------|------|
| 1 | 跨平台截屏（macOS/Windows） | Electron `desktopCapturer.getSources({ types: ['screen'], thumbnailSize })` + `screen` API，纯 JS 无原生模块；按显示器逐屏捕获，thumbnailSize 设为 `display.size × scaleFactor` 获取物理像素级全屏帧 |
| 2 | macOS 屏幕录制权限 | 启动及每次截图前 `systemPreferences.getMediaAccessStatus('screen')` 检测；`denied` 时弹引导窗并 `shell.openExternal` 跳转系统设置（隐私→屏幕录制） |
| 3 | 截图遮罩层体验 | 每个显示器创建一个全屏无边框透明 BrowserWindow（frameless + alwaysOnTop + 不可移动），渲染层用截好的全屏帧做底图，蒙版/框选/标注全在渲染层完成——避免"遮罩下的屏幕还在变"的割裂感 |
| 4 | 6 类标注 + 撤销 | Konva（react-konva）对象化图形，shapes 数组即状态，撤销=pop；马赛克实现：对选区像素块化（离屏 canvas 将区域缩小再放大回填），以 Konva.Image 形式加入 shapes，与其他标注统一管理 |
| 5 | 屏幕取色 | 不引入原生依赖：进入取色时截一帧全屏 → 全屏透明窗口内用离屏 canvas `getImageData` 按鼠标位置取像素，渲染放大镜（8×）+ 十字准星 |
| 6 | 全局快捷键 | `globalShortcut.register`，注册失败（被占用）时托盘气泡/通知提示并在设置面板标红，功能仍可从托盘菜单触发（降级可用） |
| 7 | 滚动长截图（P1） | 用户滚动 + 自动采集：选区确认后按节流间隔抓取，首帧立即进入右侧 Canvas 预览；使用稀疏像素采样和容错重叠评分，固定顶栏不重复、无可信重叠时不硬拼 |
| 8 | 多显示器坐标系 | 统一约定：窗口定位用 DIP（Electron 逻辑坐标），图像数据为物理像素；`CaptureResult` 携带 `scaleFactor` 与 `displayBounds`，渲染层换算 |

#### 1.2 框架选型

| 领域 | 选型 | 理由 |
|------|------|------|
| 桌面框架 | Electron 30+ | 跨平台、desktopCapturer/globalShortcut/Tray 原生能力齐备 |
| 构建 | electron-vite 2 + Vite 5 | 主/预加载/渲染三端一体化构建，多 HTML 入口天然支持多窗口 |
| UI | React 18 + TypeScript 5 + Tailwind CSS 3 | PRD 指定；Tailwind 落地设计令牌（主色 #5BC8B5 等） |
| 标注画布 | Konva 9 + react-konva | 对象化图形、事件命中、序列化友好，撤销/贴图再标注实现简单 |
| 持久化 | electron-store 8 | 设置项 JSON 持久化，主进程单点读写 |
| 打包 | electron-builder | mac dmg / win nsis |

#### 1.3 多窗口架构与进程职责边界

```
┌─────────────────────────── Main Process ───────────────────────────┐
│ index.ts(生命周期) tray.ts shortcuts.ts settings.ts(store)          │
│ capture.ts(desktopCapturer/权限)  windows/*(窗口工厂+注册表) ipc.ts │
└──────────────────────────────┬──────────────────────────────────────┘
                    preload(contextBridge, 唯一 IPC 通道面)
┌──────────────────────────────┴──────────────────────────────────────┐
│ Renderer（按窗口入口分目录，互不 import 页面代码，共享 shared/ 与    │
│ renderer/components）                                                │
│ ① capture  截图遮罩+标注（每显示器 1 个，全屏透明置顶）              │
│ ② pin      贴图窗口（多实例，无边框置顶，可拖动/缩放/再标注）        │
│ ③ picker   取色器（全屏透明置顶，单实例）                            │
│ ④ settings 设置面板（480×520 无边框，单例）                          │
└──────────────────────────────────────────────────────────────────────┘
```

**职责边界（硬约定）**
- 主进程独占：屏幕捕获、剪贴板写入、文件保存对话框、全局快捷键、窗口创建/销毁/几何管理、electron-store 读写、开机自启。
- 渲染进程独占：全部 UI、框选交互、Konva 标注、马赛克像素处理、取色放大镜、图像合成导出（canvas → dataURL）。
- 渲染层**永不**直接 require electron；一切经 preload 暴露的 `window.snip` API。

**窗口管理策略（`main/windows/manager.ts`）**
- `WindowManager` 维护 `Map<windowId, ManagedWindow>`；`windowId` 规则：`capture:{displayId}`、`pin:{nanoid}`、`picker`、`settings`。
- capture/picker：即用即建、关即销毁；settings：单例，关闭仅 hide；pin：多实例，注册表支持"全部隐藏/全部关闭"。
- 每个 BrowserWindow 创建时通过 URL query 注入 `windowId`、`displayId`、`scaleFactor`，渲染层启动即可自识别。

#### 1.4 IPC 通道设计

命名规范：`域:动作`，全部常量收敛在 `shared/ipc.ts`。invoke（请求-响应）与 send/on（事件推送）分开列：

| 通道 | 方向/模式 | Payload → 返回 |
|------|-----------|----------------|
| `capture:start` | R→M invoke | `{ mode: 'region'\|'scroll' }` → `void`（主进程截帧并开遮罩窗） |
| `capture:frame` | R→M invoke | `{ displayId, hideOverlay? }` → `CaptureFrame`（滚动截图自动抓帧） |
| `capture:cancel` | R→M send | 关闭所有遮罩窗 |
| `capture:init-data` | M→R send | `CaptureInitData`（全屏帧+显示器信息，遮罩窗就绪后推送） |
| `export:copy` | R→M invoke | `{ dataURL }` → `void`（写剪贴板） |
| `export:save` | R→M invoke | `{ dataURL, defaultName }` → `{ savedPath?: string }` |
| `pin:create` | R→M invoke | `PinCreatePayload` → `{ windowId }` |
| `pin:update` | R→M invoke | `{ windowId, patch: Partial<PinWindowState> }` → `void` |
| `pin:close` / `pin:hide-all` / `pin:close-all` | R/M invoke | 按 windowId / 全量 |
| `pin:context-menu` | R→M send | `{ windowId, x, y }`（原生右键菜单） |
| `pin:re-annotate` | M→R send | 通知 pin 窗口进入标注态 |
| `picker:open` | R/M invoke | → `void`（截帧+开取色窗） |
| `picker:picked` | R→M invoke | `ColorSample` → `void`（写剪贴板+存历史+关窗） |
| `picker:cancel` | R→M send | 关窗 |
| `settings:get` | R→M invoke | → `AppSettings` |
| `settings:set` | R→M invoke | `Partial<AppSettings>` → `AppSettings`（含快捷键重注册） |
| `settings:changed` | M→R send | `AppSettings`（广播给所有窗口） |
| `app:permission-status` | R→M invoke | → `{ screen: 'granted'\|'denied'\|... }` |
| `app:open-screen-privacy` | R→M send | 跳系统设置 |

图像数据传递：**统一 PNG dataURL 字符串**（base64）。理由：invoke 序列化简单、渲染层 `<img>`/canvas 直接消费；单帧 4K 全屏 ≈ 3–8MB base64，IPC 可承受；仅"保存文件"在主进程内部转 Buffer。

### 2. 文件列表（File List）

共 33 个源文件（不含 lock/资源图标）：

```
snipmate/
├─ package.json                              # 依赖与脚本（pnpm）
├─ electron.vite.config.ts                   # 主/preload/渲染(4 HTML入口)构建配置
├─ tsconfig.json                             # TS 配置（paths: @shared/* @renderer/*）
├─ tailwind.config.ts                        # 设计令牌（色板/圆角/阴影/间距）
├─ postcss.config.cjs
├─ electron-builder.yml                      # mac dmg + win nsis 打包
├─ src/
│  ├─ shared/
│  │  ├─ types.ts                            # 全部共享类型（见 §3）
│  │  ├─ ipc.ts                              # IPC 通道常量 + payload 类型映射
│  │  └─ constants.ts                        # 默认设置、设计令牌 JS 侧常量
│  ├─ main/
│  │  ├─ index.ts                            # app 生命周期、单实例锁、模块装配
│  │  ├─ tray.ts                             # 托盘图标 + 菜单（截图/贴图/取色/滚动/设置/退出）
│  │  ├─ shortcuts.ts                        # globalShortcut 注册/重注册/冲突降级
│  │  ├─ settings.ts                         # electron-store 封装 + 开机自启
│  │  ├─ capture.ts                          # desktopCapturer 截帧 + macOS 权限检测
│  │  ├─ ipc.ts                              # 全部 ipcMain 处理器（薄路由，调各模块）
│  │  └─ windows/
│  │     ├─ manager.ts                       # WindowManager：注册表 + 通用工厂
│  │     ├─ capture-window.ts                # 每显示器全屏遮罩窗
│  │     ├─ pin-window.ts                    # 贴图窗（多实例 + 原生右键菜单）
│  │     ├─ picker-window.ts                 # 取色窗
│  │     └─ settings-window.ts               # 设置窗（单例）
│  ├─ preload/
│  │  └─ index.ts                            # contextBridge 暴露 window.snip API
│  └─ renderer/
│     ├─ styles/globals.css                  # Tailwind 入口 + 全局样式
│     ├─ components/                         # 跨窗口共享 UI
│     │  ├─ AnnotationCanvas.tsx             # Konva 标注画布（capture 与 pin 复用）
│     │  ├─ AnnotationToolbar.tsx            # 胶囊工具条（工具/颜色/粗细/出口按钮）
│     │  └─ useAnnotations.ts                # shapes 状态 + 撤销栈 + 导出合成 hook
│     ├─ capture/
│     │  ├─ index.html
│     │  ├─ main.tsx
│     │  ├─ CaptureApp.tsx                   # 遮罩流程编排（框选→标注→出口）
│     │  ├─ SelectionOverlay.tsx             # 蒙版 + 框选/拖拽/8向调整
│     │  ├─ ScrollCapturePanel.tsx           # P1 右侧实时预览 + 导出工具条
│     │  └─ stitch.ts                        # 容错重叠检测与 Canvas 增量拼接
│     ├─ pin/
│     │  ├─ index.html
│     │  ├─ main.tsx
│     │  └─ PinApp.tsx                       # 贴图展示/悬停控制条/缩放/再标注态
│     ├─ picker/
│     │  ├─ index.html
│     │  ├─ main.tsx
│     │  ├─ PickerApp.tsx                    # 取色流程 + 色值面板 + 历史色板
│     │  └─ Magnifier.tsx                    # 8× 放大镜 + 十字准星
│     └─ settings/
│        ├─ index.html
│        ├─ main.tsx
│        ├─ SettingsApp.tsx                  # 四分区卡片 + 保存/取消
│        └─ HotkeyInput.tsx                  # 快捷键录制输入控件
└─ resources/                                # 托盘图标 trayTemplate.png / tray.ico 等
```

### 3. 数据结构与接口（Data Structures & Interfaces）

#### 3.1 核心 TypeScript 类型（`src/shared/types.ts`）

```ts
// ---------- 坐标与显示器 ----------
export interface Rect { x: number; y: number; width: number; height: number } // DIP
export interface DisplayInfo {
  id: number;                 // Electron display.id
  bounds: Rect;               // DIP，全局虚拟桌面坐标
  scaleFactor: number;        // 物理像素 = DIP × scaleFactor
}

// ---------- 截图 ----------
export type CaptureMode = 'region' | 'scroll';
export interface CaptureFrame {
  displayId: number;
  dataURL: string;            // PNG base64，物理像素尺寸
  display: DisplayInfo;
  capturedAt: number;
}
export interface CaptureInitData {
  mode: CaptureMode;
  frame: CaptureFrame;        // 本遮罩窗所在显示器的全屏帧
}
export interface CaptureResult {
  dataURL: string;            // 裁剪+标注合成后的 PNG
  region: Rect;               // 相对该显示器的 DIP 选区
  displayId: number;
  scaleFactor: number;
}

// ---------- 标注 ----------
export type AnnotationTool =
  | 'rect' | 'ellipse' | 'arrow' | 'pen' | 'text' | 'mosaic';
export interface AnnotationStyle {
  stroke: string;             // 颜色，默认取自 AppSettings
  strokeWidth: number;        // 2 | 4 | 6
  fontSize?: number;          // text 专用
}
export interface AnnotationShape {
  id: string;                 // nanoid
  tool: AnnotationTool;
  style: AnnotationStyle;
  points: number[];           // pen/arrow: 点序列；rect/ellipse/mosaic: [x,y,w,h]
  text?: string;              // text 专用
  mosaicDataURL?: string;     // mosaic 像素化结果贴片
}

// ---------- 贴图 ----------
export interface PinCreatePayload {
  dataURL: string;
  size: { width: number; height: number }; // 图像物理像素
  scaleFactor: number;
  position?: { x: number; y: number };     // DIP；缺省=原选区位置
}
export interface PinWindowState {
  windowId: string;           // pin:{nanoid}
  bounds: Rect;
  opacity: number;            // 0.2–1
  alwaysOnTop: boolean;
  dataURL: string;
  shapes: AnnotationShape[];  // 贴图再标注的追加图形
}

// ---------- 取色 ----------
export type ColorFormat = 'hex' | 'rgb';
export interface ColorSample {
  hex: string;                // "#5BC8B5"
  rgb: string;                // "rgb(91, 200, 181)"
  format: ColorFormat;        // 本次复制所用格式
  pickedAt: number;
}

// ---------- 设置 ----------
export interface AppSettings {
  hotkeys: { capture: string; pin: string; picker: string }; // Electron accelerator，默认 F1/F3/无
  colorFormat: ColorFormat;                                  // 默认 'hex'
  launchAtLogin: boolean;
  annotation: { color: string; strokeWidth: number };        // 默认 #F28B82 / 4
  saveDir?: string;                                          // 上次保存目录
  colorHistory: ColorSample[];                               // 最近 12 个（P1）
}
```

#### 3.2 preload API（`window.snip`）

```ts
export interface SnipAPI {
  startCapture(mode: CaptureMode): Promise<void>;
  grabFrame(displayId: number, hideOverlay?: boolean): Promise<CaptureFrame>; // 滚动截图自动抓帧
  cancelCapture(): void;
  onCaptureInit(cb: (d: CaptureInitData) => void): () => void;
  copyImage(dataURL: string): Promise<void>;
  saveImage(dataURL: string, defaultName: string): Promise<{ savedPath?: string }>;
  createPin(p: PinCreatePayload): Promise<{ windowId: string }>;
  updatePin(windowId: string, patch: Partial<PinWindowState>): Promise<void>;
  closePin(windowId: string): void;
  showPinContextMenu(windowId: string): void;
  onReAnnotate(cb: () => void): () => void;
  openPicker(): Promise<void>;
  submitColor(s: ColorSample): Promise<void>;
  cancelPicker(): void;
  getSettings(): Promise<AppSettings>;
  setSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  onSettingsChanged(cb: (s: AppSettings) => void): () => void;
  getWindowContext(): { windowId: string; displayId?: number; scaleFactor: number }; // 解析 URL query
}
```

#### 3.3 类图（Mermaid classDiagram）

```mermaid
classDiagram
    class WindowManager {
        -windows: Map~string, BrowserWindow~
        +createCaptureWindows(mode: CaptureMode) void
        +createPinWindow(p: PinCreatePayload) string
        +createPickerWindow() void
        +showSettingsWindow() void
        +get(windowId: string) BrowserWindow
        +closeByPrefix(prefix: string) void
        +hideAllPins() void
    }
    class CaptureService {
        +checkPermission() PermissionStatus
        +grabAllDisplays() CaptureFrame[]
        +grabDisplay(displayId: number) CaptureFrame
    }
    class SettingsStore {
        -store: ElectronStore~AppSettings~
        +get() AppSettings
        +set(patch: Partial~AppSettings~) AppSettings
        +applyLaunchAtLogin() void
        +pushColorHistory(s: ColorSample) void
    }
    class ShortcutManager {
        +registerAll(s: AppSettings) RegisterResult
        +reRegister(s: AppSettings) RegisterResult
        +unregisterAll() void
    }
    class TrayController {
        +init() void
        +rebuildMenu() void
    }
    class IpcRouter {
        +registerHandlers() void
    }
    class AnnotationEngine {
        <<renderer hook>>
        -shapes: AnnotationShape[]
        -undoStack: AnnotationShape[][]
        +addShape(s: AnnotationShape) void
        +undo() void
        +applyMosaic(region: Rect) void
        +exportComposite(base: string, region: Rect) string
    }
    class StitchEngine {
        <<renderer util>>
        +appendFrame(f: CaptureFrame) void
        +findOverlap(prev: ImageData, next: ImageData) number
        +exportLong() string
    }
    class PickerEngine {
        <<renderer>>
        -imageData: ImageData
        +sampleAt(x: number, y: number) ColorSample
    }

    IpcRouter --> WindowManager : 路由窗口操作
    IpcRouter --> CaptureService : 截帧
    IpcRouter --> SettingsStore : 读写设置
    TrayController --> WindowManager : 菜单触发
    ShortcutManager --> WindowManager : 快捷键触发
    SettingsStore <-- ShortcutManager : 读取热键
    AnnotationEngine ..> CaptureResult : 产出
    StitchEngine ..> CaptureFrame : 消费
    PickerEngine ..> ColorSample : 产出
    WindowManager ..> PinWindowState : 维护
```

### 4. 程序调用流程（Program Call Flow）

#### 4.1 主流程：F1 截图 → 框选 → 标注 → 贴图/复制

```mermaid
sequenceDiagram
    participant U as 用户
    participant SC as ShortcutManager(主)
    participant CS as CaptureService(主)
    participant WM as WindowManager(主)
    participant CW as capture渲染窗
    participant IPC as IpcRouter(主)
    participant PW as pin渲染窗

    U->>SC: 按 F1
    SC->>CS: checkPermission()
    alt macOS 权限缺失
        CS-->>U: 引导窗→系统设置
    end
    SC->>CS: grabAllDisplays()
    CS-->>SC: CaptureFrame[]
    SC->>WM: createCaptureWindows('region')
    WM->>CW: 每显示器建全屏透明窗
    WM-->>CW: send capture:init-data(CaptureInitData)
    CW->>CW: 底图渲染+40%蒙版
    U->>CW: 拖拽框选/调整（Esc→capture:cancel）
    U->>CW: 工具条标注(Konva shapes, Ctrl+Z 撤销)
    U->>CW: 选择出口
    alt 复制
        CW->>CW: exportComposite()→dataURL
        CW->>IPC: invoke export:copy {dataURL}
        IPC-->>CW: ok → capture:cancel 关遮罩
    else 保存
        CW->>IPC: invoke export:save
        IPC-->>U: 系统保存对话框→写 PNG
    else F3 / 贴图
        CW->>IPC: invoke pin:create(PinCreatePayload)
        IPC->>WM: createPinWindow()
        WM->>PW: 建无边框置顶窗(URL带windowId)
        PW->>PW: 渲染图片+悬停控制条
        IPC-->>CW: {windowId} → 关遮罩
        U->>PW: 拖动/缩放/右键菜单(pin:context-menu)
        opt 再标注(P1)
            PW->>PW: onReAnnotate→AnnotationCanvas 追加
            PW->>IPC: pin:update(shapes)
        end
    end
```

#### 4.2 取色流程

```mermaid
sequenceDiagram
    participant U as 用户
    participant TR as Tray/Shortcut(主)
    participant CS as CaptureService(主)
    participant WM as WindowManager(主)
    participant PK as picker渲染窗
    participant IPC as IpcRouter(主)
    participant ST as SettingsStore(主)

    U->>TR: 托盘"取色"/快捷键
    TR->>CS: grabAllDisplays()
    TR->>WM: createPickerWindow()
    WM-->>PK: capture:init-data(全屏帧)
    PK->>PK: 帧→离屏canvas getImageData
    loop 鼠标移动
        PK->>PK: sampleAt(x,y)→放大镜+HEX/RGB面板
    end
    U->>PK: 点击取色
    PK->>IPC: invoke picker:picked(ColorSample)
    IPC->>IPC: clipboard.writeText(按format)
    IPC->>ST: pushColorHistory(sample)
    IPC->>WM: 关闭 picker 窗（自动收起）
```

### 5. 待明确事项（Anything UNCLEAR）与默认决策

| # | 事项 | 默认决策 |
|---|------|----------|
| 1 | 取色器默认快捷键 | 不预设（避免冲突），仅托盘入口；设置面板可自定义 |
| 2 | 框选是否允许跨显示器 | v1 不允许，单显示器内框选（每屏独立遮罩窗，激活即互斥），大幅简化坐标换算 |
| 3 | 贴图缩放方式 | 窗口四角拖拽 + 滚轮按 10% 步进缩放，Ctrl+滚轮调透明度 |
| 4 | 滚动截图入口交互 | 托盘或截图工具条滚动图标 → 框选区域 → 首帧立即预览；用户滚动下层页面，工具自动采集并实时更新右侧长图预览，复制/保存/贴图直接导出 |
| 5 | 贴图窗口内存 | dataURL 常驻于窗口实例，不落盘；"复制"时重新合成含追加标注的图像 |
| 6 | 文字标注输入 | Konva 文本双击进入 HTML textarea 覆盖编辑（Konva 官方模式） |

---

## Part B：任务分解

### 6. 依赖包列表（Required Packages）

版本策略：全部 `^` 次版本浮动，锁定由 `pnpm-lock.yaml` 保证。

**dependencies**
```
- electron-store@^8.2.0        # 设置持久化（主进程）
- konva@^9.3.0                 # 标注画布引擎
- react@^18.3.0                # UI 框架
- react-dom@^18.3.0
- react-konva@^18.2.10         # Konva React 绑定
- nanoid@^5.0.0                # windowId / shapeId
```

**devDependencies**
```
- electron@^30.0.0             # 桌面运行时
- electron-vite@^2.2.0         # 三端构建
- vite@^5.2.0
- @vitejs/plugin-react@^4.2.0
- typescript@^5.4.0
- tailwindcss@^3.4.0
- postcss@^8.4.0
- autoprefixer@^10.4.0
- electron-builder@^24.13.0    # 打包分发
- @types/react@^18.3.0
- @types/react-dom@^18.3.0
```

### 7. 任务列表（Task List · 共 5 个）

| ID | 任务名 | 源文件 | 依赖 | 优先级 |
|----|--------|--------|------|--------|
| **T01** | 项目基础设施 | `package.json`, `electron.vite.config.ts`, `tsconfig.json`, `tailwind.config.ts`, `postcss.config.cjs`, `electron-builder.yml`, 4 个 `index.html` + 4 个 `main.tsx`, `renderer/styles/globals.css`, `resources/` 图标占位 | 无 | P0 |
| **T02** | 共享层 + 主进程全模块 | `shared/types.ts`, `shared/ipc.ts`, `shared/constants.ts`, `main/index.ts`, `main/tray.ts`, `main/shortcuts.ts`, `main/settings.ts`, `main/capture.ts`, `main/ipc.ts`, `main/windows/manager.ts`, `main/windows/capture-window.ts`, `main/windows/pin-window.ts`, `main/windows/picker-window.ts`, `main/windows/settings-window.ts`, `preload/index.ts` | T01 | P0 |
| **T03** | 截图遮罩 + 标注引擎 | `capture/CaptureApp.tsx`, `capture/SelectionOverlay.tsx`, `components/AnnotationCanvas.tsx`, `components/AnnotationToolbar.tsx`, `components/useAnnotations.ts` | T02 | P0 |
| **T04** | 贴图窗口 + 取色器 | `pin/PinApp.tsx`, `picker/PickerApp.tsx`, `picker/Magnifier.tsx` | T02 | P0 |
| **T05** | 设置面板 + 滚动截图 + 集成调试 | `settings/SettingsApp.tsx`, `settings/HotkeyInput.tsx`, `capture/ScrollCapturePanel.tsx`, `capture/stitch.ts`, 全链路联调修补 | T02, T03 | P0/P1 |

> 说明：T03/T04 互相独立，仅依赖 T02，可并行；T05 中滚动截图部分为 P1，设置面板为 P0。

### 8. 共享知识（Shared Knowledge · 跨文件硬约定）

1. **IPC 命名**：`域:动作` 小写中划线；常量与 payload 类型只定义在 `shared/ipc.ts`，主/渲染两侧禁止手写字符串通道名。
2. **窗口 id**：`capture:{displayId}` / `pin:{nanoid}` / `picker` / `settings`；创建窗口时经 URL query（`?windowId=...&displayId=...&scaleFactor=...`）注入，渲染层用 `getWindowContext()` 读取。
3. **坐标系**：所有窗口几何/选区 Rect 一律 **DIP**（Electron 逻辑坐标）；所有图像数据一律**物理像素**；换算只在两处发生——capture 渲染层裁剪时（DIP×scaleFactor）与 pin 窗口设置尺寸时（物理÷scaleFactor）。多显示器下 Rect 均为"相对所属显示器左上角"，配 `displayId` 使用。
4. **图片传递**：跨进程一律 PNG dataURL 字符串；主进程内部需要 Buffer 时用 `nativeImage.createFromDataURL`。禁止跨 IPC 传 ArrayBuffer/SharedArrayBuffer。
5. **设置流**：任何设置修改必须走 `settings:set`（主进程单点写 store + 重注册快捷键），随后主进程向所有窗口广播 `settings:changed`；渲染层不缓存可写副本。
6. **安全基线**：所有窗口 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: false`（preload 需要）；渲染层只能通过 `window.snip` 触达主进程。
7. **样式**：颜色/圆角/阴影只用 `tailwind.config.ts` 中的令牌（`primary #5BC8B5`、`accent #7AA2F7`、`danger #F28B82`、radius 10/6/8、shadow-soft），禁止散写十六进制。
8. **P2 扩展点预留**：`AnnotationTool` 联合类型可扩展；`stitch.ts` 导出纯函数接口（供未来全自动滚动复用）；`AppSettings` 预留 `theme?: 'light'` 字段位。

### 9. 任务依赖图（Task Dependency Graph）

```mermaid
graph LR
    T01[T01 项目基础设施] --> T02[T02 共享层+主进程]
    T02 --> T03[T03 截图遮罩+标注]
    T02 --> T04[T04 贴图+取色器]
    T02 --> T05[T05 设置+滚动截图+集成]
    T03 --> T05
```
