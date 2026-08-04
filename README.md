# SnipMate

类 Snipaste 的跨平台截图 / 贴图 / 取色 / 滚动长截图小工具（Electron，macOS + Windows）。
简约小清新视觉：主色薄荷绿 `#5BC8B5`，常驻系统托盘、无主窗口、零打扰。

## 功能

- **截图（F1）**：全屏冻结帧 + 半透明蒙版，拖拽框选 / 单击全屏 / 8 向调整选区，Esc 取消（多显示器：每屏独立遮罩，选区不跨屏）
- **标注**：矩形 / 椭圆 / 箭头 / 画笔 / 文字 / 马赛克 / 橡皮擦 7 类工具，色板 + 三档粗细，Ctrl+Z 撤销
- **出口**：复制到剪贴板（Ctrl+C / Enter）· 保存 PNG · 贴图钉屏（F3）
- **贴图（F3）**：无边框置顶浮窗，可拖动、滚轮 10% 步进缩放、Ctrl+滚轮调透明度；悬停控制条（透明度 / 复制 / 标注 / 关闭）；右键菜单（复制 / 标注 / 置顶切换 / 关闭）；支持贴图后再标注；遮罩打开时按 F3 直接钉当前选区，平时按 F3 钉剪贴板图片；托盘可一键隐藏 / 关闭全部贴图
- **屏幕取色**（托盘入口，可自定义快捷键）：8× 放大镜 + 十字准星 + 像素网格，点击复制 HEX / RGB 并自动关闭，含最近 12 色历史
- **滚动长截图**（托盘 → 滚动截图）：框选区域 → 手动滚动页面 → 逐帧「捕获」→ 行哈希重叠检测自动拼接 → 复制 / 保存 / 贴图
- **翻译（贴图右键「翻译」）**：本地 OCR 识别图中文字（Tesseract.js，**离线、中英文**），再调用百度翻译（**免费额度**）翻译成目标语言，译文以浮层叠加在贴图上，原文 / 译文分别可复制；需在设置中填写百度翻译 **AppID + 密钥**
- **设置面板**：快捷键自定义、取色默认格式、开机自启、标注默认颜色 / 粗细、翻译服务商与密钥，electron-store 持久化
- **托盘图标**：安装后常驻菜单栏显示透明背景皮卡丘头像，适配中等尺寸菜单栏图标

## 翻译功能

流程：贴图窗右键菜单 → 「翻译」→ 主进程本地 OCR 出原文 → 百度翻译 API 出译文 → 贴图上浮层显示「原文 + 译文」（原文/译文分别可复制，不破坏原图）。

- **OCR 完全本地、免费、离线**：基于 Tesseract.js，语言包（chi_sim + eng）首次使用时从打包资源复制到 `userData/tessdata` 的只读缓存。缓存文件保留 gzip 压缩内容并以 `.traineddata` 命名，由 Tesseract 在内存中解压；运行时使用 `cachePath + cacheMethod:'readOnly'`，不会下载语言包。
- **翻译后端为百度翻译开放平台（免费额度）**：需在「设置 → 翻译」填写 AppID 与密钥（[申请地址](https://fanyi-api.baidu.com/product/11)）；请求使用表单 POST 并设置 15 秒超时，未填写密钥时浮层会引导去设置页配置。
- **目标语言**：中文 / English / 日本語 / 한국어 / Français / Deutsch / Русский / Español（UI 选语言，调用时自动映射为百度语言码，如 日本語→`jp`）。

> 开发 / 打包前需先拉取 OCR 语言包：
> ```bash
> pnpm fetch:tessdata   # 下载 chi_sim + eng 的 .traineddata.gz 到 resources/tessdata
> ```
> `pnpm dist` 已内含此步骤。语言包与 Tesseract 运行时通过 `electron-builder.yml` 的 `extraResources` / `asarUnpack` 随包分发，生产环境脱离 asar 后可正常加载。

## 快捷键

| 快捷键 | 功能 |
|---|---|
| `F1` | 截图（可自定义） |
| `F3` | 贴图：遮罩内=钉当前选区；平时=钉剪贴板图片（可自定义） |
| `Esc` | 取消当前层（遮罩 / 取色 / 文字编辑） |
| `Ctrl/Cmd+Z` | 撤销标注 |
| `Ctrl/Cmd+C` / `Enter` | 复制选区并退出 |
| 贴图窗滚轮 | 缩放 ±10% |
| 贴图窗 Ctrl+滚轮 | 透明度 ±10%（0.2–1.0） |

> 快捷键被其他应用占用时会注册失败并弹系统通知，功能仍可从托盘菜单触发。

## 开发

要求：Node.js ≥ 18，包管理器 **pnpm**。

```bash
pnpm install          # 安装依赖
pnpm gen:icons        # （可选）重新生成托盘图标 resources/tray.png
pnpm dev              # 开发模式（electron-vite dev，热更新）
pnpm typecheck        # TypeScript 类型检查
pnpm build            # 构建 out/（主进程 + preload + 4 组渲染入口）
pnpm dist             # 构建并打包（macOS dmg / Windows nsis）
```

## macOS 权限说明

截图与取色依赖 **屏幕录制** 权限：

1. 首次启动 / 首次截图时会自动检测，缺失时弹窗引导跳转
   「系统设置 → 隐私与安全性 → 屏幕录制」，勾选 SnipMate；
2. **授权后需重新启动应用**才能生效（macOS 系统限制）；
3. 开发模式下授权对象是 Electron（或终端），打包后为 SnipMate.app。

## 分发（macOS 签名与公证）

`pnpm dist` 默认开启 `hardenedRuntime` 并配置公证（`electron-builder.yml` 的 `notarize.teamId` 取环境变量 `APPLE_TEAM_ID`）。要产出别人能直接打开的 `.dmg`，需：

1. 加入 **Apple Developer Program**，持有 **Developer ID Application** 证书（注意：仅 `Apple Development` 证书只能本机开发调试，无法用于分发给他人 / 公证）；
2. 配置环境变量 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 后重新打包。

缺少上述凭证时 `electron-builder` 会跳过签名与公证，仅产出未签名的本地测试 DMG（首次在他人 Mac 打开会被 Gatekeeper 拦截）。

## 架构速览

```
src/
├─ shared/        # 类型 / IPC 通道常量 / 默认设置（主渲染共享，单一事实源）
├─ main/          # 主进程：托盘、全局快捷键、desktopCapturer 截帧、
│  │              # electron-store、ipc 路由、翻译服务（OCR + 百度翻译）
│  └─ windows/    # WindowManager 注册表 + capture/pin/picker/settings 窗口工厂
├─ preload/       # contextBridge 暴露 window.snip（唯一 IPC 通道面）
└─ renderer/      # 4 个独立入口：capture 遮罩+标注 / pin 贴图 / picker 取色 / settings
   └─ components/ # 跨窗口复用：Konva 标注画布、胶囊工具条、useAnnotations 引擎
```

硬约定：窗口/选区坐标一律 DIP，图像一律物理像素（`scaleFactor` 换算）；
图片跨进程统一 PNG dataURL；设置修改单点走 `settings:set` 后广播；
渲染层仅通过 `window.snip` 触达主进程（contextIsolation 开启）。
