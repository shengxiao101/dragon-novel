/**
 * 为 P6 生成确定性的、只读的卷纲分阶段计划。
 *
 * **只读**：本工具永不创建、修改或删除任何文件（`safe_to_execute` 恒为 `false`，
 * `approval_required` 恒为 `true`）。它只回答"当前子阶段还缺什么、下一步该问什么"，
 * 并把答案交给共创会话；真正的写入由变更管理流程在作者授权后进行。
 *
 * 源实现：`novel-setting-skill/scripts/volume_outline_plan.py`（`main(argv) -> int`）。
 *
 *     node -e "import('./src/commands/volume-outline-plan.js').then(m => m.runVolumeOutlinePlan(['.', '--json']))"
 *
 * 退出码：0 正常；2 输入不可用（参数错误、`buildPlan` 的参数校验失败，或计划带
 * **错误级结构化诊断**：`UNSUPPORTED_PHASE` / `BLOCKING_REASONS_UNAVAILABLE`）。
 * 诊断一律走结构化输出，**永不**把栈抛给作者（见 {@link contentGaps} 的说明）。
 *
 * 领域逻辑一律从 `../story-bible/*.js` 与 `../lib/*.js` 导入；本模块只承载源脚本
 * 自身的规划逻辑（子阶段推导、内容缺口、下一步提问、计划摘要）与 CLI 外壳。
 *
 * **刻意偏离源实现的地方**（其余行为逐字对照）：
 *
 * 1. P6d 卷交接门槛：源实现的 `GATE_FIELDS["P6d"]` 是空元组，走到 P6d 必抛
 *    `KeyError: 'P6d'`（审计发现 B25）；这里登记真实门槛并返回缺口（见 {@link PHASE_GATES}）；
 * 2. 未登记子阶段与 `blocking_reasons` 不再抛异常，改为结构化诊断
 *    （见 {@link UNSUPPORTED_PHASE} 与 {@link BLOCKING_REASONS_UNAVAILABLE}）；
 * 3. 畸形进度文件上的宽容取值（见 {@link mappingGet}）。
 *
 * 源实现开头的 `configure_utf8_stdio()` 在 JS 侧不需要等价动作：Node 的 stdout/stderr
 * 本来就是 UTF-8，返回的 `stdout` 字符串始终是 UTF-8（见 `./cli-run.js` 的 `utf8StdioNoop`）。
 * 源实现的 `sys.path.insert(0, SCRIPT_DIR)` 由 ESM 的相对导入表达，因此不搬。
 *
 * @module commands/volume-outline-plan
 */

import { readdirSync, statSync } from 'node:fs'
import { basename, join, relative, resolve } from 'node:path'

import {
  commandResult,
  flag,
  option,
  parseArgvOrError,
  positional,
  resolveArgvPath,
} from './cli-run.js'
import { errorMessage } from '../lib/errors.js'
import { digestJson, jsonDumps, parseJson } from '../lib/json.js'
import { DERIVED_ROOT_PARTS, resolveStoryBible } from '../lib/paths.js'
import { ILLUSTRATION_DIRNAME, illustrationStatus, loadRecordState } from '../story-bible/comfyui.js'
import { parseFrontmatter } from '../story-bible/contracts.js'
import { loadVolumeManifest } from '../story-bible/identity.js'
import { INTERACTION_POLICY } from '../story-bible/p-phases.js'
import { DRIVER_AXES, GATE_FIELDS, PHASE_ARTIFACTS, SEQUENCE, TYPE_PROFILES } from '../story-bible/p6-state.js'
import { buildPresetPrompt } from '../story-bible/tavern-prompt.js'
import { readSourceText } from '../story-bible/textcache.js'

/**
 * 子阶段退出门槛字段。
 *
 * `P6a` / `P6b` 逐字取自 `GATE_FIELDS`，`P6c` 补一条「卷内阶段节拍」，与源实现一致。
 *
 * **刻意偏离源实现（P6d）**：源实现的 `GATE_FIELDS["P6d"]` 是空元组，字典推导式因此
 * 不会带出 `P6d`，`_content_gaps` 随后直接下标，抛 `KeyError: 'P6d'`（审计发现 B25）。
 * 任何 P6a–P6c 已完成的库都会走到 `P6d`，于是规划命令在**交接之前**崩溃——而规划器的
 * 契约恰恰是"返回还缺什么、下一步问什么"。这里按 `P6a`/`P6b`/`P6c` 完全相同的
 * 字段描述形状（字符串标签数组，逐条与 `卷纲.md` 的已填写标签比对）登记 P6d 的
 * 卷交接门槛：
 *
 * - `卷末状态`：卷末状态包（end-state package）已记录且有效；
 * - `角色立绘处置`：每个 required 角色立绘已核验或已明确豁免；
 * - `交接凭据`：交接凭据/证据已在卷纲里留痕；
 * - `下一卷前置`：下一卷的前置条件已记录。
 *
 * @type {Record<string, readonly string[]>}
 */
export const PHASE_GATES = (() => {
  const gates = {}
  for (const name of Object.keys(GATE_FIELDS)) {
    if (name === 'P6a' || name === 'P6b') gates[name] = [...GATE_FIELDS[name]]
  }
  gates.P6c = ['卷内阶段节拍']
  gates.P6d = ['卷末状态', '角色立绘处置', '交接凭据', '下一卷前置']
  return gates
})()

/**
 * 未登记子阶段的稳定诊断码。
 *
 * 由 {@link contentGaps} 在 `PHASE_GATES` 里查不到该子阶段时返回，**替代**源实现的
 * `KeyError`：诊断里带 `subphase` / `code` / `message` / `gaps`，`gaps` 为空数组。
 * @type {string}
 */
export const UNSUPPORTED_PHASE = 'UNSUPPORTED_PHASE'

/**
 * P6d 已判定"不可交接"、但阻塞原因**无法枚举**时的稳定诊断码。
 *
 * 源实现在这条路径上抛 `KeyError: 'blocking_reasons'`（`plan["blocking_reasons"]`
 * 从未被初始化）。移植版把"原因可枚举"的正常情形落成 `plan.blocking_reasons` 列表，
 * 只有"立绘状态本身无法解析（配置/目录损坏）"才用本码说明"知道它被阻塞，但说不清
 * 为什么"——空数组会假装"没有原因"，那是另一种说谎。
 * @type {string}
 */
export const BLOCKING_REASONS_UNAVAILABLE = 'BLOCKING_REASONS_UNAVAILABLE'

/**
 * 对象 ID 的识别式（`\b(?:SB|WB|…)-…\b`）。
 *
 * Python 的 `re` 对 `str` 模式使用 **Unicode 感知** 的 `\b`（中文字符算词字符），
 * 而 JS 的 `\b` 只看 ASCII 词字符。为了等价，这里把两侧的 `\b` 写成基于
 * `\p{L}\p{N}_` 的环视——`"主线ARC-FOO"` 在 Python 下**不**匹配，移植版也必须不匹配。
 * @type {RegExp}
 */
const ID_RE = /(?<![\p{L}\p{N}_])(?:SB|WB|CHAR|FAC|LOC|ITEM|ARC|VOL)-[A-Z0-9\u4e00-\u9fff]+(?:-[A-Z0-9\u4e00-\u9fff]+)*(?![\p{L}\p{N}_])/gu

/** 正文标签里代表"尚未填写"的占位取值。 */
const UNFILLED_LABELS = new Set(['待作者确认', 'TBD', 'TODO', '待填写'])

/**
 * Python `ValueError` 的等价物：`buildPlan` 的参数校验失败。
 *
 * 源实现的 `main()` 只接住 `ValueError`，并把它渲染成 `VOLUME_PLAN_INVALID: <str(exc)>`；
 * 其它异常原样上抛。移植版沿用这条边界（参数错误与逐字文案都不变），但源实现里那两个
 * 可达的 `KeyError`（P6d、`blocking_reasons`）已被**结构化诊断**取代——见
 * {@link PlanKeyError}。这里用一个独立类而不是 `NovelError`：`NovelError` 的消息带
 * `<CODE>: ` 前缀，会把源实现的逐字文案改形。
 */
export class PlanValueError extends Error {
  /** @param {string} message - 与源实现 `ValueError` 逐字一致的文案。 */
  constructor(message) {
    super(message)
    this.name = 'ValueError'
  }
}

/**
 * Python `KeyError` 的等价物。
 *
 * 源实现在两处会抛 `KeyError`：走到 `P6d` 时的 `PHASE_GATES` 下标，以及
 * `plan["blocking_reasons"]`。移植版**不再抛它**——这两条路径都改成了结构化诊断
 * （见 {@link contentGaps} 与 {@link BLOCKING_REASONS_UNAVAILABLE}），因为规划器的
 * 契约是"返回还缺什么"，而不是把栈丢给作者。保留导出只为兼容既有调用方与源实现对照，
 * 本模块内部已无抛出点。
 */
export class PlanKeyError extends Error {
  /** @param {string} key - 缺失的键。 */
  constructor(key) {
    super(`'${key}'`)
    this.name = 'KeyError'
    this.key = key
  }
}

/**
 * 判定一个值是否是"对象映射"（排除 `null`、数组）。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否是映射。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Python `mapping.get(key, default)` 的等价物。
 *
 * 非映射一律返回默认值。源实现在 `build_plan` 里对 `progress["phases"]["P6"]["subphases"]`
 * 只对第一层做了 `isinstance(..., dict)` 保护，更深一层遇到非映射会抛 `AttributeError`；
 * 这里选择宽容处理：**只读**计划在畸形进度文件上给出 `P6a` 计划，比整段崩溃更有用。
 * 这是本模块第三处刻意偏离（清单见模块头）。
 *
 * @param {unknown} mapping - 待取值的映射。
 * @param {string} key - 键。
 * @param {unknown} [fallback] - 缺省值。
 * @returns {unknown} 取值或默认值。
 */
function mappingGet(mapping, key, fallback = undefined) {
  if (!isMapping(mapping)) return fallback
  const value = mapping[key]
  return value === undefined ? fallback : value
}

/**
 * 判定路径是否是目录（等价 `Path.is_dir()`）。
 * @param {string} path - 路径。
 * @returns {boolean} 是否目录。
 */
function isDir(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * 判定路径是否是普通文件（等价 `Path.is_file()`）。
 * @param {string} path - 路径。
 * @returns {boolean} 是否文件。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * Python `Path.as_posix()` 的等价物（Windows 反斜杠转 `/`）。
 * @param {string} value - 路径文本。
 * @returns {string} POSIX 形式。
 */
function toPosix(value) {
  return String(value).replace(/\\/g, '/')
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
 * 递归枚举目录下的**文件**（只返回文件，不跟随符号链接目录）。
 *
 * 与 `Path.rglob("*.md")` 的排序口径一致：调用方按相对 POSIX 路径排序。
 * @param {string} directory - 起始目录。
 * @returns {string[]} 绝对文件路径（未排序）。
 */
function walkFiles(directory) {
  const found = []
  const stack = [directory]
  while (stack.length > 0) {
    const current = stack.pop()
    let entries
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        stack.push(full)
      } else if (entry.isFile()) {
        found.push(full)
      }
    }
  }
  return found
}

/**
 * 列出目录下的直接子文件（等价 `Path.glob("<pattern>")`，非递归）。
 * @param {string} directory - 目录。
 * @param {string} prefix - 文件名前缀。
 * @param {string} suffix - 文件名后缀。
 * @returns {string[]} 绝对文件路径。
 */
function listFilesWith(directory, prefix, suffix) {
  let names
  try {
    names = readdirSync(directory, { withFileTypes: true })
  } catch {
    return []
  }
  const found = []
  for (const entry of names) {
    if (!entry.isFile()) continue
    if (!entry.name.startsWith(prefix) || !entry.name.endsWith(suffix)) continue
    found.push(join(directory, entry.name))
  }
  return found
}

/**
 * 读一份 JSON 文件；读不到或不是对象时返回空对象。
 *
 * 对应源实现的 `_read_json`：`OSError` / `UnicodeError` / `JSONDecodeError` 一律吞掉，
 * 非 `dict` 的载荷也返回 `{}`（计划仍然要能产出，不能因为一份进度文件坏掉就整段失败）。
 * @param {string} path - 文件路径。
 * @returns {Record<string, unknown>} 解析结果或空对象。
 */
function readJsonOrEmpty(path) {
  let text
  try {
    text = readSourceText(path)
  } catch {
    return {}
  }
  let value
  try {
    value = parseJson(text).value
  } catch {
    return {}
  }
  return isMapping(value) ? value : {}
}

/**
 * 取卷 ID 对应的单一目录名（对应源实现的 `_volume_name`）。
 * @param {string} volumeId - 卷 ID。
 * @returns {string} 目录名。
 * @throws {PlanValueError} `volume_id 必须是单一目录名`（文案逐字照抄源实现）。
 */
function volumeName(volumeId) {
  const value = String(volumeId).trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (value === '' || value === '.' || value === '..' || value.includes('/') || value.includes('..')) {
    throw new PlanValueError('volume_id 必须是单一目录名')
  }
  return value
}

/**
 * Python `text.split("---", 2)[1]` 的等价物：取第一段与第二段 `---` 之间的正文。
 * @param {string} text - 文件文本。
 * @returns {string} 分隔段；只有一段 `---` 时返回其后的全部文本。
 */
function frontmatterSection(text) {
  const first = text.indexOf('---')
  if (first < 0) return text
  const start = first + 3
  const second = text.indexOf('---', start)
  return second < 0 ? text.slice(start) : text.slice(start, second)
}

/**
 * 收集项目里出现过的对象 ID（对应源实现的 `_object_ids`）。
 *
 * 跳过 `_meta` / `_sources` 与派生根（`DERIVED_ROOT_PARTS`）；只扫 `*.md`。
 * 只读文件系统，不写任何文件。
 * @param {string} root - story-bible 目录。
 * @returns {Set<string>} 对象 ID 集合。
 */
function objectIds(root) {
  const ids = new Set()
  const files = walkFiles(root)
    .filter((path) => path.endsWith('.md'))
    .sort((left, right) => compareCodeUnits(toPosix(relative(root, left)), toPosix(relative(root, right))))
  for (const path of files) {
    const parts = toPosix(relative(root, path)).split('/')
    if (parts.includes('_meta') || parts.includes('_sources')) continue
    if (parts.length > 0 && DERIVED_ROOT_PARTS.has(parts[0])) continue
    let text
    try {
      text = readSourceText(path)
    } catch {
      continue
    }
    const body = text.startsWith('---') ? frontmatterSection(text) : text
    ID_RE.lastIndex = 0
    for (const match of body.matchAll(ID_RE)) ids.add(match[0])
  }
  return ids
}

/**
 * 按 UTF-16 码元比较两个字符串（`Path.relative_to(...).as_posix()` 的排序口径）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 负数、零或正数。
 */
function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * 把一行正文规整成标签候选：`line.strip().lstrip("#-* ").strip()`。
 * @param {string} line - 原始行。
 * @returns {string} 规整结果。
 */
function lineValue(line) {
  return line.trim().replace(/^[#\-* ]+/, '').trim()
}

/**
 * Python `re.split(r"[:：]", value, maxsplit=1)` 的等价物。
 * @param {string} value - 待切分文本。
 * @returns {[string, string|null]} 标签与内容（无冒号时内容为 `null`）。
 */
function splitLabel(value) {
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index]
    if (character === ':' || character === '：') {
      return [value.slice(0, index), value.slice(index + 1)]
    }
  }
  return [value, null]
}

/**
 * 文件里出现过的标签（对应源实现的 `_body_labels`）。
 *
 * 有冒号的行取冒号前的标签，**且只有内容非占位**才计入；没有冒号的行整行算标签。
 * 文件不存在或读不了时返回空集合。
 * @param {string} path - 文件路径。
 * @returns {Set<string>} 标签集合。
 */
function bodyLabels(path) {
  if (!isFile(path)) return new Set()
  let text
  try {
    text = readSourceText(path)
  } catch {
    return new Set()
  }
  const labels = new Set()
  for (const line of text.split(/\r\n|\r|\n/)) {
    const value = lineValue(line)
    if (value.includes(':') || value.includes('：')) {
      const [label, content] = splitLabel(value)
      const trimmed = (content ?? '').trim()
      if (trimmed !== '' && !UNFILLED_LABELS.has(trimmed)) labels.add(label.trim())
    } else if (value !== '') {
      labels.add(value)
    }
  }
  return labels
}

/**
 * 文件里**已填写**的标签（对应源实现的 `_filled_body_labels`）。
 *
 * 与 {@link bodyLabels} 的差别：没有冒号的行一律忽略；只统计内容非占位的行。
 * @param {string} path - 文件路径。
 * @returns {Set<string>} 已填写标签集合。
 */
function filledBodyLabels(path) {
  if (!isFile(path)) return new Set()
  let text
  try {
    text = readSourceText(path)
  } catch {
    return new Set()
  }
  const labels = new Set()
  for (const line of text.split(/\r\n|\r|\n/)) {
    const value = lineValue(line)
    if (value === '' || (!value.includes(':') && !value.includes('：'))) continue
    const [label, content] = splitLabel(value)
    const trimmed = (content ?? '').trim()
    if (trimmed !== '' && !UNFILLED_LABELS.has(trimmed)) labels.add(label.trim())
  }
  return labels
}

/**
 * 本卷 required 角色立绘的**处置证据**（只读，对应 `handoff.py` 的同一口径）。
 *
 * 判据只有一条：每个 required 角色要么有**核验证据**（记录条目 `state: verified`
 * 且带 `verified_ref`），要么有**明确豁免**（`state: waived` 且带 `waiver_ref`）。
 * 脚本不替作者判定"图对了"（那是审阅），但"这张图不做了"必须是**写下来的**决定，
 * 不能靠"记录里没有"来暗示——所以没有条目的 required 角色算未处置。
 *
 * required 集合来自分卷清单（`_meta/分卷清单/<卷>.json`）里 `role_state: required`
 * 的条目；没有清单时返回空集合，调用方退回立绘覆盖统计（见 {@link illustrationNotice}）。
 * 不读时钟、不写任何文件。
 *
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷目录名（`volume-01`）。
 * @returns {{required: string[], verified: string[], waived: string[], unresolved: string[]}}
 *   四组角色 ID（均已去重排序）：required 全集、已核验、已豁免、未处置。
 */
export function illustrationDisposition(root, volume) {
  const [manifest] = loadVolumeManifest(root, volume)
  const required = []
  if (isMapping(manifest) && Array.isArray(manifest.roles)) {
    for (const role of manifest.roles) {
      if (!isMapping(role) || role.role_state !== 'required') continue
      const id = role.object_id ?? role.entity_id
      if (typeof id === 'string' && id.trim() !== '') required.push(id.trim())
    }
  }
  const requiredIds = [...new Set(required)].sort(compareCodeUnits)
  const record = loadRecordState(root).record
  const prefix = `characters/${volume}/${ILLUSTRATION_DIRNAME}/`
  const verified = new Set()
  const waived = new Set()
  const entries = Array.isArray(record?.entries) ? record.entries : []
  for (const entry of entries) {
    if (!isMapping(entry)) continue
    if (!String(entry.path ?? '').startsWith(prefix)) continue
    const characterId = String(entry.character_id ?? '').trim()
    if (characterId === '') continue
    const state = String(entry.state ?? 'generated')
    const evidence = state === 'verified' ? entry.verified_ref : state === 'waived' ? entry.waiver_ref : null
    if (typeof evidence !== 'string' || evidence.trim() === '') continue
    if (state === 'verified') verified.add(characterId)
    else waived.add(characterId)
  }
  return {
    required: requiredIds,
    verified: [...verified].sort(compareCodeUnits),
    waived: [...waived].sort(compareCodeUnits),
    unresolved: requiredIds.filter((id) => !verified.has(id) && !waived.has(id)),
  }
}

/**
 * 当前子阶段的内容缺口（对应源实现的 `_content_gaps`），**结构化返回、永不抛出**。
 *
 * 返回值恒为 `{subphase, code, message, gaps}`：已登记子阶段（`P6a`–`P6d`）的
 * `code` 为 `null`、`message` 为 `''`，`gaps` 就是源实现返回的缺口列表；未登记
 * 子阶段返回 `code: UNSUPPORTED_PHASE` 的诊断，`gaps` 为空数组。
 *
 * **刻意偏离源实现**：源实现在 `PHASE_GATES[subphase]` 查不到时直接下标抛
 * `KeyError`（走到 P6d 必然触发，见 {@link PHASE_GATES}），命令入口又不接这个异常，
 * 于是作者拿到一次崩溃而不是"交接前还缺什么"。规划器只能如实回答"这个子阶段没有
 * 门槛定义"，不能崩。
 *
 * P6d 的两条**计算型**缺口（门槛标签之外）：
 *
 * 1. 单元卡目录里至少要有一张单元卡（原有规则）；
 * 2. 每个 required 角色立绘已核验或已明确豁免（见 {@link illustrationDisposition}）。
 *
 * @param {string} root - story-bible 目录。
 * @param {string} volumeRoot - 卷相对路径（`volumes/<卷>`）。
 * @param {string} subphase - 子阶段。
 * @returns {{subphase: string, code: string|null, message: string, gaps: string[]}} 结构化缺口。
 */
export function contentGaps(root, volumeRoot, subphase) {
  const gates = PHASE_GATES[subphase]
  if (gates === undefined) {
    return {
      subphase: String(subphase),
      code: UNSUPPORTED_PHASE,
      message: `未登记的子阶段「${subphase}」：PHASE_GATES 里没有它的门槛字段，无法判定内容缺口。`,
      gaps: [],
    }
  }
  const outline = join(root, volumeRoot, '卷纲.md')
  const labels = filledBodyLabels(outline)
  const gaps = gates.filter((item) => !labels.has(item))
  if (subphase === 'P6c') {
    const beatPath = join(root, volumeRoot, '阶段节拍.md')
    if (!isFile(beatPath)) {
      gaps.push('阶段节拍.md')
    } else if (bodyLabels(beatPath).size === 0) {
      gaps.push('阶段节拍内容')
    }
  }
  if (subphase === 'P6d') {
    const unitDir = join(root, volumeRoot, '单元')
    if (!isDir(unitDir) || listFilesWith(unitDir, '', '.md').length === 0) {
      gaps.push('至少一个已验证单元卡')
    }
    const volume = basename(toPosix(volumeRoot))
    for (const characterId of illustrationDisposition(root, volume).unresolved) {
      gaps.push(`角色立绘未核验也未豁免：${characterId}`)
    }
  }
  return { subphase: String(subphase), code: null, message: '', gaps }
}

/**
 * P6d 交接阻塞原因（对应源实现**从未初始化**的 `plan["blocking_reasons"]`）。
 *
 * 源实现在"P6d 且立绘未完成"这条唯一可达路径上抛 `KeyError: 'blocking_reasons'`。
 * 移植版把它落成真实列表：交接门槛必须**如实列出**阻塞原因，否则作者只看到一次崩溃，
 * 看不到该补什么。内容缺口与立绘缺口合并进同一份清单。
 *
 * @param {Record<string, unknown>} notice - {@link illustrationNotice} 的结果。
 * @param {string[]} gapList - P6d 的内容缺口。
 * @returns {string[]} 阻塞原因列表（无阻塞时为空数组）。
 */
function p6dBlockingReasons(notice, gapList) {
  const reasons = gapList.map((gap) => `P6d 内容缺口：${gap}`)
  if (!notice.blocking) return reasons
  if (notice.configured === false) {
    reasons.push('未配置立绘（assets/config/ComfyUI.md 不存在）：本卷完成与交接必须视为未完成')
    return reasons
  }
  if (notice.configured === null) {
    reasons.push(`立绘状态无法解析：${notice.error}`)
    return reasons
  }
  const unresolved = notice.unresolved_required ?? []
  for (const characterId of unresolved) {
    // 内容缺口里已经点过名的角色不再重复列一遍：同一份清单里同一件事说两遍只会让人
    // 以为有两个问题。
    if (gapList.some((gap) => gap.includes(characterId))) continue
    reasons.push(`required 角色 ${characterId} 的立绘既未核验也未豁免（分卷清单要求本卷必须处置）`)
  }
  for (const characterId of notice.materials_missing ?? []) {
    reasons.push(`角色 ${characterId} 缺少外貌/穿衣素材，无法立绘（仍计入 required 分母）`)
  }
  if (unresolved.length === 0 && (notice.materials_missing ?? []).length === 0 && notice.complete === false) {
    reasons.push(`本卷立绘覆盖未完成：${notice.pending} 张待生成/待核验（${notice.command}）`)
  }
  return reasons
}

/**
 * 从建库进度推导当前子阶段（对应源实现的 `_subphase`）。
 *
 * 返回 `SEQUENCE` 中第一个状态不是 `complete` 的子阶段；全部完成时返回 `P6d`。
 * @param {Record<string, unknown>} progress - 建库进度对象。
 * @returns {string} 子阶段名。
 */
function subphaseOf(progress) {
  const phases = mappingGet(progress, 'phases', {})
  const p6 = isMapping(phases) ? mappingGet(phases, 'P6', {}) : {}
  const subphases = isMapping(p6) ? mappingGet(p6, 'subphases', {}) : {}
  if (!isMapping(subphases)) return 'P6a'
  for (const name of SEQUENCE) {
    const value = mappingGet(subphases, name, {})
    if (!isMapping(value) || value.status !== 'complete') return name
  }
  return 'P6d'
}

/**
 * 本卷立绘状态（对应源实现的 `_illustration_notice`）。
 *
 * P6c **不阻塞**，P6d 与正式交接**独立判定**：
 *
 * 为什么分成两段：立绘依赖本机 ComfyUI 且是 GPU 任务，把它设成门禁会让
 * "作者只想赶紧写章节卡"的路径被一台没开机的显卡卡住，而章节卡并不依赖立绘。
 * 但反过来，"文本已就绪"与"立绘未完成"必须**分开记录**——完成与交接时不能因为
 * P6c 当时没拦，就默认立绘已经好了（方案 8.1 / 4 与 8.7）。所以这里的 `blocking`
 * 由 `subphase` 决定，而不是永远为假。
 *
 * 只读：不写任何文件，也不触发任何生成。
 *
 * **P6d 的判据（刻意偏离源实现的部分）**：源实现在这里只有"立绘覆盖是否 100%"，
 * 于是"作者明确豁免"与"漏做了"被混成同一种阻塞。移植版在分卷清单给出 required
 * 集合时改用 {@link illustrationDisposition} 的处置判据——**核验或豁免二者有一即可**，
 * 与 `handoff.py` 签发交接记录时用的是同一条规则；没有清单时才退回覆盖统计（原行为）。
 *
 * 已知差异：`error` 字段里的异常类名取 `error.name`。源实现是 `type(exc).__name__`，
 * 在本机通常渲染成 `ValueError`；移植后的领域模块抛的是 `ComfyUIError` / `NovelError`，
 * 因此该分支的类名文本不同（其余文案逐字一致）。
 *
 * @param {string} root - story-bible 目录。
 * @param {string} volume - 卷目录名。
 * @param {{subphase?: string}} [options] - `subphase` 缺省 `P6c`。
 * @returns {Record<string, unknown>} 立绘状态说明块。
 */
export function illustrationNotice(root, volume, options = {}) {
  const subphase = options.subphase ?? 'P6c'
  const blockingAllowed = subphase === 'P6d'
  let status
  try {
    status = illustrationStatus(root, volume)
  } catch (error) {
    // 配置解析失败也必须进入统一的结构化输出，而不是把整段 P6 计划打成未解释异常。
    return {
      configured: null,
      blocking: blockingAllowed,
      error: `${error?.name ?? 'Error'}: ${errorMessage(error)}`,
      note: '立绘状态无法解析：请先修复配置/目录问题再判定本卷是否可交接。',
    }
  }
  if (!status.configured) {
    return {
      configured: false,
      blocking: blockingAllowed,
      pending: 0,
      note: ('未配置立绘（assets/config/ComfyUI.md 不存在）：'
        + (blockingAllowed
          ? '本卷完成与交接必须视为未完成——「没配置」是待处理状态。'
          : '不影响本卷推进。')),
    }
  }
  const pending = status.missing
  const materials = status.materials_missing ?? []
  const requiredMissing = status.required_missing ?? []
  const complete = Boolean(status.complete) && materials.length === 0 && requiredMissing.length === 0
  // 只有 P6d 才需要处置证据；P6c 保持逐字不变（源实现对照逐字节比对的就是 P6c）。
  const disposition = blockingAllowed ? illustrationDisposition(root, volume) : null
  const byDisposition = disposition !== null && disposition.required.length > 0
  const notice = {
    configured: true,
    // P6c 只报告；P6d 才把它当成"本卷是否可交接"的一部分。
    blocking: blockingAllowed && (byDisposition ? disposition.unresolved.length > 0 : !complete),
    total: status.generatable,
    generated: status.generated,
    // 只按**存在性**统计：prompt 体依赖外部 tags，用幂等键判断会把已生成的图
    // 算成"待生成"（假警报）。
    pending,
    pending_characters: status.missing_characters,
    materials_missing: materials,
    required_missing: requiredMissing,
    complete,
    command: 'python novel-setting-skill/scripts/generate_character_illustrations.py . '
      + `--volume ${volume} --json`,
    note: (blockingAllowed
      ? 'P6d 与正式交接要求 required 角色都有立绘；未完成时本卷不能标记为可交接。'
      : '立绘不阻塞卷纲推进：章节卡可以先生成，立绘随时可补（顺序上仍是角色卡之后）。'),
  }
  if (disposition !== null) {
    notice.required = disposition.required
    notice.verified = disposition.verified
    notice.waived = disposition.waived
    notice.unresolved_required = disposition.unresolved
  }
  return notice
}

/**
 * 构造卷纲分阶段计划（对应源实现的 `build_plan`）。
 *
 * **只读**：永不创建、修改或删除文件。返回的 `plan_digest` 由整份计划（不含
 * `plan_digest` 自身）的规范 JSON 摘要得出，因此同一输入必然得到同一摘要。
 *
 * @param {string} root - 项目根或 story-bible 目录；内部按 `Path.resolve()` 语义正规化。
 * @param {string} [volumeId] - 卷 ID（单一目录名），缺省 `volume-01`。
 * @param {string} [granularity] - `unit` 或 `chapter`，缺省 `unit`。
 * @param {number|null} [unitNumber] - 单元号；章节粒度必填。
 * @param {number|null} [chapterNumber] - 章号；省略时按现有章节卡推算下一个。
 * @param {{preset?: string|null}} [options] - `preset` 为酒馆预设文件名或主干名。
 * @returns {Record<string, unknown>} 计划对象（含 `plan_digest`）。未登记子阶段不会被
 *   抛成异常，而是返回一份带 `diagnostics` 的计划（`code: UNSUPPORTED_PHASE`）。
 * @throws {PlanValueError} 参数校验失败时（文案逐字照抄源实现）。
 */
export function buildPlan(root, volumeId = 'volume-01', granularity = 'unit', unitNumber = null, chapterNumber = null, options = {}) {
  const preset = options.preset ?? null
  const resolvedRoot = resolve(String(root))
  const volume = volumeName(volumeId)
  if (granularity !== 'unit' && granularity !== 'chapter') {
    throw new PlanValueError('granularity 必须是 unit 或 chapter')
  }
  if (granularity === 'chapter' && unitNumber === null) {
    throw new PlanValueError('章节粒度必须指定 unit_number')
  }
  if (unitNumber !== null && unitNumber < 1) {
    throw new PlanValueError('unit_number 必须是正整数')
  }
  if (chapterNumber !== null && chapterNumber < 1) {
    throw new PlanValueError('chapter_number 必须是正整数')
  }
  const progressPath = join(resolvedRoot, '_meta', '建库进度.json')
  const progress = isDir(resolvedRoot) ? readJsonOrEmpty(progressPath) : {}
  let subphase = subphaseOf(progress)
  if (granularity === 'chapter') subphase = 'P6c'
  const ids = isDir(resolvedRoot) ? objectIds(resolvedRoot) : new Set()
  const volumeRoot = `volumes/${volume}`
  // read_set 与 write_set 同源：都相对项目根（story-bible 目录名取实际值）。
  const prefix = `${resolvedRoot.split(/[\\/]/).pop()}/`
  const readSet = [
    '索引.md',
    '_meta/契约.md',
    '_meta/建库进度.json',
    'plot/总纲.md',
    'plot/',
    'characters/',
    'factions/',
    'world/',
  ].map((item) => prefix + item)
  let requiredInputs = {
    P6a: ['master-outline or plot arc ID', 'reader-promise or plot-tracking ID', 'primary conflict ID'],
    P6b: [`${volumeRoot}/卷纲.md with confirmed P6a positioning`],
    P6c: [`${volumeRoot}/卷纲.md with confirmed P6b arc`],
    P6d: [`${volumeRoot}/阶段节拍.md`, `${volumeRoot}/单元/ with validated episode cards`],
  }[subphase] ?? []
  if (granularity === 'chapter') {
    requiredInputs = [
      `${volumeRoot}/单元/${pad2(unitNumber)}.md with confirmed unit card`,
      `${volumeRoot}/章节/ with contiguous chapter cards`,
    ]
  }
  const missingInputs = []
  const invalidatedSubphases = []
  if (subphase === 'P6a') {
    if (![...ids].some((item) => item.startsWith('ARC-'))) {
      missingInputs.push('卷定位需要至少一个已登记 ARC-* 主线或冲突 ID')
    }
    if (![...ids].some((item) => item.startsWith('SB-'))) {
      missingInputs.push('卷定位需要至少一个已登记 SB-* 承诺或谜团 ID')
    }
  } else {
    const artifact = join(resolvedRoot, volumeRoot, '卷纲.md')
    if (!isFile(artifact)) {
      missingInputs.push('卷定位产物不存在：' + `${volumeRoot}/卷纲.md`)
    }
  }
  const phasesRaw = mappingGet(progress, 'phases', {})
  const completed = isMapping(phasesRaw)
    ? mappingGet(mappingGet(phasesRaw, 'P6', {}), 'subphases', {})
    : {}
  if (isMapping(completed)) {
    for (const name of SEQUENCE) {
      const state = mappingGet(completed, name, {})
      if (isMapping(state) && state.status === 'complete' && contentGaps(resolvedRoot, volumeRoot, name).gaps.length > 0) {
        invalidatedSubphases.push(name)
      }
    }
  }
  const gapReport = contentGaps(resolvedRoot, volumeRoot, subphase)
  const contentGapList = gapReport.gaps
  if (granularity === 'chapter') {
    const unitPath = join(resolvedRoot, volumeRoot, '单元', `${pad2(unitNumber)}.md`)
    let unitText = ''
    try {
      unitText = readSourceText(unitPath)
    } catch {
      unitText = ''
    }
    const [unitMetadata] = parseFrontmatter(unitText)
    if (!isFile(unitPath) || unitMetadata.status !== 'confirmed') {
      missingInputs.push(`章节展开的父单元未确认：${volumeRoot}/单元/${pad2(unitNumber)}.md`)
    }
    const chapterDir = join(resolvedRoot, volumeRoot, '章节')
    const existing = isDir(chapterDir) ? listFilesWith(chapterDir, `${pad2(unitNumber)}-`, '.md') : []
    const numbers = []
    for (const path of existing) {
      const stem = basename(path).replace(/\.[^.]*$/, '')
      const token = stem.split('-').pop()
      if (token !== undefined && /^[0-9]+$/.test(token)) numbers.push(Number.parseInt(token, 10))
    }
    const expectedChapter = (numbers.length > 0 ? Math.max(...numbers) : 0) + 1
    if (chapterNumber === null) {
      chapterNumber = expectedChapter
    } else if (chapterNumber !== expectedChapter) {
      missingInputs.push(`下一个章节应为 ${pad2(unitNumber)}-${pad2(expectedChapter)}，不能跳号或重复生成`)
    }
  }
  if (contentGapList.length > 0) {
    for (const item of contentGapList) missingInputs.push(`${subphase} 内容缺口：${item}`)
  }
  if (gapReport.code !== null) {
    // 未登记子阶段：诊断本身就是缺口，计划照常返回（源实现会在这里抛 KeyError）。
    missingInputs.push(`${gapReport.code}: ${gapReport.message}`)
  }
  if (subphase === 'P6d') {
    if (!isFile(join(resolvedRoot, volumeRoot, '阶段节拍.md'))) {
      missingInputs.push('缺少卷内阶段节拍')
    }
    if (!isDir(join(resolvedRoot, volumeRoot, '单元'))) {
      missingInputs.push('缺少单元卡目录')
    }
  }
  // 未登记子阶段没有产物表：返回空列表而不是让下标抛 TypeError（计划仍要能被读）。
  let artifacts = (PHASE_ARTIFACTS[subphase] ?? []).map((item) => prefix + item.replaceAll('{volume}', volume))
  if (granularity === 'chapter') {
    artifacts = [`${prefix}${volumeRoot}/章节/${pad2(unitNumber)}-${pad2(chapterNumber)}.md`]
  }
  const nextQuestionMap = {
    P6a: ['本卷承接哪条已登记主线阶段目标？', '它决定卷级承诺、主线覆盖和后续卷弧线。', ['卷纲.md', '主线/承诺/冲突 ID']],
    P6b: ['卷末必须留下哪一个不可逆状态变化？', '它决定中段转折、代价、新债务和下一卷钩子。', ['卷纲.md 卷弧线字段']],
    P6c: ['卷弧线中的哪个因果节点应先拆成单元？', '它决定单元顺序和每个单元的局部目标。', ['阶段节拍.md', '单元卡']],
    P6d: ['本卷卷纲、角色状态卡和全部章节卡是否已经通过一致性审计？', '只有审计通过，才能解锁下一卷的角色状态更新与卷纲。', ['下一卷 P6a', 'characters/<next-volume>/', 'volumes/<next-volume>/卷纲.md']],
  }
  let [question, impact, blockedOutputs] = nextQuestionMap[subphase] ?? [
    '该子阶段没有登记门槛定义，无法给出下一步提问。',
    '先补齐 PHASE_GATES 与 nextQuestionMap 里该子阶段的定义，再继续规划。',
    [],
  ]
  if (contentGapList.length > 0) {
    const firstGap = contentGapList[0]
    const gapQuestions = {
      卷级承诺: '本卷最核心、且能在卷末获得回报的读者承诺是什么？',
      卷起点状态: '本卷开始时主角、主要关系和资源分别处于什么可观察状态？',
      阶段目标: '本卷结束前必须完成哪个阶段目标，完成证据是什么？',
      主线覆盖: '本卷具体承接哪些主线或剧情线 ID？',
      中段转折: '哪个事件会让主角重新定义目标或代价？',
      卷末高潮: '卷末高潮中主角做出什么不可逆选择？',
      升级与代价: '本卷获得什么能力/资源，又支付什么代价？',
      兑现后的新债务: '本卷回报之后留下哪项必须在后续处理的新债务？',
      下一卷钩子: '卷末留下哪个可行动的下一卷问题或威胁？',
      卷内阶段节拍: '卷弧线应分成哪几个阶段，每阶段的状态变化是什么？',
    }
    question = gapQuestions[firstGap] ?? question
    impact = `先补齐“${firstGap}”才能通过 ${subphase} 退出门槛并解锁后续产物。`
  }
  // 一次问完整组：内容缺口全部合并进这一轮，不再逐个来回。
  const gapQuestionMap = {
    卷级承诺: '本卷最核心、且能在卷末获得回报的读者承诺是什么？',
    卷起点状态: '本卷开始时主角、主要关系和资源分别处于什么可观察状态？',
    阶段目标: '本卷结束前必须完成哪个阶段目标，完成证据是什么？',
    主线覆盖: '本卷具体承接哪些主线或剧情线 ID？',
    中段转折: '哪个事件会让主角重新定义目标或代价？',
    卷末高潮: '卷末高潮中主角做出什么不可逆选择？',
    升级与代价: '本卷获得什么能力/资源，又支付什么代价？',
    兑现后的新债务: '本卷回报之后留下哪项必须在后续处理的新债务？',
    下一卷钩子: '卷末留下哪个可行动的下一卷问题或威胁？',
    卷内阶段节拍: '卷弧线应分成哪几个阶段，每阶段的状态变化是什么？',
    单元目标: '本单元承接哪个因果节点，并造成什么持久状态变化？',
  }
  let nextQuestions = contentGapList.map((gap) => ({
    field: gap,
    tier: 'key',
    question: gapQuestionMap[gap] ?? `${gap}：本阶段的具体结论是什么？`,
    impact: `补齐“${gap}”才能通过 ${subphase} 退出门槛。`,
    blocked_outputs: blockedOutputs,
  }))
  if (nextQuestions.length === 0) {
    nextQuestions = [{
      field: subphase,
      tier: 'batch',
      question,
      impact,
      blocked_outputs: blockedOutputs,
    }]
  }
  /** @type {Record<string, unknown>} */
  const plan = {
    version: 1,
    mode: 'volume-outline',
    root: toPosix(resolvedRoot),
    volume_id: volumeId,
    volume_path: volumeRoot,
    subphase,
    granularity,
    unit_number: unitNumber,
    chapter_number: chapterNumber,
    sequence: [...SEQUENCE],
    read_set: readSet,
    write_set: artifacts,
    required_inputs: requiredInputs,
    missing_inputs: missingInputs,
    content_gaps: contentGapList,
    invalidated_subphases: invalidatedSubphases,
    can_advance: missingInputs.length === 0 && invalidatedSubphases.length === 0,
    next_question: { question, impact, blocked_outputs: blockedOutputs },
    // 这一轮一次问完的整组问题（内容缺口已合并）。
    next_questions: nextQuestions,
    interaction_policy: {
      ...INTERACTION_POLICY,
      priority: ['影响下游对象数量', '能否解除当前阻塞', '是否需要作者不可逆选择'],
    },
    narrative_axes: {
      available_driver_axes: [...DRIVER_AXES],
      type_profiles: TYPE_PROFILES,
      selection_rule: '每卷确认 2-4 条主驱动轴；主类型配置 1 个，辅助类型配置最多 1 个。',
    },
    refinement_rounds: [
      { round: 1, focus: '状态弧', gate: ['起点状态', '目标', '失败条件', '卷末状态'] },
      { round: 2, focus: '对抗弧', gate: ['对手主动计划', '资源优势', '逐级反制', '信息差'] },
      { round: 3, focus: '回报弧', gate: ['升级回报', '关系回报', '谜团回报', '情绪回报'] },
      { round: 4, focus: '转折弧', gate: ['中段重定义', '最低谷', '高潮选择', '不可逆代价', '新债务'] },
    ],
    pressure_audit: [
      '因果链：行动→对手响应→局势改变→新决策',
      '对手主动性与反制',
      '跨阶段压力升级',
      '回报延迟与兑现分布',
      '谜团揭示后的再定义',
      '成长门槛、资源与代价',
      '事件导致的关系变化',
      '高潮承诺、选择与新债务同时成立',
    ],
    artifact_sequence: SEQUENCE.flatMap(
      (name) => PHASE_ARTIFACTS[name].map((item) => prefix + item.replaceAll('{volume}', volume)),
    ),
    record_path: (
      granularity === 'chapter' && unitNumber !== null && chapterNumber !== null
        ? `_meta/卷纲生成记录/${volume}-P6c-chapter-${pad2(unitNumber)}-${pad2(chapterNumber)}.json`
        : `_meta/卷纲生成记录/${volume}-${subphase}.json`
    ),
    record_fields: ['volume_id', 'subphase', 'status', 'source_ids', 'read_set', 'artifact_paths', 'input_digest', 'plan_digest', 'refinement_round', 'refinement_focus', 'confirmed_at', 'open_decisions', 'invalidates'],
    draft_command: `python novel-setting-skill/scripts/volume_outline_draft.py . --volume-id ${volume} --subphase ${subphase} --granularity ${granularity}`
      + (granularity === 'chapter' ? ` --unit-number ${unitNumber}` : '')
      + (granularity === 'chapter' && chapterNumber ? ` --chapter-number ${chapterNumber}` : '')
      + ' --json',
    validation: [
      'python novel-setting-skill/scripts/validate_story_bible.py . --json',
      'python novel-setting-skill/scripts/audit_story_bible.py . --json',
      'python novel-setting-skill/scripts/audit_volume.py . --volume-id <volume-id> --json',
    ],
    safe_to_execute: false,
    approval_required: true,
    notes: '只读计划；每个子阶段须单独确认，规划器不直接写入 Story Bible 内容。',
  }
  // 酒馆预设：启用时把「创作前先取预设前缀」写进计划，并把 --preset 传给草案命令，
  // 这样共创会话从第一步起就能拿到破限（位置与酒馆一致）。未启用时不加任何字段。
  if (gapReport.code !== null) {
    // 未登记子阶段：计划仍然返回，但带一条错误级诊断（命令入口据此给非零退出码）。
    plan.diagnostics = [{
      subphase: gapReport.subphase,
      code: gapReport.code,
      message: gapReport.message,
      gaps: [...gapReport.gaps],
    }]
  }
  let presetPrompt
  try {
    presetPrompt = buildPresetPrompt(resolvedRoot, { preset })
  } catch (error) {
    presetPrompt = { enabled: false, error: `${error?.name ?? 'Error'}: ${errorMessage(error)}` }
  }
  if (presetPrompt.enabled) {
    plan.preset = {
      enabled: true,
      name: presetPrompt.preset_name,
      file: presetPrompt.preset_file,
      order_id: presetPrompt.order_id,
      placement: presetPrompt.placement,
      system_prefix_chars: [...String(presetPrompt.system_prefix)].length,
    }
    plan.preset_prompt_command = 'python novel-setting-skill/scripts/render_tavern_preset.py . '
      + `--preset "${presetPrompt.preset_name}" --format prefix`
    plan.draft_command = plan.draft_command.replace(' --json', ` --preset "${presetPrompt.preset_name}" --json`)
  } else if (presetPrompt.error) {
    plan.preset_error = presetPrompt.error
  }
  // 立绘提示：P6c **非阻塞**，P6d 才按 required 规则独立判定（方案 8.7）。
  // 排在 digest 之前，好让提示随计划一起被摘要固定住。
  const notice = illustrationNotice(resolvedRoot, volume, { subphase })
  plan.illustration = notice
  if (subphase === 'P6d') {
    // **刻意偏离源实现**：源实现从未初始化 `plan["blocking_reasons"]`，于是在
    // 「P6d 且立绘未完成」这条唯一可达路径上抛 `KeyError: 'blocking_reasons'`。
    // 交接门槛必须**如实列出**阻塞原因：作者要看到"还差什么"，不是一次崩溃。
    const reasons = p6dBlockingReasons(notice, contentGapList)
    if (reasons.length > 0) plan.blocking_reasons = reasons
    if (notice.error) {
      // 已判定不可交接、但原因无法枚举（配置/目录损坏）：给稳定码，而不是空数组——
      // 空数组会假装"没有原因"。退出码由命令入口按诊断映射（见 runVolumeOutlinePlan）。
      plan.diagnostics = [
        ...(plan.diagnostics ?? []),
        {
          subphase: 'P6d',
          code: BLOCKING_REASONS_UNAVAILABLE,
          message: `P6d 已判定本卷不可交接，但立绘状态无法解析，无法枚举阻塞原因：${notice.error}`,
          gaps: [...contentGapList],
        },
      ]
    }
  }
  if (notice.pending) {
    // P6c 的待生成只是提醒；P6d 且立绘阻塞时它已经是交接门槛的一部分，不能再写"不阻塞"。
    plan.next_action = subphase === 'P6d' && notice.blocking
      ? `本卷 ${notice.pending} 张立绘待生成/待核验（P6d 交接门槛未满足）：${notice.command}`
      : `本卷 ${notice.pending} 张立绘待生成（不阻塞）：${notice.command}`
  }
  plan.plan_digest = digestJson(plan)
  return plan
}

/** 命令名与 usage：两者都是 argparse 为源脚本 `volume_outline_plan.py` 生成的原文。 */
const PROG = 'volume_outline_plan.py'
const USAGE = [
  'usage: volume_outline_plan.py [-h] [--volume-id VOLUME_ID]',
  '                              [--granularity {unit,chapter}]',
  '                              [--unit-number UNIT_NUMBER]',
  '                              [--chapter-number CHAPTER_NUMBER]',
  '                              [--preset PRESET] [--json]',
  '                              root',
].join('\n')

/** 参数声明，顺序即源实现 `add_argument` 的顺序。 */
const SPECS = [
  positional('root', { help: '项目根目录（story-bible 位于 <项目根>/story-bible/）' }),
  option('--volume-id', { default: 'volume-01' }),
  option('--granularity', { default: 'unit', choices: ['unit', 'chapter'] }),
  option('--unit-number', { default: null, type: 'int' }),
  option('--chapter-number', { default: null, type: 'int' }),
  option('--preset', {
    default: null,
    help: '酒馆预设文件名或主干名；启用后计划会带上取前缀的命令与 --preset 草案命令',
  }),
  flag('--json', { name: 'as-json' }),
]

/**
 * 渲染计划（`--json` 走 Python `json.dumps(..., ensure_ascii=False, indent=2)` 的等价物）。
 *
 * 注意这里**不排序键**：源实现的 `print(json.dumps(result, ensure_ascii=False, indent=2))`
 * 用插入顺序输出，键序本身就是可被逐字比对的一部分。
 *
 * @param {Record<string, unknown>} plan - 计划对象。
 * @returns {string} 含结尾换行的 JSON 文本。
 */
function renderJson(plan) {
  return jsonDumps(plan, { indent: '  ', trailingNewline: true })
}

/**
 * 渲染人类可读的卷纲计划摘要（对应源实现的非 `--json` 分支）。
 *
 * @param {Record<string, unknown>} plan - 计划对象。
 * @returns {string} 摘要文本（含原有换行）。
 */
function renderText(plan) {
  let stdout = `卷纲计划：${plan.volume_id} / ${plan.subphase}；缺口 ${plan.missing_inputs.length} 项\n`
  if (plan.preset?.enabled) {
    stdout += `预设：${plan.preset.name}（顺序块 ${plan.preset.order_id}）`
      + ` — 创作前先运行：${plan.preset_prompt_command}\n`
  }
  for (const item of plan.missing_inputs) stdout += `- ${item}\n`
  return stdout
}

/**
 * 跑卷纲分阶段计划。
 *
 * 与源实现的边界差异：源实现的 `main()` 只接住 `ValueError`，`KeyError`（走到 P6d、
 * 或 P6d 立绘未完成）会原样冒泡成 traceback。移植版把这两条路径都收敛成**结构化
 * 诊断**：计划里带 `diagnostics` 时命令返回退出码 2、`stderr` 一行 `<CODE>: <message>`，
 * 并在 `--json` 下把整份计划（含诊断）写到 `stdout`。参数错误仍然是逐字一致的行为与退出码。
 *
 * @param {string[]|null} [argv] - 命令行参数（不含程序名）。
 * @param {import('./cli-run.js').CommandIo} [io] - 注入的 IO 端口（`cwd` 用于解析相对路径）。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `data` 始终是计划对象（诊断在 `plan.diagnostics` 里）。
 */
export async function runVolumeOutlinePlan(argv = null, io = {}) {
  const parsed = parseArgvOrError(argv, SPECS, PROG, USAGE)
  if (!parsed.ok) return parsed.result
  const values = parsed.values
  const storyBible = resolveStoryBible(resolveArgvPath(values.root, io))
  const granularity = String(values.granularity)
  const unitNumber = values['unit-number'] === null || values['unit-number'] === undefined
    ? null
    : Number(values['unit-number'])
  const chapterNumber = values['chapter-number'] === null || values['chapter-number'] === undefined
    ? null
    : Number(values['chapter-number'])
  const preset = values.preset === null || values.preset === undefined ? null : String(values.preset)
  const asJson = values['as-json'] === true

  let plan
  try {
    plan = buildPlan(storyBible, String(values['volume-id']), granularity, unitNumber, chapterNumber, { preset })
  } catch (error) {
    // 源实现只接住 `ValueError`：参数校验失败仍是逐字一致的 `VOLUME_PLAN_INVALID` + 退出码 2。
    if (!(error instanceof PlanValueError)) throw error
    const message = `VOLUME_PLAN_INVALID: ${errorMessage(error)}`
    return commandResult({ exitCode: 2, stderr: `${message}\n`, data: { ok: false, error: message } })
  }

  // 错误级诊断（未登记子阶段 / 阻塞原因无法枚举）：非零退出码 + 可机读载荷，绝不是栈。
  const diagnostic = (plan.diagnostics ?? [])[0]
  if (diagnostic !== undefined) {
    return commandResult({
      exitCode: 2,
      stdout: asJson ? renderJson(plan) : renderText(plan),
      stderr: `${diagnostic.code}: ${diagnostic.message}\n`,
      data: plan,
    })
  }

  if (asJson) {
    return commandResult({ exitCode: 0, stdout: renderJson(plan), data: plan })
  }
  return commandResult({ exitCode: 0, stdout: renderText(plan), data: plan })
}