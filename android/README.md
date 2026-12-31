# 龙娘代写 · Android

Android 10（API 29）及以上的原生移动端长篇创作应用。基于 **Capacitor 8 + Kotlin 原生引擎 + QuickJS 同源编译内核 + SQLite WAL**，把桌面端完整的长篇规划、正文连写、提示词审计与资产管理带到手机上。

[仓库首页](../README.md) · [引擎架构设计](./docs/adr/001-android-engine.md) · [共享规则同步](../shared/README.md) · [构建与发布](../docs/release.md)

<p align="center">
  <img src="../docs/screenshots/android-showcase.png" alt="龙娘代写 · 原生 Android 端三屏一览" width="100%" />
</p>

## 核心优势

- **与桌面端 100% 同源的规则内核**：通过 QuickJS 运行与桌面端哈希锁定的同一套纯提示词编译、上下文组装、阶段门禁、候选用量与校验规则，在手机和电脑上获得完全一致的长篇创作体验。
- **Kotlin 原生引擎与后台保活**：网络流式请求（OkHttp）、SQLite WAL 持久化、幂等命令回执、流式 ZIP 备份与角色卡解码全部由 Kotlin 原生层承担，配合 Android 前台服务与进度通知，切后台依然稳健生成。
- **硬件级密钥安全**：模型与 ComfyUI API Key 经 Android Keystore AES-256-GCM 加密存储，不进入作品数据库、前端状态或备份文件。
- **为移动端打磨的写作与阅读体验**：原生统一处理状态栏、挖孔、手势导航与输入法避让；内置沉浸专注写作、中文输入法防误触发、40 章分页可搜索章节目录、书架题材筛选与多种纸色/行距/进度条滚读模式。
- **桌面端 ZIP 双向互通**：通过系统文件选择器导出与恢复完整作品 ZIP（含正文、设定、绑定预设、世界书、角色来源与立绘，全量 SHA-256 校验），随时在 Windows / Linux 与 Android 间切换写作。
- **三语原生界面与签名校验更新**：内置简体中文 / 繁體中文 / English 切换，支持从 GitHub Releases 检查更新，下载后自动校验 SHA-256、包名、签名证书与递增 `versionCode`。

## 功能总览

| 模块 | 主要能力 |
| --- | --- |
| 我的书架 | 新建作品、AI 书名/灵感构思、题材筛选与六套封面样式、续写进度直达、ZIP 导入导出 |
| 创作工坊 | 第一卷 P0–P6 / 后续卷 P2–P6 准备流、发送前预览、检查报告、自动复核改进、搜索/批量审阅与采纳 |
| 正文书房 | 独立草稿与自动保存、专注写作、单章/连写/重写、临时章纲、0/1/2 轮校验、思考与实时流式预览、沉浸阅读模式 |
| 资料速查 | 写作期随时弹出查阅全书与本卷设定、星标置顶与搜索高亮；大纲、人物、世界书、15 章单元记忆完整管理 |
| 角色与立绘 | JSON/PNG（V1/V2/V3）角色卡导入、提取/改编与逐字段合并；远程/局域网 ComfyUI 角色立绘生成 |
| 预设与审计 | 应用级全局预设库（按作品与用途独立绑定/锁定版本）；11 区块分页提示词审计、前缀对比与缓存命中统计 |
| 模型设置 | 多供应商多模型管理、模型目录搜索批量导入、草稿连接测试、流式用量开关与自动兼容降级 |

## 从源码构建

### 环境要求

- **Node.js**：22+（推荐 24）
- **JDK**：21（设置 `JAVA_HOME`）
- **Android SDK**：Platform 36（`platforms;android-36`）与 Build Tools `36.0.0`（设置 `ANDROID_HOME`）
- **工具链**：Gradle Wrapper 8.14.3、Kotlin 2.4.10、QuickJS-KT 1.0.15、Capacitor 8.6.0

### 构建命令

```powershell
cd android
npm ci
npm run build
npm run android
```

- `npm run build` 会编译内嵌 QuickJS 规则包、执行 TypeScript 类型检查、构建移动前端并同步到 Android 工程。
- `npm run android` 调用 Gradle 生成 APK 与 `SHA256SUMS.txt` 到 `android/artifacts/`（Linux/macOS 可在 `android/android` 执行 `bash gradlew :app:assembleDebug` 或 `:app:assembleRelease`）。
- 如需为 Gradle 指定代理，可设置环境变量 `DRAGON_GRADLE_PROXY=http://127.0.0.1:7890`。

## 自动化验证

```powershell
# TypeScript 检查与 QuickJS 共享规则基线测试
npm run check
npm test

# 构建测试夹具并运行原生 Kotlin 单元与集成回归
node tools/build-test-fixtures.mjs
node tools/build-android.mjs :app:testDebugUnitTest

# 跨端 ZIP 双向往返自动化测试（与 desktop/ 联调）
node tools/test-desktop-roundtrip.mjs --source ../desktop

# 移动前端界面与响应式回归测试
npm run dev
# 在另一终端执行：
node tools/smoke-ui.mjs
npm run test:ui-compat
```

## 共享规则架构

`android/vendor/shared` 保存与桌面端逐字节一致的锁定共享快照，由 `android/vendor/shared-manifest.json` 的 SHA-256 清单校验。修改上游共享规则后请按 [共享规则同步说明](../shared/README.md) 同步并校验。架构分层细节见 [ADR 001：Android 引擎边界](./docs/adr/001-android-engine.md)。
