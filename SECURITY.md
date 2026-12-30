# 安全策略 / Security Policy

> [简体中文](#支持的版本) · [English](#supported-versions)

## 支持的版本

仅最新发布的版本会获得安全修复更新。

| 平台与版本 | 是否受支持 |
| --- | --- |
| Windows / Linux x64 最新正式版 | ✅ 支持 |
| Android 最新正式版 | ✅ 支持 |
| 历史旧版本或未签名调试包 | ❌ 不支持 |

## 架构与威胁模型

**龙娘代写（Dragon Novel）** 是一款完全本地优先的开源小说创作客户端（Windows / Linux 基于 Electron，Android 基于 Capacitor + Kotlin + QuickJS）：

- **无自建云端后端**：作品数据、设定与审计记录全部保存在用户设备本地 SQLite 中，不收集遥测数据。
- **桌面端进程隔离**：渲染进程开启 `contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`，限制页面导航与新窗口打开；Linux 端拒绝在 `--no-sandbox` 下启动；主进程 IPC 校验调用来源主帧。
- **凭据隔离存储**：模型与 ComfyUI API Key 在 Windows 经 DPAPI（`safeStorage`）、在 Linux 经系统密钥环（仅允许 `gnome_libsecret` / `kwallet`，拒绝明文 `basic_text`）、在 Android 经 Android Keystore AES-256-GCM 加密存储，不写入作品目录、ZIP 备份或前端页面。
- **纯提示词编译器边界**：`desktop/packages/prompt-compiler` 经 AST 静态边界校验禁止访问宿主、文件系统、网络和隐式系统时间/随机数。

## 安全范围

### 在安全报告范围内（跨信任边界输入）

以下来自外部或用户导入的不可信输入若能触发越权、代码执行、凭据泄露、任意文件读写或拒绝服务，均在安全报告范围内：

1. **导入文件与归档处理**：
   - ZIP 作品备份导入/恢复（路径穿越、软链接逃逸、压缩炸弹、清单与 SHA-256 校验绕过）
   - JSON / PNG 角色卡导入（V1/V2/V3 文本块解压与大小边界）
   - 外部预设、世界书与 ComfyUI API 工作流导入解析
2. **远程网络响应处理**：
   - 模型 API 的 HTTP / SSE 响应与重定向拦截、单行/总响应体上限绕过
   - ComfyUI 远端接口与 PNG 立绘下载校验
3. **应用内自动更新链路**：
   - 更新源仓库校验绕过、SHA-256 摘要校验绕过
   - 桌面端安装包/便携版/AppImage/tar.gz 替换时的路径或权限提权问题
   - Android APK 下载、包名、签名证书与 `versionCode` 校验绕过
4. **渲染层到宿主层越权**：
   - 通过不可信输入（例如恶意世界书、角色卡、模型输出或导入文档）触发 XSS 并进一步触达高权限 IPC / 原生桥接能力
5. **本地密钥与敏感数据泄露**：
   - API Key 意外写入作品目录、日志、提示词审计记录、导出文件或备份 ZIP

### 不在范围内

- 攻击者已具备本机管理员/物理访问权限，或通过 DevTools / 自行修改本地安装包直接调用内部接口。
- 用户主动配置了不可信的第三方 API 接口、恶意自定义 ComfyUI 地址或非官方手动更新源并确认安装。
- 上游大模型服务商本身的内容策略、可用性或计费问题。
- 缺少付费商业 Windows 代码签名证书导致的 SmartScreen 未知发布者提示（已知交付边界，详见 [docs/release.md](docs/release.md)）。

## 如何报告安全漏洞

**请勿在公开 Issue 或讨论区披露未修复的安全漏洞。**

请通过 GitHub 私有安全漏洞报告通道提交：

- **提交入口**：<https://github.com/shengxiao101/dragon-novel/security/advisories/new>

报告时建议提供：

1. 受影响的平台与版本号；
2. 漏洞位置、复现步骤或最小化验证样例（PoC）；
3. 潜在影响评估及（如有）修复建议。

> 请勿在报告中附带真实 API Key、私人作品稿件或未脱敏数据库。我们会在收到报告后尽快确认、评估并发布修复版本。

---

## Supported Versions

Only the latest release for each platform receives security updates.

| Platform & Version | Supported |
| --- | --- |
| Latest Windows / Linux x64 release | ✅ Yes |
| Latest Android release | ✅ Yes |
| Older releases / unsigned debug builds | ❌ No |

## Threat Model

**Dragon Novel** is a local-first writing application (Electron on Windows/Linux, Capacitor + Kotlin + QuickJS on Android) with no project-operated cloud backend and no telemetry.

- **Desktop isolation**: `contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, restricted navigation/popups, main-frame IPC sender checks, and refusal to start under `--no-sandbox` on Linux.
- **Credential storage**: API keys are encrypted via Windows DPAPI (`safeStorage`), Linux system keyring (`gnome_libsecret` / `kwallet` only; `basic_text` is rejected), or Android Keystore (AES-256-GCM). Keys are never saved into project directories, backups, or renderer storage.
- **Compiler boundary**: `desktop/packages/prompt-compiler` is statically AST-checked to exclude host APIs, filesystem, network, and implicit clock/randomness.

## Scope

### In Scope

Vulnerabilities triggered by untrusted inputs crossing a trust boundary:

- **Imported archives & files**: ZIP backup restore (path traversal, symlink escape, zip bombs, manifest/SHA-256 bypass), JSON/PNG character cards (decompression & size bounds), presets, worldbooks, and ComfyUI workflows.
- **Remote network responses**: Model API HTTP/SSE handling, redirect blocking, response size limits, ComfyUI responses, and portrait image validation.
- **In-app updater**: Repository validation, SHA-256 verification, desktop update staging/replacement path safety, and Android APK package/signature/`versionCode` verification.
- **Untrusted content reaching privileged IPC / native bridge** (e.g., XSS from imported materials or model output leading to privileged host actions).
- **Credential leakage** into project files, logs, prompt audits, or backup ZIPs.

### Out of Scope

- Attacks requiring local code modification, DevTools access, or pre-existing control over the user's OS account.
- User-configured untrusted model endpoints, ComfyUI hosts, or manually entered untrusted update repositories after explicit confirmation.
- Missing commercial Windows Authenticode code-signing certificates (documented in [docs/release.md](docs/release.md)).

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues.**

Use GitHub's Private Vulnerability Reporting:

- <https://github.com/shengxiao101/dragon-novel/security/advisories/new>

Include the affected platform/version, reproduction steps or minimal PoC, and potential impact. Do not include real API keys or private manuscripts.
