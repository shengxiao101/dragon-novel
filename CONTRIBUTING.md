# 贡献指南 / Contributing to Dragon Novel

> [简体中文](#如何参与贡献) · [English](#how-to-contribute)

感谢你关注 **龙娘代写（Dragon Novel）**！欢迎提交问题反馈、多语言翻译改进、文档完善以及桌面端/安卓端代码修复。

## 如何参与贡献

### 报告问题与提出建议

- 提交前请先在 [Issues](https://github.com/shengxiao101/dragon-novel/issues) 搜索是否已有相似讨论。
- 报告缺陷时请附上**平台**（Windows / Linux x64 / Android）、**应用版本号**、**复现步骤**和**脱敏后的报错信息**。
- **切勿上传** API Key、未脱敏的本地数据库、包含私人稿件的作品 ZIP 备份或签名密钥库。
- 发现安全漏洞请不要公开提 Issue，请参阅 [SECURITY.md](SECURITY.md)。

### 仓库结构与修改边界

| 目录 | 说明 | 编辑原则 |
| --- | --- | --- |
| `desktop/` | Windows / Linux 桌面端（Electron + React + SQLite）与共享规则上游 | 领域修改写在 `desktop/packages/novel-domain/overrides/`；独立提示词编译器位于 `desktop/packages/prompt-compiler/` |
| `android/` | Android 端（Capacitor + Kotlin + QuickJS）与移动界面 | `android/vendor/shared/**` 为锁定快照，**请勿手动编辑**，须通过同步脚本更新 |
| `shared/` | 三语界面词表（`messages.json`）、更新检测与跨端校验脚本 | 修改用户可见界面文案时同步维护三语词条 |
| `docs/` | 构建与三平台发版说明 | 保持与实际构建脚本、工作流一致 |

> 注意：`desktop/packages/novel-domain/legacy/**` 与 `android/vendor/shared/**` 均由脚本同步并做 SHA-256 锁定校验，请勿直接手工改动或转换行尾（仓库 `.gitattributes` 使用 `* -text` 保证跨平台字节哈希一致）。

### 本地开发环境

- **桌面端**：Node.js 24
- **Android 端**：Node.js 24、JDK 21、Android SDK Platform 36、Build Tools 36.0.0（需配置 `JAVA_HOME` 与 `ANDROID_HOME`）

两个工程各自维护独立的 `package-lock.json`，请分别安装依赖：

```powershell
# 1. 桌面端
cd desktop
npm ci
npm run build
npm run check
npm test

# 2. Android 端（回到仓库根目录后）
cd android
npm ci
npm run build
npm run check
npm test
```

### 修改共享规则后的同步流程

修改 `desktop/packages/prompt-compiler`、`novel-contracts`、`novel-domain/overrides`、`card-presentation`、`error-core`、`app-errors` 或 `worldbook-editing.mjs` 后，请在**仓库根目录**依次执行：

```powershell
npm --prefix desktop run prepare:engine
node android/tools/sync-shared.mjs --source desktop
node shared/verify.mjs --built
npm --prefix android run build
```

如需升级 Android 版本号，请同时更新 `android/package.json` 的 `version` 与 `android/android/app/build.gradle` 的 `versionName`（及递增 `versionCode`），`shared/verify.mjs` 会强制校验两处一致。

### 多语言（i18n）规范

界面支持 **简体中文（`zh-CN`）**、**繁體中文（`zh-TW`）** 与 **English（`en`）**：

1. 用户可见文案统一通过 `shared/language.mjs` 的 `t(...)` 包裹，并在 `shared/messages.json` 中补齐 `[繁體中文, English]` 两条翻译。
2. 必须原样保留 `{0}`、`{1}` 等占位符以及 `{{user}}`、`{{char}}` 等模板宏字面量。
3. 桌面原生弹窗与托盘文案位于 `desktop/apps/desktop/native-language.mjs`，新增原生文案时同步补齐。
4. 切换语言只影响应用界面，不改动用户作品、预设与模型提示词内容。

### 提交 Pull Request 流程

1. 较大改动或新功能建议先开 Issue 讨论方案。
2. 从 `main` 拉出聚焦单一主题的分支（如 `fix/android-stream-retry`、`feat/reader-theme`）。
3. 推荐使用 [Conventional Commits](https://www.conventionalcommits.org/) 提交信息格式（如 `fix(desktop): ...`、`feat(android): ...`、`docs: ...`）。
4. 提交前请确保改动已本地验证并通过以下检查：
   - [ ] `node shared/verify.mjs`（若修改了构建/共享模块则运行 `node shared/verify.mjs --built`）
   - [ ] `node --test shared/language.test.mjs shared/updates.test.mjs`
   - [ ] 修改桌面端时：`cd desktop && npm run check && npm test`
   - [ ] 修改 Android 端时：`cd android && npm run check && npm test`，修改 Kotlin/Gradle 代码时补跑 `:app:testDebugUnitTest`
   - [ ] 未提交本机临时文件、测试截图、数据库、密钥或安装包

---

## How to Contribute

Thank you for your interest in **Dragon Novel**! Bug reports, localization improvements, documentation fixes, and pull requests for Desktop (Windows / Linux) and Android are all welcome.

### Reporting Issues

- Please search existing [Issues](https://github.com/shengxiao101/dragon-novel/issues) before opening a new one.
- Include your platform (Windows / Linux x64 / Android), app version, reproduction steps, and sanitized error details.
- **Never attach** API keys, private manuscripts, unredacted backup ZIPs, or signing keystores.
- For security vulnerabilities, please follow [SECURITY.md](SECURITY.md) instead of opening a public issue.

### Repository Layout & Editing Rules

- `desktop/` — Windows / Linux Electron desktop app and upstream shared compiler/domain sources. Put domain overrides in `desktop/packages/novel-domain/overrides/` rather than hand-editing `legacy/`.
- `android/` — Capacitor + Kotlin + QuickJS Android client. Never hand-edit `android/vendor/shared/**`; regenerate it with `node android/tools/sync-shared.mjs --source desktop`.
- `shared/` — Tri-lingual UI message catalog (`messages.json`), release update client, and cross-platform consistency checker (`verify.mjs`).
- Preserve line endings (`.gitattributes` enforces `* -text` because snapshots and compiler baselines rely on exact byte SHA-256 hashes).

### Shared Rules Sync & Verification

When modifying shared packages (`desktop/packages/prompt-compiler`, `novel-contracts`, `novel-domain/overrides`, `card-presentation`, `error-core`, `app-errors`, or `worldbook-editing.mjs`), run from the repository root:

```bash
npm --prefix desktop run prepare:engine
node android/tools/sync-shared.mjs --source desktop
node shared/verify.mjs --built
npm --prefix android run build
```

Before opening a PR, please verify:

- `node shared/verify.mjs` (or `--built` after engine builds) passes
- `node --test shared/language.test.mjs shared/updates.test.mjs` passes
- Desktop changes pass `npm run check` and `npm test` in `desktop/`
- Android changes pass `npm run check`, `npm test` in `android/`, and `:app:testDebugUnitTest` when Kotlin/Gradle files are touched
- All new user-facing strings use `t(...)` and include both `zh-TW` and `en` entries in `shared/messages.json` with matching placeholders
