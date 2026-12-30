/**
 * 角色卡「外貌 / 穿衣」→ 立绘用英文 tag。
 *
 * 分工
 * ----
 * 设定侧的立绘 CLI（`generate_character_illustrations.py`）吃 `--tags tags.json`，
 * 即 `{角色ID: "english, danbooru, tags"}`。把**中文结构化散文**转成 tag 需要模型判断，
 * 而模型调用链在**创作侧**（`openai_compatible_adapter`）——设定侧刻意不依赖它。
 * 本模块就是那座桥：读分卷角色卡 → 让模型出 tag → 产出可喂给立绘 CLI 的字典。
 *
 * 为什么不用启发式硬翻译
 * ----------------------
 * 角色卡是 `- 面容（五官、肤色、神态倾向）：清瘦，眼窝深。` 这类**结构化散文**，
 * 把它切成 danbooru tag 需要"理解 + 取舍"（哪些进 tag、哪些留描述、发色发型怎么表述），
 * 规则法只会产出一堆无效 tag，模型还会照样把无关词画进去。所以这里只做三件确定性的事：
 *
 * 1. **构造请求**（{@link buildTagRequest}）：把卡里的外貌/穿衣原文塞进固定提示，要求
 *    只输出一行逗号分隔的英文 tag；
 * 2. **解析与校验**（{@link parseTags}）：只取最后一行有效输出、切分、清洗、去重、限量；
 *    模型加了说明文字也不会污染 tag 串；
 * 3. **留痕**（{@link tagsForCards}）：连同原描述一起返回，便于事后核对"模型有没有跑偏"。
 *
 * 真实模型调用由调用方注入 adapter；测试用假 adapter，全离线。
 *
 * 移植说明：
 *
 * - `card_digest` 是 `hashing.sha256_hex` 的别名，即**裸**十六进制摘要（**不带**
 *   `sha256:` 前缀），对应同目录 `./hashing.js` 的 `sha256Hex`；不要换成 `sha256Text`。
 * - `_parse_frontmatter` / `_read_text` 按源实现的私有名从 `./compiler.js` 导入，
 *   `_read_text` 读失败返回空串（不抛异常），读取按 `utf-8-sig` 剥 BOM。
 * - 源实现的裸 `ValueError("卡里没有「外貌」或「穿衣」条目，无法转换 tag")` 落成
 *   {@link TagRequestError}，`message` 逐字不变；{@link tagsForCards} 只捕获这一类，
 *   与 Python 只捕获 `ValueError` 的语义对齐。
 * - 源实现 `str.splitlines()` → 与 `compiler.js` 同一份 `LINE_BREAK_RE` 行切分。
 *
 * @module runtime/illustration-tags
 */

import { readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

import { errorMessage } from '../lib/dsh.js'
import { _parseFrontmatter, _readText } from './compiler.js'
import { sha256Hex } from './hashing.js'
import { GenerationRequest } from './model-adapter.js'

/**
 * 源实现的 `__all__` 等价清单。
 * @type {string[]}
 */
export const __all__ = [
  'MAX_TAGS',
  'SYSTEM_PROMPT',
  'TAG_FILE_NAME',
  'build_tag_request',
  'card_digest',
  'load_tag_file',
  'parse_tags',
  'tag_file_path',
  'tags_for_cards',
]

/**
 * 单张卡最多保留多少个 tag。danbooru 风格提示词过长会互相稀释，且超出模型窗口无意义。
 * @type {number}
 */
export const MAX_TAGS = 40

/**
 * 请求的 `max_tokens`。**不能按答案长度给小值**：推理模型（如 deepseek-flash）会把
 * 预算先花在 reasoning 上。实测该模型单次 tag 转换的 reasoning 约 1500-1700 token、
 * 答案本身不到 200——给 400 时 `finish_reason='length'` 且 `content` 为空串，
 * 而真实原因是预算被推理吃光。3000 仍偶发不够（推理链长短会抖），故取 8000 留足余量：
 * 这个值是"推理 + 答案"的总预算，不是答案长度。
 * @type {number}
 */
export const DEFAULT_MAX_TOKENS = 8000

/**
 * tag 转换用的系统提示词（源实现 `SYSTEM_PROMPT`，逐字符照抄）。
 * @type {string}
 */
export const SYSTEM_PROMPT = (
  '你是绘图提示词工程师。把给定的角色外貌与穿衣设定转成 danbooru 风格的英文 tag。'
  + '只输出一行，逗号分隔，全小写，不要编号、不要解释、不要 Markdown、不要中文。'
  + '只写画面里看得见的东西：性别与人数、发色发型、瞳色、体型、服装款式与颜色、'
  + '显著特征（伤疤/饰物/记忆点）。不要写剧情、心理、身份、能力或任何抽象设定。'
  + '\n\n补全规则（重要）：\n'
  + '1. 卡里**明写**的必须照写，不得改写、不得与之矛盾——这是硬约束；\n'
  + '2. 卡里**没写**但画面上必须确定的（例如性别、瞳色、体型），'
  + '按设定合理补一个最符合人物基调的，不要留空；\n'
  + '3. 补全要**唯一确定**：不要用 \'or\'、不要给多个候选、不要含糊（如 \'possibly\'）。'
  + '同一个人物设定每次都应推出同一个结果；\n'
  + '4. 补全结果会被记录并复用，作者可事后修改，所以宁可明确也不要留白。'
)

/**
 * 立绘提示词记录的文件名（放在该卷的 `character-illustrations/` 下）。
 * @type {string}
 */
export const TAG_FILE_NAME = '立绘提示词.json'

/** {@link buildTagRequest} 的默认小节标题（源实现的 `headings` 缺省元组）。 */
const DEFAULT_HEADINGS = Object.freeze(['外貌', '穿衣'])

/**
 * 角色卡正文的**裸**十六进制 SHA-256（源实现的 `card_digest`，即 `hashing.sha256_hex`）。
 *
 * 为什么必须与 `sha256Text` 分开：卡摘要进的是**与外部系统对齐**的字段
 * （立绘提示词记录的 `card_digest`），设定侧按裸十六进制比对，带前缀会让复用判定永远失效。
 *
 * @param {string} text - 角色卡全文。
 * @returns {string} 64 位小写十六进制摘要，**不带** `sha256:` 前缀。
 */
export const card_digest = sha256Hex

/** {@link card_digest} 的 camelCase 别名。 */
export const cardDigest = sha256Hex

/**
 * 解析时允许的前缀噪声（部分模型会自带；源实现 `_PREFIX_RE`，`re.IGNORECASE` → `i`）。
 * 因为模式以 `^` 锚定且不带 `m`，Python 的 `sub` 在本场景里等价于只替换首处。
 */
const PREFIX_RE = /^\s*(?:tags?\s*[:：]\s*)?/i

/** 合法 tag 的形状（源实现 `_TAG_RE`，字符类里的 `-` 与 `/` 已转义）。 */
const TAG_RE = /^[a-z0-9][a-z0-9 _\-().'()\/]*$/

/** Python `str.splitlines()` 的行边界（与 `compiler.js` 同一份）。 */
const LINE_BREAK_RE = /\r\n|[\n\r\v\f\u001c\u001d\u001e\u0085\u2028\u2029]/u
/** 文本是否以行边界收尾（决定要不要丢掉 split 结果里的最后一个空串）。 */
const LINE_BREAK_AT_END_RE = /(?:\r\n|[\n\r\v\f\u001c\u001d\u001e\u0085\u2028\u2029])$/u

/**
 * 卡片没有可转换的外貌/穿衣内容（源实现的裸 `ValueError`）。
 *
 * `message` 逐字为 `卡里没有「外貌」或「穿衣」条目，无法转换 tag`。
 */
export class TagRequestError extends Error {
  /**
   * @param {string} message - 源实现的错误文案（逐字）。
   */
  constructor(message) {
    super(message)
    this.name = 'TagRequestError'
  }
}

/**
 * Python `str.splitlines()` 的等价切分。
 * @param {string} text - 文本。
 * @returns {string[]} 行数组；空串给出 `[]`，以行边界收尾时不保留尾部空行。
 */
function splitLines(text) {
  if (text === '') return []
  const lines = text.split(LINE_BREAK_RE)
  if (LINE_BREAK_AT_END_RE.test(text)) lines.pop()
  return lines
}

/**
 * `isinstance(value, Mapping)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python 真值语义（`""` / `0` / `null` / `[]` / `{}` 为假）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 真值判定。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
}

/**
 * `str.strip(chars)`：从两端剥掉给定字符集合里的任意字符。
 * @param {string} text - 文本。
 * @param {string} chars - 要剥掉的字符集合。
 * @returns {string} 剥好的文本。
 */
function stripChars(text, chars) {
  let start = 0
  let end = text.length
  while (start < end && chars.includes(text[start])) start += 1
  while (end > start && chars.includes(text[end - 1])) end -= 1
  return text.slice(start, end)
}

/**
 * 文件判定（不抛异常）。
 * @param {string} path - 路径。
 * @returns {boolean} 是普通文件时为 true。
 */
function isFile(path) {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

/**
 * 目录判定（不抛异常）。
 * @param {string} path - 路径。
 * @returns {boolean} 是目录时为 true。
 */
function isDirectory(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * Python `os.path.splitext` 的 `stem`（前导点不算扩展名分隔符）。
 * @param {string} name - 文件名。
 * @returns {string} 去扩展名后的名字。
 */
function pyStem(name) {
  const dot = name.lastIndexOf('.')
  if (dot <= 0) return name
  if (name.slice(0, dot).split('').every((character) => character === '.')) return name
  return name.slice(0, dot)
}

/**
 * `str.casefold()` 的近似的稳定名字排序（`String#toLowerCase`）。
 * @param {string[]} names - 名字数组。
 * @returns {string[]} 排序后的**新**数组。
 */
function sortedByCasefold(names) {
  const lower = (text) => text.toLowerCase()
  return [...names].sort((left, right) => {
    const a = lower(left)
    const b = lower(right)
    if (a < b) return -1
    if (a > b) return 1
    return 0
  })
}

/**
 * 读取 URL/BOM 安全的文本（源实现的 `Path.read_text(encoding="utf-8-sig")`）。
 * @param {string} path - 文件路径。
 * @returns {string} 文本（已剥 BOM）。
 * @throws {Error} 读不到时抛出 Node 的 `fs` 错误。
 */
function readUtf8Sig(path) {
  const text = readFileSync(path, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * Python `type(exc).__name__` 的等价（错误类名，用于 `errors` 的原因前缀）。
 * @param {unknown} error - 抛出的值。
 * @returns {string} 类名。
 */
function errorName(error) {
  if (error !== null && typeof error === 'object' && error.constructor && error.constructor.name) {
    return error.constructor.name
  }
  return 'Error'
}

/**
 * 剥掉 ``` 围栏行，避免把围栏当 tag（源实现 `_strip_fences`）。
 * @param {string} text - 模型输出。
 * @returns {string[]} 去掉围栏行后的行数组（保留原始缩进）。
 */
function stripFences(text) {
  /** @type {string[]} */
  const lines = []
  for (const line of splitLines(text)) {
    const stripped = line.trim()
    if (stripped.startsWith('```') || stripped.startsWith('~~~')) continue
    lines.push(line)
  }
  return lines
}

/**
 * 从模型输出里取出 tag 列表（确定性；模型加料也不污染）。
 *
 * 规则：取**最后一个**含逗号的非空行（模型常先解释再给结果），剥离 `tags:` 前缀，
 * 按逗号切分，逐项清洗后只保留形如 tag 的项，去重（保序），限量。
 *
 * @param {unknown} text - 模型输出（非字符串或全空白 → 空数组）。
 * @param {object} [options] - 选项。
 * @param {number} [options.limit=MAX_TAGS] - 最多保留多少个 tag。
 * @returns {string[]} tag 数组；全小写、去重且保序。
 * @remarks 纯函数：不读盘、不读时钟、不含随机。同输入恒同输出。
 */
export function parseTags(text, options = {}) {
  const limit = options.limit ?? MAX_TAGS
  if (typeof text !== 'string' || !text.trim()) return []
  const candidates = stripFences(text).filter((line) => line.trim() !== '')
  const withComma = candidates.filter((line) => line.includes(','))
  let source = withComma.length > 0
    ? withComma[withComma.length - 1]
    : (candidates.length > 0 ? candidates[candidates.length - 1] : '')
  source = source.trim().replace(PREFIX_RE, '')
  /** @type {string[]} */
  const tags = []
  /** @type {Set<string>} */
  const seen = new Set()
  for (const raw of source.split(',')) {
    const collapsed = raw.trim().split(/\s+/).filter((part) => part !== '').join(' ')
    const tag = stripChars(collapsed.toLowerCase(), ' .;')
    if (!tag || !TAG_RE.test(tag)) continue
    if (seen.has(tag)) continue
    seen.add(tag)
    tags.push(tag)
    if (tags.length >= limit) break
  }
  return tags
}

/**
 * 取指定小节里的条目原文（按小节标题收集，不按条目名匹配）。
 *
 * 一次扫描收**多个**小节，收尾逻辑是"遇到想要的标题就进、遇到不想要且层级不低于当前
 * 小节的标题才退出"。早先写成"遇到同级标题先清空 level"，结果第二个小节永远进不去——
 * `穿衣` 的内容整段丢失，而请求看起来完全正常。
 *
 * @param {string} cardText - 角色卡全文。
 * @param {Iterable<string>} headings - 想要的小节标题。
 * @returns {string[]} 条目值（已 trim、保序、不去重）。
 */
function portraitSections(cardText, headings) {
  const sectionRe = /^(?<hashes>#{2,6})\s*(?<title>.+?)\s*$/
  const bulletRe = /^\s*[-*]\s*[^：:]+[：:]\s*(?<value>.+)$/
  /** @type {number|null} */
  let level = null
  const wanted = new Set(headings)
  /** @type {string[]} */
  const values = []
  for (const line of splitLines(cardText)) {
    const stripped = line.trim()
    const head = sectionRe.exec(stripped)
    if (head !== null) {
      const hashes = head.groups.hashes.length
      const title = head.groups.title.trim()
      if (wanted.has(title)) {
        level = hashes // 进入想要的小节（同级也要能重进）
      } else if (level !== null && hashes <= level) {
        level = null // 被不相关的小节截断
      }
      continue
    }
    if (level === null) continue
    const bullet = bulletRe.exec(line)
    if (bullet !== null && bullet.groups.value.trim()) values.push(bullet.groups.value.trim())
  }
  return values
}

/**
 * 构造一次 tag 转换请求。
 *
 * 卡里没有外貌/穿衣内容时**明确报错**，而不是发一个空请求让模型自由发挥——
 * 模型在空输入下会编造外貌，那是最坏的一种失败：看起来成功、内容全错。
 *
 * @param {string} cardText - 角色卡全文。
 * @param {object} options - 关键字参数（源实现的 keyword-only 形参）。
 * @param {string} options.model - 模型名。
 * @param {string} [options.characterId=''] - 角色 ID（仅进提示与 metadata，不参与校验）。
 * @param {Iterable<string>} [options.headings=['外貌','穿衣']] - 要收集的小节标题。
 * @param {number} [options.maxTokens=8000] - 推理 + 答案的总 token 预算。
 * @returns {GenerationRequest} 生成请求：两条消息（system + user）、`temperature` 0.2、
 *   `metadata.purpose` 为 `illustration_tags`。
 * @throws {TagRequestError} `卡里没有「外貌」或「穿衣」条目，无法转换 tag`。
 * @throws {Error} `GEN_REQUEST_*`（模型名或消息不合法时由 `GenerationRequest` 校验抛出）。
 * @remarks 纯函数：不读盘、不调模型。提示词原文与 `options.headings` 之外的卡内容无关。
 */
export function buildTagRequest(cardText, options = {}) {
  const model = options.model
  const characterId = options.characterId ?? options.character_id ?? ''
  const headings = options.headings ?? DEFAULT_HEADINGS
  const maxTokens = options.maxTokens ?? options.max_tokens ?? DEFAULT_MAX_TOKENS
  const material = portraitSections(cardText, [...headings])
  if (material.length === 0) {
    throw new TagRequestError('卡里没有「外貌」或「穿衣」条目，无法转换 tag')
  }
  const user = (
    `角色 ID：${characterId || '（未提供）'}\n`
    + '以下为角色卡中的外貌与穿衣设定（中文）：\n'
    + material.map((item) => `- ${item}`).join('\n')
    + '\n\n请只输出一行 danbooru 风格英文 tag。'
  )
  return new GenerationRequest({
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: user },
    ],
    model,
    temperature: 0.2,
    max_tokens: maxTokens,
    metadata: { purpose: 'illustration_tags', character_id: characterId },
  })
}

/**
 * 本卷立绘提示词记录的位置（与立绘同目录，便于作者一起看）。
 * @param {string} bible - Story Bible 根目录（或项目根，由调用方判定）。
 * @param {string} volume - 卷号。
 * @returns {string} `<bible>/characters/<volume>/character-illustrations/立绘提示词.json`。
 */
export function tagFilePath(bible, volume) {
  return join(bible, 'characters', volume, 'character-illustrations', TAG_FILE_NAME)
}

/**
 * 读已记录的 tag；`{角色ID: 条目}`。文件缺失或损坏时返回空表（**不抛**）。
 *
 * @param {string} path - {@link tagFilePath} 的结果。
 * @returns {Record<string, Record<string, unknown>>} 角色 ID → 条目对象（同一 ID 后者覆盖前者）。
 * @remarks 纯读；`entries` 不是数组或顶层不是对象时返回 `{}`。
 */
export function loadTagFile(path) {
  if (!isFile(path)) return {}
  let payload
  try {
    payload = JSON.parse(readUtf8Sig(path))
  } catch {
    return {}
  }
  const entries = isMapping(payload) ? payload.entries : null
  if (!Array.isArray(entries)) return {}
  /** @type {Record<string, Record<string, unknown>>} */
  const index = {}
  for (const entry of entries) {
    if (isMapping(entry) && typeof entry.character_id === 'string') {
      index[entry.character_id] = entry
    }
  }
  return index
}

/**
 * 已记录的 tag 能否复用：卡摘要与模型都没变才算数。
 *
 * 卡摘要变了说明作者改了设定，必须重新问模型（旧的补全可能已不成立）；
 * 模型变了说明输出口径可能变了，同样重问。
 *
 * @param {Record<string, unknown>|null|undefined} entry - 已记录的条目。
 * @param {object} options - 关键字参数（源实现的 keyword-only 形参）。
 * @param {string} options.digest - 当前卡摘要（裸十六进制）。
 * @param {string} options.model - 当前模型名。
 * @returns {string|null} 可复用的 tag 串，或 `null`。
 */
function reusable(entry, options) {
  const { digest, model } = options
  if (!pyTruthy(entry) || entry.card_digest !== digest || entry.model !== model) return null
  const tags = entry.tags
  return typeof tags === 'string' && tags.trim() ? tags : null
}

/**
 * 读 `characters/<volume>/` 的角色卡，逐张产出 tag。
 *
 * 返回 `{"tags", "sources", "skipped", "errors", "reused", "regenerated", "tag_file"}`。
 * 本函数**只读不写**：新条目通过返回值里的 `tag_file` 载荷交给调用方落盘。
 * （`sources` 在源实现里就**从未被填充**，恒为空对象——此处保持同等行为。）
 *
 * `reuse=true`（默认）时，卡摘要与模型都没变的角色**直接复用已记录的 tag、不调模型**。
 * 这条是稳定性的关键：允许模型补全卡里没写的细节（性别、瞳色…）是合理的，但
 * **补出来必须固定下来**——否则同一张卡两次可能给出不同结果，幂等键随之变化，
 * 立绘就会每次重画、甚至性别翻转。复用让"补全"成为一次显式决定而不是每次抽签。
 *
 * `sources` 记原描述，便于核对模型有没有跑偏。单张卡失败**不中断整批**
 * （与导入器同一条纪律）：记进 `errors` 继续下一张。
 *
 * @param {string} root - Story Bible 根目录，或项目根（自动下探一级 `story-bible/`）。
 * @param {string} volume - 卷号。
 * @param {object} options - 关键字参数（源实现的 keyword-only 形参）。
 * @param {{generate: (request: GenerationRequest, options?: object) => ({text?: string, finish_reason?: string}|Promise<{text?: string, finish_reason?: string}>)}}
 *   options.adapter - 生成适配器（真实模型或测试替身）。**同步与异步都接受** ——
 *   真实的 `OpenAICompatibleAdapter.generate` 是 `async`，而源实现是同步的，
 *   这个差别曾让真实路径整条失效（见下）。
 * @param {{cancelled: boolean, cancel?: Function}|null} [options.cancellation] - 协作式取消令牌；
 *   在**每张卡请求之前**检查，已取消时停止整批（已完成的卡保留在结果里）。
 * @param {string} options.model - 模型名（进记录并参与复用判定）。
 * @param {string} [options.generatedAt=''] - 生成时间；由调用方传入，本函数不读时钟。
 * @param {boolean} [options.reuse=true] - 是否复用已记录且未失效的 tag。
 * @param {string|null} [options.tagFile=null] - 覆盖记录文件位置；缺省用 {@link tagFilePath}。
 * @param {unknown} [options.recipe=null] - 源实现的形参 **从未被读取**，此处同样接受并忽略。
 * @returns {Promise<{tags: Record<string, string>, sources: Record<string, unknown>,
 *   skipped: Array<{character_id: string, reason: string}>,
 *   errors: Array<{character_id: string, reason: string}>,
 *   reused: string[], regenerated: string[], cancelled: boolean,
 *   tag_file: {version: number, volume: string, entries: Array<Record<string, unknown>>}}>}
 *   批次结果；**不写盘**。`cancelled` 为 true 表示因取消提前结束，
 *   此时 `tags` 里是取消前已经做完的那几张。
 * @throws {Error} 只有源实现会抛的错误才向外传播（例如目录不可读）。
 *   单张卡的 `TagRequestError` 进 `skipped`，adapter 异常进 `errors`。
 * @remarks 只读；同一目录内容 + 同一 adapter 输出 ⇒ 结果一致。卡按文件名 casefold 升序处理。
 *
 *   **`await` 是必需的，不是风格。** 这里曾经写成 `generation = adapter.generate(request)`
 *   且没有 `await`：源实现的适配器是同步的，而 JS 侧真实的
 *   `OpenAICompatibleAdapter.generate` 是 `async`。于是真实路径拿到的是一个 Promise，
 *   `generation?.text` 是 `undefined`，**每一张卡都报「模型没给出可用的 tag
 *   （text 0 字符，finish_reason=?）」** —— 报出来的原因指向提示词与 max_tokens，
 *   而真正的原因是一个缺掉的 `await`。`await` 对同步返回值同样成立，所以两种适配器
 *   现在都走同一条路径。
 */
export async function tagsForCards(root, volume, options = {}) {
  const adapter = options.adapter
  const cancellation = options.cancellation ?? null
  const model = options.model
  const generatedAt = options.generatedAt ?? options.generated_at ?? ''
  const reuse = options.reuse ?? true
  const tagFile = options.tagFile ?? options.tag_file ?? null
  let bible = String(root)
  if (basename(bible) !== 'story-bible' && isDirectory(join(bible, 'story-bible'))) {
    bible = join(bible, 'story-bible')
  }
  const path = tagFile !== null ? String(tagFile) : tagFilePath(bible, volume)
  const existing = reuse ? loadTagFile(path) : {}
  /** @type {Record<string, unknown>} */
  const result = {
    tags: {},
    sources: {},
    skipped: [],
    errors: [],
    reused: [],
    regenerated: [],
    // 批次是否因为取消而提前结束。已经做完的卡仍在 `tags` / `tag_file.entries` 里，
    // 所以「取消」不是「什么都没发生」——调用方要能区分这两者。
    cancelled: false,
    tag_file: { version: 1, volume, entries: [] },
  }
  const folder = join(bible, 'characters', volume)
  if (!isDirectory(folder)) {
    return result // 返回形状与其他路径一致（含空的 tag_file），调用方不必判分支
  }
  /** @type {Array<Record<string, unknown>>} */
  const entries = []
  const cards = sortedByCasefold(readdirSync(folder).filter((name) => name.endsWith('.md')))
  for (const card of cards) {
    // 每张卡请求之前检查一次：一次立绘 tag 批次可能是几十次模型调用，
    // 作者点了取消之后不该再往下打。已经做完的卡保留在结果里。
    if (cancellation !== null && cancellation.cancelled === true) {
      result.cancelled = true
      break
    }
    if (!isFile(join(folder, card))) continue
    const cardText = _readText(join(folder, card))
    const metadata = _parseFrontmatter(cardText)
    const characterId = String(metadata.id || pyStem(card)).trim()
    if (!cardText.trim()) {
      result.skipped.push({ character_id: characterId, reason: '空卡' })
      continue
    }
    const digest = card_digest(cardText)
    const kept = reusable(existing[characterId], { digest, model })
    if (kept !== null) {
      result.tags[characterId] = kept
      result.reused.push(characterId)
      entries.push({ ...existing[characterId], card })
      continue
    }
    let request
    try {
      request = buildTagRequest(cardText, { model, characterId })
    } catch (error) {
      if (!(error instanceof TagRequestError)) throw error
      result.skipped.push({ character_id: characterId, reason: error.message })
      continue
    }
    let generation
    try {
      // `await` 对同步返回值同样成立，所以同步替身与真实的 async 适配器走同一条路径。
      // 缺了它，真实路径拿到的是 Promise，`generation?.text` 恒为 undefined，
      // 每张卡都报「模型没给出可用的 tag」—— 一个指向错误方向的原因。
      generation = await adapter.generate(request, cancellation === null ? {} : { cancellation })
    } catch (error) {
      // 单张失败不中断整批（源实现 `except Exception`，带 noqa: BLE001）。
      result.errors.push({
        character_id: characterId,
        reason: `${errorName(error)}: ${errorMessage(error)}`,
      })
      continue
    }
    const tags = parseTags(generation?.text || '')
    if (tags.length === 0) {
      // 报错必须能指向真正的原因。推理模型耗尽预算时 content 为空串，只报
      // "没给出可用 tag"会让人去查提示词，而问题其实在 max_tokens。
      const text = generation?.text || ''
      const finish = String(generation?.finish_reason || '?')
      let reason = `模型没给出可用的 tag（text ${text.length} 字符，finish_reason=${finish}）`
      if (!text && finish === 'length') {
        reason += '：输出预算被推理耗尽，请提高 illustration_tags.DEFAULT_MAX_TOKENS'
      }
      result.errors.push({ character_id: characterId, reason })
      continue
    }
    const joined = tags.join(', ')
    result.tags[characterId] = joined
    result.regenerated.push(characterId)
    entries.push({
      character_id: characterId,
      name: String(metadata.title || '').trim(),
      card,
      tags: joined,
      card_digest: digest,
      model,
      generated_at: generatedAt,
    })
  }
  result.tag_file = { version: 1, volume, entries }
  return result
}

/**
 * 源实现的同名 snake_case 别名（跨批次调用方按源名取用时不必再查映射）。
 * 六个公开函数各给一份，语义与对应的 camelCase 导出一致。
 */
export const parse_tags = parseTags
/** {@link buildTagRequest} 的 snake_case 别名。 */
export const build_tag_request = buildTagRequest
/** {@link tagFilePath} 的 snake_case 别名。 */
export const tag_file_path = tagFilePath
/** {@link loadTagFile} 的 snake_case 别名。 */
export const load_tag_file = loadTagFile
/** {@link tagsForCards} 的 snake_case 别名。 */
export const tags_for_cards = tagsForCards
