# SnipMate 测试报告

> 测试负责人：严过关（QA 工程师） · 轮次：第 1 轮 · 项目：snipmate v1.0.0
> 测试范围：环境与构建复验、纯逻辑模块单元测试、源码静态审查、GUI 人工冒烟清单编制

---

## 0. 结论速览

| 项 | 结果 |
|---|---|
| `pnpm exec tsc --noEmit`（src） | ✅ 通过，0 错误（独立复验，非引用工程师自检） |
| `pnpm build`（electron-vite build） | ✅ 通过，main / preload / 4 个 renderer 入口全部产出 |
| `pnpm exec tsc --noEmit -p tsconfig.test.json`（含 tests） | ✅ 通过，0 错误 |
| `pnpm test`（vitest run） | ✅ **87 / 87 通过（100%）**，5 个测试文件 |
| 静态审查 | ⚠️ 发现 3 个 P1 功能缺陷、3 个 P2 缺陷、2 个 P3 与 3 项可测试性问题 |
| **路由判定** | **Engineer**（P1 缺陷需修复；自动化门禁全绿，是否修复 P2/P3 由主理人裁定） |

**关键判断**：自动化门禁（类型 / 构建 / 单测）全部为绿，代码"能编译、能构建、纯逻辑正确"。
但静态审查发现 3 个**只有真跑起来才会暴露**的功能缺陷，其中 `HotkeyInput` 允许录制无修饰键的单字母全局快捷键
会导致用户在**所有应用中都无法输入该字母**，属于必须修复级别。

---

## 1. 环境与构建复验

复验环境：macOS · pnpm v10.23.0 · Node（项目内）· electron 30 · vite 5.4.21
注意：本机 shell 的 `NODE_OPTIONS` 含 `--use-system-ca`，全部命令均以 `NODE_OPTIONS=` 前缀清空后执行。

| 命令 | 结果 | 说明 |
|---|---|---|
| `NODE_OPTIONS= pnpm exec tsc --noEmit` | 退出码 0 | 连续两次执行均无输出，可复现 |
| `NODE_OPTIONS= pnpm build` | 退出码 0 | main 28.78 kB / preload 4.43 kB / renderer 236 modules，耗时 ~1s |
| `NODE_OPTIONS= pnpm test` | 退出码 0 | 87 用例全通过，耗时 315ms |

构建产物核对：`out/main/index.js`、`out/preload/index.js`、`out/renderer/{capture,pin,picker,settings}/index.html`
四个页面入口齐全，与 `electron.vite.config.ts` 的多入口配置一致。

### 构建告警（不阻塞，记录）
- `AnnotationToolbar-BQEIzCzK.js` 达 **546.72 kB**（konva + react-konva 未做 code split）。
  贴图窗与遮罩窗都会加载此 chunk，冷启动首帧会有可感知延迟。建议后续对 konva 做动态 import 或按窗口分包。
- vitest 2.x 运行时提示 `The CJS build of Vite's Node API is deprecated`（vite 5 的已知告警，无影响）。

### 依赖变更（本次由 QA 引入）
- 新增 devDependency：`vitest@^2.1.9`
  （初装 `vitest@4.1.10` 时 peer 要求 `vite ^6||^7||^8`，与项目 vite 5.4.21 不兼容，已降级到与 vite 5 兼容的 2.1.x）
- 新增脚本：`"test": "vitest run"`、`"test:watch": "vitest"`、`"typecheck:test": "tsc --noEmit -p tsconfig.test.json"`
- 新增文件：`vitest.config.ts`、`tsconfig.test.json`、`tests/**`

---

## 2. 单元测试

### 2.1 测试基建

| 文件 | 作用 |
|---|---|
| `vitest.config.ts` | node 环境；`@shared`/`@renderer` 路径别名；将 `electron` / `electron-store` 别名到轻量替身 |
| `tsconfig.test.json` | 让测试代码也进入 strict 类型检查（源码 tsconfig 不含 tests/） |
| `tests/stubs/electron.ts` | `app` / `Notification` 最小替身，使主进程纯逻辑可脱离 electron 运行 |
| `tests/stubs/electron-store.ts` | 内存版 electron-store，保留 `store` getter/setter 与 `set(key,value)` 语义，不落盘 |
| `tests/helpers/fake-canvas.ts` | 极简 canvas/document 替身 + `makeFrame()` 伪 ImageData 构造器 |

设计原则：**不为了跑通而放宽断言**。所有替身只替代 I/O 边界，被测的计算逻辑一律走真实源码。
静态分析类测试额外加了"解析有效性"断言（如 `mainHandled.size >= 15`），防止正则失配导致测试空跑假绿。

### 2.2 用例清单与结果

#### `tests/stitch.test.ts` —— 滚动长截图拼接引擎（21 用例，全通过）

| 分组 | 用例 | 结果 |
|---|---|---|
| computeRowHashes | 哈希数组长度 == 图像高度 | ✅ |
| | 相同内容行哈希相同 / 不同内容行哈希不同 | ✅ |
| | 哈希为合法无符号 32 位整数 | ✅ |
| | 高度为 0 的空帧返回空数组（不抛异常） | ✅ |
| findOverlapRows | 典型重叠（15 行）被精确检出 | ✅ |
| | 完全无重叠返回 0 | ✅ |
| | 两帧完全相同返回全高（25） | ✅ |
| | 重叠 11 行（< MIN_OVERLAP_ROWS=12）判为无重叠 | ✅ |
| | 重叠恰好 12 行（边界包含）可检出 | ✅ |
| | 任一侧为空数组返回 0 | ✅ |
| | 两帧高度不同也能正确检出重叠（40 vs 25 → 20） | ✅ |
| StitchEngine | 初始 frameCount=0，exportLong 抛「尚未捕获任何帧」 | ✅ |
| | 首帧返回 'added' | ✅ |
| | 与上帧完全重复的帧返回 'duplicate' 且不入栈 | ✅ |
| | 部分重叠帧正常入栈 | ✅ |
| | reset 清空 | ✅ |
| | 实例方法 findOverlap 与纯函数结果一致 | ✅ |
| | 单帧导出：画布 = 帧尺寸，偏移 0 | ✅ |
| | 两帧重叠 15：总高 = 40+40-15=65，偏移 [0, 25] | ✅ |
| | 两帧无重叠：总高 60，偏移 [0, 30] | ✅ |
| | 三帧链式重叠 12：偏移 [0, 28, 56]，总高 96 | ✅ |

> 拼接偏移用例通过 fake canvas 记录 `putImageData(data, 0, dy)` 的实际 dy 序列断言，
> 不是"只要不抛错就算过"，能真正抓住偏移计算回归。

#### `tests/shared-contract.test.ts` —— shared 层契约（23 用例，全通过）

| 分组 | 用例 | 结果 |
|---|---|---|
| IPC 常量 | 25 个通道值**全部唯一**，无重复字符串 | ✅ |
| | 全部符合「域:动作」小写连字符命名规范 | ✅ |
| | 域仅限 app / capture / export / picker / pin / settings 6 个 | ✅ |
| | 通道总数锁定为 25（新增删除需同步更新契约） | ✅ |
| WINDOW_ID | `capture(id)` → `capture:{id}`（含 0 / 负数） | ✅ |
| | `pin(nano)` → `pin:{nano}` | ✅ |
| | 生成 id 以对应前缀开头（listByPrefix 依赖此约定） | ✅ |
| | `picker` 不会被 `pin:` 前缀误伤、`settings` 不被 `capture:` 误伤 | ✅ |
| | 四类窗口 id 互不冲突 | ✅ |
| DEFAULT_SETTINGS | 字段齐全（5 个必填键） | ✅ |
| | 快捷键均为合法 Electron accelerator（正则校验，空串=未绑定） | ✅ |
| | 与 PRD 一致：截图 F1 / 贴图 F3 / 取色未绑定 | ✅ |
| | 已绑定快捷键互不重复 | ✅ |
| | 标注默认色为合法 6 位 HEX **且在调色板内** | ✅ |
| | 标注默认粗细在 STROKE_WIDTHS 档位内 | ✅ |
| | colorFormat ∈ {hex,rgb}，colorHistory 初始为空 | ✅ |
| | launchAtLogin 默认关闭 | ✅ |
| 设计令牌 | TOKENS 全部颜色为合法 6 位 HEX | ✅ |
| | maskOpacity ∈ (0,1) | ✅ |
| | 调色板颜色合法且无重复 | ✅ |
| | 描边档位递增正整数 | ✅ |
| | 贴图透明度上下限 / 缩放步进合理 | ✅ |
| | MOSAIC_BLOCK / MIN_SELECTION_SIZE / COLOR_HISTORY_LIMIT 为正整数 | ✅ |

#### `tests/ipc-coverage.test.ts` —— 主/预加载/共享 三方契约静态一致性（11 用例，全通过）

| 用例 | 结果 | 说明 |
|---|---|---|
| 源码解析有效性自检（防空跑） | ✅ | 实测 main 注册 19 个、preload invoke 12 个、send 5 个、subscribe 6 个 |
| **preload 每个 `invoke` 通道，主进程都有 handler** | ✅ | 无漏注册 |
| **preload 每个 `send` 通道，主进程都有 `ipcMain.on`** | ✅ | 无漏注册 |
| 主进程注册的通道全部来自 shared 常量 | ✅ | 无野生通道 |
| shared 定义的通道无"死通道"（均被使用） | ✅ | 含 M→R 单向通道的反向检索 |
| 主进程/preload 无硬编码字符串通道名 | ✅ | 符合设计文档硬约定 |
| SnipAPI 声明方法数 ≥ 20（解析有效性） | ✅ | 实测 24 个 |
| **SnipAPI 声明的每个方法都在 preload 实现** | ✅ | 无缺失 |
| **preload 无 SnipAPI 之外的多余暴露** | ✅ | 攻击面无扩大 |
| contextBridge 正确暴露，未逃逸 require/process/electron | ✅ | |
| 4 个窗口工厂均 contextIsolation:true + nodeIntegration:false + 挂载 preload | ✅ | 安全基线达标 |

#### `tests/settings-store.test.ts` —— 主进程设置深合并（17 用例，全通过）

| 分组 | 用例 | 结果 |
|---|---|---|
| get | 全新 store 返回默认设置 | ✅ |
| | 返回值与 DEFAULT_SETTINGS 非同一引用（默认值不会被污染） | ✅ |
| | 磁盘配置被写坏时 colorHistory 兜底为 `[]` | ✅ |
| set 深合并 | 改单个顶层字段，其余不变 | ✅ |
| | **部分更新 hotkeys 时未提供的键保留原值**（不被整体覆盖） | ✅ |
| | 部分更新 annotation 时未提供的键保留原值 | ✅ |
| | 写入被持久化，后续 get 可读回 | ✅ |
| | 多次连续部分写入可叠加 | ✅ |
| | 空补丁不改变任何内容 | ✅ |
| | 可写入可选字段 saveDir | ✅ |
| | set 返回值 == 随后 get 结果 | ✅ |
| pushColorHistory | 新取色插入队首 | ✅ |
| | 相同 hex 去重并提升队首（保留最新 pickedAt） | ✅ |
| | 超限截断为 COLOR_HISTORY_LIMIT=12 条 | ✅ |
| | 写历史不影响其他设置字段 | ✅ |
| applyLaunchAtLogin | 开发模式不写 LoginItem（不污染系统） | ✅ |
| | 打包模式下写入 LoginItem | ✅ |

#### `tests/annotations.test.ts` —— 标注纯函数（15 用例，全通过）

| 分组 | 用例 | 结果 |
|---|---|---|
| normalizeRectPoints | 正向拖拽保持不变 | ✅ |
| | 负宽翻转 x / 负高翻转 y / 双轴同时翻转 | ✅ |
| | 零宽高不产生 NaN 或负值 | ✅ |
| | points 缺省（`[]` / `[x]` / `[x,y]`）按 0 兜底不抛异常 | ✅ |
| | 小数坐标原样保留（不提前取整） | ✅ |
| createMosaicPatch | scaleFactor=1：输出画布 == 选区尺寸，降采样 = ceil(w/12) | ✅ |
| | scaleFactor=2：按物理像素换算（100×50 → 200×100） | ✅ |
| | baseOffset 参与源坐标换算，取样点 = (offset+rect)×scale | ✅ |
| | 选区超出底图右下边界时被裁剪到底图内（200×150 底图取 50×50） | ✅ |
| | 选区完全在底图外返回 null | ✅ |
| | 零尺寸选区返回 null | ✅ |
| | 极小选区仍生成 ≥1×1 降采样画布（不产生 0 尺寸 canvas） | ✅ |
| | 放大回原尺寸时 `imageSmoothingEnabled=false`（保证块状效果） | ✅ |

### 2.3 测试自身的缺陷（QA 侧，已自行修复）

| 问题 | 处理 |
|---|---|
| `shared-contract.test.ts` 断言 IPC 通道总数为 24，实际为 25（我手工计数错误，源码无问题） | 已改为 25；判定 **QA 自修** |
| `ipc-coverage.test.ts` 的源码正则解析若失配会静默空跑假绿 | 已补 4 条"解析有效性"下限断言 |

---

## 3. 静态审查发现

> 以下问题均**未被类型检查 / 构建 / 单测捕获**，是逐行阅读 42 个源文件后的人工判断。
> 严重度：P1 = 影响 PRD 验收要点或有系统级副作用，建议本轮修复；P2 = 功能不完整/边界缺陷；P3 = 整洁度。

### P1-1 `HotkeyInput` 允许录制无修饰键的单字母全局快捷键（系统级副作用）

- **文件**：`src/renderer/settings/HotkeyInput.tsx` L69-79
- **现象**：录制状态下直接按 `A`，`keyToAccelerator` 返回 `"A"`，`parts` 里没有任何修饰键，
  最终 accelerator 就是 `"A"`。保存后主进程 `globalShortcut.register('A', handler)` 会**注册成功**，
  此后用户在**任何应用**（浏览器、IDE、聊天窗）中按 `A` 都会被 SnipMate 吞掉并触发截图/贴图，
  且由于无法输入字母，用户很难自救（只能靠托盘 → 设置 → 用鼠标改回）。
- **同理**：单个数字键、`Space`、`Enter`、方向键均可被录成裸快捷键。
- **建议修法**：在 `handleKeyDown` 里加守卫——主键不是 `F1`–`F24` 时，要求 `e.ctrlKey || e.metaKey || e.altKey` 至少其一为真，
  否则不 `onChange`，并给出"请搭配 Ctrl/Cmd/Alt 使用"的提示态。

### P1-2 贴图再标注：「完成」后本地状态未同步，二次标注「取消」会丢失已提交的标注

- **文件**：`src/renderer/pin/PinApp.tsx` L186-195
- **复现路径**：贴图 → 右键"标注" → 画一个矩形 → 点「完成」（shapes 已发给主进程）
  → 再次右键"标注" → 点「取消」→ **第一次画的矩形消失了**。
- **根因**：
  ```ts
  const finishAnnotate = () => {
    void window.snip.updatePin(pin.windowId, { shapes: annotations.shapes })  // 只发给主进程
    setMode('view')                                                            // 未 setPin
  }
  const cancelAnnotate = () => {
    annotations.reset(pin?.shapes ?? [])   // pin 仍是 onPinInit 时的初始快照，shapes = []
    setMode('view')
  }
  ```
  `pin` 状态自 `onPinInit` 之后再未更新，`cancelAnnotate` 的回滚基线永远是**初始 shapes**。
- **建议修法**：`finishAnnotate` 中同步本地快照：
  ```ts
  setPin((p) => (p ? { ...p, shapes: annotations.shapes } : p))
  ```

### P1-3 单实例锁未阻断后续初始化，第二个实例仍会完整启动一遍

- **文件**：`src/main/index.ts` L18-21
- **现象**：
  ```ts
  const gotLock = app.requestSingleInstanceLock()
  if (!gotLock) {
    app.quit()          // 只是排队退出，模块顶层代码继续往下执行
  }
  // ↓ 无 else 包裹，以下全部照常执行
  const settingsStore = new SettingsStore()
  ...
  app.whenReady().then(() => { trayController.init(); shortcutManager.registerAll(...) })
  ```
  `app.quit()` 是异步的，`whenReady` 很可能先于退出完成而触发，导致第二实例：
  ① 闪现第二个托盘图标；② 尝试注册已被第一实例占用的 F1/F3 → 必然失败 →
  **弹出"SnipMate 快捷键注册失败"系统通知**，误导用户以为快捷键被别的应用抢了。
- **建议修法**：按 Electron 官方模式用 `else` 包裹全部初始化，或改用 `app.exit(0)` 立即退出。

### P2-1 托盘"隐藏/显示/关闭全部贴图"后未重建菜单，enabled 状态陈旧

- **文件**：`src/main/tray.ts` L70-83
- **现象**：三个贴图管理项的 `enabled` 取自 `pinCount() > 0`，是**构建菜单那一刻**求值的布尔量。
  用户点"关闭全部贴图"后，`windowManager.closeAllPins()` 直接执行，**没有调用 `this.rebuildMenu()`**，
  下次打开托盘菜单时三项仍显示为可点击（而实际已无贴图）。
  对比：走 IPC 的 `PinCloseAll` handler（`src/main/ipc.ts` L149-152）是有 `rebuildMenu()` 的，两条路径不一致。
- **建议修法**：三个 click 回调末尾统一补 `this.rebuildMenu()`。

### P2-2 `useAnnotations` 撤销栈不完整 + 在 state updater 内产生副作用

- **文件**：`src/renderer/components/useAnnotations.ts` L27-49
- **问题 a（撤销不完整）**：只有 `addShape` 入历史栈，`updateShape` / `removeShape` 不入栈。
  文字标注的"输入内容"（updateShape）与"清空文本自动删除"（removeShape）都**无法 Ctrl+Z 撤销**。
  PRD 第 5 节验收要点明确写「6 类标注均可绘制，Ctrl+Z 可撤销」，此处覆盖不全。
- **问题 b（StrictMode 双调用）**：
  ```ts
  setShapes((cur) => {
    setHistory((h) => [...h, cur])   // ← 在 updater 内触发另一个 setState
    return [...cur, s]
  })
  ```
  4 个渲染入口（`capture/pin/picker/settings` 的 main.tsx）**全部启用了 `React.StrictMode`**，
  React 18 开发模式会双调用 updater，导致每画一笔往 history 里压**两条**相同快照。
  表现为：画 1 个图形后需要按 2 次 Ctrl+Z 才能让"撤销"按钮变灰（第 1 次视觉已正确）。生产构建不受影响。
- **建议修法**：把 shapes + history 合并到单个 `useReducer`，或在 `addShape` 里改成
  `setHistory((h) => [...h, shapesRef.current])` 配合 ref，避免在 updater 内做副作用。

### P2-3 `WindowManager.register` 的 `closed` 回调按 id 无条件删除，销毁重建时可能误删新窗

- **文件**：`src/main/windows/manager.ts` L49-55，触发点 L161-165
- **现象**：`createPickerWindow` 的逻辑是「先 destroy 旧取色窗 → 再 register 新窗（同一个 `picker` id）」。
  而 `register` 注册的 `closed` 回调是 `this.windows.delete(windowId)`，不校验被关闭的是不是当前登记的那个窗口。
  只要旧窗的 `closed` 事件晚于新窗 `register` 一个 tick 触发，就会把**新窗**从注册表里删掉，
  导致 `closePickerWindow()` / `get('picker')` 全部失效 —— 取色窗变成关不掉的"幽灵窗"。
- **建议修法**：
  ```ts
  win.on('closed', () => {
    if (this.windows.get(windowId) === win) {
      this.windows.delete(windowId)
      this.pinStates.delete(windowId)
    }
  })
  ```

### P2-4 贴图窗滚轮缩放后，已有标注不做等比变换 → 标注与图像错位

- **文件**：`src/renderer/pin/PinApp.tsx` L234-246（`AnnotationCanvas` 尺寸绑定 `windowSize`）
- **现象**：`shape.points` 存的是当前窗口的 DIP 坐标。滚轮缩放窗口后，底图 `<img>` 用
  `h-full w-full` 等比拉伸，但 Konva 画布只是换了尺寸、图形坐标不变 → 已画的矩形/箭头相对图像内容整体偏移。
- **建议修法**：`shape.points` 改为归一化到 [0,1] 的相对坐标，渲染时乘当前尺寸；或在窗口 resize 时对 shapes 做等比 scale。

### P3-1 `src/main/ipc.ts` L4 导入了未使用的 `basename`
`tsconfig.json` 里 `noUnusedLocals: false`，故 tsc 不报。建议移除。

### P3-2 `src/renderer/capture/CaptureApp.tsx` L274 存在死代码
`Math.max(8, selection.y - TOOLBAR_HEIGHT - 12) || 8` —— `Math.max(8, x)` 恒 ≥ 8 恒为真值，`|| 8` 永不生效。

### 可测试性问题（本轮无法自动化覆盖的纯逻辑）

| 逻辑 | 位置 | 问题 |
|---|---|---|
| HEX / RGB 颜色转换 `toHex` / `toRgbString` | `src/renderer/picker/PickerApp.tsx` L15-22 | **未导出**，内联在组件模块内，无法单测。PRD 验收要点「取色器复制的 HEX/RGB 可粘贴到外部」直接依赖此逻辑，却是当前唯一无自动化保护的核心转换。建议抽到 `src/shared/color.ts` |
| 选区几何 `normalize` / `applyResize` / `handlePos` | `src/renderer/capture/SelectionOverlay.tsx` L33-77 | 未导出。8 向手柄拉伸是最容易写错的几何逻辑（尤其 `nw`/`se` 越过原点翻转），建议抽到 `selection-geometry.ts` 后补测 |
| 快捷键映射 `keyToAccelerator` | `src/renderer/settings/HotkeyInput.tsx` L16-48 | 未导出。P1-1 缺陷正出在这里，若可测试早就能被单测拦下 |

---

## 4. 无法自动化验证的项（需人工冒烟）

以下均为 GUI / 系统集成行为，无 E2E 框架（未引入 Playwright + Electron driver），**必须人工执行**。
清单按 PRD 第 5 节验收要点组织，标注了对应的风险点。

### A. 截图主流程
- [ ] **需人工冒烟** macOS 首次启动弹出"屏幕录制"权限引导，点击可跳转系统设置
- [ ] **需人工冒烟** 按 F1 触发全屏遮罩，多显示器下**每块屏都有遮罩窗**且蒙版对齐
- [ ] **需人工冒烟** 拖拽框选，尺寸徽标数值正确；8 向手柄拉伸行为正确（**重点验 nw/se 越过原点翻转**，见可测试性问题）
- [ ] **需人工冒烟** 单击（不拖拽）→ 自动全屏选区
- [ ] **需人工冒烟** Esc 取消，所有遮罩窗一起关闭
- [ ] **需人工冒烟** HiDPI（Retina scaleFactor=2）下截图**不模糊、不错位**（坐标 DIP↔物理像素换算）
- [ ] **需人工冒烟** 缩放比例非整数（Windows 125% / 150%）下选区与实际截取区域一致

### B. 标注（PRD：6 类工具 + Ctrl+Z）
- [ ] **需人工冒烟** rect / ellipse / arrow / pen / text / mosaic 六类均可绘制
- [ ] **需人工冒烟** 文字工具：单击落点弹 textarea、Enter 提交、Shift+Enter 换行、Esc 删除、空文本自动丢弃
- [ ] **需人工冒烟** 马赛克：拖框后底图被块状化，块大小视觉合理（MOSAIC_BLOCK=12 物理像素）
- [ ] **需人工冒烟** Ctrl+Z 撤销（**关注 P2-2：文字修改/删除撤销不了；dev 模式需按两次**）
- [ ] **需人工冒烟** 复制到剪贴板后可粘贴到微信/飞书/Word（含标注）
- [ ] **需人工冒烟** 保存 PNG：对话框不被置顶遮罩挡住，保存目录被记忆（下次默认打开同目录）

### C. 贴图（PRD：置顶、拖动、复制、关闭）
- [ ] **需人工冒烟** F3 从剪贴板贴图；剪贴板无图时弹提示通知
- [ ] **需人工冒烟** 遮罩打开时按 F3 → 走"选区→贴图"出口（而非剪贴板）
- [ ] **需人工冒烟** 贴图窗置顶于所有应用之上；拖动跟手不抖动
- [ ] **需人工冒烟** 滚轮缩放锁定宽高比；Ctrl+滚轮调透明度（20%–100%）
- [ ] **需人工冒烟** 右键原生菜单：复制 / 标注 / 置顶勾选 / 关闭
- [ ] **需人工冒烟** **P1-2 回归点**：标注→完成→再标注→取消，检查第一次的标注是否还在
- [ ] **需人工冒烟** **P2-4 回归点**：画标注后滚轮缩放窗口，检查标注是否与图像错位
- [ ] **需人工冒烟** 多个贴图窗并存；托盘"隐藏/显示/关闭全部贴图"生效
- [ ] **需人工冒烟** **P2-1 回归点**：托盘点"关闭全部贴图"后重开托盘菜单，三项应变灰

### D. 取色（PRD：HEX/RGB 可粘贴到外部）
- [ ] **需人工冒烟** 8× 放大镜跟随光标，中心像素高亮
- [ ] **需人工冒烟** 取色面板贴近屏幕边缘时自动翻转，不出界
- [ ] **需人工冒烟** 点击复制的 HEX（如 `#5BC8B5`）粘贴到外部输入框，与屏幕实际颜色一致
- [ ] **需人工冒烟** 设置为 RGB 格式后复制的是 `rgb(91, 200, 181)` 形式
- [ ] **需人工冒烟** 取色历史去重、最多 12 条、最新在最前（设置面板与取色面板都能看到）
- [ ] **需人工冒烟** Esc / 右键取消取色

### E. 滚动长截图（PRD：浏览器场景可正常拼接）
- [ ] **需人工冒烟** 托盘"滚动截图"→ 框选区域 → 控制条出现在选区下方
- [ ] **需人工冒烟** 鼠标移出控制条后可滚动**下层浏览器页面**（鼠标穿透生效）；移入控制条恢复可点
- [ ] **需人工冒烟** 每次点「捕获」时遮罩短暂隐藏，**不把遮罩自身截进帧里**（180ms 延迟是否足够，低端机需重点验）
- [ ] **需人工冒烟** 未滚动就重复点「捕获」→ 提示/静默去重（duplicate 逻辑已单测，需验 UI 上帧数不增）
- [ ] **需人工冒烟** 真实网页滚动 5–10 屏后「完成拼接」，长图**无重影、无断层、无内容丢失**
- [ ] **需人工冒烟** 固定顶栏/悬浮广告的页面（重叠检测容易误判）拼接效果
- [ ] **需人工冒烟** 滚动阶段鼠标穿透时按 Esc 能否取消（**风险**：窗口可能已失焦导致 keydown 收不到，只能点「取消」按钮）
- [ ] **需人工冒烟** 长图复制 / 保存 / 贴图 / 重来 四个出口

### F. 设置与持久化（PRD：设置项重启后保持生效）
- [ ] **需人工冒烟** 修改快捷键后立即重注册生效，托盘菜单提示文案同步更新
- [ ] **需人工冒烟** **P1-1 回归点**：录制时直接按单个字母 `A`，验证是否被拒绝（修复后应拒绝）
- [ ] **需人工冒烟** 故意设置一个被占用的快捷键 → 弹注册失败通知 → 托盘菜单仍可触发功能（降级可用）
- [ ] **需人工冒烟** 把截图与贴图设成同一个快捷键 → 行为是否可接受（当前无重复校验）
- [ ] **需人工冒烟** 设置窗关闭仅隐藏、再次打开为单例（不产生第二个窗）
- [ ] **需人工冒烟** **重启应用后所有设置项保持生效**（electron-store 落盘）
- [ ] **需人工冒烟** 打包版开机自启开关真实生效（dev 模式代码里主动跳过，只能测打包版）

### G. 系统集成 / 跨平台
- [ ] **需人工冒烟** **P1-3 回归点**：应用已运行时再次双击启动，不应闪现第二个托盘图标、不应弹"快捷键注册失败"
- [ ] **需人工冒烟** macOS：Dock 图标隐藏、遮罩窗能盖住菜单栏与 Dock、全屏 Space 下可用
- [ ] **需人工冒烟** Windows：托盘左键单击弹菜单、遮罩窗覆盖任务栏
- [ ] **需人工冒烟** 关闭所有窗口后应用不退出（托盘常驻）
- [ ] **需人工冒烟** 退出时全局快捷键被正确注销（退出后 F1 不再被吞）
- [ ] **需人工冒烟** 托盘图标存在且清晰（依赖 `pnpm gen:icons` 产出 `resources/tray.png`）
- [ ] **需人工冒烟** `pnpm dist`（electron-builder）能产出 dmg / exe 并可安装运行

> 补充：`pnpm dev` 实际拉起 electron 未在本轮验证——本机 shell 的 `NODE_OPTIONS=--use-system-ca` 会干扰
> electron 启动，且沙箱环境无 GUI。**建议主理人在真实桌面环境跑一次 `NODE_OPTIONS= pnpm dev` 确认能起来**。

---

## 5. 智能路由判定

**本轮判定：Engineer**

### 需 Engineer 修复（P1，建议本轮闭环）

| # | 文件:行 | 问题 | 建议修法 |
|---|---|---|---|
| P1-1 | `src/renderer/settings/HotkeyInput.tsx:69-79` | 可录制无修饰键的单字母全局快捷键，注册后全局吞键，用户难自救 | 主键非 F1–F24 时强制要求 ≥1 个修饰键，否则不接受录制 |
| P1-2 | `src/renderer/pin/PinApp.tsx:186-190` | `finishAnnotate` 未同步本地 `pin.shapes`，二次标注取消会丢失已提交标注 | `setPin((p) => p ? { ...p, shapes: annotations.shapes } : p)` |
| P1-3 | `src/main/index.ts:18-21` | 单实例锁未阻断后续初始化，第二实例仍建托盘 + 注册快捷键并弹失败通知 | 用 `else` 包裹全部初始化，或改 `app.exit(0)` |

### 建议修复（P2，可由主理人裁定是否本轮做）

| # | 文件:行 | 问题 |
|---|---|---|
| P2-1 | `src/main/tray.ts:70-83` | 贴图管理三项 click 后未 `rebuildMenu()`，enabled 状态陈旧 |
| P2-2 | `src/renderer/components/useAnnotations.ts:27-49` | 撤销栈不覆盖 update/remove（PRD 要求 Ctrl+Z 撤销）；updater 内副作用致 StrictMode 双压栈 |
| P2-3 | `src/main/windows/manager.ts:49-55` | `closed` 回调无条件按 id 删除，销毁重建同 id 窗口时可能误删新窗 |
| P2-4 | `src/renderer/pin/PinApp.tsx:234-246` | 贴图缩放后标注不等比变换，与图像错位 |

### 仅记录，不要求修改（P3 / 整洁度）
- `src/main/ipc.ts:4` 未使用的 `basename` 导入
- `src/renderer/capture/CaptureApp.tsx:274` `|| 8` 死代码
- `AnnotationToolbar` chunk 546 kB，建议对 konva 做动态分包

### 可测试性改进建议（不影响功能，影响长期质量）
将 `toHex`/`toRgbString`、`normalize`/`applyResize`、`keyToAccelerator` 三组纯函数从组件文件抽出并导出，
QA 可立即补齐约 25 条单测，把当前唯一无自动化保护的颜色转换与选区几何纳入回归网。

### 测试代码侧（QA 已自行修复，无需 Engineer 介入）
- IPC 通道数断言由 24 修正为 25（QA 计数失误）
- 为静态解析类测试补充"解析有效性"下限断言，消除假绿风险

---

## 6. 交付物清单

```
vitest.config.ts                    # vitest 配置（别名 + node 环境）
tsconfig.test.json                  # 测试代码类型检查配置
tests/
├── stubs/
│   ├── electron.ts                 # electron app/Notification 替身
│   └── electron-store.ts           # 内存版 electron-store
├── helpers/
│   └── fake-canvas.ts              # canvas/document 替身 + 伪 ImageData 构造器
├── stitch.test.ts                  # 21 用例 · 滚动拼接引擎
├── shared-contract.test.ts         # 23 用例 · IPC 常量 / WINDOW_ID / DEFAULT_SETTINGS / 令牌
├── ipc-coverage.test.ts            # 11 用例 · 主/preload/shared 三方契约 + 安全基线
├── settings-store.test.ts          # 17 用例 · 设置深合并 / 取色历史 / 开机自启
└── annotations.test.ts             # 15 用例 · 矩形归一化 / 马赛克贴片
docs/TEST_REPORT.md                 # 本报告
package.json                        # 新增 test / test:watch / typecheck:test 脚本 + vitest devDep
```

运行方式：
```bash
NODE_OPTIONS= pnpm test            # 87 用例
NODE_OPTIONS= pnpm typecheck       # 源码类型检查
NODE_OPTIONS= pnpm typecheck:test  # 含测试代码的类型检查
NODE_OPTIONS= pnpm build           # 构建
```

---

# 第 2 轮回归验证

> 执行人：严过关（QA 工程师） · 轮次：第 2 轮（终轮，遵循 2 轮硬上限）
> 方式：**读源码定点复核** + 门禁复验 + 新测试质量审查 + 补充测试
> 结论：**7 项缺陷全部闭环，无新增源码 Bug，路由判定 = NoOne（交付通过）**

## 一、门禁复验结果

全部命令均以 `NODE_OPTIONS= ` 前缀执行（规避本机 `--use-system-ca` 对 vitest/electron 的干扰）。

| 门禁项 | 命令 | 结果 | 说明 |
|---|---|---|---|
| 单元测试 | `pnpm test` | ✅ **187/187 通过** | 9 个测试文件，634ms |
| 源码类型检查 | `pnpm exec tsc --noEmit` | ✅ 退出码 0 | 0 错误 |
| 测试类型检查 | `pnpm exec tsc --noEmit -p tsconfig.test.json` | ✅ 退出码 0 | 0 错误 |
| 生产构建 | `pnpm build` | ✅ 成功 | 239 modules，4 个渲染入口全产出，846ms |

测试用例分布（187 = 第 1 轮 147 + 第 2 轮补充 40）：

| 测试文件 | 第 1 轮 | 第 2 轮补充 | 合计 |
|---|---:|---:|---:|
| hotkey-utils.test.ts | 19 | +22 | **41** |
| selection-utils.test.ts | 18 | +10 | **28** |
| annotations-reducer.test.ts | 15 | +8 | **23** |
| shared-contract.test.ts | 23 | — | 23 |
| stitch.test.ts | 21 | — | 21 |
| settings-store.test.ts | 17 | — | 17 |
| annotations.test.ts | 15 | — | 15 |
| ipc-coverage.test.ts | 11 | — | 11 |
| color-utils.test.ts | 8 | — | 8 |
| **合计** | **147** | **+40** | **187** |

## 二、7 项缺陷闭环确认

### P1 缺陷（3 项）

| 编号 | 缺陷 | 修复位置 | 复核方式 | 结论 |
|---|---|---|---|---|
| P1-1 | 快捷键可录入裸键，注册后吞掉系统全局输入 | `src/renderer/settings/hotkey-utils.ts:74-98`、`HotkeyInput.tsx:50-66` | 读源码 + 41 条用例 | ✅ **闭环** |
| P1-2 | 贴图再标注确认后，下次"取消标注"回滚丢失已确认标注 | `src/renderer/pin/PinApp.tsx:186-197` | 读源码 | ✅ **闭环** |
| P1-3 | 第二实例未获单实例锁仍继续装配，重复建托盘/抢注快捷键 | `src/main/index.ts:21-25` | 读源码 | ✅ **闭环** |

**P1-1 定点复核明细**

`buildAccelerator` 逻辑核对（`hotkey-utils.ts:86-94`）：
- 强修饰键判定 `hasStrongModifier = (metaKey && isMac) || ctrlKey || altKey` —— **Shift 被正确排除**，符合"Shift+A 仍占用字母 A"的安全前提。
- 拒绝条件 `!isFunctionKey(mainKey) && !hasStrongModifier`，逐场景验证：

| 输入 | 期望 | 实测 | 结论 |
|---|---|---|---|
| 裸 `A` | 拒绝 | 拒绝，reason 含"缺少修饰键" | ✅ |
| `Shift+A` | 拒绝 | 拒绝，reason 含"Shift+A" | ✅ |
| 裸 `F1` / `F24` | 放行 | `F1` / `F24` | ✅ |
| `Ctrl+A` / `Alt+A` | 放行 | `Control+A` / `Alt+A` | ✅ |
| `Command+A`（mac） | 放行 | `Command+A` | ✅ |
| 裸 `Space`/`Enter`/方向键/数字 | 拒绝 | 全部拒绝 | ✅（第 2 轮补测） |
| `F5`+修饰键 | 放行 | `Control+Shift+F5` | ✅（第 2 轮补测） |

修饰键拼接顺序固定为 `Command → Control → Alt → Shift → 主键`，与 Electron accelerator 约定一致。

`HotkeyInput.tsx` 接入确认：
- `:50` 调用 `keyToAccelerator(e.key)`，纯修饰键返回 null 直接 return，**不会误触发录制**；
- `:53-57` 调用 `buildAccelerator` 并传入完整修饰键状态与 `IS_MAC`；
- `:58-62` **`!result.ok` 时只 `setError` 并 return，绝不调用 `onChange`** —— 非法组合无法写入设置，且保持录制态让用户重按，交互合理；
- `:64-66` 仅在 ok 分支清错误、`onChange(result.accelerator)`、退出录制。
- 附：`:88` 错误文案渲染到 UI，用户可见拒绝原因。

**P1-2 定点复核明细**

```
PinApp.tsx:186-192  finishAnnotate
  void window.snip.updatePin(pin.windowId, { shapes: annotations.shapes })
  setPin((p) => (p ? { ...p, shapes: annotations.shapes } : p))   ← 基线同步
  setMode('view')

PinApp.tsx:194-197  cancelAnnotate
  annotations.reset(pin?.shapes ?? [])   ← 读的正是上面推进后的 pin.shapes
```
确认基线随每次"完成标注"推进，`cancelAnnotate` 的回滚目标不再是初始快照。依赖数组 `[pin, annotations.shapes]` / `[annotations, pin]` 均正确，无闭包过期风险。

**P1-3 定点复核明细**

```
index.ts:21-25
  if (!app.requestSingleInstanceLock()) {
    app.quit()
  } else {
    bootstrap()      ← 确认由 else 包裹
  }
```
`bootstrap()` 内含托盘创建（`:145 trayController.init()`）与快捷键注册（`:148 shortcutManager.registerAll`），均在 `app.whenReady()` 回调内，**第二实例完全不会进入该路径**。首实例通过 `:164 app.on('second-instance')` 唤起设置窗，行为符合 Electron 官方单实例模式。

### P2 / P3 缺陷（4 项）

| 编号 | 缺陷 | 修复位置 | 复核结论 |
|---|---|---|---|
| P2-1 | reducer 仅 add 压撤销栈，update/remove 无法 Ctrl+Z | `useAnnotations.ts:51-66` | ✅ **闭环** |
| P2-2 | 托盘三项贴图菜单点击后 enabled 状态不刷新 | `tray.ts:64-87` | ✅ **闭环** |
| P2-3 | 同 id 窗口重建时旧窗 closed 回调误删新窗注册 | `windows/manager.ts:51-58` | ✅ **闭环** |
| P3-1 | 死代码：`ipc.ts` 未使用的 basename 导入、`CaptureApp.tsx` 的 `\|\| 8` | `ipc.ts:4`、`CaptureApp.tsx` | ✅ **闭环** |

- **P2-1**：`update` 分支先 `find` 目标，不存在时 `return state`（返回**原引用**，不污染撤销栈）；存在时 `history: [...state.history, state.shapes]`。`remove` 分支同理用 `some` 前置判定。两者均压栈，满足"文字标注修改与删除可撤销"验收项。
- **P2-2**：「隐藏全部贴图」`:66-70`、「显示全部贴图」`:74-78`、「关闭全部贴图」`:82-86` 三项 click 回调**均已补 `this.rebuildMenu()`**，菜单 `enabled: this.windowManager.pinCount() > 0` 可即时刷新。另核对 `ipc.ts` 中 `PinCreate:106`、`PinClose:142`、`PinCloseAll:151`、右键菜单关闭 `:175` 也都调用了 `rebuildMenu()`，链路完整。
- **P2-3**：`register()` 的 closed 回调加了 `if (this.windows.get(windowId) === win)` 身份校验，仅当注册表中仍是本窗口实例才删除。取色窗「先 destroy 后 register」场景（`manager.ts:166-168`）下旧窗延迟触发的 closed 不会误删新窗。
- **P3-1**：`grep -rn "basename" src/` → 无结果；`grep -rn "|| 8" src/` → 无结果。两处死代码确认清除。`ipc.ts:4` 现为 `import { dirname, join } from 'node:path'`，两者均被实际使用（`:91 join`、`:97 dirname`）。

## 三、新测试质量审查（防假绿）

对工程师第 1 轮新增的 4 个测试文件逐条审查断言强度：

| 文件 | 原用例 | 质量评价 | 判定 |
|---|---:|---|---|
| hotkey-utils.test.ts | 19 | 拒绝路径覆盖到位，`toEqual` 全量比对而非只断 `ok`，错误文案有内容断言 | 合格，可加强 |
| selection-utils.test.ts | 18 | 8 向手柄大部分覆盖，含翻转负例 | 合格，有缺口 |
| annotations-reducer.test.ts | 15 | 用 `toBe` 做引用相等断言验证 no-op 路径，强度高 | 良好 |
| color-utils.test.ts | 8 | 含越界钳制、小数舍入、补零边界 | 良好 |

**未发现假绿**：无 `expect(x).toBeDefined()` 式弱断言，无被 `skip`/`only` 的用例，无空 `expect` 体，无对实现细节的镜像式断言。

**发现的覆盖缺口及补测（40 条，已全部运行通过）**：

1. **hotkey-utils（+22）** —— 第 1 轮仅验证字母键的拒绝，**裸 `Enter` / `Space` / 方向键 / `Tab` / `Home` / `PageUp` / 数字键的危害等同裸字母键但未被测**。补齐参数化拒绝用例；另补功能键叠加修饰键放行、平台相关文案（mac 提 Command 且不含 Ctrl、非 mac 提 Ctrl）、非 mac 下 `Meta+Shift` 仍拒绝、mac 下 `Command+Shift` 放行、结果对象字段纯净性（成功不带 reason / 失败不带 accelerator）。
2. **selection-utils（+10）** —— 第 1 轮只覆盖 `nw`/`se` 两个角，**`ne`/`sw` 的 x/y 轴混合方向最易写反符号却未测**。补齐两角用例、单轴手柄不污染另一轴、8 方向 × 5 种位移的宽高非负不变量遍历、纯函数不改入参、`w` 手柄越界翻转精确值、clamp 边界与退化区间（min>max 时以 max 收口）。
3. **annotations-reducer（+8）** —— 补 patch 部分字段合并（不丢 tool/points/style）、未变更图形保持引用不变、**压栈的是变更前原数组引用**、undo 恢复结果与快照严格 `toBe` 相等、update/remove 不原地改旧状态、reset 后 undo 无法跨越重置边界、未知 action 返回原引用、多图形中精确删除目标。

补测过程中修正了 1 处**我自己写错的断言**（clamp 退化区间预期 `10`，实际实现为 `Math.min(max, Math.max(min, v))` 应得 `0`）——属测试代码缺陷，已自行修复，非源码 Bug。

## 四、重构等价性抽查

三处消费方接入新抽出的 utils 后行为一致，无遗漏调用点、无参数顺序错误：

| 文件 | 接入项 | 核对点 | 结论 |
|---|---|---|---|
| `SelectionOverlay.tsx` | `clamp` / `normalize` / `applyResize` / `handlePos` | `applyResize(d.orig, d.handle, mx-d.startX, my-d.startY)` 实参顺序与签名 `(orig, handle, dx, dy)` 一致；`handlePos(dir, sel)` 与签名 `(dir, sel)` 一致；create 分支 `normalize` 入参构造正确；`:70-71` 与 `:201` 三处 `clamp` 语义未变 | ✅ 等价 |
| `PickerApp.tsx` | `toHex` / `toRgbString` | `:79-80` submit 构造 sample、`:110-111` 展示、`:143` 色块背景，共 4 处调用入参均为 `RGB` 对象，格式化输出与原实现一致 | ✅ 等价 |
| `HotkeyInput.tsx` | `keyToAccelerator` / `buildAccelerator` | 见 P1-1 明细，调用链完整且拒绝路径不写入 | ✅ 等价 |

补充观察（非缺陷）：`CaptureApp.tsx:20-22` 仍保留了一份局部 `clamp` 实现，与 `selection-utils.clamp` 语义相同。属可选的去重项，不影响正确性。

## 五、已知问题清单（不阻塞交付）

| # | 问题 | 影响 | 处置 |
|---|---|---|---|
| ① | 贴图窗滚轮缩放后，已有标注不随图片等比变换（标注坐标为固定 DIP，图片被 CSS 拉伸） | 缩放后再看旧标注会错位；标注前不缩放则无影响 | 记入 **v1.1**，需引入标注层缩放矩阵 |
| ② | `AnnotationToolbar` chunk 547.73 kB，konva 未分包 | 首次打开标注工具条加载偏慢，桌面端本地加载影响可接受 | 优化项，建议 `manualChunks` 拆出 konva |
| ③ | 48 项人工冒烟清单未执行 | 多显示器/DPI 缩放/权限弹窗/托盘交互/全局快捷键冲突等需真机验证 | **保留**，发版前人工过一遍 |
| ④ | `PickerApp.tsx:50-57` 的 `physical` useMemo 依赖 `[pos, scaleFactor]` 但读取 `sourceRef.current`（ref 非响应式） | 极端时序下首帧放大镜可能滞后一帧；实际首次 mousemove 时底图已就绪 | 观察项，非回归引入 |

## 六、最终路由判定

```
Total: 187 | Passed: 187 | Failed: 0
tsc(src) 0 错误 | tsc(test) 0 错误 | build 成功
7 项缺陷（3×P1 + 4×P2/P3）全部定点复核闭环
新测试无假绿，补充 40 条边界与负例用例后仍全绿
重构等价性抽查 3/3 通过

Routing Decision: NoOne —— 交付通过
```

未发现需要回退给工程师的源码缺陷。已知问题 ①②④ 为优化/观察项，③ 为流程项，均不构成交付阻塞。

