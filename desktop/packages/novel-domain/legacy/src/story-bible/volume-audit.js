/**
 * 卷纲闭环审计：核对卷纲、分卷角色状态、单元与章节卡。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/volume_audit.py`。
 *
 * 本模块只**读**项目文件；返回的诊断对象形状固定为 `{code, level, message}`（卷审计不加
 * `path`，与 `identity` / `artifacts` 的三段式诊断不同，调用方按 `code` 分支）。
 *
 * 跨模块依赖：`identity.check_volume_roster`（源实现在 `_character_audit` 里惰性 import，
 * 本模块用同一个惰性同步加载，见 {@link dependencies}）。
 *
 * @module story-bible/volume-audit
 */

import { readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, join } from 'node:path'

import { parseFrontmatter } from './contracts.js'
import { CHAPTER_FIELDS, GATE_FIELDS, REFINEMENT_ROUNDS } from './p6-state.js'
import { readSourceText } from './textcache.js'

/**
 * 一条卷审计诊断。
 * @typedef {object} VolumeIssue
 * @property {string} code - 稳定诊断码。
 * @property {string} level - `error` 或 `warning`。
 * @property {string} message - 中文原因（逐字照抄源实现）。
 */

/** 视为"没填"的占位取值。 */
const PLACEHOLDER_VALUES = new Set(['待作者确认', 'TBD', 'TODO', '待填写'])

/**
 * 分卷角色状态卡必须填写的维度。**唯一定义处**：卷审计据此判"作者填了没有"，
 * `card_promotion` 也据此判"这张卡是否已被当角色经营"——两处必须同一套字段。
 */
export const CHARACTER_CARD_FIELDS = Object.freeze([
  '欲望', '恐惧', '能力', '限制',
  '愿意支付的代价', '拒绝支付的代价', '外貌', '穿衣',
])

/**
 * 行内空白：**不含换行**。用 `\s` 会让模式跨行匹配——`- 核心欲望：`（空值）后面
 * 换行再接 `- 底线（…）：`，`\s*` 吃掉换行、`\S.*` 把下一行当成本行的值，
 * 于是"空骨架"被判成"已填"。
 */
const HSPACE = '[^\\S\\n]'

/** 标签 → 已编译正则（源实现的模块级缓存）。 */
const labelPatterns = new Map()
/** 标签 → 已编译小节标题正则（源实现的模块级缓存）。 */
const headingPatterns = new Map()

/** 惰性同步加载器，供尚未在同一批次落盘的兄弟模块使用。 */
const requireFromHere = createRequire(import.meta.url)

/**
 * 跨模块依赖，**仅供测试注入**。
 *
 * 源实现在 `_character_audit` 体内 `from .identity import check_volume_roster`（惰性是有意
 * 的：只有真正跑卷审计时才加载身份层）。JS 没有函数级 `import`，因此用 `node:module`
 * 的同步加载器在首次使用时解析并记忆化。生产环境保持 `null`；测试可以像 Python 测试
 * monkeypatch 协作者那样填一个替身。
 *
 * @type {{checkVolumeRoster: ((root: string, volume: string) => object)|null}}
 */
export const dependencies = {
  checkVolumeRoster: null,
}

/**
 * 解析一个协作者：优先取测试注入，其次取记忆化的真实实现。
 * @param {string} field - {@link dependencies} 的字段名。
 * @param {string} specifier - 兄弟模块的相对路径。
 * @param {string} name - 模块内的导出名。
 * @returns {Function} 协作者。
 * @throws {Error} 模块或导出缺失时（接线故障，不是用户错误）。
 */
function collaborator(field, specifier, name) {
  if (!dependencies[field]) {
    const loaded = requireFromHere(specifier)
    const value = loaded?.[name]
    if (value === undefined) throw new Error(`依赖缺少导出：${specifier} 的 ${name}`)
    dependencies[field] = value
  }
  return dependencies[field]
}

/**
 * 取选项；同时接受 camelCase 与源实现的 snake_case 拼写。
 *
 * 为什么两种都收：命令壳 `commands/audit-volume.js` 按源实现的拼写传
 * `{require_chapters: true}`，审计报告层 `audit-report.js` 传 `{requireChapters: true}`，
 * 两者都必须生效，否则 `require_chapters=False` 这样的关闭会静默失效。
 * @param {object|undefined|null} options - 选项对象。
 * @param {string} camel - camelCase 键。
 * @param {string} snake - snake_case 键。
 * @param {unknown} fallback - 都没有时的取值。
 * @returns {unknown} 选项值。
 */
function option(options, camel, snake, fallback) {
  if (options === null || options === undefined) return fallback
  if (options[camel] !== undefined) return options[camel]
  if (options[snake] !== undefined) return options[snake]
  return fallback
}

/**
 * f-string 直接插值时的文本（`None` 渲染成 `None`，不是 `undefined`）。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  return String(value)
}

/**
 * `re.escape` 的等价实现（本模块的标签是中文，元字符只可能在自定义标签里出现）。
 * @param {string} text - 字面量。
 * @returns {string} 转义后的正则片段。
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 匹配"这一维度已填值"的行：`- 欲望：x` 与 `- 核心欲望：x` 都要认。
 *
 * 原先要求 label **紧贴冒号**（`{label}\s*[:：]`），于是人物卡模板的写法
 * `- 核心欲望：活下去。`、`- 恐惧（最怕发生的事）：被遗忘。`、
 * `- 能力、资源与手段：会用刀。` **一条都匹配不上**——而分卷角色状态卡正是按
 * 该模板从当前人物设定建立/继承的，结果是"作者认真填满了 8 个维度，卷审计仍然报
 * 8 条 VOLUME_CHARACTER_FIELD_MISSING（error）"，P6d 卡住且看不出原因。
 *
 * 现在只要求 label 出现在**本行第一个冒号之前**：`- 核心欲望：` 认 `欲望`，
 * `- 恐惧（最怕发生的事）：` 认 `恐惧`，简写 `- 欲望：` 同样认。
 * @param {string} label - 维度标签。
 * @returns {RegExp} 带 `g` 与 `m` 标志的模式（`g` 供 `matchAll` 使用）。
 */
function labelValuePattern(label) {
  let pattern = labelPatterns.get(label)
  if (pattern === undefined) {
    pattern = new RegExp(
      `^(?!${HSPACE}*<!--)(?!${HSPACE}*#)${HSPACE}*[-*]?${HSPACE}*`
      + `[^\\n:：]*${escapeRegExp(label)}[^\\n:：]*[:：]${HSPACE}*(?<value>\\S.*)$`,
      'gm',
    )
    labelPatterns.set(label, pattern)
  }
  return pattern
}

/**
 * `## 欲望` 这一级小节标题的模式。
 * @param {string} label - 小节标题（与维度标签同名）。
 * @returns {RegExp} 带 `m` 标志的模式。
 */
function headingPattern(label) {
  let pattern = headingPatterns.get(label)
  if (pattern === undefined) {
    pattern = new RegExp(
      `^(?<hashes>#{2,6})${HSPACE}*${escapeRegExp(label)}${HSPACE}*$`, 'm',
    )
    headingPatterns.set(label, pattern)
  }
  return pattern
}

/**
 * `str.splitlines()` 的常用子集：`\r\n`、`\r`、`\n` 都算断行，末尾断行不产出空元素。
 * Python 还会在 `\v`、`\f`、`\x85`、`\u2028` 等处断行；项目文件一律 LF（写盘走
 * `atomicWriteText`），这些字符不会出现。
 * @param {string} text - 文本。
 * @returns {string[]} 行列表。
 */
function splitLines(text) {
  if (text === '') return []
  const lines = text.split(/\r\n|\r|\n/)
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines
}

/**
 * 本行第一个半角或全角冒号的下标；没有冒号返回 `-1`（等价 `re.split(r"[:：]", line, 1)`）。
 * @param {string} line - 行文本。
 * @returns {number} 下标或 `-1`。
 */
function firstColonIndex(line) {
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index]
    if (character === ':' || character === '：') return index
  }
  return -1
}

/**
 * 这一行是否算"有内容"（注释、标题与占位值都不算）。
 * @param {string} line - 行文本。
 * @returns {boolean} 是否有内容。
 */
function lineHasContent(line) {
  const stripped = line.trim()
  if (stripped === '' || stripped.startsWith('<!--') || stripped.endsWith('-->')) return false
  if (stripped.startsWith('#')) return false
  const colon = firstColonIndex(stripped)
  if (colon >= 0) {
    const value = stripped.slice(colon + 1).trim()
    return value !== '' && !PLACEHOLDER_VALUES.has(value)
  }
  return true
}

/**
 * `## 欲望` 小节标题下是否有已填内容。
 *
 * 人物卡模板里「愿意支付的代价」「拒绝支付的代价」两节写的是**自由段落**而不是
 * `标签：值`，只靠行匹配永远判不出来；这里按小节标题 + 节内内容兜底。
 * @param {string} text - 正文。
 * @param {string} label - 小节标题。
 * @returns {boolean} 节内是否有已填内容。
 */
function sectionHasContent(text, label) {
  const lines = splitLines(text)
  let level = null
  for (const line of lines) {
    const match = headingPattern(label).exec(line.trim())
    if (match !== null && level === null) {
      level = match.groups.hashes.length
      continue
    }
    if (level === null) continue
    const stripped = line.trim()
    if (stripped.startsWith('#')) {
      const hashes = stripped.length - stripped.replace(/^#+/, '').length
      if (hashes <= level) return false // 小节结束
      continue
    }
    if (lineHasContent(line)) return true
  }
  return false
}

/**
 * 正文里这一维度是否已填（占位值不算）。
 *
 * 两种作者会真实写出的形态都认：
 *
 * - `- 欲望：夺回失地`（简写标签）
 * - `- 核心欲望：夺回失地` / `- 恐惧（最怕发生的事）：被遗忘`（人物卡模板写法）
 * - `## 愿意支付的代价` 标题 + 节内自由段落（模板的写法）
 *
 * 对外公开是因为不止卷审计要判"这一节作者到底填了没有"：
 * `card_promotion` 用它判断作者是否已在把某张卡当角色经营。
 * @param {string} text - 正文。
 * @param {string} label - 维度标签。
 * @returns {boolean} 是否已填。
 */
export function filledField(text, label) {
  for (const match of text.matchAll(labelValuePattern(label))) {
    if (!PLACEHOLDER_VALUES.has(match.groups.value.trim())) return true
  }
  return sectionHasContent(text, label)
}

/**
 * `filled_field` 的下划线别名。
 *
 * 命令侧 `prepare_volume_characters` 从源实现的 `filled_field` 取值；JS 按
 * `PORTING.md §5` 的命名规则用 `filledField`，这里额外保留一个同义导出，
 * 让按源拼写调用的调用方不会静默拿到 `undefined`。
 * @param {string} text - 正文。
 * @param {string} label - 维度标签。
 * @returns {boolean} 是否已填。
 */
export const filled_field = filledField

/**
 * 读一张卡：返回 `[frontmatter, 正文]`。读不到或 frontmatter 有诊断时 metadata 给 `{}`。
 *
 * 源实现吞掉 `OSError` / `UnicodeError` 后返回空 metadata（**不是**替换字符），
 * 让"文件损坏"与"字段缺失"在审计里走同一条报告路径。
 * @param {string} path - 文件路径。
 * @returns {[Record<string, unknown>, string]} metadata 与正文。
 */
function readPair(path) {
  let text
  try {
    text = readSourceText(path)
  } catch (error) {
    // Python 只吞 OSError / UnicodeError；其余异常照常抛出。
    const isReadFailure = typeof error?.code === 'string' || error instanceof TypeError
    if (!isReadFailure) throw error
    return [{}, '']
  }
  const [metadata, issues] = parseFrontmatter(text)
  return [issues.length === 0 ? metadata : {}, text]
}

/**
 * `Path.is_dir()` 的等价判断：任何出错都算"不是目录"，不抛。
 * @param {string} path - 路径。
 * @returns {boolean} 是否是目录。
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * `Path.is_file()` 的等价判断。
 * @param {string} path - 路径。
 * @returns {boolean} 是否是普通文件。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 按 `casefold` 后比较路径（Python `sorted(Path)` 的等价排序）。
 * @param {string} left - 路径。
 * @param {string} right - 路径。
 * @returns {number} 负数、0 或正数。
 */
function comparePaths(left, right) {
  const a = left.toLowerCase()
  const b = right.toLowerCase()
  if (a < b) return -1
  if (a > b) return 1
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * 目录下匹配 `*.md` 的条目，已按确定性顺序排好。
 *
 * 源实现是 `sorted(dir.glob("*.md"))`：`Path` 之间按大小写折合后的路径比较，`glob`
 * 在 Windows 上不区分大小写（`fnmatch` 走 `os.path.normcase`），因此这里也按
 * `toLowerCase()` 结尾判断。目录名以 `.md` 结尾的条目与 Python 一样包含在内——
 * 它们会在 {@link readPair} 里读失败，从而走"字段缺失"的报告路径。
 * @param {string} directory - 目录路径。
 * @returns {string[]} 文件路径列表。
 */
function markdownEntries(directory) {
  if (!isDirectory(directory)) return []
  let names
  try {
    names = readdirSync(directory)
  } catch {
    return []
  }
  return names
    .filter((name) => name.toLowerCase().endsWith('.md'))
    .map((name) => join(directory, name))
    .sort(comparePaths)
}

/**
 * 本卷角色正文的卷级审计。
 *
 * 门槛只对**本卷 required** 的对象设死：候选（candidate）副卡内容不完整是它的正常
 * 状态，不能因为它存在于目录里就阻塞整卷（方案 2.9-2、T27）。判断依据是分卷清单的
 * required 集合，而不是"目录里有什么文件"——后者会让一张未采用的候选卡把整卷卡住。
 * @param {string} root - story-bible 根目录。
 * @param {string} volume - 卷号 token。
 * @returns {VolumeIssue[]} 诊断列表。
 */
function characterAudit(root, volume) {
  const checkVolumeRoster = collaborator('checkVolumeRoster', './identity.js', 'checkVolumeRoster')
  const folder = join(root, 'characters', volume)
  const issues = []
  if (!isDirectory(folder)) {
    return [{
      code: 'VOLUME_CHARACTERS_MISSING',
      level: 'error',
      message: `缺少本卷角色状态目录：characters/${volume}/`,
    }]
  }
  const cards = markdownEntries(folder)
  if (cards.length === 0) {
    return [{
      code: 'VOLUME_CHARACTERS_EMPTY',
      level: 'error',
      message: `本卷角色状态目录为空：characters/${volume}/`,
    }]
  }
  const roster = checkVolumeRoster(root, volume)
  const requiredEntities = new Set()
  for (const item of roster?.required ?? []) {
    if (item?.entity_id) requiredEntities.add(String(item.entity_id))
  }
  // 已被清单明确登记为 candidate / excluded 的实体：它们是**候选或已排除**，
  // 不是本卷 required。清单存在时以清单为准；只有清单缺失（旧库）才回退到
  // "目录里所有有效角色都算 required"这一旧语义。
  //
  // 不能写成 `required = not required_entities or entity_id in required_entities`：
  // 当清单存在但 required 为空（只登记了候选）时，那个表达式会把**每张候选卡**
  // 都当成 required 并报 error——正是 T27 要禁止的"候选阻塞整卷"。
  const excludedEntities = new Set()
  for (const item of [...(roster?.candidates ?? []), ...(roster?.excluded ?? [])]) {
    if (item?.entity_id) excludedEntities.add(String(item.entity_id))
  }
  const manifestPresent = Boolean(roster?.manifest_present)
  for (const path of cards) {
    const [metadata, text] = readPair(path)
    const entityId = String(metadata.entity_id || metadata.id || '')
    let required
    if (manifestPresent) {
      required = requiredEntities.has(entityId) && !excludedEntities.has(entityId)
    } else {
      required = true
    }
    const name = basename(path)
    if (metadata.type !== 'character') {
      issues.push({
        code: 'VOLUME_CHARACTER_TYPE_INVALID',
        level: 'error',
        message: `分卷角色卡 type 必须为 character：${name}`,
      })
    }
    if (!metadata.id) {
      issues.push({
        code: 'VOLUME_CHARACTER_ID_MISSING',
        level: 'error',
        message: `分卷角色卡缺少稳定 ID：${name}`,
      })
    }
    if (metadata.status !== 'confirmed') {
      issues.push({
        code: 'VOLUME_CHARACTER_UNCONFIRMED',
        // required 未确认是阻塞项；未采用的候选只是提示项（T27）。
        level: required ? 'error' : 'warning',
        message: required
          ? `分卷角色卡必须 confirmed：${name}`
          : `未采用候选副卡尚未 confirmed（不阻塞本卷）：${name}`,
      })
    }
    const severity = required ? 'error' : 'warning'
    for (const label of CHARACTER_CARD_FIELDS) {
      if (!filledField(text, label)) {
        issues.push({
          code: 'VOLUME_CHARACTER_FIELD_MISSING',
          level: severity,
          message: required
            ? `分卷角色卡 ${name} 缺少或未填写：${label}`
            : `未采用候选副卡 ${name} 的字段待完善（不阻塞本卷）：${label}`,
        })
      }
    }
  }
  return issues
}

/**
 * 单元卡与章节卡的卷级审计。
 * @param {string} root - story-bible 根目录。
 * @param {string} volume - 卷号 token。
 * @returns {VolumeIssue[]} 诊断列表。
 */
function chapterAudit(root, volume) {
  const base = join(root, 'volumes', volume)
  const units = markdownEntries(join(base, '单元'))
  const chapters = markdownEntries(join(base, '章节'))
  const issues = []
  if (units.length === 0) {
    issues.push({
      code: 'VOLUME_UNITS_MISSING',
      level: 'error',
      message: '缺少已确认单元卡，不能完成本卷审计',
    })
  }
  if (chapters.length === 0) {
    issues.push({
      code: 'VOLUME_CHAPTERS_MISSING',
      level: 'error',
      message: '缺少章节卡；每个已确认单元都必须展开章节卡',
    })
  }
  const unitIds = new Set()
  for (const path of units) {
    const [metadata] = readPair(path)
    if (metadata.status !== 'confirmed') {
      issues.push({
        code: 'VOLUME_UNIT_UNCONFIRMED',
        level: 'error',
        message: `单元卡未确认：${basename(path)}`,
      })
    }
    if (metadata.episode_id) unitIds.add(String(metadata.episode_id))
  }
  for (const path of chapters) {
    const [metadata, text] = readPair(path)
    if (metadata.status !== 'confirmed') {
      issues.push({
        code: 'VOLUME_CHAPTER_UNCONFIRMED',
        level: 'error',
        message: `章节卡未确认：${basename(path)}`,
      })
    }
    const missing = []
    for (const field of CHAPTER_FIELDS) {
      if ((field === 'chapter_id' || field === 'parent_unit_id') && !metadata[field]) {
        missing.push(field)
      }
    }
    for (const field of CHAPTER_FIELDS) {
      if (field === 'chapter_id' || field === 'parent_unit_id' || field === '前置章节') continue
      if (!filledField(text, field)) missing.push(field)
    }
    const name = basename(path)
    if (missing.length > 0) {
      issues.push({
        code: 'VOLUME_CHAPTER_FIELDS_MISSING',
        level: 'error',
        message: `章节卡 ${name} 缺少：${missing.join('、')}`,
      })
    }
    const parent = Object.hasOwn(metadata, 'parent_unit_id')
      ? pyText(metadata.parent_unit_id)
      : ''
    if (parent && unitIds.size > 0 && !unitIds.has(parent)) {
      issues.push({
        code: 'VOLUME_CHAPTER_PARENT_MISSING',
        level: 'error',
        message: `章节卡 ${name} 引用未确认父单元：${parent}`,
      })
    }
  }
  return issues
}

/**
 * 卷纲闭环审计：卷纲门禁字段 + 分卷角色状态 + （可选）单元与章节卡。
 *
 * 只读、确定性：不写文件、不读时钟、不掺随机值；同一份库反复跑得到同一份报告。
 * @param {string} root - story-bible 根目录。
 * @param {string} volume - 卷号（例如 `volume-01`；源实现不做规范化，原样用于路径）。
 * @param {{requireChapters?: boolean, require_chapters?: boolean,
 *   requireConfirmed?: boolean, require_confirmed?: boolean}} [options] - 选项。
 *   `require_chapters` 关闭时跳过单元 / 章节审计（源实现默认开启）。
 *   `require_confirmed` 在源实现里被接收但**从未使用**，照抄现状保留。
 * @returns {{volume_id: string, passed: boolean, issues: VolumeIssue[],
 *   repair_required: boolean, repair_loop: string}} 审计报告。
 */
export function auditVolume(root, volume, options) {
  const rootPath = String(root)
  const requireChapters = Boolean(option(options, 'requireChapters', 'require_chapters', true))
  const base = join(rootPath, 'volumes', volume)
  const outline = join(base, '卷纲.md')
  const [metadata, text] = readPair(outline)
  const issues = []
  if (!isFile(outline)) {
    issues.push({
      code: 'VOLUME_OUTLINE_MISSING',
      level: 'error',
      message: `缺少卷纲：volumes/${volume}/卷纲.md`,
    })
  } else {
    const refinedFields = REFINEMENT_ROUNDS.flatMap(round => [...round[2]])
    const refinementFields = refinedFields.every(field => filledField(text, field)) ? refinedFields : GATE_FIELDS.P6b
    for (const field of [...GATE_FIELDS.P6a, ...refinementFields]) {
      if (!filledField(text, field)) {
        issues.push({
          code: 'VOLUME_OUTLINE_FIELD_MISSING',
          level: 'error',
          message: `卷纲缺少或未填写：${field}`,
        })
      }
    }
    if (metadata.status !== 'confirmed') {
      issues.push({
        code: 'VOLUME_OUTLINE_UNCONFIRMED',
        level: 'error',
        message: '卷纲必须在完成审计前标记为 confirmed',
      })
    }
  }
  issues.push(...characterAudit(rootPath, volume))
  if (requireChapters) issues.push(...chapterAudit(rootPath, volume))
  const errors = issues.filter((item) => item.level === 'error')
  return {
    volume_id: volume,
    passed: errors.length === 0,
    issues,
    repair_required: errors.length > 0,
    repair_loop: errors.length > 0
      ? '存在错误时：修正对应 Story Bible 对象 -> 重新运行结构校验与卷纲审计 -> 直到 passed=true。'
      : '审计通过，可解锁下一卷 P6a。',
  }
}
