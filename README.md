<div align="center">
  <img src="desktop/public/dragon-mark.png" alt="龙娘代写" width="96" />

  <h1>龙娘代写 · Dragon Novel</h1>
  <p><strong>从一句灵感，到一部长篇。为真正写完一部小说而设计的本地优先跨平台 AI 创作工作台。</strong></p>

  <p>
    <a href="https://github.com/shengxiao101/dragon-novel/releases"><img src="https://img.shields.io/github/v/release/shengxiao101/dragon-novel?color=6d5bd0&label=release" alt="Release" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/releases"><img src="https://img.shields.io/badge/platform-Windows%20x64%20%7C%20Linux%20x64%20%7C%20Android-7c69c6" alt="Platforms" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT License" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/windows.yml"><img src="https://github.com/shengxiao101/dragon-novel/actions/workflows/windows.yml/badge.svg" alt="Windows CI" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/linux.yml"><img src="https://github.com/shengxiao101/dragon-novel/actions/workflows/linux.yml/badge.svg" alt="Linux CI" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/android.yml"><img src="https://github.com/shengxiao101/dragon-novel/actions/workflows/android.yml/badge.svg" alt="Android CI" /></a>
  </p>

  <p>
    <strong>简体中文</strong> |
    <a href="README_ZH-TW.md">繁體中文</a> |
    <a href="README_EN.md">English</a>
  </p>

  <p>
    <a href="https://github.com/shengxiao101/dragon-novel/releases">下载安装</a> ·
    <a href="docs/release.md#下载与校验">校验说明</a> ·
    <a href="desktop/docs/features.md">功能指南</a> ·
    <a href="desktop/docs/prompt-compiler.md">提示词与缓存引擎</a> ·
    <a href="android/README.md">Android 端说明</a> ·
    <a href="docs/release.md">构建与发布</a>
  </p>
</div>

---

**龙娘代写（Dragon Novel）** 是一款专为长篇连载打造、**本地优先、全链路可控、原生跨三端（Windows / Linux / Android）** 的开源 AI 小说创作软件。

它不是简单的“聊天框生成文字”，而是围绕长篇小说**设定一致、不吃书、成本可控、草稿安全、全流程可审计**五大痛点，构建了从灵感构思、分卷大纲、人物档案、世界观、逐章细纲到连续正文写作、自动校验与单元记忆的完整创作系统。

## 为什么选择龙娘代写

- **长篇不崩设定的工程化创作流（P0–P6 + 15 章单元记忆）**
  按卷推进 P0 创作方向 → P1 全书主线 → P2 角色与关系 → P3 世界设定 → P4 本卷卷纲 → P5 单元规划 → P6 逐章设定。正文写作自动按卷与 15 章单元严格裁剪上下文，历史章节滚动沉淀为结构化单元记忆；重写旧章时自动使受影响记忆失效并在合适节点重建，写到数百章依然脉络清晰。
- **为 Prompt Caching 深度优化的独立纯提示词编译引擎**
  内置自研纯函数提示词编译器（静态 AST 边界校验，零宿主/网络/隐式时钟耦合），采用 **v3 语义分层消息布局 + 上下文策略 v4**，将稳定指令前缀、全书设定、历史正文与易变动态宏严格分离，并支持跨条目局部变量静态证明与动态宏后置——大幅提升上游上下文缓存命中率，显著降低长篇 API 费用。
- **全透明的 11 区块提示词审计与前缀对比**
  每一次生成前都可完整预览冻结后的 11 块提示词与最终请求体；内置请求间前缀对比（精确到共同前导消息数与首次变化来源）、多协议流式用量归一化及加权缓存命中率统计，让你清楚看见发给模型的每一个字和每一笔缓存节省。
- **写手级正文控制与强容错保护**
  支持单章/连写、重写、选段续写、可选临时章纲与 0/1/2 轮自动校验。手写稿件受独立草稿缓冲与版本冲突保护；流式生成支持思考过程实时预览、断流自动退避重连与未完成片段保留，绝不因网络抖动白费 Token 或丢失已有文字。
- **开放兼容主流创作资产与本地生图**
  支持应用级全局预设库（按作品与用途独立绑定，可跟随最新版或锁定修订）、JSON/PNG（V1/V2/V3）角色卡三步提取/改编与逐字段合并、外部世界书编辑与动态激活，以及本机或局域网 ComfyUI 一键生成角色立绘。
- **三端原生体验、完全本地优先与系统级密钥安全**
  Windows / Linux 采用 Electron 独立创作引擎进程 + SQLite WAL；Android 采用 Capacitor + Kotlin 原生引擎 + QuickJS 同源规则内核 + 前台保活服务，两端共享同一套确定性编译与门禁规则，通过带 SHA-256 校验的流式 ZIP 无缝流转作品。全部作品不经第三方云端，API Key 经系统级安全存储（Windows DPAPI / Linux 密钥环 / Android Keystore）硬件隔离加密，绝不进入作品目录或备份包。
- **三语原生界面与一键自动更新**
  内置 **简体中文 / 繁體中文 / English** 三语界面（设置 → 基础设置 → 界面语言），切换只影响界面而不干扰作品、预设与提示词语言；支持浅色/深色主题与基于 GitHub Releases + SHA-256 校验的应用内自动更新。

## 快速开始

1. 前往 [Releases](https://github.com/shengxiao101/dragon-novel/releases) 下载对应平台安装包，并按 [校验说明](docs/release.md#下载与校验) 核对 `SHA256SUMS.txt`：
   - **Windows x64**：安装版（`Setup`）或免安装便携版（`Portable`）
   - **Linux x64**：`AppImage` 或 `tar.gz` 便携包
   - **Android**：签名 `APK`（Android 10 / API 29 及以上）
2. 打开 **设置 → 模型连接**，添加 OpenAI-compatible 供应商（API 地址与密钥），拉取或填写模型 ID，并分配默认 / 设定 / 正文 / 校验用途。
3. 在 **我的书架** 新建故事（填写灵感或让龙娘协助构思），进入 **创作工坊** 按阶段完成全书与分卷规划。
4. 进入 **正文书房** 开始写作、续写、重写或校验。跨设备写作时导出完整 ZIP 备份并在另一端导入；阅读或发文时可按章节范围导出 Markdown。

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

## 从源码运行

桌面端与安卓端分别维护独立的 `package-lock.json`，建议使用 **Node.js 24**。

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
