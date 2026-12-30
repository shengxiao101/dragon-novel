<div align="center">
  <img src="desktop/public/dragon-mark.png" alt="龍娘代寫" width="96" />

  <h1>龍娘代寫 · Dragon Novel</h1>
  <p><strong>從一句靈感，到一部長篇。為真正寫完一部小說而設計的本機優先跨平台 AI 創作工作台。</strong></p>

  <p>
    <a href="https://github.com/shengxiao101/dragon-novel/releases"><img src="https://img.shields.io/github/v/release/shengxiao101/dragon-novel?color=6d5bd0&label=release" alt="Release" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/releases"><img src="https://img.shields.io/badge/platform-Windows%20x64%20%7C%20Linux%20x64%20%7C%20Android-7c69c6" alt="Platforms" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT License" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/windows.yml"><img src="https://github.com/shengxiao101/dragon-novel/actions/workflows/windows.yml/badge.svg" alt="Windows CI" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/linux.yml"><img src="https://github.com/shengxiao101/dragon-novel/actions/workflows/linux.yml/badge.svg" alt="Linux CI" /></a>
    <a href="https://github.com/shengxiao101/dragon-novel/actions/workflows/android.yml"><img src="https://github.com/shengxiao101/dragon-novel/actions/workflows/android.yml/badge.svg" alt="Android CI" /></a>
  </p>

  <p>
    <a href="README.md">简体中文</a> |
    <strong>繁體中文</strong> |
    <a href="README_EN.md">English</a>
  </p>

  <p>
    <a href="https://github.com/shengxiao101/dragon-novel/releases">下載安裝</a> ·
    <a href="docs/release.md#下载与校验">校驗說明</a> ·
    <a href="desktop/docs/features.md">功能指南</a> ·
    <a href="desktop/docs/prompt-compiler.md">提示詞與快取引擎</a> ·
    <a href="android/README.md">Android 端說明</a> ·
    <a href="docs/release.md">建置與發佈</a>
  </p>
</div>

---

**龍娘代寫（Dragon Novel）** 是一款專為長篇連載打造、**本機優先、全鏈路可控、原生跨三端（Windows / Linux / Android）** 的開源 AI 小說創作軟體。

它不只是簡單的對話框生文工具，而是針對長篇小說**設定一致、不吃書、API 成本可控、草稿安全、全流程可審計**五大核心需求，打造了涵蓋靈感構思、分卷大綱、人物檔案、世界觀、逐章細綱、連續正文寫作、自動校驗與單元記憶的完整創作系統。

## 為什麼選擇龍娘代寫

- **長篇不崩設定的工程化創作流（P0–P6 + 15 章單元記憶）**
  依卷推進 P0 創作方向 → P1 全書主線 → P2 角色與關係 → P3 世界設定 → P4 本卷卷綱 → P5 單元規劃 → P6 逐章設定。正文寫作依卷與 15 章單元嚴格裁剪上下文，歷史章節自動沉澱為結構化單元記憶；重寫舊章時自動失效並於適當時機重建受影響記憶，寫到數百章依然脈絡清晰。
- **為 Prompt Caching 深度最佳化的獨立純提示詞編譯引擎**
  內建自研純函式提示詞編譯器（經靜態 AST 邊界檢查，零宿主/網路/隱式時鐘耦合），採用 **v3 語義分層訊息佈局 + 上下文策略 v4**，將穩定指令前綴、全書設定、歷史正文與易變動態巨集嚴格分離，並支援跨條目局部變數靜態證明與動態巨集後置，顯著提升上游快取命中率、降低長篇寫作成本。
- **全透明 11 區塊提示詞審計與前綴對比**
  每次送出前皆可預覽凍結後的 11 區塊提示詞與最終請求體；內建請求間前綴對比、多協定串流用量歸一化與加權快取命中率統計，清楚掌握每一次呼叫與快取效益。
- **寫手級正文控制與強容錯保護**
  支援單章/連寫、重寫、選段續寫、可選臨時章綱與 0/1/2 輪自動校驗。手寫稿件受獨立草稿緩衝與版本衝突保護；串流生成支援思考過程即時預覽、斷流自動退避重連與未完成片段保留。
- **開放相容主流創作資產與本機生圖**
  支援應用級全域預設庫（依作品與用途獨立綁定，可跟隨最新版或鎖定修訂）、JSON/PNG（V1/V2/V3）角色卡三步提取/改編與逐欄位合併、外部世界書編輯與動態啟動，以及本機或區網 ComfyUI 一鍵生成角色立繪。
- **三端原生體驗、完全本機優先與系統級金鑰安全**
  Windows / Linux 採用 Electron 獨立創作引擎行程 + SQLite WAL；Android 採用 Capacitor + Kotlin 原生引擎 + QuickJS 同源規則核心 + 前景保活服務，兩端共享同一套確定性編譯與門禁規則，透過具 SHA-256 校驗的串流 ZIP 無縫交換作品。API Key 經系統級安全儲存加密保存，不進入作品目錄與備份檔。
- **三語原生介面與一鍵自動更新**
  內建 **简体中文 / 繁體中文 / English** 三語介面（設定 → 基礎設定 → 介面語言），切換僅影響介面而不干擾作品與提示詞語言；支援淺色/深色主題與基於 GitHub Releases + SHA-256 校驗的應用內自動更新。

## 快速開始

1. 前往 [Releases](https://github.com/shengxiao101/dragon-novel/releases) 下載對應平台安裝包，並依 [校驗說明](docs/release.md#下载与校验) 核對 `SHA256SUMS.txt`：
   - **Windows x64**：安裝版（`Setup`）或免安裝可攜版（`Portable`）
   - **Linux x64**：`AppImage` 或 `tar.gz` 可攜包
   - **Android**：簽章 `APK`（Android 10 / API 29 以上）
2. 開啟 **設定 → 模型連線**，新增 OpenAI-compatible 供應商並設定預設 / 設定 / 正文 / 校驗用途。
3. 在 **我的書架** 建立新故事，進入 **創作工坊** 完成分卷準備與大綱規劃。
4. 進入 **正文書房** 開始寫作、續寫、重寫或校驗；跨裝置換機前匯出完整 ZIP 備份並在另一端匯入。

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

## 從原始碼執行

兩個專案各自使用獨立的 `package-lock.json`，建議使用 **Node.js 24**。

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

## 參與與回饋

- [貢獻指南](CONTRIBUTING.md)
- [安全策略](SECURITY.md)
- [Issues](https://github.com/shengxiao101/dragon-novel/issues)（回報時請附平台、版本號、復現步驟與去識別化錯誤訊息，切勿上傳金鑰或私人作品庫）

## 授權

本專案自有原始碼遵循 [MIT License](LICENSE)。第三方開源元件保留其各自授權聲明（例如 [Marked](desktop/packages/novel-domain/legacy/src/vendor/marked.LICENSE)）。隨應用提供之靜態立繪、圖示與字型等美術素材授權獨立於 MIT 程式碼授權。
