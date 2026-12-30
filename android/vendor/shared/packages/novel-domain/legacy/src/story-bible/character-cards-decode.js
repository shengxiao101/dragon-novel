/**
 * 酒馆（SillyTavern）角色卡**解码与归一化**（R4 拆分自 character_cards.py）。
 *
 * 职责边界
 * --------
 * - **只做**：读取载体（JSON / PNG）、判定规格（V1/V2/V3）、归一化成 `TavernCharacterCard`。
 * - **不做**：渲染本项目 Markdown、发现目录、生成导入计划、写文件。
 *
 * 因此本模块**不读时钟、不写文件**，是整条导入链路里最纯的一层；渲染层
 * （`character-cards-render`）与编排层（`character-cards`）都依赖它，反向不成立。
 *
 * 先理解酒馆角色卡
 * ----------------
 * 三个规格（判定顺序与酒馆 `TavernCardValidator` 对齐）:
 *
 * - **V1**：扁平对象，顶层直接持有 `name` / `description` / `personality` /
 *   `scenario` / `first_mes` / `mes_example` 六个字段。
 * - **V2**：`{spec: "chara_card_v2", spec_version: "2.0", data: {...}}`，六个基础字段
 *   移入 `data`，并新增 `creator_notes` / `system_prompt` /
 *   `post_history_instructions` / `alternate_greetings` / `character_book` /
 *   `tags` / `creator` / `character_version` / `extensions`。
 * - **V3**：`{spec: "chara_card_v3", spec_version: "3.0", data: {...}}`，在 V2 的 `data`
 *   之上再加 `nickname` / `source` / `group_only_greetings` / `assets` 等；
 *   判定只要求 `spec` 与 `spec_version` 合法。
 *
 * 载体有两种：
 *
 * - **JSON**：直接就是上面三种规格之一；
 * - **PNG**：JSON 被 base64 后写进 PNG 的 `tEXt` 块，关键字 `chara`（V2）或
 *   `ccv3`（V3）；`ccv3` 优先（与酒馆 `read()` 一致）。
 *
 * 已知的刻意等价差异（都在"解码容错"这一层，不影响合法输入的结果）：
 *
 * 1. `base64.b64decode(..., validate=False)` 的边界行为用 {@link base64Decode} 显式复刻
 *    （忽略字母表外的字符、允许多余 `=`、按 `=` 截断，但**拒绝**长度不合法与填充不足）；
 * 2. `.casefold()` 用 `toLowerCase()` 代替（差异只体现在 `ß` / `ﬀ` 这类字符上，
 *    在 PNG 块关键字 `chara` / `ccv3` 上不可能出现）；
 * 3. `zlib.decompress` 容忍压缩流之后的垃圾字节，用 `finishFlush: Z_SYNC_FLUSH` 复刻。
 *
 * @module story-bible/character-cards-decode
 */

import { readFileSync } from 'node:fs'
import { inflateSync, constants as zlibConstants } from 'node:zlib'
import { TextDecoder } from 'node:util'

import { jsonDumps, parseJson } from '../lib/json.js'
import { sha256Text } from '../lib/hashing.js'

/**
 * 酒馆角色卡无法读取、格式非法或无法识别规格。
 *
 * 对应 Python 的 `class TavernCardError(ValueError)`：`instanceof ValueError` 在 JS 里
 * 没有直接对应物，需要按类型的调用方改成 `instanceof TavernCardError`。
 */
export class TavernCardError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'TavernCardError'
  }
}

/** V1 必需的六个扁平字段（与酒馆 TavernCardValidator.validateV1 对齐）。 */
const _V1_REQUIRED = ['name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example']

/** V2 data 必需的字段（与酒馆 TavernCardValidator.#validateDataV2 对齐）。 */
const _V2_DATA_REQUIRED = [
  'name', 'description', 'personality', 'scenario', 'first_mes', 'mes_example',
  'creator_notes', 'system_prompt', 'post_history_instructions',
  'alternate_greetings', 'tags', 'creator', 'character_version', 'extensions',
]

/** V2 里必须是数组的 data 字段（酒馆的 `Array.isArray` 检查）。 */
const _V2_DATA_ARRAY_FIELDS = ['alternate_greetings', 'tags']

/** V2 里必须是对象的 data 字段（酒馆的 `typeof === 'object'` 检查）。 */
const _V2_DATA_OBJECT_FIELDS = ['extensions']

/** 内嵌世界书存在时必须具备的字段。 */
const _CHARACTER_BOOK_REQUIRED = ['extensions', 'entries']

/**
 * {@link validateCardSpec} 的稳定错误码（审计 B08）。
 *
 * 每个码对应酒馆校验器里一个**具体的**判据，而不是笼统的"卡片不合法"：调用方据此
 * 既能给作者一句可读的说明，也能在兼容报告里按码统计。字段路径另由 `path` 给出。
 *
 * @type {Readonly<Record<string, string>>}
 */
export const CARD_SPEC_CODES = Object.freeze({
  /** 既不是 V1、V2 也不是 V3：酒馆会拒绝它。 */
  UNRECOGNIZED: 'CARD_SPEC_UNRECOGNIZED',
  /** `spec` 字段的值不是期望的字面量。 */
  SPEC_FIELD: 'CARD_SPEC_FIELD',
  /** `spec_version` 缺失、不是字符串，或不在该规格允许的取值/区间内。 */
  SPEC_VERSION: 'CARD_SPEC_VERSION',
  /** `data` 缺失或不是对象。 */
  DATA_MISSING: 'CARD_DATA_MISSING',
  /** `data` 缺少必需字段。 */
  DATA_FIELD_MISSING: 'CARD_DATA_FIELD_MISSING',
  /** `data` 里某个字段的类型不对（数组/对象）。 */
  DATA_FIELD_TYPE: 'CARD_DATA_FIELD_TYPE',
  /** 内嵌世界书存在但缺少必需字段。 */
  CHARACTER_BOOK_FIELD_MISSING: 'CARD_CHARACTER_BOOK_FIELD_MISSING',
  /** 内嵌世界书的字段类型不对。 */
  CHARACTER_BOOK_FIELD_TYPE: 'CARD_CHARACTER_BOOK_FIELD_TYPE',
})

/**
 * 构造一条规格诊断。
 * @param {string} code - {@link CARD_SPEC_CODES} 里的稳定码。
 * @param {string} path - 出问题的字段路径（点号分隔，指向原始卡片）。
 * @param {string} message - 中文说明。
 * @returns {{code: string, path: string, message: string}} 诊断。
 */
function _specProblem(code, path, message) {
  return { code, path, message }
}

/**
 * 按**酒馆的判据**校验一张角色卡的规格与结构（审计 B08）。
 *
 * ## 为什么需要它
 *
 * 判定规格时只看 `spec` 字段是不够的：酒馆的 `TavernCardValidator` 还要求 V2 的
 * `spec_version` **精确等于** `"2.0"`、V3 的 `spec_version` 落在 `[3.0, 4.0)`，并逐项校验
 * 必需字段与容器类型。只按 `spec` 判定的结果是：一张 `spec_version: "1.0"` 的 V2 卡、
 * 或一张 `spec_version: "4.0"` 的 V3 卡，会在插件里"导入成功"，被归一化、渲染、落盘，
 * 然后在回到酒馆（或任何真正消费这张卡的地方）时失败。**插件制造了它自己消费不了的数据。**
 *
 * 判定顺序与酒馆一致：**V1 优先**。一张同时持有顶层六个基础字段的 V2 卡在酒馆眼里就是
 * V1，这里也如实报告 `version: 1`——兼容层的价值在于和参照实现给出同一个答案，而不是
 * 给出一个"更合理"的答案。
 *
 * ## 返回形状
 *
 * 与酒馆的 `lastValidationError`（一个裸字符串）不同，这里给出**全部**问题，每条带
 * 稳定码与字段路径：作者一次就能看到所有要改的地方，兼容报告也能按码聚合。
 *
 * @param {unknown} card - 原始卡片对象（未归一化）。
 * @returns {{ok: boolean, version: number, errors: {code: string, path: string, message: string}[]}} 判定结果；`version` 为 `0` 表示无法识别。
 */
export function validateCardSpec(card) {
  if (!isPlainObject(card)) {
    return {
      ok: false,
      version: 0,
      errors: [_specProblem(CARD_SPEC_CODES.UNRECOGNIZED, '', '角色卡顶层必须是 JSON 对象')],
    }
  }

  // V1 优先：与酒馆 `validate()` 的短路顺序一致。
  const v1 = _validateSpecV1(card)
  if (v1.ok) return v1

  const v2 = _validateSpecV2(card)
  if (v2.ok) return v2

  const v3 = _validateSpecV3(card)
  if (v3.ok) return v3

  // 三套判据都不过：报告**最接近**的那一套的诊断，而不是把三份混在一起。
  // 卡片声明了 `spec` 时，作者要看的就是那套规格差在哪里；没声明时退回 V2 的清单，
  // 因为 V2 是插件实际归一化得最多的一种。
  const declared = textOf(card?.spec).trim()
  if (declared === 'chara_card_v3') return v3
  if (declared === 'chara_card_v2') return v2
  const errors = v2.errors.length > 0 ? v2.errors : v1.errors
  return {
    ok: false,
    version: 0,
    errors: errors.length > 0
      ? errors
      : [_specProblem(CARD_SPEC_CODES.UNRECOGNIZED, '', '既不是 V1/V2/V3 规格，也缺少特征字段')],
  }
}

/**
 * V1 判据：顶层直接持有六个基础字段。
 * @param {Record<string, unknown>} card - 原始卡片。
 * @returns {{ok: boolean, version: number, errors: object[]}} 判定结果。
 */
function _validateSpecV1(card) {
  const missing = _V1_REQUIRED.filter((field) => !Object.hasOwn(card, field))
  if (missing.length === 0) return { ok: true, version: 1, errors: [] }
  return {
    ok: false,
    version: 0,
    errors: missing.map((field) => _specProblem(
      CARD_SPEC_CODES.DATA_FIELD_MISSING,
      field,
      `V1 角色卡缺少顶层字段 ${field}`,
    )),
  }
}

/**
 * V2 判据（逐条对应酒馆的四个私有方法）。
 * @param {Record<string, unknown>} card - 原始卡片。
 * @returns {{ok: boolean, version: number, errors: object[]}} 判定结果。
 */
function _validateSpecV2(card) {
  const errors = []
  if (card.spec !== 'chara_card_v2') {
    errors.push(_specProblem(CARD_SPEC_CODES.SPEC_FIELD, 'spec', 'V2 角色卡的 spec 必须是 "chara_card_v2"'))
  }
  // 精确等于 `"2.0"`：`"1.0"`、`2.0`（数值）、`"2"`、缺失，酒馆全部拒绝。
  if (card.spec_version !== '2.0') {
    errors.push(_specProblem(
      CARD_SPEC_CODES.SPEC_VERSION,
      'spec_version',
      `V2 角色卡的 spec_version 必须精确是字符串 "2.0"，实际是 ${JSON.stringify(card.spec_version ?? null)}`,
    ))
  }
  const data = card.data
  if (!isPlainObject(data)) {
    errors.push(_specProblem(CARD_SPEC_CODES.DATA_MISSING, 'data', 'V2 角色卡的 data 必须是 JSON 对象'))
    return { ok: false, version: 0, errors }
  }
  for (const field of _V2_DATA_REQUIRED) {
    if (!Object.hasOwn(data, field)) {
      errors.push(_specProblem(CARD_SPEC_CODES.DATA_FIELD_MISSING, `data.${field}`, `V2 角色卡的 data 缺少必需字段 ${field}`))
    }
  }
  for (const field of _V2_DATA_ARRAY_FIELDS) {
    if (Object.hasOwn(data, field) && !Array.isArray(data[field])) {
      errors.push(_specProblem(CARD_SPEC_CODES.DATA_FIELD_TYPE, `data.${field}`, `V2 角色卡的 data.${field} 必须是数组`))
    }
  }
  for (const field of _V2_DATA_OBJECT_FIELDS) {
    // 酒馆用的是 `typeof data.extensions === 'object'`，它对 `null` 也为真；这里保持
    // 同一判据而不是"更严格"，否则一张酒馆接受的卡会被插件拒绝。
    if (Object.hasOwn(data, field) && typeof data[field] !== 'object') {
      errors.push(_specProblem(CARD_SPEC_CODES.DATA_FIELD_TYPE, `data.${field}`, `V2 角色卡的 data.${field} 必须是对象`))
    }
  }
  errors.push(..._validateCharacterBook(data.character_book))
  return { ok: errors.length === 0, version: errors.length === 0 ? 2 : 0, errors }
}

/**
 * V2 内嵌世界书的判据（审计 DOMAIN-02）。
 *
 * ## 与酒馆的差异，以及为什么按酒馆判
 *
 * 酒馆 `TavernCardValidator.js:124-141` 的第一句逐字是：
 *
 * ```js
 * #validateCharacterBookV2() {
 *   const characterBook = this.card.data.character_book;
 *   if (!characterBook) { return true; }   // ← falsy 全部放行
 * ```
 *
 * `!characterBook` 接受 `undefined` / `null` / `false` / `''` / `0` / `NaN`。
 * 插件上一版只放行 `undefined` / `null` / `false`，于是 `character_book: ''` 或 `: 0`
 * 会得到 `CARD_CHARACTER_BOOK_FIELD_TYPE` —— **一张酒馆打得开的卡，插件打不开**，
 * 这破坏了逐项兼容的承诺。方案 DOMAIN-02 要求 ST 兼容模式采用与酒馆相同的 falsy 判据。
 *
 * ## 「规范不推荐」与「ST 可接受」是两件事
 *
 * 空字符串与 `0` **不是** V2 规范推荐的写法，它们是宽容解析的产物。所以这里的处理是：
 *
 * - 非对象且 falsy → **归一化为「无内嵌世界书」**（通过），因为酒馆就是这么读的；
 * - truthy 且非对象（`1` / `'book'` / 非空数组）→ **继续稳定拒绝**。酒馆到那一步会去读
 *   `characterBook.entries`，得到 `undefined`，于是判 `false`；结论一致，所以拒绝是对的。
 *
 * 保留原件供无损导出：异常输入不在这里被改写，`normalizeCard` 仍把原始 JSON 放在
 * `extra_fields` 里（见该函数的说明），所以「酒馆接受它」与「插件原样保留它」同时成立。
 *
 * @param {unknown} book - `data.character_book`。
 * @returns {object[]} 诊断列表。
 */
function _validateCharacterBook(book) {
  // `!book` —— 与酒馆逐字对齐。空字符串与 0 在内，它们是"没有内嵌世界书"的另一种写法。
  if (!book) return []
  const errors = []
  if (!isPlainObject(book)) {
    return [_specProblem(CARD_SPEC_CODES.CHARACTER_BOOK_FIELD_TYPE, 'data.character_book', '内嵌世界书必须是 JSON 对象')]
  }
  for (const field of _CHARACTER_BOOK_REQUIRED) {
    if (!Object.hasOwn(book, field)) {
      errors.push(_specProblem(
        CARD_SPEC_CODES.CHARACTER_BOOK_FIELD_MISSING,
        `data.character_book.${field}`,
        `内嵌世界书缺少必需字段 ${field}`,
      ))
    }
  }
  if (Object.hasOwn(book, 'entries') && !Array.isArray(book.entries)) {
    errors.push(_specProblem(CARD_SPEC_CODES.CHARACTER_BOOK_FIELD_TYPE, 'data.character_book.entries', '内嵌世界书的 entries 必须是数组'))
  }
  if (Object.hasOwn(book, 'extensions') && typeof book.extensions !== 'object') {
    errors.push(_specProblem(CARD_SPEC_CODES.CHARACTER_BOOK_FIELD_TYPE, 'data.character_book.extensions', '内嵌世界书的 extensions 必须是对象'))
  }
  return errors
}

/**
 * V3 判据：`spec` 字面量、`spec_version` 落在 `[3.0, 4.0)`、`data` 是对象。
 *
 * V3 的 `data` 只要求"是对象"，与酒馆一致：V3 在 V2 之上还在演进，逐字段强校验会把
 * 合法的 V3 卡误判成非法。
 *
 * ## CARD-01：`data` 是数组时按**兼容优先**处理
 *
 * 酒馆 `TavernCardValidator.js:159-167` 的判据逐字是
 * `if (!data || typeof data !== 'object') return false` —— 数组
 * （`typeof [] === 'object'`）会**通过**，`null` / 数字 / 字符串 / 缺失都拒绝。
 * 本函数原先用 `isPlainObject(card.data)`，把 `data: []` 也拒了：于是"酒馆能打开的卡，
 * 插件打不开"，破坏逐项兼容的承诺。
 *
 * 现在的判据与酒馆**逐字对齐**：`data` 非 null/undefined 且 `typeof` 为 `object` 即通过。
 * 数组没有字段可读，后续一律走安全读取（见 {@link normalizeCard}：按空对象兼容，
 * 并把原始 JSON 原样留在 `extra_fields.data_original`）。**这不是放松校验**：V2 侧仍然
 * 逐项校验 14 个必需字段与容器类型，因为酒馆在 V2 侧也是逐项校验的。
 *
 * @param {Record<string, unknown>} card - 原始卡片。
 * @returns {{ok: boolean, version: number, errors: object[]}} 判定结果。
 */
function _validateSpecV3(card) {
  const errors = []
  if (card.spec !== 'chara_card_v3') {
    errors.push(_specProblem(CARD_SPEC_CODES.SPEC_FIELD, 'spec', 'V3 角色卡的 spec 必须是 "chara_card_v3"'))
  }
  const raw = card.spec_version
  // `Number(null)` 是 0、`Number('')` 是 0，两者都落在区间外 —— 与酒馆的
  // `Number(this.card.spec_version) < 3.0` 一致（`Number(undefined)` 是 NaN，
  // 与 3.0 的任何比较都是 false，于是也会被下面的 `Number.isFinite` 拦下）。
  const numeric = raw === undefined || raw === null || raw === '' ? Number.NaN : Number(raw)
  if (!Number.isFinite(numeric) || numeric < 3 || numeric >= 4) {
    errors.push(_specProblem(
      CARD_SPEC_CODES.SPEC_VERSION,
      'spec_version',
      `V3 角色卡的 spec_version 必须落在 [3.0, 4.0) 区间内，实际是 ${JSON.stringify(raw ?? null)}`,
    ))
  }
  // 逐字对齐酒馆：`!data || typeof data !== 'object'`。数组通过（CARD-01）。
  const data = card.data
  if (!data || typeof data !== 'object') {
    errors.push(_specProblem(
      CARD_SPEC_CODES.DATA_MISSING,
      'data',
      `V3 角色卡的 data 必须是对象（酒馆 TavernCardValidator.js:162 只要求 typeof 是 object），实际是 ${data === null ? 'null' : typeof data}`,
    ))
  }
  return { ok: errors.length === 0, version: errors.length === 0 ? 3 : 0, errors }
}

/**
 * V3 `data` 是数组时的兼容读取：按空对象处理，但**原始 JSON 必须留档**。
 *
 * 返回 `null` 表示"不是需要兼容处理的数组"，调用方按常规路径走。
 *
 * @param {number} version - 判定出的规格版本。
 * @param {Record<string, unknown>} raw - 原始卡片。
 * @returns {unknown[]|null} 原始数组（V3 且 data 是数组时），否则 `null`。
 */
function _v3ArrayData(raw) {
  if (cardSpecVersion(raw) !== 3) return null
  return Array.isArray(raw?.data) ? raw.data : null
}

/**
 * 附录里保留的原始字段，顺序固定以保证逐字节稳定。原文经渲染层的 `_break_fences` 与
 * ``](`` 转义后再落盘，所以是「原文保留 + 围栏转义」而非逐字节复制。
 */
const _RAW_SCALAR_FIELDS = ['creator', 'character_version']

/** 原样保留正文的字段（不解析、不改写）。 */
const _RAW_TEXT_FIELDS = [
  'description', 'personality', 'scenario', 'first_mes', 'mes_example',
  'creator_notes', 'system_prompt', 'post_history_instructions',
]

/**
 * 已在卡面明确落点（映射或附录）的字段；其余字段（含 V3 的 source / assets /
 * group_only_greetings / creation_date 等与未知扩展键）一律进「其他字段」附录，
 * 保证任何酒馆字段都不会被静默丢弃。
 */
const _RENDERED_DATA_FIELDS = new Set([
  'name', 'nickname', ..._RAW_SCALAR_FIELDS, ..._RAW_TEXT_FIELDS,
  'alternate_greetings', 'tags', 'character_book', 'extensions',
])

// --------------------------------------------------------------------------
// 读取：JSON 与 PNG（tEXt / iTXt 内嵌 base64）
// --------------------------------------------------------------------------

/**
 * 把 JSON 文本解析成顶层对象；非对象或语法非法时抛 {@link TavernCardError}。
 * @param {string} rawText - JSON 文本。
 * @returns {Record<string, unknown>} 解析后的顶层对象。
 * @throws {TavernCardError} JSON 非法或顶层不是对象时。
 */
function decodeCardText(rawText) {
  let payload
  try {
    payload = parseJson(rawText).value
  } catch (error) {
    throw new TavernCardError(`角色卡 JSON 非法：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!isPlainObject(payload)) {
    throw new TavernCardError('角色卡顶层必须是 JSON 对象')
  }
  return payload
}

/**
 * 按 `utf-8-sig` → `utf-8` 顺序解码字节并解析 JSON。
 * @param {Buffer|Uint8Array} blob - 文件字节。
 * @returns {Record<string, unknown>} 解析后的顶层对象。
 * @throws {TavernCardError} 不是有效 UTF-8 文本或 JSON 非法时。
 */
function loadFromJsonBytes(blob) {
  let text
  try {
    text = decodeUtf8(blob, true)
  } catch {
    text = undefined
  }
  if (text === undefined) {
    throw new TavernCardError('角色卡 JSON 不是有效 UTF-8 文本')
  }
  return decodeCardText(text)
}

/** PNG 文件签名。 */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/**
 * 遍历 PNG 数据块（`length + type + data + crc`，长度为大端 4 字节）。
 * @param {Buffer|Uint8Array} blob - 文件字节。
 * @returns {Array<[Buffer, Buffer]>} `[块类型, 块数据]` 列表。
 * @throws {TavernCardError} 文件头无效或块长度越界时。
 */
function iterPngChunks(blob) {
  const buffer = Buffer.isBuffer(blob) ? blob : Buffer.from(blob)
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new TavernCardError('PNG 文件头无效，无法读取内嵌角色卡')
  }
  const chunks = []
  let offset = 8
  const total = buffer.length
  while (offset + 8 <= total) {
    const length = buffer.readUInt32BE(offset)
    const chunkType = buffer.subarray(offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > total) {
      throw new TavernCardError('PNG 数据块长度越界，文件可能损坏')
    }
    chunks.push([chunkType, buffer.subarray(dataStart, dataEnd)])
    offset = dataEnd + 4
  }
  return chunks
}

/**
 * 从 PNG 的 tEXt / iTXt 块取出内嵌 base64 文本（ccv3 优先于 chara）。
 * @param {Buffer|Uint8Array} blob - 文件字节。
 * @returns {string} 内嵌的 UTF-8 文本（尚未解析 JSON）。
 * @throws {TavernCardError} 缺少元数据块、base64 非法或文本不是 UTF-8 时。
 */
function pngEmbeddedPayload(blob) {
  /** @type {Map<string, string>} */
  const candidates = new Map()
  for (const [chunkType, data] of iterPngChunks(blob)) {
    if (chunkType.equals(Buffer.from('tEXt'))) {
      const separator = data.indexOf(0x00)
      const keyword = separator < 0 ? data : data.subarray(0, separator)
      const text = separator < 0 ? Buffer.alloc(0) : data.subarray(separator + 1)
      const key = latin1(keyword).trim().toLowerCase()
      if (key === 'chara' || key === 'ccv3') {
        if (!candidates.has(key)) candidates.set(key, latin1(text))
      }
    } else if (chunkType.equals(Buffer.from('iTXt'))) {
      const key = parseItxtKeyword(data)
      if (key === 'chara' || key === 'ccv3') {
        const text = parseItxtText(data)
        if (text !== null && !candidates.has(key)) candidates.set(key, text)
      }
    }
  }
  for (const key of ['ccv3', 'chara']) {
    if (!candidates.has(key)) continue
    const encoded = candidates.get(key).trim()
    if (!encoded) continue
    let decoded
    try {
      decoded = base64Decode(encoded)
    } catch (error) {
      throw new TavernCardError(`PNG 内嵌 ${key} 数据不是合法 base64`)
    }
    try {
      return decodeUtf8(decoded, true)
    } catch {
      throw new TavernCardError(`PNG 内嵌 ${key} 数据不是有效 UTF-8 文本`)
    }
  }
  throw new TavernCardError('PNG 未包含酒馆角色卡元数据（缺少 chara / ccv3 文本块）')
}

/**
 * 取 iTXt 块的关键字（`\x00` 之前的部分）。
 * @param {Buffer} data - iTXt 块数据。
 * @returns {string} 规范化后的关键字（去空白、小写）。
 */
function parseItxtKeyword(data) {
  const separator = data.indexOf(0x00)
  const keyword = separator < 0 ? data : data.subarray(0, separator)
  return latin1(keyword).trim().toLowerCase()
}

/**
 * 解析 iTXt：`keyword\0 compressed\0 method\0 lang\0 translated\0 text`。
 *
 * 压缩标志为 `1` 时按 zlib 解压（方法必须是 `0`）；解析不出来返回 `null`
 * （与源实现一致：iTXt 解析失败不抛错，只是不作为候选）。
 * @param {Buffer} data - iTXt 块数据。
 * @returns {string|null} 文本，或无法解析时的 `null`。
 */
function parseItxtText(data) {
  const parts = splitN(data, 0x00, 6)
  if (parts.length < 6) return null
  const compressedFlag = parts[1]
  const compressionMethod = parts[2]
  let text = parts[5]
  if (compressedFlag.length > 0 && compressedFlag[0] === 0x01) {
    if (!(compressionMethod.length > 0 && compressionMethod[0] === 0x00)) return null
    try {
      text = inflateSync(text, { finishFlush: zlibConstants.Z_SYNC_FLUSH })
    } catch {
      return null
    }
  }
  try {
    return decodeUtf8(text, false)
  } catch {
    return null
  }
}

/**
 * 读取酒馆角色卡（JSON 或 PNG），返回原始 JSON 对象。
 *
 * PNG 的 `ccv3` 块优先于 `chara`（与酒馆 `read()` 一致）。
 * 读取失败、格式非法或缺少内嵌数据时抛 `TavernCardError`。
 * @param {string} path - 卡片文件路径（`.json` / `.png`，或按内容猜测）。
 * @returns {Record<string, unknown>} 原始 JSON 对象（未归一化）。
 * @throws {TavernCardError} 文件读不到、JSON 非法、PNG 损坏或缺内嵌数据时。
 */
export function loadTavernCard(path) {
  let blob
  try {
    blob = readFileSync(path)
  } catch (error) {
    throw new TavernCardError(`角色卡无法读取：${basename(path)}: ${error instanceof Error ? error.message : String(error)}`)
  }
  return loadTavernCardBytes(blob, path)
}

/** Decode a user-selected file without creating a temporary file. */
export function loadTavernCardBytes(blob, path = 'character.json') {
  const suffix = extname(path).toLowerCase()
  if (suffix === '.json') {
    return loadFromJsonBytes(blob)
  }
  if (suffix === '.png') {
    return decodeCardText(pngEmbeddedPayload(blob))
  }
  // 后缀不认识时按内容猜测：先 PNG 签名，再当 JSON 试。
  if (blob.length >= 8 && blob.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return decodeCardText(pngEmbeddedPayload(blob))
  }
  try {
    return loadFromJsonBytes(blob)
  } catch {
    throw new TavernCardError(`无法识别的角色卡格式：${basename(path)}`)
  }
}

// --------------------------------------------------------------------------
// 规格判定与归一化
// --------------------------------------------------------------------------

/**
 * 判定酒馆角色卡规格，返回 1 / 2 / 3；无法识别返回 0。
 *
 * 优先读显式 `spec`；缺失时按字段特征回退，与酒馆校验器的判定语义一致。
 * @param {Record<string, unknown>} raw - 原始卡片对象。
 * @returns {number} 1 / 2 / 3，或无法识别时的 0。
 */
export function cardSpecVersion(raw) {
  const spec = textOf(raw?.spec).trim()
  if (spec === 'chara_card_v3') return 3
  if (spec === 'chara_card_v2') return 2
  const data = raw?.data
  if (isPlainObject(data) && _V2_DATA_REQUIRED.every((field) => field in data)) return 2
  if (_V1_REQUIRED.every((field) => field in raw)) return 1
  return 0
}

/**
 * 取标量文本：字符串原样；数字按 Python `str()` 渲染；其余（含 `null`、布尔、数组、
 * 对象）一律空串——与源实现一致，布尔**不**渲染成 `True`/`False`。
 * @param {unknown} value - 待转换值。
 * @returns {string} 文本。
 */
function textOf(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number') return pythonNumberText(value)
  return ''
}

/**
 * 字符串列表：字符串按是否含非空白决定取用；数组逐项 {@link textOf} 后过滤空串。
 * @param {unknown} value - 待转换值。
 * @returns {string[]} 列表。
 */
function stringList(value) {
  if (typeof value === 'string') return value.trim() ? [value] : []
  if (Array.isArray(value)) {
    return value.map((item) => textOf(item)).filter((item) => item.trim() !== '')
  }
  return []
}

/**
 * 把数值渲染成文本（对应 Python 的 `str(value)`）。
 *
 * **已知差异**：源实现传进来的可能是 `int`（`12` → `"12"`）或 `float`
 * （`1.5` → `"1.5"`），而 JSON 解析后 JavaScript 只有一种 number 类型：`12` 与
 * `12.0` 在 JS 里完全相同，无法区分。这里的取舍是**按整数渲染**（与非 JSON 来源的
 * 数值一致），即 `12.0` 会渲染成 `"12"` 而不是 `"12.0"`——只有在这种"整数值浮点"
 * 出现在 `name` / `creator` 这类标量字段时才会观察到差异，不影响任何字符串字段。
 * @param {number} value - 数值。
 * @returns {string} 文本。
 */
function pythonNumberText(value) {
  return String(value)
}

/**
 * 固定键序 JSON（确定性、可审计）；导入台账与附录共用。
 *
 * 注意与 `lib/json.js` 的 `canonicalJson` **不同**：源实现用的是 Python
 * `json.dumps(value, ensure_ascii=False, sort_keys=True)`，默认分隔符是 `", "` / `": "`
 * （带空格），不是紧凑形式。此处必须保持带空格，否则台账摘要与既有项目不一致。
 * @param {unknown} value - 待序列化的值。
 * @returns {string} JSON 文本。
 */
export function canonicalJson(value) {
  return jsonDumps(value, { sortKeys: true, indent: null, separators: [', ', ': '] })
}

/**
 * 角色卡内容摘要：固定键序 JSON 的 sha256（确定性、可审计）。
 * @param {Record<string, unknown>} raw - 原始卡片对象。
 * @returns {string} 小写十六进制摘要。
 */
export function tavernCardDigest(raw) {
  return sha256Text(canonicalJson(raw))
}

/** 归一化后的酒馆角色卡；不可变、可哈希、可审计。 */
export class TavernCharacterCard {
  /**
   * 字段名与源实现逐字一致（含 snake_case 落盘字段名）。
   * @param {object} fields - 全部字段。
   * @param {number} fields.spec_version - 判定出的规格（1 / 2 / 3）。
   * @param {string} fields.source_file - 来源文件名（用于台账）。
   * @param {string} fields.digest - 原始卡片的 sha256。
   * @param {string} fields.name - 角色名（已 strip）。
   * @param {string} fields.nickname - 昵称（V3；已 strip）。
   * @param {string} fields.description - 描述。
   * @param {string} fields.personality - 性格。
   * @param {string} fields.scenario - 场景。
   * @param {string} fields.first_mes - 开场白。
   * @param {string} fields.mes_example - 对话示例。
   * @param {string} fields.creator_notes - 作者备注。
   * @param {string} fields.system_prompt - 系统提示。
   * @param {string} fields.post_history_instructions - 历史后指令。
   * @param {string[]} fields.alternate_greetings - 备用开场白。
   * @param {string[]} fields.tags - 标签。
   * @param {string} fields.creator - 作者（已 strip）。
   * @param {string} fields.character_version - 角色版本（已 strip）。
   * @param {Record<string, unknown>|null|undefined} fields.character_book - 内嵌世界书。
   * @param {Record<string, unknown>|null|undefined} fields.extensions - 扩展字段。
   * @param {Record<string, unknown>} fields.extra_fields - 其余字段（保证不静默丢弃）。
   */
  constructor({
    spec_version,
    source_file,
    digest,
    name,
    nickname,
    description,
    personality,
    scenario,
    first_mes,
    mes_example,
    creator_notes,
    system_prompt,
    post_history_instructions,
    alternate_greetings,
    tags,
    creator,
    character_version,
    character_book,
    extensions,
    extra_fields,
  }) {
    this.spec_version = spec_version
    this.source_file = source_file
    this.digest = digest
    this.name = name
    this.nickname = nickname
    this.description = description
    this.personality = personality
    this.scenario = scenario
    this.first_mes = first_mes
    this.mes_example = mes_example
    this.creator_notes = creator_notes
    this.system_prompt = system_prompt
    this.post_history_instructions = post_history_instructions
    this.alternate_greetings = [...alternate_greetings]
    this.tags = [...tags]
    this.creator = creator
    this.character_version = character_version
    this.character_book = isPlainObject(character_book) ? { ...character_book } : null
    this.extensions = isPlainObject(extensions) ? { ...extensions } : null
    this.extra_fields = { ...extra_fields }
  }
}

/**
 * 把原始酒馆卡归一化成 {@link TavernCharacterCard}；无法识别规格时抛错。
 *
 * ## 规格校验（审计 B08）
 *
 * 归一化**之前**先过 {@link validateCardSpec}：只有酒馆自己也会接受的卡才会被归一化。
 * 旧实现只看 `spec` 字段，于是 `spec_version: "1.0"` 的 V2 卡、`spec_version: "4.0"` 的
 * V3 卡都会被当作对应规格继续走下去——插件"导入成功"，回到酒馆却失败，等于制造了它自己
 * 消费不了的数据。
 *
 * 拒绝时的 `message` 里带上第一条诊断的字段路径与稳定码，调用方因此既能展示一句可读的
 * 说明，也能按码分支。想强行导入不合规的卡时，调用方必须**显式**传
 * `allowNonCompliant: true`——这是"尽力导入"，不是默认行为，并且 `extra_fields` 里会留下
 * `non_compliant_reason` 供台账记录。
 *
 * ## CARD-01：V3 的数组 `data`
 *
 * 规格判定与酒馆逐字对齐之后，`{spec: 'chara_card_v3', spec_version: '3.0', data: []}`
 * 是**合规**的（酒馆只要求 `typeof data === 'object'`）。数组没有字段可读，这里按空对象
 * 归一化，并把原始数组原样放进 `extra_fields.data_original`：既能读，又不丢原件。
 * `data: null` / `data: 1` / 缺 `data` 仍然被拒绝——酒馆的 `!data` 与
 * `typeof data !== 'object'` 会拦住它们。
 *
 * @param {Record<string, unknown>} raw - 原始卡片对象。
 * @param {{source_file?: string, allowNonCompliant?: boolean}} [options] - 可选来源文件名与尽力导入开关。
 * @returns {TavernCharacterCard} 归一化结果。
 * @throws {TavernCardError} 规格无法识别、规格版本不合规、或 `data` 不是 JSON 对象时。
 */
export function normalizeCard(raw, options = {}) {
  const version = cardSpecVersion(raw)
  if (version === 0) {
    throw new TavernCardError('无法识别的酒馆角色卡：既不是 V1/V2/V3 规格，也缺少特征字段')
  }
  const verdict = validateCardSpec(raw)
  if (!verdict.ok && options.allowNonCompliant !== true) {
    const first = verdict.errors[0]
    throw new TavernCardError(
      `酒馆角色卡未通过 ${version === 3 ? 'V3' : version === 2 ? 'V2' : 'V1'} 规格校验：`
      + `${first.code} @ ${first.path || '(顶层)'}：${first.message}`,
    )
  }
  const rawData = version === 1 ? raw : raw?.data
  // CARD-01：V3 的 `data` 是数组时，酒馆的规格校验会**放行**（只要求 typeof 是 object）。
  // 数组没有字段可读，这里按**空对象**兼容处理，但原始 JSON 必须留档到
  // `extra_fields.data_original`——否则"导入成功"就等于把作者写错的结构静默丢掉。
  const arrayData = _v3ArrayData(raw)
  const data = arrayData === null ? rawData : {}
  if (!isPlainObject(data)) {
    throw new TavernCardError('酒馆角色卡的 data 必须是 JSON 对象')
  }
  const characterBook = data.character_book
  const extensions = data.extensions
  /** @type {Record<string, unknown>} */
  const extra = {}
  for (const [key, value] of Object.entries(data)) {
    if (_RENDERED_DATA_FIELDS.has(key)) continue
    if (key === 'spec' || key === 'spec_version') continue
    extra[key] = value
  }
  // 数组 data 的原件（CARD-01）：按空对象兼容之后，`data` 里没有任何键，
  // 不在这里留一份，作者写错的结构在台账里就彻底看不见了。
  if (arrayData !== null) extra.data_original = JSON.parse(JSON.stringify(arrayData))
  // **falsy 非对象的 `character_book` 也要留一份原件**（DOMAIN-02）。
  //
  // `character_book` 在 {@link _RENDERED_DATA_FIELDS} 里，所以它不会进上面那个循环 ——
  // 一个对象世界书由 `character_book` 字段自己承载，无需副本。但 `''` / `0` / `false`
  // 是**被兼容放行的非对象值**：判据按酒馆的 `!book` 接受它们，读取侧把它们归一化成
  // `null`（"没有内嵌世界书"），于是**原件在两边都不见了**。
  //
  // 那让"无损导出"变成一句假话：一张 `character_book: ''` 的卡导出之后会少掉这个键。
  // 留副本的成本是一次浅拷贝，收益是"接受宽容输入"不等于"改写作者的卡"。
  if (Object.hasOwn(data, 'character_book') && !isPlainObject(characterBook) && !characterBook) {
    extra.character_book_original = characterBook
  }
  // 尽力导入时把"为什么它不合规"留在记录里：`allowNonCompliant` 的意义是"我知情"，
  // 不是"这件事没发生"。没有这一条，一张被强行导入的卡在台账里与合规卡无从区分。
  if (!verdict.ok) {
    extra.non_compliant_reason = verdict.errors.map((item) => `${item.code}@${item.path || '(顶层)'}`).join(', ')
  }
  return new TavernCharacterCard({
    spec_version: version,
    source_file: options.source_file ?? '',
    digest: tavernCardDigest(raw),
    name: textOf(data.name).trim(),
    nickname: textOf(data.nickname).trim(),
    description: textOf(data.description),
    personality: textOf(data.personality),
    scenario: textOf(data.scenario),
    first_mes: textOf(data.first_mes),
    mes_example: textOf(data.mes_example),
    creator_notes: textOf(data.creator_notes),
    system_prompt: textOf(data.system_prompt),
    post_history_instructions: textOf(data.post_history_instructions),
    alternate_greetings: stringList(data.alternate_greetings),
    tags: stringList(data.tags),
    creator: textOf(data.creator).trim(),
    character_version: textOf(data.character_version).trim(),
    character_book: isPlainObject(characterBook) ? characterBook : null,
    extensions: isPlainObject(extensions) ? extensions : null,
    extra_fields: extra,
  })
}

// --------------------------------------------------------------------------
// 源码内私有工具的等价实现（不导出，仅本模块使用）
// --------------------------------------------------------------------------

/**
 * Python `isinstance(value, Mapping)` 的近似：只认普通对象。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否是普通对象（数组、`null` 不算）。
 */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 严格 UTF-8 解码（非法序列抛错，等价 Python 的 `UnicodeDecodeError`）。
 * @param {Buffer|Uint8Array} bytes - 字节。
 * @param {boolean} stripBom - 是否剥掉 `utf-8-sig` 的 BOM。
 * @returns {string} 文本。
 * @throws {TypeError} 字节不是有效 UTF-8 时。
 */
function decodeUtf8(bytes, stripBom) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (stripBom && text.charCodeAt(0) === 0xfeff) return text.slice(1)
  return text
}

/**
 * `latin-1` 解码（每个字节映射到同码点字符，永不失败）。
 * @param {Buffer|Uint8Array} bytes - 字节。
 * @returns {string} 文本。
 */
function latin1(bytes) {
  return Buffer.from(bytes).toString('latin1')
}

/**
 * 按分隔字节切分成**至多** `count` 段（等价 Python 的 `bytes.split(sep, count - 1)`）。
 * @param {Buffer} data - 字节。
 * @param {number} separator - 分隔字节。
 * @param {number} count - 最多段数。
 * @returns {Buffer[]} 段列表；不足时按实际数量返回。
 */
function splitN(data, separator, count) {
  const parts = []
  let start = 0
  while (parts.length < count - 1) {
    const index = data.indexOf(separator, start)
    if (index < 0) break
    parts.push(data.subarray(start, index))
    start = index + 1
  }
  parts.push(data.subarray(start))
  return parts
}

/** base64 字母表（Python `base64._b64alphabet` 相同）。 */
const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

/**
 * 解码 PNG 内嵌的 base64 载荷（`chara` / `ccv3`）。
 *
 * 规则（与 `base64.b64decode(s, validate=False)` 在**合法输入**上逐字节一致）：
 *
 * 1. 丢掉 base64 字母表之外的字符（换行、空格、`@`…），`-` / `_` 折成 `+` / `/`；
 * 2. 去掉尾部 `=` 后按需补齐；补齐后长度 `% 4 == 1` 判为非法长度，需要补 3 个 `=` 判为填充错误。
 *
 * 为什么不用 `Buffer.from(s, 'base64')` 一把梭：Node 对填充不足的输入会**静默补零**，
 * 于是"少一个 `=`"会解出一个截断的 JSON 而不是被拒绝；这里必须把这类输入挡在门外。
 *
 * **已实测的差异**（`tools/compare_a1_base64.py` 对拍，50 例）：
 *
 * - 无差异：两边都接受时解出的**字节完全相同**（0 例字节分歧）；
 * - 本实现**从不**拒绝 Python 接受的输入——即不会因为解码器过严而丢掉一张合法卡；
 * - 反向有 17 例：Python 拒绝而本实现接受（少填充、`=` 之后还有字符、`A==A` 等畸形输入）。
 *   这些载荷解出来的都不是合法 JSON，随后会在 `角色卡 JSON 非法：…` 处失败，
 *   因此观察到的差异只是"报哪个错"，不会放行任何一张卡。
 *
 * @param {string} encoded - base64 文本（PNG 块里的原始值）。
 * @returns {Buffer} 解码后的字节。
 * @throws {Error} 长度非法或填充不足时。
 */
function base64Decode(encoded) {
  let body = ''
  for (const character of encoded) {
    if (character === '-') body += '+'
    else if (character === '_') body += '/'
    else if (B64_ALPHABET.includes(character)) body += character
  }
  const data = body.replace(/=+$/, '')
  if (data.length % 4 === 1) {
    throw new Error(`Invalid base64-encoded string: number of data characters (${data.length}) cannot be 1 more than a multiple of 4`)
  }
  const needed = (4 - (data.length % 4)) % 4
  if (needed === 3) throw new Error('Incorrect padding')
  return Buffer.from(data + '='.repeat(needed), 'base64')
}

/**
 * `path.basename` 的等价（避免为两个函数引入 `node:path` 的其余语义）。
 * @param {string} path - 路径。
 * @returns {string} 文件名部分。
 */
function basename(path) {
  const normalized = String(path).replace(/[\\/]+$/, '')
  const index = Math.max(normalized.lastIndexOf('/'), normalized.lastIndexOf('\\'))
  return index < 0 ? normalized : normalized.slice(index + 1)
}

/**
 * `path.extname` 的等价：取最后一个路径分量中的最后一个 `.` 之后的部分。
 * @param {string} path - 路径。
 * @returns {string} 后缀（含 `.`），无后缀时为空串。
 */
function extname(path) {
  const name = basename(path)
  const index = name.lastIndexOf('.')
  return index <= 0 ? '' : name.slice(index)
}
