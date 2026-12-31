<div align="center">
  <img src="desktop/public/dragon-mark.png" alt="Dragon Novel" width="92" />

  <h1>Dragon Novel · 龙娘代写</h1>
  <p><strong>From a single spark to a full-length novel. A local-first, cross-platform AI long-form writing studio engineered to help you finish your book.</strong></p>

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
    <a href="README_ZH-TW.md">繁體中文</a> ·
    <strong>English</strong>
  </p>

  <p>
    <a href="https://github.com/shengxiao101/dragon-novel/releases">Downloads</a> ·
    <a href="#interface-showcase">Showcase</a> ·
    <a href="#core-features">Features</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="desktop/docs/features.md">User Guide</a> ·
    <a href="desktop/docs/prompt-compiler.md">Prompt &amp; Cache Engine</a> ·
    <a href="android/README.md">Android Guide</a>
  </p>

  <br />
  <img src="docs/screenshots/bookshelf.png" alt="Dragon Novel — Bookshelf Home" width="100%" />
  <p><sub>Local-first long-form writing studio · Built-in Light/Dark themes and live tri-lingual UI</sub></p>
</div>

---

**Dragon Novel** is a local-first, cross-platform open-source AI studio purpose-built for **long-form fiction** on **Windows x64**, **Linux x64**, and **Android**.

Rather than a generic chat wrapper, Dragon Novel solves the hardest problems of long-form AI writing — **tedious manual context juggling, lore drift, broken prompt caches, draft safety, and opaque prompts** — through a structured volume workflow, SillyTavern asset compatibility, a deterministic pure prompt compiler, and native engines across desktop and mobile.

> [!NOTE]
> **100% Local-First & Free (MIT)**: All manuscripts, lore, presets, and drafts stay in local SQLite with zero cloud servers or telemetry. API keys are hardware-encrypted via Windows DPAPI, Linux keyring, or Android Keystore and never enter project directories, prompts, or ZIP backups.

## Interface Showcase

### Prose Room · Long-Form Drafting & Resilience

Draft single or sequential chapters, rewrite, continue selected passages, generate optional chapter outlines, and run 0/1/2 validation rounds — backed by isolated draft buffers, streaming reconnects, and interrupted fragment preservation.

<p align="center">
  <img src="docs/screenshots/prose-room.png" alt="Dragon Novel — Prose Room" width="100%" />
</p>

### 11-Block Prompt Audit & Prompt Caching Prefix Diff

Inspect all 11 frozen logical prompt blocks and the exact outbound wire payload before sending. Powered by **v3 semantic message layout + context strategy v4**, with cross-request prefix comparison and weighted cache hit-rate analytics.

<p align="center">
  <img src="docs/screenshots/prompt-audit.png" alt="Dragon Novel — 11-Block Prompt Audit & Cache Prefix Diff" width="100%" />
</p>

### SillyTavern Asset Compatibility & 15-Chapter Unit Memory

<table width="100%">
  <tr>
    <td width="50%" valign="top">
      <p align="center"><strong>Global Preset Workshop (SillyTavern Compatible)</strong></p>
      <img src="docs/screenshots/presets-workshop.png" alt="Global Preset Workshop" width="100%" />
      <p><sub>Aligned with SillyTavern 1.18 Chat Completion presets and Prompt Manager bundles; bind independently per project and role (default / setting / prose / review) with latest-tracking or revision pinning.</sub></p>
    </td>
    <td width="50%" valign="top">
      <p align="center"><strong>15-Chapter Unit Memory &amp; External Lorebooks</strong></p>
      <img src="docs/screenshots/unit-memory.png" alt="15-Chapter Unit Memory &amp; Lorebooks" width="100%" />
      <p><sub>Keeps up to 44 recent chapters un-truncated while rolling older units into structured memories that automatically invalidate and rebuild on chapter rewrites; imports SillyTavern worldbooks with <code>@@activate</code> / <code>@@dont_activate</code> decorators.</sub></p>
    </td>
  </tr>
</table>

<details>
  <summary><strong>View more: Volume Story Outline &amp; Chapter Planning (P0–P6 Workflow)</strong></summary>
  <br />
  <p align="center">
    <img src="docs/screenshots/story-outline.png" alt="Story Outline &amp; Volume Planning" width="100%" />
  </p>
  <p align="center"><sub>Manage volume outlines, 15-chapter unit plans, chapter beats, and book-wide P0/P1 baselines in one unified workspace.</sub></p>
</details>

### Native Android App · No Termux Needed, Seamless ZIP Sync

Powered by a **Kotlin native engine + QuickJS shared deterministic compiler kernel + foreground keep-alive service**, so generation continues reliably in the background and syncs bidirectionally with Windows/Linux via SHA-256 verified ZIP archives.

<p align="center">
  <img src="docs/screenshots/android-showcase.png" alt="Dragon Novel — Android Native Three-Screen Showcase" width="100%" />
</p>

## Core Features

| Area | Highlights |
| --- | --- |
| **Long-Form Memory** | Volume-based P0–P6 preparation with inspection reports and targeted repair; up to **44 un-truncated chapters** in prose context plus **15-chapter unit memories** that auto-invalidate and rebuild when earlier chapters change. |
| **SillyTavern Ecosystem** | Aligned with **SillyTavern 1.18** semantics for Chat Completion presets, Prompt Manager bundles, three-step JSON/PNG (V1/V2/V3) character card import with field-level merge, external lorebooks (`@@activate`), and local/LAN ComfyUI portrait generation. |
| **Caching-First Compiler** | Standalone AST-verified pure prompt compiler (zero host coupling); **v3 layout + v4 strategy** statically proves `{{setvar}}/{{getvar}}` constants and defers volatile macros (`{{random}}/{{time}}`) & triggered lorebooks to protect upstream prefix caches. |
| **Transparent Audit** | What-you-preview-is-what-you-send: inspect 11 logical blocks, source mappings, outbound wire payloads, multi-provider usage normalization (OpenAI / DeepSeek / Anthropic / Responses / Gemini), prefix diffs, and weighted cache hit rates. |
| **Author-Grade Control** | Sequential drafting, rewrites, selection continuation, optional chapter outlines, 0/1/2 validation rounds, conflict-safe draft buffers, reasoning previews, backoff reconnects, and partial fragment retention. |
| **Three-Platform Parity** | Electron isolated engine + SQLite WAL on Windows/Linux; Kotlin + QuickJS + foreground service on Android; OS-level hardware key encryption, live tri-lingual UI, and SHA-256 verified in-app updates. |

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

## Quick Start

1. Download your platform build from [Releases](https://github.com/shengxiao101/dragon-novel/releases) and verify its digest against `SHA256SUMS.txt`:
   - **Windows x64**: NSIS Installer (`Setup`) or Portable (`Portable`)
   - **Linux x64**: `AppImage` or portable `tar.gz`
   - **Android**: Signed `APK` (Android 10 / API 29+)
2. Open **Settings → Model Connections**, add an OpenAI-compatible provider, fetch or enter model IDs, and assign default/setting/prose/review roles.
3. Optionally import your existing SillyTavern presets, character cards, or lorebooks, create a story from **Bookshelf**, and complete **Creation Workshop**.
4. Write, revise, and validate in **Prose Room**. Export verified ZIP backups to move seamlessly between desktop and Android, or export Markdown by chapter range.

> [!TIP]
> Windows builds are currently unsigned. If Windows SmartScreen warns on first launch, verify the file hash against `SHA256SUMS.txt` from official GitHub Releases before proceeding, or build from source.

## Build from Source

Both workspaces maintain their own lockfile. **Node.js 24** is recommended.

<details>
  <summary><strong>Expand build commands for Desktop (Windows / Linux) &amp; Android</strong></summary>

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

</details>

## Contributing & Security

- [Contributing Guide](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Issues](https://github.com/shengxiao101/dragon-novel/issues) — include platform, app version, reproduction steps, and sanitized errors; never upload API keys or private manuscripts.

## License

First-party source code is licensed under the [MIT License](LICENSE). Third-party open-source components retain their respective license notices (e.g., [Marked](desktop/packages/novel-domain/legacy/src/vendor/marked.LICENSE)). Bundled static artwork, icons, and fonts are governed separately from the MIT code license.
