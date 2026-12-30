/**
 * Story Bible 设定层的语义召回兜底（M9.3）。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/canon_recall.py`。
 *
 * 设计动机
 * --------
 * `retrieval.js` 明确划出边界：语料只取 memory 的「情节/时序层」，刻意排除
 * `knowledge/` 与 `story-bible/`，理由是这两个来源属确定性层且有 POV 保密语义，
 * **绝不能经语义检索反向泄漏**。这条边界必须保留。
 *
 * 但纯关键词召回在长篇后期必然漏召：写到第 300 章时，作者很难把前文所有相关设定的
 * 关键词都手写进 `queries`。本模块为此提供一条**受控兜底通道**：
 *
 * - 不修改 `retrieval.js` 的语料白名单，不改变既有检索语义；
 * - 独立召回 story-bible 对象，并强制三道前置过滤；
 * - 结果只进 `retrieved_context`（预算中丢弃优先级最高），**永不进入 `canon`**；
 * - 因此即使召回不理想，也只损失背景补充，不会挤占确定性层的硬设定。
 *
 * 三道强制过滤
 * ------------
 * 1. **truth 类型绝对排除**：真相只走 A2 真相区，任何情况下不得从检索侧进入。
 * 2. **status 过滤**：只召回 `confirmed` 对象；draft/needs-rejected 不参与。
 * 3. **POV 过滤**：对象可声明 `allowed_pov`；当前 POV 不在其中则排除。
 *
 * 第四道过滤（分卷身份契约，2026-09 补）
 * --------------------------------------
 * 4. **作用域与采用资格**：`scope: volume` 的对象必须与本轮目标卷一致；
 *    显式声明 `adoption` 且不是 `compatible` / `adopted` 的副卡不得召回；
 *    采用记录属于别卷的同样排除。
 *
 * 为什么它必须在这一层：确定性主召回入口早就按目标卷过滤了，而这里遍历的是整个
 * `story-bible/**`。**只在确定性层挡住、软关联层不挡，等于没挡**——一开语义召回，
 * 别卷的 confirmed 卡就会作为"背景补充"混进本章上下文。（历史区 `_meta/迁移备份/`
 * 由 `_meta` 前缀排除规则挡住，与两侧扫描器一致。）
 *
 * 未声明作用域的旧卡照常召回：**不因为规则升级就把旧库判死**。
 *
 * 复用 `semantic-index.js` 的 `SemanticIndex` 已有的 `min_chapter` / `max_chapter` /
 * `source_kinds` / `exclude_ids` 前置过滤能力，不重复实现召回算法。
 *
 * 移植层差异（不影响任何可见文本与落盘字段）：
 *
 * - `Path.rglob("*.md")` → `readdirSync({recursive:true})` + 后缀过滤；排序键
 *   `(str(path).casefold(), str(path))` 用 `(小写, 原串)` 两级比较复刻，
 *   `str(path)` 在 Windows 上是反斜杠形式，这里用 `relativePosix` 的相对路径参与排序
 *   时保持**与源实现同样的"目录优先、同级按名"顺序**（见 {@link listMarkdownFiles}）。
 * - `_parse_frontmatter` 直接复用同目录 `frontmatter.js`（源实现同样只做转发）。
 * - 私有名 `_read_text` / `_source_hash` / `_eligibility_metadata` / `_volume_of`
 *   在本模块内保持私有；`buildCanonDocuments` 与 `documentEligible` 是公开入口。
 *
 * @module runtime/canon-recall
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { jsonDumps, sha256Text } from '../lib/dsh.js'
import { parseFrontmatter } from './frontmatter.js'
import { SemanticIndex } from './semantic-index.js'
import { normalizeVolumeToken } from './story-bible-contract.js'

/** 源实现的导出清单。 */
export const __all__ = ['CanonRecallError', 'buildCanonDocuments', 'documentEligible', 'recallCanon']

/**
 * 设定召回配置或数据不满足安全约束。
 *
 * **能力边界（照抄源实现，不是待办）：** 源实现声明了这个异常类，但**当前没有任何
 * 抛出点** —— 安全约束都实现为"静默跳过文档"或返回 `(eligible, code, message)`
 * 三元组，调用方靠返回码分类，不靠捕获异常。本移植照抄该现状：
 *
 * - 类型名保留，供上层做 `instanceof` 分类或日志标注；
 * - 但**不要**为它写 `catch` 分支并期待被触发 —— 本模块不会抛它。
 *
 * 这一条写在类型上而不是写进 `@todo`，因为它不是"还没做完"，而是"源实现就是这样"：
 * 一个挂着 `@todo` 的类型会让人以为某天它会开始抛，于是写出依赖该假设的调用方。
 */
export class CanonRecallError extends Error {
  /**
   * @param {string} message - 中文原因。
   */
  constructor(message) {
    super(message)
    this.name = 'CanonRecallError'
  }
}

/** truth 类型：无论如何都不得进入召回池（与 compiler 的 A2 真相区隔离策略一致）。 */
const FORBIDDEN_TYPES = new Set(['truth'])

/**
 * 允许进入召回池的对象类型白名单：只取「背景性设定」，不取计划与账本。
 *
 * 计划类（master-outline / volume-outline / chapter-card 等）由确定性层负责，
 * 刻意排除以免召回结果与计划冲突。
 * 注意：truth 不在此列——它由 {@link FORBIDDEN_TYPES} 显式拦截，双重保险。
 */
const RECALLABLE_TYPES = new Set([
  'character',
  'faction',
  'location',
  'item-or-ability',
  'world-domain',
  'terminology',
  'technique-config',
  'story-architecture',
  'reader-promise',
  'relationship-ledger',
  'mystery',
  'progression',
  'resource-loop',
  'multi-party-conflict',
])

/**
 * 设定侧允许的对象 ID：大写字母开头，可含数字、下划线、连字符**与中文**
 * （`CHAR-沈砚` 是设定侧合法且刻意保留的可读 ID）。创作侧曾只接受 ASCII，
 * 结果是中文角色卡在召回阶段被静默排除——"看不到"比"报错"危险得多（T57）。
 *
 * 注意：源实现是 `re.fullmatch(r"^[A-Z][A-Z0-9_\-\u4e00-\u9fff]*$")`，
 * 结尾是 `*`（**单字符 ID 合法**），与 `character-state.js` 的 `+` 不同。
 */
const ID_RE = /^[A-Z][A-Z0-9_\-\u4e00-\u9fff]*$/u

/**
 * 副卡采用状态里"可以正式使用"的取值（与设定侧同源）。
 * @type {readonly string[]}
 */
const ACCEPTED_ADOPTION = Object.freeze(['compatible', 'adopted'])

/**
 * 读取 UTF-8（可带 BOM）文本，失败返回空串（源实现吞 `OSError` / `UnicodeError`）。
 *
 * **必须复刻 Python 的 universal newlines**：`Path.read_text` 默认把 `\r\n` / `\r` 折成 `\n`，
 * 而 `readFileSync(path, 'utf8')` 原样返回。不折行会让同一个 story-bible 文件在两侧
 * 得到不同的 `source_hash`（正文里的 `\r` 进了摘要），索引因此反复失效。
 *
 * @param {string} path - 文件路径。
 * @returns {string} 文本；读取失败时为 `""`。
 */
function readText(path) {
  try {
    const raw = readFileSync(path, 'utf8')
    const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw
    return withoutBom.replace(/\r\n|[\r\v\f\u2028\u2029]/gu, '\n')
  } catch {
    return ''
  }
}

/**
 * 递归列出目录下的全部 `.md` 文件（对应 `Path.rglob("*.md")`，只收普通文件）。
 *
 * @param {string} root - 起始目录。
 * @returns {string[]} 文件路径；目录不存在或读取失败时返回 `[]`。
 */
function listMarkdownFiles(root) {
  /** @type {string[]} */
  const files = []
  const walk = (dir) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(path)
        continue
      }
      if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push(path)
      }
    }
  }
  walk(root)
  return files
}

/**
 * 把可召回的 story-bible 对象转成 SemanticIndex 文档。确定性排序。
 *
 * 过滤顺序（对调用方可见）：`_meta` / `_sources` 前缀 → 类型（truth 与白名单）
 * → `status`（只收 `confirmed`，比较前 `casefold`）→ 对象 ID 语法 → 正文非空。
 * 被拒的文档**静默跳过**，不产生诊断（召回侧的诊断由 {@link recallCanon} 的
 * `diagnostics` 参数承担，只覆盖第四道过滤）。
 *
 * @param {string} root - novel 项目根（其下有 `story-bible/`）。
 * @param {{push: (item: object) => unknown}|Array<object>|null} [diagnostics] - 可选的扫描问题收集器。
 *   文件存在却读不到时写入 `{path, code: 'CANON_READ_FAILED'}` —— 调用方据此
 *   **跳过索引裁剪**：一次读失败不能被当成「这张卡已经不该召回」。
 * @returns {Array<{id: string, text: string, source_hash: string, metadata: object}>}
 *   文档列表；`story-bible/` 不存在时返回 `[]`。
 *   `metadata` 恒含 `kind` / `chapter: 0` / `volume` / `evidence` / `allowed_pov`
 *   以及四个资格字段 `scope` / `declared_volume` / `adoption` / `adoption_volume`。
 */
export function buildCanonDocuments(root, diagnostics = null) {
  const bible = join(String(root), 'story-bible')
  let info
  try {
    info = statSync(bible)
  } catch {
    return []
  }
  if (!info.isDirectory()) {
    return []
  }
  const documents = []
  for (const path of listMarkdownFiles(bible).sort(comparePathKeys)) {
    const rel = relative(bible, path).split('\\').join('/')
    const parts = rel.split('/')
    if (parts.length > 0 && (parts[0] === '_meta' || parts[0] === '_sources')) {
      continue
    }
    const content = readText(path)
    if (content === '' && existsSync(path)) {
      // 文件在，但这一轮读不到（占用、权限、非 UTF-8）。**不能**据此判定
      // 「它已不再是可召回卡」，否则下一次 prune 会把仍然有效的索引条目删掉。
      if (diagnostics !== null && diagnostics !== undefined) {
        diagnostics.push({ path: rel, code: 'CANON_READ_FAILED' })
      }
      continue
    }
    const metadata = parseFrontmatter(content)
    const itemType = String(metadata.type ?? '')
    // 第一道：truth 绝对排除；只留可召回类型。
    if (FORBIDDEN_TYPES.has(itemType) || !RECALLABLE_TYPES.has(itemType)) {
      continue
    }
    if (String(metadata.status ?? '').toLowerCase() !== 'confirmed') {
      continue
    }
    const itemId = String(metadata.id ?? '')
    if (!itemId || !ID_RE.test(itemId)) {
      continue
    }
    let body = content
    if (content.startsWith('---')) {
      // 源实现是 `content.split("---", 2)`：**只按纯量 `---` 切两刀**（不是正则、
      // 也不带行尾空白），正好三片时取第三片 `strip()`。这里用两次 `indexOf`
      // 复刻同一语义，避免 `split('---')` 在正文含 `---` 时多切片。
      const first = content.indexOf('---')
      const second = first < 0 ? -1 : content.indexOf('---', first + 3)
      if (first >= 0 && second >= 0) {
        body = content.slice(second + 3).trim()
      }
    }
    if (!body.trim()) {
      continue
    }
    const eligibility = eligibilityMetadata(metadata)
    const allowedPov = metadata.allowed_pov ? metadata.allowed_pov : null
    documents.push({
      id: itemId,
      text: body,
      // `source_hash` 必须覆盖**全部召回决策字段 + 正文 + 路径**：只摘要正文时，
      // "正文一字未改、只改 adoption/scope/卷号"的修改会被索引判为 unchanged；
      // 漏掉 `allowed_pov` / `kind` 时，"只改 POV 授权"同样判为 unchanged。
      // 两种都会让旧值继续生效（方案 8.4、T51）。
      source_hash: sourceHash({
        body,
        metadata: { ...eligibility, kind: itemType, allowed_pov: allowedPov },
        relative: rel,
      }),
      metadata: {
        kind: itemType,
        chapter: 0,
        volume: volumeOf(metadata),
        evidence: `story-bible/${rel}`,
        // 第三道过滤的执行依据：缺省不限制 POV，显式声明才收紧。
        allowed_pov: allowedPov,
        // 第四道过滤的执行依据：作用域与采用资格**逐轮按目标卷判定**，
        // 因此这里只登记事实，不在建索引时筛掉——
        // 索引是整库镜像，按卷筛文档会让上一次 upsert 的别卷条目留在索引里，
        // 下一轮照样召回得到。
        ...eligibility,
      },
    })
  }
  return documents
}

/**
 * 一条索引条目是否来自 canon 召回（`buildCanonDocuments` 写入的条目）。
 *
 * 判据是 `metadata.evidence` 的前缀（形如 `story-bible/<rel>`）。索引是共享的，
 * 裁剪必须限定作用范围，否则会连带删掉别处写进去的条目。
 *
 * @param {Record<string, unknown>} entry - 索引条目。
 * @returns {boolean} 属于 canon 时 true。
 */
function isCanonEntry(entry) {
  const metadata = entry !== null && typeof entry === 'object' ? entry.metadata : null
  const evidence = metadata !== null && typeof metadata === 'object' ? metadata.evidence : null
  return typeof evidence === 'string' && evidence.startsWith('story-bible/')
}

/**
 * 路径排序键：等价 Python `key=lambda item: (str(item).casefold(), str(item))`。
 *
 * 逐级比较"小写形式"，相同时再比原串，保证大小写不同的同目录文件顺序与源实现一致。
 *
 * @param {string} left - 左路径。
 * @param {string} right - 右路径。
 * @returns {number} 比较结果。
 */
function comparePathKeys(left, right) {
  const leftKey = left.toLowerCase()
  const rightKey = right.toLowerCase()
  if (leftKey !== rightKey) {
    return leftKey < rightKey ? -1 : 1
  }
  if (left === right) {
    return 0
  }
  return left < right ? -1 : 1
}

/**
 * 召回文档的版本摘要：正文 + 决定性元数据 + 路径。
 *
 * 规范序列化保证同一内容得到同一摘要；任何一项变化都会让索引重新 upsert。
 * 形态与源实现逐字符一致：
 * `json.dumps({...}, ensure_ascii=False, sort_keys=True, separators=(",", ":"))`
 * 后再取 SHA-256 小写十六进制。
 *
 * **为什么自己拼 payload 而不用 `lib/dsh.js` 的 `canonicalJson` / `digestJson`**：
 * 那个 barrel 同时 re-export `json.js` 与 `hashing.js`，两者都导出同名
 * `canonicalJson` / `digestJson`，ES 模块的 star export 冲突会让**整个 barrel 导入失败**
 * （`conflicting star exports`）。`jsonDumps` 与 `sha256Text` 在两侧同义且唯一，可以安全取用。
 *
 * @param {{body: string, metadata: object, relative: string}} parts - 组成项。
 * @returns {string} 小写十六进制 SHA-256。
 */
function sourceHash({ body, metadata, relative: rel }) {
  const payload = jsonDumps({
    body,
    path: rel,
    scope: metadata.scope ?? null,
    declared_volume: metadata.declared_volume ?? null,
    adoption: metadata.adoption ?? null,
    adoption_volume: metadata.adoption_volume ?? null,
    // `allowed_pov` 与 `kind` 决定「谁能看到它」，而召回侧的 POV 过滤与
    // `source_kinds` 过滤正是读这两个字段。漏掉它们，把 `allowed_pov: POV-A`
    // 改成 `POV-B` 后摘要不变，`upsertLocked` 判 `unchanged` 直接 continue，
    // 索引里仍是旧值 —— 该卡在 POV-A 下继续被召回（POV 泄漏），POV-B 又拿不到。
    // 规则：**摘要字段必须覆盖全部召回决策字段**。
    allowed_pov: metadata.allowed_pov ?? null,
    kind: metadata.kind ?? null,
  }, { sortKeys: true, separators: [',', ':'] })
  return sha256Text(payload)
}

/**
 * 从 frontmatter 提取作用域与采用资格（只登记事实，不做判定）。
 *
 * @param {Record<string, unknown>} metadata - frontmatter 解析结果。
 * @returns {{scope: string|null, declared_volume: string|null, adoption: string|null,
 *   adoption_volume: string|null}} 资格事实；无法识别的取值一律为 `null`。
 */
function eligibilityMetadata(metadata) {
  const scope = metadata.scope
  const normalizedScope = typeof scope === 'string' && (scope.trim() === 'global' || scope.trim() === 'volume')
    ? scope.trim()
    : null
  const adoption = metadata.adoption
  let adoptionStatus = null
  let adoptionVolume = null
  if (adoption !== null && typeof adoption === 'object' && !Array.isArray(adoption)) {
    const status = adoption.status
    if (typeof status === 'string' && status.trim()) {
      adoptionStatus = status.trim()
    }
    adoptionVolume = normalizeVolumeToken(adoption.volume)
  }
  return {
    scope: normalizedScope,
    declared_volume: normalizeVolumeToken(metadata.volume),
    adoption: adoptionStatus,
    adoption_volume: adoptionVolume,
  }
}

/**
 * 文档是否适用于目标卷。返回 `(eligible, code, message)` 三元组。
 *
 * 与主召回入口（`compiler_sources._entry_volume_eligible`）**同一套规则**：
 * 没有目标卷时不判定；未声明作用域按全局；缺少卷声明的按卷对象不放行。
 *
 * 判定顺序与源实现一致：`targetVolume` 为空 → `scope` → `adoption` → `adoption_volume`。
 *
 * @param {Record<string, unknown>} metadata - 文档元数据（含四个资格字段）。
 * @param {string|null} targetVolume - 目标卷（`volume-01` 形式；`null` 表示不判定）。
 * @returns {[boolean, string, string]} `[是否放行, 诊断码, 中文说明]`；
 *   放行时后两项为空串。诊断码取值：`SCOPE_INVALID` / `VOLUME_METADATA_MISMATCH` /
 *   `SECONDARY_NOT_ADOPTED`。
 */
export function documentEligible(metadata, targetVolume) {
  if (targetVolume === null || targetVolume === undefined) {
    return [true, '', '']
  }
  const scope = metadata.scope
  if (scope === 'volume') {
    const declared = metadata.declared_volume
    if (declared === null || declared === undefined) {
      return [false, 'SCOPE_INVALID',
        '声明为按卷管理却没有 volume；缺卷声明不能按目标卷放行']
    }
    if (declared !== targetVolume) {
      return [false, 'VOLUME_METADATA_MISMATCH',
        `对象属于 ${declared}，不能用于 ${targetVolume}`]
    }
  }
  const adoption = metadata.adoption
  if (adoption && !ACCEPTED_ADOPTION.includes(adoption)) {
    return [false, 'SECONDARY_NOT_ADOPTED',
      `副卡采用状态是 ${adoption}：兼容校验不等于作者采用，`
      + '未采用的副卡不得作为正式设定进入写作上下文']
  }
  if (adoption && ACCEPTED_ADOPTION.includes(adoption)) {
    const adoptionVolume = metadata.adoption_volume
    if (adoptionVolume && adoptionVolume !== targetVolume) {
      return [false, 'VOLUME_METADATA_MISMATCH',
        `副卡的采用记录属于 ${adoptionVolume}，不能用于 ${targetVolume}`]
    }
  }
  return [true, '', '']
}

/**
 * `metadata.activation.volume_range[0]`（`int`；缺失或非整数列表时为 `0`）。
 *
 * 源实现要求 `volume_range[0]` **本身就是 int**（`"1"` 这种字符串不算），
 * 这里用 `Number.isInteger` 保持同等判定。
 *
 * @param {Record<string, unknown>} metadata - frontmatter 解析结果。
 * @returns {number} 起始卷号；无法判定时为 `0`。
 */
function volumeOf(metadata) {
  const activation = metadata.activation
  if (activation !== null && typeof activation === 'object' && !Array.isArray(activation)) {
    const volumeRange = activation.volume_range
    if (Array.isArray(volumeRange) && volumeRange.length > 0 && Number.isInteger(volumeRange[0])) {
      return volumeRange[0]
    }
  }
  return 0
}

/**
 * 对 story-bible 设定层做受控语义召回。
 *
 * `embedder` 缺省返回空结果——本模块不内置向量后端，由调用方注入，
 * 与 `retrieval.js` 的既有约定一致（默认走 BM25，显式提供才建向量索引）。
 *
 * `volumeId` 给出时执行**第四道过滤**（作用域与采用资格）。传入 `diagnostics`
 * 数组可拿到逐条拒选原因——拒选不能是静默的：作者得能看出"这一轮为什么少召回了
 * 某个对象"，否则"读错了卷"与"确实没相关设定"长得一模一样。
 *
 * @param {string} root - novel 项目根。
 * @param {Iterable<string>} queries - 检索意图；非字符串与全空白项被丢弃。
 * @param {object} [options] - 选项。
 * @param {number} [options.top_k] - 每个查询的目标条数，默认 3；`<= 0` 时直接返回 `[]`。
 * @param {string|null} [options.pov_id] - 当前 POV；条目声明 `allowed_pov` 且不含它则排除。
 * @param {string|null} [options.volume_id] - 目标卷（`volume-01` / `1` / `v1` 均可）；
 *   给出时启用第四道过滤。
 * @param {Iterable<string>} [options.exclude_ids] - 排除的条目 id。
 * @param {string|null} [options.index_path] - 索引文件路径；缺省为
 *   `<root>/memory/state/canon-index.json`。
 * @param {((text: string) => number[]) | null} [options.embedder] - 向量化函数；
 *   为 `null` 时返回 `[]`（**不建索引、不落盘**）。
 * @param {Array<{id: string, code: string, message: string}>|null} [options.diagnostics]
 *   - 需要时传入空数组，函数会把第四道过滤的拒选原因 **push** 进去（不返回）。
 * @returns {Array<{id: string, kind: string, text: string, score: number,
 *   evidence: string, retrieval_kind: string}>} 命中列表；
 *   `kind` 恒为 `"canon-recall"`，`retrieval_kind` 恒为 `"semantic"`；
 *   条数上限为 `max(1, top_k) * queries.length`。
 * @throws {Error} 索引读取/落盘失败，或向量非法（由 {@link SemanticIndex} 抛出）。
 */
export function recallCanon(root, queries, options = {}) {
  const {
    top_k: topK = 3,
    pov_id: povId = null,
    volume_id: volumeId = null,
    exclude_ids: excludeIds = null,
    index_path: indexPath = null,
    embedder = null,
    diagnostics = null,
  } = options

  const cleanQueries = []
  for (const item of queries ?? []) {
    if (typeof item === 'string' && item.trim()) {
      cleanQueries.push(String(item))
    }
  }
  if (topK <= 0 || cleanQueries.length === 0 || embedder === null || embedder === undefined) {
    return []
  }
  const path = indexPath ?? join(String(root), 'memory', 'state', 'canon-index.json')
  const index = new SemanticIndex(path, { embedder })
  /** @type {Array<object>} 扫描问题：文件在却读不到。 */
  const scanProblems = []
  const documents = buildCanonDocuments(root, scanProblems)

  // 索引是 **live 集合的投影**，不是历史日志。`upsert` 只新增与覆盖，因此被改成
  // `type: truth`、降级为 `draft`、或直接删掉的卡会永久留在索引里继续被召回 ——
  // 真相卡正文以 retrieved_context 形式进入生成上下文，击穿保密不变量。
  //
  // 两个前提才允许裁剪：
  //   1. 本轮扫描没有读失败（`scanProblems` 为空）——一次读不到不能被当成
  //      「这张卡不该召回」；
  //   2. 索引文件确实存在——新项目没必要为一次空裁剪去取锁。
  // `where` 把裁剪限制在 canon 条目上（`evidence` 形如 `story-bible/<rel>`），
  // 否则会连带删掉索引里其它来源的条目。
  if (scanProblems.length === 0 && existsSync(path)) {
    index.prune(documents.map((document) => document.id), { where: isCanonEntry })
  }

  if (documents.length === 0) {
    return []
  }
  index.upsert(documents)
  const exclude = new Set(excludeIds ?? [])
  const targetVolume = normalizeVolumeToken(volumeId)
  // 资格过滤发生在**命中之后**（索引是整库镜像）：所以要多取一些候选再筛，
  // 否则被拒的条目会白占 top_k 名额，表现为"莫名其妙只召回到两三条"。
  const fetchK = Math.min(
    Math.max(topK * 4, topK + 8),
    Math.max(documents.length, topK),
  )
  /** @type {Array<Record<string, unknown>>} */
  const hits = []
  const seen = new Set()
  for (const query of cleanQueries) {
    for (const hit of index.query(query, {
      top_k: fetchK,
      pov_id: povId,
      min_chapter: 0,
      max_chapter: 0,
      exclude_ids: exclude,
    })) {
      if (seen.has(hit.id)) {
        continue
      }
      seen.add(hit.id)
      const metadata = hit.metadata ?? {}
      const [eligible, code, message] = documentEligible(metadata, targetVolume)
      if (!eligible) {
        if (diagnostics !== null && diagnostics !== undefined) {
          diagnostics.push({ id: String(hit.id), code, message })
        }
        continue
      }
      hits.push({
        id: hit.id,
        kind: 'canon-recall',
        text: hit.text,
        score: hit.score,
        evidence: String(metadata.evidence ?? ''),
        retrieval_kind: 'semantic',
      })
    }
  }
  hits.sort((left, right) => (
    right.score - left.score || comparePathKeys(left.id, right.id)
  ))
  return hits.slice(0, Math.max(1, topK) * cleanQueries.length)
}

/** 源实现里的私有名别名（保持 snake_case 可读性，便于对照源文件）。 */
export const build_canon_documents = buildCanonDocuments
/** 源实现里的私有名别名（保持 snake_case 可读性，便于对照源文件）。 */
export const document_eligible = documentEligible
/** 源实现里的私有名别名（保持 snake_case 可读性，便于对照源文件）。 */
export const recall_canon = recallCanon
