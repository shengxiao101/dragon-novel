/**
 * Stable UTF-8 stdio configuration for command-line entry points.
 *
 * Source: `novel-maker-skill/skills/novel-maker/runtime/cli_io.py`.
 *
 * JS equivalence note: Python needs this because `sys.stdout`/`sys.stderr` pick an
 * encoding from the active Windows code page, so captured output can be mangled or
 * raise `UnicodeEncodeError`. Node's streams are always UTF-8 and DSH collects
 * `runXxx` output as JavaScript strings, so there is nothing to reconfigure: this
 * module keeps the same exported name so ported `runXxx` entry points can call it
 * unchanged, and the call is a deliberate no-op.
 *
 * The source also has a private `_reconfigure(stream)` helper. It is not exported
 * here because it exists only to implement the no-op above and has no JS analogue
 * (there is no stream encoding to set).
 *
 * @module runtime/cli-io
 */

/**
 * Make captured CLI output deterministic across Windows code pages.
 *
 * 等价实现：JS 侧 stdio 恒为 UTF-8，本函数**什么都不做**（幂等、无副作用）。
 * 保留同名导出，使移植后的 `runXxx` 入口不必改动调用点。
 * @returns {void}
 */
export function configureUtf8Stdio() {
  // Python: sys.stdout.reconfigure(encoding="utf-8", errors="replace") 及其 stderr 对应调用。
  // Node 无对应操作，保持空实现与源实现同等的"无错误"行为。
}
