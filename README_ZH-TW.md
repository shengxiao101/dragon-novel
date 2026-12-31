<div align="center">
  <img src="desktop/public/dragon-mark.png" alt="龍娘代寫" width="92" />

  <h1>龍娘代寫 · Dragon Novel</h1>
  <p><strong>從一句靈感，到一部長篇。為真正寫完一部小說而設計的本機優先跨平台 AI 創作工作台。</strong></p>

  <p>
    <a href="https://github.com/shengxiao101/dragon-novel/releases"><img src="https://img.shields.io/github/v/release/shengxiao101/dragon-novel?style=flat-square&color=6d5bd0&label=Release" alt="Release" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/releases"><img src="https://img.shields.io/badge/Platform-Windows%20x64%20%7C%20Linux%20x64%20%7C%20Android-7c69c6?style=flat-square" alt="Platforms" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-10b981?style=flat-square" alt="MIT License" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/windows.yml"><img src="https://img.shields.io/github/actions/workflow/status/shengxiao101/dragon-novel/windows.yml?style=flat-square&label=Windows" alt="Windows CI" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/linux.yml"><img src="https://img.shields.io/github/actions/workflow/status/shengxiao101/dragon-novel/linux.yml?style=flat-square&label=Linux" alt="Linux CI" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/android.yml"><img src="https://img.shields.io/github/actions/workflow/status/shengxiao101/dragon-novel/android.yml?style=flat-square&label=Android" alt="Android CI" /></a>
  </p>

  <p>
    <a href="README.md">简体中文</a> ·
    <strong>繁體中文</strong> ·
    <a href="README_EN.md">English</a>
  </p>

  <p>
    <a href="https://github.com/shengxiao101/dragon-novel/releases">下載安裝</a> ·
    <a href="#介面預覽">介面預覽</a> ·
    <a href="#核心特色">核心特色</a> ·
    <a href="#快速開始">快速開始</a> ·
    <a href="desktop/docs/features.md">功能指南</a> ·
    <a href="desktop/docs/prompt-compiler.md">提示詞與快取引擎</a> ·
    <a href="android/README.md">Android 端說明</a>
  </p>

  <br />
  <img src="docs/screenshots/bookshelf.png" alt="龍娘代寫 · 我的書架主介面" width="100%" />
  <p><sub>銀白與淺紫主題的本機長篇創作書房 · 支援淺色/深色主題與三語原生介面</sub></p>
</div>

---

**龍娘代寫（Dragon Novel）** 是一款專為長篇連載打造、**本機優先、全鏈路可控、原生跨三端（Windows / Linux / Android）** 的開源 AI 小說創作軟體。

它不只是簡單的對話框生文工具，而是針對長篇小說**創作繁瑣、寫長吃書、快取頻頻失效、草稿安全、提示詞黑盒**五大痛點，打造了涵蓋靈感構思、分卷大綱、人物檔案、世界觀、酒館資產相容、連續正文寫作與全透明提示詞審計的完整創作系統。

> [!NOTE]
> **完全本機優先，無任何付費項與第三方雲端**：全部作品、設定、預設與草稿皆存放於本機 SQLite；API Key 經系統級硬體加密（Windows DPAPI / Linux 金鑰環 / Android Keystore）保存，絕不進入作品目錄、提示詞或備份 ZIP。

## 介面預覽

### 正文書房 · 專注長篇連寫與容錯

支援單章/多章連寫、整章重寫、選段續寫、可選臨時章綱與 0/1/2 輪自動校驗；手寫草稿獨立緩衝保護，串流斷線自動重連並保留未完成片段，絕不浪費 Token。

<p align="center">
  <img src="docs/screenshots/prose-room.png" alt="龍娘代寫 · 正文書房介面" width="100%" />
</p>

### 11 區塊提示詞審計 & Prompt Caching 前綴對比

每次送出前皆可預覽凍結後的 11 區塊提示詞與最終請求體；內建 **v3 語義分層佈局 + v4 上下文策略**，生成後可逐條比對請求間前綴變化與加權快取命中率，清楚掌握每一筆 API 成本。

<p align="center">
  <img src="docs/screenshots/prompt-audit.png" alt="龍娘代寫 · 11 區塊提示詞審計與快取前綴對比" width="100%" />
</p>

### 酒館資產直通 & 15 章單元記憶

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      <p align="center"><strong>全域預設工坊（相容酒館預設）</strong></p>
      <img src="docs/screenshots/presets-workshop.png" alt="全域預設工坊" width="100%" />
      <p><sub>對照 SillyTavern 1.18 原始碼語義相容 Chat Completion 預設與 Prompt Manager 匯出包；依作品預設、設定、正文、校驗獨立綁定，支援跟隨最新或鎖定修訂版本。</sub></p>
    </td>
    <td width="50%" valign="top">
      <p align="center"><strong>15 章單元記憶 & 外部世界書</strong></p>
      <img src="docs/screenshots/unit-memory.png" alt="15 章單元記憶與外部世界書" width="100%" />
      <p><sub>正文視窗最多涵蓋 44 章原文不截斷，更早章節自動沉澱為結構化單元記憶，重寫舊章自動失效重建；同步支援酒館世界書匯入與 <code>@@activate</code> / <code>@@dont_activate</code> 啟動。</sub></p>
    </td>
  </tr>
</table>

<details>
  <summary><strong>展開檢視：分卷故事大綱與逐章規劃（P0–P6 準備流）</strong></summary>
  <br />
  <p align="center">
    <img src="docs/screenshots/story-outline.png" alt="故事大綱與分卷規劃" width="100%" />
  </p>
  <p align="center"><sub>集中管理卷綱、15 章單元規劃、逐章細綱與全書主線卡，第二卷起自動沿用全書基線設定。</sub></p>
</details>

### 原生 Android 端 · 免折騰 Termux，三端無縫接力

內建 **Kotlin 原生引擎 + QuickJS 同源編譯核心 + 前景保活服務**，切換背景依然穩健生成；透過具完整 SHA-256 校驗的串流 ZIP 與 Windows / Linux 桌面端雙向互通。

<p align="center">
  <img src="docs/screenshots/android-showcase.png" alt="龍娘代寫 · 原生 Android 端三屏一覽" width="100%" />
</p>

## 核心特色

| 能力方向 | 核心設計 |
| --- | --- |
| **長篇防吃書記憶** | 分卷 P0–P6 準備流（支援檢查報告與定向覆核改進）；正文最多帶入 **44 章無截斷原文**，歷史章節滾動沉澱為 **15 章單元記憶**，重寫舊章自動失效受影響記憶並於邊界重建。 |
| **酒館生態深度相容** | 對照 **SillyTavern 1.18** 語義相容 Chat Completion 預設、Prompt Manager 匯出包、JSON/PNG（V1/V2/V3）角色卡三步提取與逐欄位合併，以及外部世界書（含 `@@activate` 裝飾器）與本機/區網 ComfyUI 角色立繪。 |
| **快取優先編譯引擎** | 獨立純函式提示詞編譯器（AST 靜態邊界檢查，零宿主耦合），**v3 訊息分層 + v4 策略**自動對 `{{setvar}}/{{getvar}}` 常數做跨條目靜態證明，並將 `{{random}}/{{time}}` 等易變巨集與觸發式世界書後置，保護上游快取前綴。 |
| **全透明提示詞審計** | 所見即所發：支援 11 區塊原文、來源映射、最終請求體、多協定串流用量歸一化（OpenAI / DeepSeek / Anthropic / Responses / Gemini）、請求間前綴對比與加權快取命中率統計。 |
| **寫手級串流容錯** | 連寫、重寫、選段續寫、臨時章綱與 0/1/2 輪校驗；手寫草稿獨立緩衝防衝突；即時思考預覽、斷線退避重連與未完成片段保留。 |
| **三端原生與安全** | Windows / Linux（Electron 獨立引擎行程 + SQLite WAL）與 Android（Kotlin + QuickJS + 前景保活）；系統級硬體金鑰加密、三語原生介面與 SHA-256 校驗自動更新。 |

## 三端能力對照

| 能力模組 | Windows / Linux x64 桌面端 | Android 原生端 |
| --- | --- | --- |
| 創作準備 | P0–P6 階段流、送出前預覽、檢查報告與定向覆核 | 分步工坊、檢查報告、批次審閱與採納 |
| 正文創作 | 連寫、重寫、選段續寫、臨時章綱、0/1/2 輪校驗 | 連寫、重寫、校驗、思考/即時預覽與沉浸閱讀排版 |
| 設定與資產 | 大綱、人物、世界書、15 章單元記憶、ComfyUI 立繪 | 資料速查、人物、世界書、單元記憶、遠端 ComfyUI |
| 預設管理 | 應用級全域預設庫，依作品與用途獨立綁定 | 同款全域預設庫，支援跟隨最新與鎖定版本 |
| 提示詞審計 | 11 區塊審計、最終請求檢視、前綴對比與快取統計 | 同源 11 區塊分頁審計、前綴對比與用量統計 |
| 本機引擎 | Electron 獨立引擎行程、系統代理、SQLite WAL | Capacitor、Kotlin、QuickJS 同源核心、前景服務與 SQLite WAL |
| 跨端流轉 | 串流匯出與校驗還原完整 ZIP | 系統檔案選擇器匯出與校驗匯入完整 ZIP |

## 快速開始

1. 前往 [Releases](https://github.com/shengxiao101/dragon-novel/releases) 下載對應平台安裝包，並依 [校驗說明](docs/release.md#下载与校验) 核對 `SHA256SUMS.txt`：
   - **Windows x64**：安裝版（`Setup`）或免安裝可攜版（`Portable`）
   - **Linux x64**：`AppImage` 或 `tar.gz` 可攜包
   - **Android**：簽章 `APK`（Android 10 / API 29 以上）
2. 開啟 **設定 → 模型連線**，新增 OpenAI-compatible 供應商並分配預設 / 設定 / 正文 / 校驗用途。
3. 於 **預設工坊 / 角色檔案 / 世界與記憶** 匯入現成的酒館預設、角色卡或世界書（可選），再在 **我的書架** 建立新故事並推進 **創作工坊**。
4. 進入 **正文書房** 開始寫作、續寫、重寫或校驗；跨裝置換機前匯出完整 ZIP 備份並在另一端匯入。

> [!TIP]
> Windows 發行包目前未使用商業發佈者憑證簽章，首次執行若遇 SmartScreen 提示，請先對照官方 Releases 中的 `SHA256SUMS.txt` 核驗雜湊值後再繼續，或直接從原始碼建置執行。

## 從原始碼執行

兩個專案各自使用獨立的 `package-lock.json`，建議使用 **Node.js 24**。

<details>
  <summary><strong>展開檢視：Windows / Linux 桌面端與 Android 端建置指令</strong></summary>

**Windows / Linux x64 桌面端**

```powershell
cd desktop
npm ci
npm run build
npm start
```

Linux x64 打包請執行 `npm run dist:linux`，詳見 [桌面端說明](desktop/README.md#linux-x64)。

**Android 端**（需 JDK 21、Android SDK 36 與 Build Tools 36.0.0，設定 `JAVA_HOME` 與 `ANDROID_HOME`）

```powershell
cd android
npm ci
npm run build
npm run android
```

</details>

## 參與與回饋

- [貢獻指南](CONTRIBUTING.md)
- [安全策略](SECURITY.md)
- [Issues](https://github.com/shengxiao101/dragon-novel/issues)（回報時請附平台、版本號、復現步驟與去識別化錯誤訊息，切勿上傳金鑰或私人作品庫）

## 授權

本專案自有原始碼遵循 [MIT License](LICENSE)。第三方開源元件保留其各自授權聲明（例如 [Marked](desktop/packages/novel-domain/legacy/src/vendor/marked.LICENSE)）。隨應用提供之靜態立繪、圖示與字型等美術素材授權獨立於 MIT 程式碼授權。
