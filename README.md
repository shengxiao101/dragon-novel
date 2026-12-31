<div align="center">
  <img src="desktop/public/dragon-mark.png" alt="龙娘代写" width="92" />

  <h1>龙娘代写 · Dragon Novel</h1>
  <p><strong>从一句灵感，到一部长篇。为真正写完一部小说而设计的本地优先跨平台 AI 创作工作台。</strong></p>

  <p>
    <a href="https://github.com/shengxiao101/dragon-novel/releases"><img src="https://img.shields.io/github/v/release/shengxiao101/dragon-novel?style=flat-square&color=6d5bd0&label=Release" alt="Release" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/releases"><img src="https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20Linux%20x64%20%7C%20Android-7c69c6?style=flat-square" alt="Platforms" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-10b981?style=flat-square" alt="MIT License" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/windows.yml"><img src="https://img.shields.io/github/actions/workflow/status/shengxiao101/dragon-novel/windows.yml?style=flat-square&label=Windows" alt="Windows CI" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/linux.yml"><img src="https://img.shields.io/github/actions/workflow/status/shengxiao101/dragon-novel/linux.yml?style=flat-square&label=Linux" alt="Linux CI" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/android.yml"><img src="https://img.shields.io/github/actions/workflow/status/shengxiao101/dragon-novel/android.yml?style=flat-square&label=Android" alt="Android CI" /></a>
  </p>

  <p>
    <strong>简体中文</strong> ·
    <a href="README_ZH-TW.md">繁體中文</a> ·
    <a href="README_EN.md">English</a>
  </p>

  <p>
    <a href="https://github.com/shengxiao101/dragon-novel/releases">下载安装</a> ·
    <a href="#界面预览">界面预览</a> ·
    <a href="#核心特性">核心特性</a> ·
    <a href="#快速开始">快速开始</a> ·
    <a href="desktop/docs/features.md">功能指南</a> ·
    <a href="desktop/docs/prompt-compiler.md">提示词与缓存引擎</a> ·
    <a href="android/README.md">Android 端说明</a>
  </p>

  <br />
  <img src="docs/screenshots/bookshelf.png" alt="龙娘代写 · 我的书架主界面" width="100%" />
  <p><sub>银白与浅紫主题的本地长篇创作书房 · 支持浅色/深色主题与三语原生界面</sub></p>
</div>

---

**龙娘代写（Dragon Novel）** 是一款专为长篇连载打造、**本地优先、全链路可控、原生跨三端（Windows / Linux / Android）** 的开源 AI 小说创作软件。

它不是简单的“聊天框生文工具”，而是针对长篇写作中最耗神、最容易崩盘的五大痛点——**写起来繁琐劳累、写长了吃书遗忘、上下文缓存频繁失效、手稿与断流风险、提示词黑盒不透明**——构建了一套从分卷规划、15 章单元记忆、酒馆资产兼容到连续正文写作与全透明提示词审计的完整本地工作台。

> [!NOTE]
> **完全本地优先，无任何付费项与第三方云端**：全部作品、设定、预设与草稿保存在本机 SQLite；API Key 经系统级硬件加密（Windows DPAPI / Linux 密钥环 / Android Keystore）保存，绝不进入作品目录、提示词或备份 ZIP。

## 界面预览

### 正文书房 · 专注长篇连写与容错

支持单章/多章连写、整章重写、选段续写、可选临时章纲与 0/1/2 轮自动校验；手写草稿独立缓冲保护，流式断流自动重连并保留已生成片段，绝不白费 Token。

<p align="center">
  <img src="docs/screenshots/prose-room.png" alt="龙娘代写 · 正文书房界面" width="100%" />
</p>

### 11 区块提示词审计 & Prompt Caching 前缀对比

每一次生成均可提前预览冻结后的 11 个逻辑区块与最终请求体；内置 **v3 语义分层布局 + v4 上下文策略**，生成后可逐条对比请求间前缀变化并统计加权缓存命中率，让每一分长篇 API 成本清清楚楚。

<p align="center">
  <img src="docs/screenshots/prompt-audit.png" alt="龙娘代写 · 11 区块提示词审计与缓存前缀对比" width="100%" />
</p>

### 酒馆资产直通 & 15 章单元记忆

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      <p align="center"><strong>全局预设工坊（兼容酒馆预设）</strong></p>
      <img src="docs/screenshots/presets-workshop.png" alt="全局预设工坊" width="100%" />
      <p><sub>对照 SillyTavern 1.18 源码语义对齐 Chat Completion 预设与 Prompt Manager 导出包；按作品默认、设定、正文、校验独立绑定，支持跟随最新或锁定修订版本。</sub></p>
    </td>
    <td width="50%" valign="top">
      <p align="center"><strong>15 章单元记忆 & 外部世界书</strong></p>
      <img src="docs/screenshots/unit-memory.png" alt="15 章单元记忆与外部世界书" width="100%" />
      <p><sub>正文窗口最多覆盖 44 章原文不截断，更早章节自动沉淀为结构化单元记忆，重写旧章自动失效重建；同步支持酒馆世界书导入与 <code>@@activate</code> / <code>@@dont_activate</code> 激活。</sub></p>
    </td>
  </tr>
</table>

<details>
  <summary><strong>展开查看：分卷故事大纲与逐章规划（P0–P6 准备流）</strong></summary>
  <br />
  <p align="center">
    <img src="docs/screenshots/story-outline.png" alt="故事大纲与分卷规划" width="100%" />
  </p>
  <p align="center"><sub>集中管理卷纲、15 章单元规划、逐章细纲与全书主线卡，第二卷起自动沿用全书基线设定。</sub></p>
</details>

### 原生 Android 端 · 免折腾 Termux，三端无缝接力

内置 **Kotlin 原生引擎 + QuickJS 同源编译内核 + 前台保活服务**，切后台依然稳健生成；通过带全量 SHA-256 校验的流式 ZIP 与 Windows / Linux 桌面端双向互通。

<p align="center">
  <img src="docs/screenshots/android-showcase.png" alt="龙娘代写 · 原生 Android 端三屏一览" width="100%" />
</p>

## 核心特性

| 能力方向 | 核心设计 |
| --- | --- |
| **长篇防吃书记忆** | 分卷 P0–P6 准备流（支持检查报告与定向复核改进）；正文最多带入 **44 章无截断原文**，历史章节滚动沉淀为 **15 章单元记忆**，重写旧章自动失效受影响记忆并在边界重建。 |
| **酒馆生态深度兼容** | 对照 **SillyTavern 1.18** 语义兼容 Chat Completion 预设、Prompt Manager 导出包、JSON/PNG（V1/V2/V3）角色卡三步提取与逐字段合并，以及外部世界书（含 `@@activate` 装饰器）与本地/局域网 ComfyUI 角色立绘。 |
| **缓存优先编译引擎** | 独立纯函数提示词编译器（AST 静态边界校验，零宿主耦合），**v3 消息分层 + v4 策略**自动对 `{{setvar}}/{{getvar}}` 常量做跨条目静态证明，并将 `{{random}}/{{time}}` 等易变宏与触发式世界书后置，保护上游缓存前缀。 |
| **全透明提示词审计** | 所见即所发：支持 11 区块原文、来源映射、最终请求体、多协议流式用量归一化（OpenAI / DeepSeek / Anthropic / Responses / Gemini）、请求间前缀 Diff 与加权缓存命中率统计。 |
| **写手级流式容错** | 连写、重写、选段续写、临时章纲与 0/1/2 轮校验；手写草稿独立缓冲防冲突；实时思考预览、断流退避重连与未完成片段保留。 |
| **三端原生与安全** | Windows / Linux（Electron 独立引擎进程 + SQLite WAL）与 Android（Kotlin + QuickJS + 前台保活）；系统级硬件密钥加密、三语原生界面与 SHA-256 校验自动更新。 |

## 三端能力对照

| 能力模块 | Windows / Linux x64 桌面端 | Android 原生端 |
| --- | --- | --- |
| 创作准备 | P0–P6 阶段流、发送前预览、检查报告与定向复核 | 分步工坊、检查报告、批量审阅与采纳 |
| 正文创作 | 连写、重写、选段续写、临时章纲、0/1/2 轮校验 | 连写、重写、校验、思考/实时预览与沉浸阅读排版 |
| 设定与资产 | 大纲、人物、世界书、15 章单元记忆、ComfyUI 立绘 | 资料速查、人物、世界书、单元记忆、远程 ComfyUI |
| 预设管理 | 应用级全局预设库，按作品与用途独立绑定 | 同款全局预设库，支持跟随最新与锁定版本 |
| 提示词审计 | 11 区块审计、最终请求查看、前缀对比与缓存命中统计 | 同源 11 区块分页审计、前缀对比与用量统计 |
| 本地引擎 | Electron 独立引擎进程、系统代理、SQLite WAL | Capacitor、Kotlin、QuickJS 同源内核、前台服务与 SQLite WAL |
| 跨端流转 | 流式导出与校验恢复完整 ZIP | 系统文件选择器导出与校验导入完整 ZIP |

## 快速开始

1. 前往 [Releases](https://github.com/shengxiao101/dragon-novel/releases) 下载对应平台安装包，并按 [校验说明](docs/release.md#下载与校验) 核对 `SHA256SUMS.txt`：
   - **Windows x64**：安装版（`Setup`）或免安装便携版（`Portable`）
   - **Linux x64**：`AppImage` 或 `tar.gz` 便携包
   - **Android**：签名 `APK`（Android 10 / API 29 及以上）
2. 打开 **设置 → 模型连接**，添加 OpenAI-compatible 供应商（API 地址与密钥），拉取或填写模型 ID，并分配默认 / 设定 / 正文 / 校验用途。
3. 在 **预设工坊 / 角色档案 / 世界与记忆** 导入现成的酒馆预设、角色卡或世界书（可选），再于 **我的书架** 新建故事（可让龙娘协助构思）并推进 **创作工坊**。
4. 进入 **正文书房** 开始写作、续写、重写或校验；跨设备写作时导出完整 ZIP 备份并在另一端导入，阅读或发文时可按章节范围导出 Markdown。

> [!TIP]
> Windows 发行包目前未使用商业发布者证书签名，首次运行如遇 SmartScreen 提示，请先对照官方 Releases 中的 `SHA256SUMS.txt` 核验哈希值后再继续，或直接从源码构建运行。

## 从源码运行

桌面端与安卓端分别维护独立的 `package-lock.json`，建议使用 **Node.js 24**。

<details>
  <summary><strong>展开查看：Windows / Linux 桌面端与 Android 端构建命令</strong></summary>

**Windows / Linux x64 桌面端**

```powershell
cd desktop
npm ci
npm run build
npm start
```

Linux x64 打包执行 `npm run dist:linux`，详见 [桌面端说明](desktop/README.md#linux-x64)。

**Android 端**（需 JDK 21、Android SDK 36 与 Build Tools 36.0.0，配置 `JAVA_HOME` 与 `ANDROID_HOME`）

```powershell
cd android
npm ci
npm run build
npm run android
```

</details>

## 项目结构与文档

| 路径 | 用途 |
| --- | --- |
| [desktop/](desktop/) | Windows / Linux 桌面端源码、独立提示词编译器、领域引擎与打包配置 |
| [android/](android/) | Android 前端、Kotlin 原生引擎与锁定的共享规则快照 |
| [shared/](shared/) | 三语界面词表、跨端更新模块与一致性校验脚本 |
| [desktop/docs/features.md](desktop/docs/features.md) | 完整功能与工作流操作指南 |
| [desktop/docs/prompt-compiler.md](desktop/docs/prompt-compiler.md) | 提示词编译器、11 区块结构、v3/v4 缓存布局与审计说明 |
| [desktop/docs/architecture.md](desktop/docs/architecture.md) | 桌面端进程模型、数据存储与流式容错架构 |
| [android/README.md](android/README.md) | Android 端架构、功能与构建说明 |
| [docs/release.md](docs/release.md) | 下载校验、应用内更新、本地打包与三平台发版流程 |

## 参与与反馈

- [贡献指南](CONTRIBUTING.md)：开发环境、跨端共享规则同步流程、三语规范与 PR 检查清单
- [安全策略](SECURITY.md)：本地安全边界、凭据保护机制与漏洞私密报告通道
- [Issues](https://github.com/shengxiao101/dragon-novel/issues)：提交问题或建议时请附平台、版本号、复现步骤与脱敏报错，切勿上传密钥或私人作品库

## 许可

本项目自有源代码遵循 [MIT License](LICENSE)。第三方开源组件保留其各自的许可与版权声明（例如 [Marked](desktop/packages/novel-domain/legacy/src/vendor/marked.LICENSE)）。随应用分发的静态立绘、图标与字体等美术素材版权与再分发授权独立于 MIT 代码许可。
