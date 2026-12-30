# 构建与发布

## 下载与校验

在 GitHub 仓库的 [Releases](https://github.com/shengxiao101/dragon-novel/releases) 页面下载对应平台安装包以及同一版本的 `SHA256SUMS.txt`。请在下载目录执行以下命令核对文件哈希值：

```powershell
Get-FileHash -Algorithm SHA256 -LiteralPath .\DragonNovel-Setup-0.1.0-x64.exe
```

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
```

> 提示：Windows 安装包与便携版目前未使用商业发布者证书签名，首次运行如遇系统安全提示，核对来自官方 Releases 且 `SHA256SUMS.txt` 一致后再继续安装。

## 应用内更新

在「设置 → 基础设置」中可配置界面语言、浅色/深色外观和启动更新检查。GitHub Actions 构建时会自动注入 `GITHUB_REPOSITORY`（也可在本地构建前通过 `VITE_RELEASE_REPO` 指定正式仓库）。未内置仓库时，可手动填写可信的 GitHub 仓库网址或 `owner/repository`；留空时不会联网检查，手动指定的桌面更新源在安装前会弹出二次确认。

默认每次启动向 GitHub 查询一次最新正式 Release。查询不携带任何作品、提示词或模型凭据；关闭「启动时检查更新」后仍可随时手动检查。仅当对应平台的安装包版本更新且具备有效 SHA-256 摘要时，才启用「自动更新」。

- **Windows**：安装版通过静默安装程序平滑升级，便携版自动替换原可执行文件，升级前自动等待当前创作结束并保存修改。
- **Linux x64**：支持可写 AppImage 与按原目录名解压的 tar.gz 便携包（需系统具备 `/usr/bin/tar`）。升级时旧版本自动备份在同级 `.dragon-update-*` 目录，确认新版本正常后可自行清理。
- **Android**：下载完成后自动校验 SHA-256、包名、签名证书与递增 `versionCode`，通过系统安装器引导完成升级（首次需允许安装来自本应用的更新）。
- **发版资产命名规范**：保留各平台标准产物文件名（Android 为 `DragonNovel-Android-<版本号>.apk`，桌面端按文件名区分 `Setup`、`Portable`、`AppImage` 和 `tar.gz`）。统一 Git 标签用于聚合三平台发行，各端内部版本号独立比较；草稿与预发布版本不触发自动更新。

## 本地打包

先按[首页](../README.md)分别安装桌面端与安卓端依赖（各平台请在对应系统下独立执行 `npm ci`）：

- **Windows x64**：在 `desktop/` 执行 `npm run dist`，生成安装版、便携版并自动校验应用图标资源。
- **Linux x64**：在 `desktop/` 执行 `npm run dist:linux`，生成 AppImage 与 tar.gz 便携包。
- **Android**：在外层 `android/` 执行 `npm run build` 后运行 `npm run android` 生成 APK（Linux 下可进入 `android/android` 执行 `bash gradlew :app:assembleDebug`）。

版本信息分别来自 `desktop/package.json` 以及 `android/package.json`、`android/android/app/build.gradle`（升级 APK 时须递增 `versionCode` 并沿用原正式签名密钥）。

## 跨端一致性与往返验证

在仓库根目录执行 `node shared/verify.mjs` 即可校验两端共享快照与 Android 双版本号一致。两端构建完成后，可在 `android/` 下执行跨端 ZIP 双向往返自动化测试：

```powershell
node tools/build-test-fixtures.mjs
npm run android -- :app:testDebugUnitTest --tests "*FullPortTest.*ZIP preserves*"
node tools/test-desktop-roundtrip.mjs --source ../desktop
npm run android -- :app:testDebugUnitTest --tests "*FullPortTest.*desktop return archive*"
```

## GitHub Actions 自动化构建与发版

- **三平台 CI 工作流**：`Windows`、`Linux` 和 `Android` 工作流会在推送 `main`、提 PR 时按路径自动触发，也支持手动触发。Linux 工作流会在虚拟显示环境下同时解压校验 `tar.gz` 与 `AppImage`，验证完整启动、三语切换及中文正文持久化。
- **一键三平台聚合发版**：推送形如 `v0.1.0` 的标签后，`Prepare release draft` 会并行构建 Windows、Linux 和 Android 产物，完成 Android APK 对齐与签名校验，并自动在同一份 **Release 草稿** 下汇总上传双 EXE、AppImage、tar.gz、已签名 APK 及 `SHA256SUMS.txt`。
- **发布环境配置**：在仓库 `Settings → Environments` 创建 `release` 环境并配置 4 个签名机密：
  - `ANDROID_KEYSTORE_BASE64`（签名密钥库 `.jks` 的 Base64 内容）
  - `ANDROID_STORE_PASSWORD`
  - `ANDROID_KEY_ALIAS`
  - `ANDROID_KEY_PASSWORD`
- **发布前核查**：在打标签前建议先确认三平台 CI 工作流全部绿灯；Release 草稿生成后核对版本号与更新日志，确认无误再点击发布。请妥善离线备份 Android 正式签名密钥，切勿提交到仓库。
