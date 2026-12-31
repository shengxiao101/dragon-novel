# 龙娘代写 · 桌面端（Windows / Linux x64）

Windows 与 Linux x64 本地优先长篇小说 AI 创作桌面应用（Electron + React + SQLite WAL）。银白、浅紫与龙角纹样的创作书房，陪你把故事完整写完。

[仓库首页](../README.md) · [功能与操作指南](./docs/features.md) · [提示词与缓存引擎](./docs/prompt-compiler.md) · [架构与开发说明](./docs/architecture.md) · [构建与发布](../docs/release.md)

<p align="center">
  <img src="../docs/screenshots/prose-room.png" alt="龙娘代写 · 桌面端正文书房" width="100%" />
</p>

## 核心优势

- **独立创作引擎进程**：创作调度、SQLite 持久化与网络流式传输运行在独立 `utilityProcess` 中，与界面进程解耦，配合心跳监控、退出保护与单实例锁，长篇连写不卡界面、不丢草稿。
- **开箱即用网络与密钥隔离**：复用 Chromium 网络栈（`electron.net.fetch`），自动读取系统代理；API Key 经 Electron `safeStorage`（Windows DPAPI / Linux 系统密钥环）硬件级加密保存，绝不进入作品目录、前端页面或备份 ZIP。
- **高缓存命中编译引擎**：内置独立纯提示词编译包（静态 AST 边界校验零宿主依赖），支持 v3 语义分层布局与 v4 宏依赖静态化，提供 11 区块全透明审计与加权缓存命中统计。
- **三语原生界面与自动更新**：支持简体中文、繁體中文、English 实时切换，以及基于 GitHub Releases + SHA-256 校验的应用内自动更新。

## 快速使用

从 [GitHub Releases](https://github.com/shengxiao101/dragon-novel/releases) 下载对应平台产物（无需安装 Node.js）：

- **Windows 安装版**：`DragonNovel-Setup-<version>-x64.exe`（升级自动保留用户数据）
- **Windows 便携版**：`DragonNovel-Portable-<version>-x64.exe`
- **Linux AppImage**：`DragonNovel-Linux-<version>-x64.AppImage`
- **Linux 便携包**：`DragonNovel-Linux-<version>-x64.tar.gz`

首次打开后，进入「设置 → 模型连接」添加供应商卡片（填写 OpenAI-compatible 地址、API Key 并选择接口协议），拉取或填写模型 ID 并分配默认 / 设定 / 正文 / 校验用途，即可在书架新建作品或导入已有作品开始创作。

## Linux x64

在带图形桌面的 x86-64 Linux 上以普通用户运行，两种发行格式任选其一：

- **AppImage**：
  ```bash
  chmod +x DragonNovel-Linux-0.1.0-x64.AppImage
  ./DragonNovel-Linux-0.1.0-x64.AppImage
  ```
- **tar.gz 便携包**（保留解压后的完整目录并运行其中的 `dragon-novel`）：
  ```bash
  tar -xzf DragonNovel-Linux-0.1.0-x64.tar.gz
  ./DragonNovel-Linux-0.1.0-x64/dragon-novel
  ```

Linux 端默认启用 Chromium 沙箱，并使用系统密钥环（GNOME `libsecret` 或 KWallet）加密 API Key；密钥环未解锁时仍可正常浏览与编辑本地作品。创作中选择继续后台运行会最小化窗口，随时可从任务栏或窗口概览返回。

本机打包需 Linux x64 + Node.js 24，在 `desktop/` 下执行 `npm ci && npm run dist:linux`，产物输出至 `desktop/artifacts/`。

## 核心功能一览

| 模块 | 主要能力 |
| --- | --- |
| 我的书架 | 新建作品、AI 书名/灵感构思、检索、目录导入、流式 ZIP 备份恢复与作品管理 |
| 创作工坊 | 分卷 P0–P6 准备流、发送前提示词预览、候选生成/定向复核/检查报告与采纳 |
| 故事大纲 | 当前卷卷纲/单元/逐章设定编辑，集中管理全书起点、P0 方向卡与 P1 主线卡 |
| 正文书房 | 手写与草稿保护、连续生成/重写/选段续写、临时章纲、0/1/2 轮校验、思考/重连实时预览与断流片段保留 |
| 角色档案 | 角色卡管理、JSON/PNG（V1/V2/V3）三步导入与逐字段合并、本机 ComfyUI 角色立绘生成 |
| 世界与记忆 | 外部世界书导入/绑定/编辑、按卷与单元严格裁剪的 15 章单元记忆及重写自动失效重建 |
| 预设工坊 | 应用级全局预设库，按作品与用途独立绑定，支持跟随最新、锁定修订与副本编辑 |
| 审计与设置 | 11 区块提示词与最终 wire 审计、前缀对比、流式用量与缓存命中统计、通用规则/技能与三语亮暗主题 |

详细操作与规则见 [功能与操作指南](./docs/features.md)。

## 项目结构

```text
apps/
  desktop/               Electron 主进程、preload、独立创作引擎进程、自动更新与退出保护
  renderer/              React 19 + TypeScript 界面（按模块懒加载拆包）
packages/
  prompt-compiler/       独立纯提示词编译包（69 源码模块 + AST 静态边界校验）
  novel-contracts/       跨层共享数据、布局与用量契约
  novel-domain/          领域内核与桌面覆写层
  provider-gateway/      HTTP/SSE 适配、流式用量降级、模型目录探测与自动退避重连
  workflow-runtime/      桌面服务、事件与命令回执、全局预设库、提示词审计与流式备份恢复
  project-store/         作品文件与 SQLite WAL 存储入口
  error-core/            纯错误分类与简短提示文案
  app-errors/            跨进程错误归一化与脱敏
  app-utils/             有界 LRU 缓存等共享工具
  card-presentation/     角色卡面摘要投影
tools/                   引擎构建、AST 边界校验、图标核验、开发服务与端到端冒烟脚本
tests/                   自动化单元与集成回归测试套件
docs/                    架构、提示词编译与功能文档
```

## 本地开发与验证

```powershell
# 安装依赖并启动桌面开发模式
npm ci
npm run dev

# 仅启动浏览器界面预览（http://127.0.0.1:5178，密钥仅存内存）
npm run dev:web

# 类型检查 + 纯编译包 AST 边界检查
npm run check

# 全部单元与集成回归测试（隔离临时目录 + 本地模拟接口，不调用外部 API）
npm test

# 构建前端与引擎 / 生成未打包目录 / 打包 Windows 安装版与便携版
npm run build
npm run pack
npm run dist
```

需要针对桌面端或打包产物运行定向端到端冒烟时，可执行 `tools/smoke-*.mjs`（如 `node tools/smoke-packaged.mjs`、`node tools/smoke-prompt-audit.mjs --packaged`、`node tools/smoke-live-prose-desktop.mjs`）。

## 数据目录与许可

- **默认数据目录**：Electron 用户数据目录下的 `library`（可用 `DRAGON_DATA_HOME` 覆盖），包含应用级 `desktop.sqlite`、加密凭据 `secrets.enc.json` 与各作品独立目录及 WAL 运行库；备份 ZIP 不包含 API Key。
- **许可说明**：自有代码遵循 [MIT License](./LICENSE)；静态立绘、图标与字体等美术素材授权独立管理。
