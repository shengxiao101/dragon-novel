<div align="center">
  <img src="desktop/public/dragon-mark.png" alt="Dragon Novel" width="96" />

  <h1>Dragon Novel · 龙娘代写</h1>
  <p><strong>From a single spark to a full-length novel. A local-first, cross-platform AI long-form writing studio engineered to help you finish your book.</strong></p>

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
    <a href="README_ZH-TW.md">繁體中文</a> |
    <strong>English</strong>
  </p>

  <p>
    <a href="https://github.com/shengxiao101/dragon-novel/releases">Downloads</a> ·
    <a href="docs/release.md#下载与校验">Verification</a> ·
    <a href="desktop/docs/features.md">User Guide</a> ·
    <a href="desktop/docs/prompt-compiler.md">Prompt &amp; Cache Engine</a> ·
    <a href="android/README.md">Android Guide</a> ·
    <a href="docs/release.md">Build &amp; Release</a>
  </p>
</div>

---

**Dragon Novel** is a local-first, cross-platform open-source AI studio purpose-built for **long-form fiction** on **Windows x64**, **Linux x64**, and **Android**.

Rather than a generic chat wrapper, Dragon Novel solves the hardest problems of long-form AI writing — **lore consistency, context drift, prompt caching cost, draft safety, and full prompt transparency** — through a structured volume workflow, a deterministic pure prompt compiler, and native engines across desktop and mobile.

## Why Dragon Novel

- **Structured Long-Form Workflow (P0–P6 + 15-Chapter Unit Memory)**
  Guide each volume from direction and overarching plotline through character sheets, worldbuilding trees, volume outlines, 15-chapter unit plans, and chapter plans. Prose generation strictly scopes context by volume and unit, rolling older chapters into structured unit summaries and automatically invalidating/rebuilding affected memories when earlier chapters are rewritten.
- **Prompt-Caching-First Pure Prompt Compiler**
  Powered by a standalone, AST-verified pure compiler (zero host, filesystem, network, or implicit clock coupling) with **v3 semantic message layout and context strategy v4**. Static instructions, global lore, chapter history, and volatile dynamic macros are cleanly separated — with cross-entry constant variable proofs and deferred dynamic macro placement to maximize upstream prompt cache hit rates and cut API token costs.
- **Transparent 11-Block Prompt Audit & Prefix Comparison**
  Inspect the exact frozen 11 logical prompt blocks and outbound wire payload before sending. Compare prefixes across requests down to the first changed message and logical source, with normalized multi-provider streaming usage and weighted cache-hit statistics.
- **Author-Grade Prose Control & Streaming Resilience**
  Draft sequentially, rewrite chapters, continue selected passages only, generate optional chapter outlines, and run 0/1/2 validation rounds. Manual edits stay protected by version-checked draft buffers; streaming handles reasoning previews, automatic exponential backoff reconnects, and interrupted fragment preservation.
- **Open Creative Asset Ecosystem & ComfyUI Portraits**
  Manage global preset libraries (per-project and per-role bindings with latest-tracking or revision pinning), import JSON/PNG character cards (V1/V2/V3) with three-step extract/adapt and field-level merge, edit and activate external lorebooks, and generate character portraits via local or LAN ComfyUI.
- **Native Three-Platform Parity & Hardware-Isolated Secrets**
  Electron utility-process engine + SQLite WAL on Windows/Linux; Capacitor + Kotlin native engine + QuickJS shared compiler kernel + foreground service on Android. Both platforms run the exact same deterministic compilation rules and exchange full projects via SHA-256 verified streaming ZIP archives. API keys are encrypted via Windows DPAPI, Linux keyring (libsecret / KWallet), or Android Keystore and never enter project folders or backups.
- **Built-In Tri-Lingual UI & Verified In-App Updates**
  Switch live between **English**, **Simplified Chinese**, and **Traditional Chinese** without altering manuscripts or prompt languages; includes light/dark themes and SHA-256 verified GitHub Releases auto-updates.

## Quick Start

1. Download your platform build from [Releases](https://github.com/shengxiao101/dragon-novel/releases) and verify its digest against `SHA256SUMS.txt`:
   - **Windows x64**: NSIS Installer (`Setup`) or Portable (`Portable`)
   - **Linux x64**: `AppImage` or portable `tar.gz`
   - **Android**: Signed `APK` (Android 10 / API 29+)
2. Open **Settings → Model Connections**, add an OpenAI-compatible provider, fetch or enter model IDs, and assign default/setting/prose/review roles.
3. Create a story from **Bookshelf** and progress through the **Creation Workshop** phases.
4. Write, revise, and validate in **Prose Room**. Export full ZIP backups to move between desktop and Android, or export Markdown by chapter range.

## Three-Platform Feature Parity

| Capability | Windows / Linux x64 Desktop | Android Native |
| --- | --- | --- |
| Preparation | P0–P6 workflow, pre-send preview, inspection reports & targeted repair | Step-by-step workshop, inspection reports, batch review & adoption |
| Prose | Sequential drafting, rewrite, selection continuation, chapter outlines & validation | Sequential drafting, rewrite, validation, live preview & reader layout |
| Assets | Outlines, characters, lorebooks, 15-chapter unit memories, ComfyUI portraits | Quick reference shelf, characters, lorebooks, unit memories, remote ComfyUI |
| Presets | Global preset library with per-project & per-role bindings | Same global library with latest-tracking & revision pinning |
| Prompt Audit | 11-block audit, wire inspection, prefix diff & cache hit stats | Shared 11-block paginated audit, prefix diff & usage stats |
| Local Runtime | Electron isolated engine process, system proxy, SQLite WAL | Capacitor, Kotlin, QuickJS shared kernel, foreground service & SQLite WAL |
| Exchange | Streaming ZIP export & verified restore | Native picker ZIP export & verified restore |

## Build from Source

Both workspaces maintain their own lockfile. **Node.js 24** is recommended.

**Desktop (Windows / Linux x64)**

```bash
cd desktop
npm ci
npm run build
npm start
```

Use `npm run dist:linux` on Linux x64 (see [desktop/README.md](desktop/README.md#linux-x64)).

**Android** (requires JDK 21, Android SDK 36, and Build Tools 36.0.0 with `JAVA_HOME` and `ANDROID_HOME` configured)

```bash
cd android
npm ci
npm run build
npm run android
```

## Contributing & Security

- [Contributing Guide](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Issues](https://github.com/shengxiao101/dragon-novel/issues) — include platform, app version, reproduction steps, and sanitized errors; never upload API keys or private manuscripts.

## License

First-party source code is licensed under the [MIT License](LICENSE). Third-party open-source components retain their respective license notices (e.g., [Marked](desktop/packages/novel-domain/legacy/src/vendor/marked.LICENSE)). Bundled static artwork, icons, and fonts are governed separately from the MIT code license.
