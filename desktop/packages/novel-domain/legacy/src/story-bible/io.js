/**
 * Deterministic UTF-8 JSON and atomic file writes.
 *
 * 本模块是 `lib/json.js` / `lib/fsx.js` 的**故事圣经侧薄封装**：Python 源的
 * `story_bible/io.py` 与主智能体移植的 `lib/io.py` 实现是同一份代码，因此这里直接
 * 转发到共享基础层，不重复实现序列化与原子替换（§4 的共享基础层已冻结）。
 *
 * 契约（与 Python 逐字节一致）：
 *
 * - `read_json`：`utf-8-sig` 解码（剥 BOM）后 `json.loads`；
 * - `json_text`：`ensure_ascii=False, indent=2, sort_keys=True` 且**恰好**一个结尾 `\n`；
 * - 原子写：同目录临时文件 → `flush` → `fsync` → `rename`，LF 换行，UTF-8。
 *
 * @module story-bible/io
 */

import { readJson as readJsonValue, jsonText as pythonJsonText } from '../lib/json.js'
import { atomicWriteBytes as baseAtomicWriteBytes, atomicWriteText as baseAtomicWriteText } from '../lib/fsx.js'

/**
 * 读取 JSON 文件（`utf-8-sig`：带 BOM 时剥掉）。
 * @param {string} path - 文件路径。
 * @returns {unknown} 解析后的值。
 * @throws {Error} `code: 'JSON_READ_FAILED'` 读不到文件时；`code: 'JSON_PARSE_FAILED'`
 *   内容不是合法 JSON 时（与 `lib/json.js` 的失败码一致）。
 */
export function readJson(path) {
  return readJsonValue(path)
}

/**
 * 序列化成人读 JSON 文本：2 空格缩进、键按 UTF-8 码点序、结尾恰好一个 `\n`。
 * @param {unknown} value - 待序列化的值。
 * @returns {string} 文件文本。
 */
export function jsonText(value) {
  return pythonJsonText(value)
}

/**
 * 原子写入文本：先写**同目录**临时文件 → `flush` → `fsync` → 替换目标。
 *
 * 目标父目录不存在时自动创建；失败时清理临时文件并抛出，目标文件保持原状。
 * @param {string} path - 目标路径。
 * @param {string} content - 完整文件文本（换行按 LF 落盘）。
 * @returns {string} 目标路径（与 Python 返回 `Path` 对应）。
 * @throws {Error} `code: 'WRITE_FAILED'` 写入失败时。
 */
export function atomicWriteText(path, content) {
  return baseAtomicWriteText(path, content)
}

/**
 * 二进制原子写（立绘 PNG 等）：先同目录临时文件、fsync，再替换目标。
 * @param {string} path - 目标路径。
 * @param {Buffer|Uint8Array} content - 完整文件字节。
 * @returns {string} 目标路径。
 * @throws {Error} `code: 'WRITE_FAILED'` 写入失败时。
 */
export function atomicWriteBytes(path, content) {
  return baseAtomicWriteBytes(path, content)
}

/**
 * 原子写入 JSON：`json_text` 的结果落盘。
 * @param {string} path - 目标路径。
 * @param {unknown} value - 待序列化的值。
 * @returns {string} 目标路径。
 */
export function atomicWriteJson(path, value) {
  return baseAtomicWriteText(path, pythonJsonText(value))
}
