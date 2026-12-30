/**
 * 创作侧的**唯一**摘要实现。
 *
 * 为什么单独一个模块：``"sha256:" + hashlib.sha256(text.encode("utf-8")).hexdigest()``
 * 这一行在 runtime 下被逐字抄了 **6 份**（``candidates`` / ``continuity_review`` /
 * ``generation_eval`` / ``narrative_review`` / ``revision`` / ``versioning``），
 * 裸十六进制版本另有 2 份（``illustration_tags.card_digest`` / ``prompt_sections._hash_text``）。
 * 它们当前逐字节一致，但**没有任何机制保证以后还一致**——而摘要一旦漂移，
 * 内容寻址（候选/检查点/去重）会静默失效：旧记录认得出来、新记录认不出来。
 *
 * 同类的收敛在设定侧已经做过（``story_bible/hashing.py``），本模块与之对称。
 *
 * 两种语义刻意分开命名，不要合并：
 * - {@link sha256Text} —— 带 ``sha256:`` 前缀，用于**持久化**的引用（候选、检查点、版本）。
 *   前缀让"算法换了"这件事在数据里可见。
 * - {@link sha256Hex} —— 裸十六进制，用于与外部系统对齐的场景
 *   （文件清单、导出卡片的 ``source_hash``、与设定侧 ``_sources`` 清单比对）。
 *
 * 注意：本模块的 ``sha256Text`` 与共享基础层 ``lib/hashing.js`` 的 ``sha256Text``
 * **语义不同**（后者是裸十六进制）。``runtime/**`` 内的模块必须从本文件导入
 * （同目录 `./hashing.js`），不要从 `../lib/dsh.js` 取。
 *
 * @module runtime/hashing
 */

import { createHash } from 'node:crypto'

/**
 * ``sha256:<小写十六进制>``。文本按 UTF-8 编码，不读时钟、不含随机。
 * @param {string} text - 待摘要文本。
 * @returns {string} 形如 `sha256:<64 位小写十六进制>` 的持久化摘要。
 */
export function sha256Text(text) {
  return 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex')
}

/**
 * 裸小写十六进制 SHA-256（与外部清单/导出格式对齐时用）。
 * @param {string} text - 待摘要文本。
 * @returns {string} 64 位小写十六进制摘要，**不带** `sha256:` 前缀。
 */
export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}
