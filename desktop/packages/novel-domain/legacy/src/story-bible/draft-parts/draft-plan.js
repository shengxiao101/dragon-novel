/**
 * 草案包 → pending 变更计划（R4 拆分自 `volume_outline_draft.py`）。
 *
 * 把作者确认的小批次草案转成标准 pending 变更计划，**不执行写入**（写入由变更管理
 * 流程在作者授权后进行）。
 *
 * 关键不变量：
 *
 * - 只有 `status=review`（或 `status=prepare`）的草案可以申请确认；
 * - 必须基于当前 `plan_digest` 精确确认，摘要不匹配即拒绝；
 * - `update-progress` / `append-generation-record` 等变更项与既有语义完全一致，
 *   预设戳（`preset_name` / `preset_digest` / `preset_order_id`）照旧写入
 *   `scope` 与生成记录变更项；
 * - **正文卡一律在计划生成时渲染好**，发 `write-file` / `merge-json`。执行器
 *   （`plan-execution.js`）只接受携带已渲染 `content` 的操作，`upsert` /
 *   `upsert-character-snapshot` 这类语义操作会被它整条拒绝
 *   （`PLAN_OPERATION_NOT_EXECUTABLE`）——那种计划"能生成、能预览、能确认，
 *   一到执行一条也落不了盘"。渲染规则见 {@link renderConfirmedCard}。
 *
 * 返回契约：本模块**始终返回变更计划对象**（结构化字典）；校验不通过时抛
 * {@link DraftConfirmationError}（对应 Python 的 `DraftConfirmationError(ValueError)`），
 * 消息文案逐字照抄源实现。
 *
 * 接线说明：`./draft-build.js`（同轮另一分区的交付物）提供 `packetDigest` 与
 * `chapterBatchAnswers`。源实现是同包内的相对导入，这里按名导入、**缺失即加载期报错**，
 * 不做静默降级——草案摘要与批量答案校验是确认门的一部分，宁可失败也不编造。
 *
 * @module story-bible/draft-parts/draft-plan
 */

import { readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { readTextIfExists } from '../../lib/fsx.js'
import { sha256Text } from '../../lib/hashing.js'
import { createPlan } from '../change-plans.js'
import { jsonText } from '../io.js'
import { volumeObjectPath } from '../object-paths.js'
import {
  CHAPTER_FIELDS,
  GATE_FIELDS,
  REFINEMENT_ROUNDS,
  chapterRecordName,
  previousVolume,
} from '../p6-state.js'
import { INPUT_DIGEST_VERSION, snapshotSelector, snapshotVersion, verifySnapshot } from '../p-phases.js'
import { chapterBatchAnswers, packetDigest } from './draft-build.js'
import { DraftConfirmationError, volumeName } from './draft-parts.js'

/** 章节文件路径：`.../<单元>-<章>.md`（只取路径末尾两段数字）。 */
const CHAPTER_PATH_RE = /(?:^|\/)(\d+)-(\d+)\.md$/

/**
 * 从 `.../章节/01-03.md` 取章号（第二个数）；取不到返回 `0`。
 *
 * 先把反斜杠归一成 `/` 再匹配，与源实现一致（Windows 路径由调用方拼出来）。
 * @param {string} path - 章节目标路径。
 * @returns {number} 章号；无法解析时为 `0`。
 */
function chapterNumberOf(path) {
  const match = CHAPTER_PATH_RE.exec(String(path).replace(/\\/g, '/'))
  return match ? Number.parseInt(match[2], 10) : 0
}

/**
 * 章节卡的兜底对象 ID：`.../<单元>-<章>.md` → `ARC-CH-<单元>-<章>`。
 *
 * 只在作者没有给出 `chapter_id` 时用。`id` 是卡片的必填 frontmatter 字段，
 * 而 `ARC-CH-01-03` 同时满足 ID 模式与"不含占位符"两条规则。
 * @param {string} path - 章节目标路径。
 * @returns {string} 对象 ID。
 */
function chapterObjectId(path) {
  const match = CHAPTER_PATH_RE.exec(String(path).replace(/\\/g, '/'))
  return match ? `ARC-CH-${match[1]}-${match[2]}` : 'ARC-CH-01-01'
}

/**
 * Python `repr()` 的等价文本（诊断文案里的取值回显用）。
 *
 * 与 `narrative.js` / `validation.js` 里的同名辅助函数逐字一致；本模块只用于
 * `_positive_int` 的中文报错，因此按同批次惯例在本地实现一份，不改动已冻结的兄弟模块。
 * @param {unknown} value - 值。
 * @returns {string} repr 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  if (typeof value === 'string') {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'"
    let out = quote
    for (const character of value) {
      if (character === '\\') out += '\\\\'
      else if (character === '\n') out += '\\n'
      else if (character === '\r') out += '\\r'
      else if (character === '\t') out += '\\t'
      else if (character === quote) out += `\\${character}`
      else out += character
    }
    return `${out}${quote}`
  }
  if (Array.isArray(value)) return `[${value.map(pyRepr).join(', ')}]`
  if (typeof value === 'object') {
    const body = Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`)
    return `{${body.join(', ')}}`
  }
  return String(value)
}

/**
 * Python 的真值判定（`[]` / `{}` / `""` / `0` / `null` 都是假）。
 *
 * 必须显式实现：JS 里空数组与空对象都是**真**，而源实现在
 * `if packet.get("input_fingerprints"):` 这类地方依赖 Python 的真值语义。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否真。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (value === true) return true
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * Python `Mapping` 的等价判定（排除 `null`、数组与 `Map`）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否是对象映射。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * `obj.get(key, default)`：只有**键不存在**（或值为 `undefined`）时才用默认值。
 * @param {unknown} mapping - 映射（非映射时直接返回默认值）。
 * @param {string} key - 键。
 * @param {unknown} [fallback] - 默认值。
 * @returns {unknown} 取值。
 */
function getValue(mapping, key, fallback = undefined) {
  if (!isMapping(mapping)) return fallback
  const value = mapping[key]
  return value === undefined ? fallback : value
}

/**
 * `dict.get(key) or default`：Python 的"假值回退"（`0` / `""` / `[]` / `{}` 都回退）。
 * @param {unknown} mapping - 映射。
 * @param {string} key - 键。
 * @param {unknown} fallback - 回退值。
 * @returns {unknown} 取值或回退值。
 */
function getOr(mapping, key, fallback) {
  const value = getValue(mapping, key, undefined)
  return pyTruthy(value) ? value : fallback
}

/**
 * 把章号/单元号正规化成正整数；非法值转成**可读的确认错误**而不是 traceback。
 *
 * 布尔值被显式拒绝（Python 里 `isinstance(True, int)` 为真，但源实现先判 `bool`），
 * 字符串只在去掉空白后形如可选负号的十进制数字时才接受。
 * @param {unknown} value - 候选值。
 * @param {string} field - 字段名（进错误文案）。
 * @returns {number} 正整数。
 * @throws {DraftConfirmationError} `「<field>」必须是正整数，实际 <repr>`（文案逐字照抄源实现）。
 */
function positiveInt(value, field) {
  if (typeof value === 'boolean' || value === null || value === undefined) {
    throw new DraftConfirmationError(`「${field}」必须是正整数，实际 ${pyRepr(value)}`)
  }
  let number
  if (typeof value === 'number') {
    number = Math.trunc(value)
  } else if (typeof value === 'string' && isDecimalInteger(value.trim())) {
    number = Number.parseInt(value.trim(), 10)
  } else {
    throw new DraftConfirmationError(`「${field}」必须是正整数，实际 ${pyRepr(value)}`)
  }
  if (number < 1) {
    throw new DraftConfirmationError(`「${field}」必须是正整数，实际 ${number}`)
  }
  return number
}

/**
 * Python `value.strip().lstrip("-").isdigit()` 的等价判定。
 *
 * `isdigit()` 只认十进制数字，不接受 `+`；此处按同一口径实现（`-` 允许出现一次且在最前）。
 * @param {string} text - 已 `trim()` 的文本。
 * @returns {boolean} 是否是"可选负号 + 若干十进制数字"。
 */
function isDecimalInteger(text) {
  if (text === '') return false
  const body = text.startsWith('-') ? text.slice(1) : text
  if (body === '') return false
  return /^[0-9]+$/.test(body)
}

/**
 * 草案声明的完整章号列表（**先读它**，再决定允许哪种答案格式）。
 * @param {Record<string, unknown>} packet - 草案包。
 * @returns {number[]} 章号列表（保持声明顺序，不允许重复）。
 * @throws {DraftConfirmationError} 未声明章节范围，或声明的章号重复时。
 */
function declaredChapters(packet) {
  let raw = getValue(packet, 'chapter_numbers', undefined)
  if (raw === null || raw === undefined) {
    raw = [getValue(packet, 'chapter_number', undefined)]
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new DraftConfirmationError('草案没有声明章节范围，无法确认；请重新生成草案')
  }
  /** @type {number[]} */
  const numbers = []
  for (const value of raw) {
    const number = positiveInt(value, '章节位置')
    if (numbers.includes(number)) {
      throw new DraftConfirmationError(`草案声明的章号重复：${number}`)
    }
    numbers.push(number)
  }
  return numbers
}

/**
 * P6 草案必须带**当前版本**的完整来源快照，且来源未漂移；否则拒绝。
 *
 * 与 P0–P5 同一策略：没有快照就只剩"旧清单里的路径"，而**审阅之后才变动的上游**
 * 可能既不在清单里、也不会让任何条目失配——实测旧 packet 在上游 beats 改正文后
 * 照样被接受（`accepted=pending`、`has_source_preconditions=false`）。
 *
 * 只读文件系统（核对指纹）；不写任何文件。
 * @param {Record<string, unknown>} packet - 草案包。
 * @param {{label?: string}} [options] - `label` 进错误文案（默认「草案」）。
 * @returns {Record<string, unknown>} 用于计划的来源快照（已确认无漂移）。
 * @throws {DraftConfirmationError} 缺项目根 / 快照版本不符 / 快照为空 / 来源已漂移时。
 */
export function requireCurrentSourceSnapshot(packet, options = {}) {
  const label = options.label ?? '草案'
  const packetRoot = getValue(packet, 'root', undefined)
  if (!pyTruthy(packetRoot)) {
    throw new DraftConfirmationError(`${label}缺少项目根，无法核对来源，必须重新生成草案`)
  }
  const snapshot = getValue(packet, 'input_snapshot', undefined)
  const version = snapshotVersion(snapshot)
  if (version !== INPUT_DIGEST_VERSION) {
    throw new DraftConfirmationError(
      `${label}缺少当前版本的来源快照（期望版本 ${INPUT_DIGEST_VERSION}，实际 `
      + `${version !== null && version !== undefined ? version : '缺失'}）；必须重新生成草案并重新确认`,
    )
  }
  if (!pyTruthy(getValue(packet, 'input_fingerprints', undefined))) {
    throw new DraftConfirmationError(`${label}的来源快照为空，无法复核来源，必须重新生成草案`)
  }
  const drifted = verifySnapshot(snapshot, dirname(String(packetRoot)))
  if (pyTruthy(drifted)) {
    throw new DraftConfirmationError(
      '本次审阅读到的来源已经变化，必须重新生成草案并重新确认：'
      + drifted.map((item) => `${item.path}（${item.reason}）`).join('；'),
    )
  }
  return snapshot
}

// --------------------------------------------------------------------------
// 计划生成时渲染卡片正文
//
// 执行器（`plan-execution.js`）的可执行动作集只有 `write-file` / `merge-json` /
// `append-generation-record` / `update-progress` / `finalize-import`，并且把契约写在
// 错误信息里：「需要写正文卡的操作必须携带已渲染好的 content（不能在执行时再生成）」。
//
// 因此本模块**不发** `upsert` / `upsert-character-snapshot` 这类语义操作：执行器会以
// `PLAN_OPERATION_NOT_EXECUTABLE` 把**整条计划**拒绝——计划能生成、能预览、能确认，
// 一到执行一条也落不了盘。渲染发生在**计划生成时**：作者在计划里看到的摘要，就是执行器
// 将要写入的字节。与 `secondary-cards.js::buildChangePlan` 同一做法。
//
// 行纪律与 `host/setting-editor.js` 相同：**只换改动的那一行**，其余行（未知键、作者
// 手写的行尾注释、引号风格、键序、正文）逐字节照抄。重新序列化整个 frontmatter 块能满足
// 今天的要求，却在序列化器与作者手写格式第一次不一致时失败；照抄行不会不一致。
//
// 新建卡片**不写 `last_reviewed`**：本模块没有可注入的时钟，读系统时钟会把当天日期
// 算进 `plan_digest`，于是作者确认过的计划过一天就变成"摘要不匹配"（这正是
// `preset_prompt` 被剔出摘要的同一类问题）。日期由作者复核时补，校验器会提示
// `FM_MISSING_FIELD`——这比一个每天失效的确认门槛好得多。
// --------------------------------------------------------------------------

/**
 * 角色状态卡里**不是角色条目**的键：它们是这次快照的上下文，不是某个角色的状态。
 *
 * 少了这张表，`{"source_directory": "characters/volume-01/"}` 会被当成"有个叫
 * source_directory 的角色"，于是计划里多出一张 `source_directory-V01.md` 的角色卡。
 */
const STATE_CONTEXT_KEYS = Object.freeze(new Set([
  'source_directory', 'volume_id', 'volume', 'state_basis', 'basis', 'notes', 'summary', 'reason',
]))

/** ASCII 蛇形键按 frontmatter 键写；其余（含中文标签）按正文条目写（与卡片模板同形）。 */
const FRONTMATTER_KEY_RE = /^[a-z][a-z0-9_]*$/

/** JSON Pointer 里不允许出现这些分量（执行器按原型链污染拒绝）。 */
const FORBIDDEN_POINTER_PARTS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']))

/**
 * 正则元字符转义（字段名进匹配模板用）。
 * @param {unknown} text - 文本。
 * @returns {string} 转义后的文本。
 */
function escapeForRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 一个字段值的单行文本（正文条目与 frontmatter 共用同一份取值口径）。
 *
 * 数组按「、」连接（卡片模板里的写法），对象用单行 JSON——**不猜**语义，
 * 只保证同一份确认内容每次渲染出同样的字节。
 * @param {unknown} value - 字段值。
 * @returns {string} 文本（可能含换行）。
 */
function renderFieldScalar(value) {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value.replace(/\r\n?/g, '\n')
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (typeof value === 'number') return String(value)
  if (Array.isArray(value)) return value.map((item) => renderFieldScalar(item)).join('、')
  return jsonText(value).trim()
}

/**
 * 正文条目里的值：多行值续行缩进两格，仍属于同一个条目。
 * @param {unknown} value - 字段值。
 * @returns {string} 可写进条目的文本。
 */
function renderBulletValue(value) {
  return renderFieldScalar(value)
    .split('\n')
    .map((line, index) => (index === 0 ? line : `  ${line}`))
    .join('\n')
}

/**
 * frontmatter 的值：必须写在一行里，多行值折成一行。
 *
 * 需要引号时按需加引号（`parseScalar` 只剥一层首尾引号，没有转义机制），
 * 因此值同时含单双引号时**拒绝渲染**，而不是写出一份读不回原样的 frontmatter。
 * @param {unknown} value - 字段值。
 * @returns {string} 单行文本。
 * @throws {DraftConfirmationError} 值同时含单双引号时。
 */
function renderFrontmatterValue(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => renderFieldScalar(item)).join(', ')}]`
  }
  const text = renderFieldScalar(value)
    .split('\n')
    .map((line) => line.trim())
    .join(' ')
    .trim()
  if (text === '') return '""'
  const folded = text.toLowerCase()
  const needsQuote = /[:#]/.test(text) || text.startsWith('-') || text.startsWith('*')
    || ['true', 'false', 'null', '~', 'yes', 'no'].includes(folded)
  if (!needsQuote) return text
  const hasDouble = text.includes('"')
  const hasSingle = text.includes("'")
  if (hasDouble && hasSingle) {
    throw new DraftConfirmationError(
      `字段值同时含单双引号，行式 frontmatter 没有转义机制，写出去会读不回原样：${text}`,
    )
  }
  return hasDouble ? `'${text}'` : `"${text}"`
}

/**
 * frontmatter 结束行的下标（`---`）；没有 frontmatter 块时返回 `-1`。
 * @param {string[]} lines - 已按 `\n` 拆开的行。
 * @returns {number} 下标或 `-1`。
 */
function frontmatterEnd(lines) {
  if (lines.length === 0) return -1
  if (lines[0].replace(/^\uFEFF/, '').trim() !== '---') return -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') return index
  }
  return -1
}

/**
 * 把一条字段写进卡片的行里，**只替换它自己占的那一行**。
 *
 * - ASCII 蛇形键 → frontmatter 键行；键不存在时在 frontmatter 末尾补一行（既有行不动）；
 * - 其余标签 → 正文条目 `- <标签>：<值>`；条目不存在时在文末补一条。
 *
 * 引号风格照旧：作者写 `id: "CHAR-A"` 就还他带引号的那一行。
 * @param {string[]} lines - 卡片行。
 * @param {unknown} name - 字段名。
 * @param {unknown} value - 字段值。
 * @returns {{lines: string[], changed: boolean}} 结果行。
 */
function upsertFieldIntoLines(lines, name, value) {
  const label = String(name)
  if (FRONTMATTER_KEY_RE.test(label)) {
    const end = frontmatterEnd(lines)
    if (end > 0) {
      const pattern = new RegExp(`^([ \\t]*)${escapeForRegExp(label)}[ \\t]*:(.*)$`)
      for (let index = 1; index < end; index += 1) {
        const match = pattern.exec(lines[index])
        // 只认**顶层**键：缩进行属于上一个键的嵌套块，不是它自己。
        if (match === null || match[1] !== '') continue
        const previous = match[2].trim()
        const quoted = (previous.startsWith('"') && previous.endsWith('"'))
          || (previous.startsWith("'") && previous.endsWith("'"))
        const rendered = renderFrontmatterValue(value)
        const next = [...lines]
        next[index] = `${match[1]}${label}: ${quoted ? `${previous[0]}${rendered}${previous[0]}` : rendered}`
        return { lines: next, changed: true }
      }
      const next = [...lines]
      next.splice(end, 0, `${label}: ${renderFrontmatterValue(value)}`)
      return { lines: next, changed: true }
    }
  }
  const pattern = new RegExp(`^([ \\t]*[-*][ \\t]+)${escapeForRegExp(label)}[ \\t]*[：:][ \\t]*(.*)$`)
  for (let index = 0; index < lines.length; index += 1) {
    const match = pattern.exec(lines[index])
    if (match === null) continue
    const next = [...lines]
    next[index] = `${match[1]}${label}：${renderBulletValue(value)}`
    return { lines: next, changed: true }
  }
  // 没有对应行：在文末补一条。既有行一行不动（不重排、不改引号、不补默认值）。
  const appended = `- ${label}：${renderBulletValue(value)}`
  const next = [...lines]
  if (next.length > 0 && next[next.length - 1] === '') next.splice(next.length - 1, 0, appended)
  else next.push(appended)
  return { lines: next, changed: true }
}

/**
 * 把作者确认的字段渲染成一张**完整**的卡片文件文本。
 *
 * `existing` 非空时是"就地更新"：逐字段替换它自己占的行，其余行逐字节照抄。
 * 空（文件不存在）时按卡片模板的形状新建：frontmatter（身份行 + ASCII 键字段）+
 * `# 标题` + 逐条正文条目。
 *
 * @param {{fields?: Record<string, unknown>, existing?: string, title?: string,
 *   identity?: string[]}} [options] - 字段、既有正文、标题与身份行。
 * @returns {string} 完整文件文本（以 `\n` 结尾）。
 */
export function renderConfirmedCard(options = {}) {
  const fields = isMapping(options.fields) ? options.fields : {}
  const existing = typeof options.existing === 'string' ? options.existing : ''
  if (existing !== '') {
    let lines = existing.split('\n')
    for (const [name, value] of Object.entries(fields)) {
      lines = upsertFieldIntoLines(lines, name, value).lines
    }
    return lines.join('\n')
  }
  const identity = Array.isArray(options.identity) ? options.identity.map((line) => String(line)) : []
  const frontmatter = identity.filter(line => !Object.hasOwn(fields, line.split(':', 1)[0].trim()))
  const bullets = []
  for (const [name, value] of Object.entries(fields)) {
    if (FRONTMATTER_KEY_RE.test(String(name))) {
      frontmatter.push(`${name}: ${renderFrontmatterValue(value)}`)
    } else {
      bullets.push(`- ${name}：${renderBulletValue(value)}`)
    }
  }
  const lines = ['---', ...frontmatter, '---', '', `# ${String(options.title ?? '卡片')}`, '']
  if (bullets.length > 0) lines.push(...bullets, '')
  return lines.join('\n')
}

/**
 * 读一张既有的卡片（项目根相对路径按 `<story-bible>/…` 解析）。
 *
 * 读不到（不存在、不是普通文件、不可读）一律返回 `undefined`：那正是"新建卡片"的
 * 情况，不是错误。计划生成阶段读它，是为了把"改动哪一行"定死在**作者审阅的那一刻**。
 * @param {unknown} bibleRoot - story-bible 目录；缺失时返回 `undefined`。
 * @param {string} relative - story-bible 相对路径。
 * @returns {string|undefined} 卡片全文。
 */
function readCardSource(bibleRoot, relative) {
  if (!pyTruthy(bibleRoot)) return undefined
  const text = readTextIfExists(join(String(bibleRoot), ...String(relative).split('/')))
  return text === undefined ? undefined : text
}

/**
 * 一条**已渲染**的卡片写入项（`write-file`）。
 *
 * `content_digest` 是最终文件的摘要，执行器会再算一遍核对：作者审阅的字节与实际写入的
 * 字节必须是同一份。
 * @param {{storyBibleDir: string, relative: string, fields: Record<string, unknown>,
 *   title?: string, identity?: string[], bibleRoot?: unknown, extra?: Record<string, unknown>}} options - 参数。
 * @returns {Record<string, unknown>} change_set 条目。
 */
function cardWriteEntry(options) {
  const existing = readCardSource(options.bibleRoot, options.relative)
  const content = renderConfirmedCard({
    fields: options.fields,
    title: options.title,
    identity: options.identity,
    existing: existing ?? '',
  })
  return {
    operation: 'write-file',
    path: `${options.storyBibleDir}/${options.relative}`,
    content,
    content_digest: sha256Text(content),
    ...(options.extra ?? {}),
  }
}

/**
 * 一条 JSON 目标的合并项（`merge-json` 的 `set`）：把确认字段设进既有文档。
 *
 * 用于 P6d 的 `_meta/建库进度.json` 这类**本来就是 JSON** 的目标——在那里渲染一张
 * markdown 卡是错的，而"upsert 一个 JSON 键"正是 `set` 的语义。
 * @param {{storyBibleDir: string, relative: string, fields: Record<string, unknown>,
 *   extra?: Record<string, unknown>}} options - 参数。
 * @returns {Record<string, unknown>} change_set 条目。
 */
function jsonFieldEntry(options) {
  /** @type {Record<string, unknown>} */
  const sets = {}
  for (const [name, value] of Object.entries(options.fields)) {
    if (name === '' || FORBIDDEN_POINTER_PARTS.has(name)) continue
    sets[`/${name.replace(/~/g, '~0').replace(/\//g, '~1')}`] = value
  }
  const content = jsonText({ set: sets })
  return {
    operation: 'merge-json',
    path: `${options.storyBibleDir}/${options.relative}`,
    content,
    content_digest: sha256Text(content),
    ...(options.extra ?? {}),
  }
}

/**
 * 一条字段写入项：按目标是不是 JSON 选择 `merge-json` / `write-file`。
 *
 * 这是**唯一**的"读既有正文 → 渲染 → 算摘要"入口：P6 与 P0–P5 的确认计划共用它，
 * 两处各写一套时最容易出现"其中一处忘了算 content_digest"或"忘了保留既有行"。
 * @param {{storyBibleDir: string, relative: string, fields: Record<string, unknown>,
 *   title?: string, identity?: string[], bibleRoot?: unknown, extra?: Record<string, unknown>}} options - 参数。
 * @returns {Record<string, unknown>} change_set 条目。
 */
export function fieldWriteEntry(options) {
  if (String(options.relative).toLowerCase().endsWith('.json')) return jsonFieldEntry(options)
  return cardWriteEntry(options)
}

/**
 * 角色状态卡的**逐角色**条目：`{实体 ID: 状态字段}`；上下文键被剔除。
 * @param {unknown} fields - 确认的「角色状态卡」内容。
 * @returns {Array<[string, Record<string, unknown>]>} 逐角色条目（保持键序）。
 */
function characterStateEntries(fields) {
  if (!isMapping(fields)) return []
  const entries = []
  for (const [name, value] of Object.entries(fields)) {
    if (STATE_CONTEXT_KEYS.has(name)) continue
    if (value === null || value === undefined) continue
    entries.push([name, isMapping(value) ? { ...value } : { 角色状态: value }])
  }
  return entries
}

/**
 * 把角色状态卡转成**逐角色对象卡**的写入项（`write-file`），落点由唯一路由函数给出。
 *
 * 两件容易做错的事：
 *
 * 1. 目标写的是**目录**（`characters/<卷>/`）——目录不是文件，`write-file` 写不了它。
 *    这里按 `object_path('character', …)` 逐角色算出落点，并把对象身份写进变更项，
 *    让执行器核对同一份路由结论；
 * 2. 作者没给逐角色状态时退化为"把来源卷的卡快照到本卷"：逐字节复制来源正文，
 *    只把 frontmatter 的身份行（`id` / `scope` / `volume`）改成本卷的——**不发明**状态。
 *
 * @param {{bibleRoot: unknown, storyBibleDir: string, volume: string, fields: unknown,
 *   sourceDirectory?: string}} options - 参数。
 * @returns {Array<Record<string, unknown>>} 写入项列表（可能为空：没有可写的角色）。
 * @throws {DraftConfirmationError} 角色 ID 无法路由成本卷对象路径时。
 */
function characterSnapshotEntries(options) {
  const { bibleRoot, storyBibleDir, volume } = options
  const entries = []
  for (const [entityId, state] of characterStateEntries(options.fields)) {
    const [objectId, relative] = volumeObjectPath('character', { volume, entityId })
    if (objectId === undefined || relative === undefined) {
      throw new DraftConfirmationError(
        `角色 ${entityId} 无法路由成本卷对象路径（卷 ${volume}）：`
        + '对象 ID 里不能有路径分隔符、`..` 或盘符，请改用规范 ID（例如 CHAR-沈砚）',
      )
    }
    entries.push(cardWriteEntry({
      storyBibleDir,
      relative,
      fields: { ...state, status: 'confirmed' },
      title: objectId,
      identity: [
        `id: ${objectId}`,
        'type: character',
        'status: draft',
        'source:',
        'depends_on: []',
        'scope: volume',
        `volume: ${volume}`,
      ],
      bibleRoot,
      extra: {
        character_id: entityId,
        object_type: 'character',
        object_id: objectId,
        scope: 'volume',
        volume,
      },
    }))
  }
  if (entries.length > 0) return entries
  const copies = characterSnapshotCopies(options)
  if (copies.length > 0) return copies
  // 两条路都空：作者只给了上下文键、来源卷也没有卡。**确认内容不能就这么丢掉**，
  // 因此把它整体写成一张卷级状态卡。类型取 `plot-tracking` 而不是 `character`：
  // 后者会让"本卷已有有效角色对象"的门槛被一张状态账本误判为通过。
  return [fieldWriteEntry({
    storyBibleDir,
    relative: `characters/${volume}/角色状态卡.md`,
    fields: isMapping(options.fields) ? { ...options.fields } : {},
    title: `${volume} 角色状态卡`,
    identity: [
      `id: SB-${volume.toUpperCase()}-ROLE-STATE`,
      'type: plot-tracking',
      'status: confirmed',
      'source:',
      'depends_on: []',
      'scope: volume',
      `volume: ${volume}`,
    ],
    bibleRoot,
    extra: { volume },
  })]
}

/**
 * 没有逐角色状态时的退化路径：把来源卷的角色卡**原样快照**到本卷。
 *
 * 只改身份行（`id` / `scope` / `volume`）：正文与其余 frontmatter 行逐字节照抄。
 * 来源目录里没有卡片时返回空列表——那时确实没有可写的东西，计划如实少写，不编造内容。
 * @param {{bibleRoot: unknown, storyBibleDir: string, volume: string, sourceDirectory?: string}} options - 参数。
 * @returns {Array<Record<string, unknown>>} 写入项列表。
 */
function characterSnapshotCopies(options) {
  const { bibleRoot, storyBibleDir, volume } = options
  const source = String(options.sourceDirectory ?? '')
  if (!pyTruthy(bibleRoot) || source === '') return []
  const match = /(volume-\d+)/.exec(source)
  const sourceVolume = match === null ? volume : match[1]
  const directory = join(String(bibleRoot), ...source.split('/').filter((part) => part !== ''))
  let names
  try {
    names = readdirSync(directory)
  } catch {
    // 来源目录不存在：没有可快照的对象，如实返回空列表。
    return []
  }
  const entries = []
  for (const name of names.filter((item) => item.toLowerCase().endsWith('.md')).sort(compareCodeUnits)) {
    const entityId = name.slice(0, name.length - 3).replace(/-V\d+$/, '')
    const [objectId, relative] = volumeObjectPath('character', { volume, entityId })
    if (objectId === undefined || relative === undefined) continue
    const text = readCardSource(bibleRoot, `${source.replace(/\/+$/, '')}/${name}`)
    if (text === undefined) continue
    // 快照 = 来源正文 + 本卷身份行：其余行（正文、未知键、作者注释）逐字节照抄。
    const content = renderConfirmedCard({
      fields: {
        id: objectId,
        scope: 'volume',
        volume,
        ...(sourceVolume === volume ? {} : { source_volume: sourceVolume }),
      },
      existing: text,
      title: objectId,
      identity: [`id: ${objectId}`, 'type: character', 'status: draft'],
    })
    entries.push({
      operation: 'write-file',
      path: `${storyBibleDir}/${relative}`,
      content,
      content_digest: sha256Text(content),
      character_id: entityId,
      object_type: 'character',
      object_id: objectId,
      scope: 'volume',
      volume,
      snapshot_from: `${source.replace(/\/+$/, '')}/${name}`,
    })
  }
  return entries
}

/**
 * 把 `status=prepare` 的 P6a 草案转成**只写角色对象**的 pending 计划。
 *
 * 这是方案 6.1.7 要消除的循环的落点：旧流程"要出建卡计划，先得有卡"。现在
 * "缺角色卡的准备计划"可以正常产出，但它**做不了**卷纲这件事——写集里没有
 * `volumes/<卷>/卷纲.md`，也没有 `update-progress`，因此卷纲不会因为这份计划
 * 而进入有效状态。角色就绪后必须重新生成 P6a 草案、再确认卷纲。
 *
 * @param {Record<string, unknown>} packet - 草案包。
 * @param {Record<string, unknown>} answers - 作者确认内容（必须含「角色状态卡」）。
 * @param {string} currentDigest - 当前草案摘要（写进 `scope.draft_digest`）。
 * @param {Record<string, unknown>} sourceSnapshotUsed - 已核对的来源快照。
 * @returns {Record<string, unknown>} pending 变更计划（含 `plan_digest` 与 `preconditions`）。
 * @throws {DraftConfirmationError} 缺少「角色状态卡」内容时。
 */
function rolePreparationPlan(packet, answers, currentDigest, sourceSnapshotUsed) {
  const fields = getValue(answers, '角色状态卡', undefined)
  if (!isMapping(fields) || Object.keys(fields).length === 0) {
    throw new DraftConfirmationError('角色准备计划必须给出「角色状态卡」内容（逐角色状态）')
  }
  const volume = volumeName(String(getOr(packet, 'volume_id', 'volume-01')))
  const storyBibleDir = String(getOr(packet, 'story_bible_dir', 'story-bible'))
  const prior = previousVolume(volume)
  const packetRoot = getValue(packet, 'root', undefined)
  // 角色快照的落点是**具体角色卡**（`characters/<卷>/<对象 ID>.md`），由唯一路由函数给出；
  // 写集因此来自渲染出的变更项，而不是那个写不了的目录本身。
  const changeSet = characterSnapshotEntries({
    bibleRoot: packetRoot,
    storyBibleDir,
    volume,
    fields,
    sourceDirectory: `characters/${prior ?? volume}/`,
  })
  const presetPromptRaw = getValue(packet, 'preset_prompt', undefined)
  const presetPrompt = isMapping(presetPromptRaw) ? presetPromptRaw : {}
  const presetStamp = pyTruthy(getValue(presetPrompt, 'enabled', undefined))
    ? {
      preset_name: getValue(presetPrompt, 'preset_name', undefined),
      preset_digest: getValue(presetPrompt, 'digest', undefined),
      preset_order_id: getValue(presetPrompt, 'order_id', undefined),
    }
    : {}
  const inputFingerprints = getValue(packet, 'input_fingerprints', undefined)
  return createPlan({
    mode: 'incremental-edit',
    scope: {
      kind: 'volume-outline',
      volume_id: volume,
      subphase: 'P6a',
      preparation: true,
      draft_digest: currentDigest,
      input_digest: getValue(packet, 'input_digest', undefined),
      input_digest_version: getValue(packet, 'input_digest_version', undefined),
      story_bible_dir: storyBibleDir,
      preparation_reasons: [...(getOr(packet, 'preparation_reasons', []) ?? [])],
      ...presetStamp,
    },
    read_set: [...(getValue(packet, 'read_set', []) ?? [])],
    write_set: [...new Set(changeSet.map((item) => item.path))],
    change_set: changeSet,
    project_root: pyTruthy(packetRoot) ? dirname(String(packetRoot)) : null,
    source_preconditions: Array.isArray(inputFingerprints) ? inputFingerprints : null,
    source_snapshot: sourceSnapshotUsed,
    validation: [
      'python novel-setting-skill/scripts/validate_story_bible.py . --json',
      'python novel-setting-skill/scripts/audit_story_bible.py . --json',
    ],
  })
}

/**
 * 将作者确认的小批次草案转换为标准 pending 变更计划，不执行写入。
 *
 * `status=prepare` 只产出**角色准备计划**：写集里没有 `volumes/` 下任何文件，
 * 也没有 `update-progress`，因此"本卷卷纲进入有效状态"这件事不会被这份计划做到。
 *
 * 副作用：只读文件系统（来源快照核对、写集前置条件摘要）。校验不通过时抛
 * {@link DraftConfirmationError}，不返回半份计划。
 * @param {Record<string, unknown>} packet - 草案包（须 `status=review` 或 `status=prepare`）。
 * @param {Record<string, unknown>} answers - 作者确认内容（字段名保持中文标签原文）。
 * @param {string} confirmation - 作者提交的确认摘要（必须等于当前 `plan_digest`）。
 * @returns {Record<string, unknown>} pending 变更计划。
 * @throws {DraftConfirmationError} 状态非法 / 摘要不匹配 / 缺字段 / 章号错位 / 目标重复时。
 */
export function buildChangePlan(packet, answers, confirmation) {
  if (!isMapping(packet) || !['review', 'prepare'].includes(getValue(packet, 'status', undefined))) {
    throw new DraftConfirmationError('只有 status=review 或 status=prepare 的草案可以申请确认')
  }
  const currentDigest = packetDigest(packet)
  if (getValue(packet, 'plan_digest', undefined) !== currentDigest || confirmation !== currentDigest) {
    throw new DraftConfirmationError('草案摘要不匹配，必须基于当前草案重新确认')
  }
  if (!isMapping(answers)) {
    throw new DraftConfirmationError('作者确认内容必须是对象')
  }
  const sourceSnapshotUsed = requireCurrentSourceSnapshot(packet)
  const subphase = String(getValue(packet, 'subphase', ''))
  if (subphase === 'P6a' && getValue(packet, 'status', undefined) === 'prepare') {
    return rolePreparationPlan(packet, answers, currentDigest, sourceSnapshotUsed)
  }
  /** @type {[number[], Array<Record<string, unknown>>]|null} */
  let batchAnswers = null
  /** @type {readonly string[]|string[]} */
  let requiredFields
  if (subphase === 'P6a') {
    requiredFields = [...GATE_FIELDS[subphase], '角色状态卡']
  } else if (subphase === 'P6b') {
    const roundNumber = Math.trunc(Number(getValue(packet, 'refinement_round', 1)))
    const index = Math.max(1, Math.min(roundNumber, REFINEMENT_ROUNDS.length)) - 1
    requiredFields = REFINEMENT_ROUNDS[index][2]
  } else if (subphase === 'P6c' && getValue(packet, 'granularity', undefined) === 'chapter') {
    // 批量章节：答案是「本批章节」列表，每项各自带齐 CHAPTER_FIELDS。
    batchAnswers = chapterBatchAnswers(packet, answers)
    requiredFields = batchAnswers === null ? CHAPTER_FIELDS : []
  } else {
    requiredFields = GATE_FIELDS[subphase] ?? []
  }
  const missing = requiredFields.filter((field) => {
    const value = getValue(answers, field, undefined)
    if (value === null || value === undefined) return true
    if (typeof value === 'string' && value.trim() === '') return true
    if (!['前置依赖', '前置章节'].includes(field) && Array.isArray(value) && value.length === 0) return true
    return false
  })
  if (missing.length > 0) {
    throw new DraftConfirmationError(`作者确认仍缺少：${missing.join('、')}`)
  }
  const volume = volumeName(String(getOr(packet, 'volume_id', 'volume-01')))
  const storyBibleDir = String(getOr(packet, 'story_bible_dir', 'story-bible'))
  /** @type {string[]} */
  let chapterTargets = []
  /** @type {Array<Record<string, unknown>>} */
  let chapterEntries = []
  /** @type {number[]} */
  let chapterNumbers = []
  let target
  let record
  if (subphase === 'P6c' && getValue(packet, 'granularity', undefined) === 'chapter') {
    // 先读**草案声明的完整章号**，再决定允许哪种答案格式：多章草案必须用批量数组。
    // 旧实现缺少「本批章节」时直接走"单章平铺"兼容分支，把三章草案缩成单章——
    // 计划 scope 仍写着 [1,2,3]，实际只安排写第 1 章并只产出一条生成记录（实测 R02）。
    const declared = declaredChapters(packet)
    const unitNumber = positiveInt(getValue(packet, 'unit_number', undefined), 'unit_number')
    if (batchAnswers !== null) {
      ;[chapterNumbers, chapterEntries] = batchAnswers
    } else if (declared.length === 1) {
      chapterNumbers = [...declared]
      chapterEntries = [{ ...answers }]
    } else {
      throw new DraftConfirmationError(
        `草案声明了 ${declared.length} 章（${formatIntList(declared)}），单章平铺答案只能用于一章的草案；`
        + '请用「本批章节」数组逐章作答，或用更小的 --chapter-batch 重新生成草案',
      )
    }
    // 无论哪种输入，最终都落到**同一份规范化章号列表**上，再由它生成
    // scope / write_set / change_set / 生成记录名——四处必须同源。
    if (!sameNumbers(chapterNumbers, declared)) {
      throw new DraftConfirmationError(
        `答案章号与草案声明不一致：期望 ${formatIntList(declared)}，实际 ${formatIntList(chapterNumbers)}`,
      )
    }
    chapterNumbers = [...chapterNumbers]
    chapterTargets = chapterNumbers.map(
      (number) => `volumes/${volume}/章节/${pad2(unitNumber)}-${pad2(number)}.md`,
    )
    target = chapterTargets[0]
    record = chapterNumbers.length === 1
      ? `_meta/卷纲生成记录/${chapterRecordName(volume, unitNumber, chapterNumbers[0])}`
      : `_meta/卷纲生成记录/${volume}-P6c-chapter-${pad2(unitNumber)}-`
        + `${pad2(chapterNumbers[0])}-${pad2(chapterNumbers[chapterNumbers.length - 1])}.json`
  } else if (subphase === 'P6c') {
    const number = positiveInt(getOr(packet, 'next_unit_number', 1), 'next_unit_number')
    target = `volumes/${volume}/单元/${pad2(number)}.md`
    record = `_meta/卷纲生成记录/${volume}-${subphase}.json`
  } else if (subphase === 'P6d') {
    target = '_meta/建库进度.json'
    record = `_meta/卷纲生成记录/${volume}-${subphase}.json`
  } else {
    target = `volumes/${volume}/卷纲.md`
    record = `_meta/卷纲生成记录/${volume}-${subphase}.json`
  }
  target = `${storyBibleDir}/${target}`
  record = `${storyBibleDir}/${record}`
  const characterTarget = subphase === 'P6a' ? `${storyBibleDir}/characters/${volume}/` : null
  // 计划内的写集路径一律用本计划的 `story_bible_dir` 拼，不能混入裸相对路径。
  const chapterPaths = chapterTargets.map((item) => `${storyBibleDir}/${item}`)
  // 预设戳：把"本次共创用的哪份预设"记进生成记录与计划范围，
  // 这样"是否带着破限跑的"从留档里就能查，而不是只能靠会话自述。
  const presetPromptRaw = getValue(packet, 'preset_prompt', undefined)
  const presetPrompt = isMapping(presetPromptRaw) ? presetPromptRaw : {}
  const presetStamp = pyTruthy(getValue(presetPrompt, 'enabled', undefined))
    ? {
      preset_name: getValue(presetPrompt, 'preset_name', undefined),
      preset_digest: getValue(presetPrompt, 'digest', undefined),
      preset_order_id: getValue(presetPrompt, 'order_id', undefined),
    }
    : {}
  const sourceIds = [...(getValue(packet, 'source_ids', []) ?? [])]
  // 配置摘要随计划一起走：章节卡与生成记录都记下"这一章按哪一版配置写的"，
  // 配置改动后就能定位到受影响的章节，而不是只能整卷重审（方案 7.4）。
  const policyBlockRaw = getValue(packet, 'authoring_policy', undefined)
  const policyBlock = isMapping(policyBlockRaw) ? policyBlockRaw : {}
  const policyDigestValue = getOr(policyBlock, 'effective_digest', undefined)
    || getValue(policyBlock, 'digest', undefined)

  /**
   * 章节卡的**已渲染**写入项：正文在这里就渲染好（执行器不接受"执行时再生成"）。
   * @param {string} relative - 章节目标路径（story-bible 相对）。
   * @param {Record<string, unknown>} fields - 该章确认字段。
   * @returns {Record<string, unknown>} 变更项。
   */
  const chapterUpsert = (relative, fields) => cardWriteEntry({
    storyBibleDir,
    relative,
    fields: { ...fields, status: 'confirmed' },
    title: String(getOr(fields, '章节标题', `章节 ${pad2(chapterNumberOf(relative))}`)),
    identity: [
      // 作者给了 `chapter_id` 就用它，否则按路径算出可用的对象 ID（两者都是合法 ID）。
      `id: ${String(getOr(fields, 'chapter_id', chapterObjectId(relative)))}`,
      'type: chapter-card',
      'status: draft',
      'source:',
      'depends_on: []',
    ],
    bibleRoot: getValue(packet, 'root', undefined),
    extra: {
      subphase,
      source_ids: [...sourceIds],
      ...(pyTruthy(policyDigestValue) ? { authoring_policy_digest: policyDigestValue } : {}),
    },
  })

  /** @type {Array<Record<string, unknown>>} */
  const changeSet = []
  if (characterTarget) {
    // 角色目标在计划里写的是**目录**；真正写的是逐角色对象卡，落点由唯一路由函数给出。
    changeSet.push(...characterSnapshotEntries({
      bibleRoot: getValue(packet, 'root', undefined),
      storyBibleDir,
      volume,
      fields: getValue(answers, '角色状态卡', undefined),
      sourceDirectory: `characters/${previousVolume(volume) ?? volume}/`,
    }))
  }
  if (chapterPaths.length > 0) {
    // 逐章一一对应：第一个目标拿第一章的字段，第二个拿第二章的……不再先造一条
    // "通用首条"再补后面的章。
    //
    // 旧实现有两处错位：
    // 1. 首条 upsert 无条件 `deepcopy(answers)`——多章时第一个目标收到的是
    //    整个 `{"本批章节": [...]}` 外层答案，不是第一章字段；
    // 2. 后续 `zip(chapter_targets[1:], batch_answers[1])` 里的
    //    `batch_answers[1]` 是**全部章节字段列表**（不是"从第二章开始的列表"），
    //    整体错一位：第二个目标拿到第一章、第三个拿到第二章，第三章字段虽在
    //    第一条的嵌套数组里却从未被分配到第三章文件。
    for (let index = 0; index < chapterPaths.length; index += 1) {
      // `chapterTargets` 是 story-bible 相对路径（`cardWriteEntry` 自己补目录前缀）；
      // `chapterPaths` 已带前缀，只用于路径/章号自检。
      changeSet.push(chapterUpsert(chapterTargets[index], chapterEntries[index] ?? {}))
    }
    // 构建完成后自检：每个章节 upsert 的路径章号必须与它自己的 `章节位置` 一致，
    // 且没有遗漏或重复。错位一旦发生就是**按错误内容写章节卡**，比报错严重得多。
    if (chapterPaths.length !== chapterEntries.length) {
      throw new DraftConfirmationError(
        `本批章节的目标数（${chapterPaths.length}）与内容数（${chapterEntries.length}）不一致`,
      )
    }
    const duplicates = [...new Set(
      chapterPaths.filter((path) => chapterPaths.filter((item) => item === path).length > 1),
    )].sort(compareCodeUnits)
    if (duplicates.length > 0) {
      throw new DraftConfirmationError(`本批章节的目标文件重复：${duplicates.join('、')}`)
    }
    // `章节位置` 缺失时不做断言：单章平铺写法历史上不要求这个字段，
    // 强行要求会改变既有 CLI 契约。字段在就必须对得上。
    const mismatched = []
    for (let index = 0; index < chapterPaths.length; index += 1) {
      const position = getValue(chapterEntries[index], '章节位置', undefined)
      if (position === null || position === undefined) continue
      if (chapterNumberOf(chapterPaths[index]) !== Math.trunc(Number(position))) {
        mismatched.push([chapterPaths[index], position])
      }
    }
    if (mismatched.length > 0) {
      throw new DraftConfirmationError(
        '本批章节的路径章号与「章节位置」不一致：'
        + mismatched.map(([path, number]) => `${path}↔${number}`).join('、'),
      )
    }
  } else {
    // 卷纲 / 单元卡 / P6d 的进度文件：同样是"计划生成时渲染好内容"的写入项。
    const relative = target.slice(storyBibleDir.length + 1)
    const unitMatch = subphase === 'P6c' ? /(\d+)\.md$/.exec(relative) : null
    const identity = unitMatch !== null
      ? [
        `id: ARC-EP-${unitMatch[1]}`,
        'type: episode-ledger',
        'status: confirmed',
        'source:',
        'depends_on: []',
      ]
      : [
        `id: VOL-${volume.toUpperCase()}-OUTLINE`,
        'type: volume-outline',
        'status: draft',
        'source:',
        'depends_on: []',
        `volume_id: ${volume}`,
      ]
    changeSet.push(fieldWriteEntry({
      storyBibleDir,
      relative,
      // 「角色状态卡」是**逐角色对象卡**的内容（见 characterSnapshotEntries），不是这张
      // 卷纲/单元卡的字段：把它一起渲染进卷纲会让同一份确认内容出现两份互相竞争的载体。
      fields: Object.fromEntries(
        [...Object.entries(answers).filter(([name]) => !(characterTarget && name === '角色状态卡')), ['status', 'confirmed']],
      ),
      title: `${subphase} 卷纲`,
      identity,
      bibleRoot: getValue(packet, 'root', undefined),
      extra: { subphase, source_ids: [...sourceIds] },
    }))
  }
  // 生成记录要保存**来源选择规则**：来源范围取决于"本次产出哪一单元/哪些章"，
  // 这个参数只存在于当前草案上下文里，事后无法从产物可靠还原。没有它，上游漂移
  // 复核只能用另一套规则枚举来源，必然与确认时的摘要不符（实测 P6d 恒报漂移）。
  const recordSelector = snapshotSelector(sourceSnapshotUsed)
  if (subphase === 'P6c' && getValue(packet, 'granularity', 'unit') !== 'chapter') {
    const number = getValue(packet, 'next_unit_number', 1)
    changeSet.push(fieldWriteEntry({ storyBibleDir, relative: `volumes/${volume}/阶段节拍.md`,
      fields: { [`单元${pad2(number)}`]: structuredClone(answers) }, title: '阶段节拍',
      identity: [`id: ARC-BEATS-${volume.toUpperCase()}`, 'type: volume-outline', 'status: confirmed'],
      bibleRoot: getValue(packet, 'root', undefined) }))
  }
  changeSet.push({
    operation: 'append-generation-record',
    path: record,
    input_digest: getValue(packet, 'input_digest', undefined),
    invalidates: [...(getValue(packet, 'invalidates', []) ?? [])],
    ...(subphase === 'P6b' ? { refinement_round: getValue(packet, 'refinement_round', 1) } : {}),
    ...(pyTruthy(recordSelector) ? { source_selector: recordSelector } : {}),
    ...(pyTruthy(policyDigestValue)
      ? { authoring_policy_digest: policyDigestValue, authoring_policy_revision: getValue(policyBlock, 'revision', undefined) }
      : {}),
    ...presetStamp,
  })
  const packetRoot = getValue(packet, 'root', undefined)
  const inputFingerprints = getValue(packet, 'input_fingerprints', undefined)
  return createPlan({
    mode: 'incremental-edit',
    // scope / write_set / change_set / 生成记录名全部由**同一份规范化章号列表**生成；
    // 没有 `chapter_numbers` 的子阶段保持原样，不凭空多出字段。
    scope: {
      kind: 'volume-outline',
      volume_id: volume,
      subphase,
      granularity: getValue(packet, 'granularity', 'unit'),
      unit_number: getValue(packet, 'unit_number', undefined),
      chapter_number: getValue(packet, 'chapter_number', undefined),
      chapter_numbers: chapterNumbers.length > 0
        ? [...chapterNumbers]
        : [...(getValue(packet, 'chapter_numbers', []) ?? [])],
      draft_digest: currentDigest,
      input_digest: getValue(packet, 'input_digest', undefined),
      input_digest_version: getValue(packet, 'input_digest_version', undefined),
      story_bible_dir: storyBibleDir,
      ...(pyTruthy(policyDigestValue)
        ? { authoring_policy_digest: policyDigestValue, authoring_policy_revision: getValue(policyBlock, 'revision', undefined) }
        : {}),
      ...presetStamp,
    },
    read_set: [...(getValue(packet, 'read_set', []) ?? [])],
    // 写集与变更项必须同源：执行器会拒绝"会写但没有登记在 write_set 里的文件"。
    write_set: [...new Set(changeSet.map((item) => item.path))],
    change_set: changeSet,
    project_root: pyTruthy(packetRoot) ? dirname(String(packetRoot)) : null,
    source_preconditions: Array.isArray(inputFingerprints) ? inputFingerprints : null,
    source_snapshot: sourceSnapshotUsed,
    validation: [
      'python novel-setting-skill/scripts/validate_story_bible.py . --json',
      'python novel-setting-skill/scripts/audit_story_bible.py . --json',
    ],
  })
}

/**
 * Python `list` 的 `repr`（诊断文案里的章号列表回显，`f"{declared}"` 的等价物）。
 * @param {Array<unknown>} values - 值列表。
 * @returns {string} 形如 `[5, 6]` 的文本。
 */
function formatIntList(values) {
  return `[${values.map((value) => String(Math.trunc(Number(value)))).join(', ')}]`
}

/**
 * 两个数字列表是否逐项相等（顺序敏感）。
 * @param {Array<unknown>} left - 左列表。
 * @param {Array<unknown>} right - 右列表。
 * @returns {boolean} 是否相等。
 */
function sameNumbers(left, right) {
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (Math.trunc(Number(left[index])) !== Math.trunc(Number(right[index]))) return false
  }
  return true
}

/** @param {string} left - 左值。 @param {string} right - 右值。 @returns {number} 码元序比较。 */
function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * Python `:02d` 的等价实现。
 * @param {number} value - 整数。
 * @returns {string} 至少两位的十进制字符串。
 */
function pad2(value) {
  const text = String(Math.trunc(Number(value)))
  if (text.startsWith('-')) return `-${text.slice(1).padStart(2, '0')}`
  return text.padStart(2, '0')
}

/**
 * 供其他分区/测试按名取用的聚合入口（与 Python `__all__` 对齐）。
 *
 * 注意：`volumeName` 与 `DraftConfirmationError` 由 `./draft-parts.js` 转发，
 * 这里只把本模块自己的公开名列出来，避免"同名再导出"造成歧义。
 */
export const __ALL__ = Object.freeze([
  'requireCurrentSourceSnapshot',
  'buildChangePlan',
  // JS 侧新增（源实现没有）：计划生成时渲染卡片正文的唯一实现，
  // P0–P5 的确认计划（`commands/phase-draft.js`）与 P6 共用它，避免两处各写一套。
  'renderConfirmedCard',
  'fieldWriteEntry',
])
