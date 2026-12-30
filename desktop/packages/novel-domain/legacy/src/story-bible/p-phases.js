/**
 * P0–P5 阶段状态的单一契约（与 `p6_state.py` 同一风格）。
 *
 * P6 有「只读计划 → 草案包 → 作者确认 → pending 变更计划」这条链路；
 * P0–P5 此前**只有会话**，没有代码级的读集、门槛字段和确认摘要。本模块把这两段补齐，
 * 使 P0–P5 与 P6 一样可计划、可审阅、可确认、可审计。
 *
 * 移植说明（逐条对应源实现，不做增强）：
 *
 * - `hashlib.sha256(json.dumps(v, ensure_ascii=False, sort_keys=True).encode("utf-8"))`
 *   走 `../lib/json.js` 的 `jsonDumps(v, { sortKeys: true })`：**默认分隔符** `", "` /
 *   `": "`，不是 `canonical_json` 的紧凑分隔符。摘要口径必须与源实现逐字节相同。
 * - 文件读取走 `./textcache.js` 的 `readSourceText`（严格 UTF-8、剥 BOM，失败抛错），
 *   与 `Path.read_text(encoding="utf-8-sig")` 同语义。
 * - `re` 的三处正则逐字符照抄，含全角冒号与 `\u4e00-\u9fff` 区间。
 * - `raise ValueError(...)` 在本模块不存在；失败一律以返回值/`null`/空清单表达，
 *   照抄源实现。
 *
 * @module story-bible/p-phases
 */

import { createRequire } from 'node:module'
import { readdirSync, statSync } from 'node:fs'
import { isAbsolute as winIsAbsolute, join } from 'node:path'

import { parseFrontmatter } from './contracts.js'
import { readSourceText } from './textcache.js'
import { objectDirectory } from './object-paths.js'
import { checkVolumeRoster, volumeCharacterObjects } from './identity.js'
import { DERIVED_ROOT_PARTS, hasReparseComponent } from '../lib/paths.js'
import { jsonDumps } from '../lib/json.js'
import { sha256FileSync, sha256Text } from '../lib/hashing.js'

/** 阶段顺序。 */
export const PHASES = Object.freeze(['P0', 'P1', 'P2', 'P3', 'P4', 'P5'])

/**
 * 从阶段索引表里取**自有**条目，不沿原型链取。
 *
 * 为什么不能用 `TABLE[phase] ?? []`：六个索引表都是普通对象字面量，于是
 * `PHASE_ARTIFACTS["constructor"]` 取到的是 `Object.prototype.constructor`（真值），
 * `?? []` 的兜底**不生效**，紧跟着的 `for…of` / `.filter` / `.map` 当场抛
 * `TypeError: function is not iterable`——未知阶段本该退化成"没有条目"，却变成崩溃。
 * `__proto__` / `toString` / `valueOf` / `hasOwnProperty` / `isPrototypeOf` 同理。
 *
 * 索引表的语义是"未知阶段没有条目"，因此这里显式按自有键取值；调用方拿到
 * `undefined` 后仍按各自的缺省规则处理。
 * @param {Record<string, any>} table - 阶段索引表（`PHASE_*` 常量之一）。
 * @param {string} phase - 阶段名（可能是任意字符串）。
 * @returns {any} 自有条目；不是自有键时 `undefined`。
 */
function phaseEntry(table, phase) {
  return Object.hasOwn(table, phase) ? table[phase] : undefined
}

/** 阶段标题。 */
export const PHASE_TITLES = Object.freeze({
  P0: '项目边界',
  P1: '核心承诺',
  P2: '故事引擎',
  P3: '世界引擎',
  P4: '主线结构',
  P5: '叙事账本',
})

/** 阶段的核心问题。 */
export const PHASE_CORE_QUESTION = Object.freeze({
  P0: '这是什么类型的故事，写给谁，预计多长？',
  P1: '读者持续追读的核心承诺是什么，前三章应兑现哪一个可感知的钩子？',
  P2: '谁最想得到什么，缺少什么，谁阻止他，失败会失去什么，成功要付出什么不可逆代价？',
  P3: '故事中的能力、资源和权力如何产生、交换、受限并留下后果？',
  P4: '主角要经历哪些不可逆转折，结局方向和升级节奏如何反过来约束开篇？',
  P5: '哪些问题要让读者等待，哪些线索何时兑现，哪些资源/冲突会持续变化？',
})

/** 进入下一阶段的前置阶段。 */
export const PHASE_ENTRY = Object.freeze({ P0: null, P1: 'P0', P2: 'P1', P3: 'P2', P4: 'P3', P5: 'P4' })

/**
 * 本阶段的主写入目标（相对 story-bible）。
 *
 * P2 的目标**必须**是 `characters/volume-01/`：此前它写 `characters/`，于是计划器
 * 主动把人往类型根目录引，再靠 P6a 派生一套 `-V1` 卡，形成"根目录初始卡＋卷目录派生卡"
 * 两套权威状态。角色首次创建即进入第一卷，P6a 在同一批对象上完善（方案 6.1）。
 */
export const PHASE_TARGET = Object.freeze({
  P0: 'project/作品定位.md',
  P1: 'plot/读者承诺账本.md',
  P2: 'characters/volume-01/',
  P3: 'world/',
  P4: 'plot/总纲.md',
  P5: 'plot/冲突博弈卡.md',
})

/**
 * 建库时的目标卷。已有项目若只有一个明确的当前卷，可从状态读取；
 * 多卷并存且缺少当前卷信息时**不能**默认导入第一卷（方案 5.5）。
 */
export const DEFAULT_VOLUME = 'volume-01'

/** 阶段 → 本阶段作用的目标卷。 */
export const PHASE_VOLUMES = Object.freeze({ P2: DEFAULT_VOLUME })

/**
 * 阶段 → 本阶段的**对象槽位**：草案与计划必须能说出"要写哪一个具体对象"，
 * 而不是只给一个目录。目录级目标是旧行为的入口——作者确认的应该是具体文件。
 */
export const PHASE_OBJECT_SLOTS = Object.freeze({
  P2: Object.freeze([
    Object.freeze({
      slot: '主角与核心角色',
      type: 'character',
      id_hint: 'CHAR-<名称>-V01',
      gate_field: '主角稳定 ID',
      rule: '角色首次创建即写入本卷目录；characters/ 根目录不放角色正文卡',
    }),
  ]),
})

/** 退出门槛：作者确认时必须全部给出非空值。 */
export const GATE_FIELDS = Object.freeze({
  P0: Object.freeze(['题材', '目标读者', '一句话定位', '篇幅假设', '语气', '非目标']),
  P1: Object.freeze(['promise_id', '建立位置', '兑现窗口', '兑现证据', '关联剧情线']),
  P2: Object.freeze(['主角稳定 ID', '主角欲望', '主角缺口', '对手与反制', '失败代价', '成功代价']),
  P3: Object.freeze(['核心规则', '规则边界', '规则代价', '资源循环', '势力与信息差']),
  P4: Object.freeze(['开局失衡状态', '首次不可逆选择', '中段重定义', '阶段完成条件', '结局方向']),
  P5: Object.freeze(['谜团清单', '伏笔清单', '升级与资源账本', '冲突账本', '审计阻塞项']),
})

/**
 * 最小产物：确认后这些路径必须存在。
 *
 * 目录型产物**不再**用"目录里有任意文件"判定：普通文本甚至一张图片都能满足它，
 * 于是 `characters/placeholder.txt` 可以让"人物产物已齐"成立（实测复现）。
 * 需要由**合规对象卡**填充的目录在这里显式登记类型，由 {@link missingArtifacts}
 * 走对象级判定。
 */
export const PHASE_ARTIFACTS = Object.freeze({
  P0: Object.freeze(['project/作品定位.md', '_meta/篇幅规划.md']),
  P1: Object.freeze(['project/作品定位.md', 'plot/读者承诺账本.md']),
  P2: Object.freeze(['characters/volume-01/', 'plot/冲突博弈卡.md']),
  P3: Object.freeze(['world/']),
  P4: Object.freeze(['plot/总纲.md']),
  P5: Object.freeze(['plot/读者承诺账本.md', 'plot/冲突博弈卡.md']),
})

/**
 * 目录型产物 → 必须具备的对象类型。只登记"必须由实体卡填充"的目录；
 * 其余目录（如 `plot/`、`world/`）仍按"至少有一个文件"判定。
 */
export const PHASE_OBJECT_DIRECTORY_RULES = Object.freeze({
  P2: Object.freeze([Object.freeze({ directory: 'characters/volume-01/', type: 'character' })]),
})

/** 本阶段需要读的目录（用于只读计划的 read_set）。 */
export const PHASE_READ_DIRS = Object.freeze({
  P0: Object.freeze(['project', '_meta']),
  P1: Object.freeze(['project', 'plot', '_meta']),
  P2: Object.freeze(['project', 'plot', 'characters', 'factions', '_meta']),
  P3: Object.freeze(['project', 'plot', 'characters', 'factions', 'world', '_meta']),
  P4: Object.freeze(['project', 'plot', 'world', 'characters', '_meta']),
  P5: Object.freeze(['project', 'plot', 'world', 'characters', 'factions', '_meta']),
})

/** 推荐提问阶梯：只问第一个还没答的。 */
export const PHASE_QUESTIONS = Object.freeze({
  P0: Object.freeze([
    Object.freeze({ field: '题材', tier: 'key', question: '这本小说属于什么题材/子类型？', impact: '决定后续所有对象的选择空间。' }),
    Object.freeze({ field: '目标读者', tier: 'key', question: '主要写给谁看？', impact: '决定语气、密度与承诺类型。' }),
    Object.freeze({ field: '语气', tier: 'batch', question: '希望读者反复获得的情绪是什么？', impact: '决定叙事基调与场景取舍。' }),
    Object.freeze({ field: '篇幅假设', tier: 'batch', question: '整书多少卷、每卷多少章、每单元多少章？', impact: '决定后续分卷与单元拆分节奏。' }),
  ]),
  P1: Object.freeze([
    Object.freeze({ field: 'promise_id', tier: 'key', question: '读者为什么在第三章之后继续读？', impact: '决定首条可验证的读者承诺。' }),
    Object.freeze({ field: '兑现窗口', tier: 'batch', question: '这条承诺最早/最晚在第几卷兑现？', impact: '决定卷级承诺与回报分布。' }),
    Object.freeze({ field: '兑现证据', tier: 'batch', question: '用什么场景或事件证明它兑现了？', impact: '决定承诺可被核验。' }),
    Object.freeze({ field: '关联剧情线', tier: 'defer', question: '它挂在哪条主线或谜团上？', impact: '决定承诺与主线的耦合。' }),
  ]),
  P2: Object.freeze([
    Object.freeze({ field: '主角稳定 ID', tier: 'key', question: '主角是谁（稳定 ID）？', impact: '决定人物卡与后续所有引用。' }),
    Object.freeze({ field: '主角欲望', tier: 'key', question: '他当下最想得到什么？', impact: '决定故事引擎的驱动力。' }),
    Object.freeze({ field: '主角缺口', tier: 'batch', question: '如果得不到他会失去什么？', impact: '决定赌注强度。' }),
    Object.freeze({ field: '对手与反制', tier: 'batch', question: '谁在阻止他，如何逐级反制？', impact: '决定冲突是否可持续。' }),
    Object.freeze({ field: '成功代价', tier: 'batch', question: '成功要付出什么不可逆代价？', impact: '决定闭环是否成立。' }),
  ]),
  P3: Object.freeze([
    Object.freeze({ field: '核心规则', tier: 'key', question: '故事必须依赖哪条规则？', impact: '决定世界引擎的支点。' }),
    Object.freeze({ field: '规则边界', tier: 'batch', question: '这条规则明确禁止什么？', impact: '决定冲突可用的手段。' }),
    Object.freeze({ field: '规则代价', tier: 'batch', question: '违反后的可见后果是什么？', impact: '决定规则是否可信。' }),
    Object.freeze({ field: '资源循环', tier: 'batch', question: '稀缺资源如何产生与消耗？', impact: '决定成长与压力节奏。' }),
    Object.freeze({ field: '势力与信息差', tier: 'defer', question: '谁从中获利、掌握什么信息？', impact: '决定多方博弈格局。' }),
  ]),
  P4: Object.freeze([
    Object.freeze({ field: '开局失衡状态', tier: 'key', question: '开局时什么平衡被打破了？', impact: '决定主线起点。' }),
    Object.freeze({ field: '首次不可逆选择', tier: 'key', question: '主角第一次不可逆的选择是什么？', impact: '决定主线第一次转折。' }),
    Object.freeze({ field: '中段重定义', tier: 'batch', question: '哪个事件重新定义了目标？', impact: '决定中段结构。' }),
    Object.freeze({ field: '阶段完成条件', tier: 'batch', question: '阶段完成的判定条件是什么？', impact: '决定分卷边界。' }),
    Object.freeze({ field: '结局方向', tier: 'key', question: '结局方向或必须回答的问题是什么？', impact: '决定升级节奏与伏笔安排。' }),
  ]),
  P5: Object.freeze([
    Object.freeze({ field: '谜团清单', tier: 'key', question: '哪些问题要让读者等待？', impact: '决定谜团账本条目。' }),
    Object.freeze({ field: '伏笔清单', tier: 'batch', question: '哪些线索何时兑现？', impact: '决定伏笔账本与检查点。' }),
    Object.freeze({ field: '升级与资源账本', tier: 'batch', question: '哪些资源/升级会持续变化？', impact: '决定长线压力曲线。' }),
    Object.freeze({ field: '冲突账本', tier: 'batch', question: '哪些冲突会长期存在并按什么节奏升级？', impact: '决定冲突账本。' }),
    Object.freeze({ field: '审计阻塞项', tier: 'defer', question: '叙事审计有哪些阻塞项要处理？', impact: '决定 P5 能否 complete。' }),
  ]),
})

/** 阶段状态的合法取值。 */
export const PHASE_STATUSES = Object.freeze([
  'locked', 'active', 'blocked', 'ready-for-review', 'complete', 'skipped',
])

/** 提问分级：决定"这一轮问什么"，而不是"要花多少个来回"。 */
export const QUESTION_TIERS = Object.freeze(['key', 'batch', 'defer'])
/** 关键问题：改变作品方向或造成不可逆后果；必须问、不可省、不可默认代答。 */
export const KEY = 'key'
/** 常规问题：与同轮其他问题一起问；不答则按最符合当前约束的方案执行并说明假设。 */
export const BATCH = 'batch'
/** 可延后问题：默认不问；作者主动提出或它真的变成阻塞项时才问。 */
export const DEFER = 'defer'

/**
 * 同轮提问上限：一次把整组问完（一个阶段的门口决定在一轮里问清），而不是拆成 N 个来回。
 * 取 6 是为了让任何单个阶段都能一轮问完；再多就该考虑拆阶段而不是加轮次。
 */
export const MAX_QUESTIONS_PER_TURN = 6
/** 累计多少个小决定后做一次批次确认。 */
export const CHECKPOINT_AFTER_RELATED_ANSWERS = 6

/** 交互策略（提问频率与合批规则）。 */
export const INTERACTION_POLICY = Object.freeze({
  batch_by_default: true,
  max_questions_per_turn: MAX_QUESTIONS_PER_TURN,
  ask_key_questions_first: true,
  checkpoint_after_related_answers: CHECKPOINT_AFTER_RELATED_ANSWERS,
  deferrable_questions_are_optional: true,
  default_assumption_rule: 'batch / defer 级问题未作答时，采用最符合当前约束的方案继续，并在交付中说明关键假设；'
    + '同一个问题不要反复追问。',
  ask_rule: '一次问完 next_questions 这一组，不要拆成多个来回；'
    + '只有 key 级问题必须在得到答复后才继续。',
})

/**
 * 一个提问条目的分级。
 * @param {Record<string, unknown>} item - 提问条目（形状见 `PHASE_QUESTIONS`）。
 * @returns {string} `key` / `batch` / `defer`；非法或缺省时回退 `batch`。
 */
export function questionTier(item) {
  const value = item?.tier
  return typeof value === 'string' && QUESTION_TIERS.includes(value) ? value : BATCH
}

/**
 * 算出**这一轮该问的那一组问题**（把多个询问压成一次）。
 *
 * 1. 未答复的 key 级问题**一定**进这一组——关键询问不省；
 * 2. 剩余名额按模板顺序补未答复的 batch 级问题（同主题，合并成一次问）；
 * 3. defer 级默认不进组：作者主动提出、或它真的成为阻塞项时才问。
 *
 * 返回的是条目**副本**，调用方改它不会污染模板（对应源实现的 `dict(item)`）。
 * @param {string} phase - 阶段名。
 * @param {Iterable<unknown>} unanswered - 尚未答复的字段名集合。
 * @param {{limit?: number}|number} [options] - 同轮上限；数字形式等价于 `{limit}`。
 *   缺省 `MAX_QUESTIONS_PER_TURN`。
 * @returns {Array<Record<string, unknown>>} 本轮要问的问题组（可能是空数组）。
 */
export function questionBatch(phase, unanswered, options = {}) {
  const limit = typeof options === 'number'
    ? options
    : (options?.limit === undefined || options?.limit === null
      ? MAX_QUESTIONS_PER_TURN
      : options.limit)
  const pending = new Set(Array.from(unanswered ?? [], (item) => String(item)))
  const ordered = (phaseEntry(PHASE_QUESTIONS, phase) ?? []).filter((item) => pending.has(item.field))
  const keys = ordered.filter((item) => questionTier(item) === KEY)
  const batches = ordered.filter((item) => questionTier(item) === BATCH)
  // 只剩 defer 级时不产出问题：它们默认不问，由作者主动提出或真的阻塞时再说。
  return keys.concat(batches.slice(0, Math.max(0, limit - keys.length))).map((item) => ({ ...item }))
}

/** 建库进度文件的 story-bible 相对路径。 */
export const PROGRESS_PATH = '_meta/建库进度.json'
/** 阶段生成记录的目录（story-bible 相对）。 */
export const RECORD_DIR = '_meta/阶段生成记录'

/** `标签：值` 行的解析式（含全角/半角冒号）。 */
const LABEL_LINE = /^\s*(?:[-*]\s*)?(?:#{1,6}\s*)?([^：:\n]{1,40})[：:]\s*(.*)$/
/** 稳定 ID 的形态。 */
const ID_RE = /^(?:SB|WB|CHAR|FAC|LOC|ITEM|ARC|VOL|PROM|MYST)-[A-Z0-9\u4e00-\u9fff]+(?:-[A-Z0-9\u4e00-\u9fff]+)*$/
/** 占位值标记（大小写不敏感的子串匹配）。 */
const PLACEHOLDER = Object.freeze(['待作者确认', '待确认', 'todoo', 'todo', 'tbd', '占位', '<', 'yyyY'])

/**
 * 本阶段生成记录的路径（story-bible 相对）。
 * @param {string} phase - 阶段名。
 * @returns {string} 形如 `_meta/阶段生成记录/P0.json`。
 */
export function phaseRecordPath(phase) {
  return `${RECORD_DIR}/${phase}.json`
}

/**
 * 下一阶段；未知阶段或已是最后阶段时返回 `null`。
 * @param {string} phase - 阶段名。
 * @returns {string|null} 下一阶段名或 `null`。
 */
export function nextPhase(phase) {
  const index = PHASES.indexOf(phase)
  if (index === -1 || index === PHASES.length - 1) return null
  return PHASES[index + 1]
}

/**
 * 递归枚举目录下的文件（只返回文件，不跟随符号链接目录）。
 *
 * Python 用 `Path.rglob("*")`；Node 的 `readdirSync(recursive)` 不跟随符号链接目录，
 * 与 Python 3.13+ 的 `rglob` 默认行为一致。返回路径一律 POSIX 形式（`/` 分隔）。
 * @param {string} directory - 起始目录。
 * @returns {string[]} 相对 `directory` 的 POSIX 相对路径（未排序）。
 */
function walkFiles(directory) {
  const found = []
  const stack = ['']
  while (stack.length > 0) {
    const relative = stack.pop()
    const absolute = relative === '' ? directory : join(directory, relative)
    let entries
    try {
      entries = readdirSync(absolute, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      const child = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) {
        stack.push(child)
      } else if (entry.isFile()) {
        found.push(child)
      }
    }
  }
  return found
}

/**
 * 目录本身是否是目录（等价 `Path.is_dir()`）。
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
 * 路径本身是否是普通文件（等价 `Path.is_file()`）。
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
 * 读文件是否失败于"读不了"（OSError / UnicodeError 的 JS 对应物）。
 *
 * `readSourceText` 对不可读抛带 `code` 的 fs 错误，对非法 UTF-8 抛
 * `ERR_ENCODING_INVALID_ENCODED_DATA`。其余异常照原样上抛（源实现只捕这两类）。
 * @param {unknown} error - 捕获到的异常。
 * @returns {boolean} 是否属于被捕获的两类。
 */
function isReadFailure(error) {
  if (!(error instanceof Error)) return false
  const code = /** @type {{code?: unknown}} */ (error).code
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return true
  if (code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return true
  return error instanceof TypeError
}

/**
 * 列出 story-bible 下的 Markdown 文档（跳过 `_meta`/`_sources`/派生目录，按路径确定性排序）。
 *
 * 排序键为相对 POSIX 路径的小写形式；源实现只按该键排序（同键时保留枚举顺序），
 * 这里补一个原始路径作为次序键以保证跨平台确定性——两者只在"仅大小写不同的同名文件"
 * 上可能不同。
 * @param {string} root - story-bible 目录。
 * @returns {Array<[string, Record<string, any>, string]>} `[绝对路径, frontmatter, 正文]` 三元组。
 */
export function storyBibleDocuments(root) {
  const base = String(root)
  /** @type {Array<[string, Record<string, any>, string]>} */
  const documents = []
  if (!isDir(base)) return documents
  const excluded = new Set(['_meta', '_sources', ...DERIVED_ROOT_PARTS])
  const relatives = walkFiles(base)
    .filter((relative) => relative.endsWith('.md'))
    .sort((left, right) => {
      const a = left.toLowerCase()
      const b = right.toLowerCase()
      if (a !== b) return a < b ? -1 : 1
      return left < right ? -1 : (left > right ? 1 : 0)
    })
  for (const relative of relatives) {
    const first = relative.split('/')[0]
    if (excluded.has(first)) continue
    const path = join(base, relative)
    let text
    try {
      text = readSourceText(path)
    } catch (error) {
      if (isReadFailure(error)) continue
      throw error
    }
    const [metadata, issues] = parseFrontmatter(text)
    documents.push([path, issues.length > 0 || typeof metadata !== 'object' || metadata === null ? {} : metadata, text])
  }
  return documents
}

/**
 * 收集已登记对象的稳定 ID（frontmatter 的 id，回退到可能的文件名）。
 *
 * 只读；结果按 `(casefold, 原名)` 排序。
 * @param {string} root - story-bible 目录。
 * @param {{includeVolumes?: boolean}} [options] - `includeVolumes` 为 `false` 时排除 `VOL-`。
 * @returns {string[]} 去重后的稳定 ID 列表。
 */
export function objectIds(root, options = {}) {
  const includeVolumes = options?.includeVolumes === undefined ? true : options.includeVolumes
  const ids = new Set()
  for (const [, metadata] of storyBibleDocuments(root)) {
    const identifier = metadata.id
    if (typeof identifier !== 'string') continue
    const trimmed = identifier.trim()
    if (!ID_RE.test(trimmed)) continue
    if (!includeVolumes && trimmed.startsWith('VOL-')) continue
    ids.add(trimmed)
  }
  return [...ids].sort(compareCasefold)
}

/**
 * 排序比较器：先按小写（`str.casefold()` 的 JS 近似），再按原串。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 负数/零/正数。
 */
function compareCasefold(left, right) {
  const a = String(left).toLowerCase()
  const b = String(right).toLowerCase()
  if (a !== b) return a < b ? -1 : 1
  const x = String(left)
  const y = String(right)
  if (x === y) return 0
  return x < y ? -1 : 1
}

/**
 * 收集已经写过内容的标签名（`标签：值` 且值非空、非占位）。
 * @param {string} root - story-bible 目录。
 * @returns {Set<string>} 已填写的标签名集合。
 */
export function filledLabels(root) {
  const labels = new Set()
  for (const [, , text] of storyBibleDocuments(root)) {
    for (const line of splitLines(text)) {
      const match = LABEL_LINE.exec(line)
      if (!match) continue
      const name = match[1].trim()
      const value = match[2].trim()
      if (!name || !value) continue
      const lowered = value.toLowerCase()
      if (PLACEHOLDER.some((marker) => lowered.includes(marker.toLowerCase()))) continue
      labels.add(name)
    }
  }
  return labels
}

/**
 * 按 Python `str.splitlines()` 的常用子集断行：`\r\n`、`\r`、`\n` 都算断行，
 * 末尾断行不产出空元素。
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
 * 本阶段退出门槛里还找不到内容的字段。
 * @param {string} root - story-bible 目录。
 * @param {string} phase - 阶段名。
 * @returns {string[]} 缺失的门槛字段（保持 `GATE_FIELDS` 的顺序）。
 */
export function missingGateFields(root, phase) {
  const present = filledLabels(root)
  return (phaseEntry(GATE_FIELDS, phase) ?? []).filter((field) => !present.has(field))
}

/**
 * 本阶段对象槽位的**具体落点**（只读）。
 *
 * 为什么草案/计划要带上它：计划里写"upsert 到 `characters/`"是问题的起点——
 * 作者确认的应该是具体文件。这里把"目标卷 + 类型目录 + 卷目录 + 路径模板"一次算清，
 * 并且由唯一路由函数给出，避免任何一处自己拼路径。
 * @param {string} root - story-bible 目录（保留参数位，与源实现一致；本函数不使用它）。
 * @param {string} phase - 阶段名。
 * @returns {Record<string, any>} 无槽位时返回 `{}`；否则含 `volume`/`slots`/`rule`。
 */
export function phaseObjectRouting(root, phase) {
  const volume = phaseEntry(PHASE_VOLUMES, phase)
  const slots = phaseEntry(PHASE_OBJECT_SLOTS, phase) ?? []
  if (volume === undefined || slots.length === 0) return {}
  const entries = slots.map((slot) => {
    const directory = objectDirectory(slot.type, { scope: 'volume', volume }) ?? null
    return {
      ...slot,
      volume,
      directory,
      path_template: directory ? `${directory}/<对象 ID>.md` : null,
    }
  })
  return {
    volume,
    slots: entries,
    rule: '写入者必须调用 object_path(type, scope, volume, object_id) 计算落点；'
      + '计划与执行器都会核对该结论',
  }
}

/**
 * 本卷角色是否**具备有效对象**（P2 的产物门槛用它，而不是"目录非空"）。
 *
 * 三件事必须同时成立，缺一不可：
 *
 * 1. 卷目录里至少有一张能解析出 frontmatter、且 `type: character` 的对象卡
 *    —— `placeholder.txt`、PNG、随便写个标题的 Markdown 都不是角色对象；
 * 2. 该实体在本卷只有**一个**有效状态对象（冲突由 `identity.roleConflicts` 报）；
 * 3. 如果分卷清单已经建立了 required 集合，required 必须全部就位。
 *
 * 为什么要重解析而不是看目录：目录里有任意文件就算"人物产物已齐"的规则，
 * 会让"人没建、随便放个文件"通过门槛——这正是方案第 2.1 节的实测反例。
 * @param {string} root - story-bible 目录。
 * @param {string} [volume] - 目标卷，缺省 `DEFAULT_VOLUME`。
 * @returns {boolean} 是否具备有效角色对象。
 */
export function volumeCharactersReady(root, volume = DEFAULT_VOLUME) {
  const objects = volumeCharacterObjects(root, volume)
  if (!objects || objects.length === 0) return false
  const report = checkVolumeRoster(root, volume)
  if (report.conflicts.length > 0) return false
  if (report.manifest_present && report.required) {
    return report.missing_required.length === 0
  }
  return true
}

/**
 * 本阶段最小产物里还不满足的路径。
 *
 * 目录型产物的判定分两类：
 *
 * - 登记在 {@link PHASE_OBJECT_DIRECTORY_RULES} 里的目录，必须由**合规对象卡**填充
 *   （P2 的 `characters/volume-01/`）：只判 `is_dir()` 或"有任意文件"都不算数；
 * - 其余目录要求至少有一个文件：bootstrap 会预建 `characters/` 等空目录，
 *   只判 `is_dir()` 会把空目录当成已完成产物。
 * @param {string} root - story-bible 目录。
 * @param {string} phase - 阶段名。
 * @returns {string[]} 缺失产物路径（保持 `PHASE_ARTIFACTS` 的顺序）。
 */
export function missingArtifacts(root, phase) {
  const base = String(root)
  /** @type {Record<string, string>} */
  const rules = {}
  for (const item of phaseEntry(PHASE_OBJECT_DIRECTORY_RULES, phase) ?? []) {
    rules[item.directory] = item.type
  }
  const volume = phaseEntry(PHASE_VOLUMES, phase) ?? DEFAULT_VOLUME
  const missing = []
  for (const relative of phaseEntry(PHASE_ARTIFACTS, phase) ?? []) {
    if (rules[relative]) {
      if (!volumeCharactersReady(base, volume)) missing.push(relative)
      continue
    }
    const target = join(base, relative)
    if (relative.endsWith('/')) {
      if (!isDir(target) || !walkFiles(target).some((child) => isFile(join(target, child)))) {
        missing.push(relative)
      }
    } else if (!isFile(target)) {
      missing.push(relative)
    }
  }
  return missing
}

/**
 * 读建库进度；不可读或结构非法时返回 `{}`（**不抛错**）。
 * @param {string} root - story-bible 目录。
 * @returns {Record<string, any>} 进度对象或空对象。
 */
export function readProgress(root) {
  const path = join(String(root), PROGRESS_PATH)
  let data
  try {
    data = JSON.parse(readSourceText(path))
  } catch (error) {
    if (isReadFailure(error) || error instanceof SyntaxError) return {}
    throw error
  }
  return typeof data === 'object' && data !== null && !Array.isArray(data) ? data : {}
}

/**
 * 把 JS 异常映射成源实现会打印的 Python 异常类名。
 *
 * 只影响 {@link progressProblem} 的可见文案：源实现写的是 `type(exc).__name__`
 * （`OSError` / `UnicodeDecodeError` / `JSONDecodeError`），JS 侧没有同名类，
 * 这里按异常来源做**等价映射**，不改变分支结构。
 * @param {unknown} error - 捕获到的异常。
 * @returns {string} Python 侧的异常类名。
 */
function pythonErrorName(error) {
  const code = error instanceof Error ? /** @type {{code?: unknown}} */ (error).code : undefined
  if (code === 'ERR_ENCODING_INVALID_ENCODED_DATA') return 'UnicodeDecodeError'
  if (error instanceof SyntaxError) return 'JSONDecodeError'
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code)) return 'OSError'
  if (error instanceof Error && error.name) return error.name
  return 'Exception'
}

/**
 * 进度文件是否可用于路由；返回 `null` 表示可用。
 *
 * 必须把「文件不存在」「JSON 坏了」「结构不对」三种情况分开报出来：
 * 早先的实现只检查 `is_file()`，于是**损坏的进度文件会被当成有效状态**——
 * 阶段状态一律回落成 `locked`，却又不产生任何阻塞理由，计划照样报 `can_advance=true`。
 * @param {string} root - story-bible 目录。
 * @returns {string|null} 阻塞原因文案；可用时 `null`。
 */
export function progressProblem(root) {
  const path = join(String(root), PROGRESS_PATH)
  if (!isFile(path)) {
    return `缺少进度文件：${PROGRESS_PATH}（先确认并执行 bootstrap 计划）`
  }
  let data
  try {
    const raw = readSourceText(path)
    data = JSON.parse(raw)
  } catch (error) {
    // 源实现只捕 OSError / UnicodeError / JSONDecodeError；其余异常照原样上抛。
    if (!isReadFailure(error) && !(error instanceof SyntaxError)) throw error
    return `进度文件无法解析：${PROGRESS_PATH}（${pythonErrorName(error)}）；请先修复或重新初始化，不要凭猜测推进`
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return `进度文件结构非法：${PROGRESS_PATH}（顶层必须是对象）`
  }
  const phases = data.phases
  if (typeof phases !== 'object' || phases === null || Array.isArray(phases)) {
    return `进度文件结构非法：${PROGRESS_PATH}（缺少 phases 对象）`
  }
  return null
}

/**
 * 某阶段的当前状态；非法或缺省一律回落 `locked`。
 * @param {Record<string, any>} progress - 进度对象。
 * @param {string} phase - 阶段名。
 * @returns {string} `PHASE_STATUSES` 中的一个。
 */
export function phaseStatus(progress, phase) {
  const phases = progress?.phases
  const entry = (typeof phases === 'object' && phases !== null) ? phases[phase] : undefined
  const status = (typeof entry === 'object' && entry !== null) ? entry.status : undefined
  return typeof status === 'string' && PHASE_STATUSES.includes(status) ? status : 'locked'
}

/**
 * 已完成的阶段列表（按 `PHASES` 顺序）。
 * @param {Record<string, any>} progress - 进度对象。
 * @returns {string[]} 状态为 `complete` 的阶段。
 */
export function completedPhases(progress) {
  return PHASES.filter((phase) => phaseStatus(progress, phase) === 'complete')
}

/**
 * 本阶段只读输入清单（**相对项目根**，确定性排序）。
 *
 * 路径统一带 `<story-bible 目录名>/` 前缀，与 `write_set` 同源——同一个变更计划里
 * 两个清单必须能按同一个根解析，否则执行方会把读集当成相对项目根的路径去找。
 *
 * `_meta/templates/` 是随库分发的样板，不算本阶段输入，排除掉以免读集被样板撑满。
 * @param {string} root - story-bible 目录。
 * @param {string} phase - 阶段名。
 * @returns {string[]} 相对项目根的输入路径清单。
 */
export function readSetFor(root, phase) {
  const base = String(root)
  const prefix = `${baseName(base)}/`
  const entries = []
  for (const directory of phaseEntry(PHASE_READ_DIRS, phase) ?? []) {
    const target = join(base, directory)
    if (!isDir(target)) continue
    const relatives = walkFiles(target)
      .sort((left, right) => {
        const a = left.toLowerCase()
        const b = right.toLowerCase()
        if (a !== b) return a < b ? -1 : 1
        return left < right ? -1 : (left > right ? 1 : 0)
      })
    for (const relative of relatives) {
      // 清单条目相对**项目根**：`<story-bible 目录名>/<读目录>/<文件>`；
      // 排除判定用的是相对 story-bible 的前两段（源实现 `relative.parts[:2]`）。
      const baseRelative = `${directory}/${relative}`
      const parts = baseRelative.split('/')
      if (parts[0] === '_meta' && parts[1] === 'templates') continue
      entries.push(prefix + baseRelative)
    }
  }
  const progress = join(base, PROGRESS_PATH)
  if (isFile(progress)) entries.push(prefix + PROGRESS_PATH)
  return [...new Set(entries)].sort(compareCasefold)
}

/**
 * 取路径的目录名（等价 `Path.name`，**不**做任何规范化）。
 *
 * 与 `node:path.basename` 的差别：Python 的 `Path("a/").name` 是 `a`，而
 * `basename("a/")` 是 `""`。本模块的 `root` 总是真实目录，因此按 Python 口径实现。
 * @param {string} value - 路径。
 * @returns {string} 目录名（可能是空串）。
 */
function baseName(value) {
  const normalised = String(value).replace(/[\\/]+$/, '')
  const parts = normalised.split(/[\\/]/)
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

/**
 * 一个输入条目的内容指纹：`{path, sha256, state}`。
 *
 * `state` 取值与含义（**不把读取失败静默当成空正文**）：
 *
 * - `"file"`：正常读取，`sha256` 是文件字节的 SHA-256；
 * - `"missing"`：文件不存在（路径仍然进指纹——"来源被删掉"本身就是一次漂移）；
 * - `"unreadable"`：文件存在但读不了（权限/占用/非法字节）；
 * - `"no-root"`：调用方没给项目根，无法定位内容（保持旧行为，只按路径参与摘要）。
 *
 * 为什么要有 `unreadable` 而不是只给个空串：把两种失败都折叠成"没内容"，
 * 会让"来源变得不可读"与"来源被清空"在摘要上完全一样，进而让作者基于旧正文
 * 做出的确认继续有效。
 * @param {string|null|undefined} root - 项目根；`null`/`undefined` 时返回 `no-root`。
 * @param {string} relative - 相对项目根的路径。
 * @returns {{path: string, sha256: string, state: string}} 指纹对象。
 */
export function pathFingerprint(root, relative) {
  const item = { path: String(relative), sha256: '', state: 'no-root' }
  if (root === null || root === undefined) return item
  const normalised = String(relative).replace(/\\/g, '/')
  const candidate = isAbsolutePath(normalised) ? normalised : join(String(root), normalised)
  try {
    if (!isFile(candidate)) return { ...item, state: 'missing' }
    return { ...item, sha256: sha256FileSync(candidate), state: 'file' }
  } catch (error) {
    if (error instanceof Error) return { ...item, state: 'unreadable' }
    throw error
  }
}

/**
 * 是否绝对路径（复刻 `pathlib.PurePath.is_absolute()` 的 Windows 口径）。
 *
 * 与 `node:path.isAbsolute` 的差别：Windows 下 `/foo` 在 pathlib 里**不是**绝对路径
 * （没有盘符），而 `path.isAbsolute` 认为是。这里按 pathlib 口径判定，
 * 与源实现保持一致。
 * @param {string} value - 候选路径。
 * @returns {boolean} 是否绝对路径。
 */
function isAbsolutePath(value) {
  if (/^[A-Za-z]:[\\/]/.test(value)) return true
  if (/^[\\/]{2}[^\\/]/.test(value)) return true
  return false
}

/**
 * 把输入清单变成**稳定排序**的内容指纹列表（相对路径 + sha256 + 状态）。
 * @param {string|null|undefined} root - 项目根。
 * @param {Iterable<unknown>} entries - 输入清单。
 * @returns {Array<{path: string, sha256: string, state: string}>} 指纹列表。
 */
export function fingerprintInputs(root, entries) {
  return [...new Set(Array.from(entries ?? [], (item) => String(item)))]
    .sort(compareCasefold)
    .map((item) => pathFingerprint(root, item))
}

/**
 * 输入摘要的版本。`2` 起摘要覆盖输入**正文**；`1` 只覆盖阶段名与路径。
 * 新旧摘要不可互换确认：旧草案必须重新生成，不能静默沿用。
 */
export const INPUT_DIGEST_VERSION = 2

/**
 * 把来源路径规范化成项目根内的安全相对路径；越界/绝对/重解析点逃逸返回 `null`。
 * @param {string} projectRoot - 项目根。
 * @param {unknown} relative - 候选相对路径。
 * @returns {string|null} 规范化后的相对路径，或 `null`。
 */
function safeRelative(projectRoot, relative) {
  if (typeof relative !== 'string' || relative.trim() === '') return null
  const normalised = relative.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '')
  if (isAbsolutePath(normalised)) return null
  if (normalised.split('/').includes('..')) return null
  const root = String(projectRoot)
  try {
    if (hasReparseComponent(join(root, normalised), root)) return null
  } catch (error) {
    if (isReadFailure(error) || error instanceof RangeError) return null
    return null
  }
  return normalised
}

/**
 * 一次共同的"来源快照"：版本 + 选择规则 + 排序后的路径集合与逐文件指纹。
 *
 * 为什么要有它：只按"旧清单里已有路径"核对，**新增来源**永远检测不出来——新文件
 * 不在清单里，就没有任何条目会失配。快照必须同时携带**路径集合**，核对时先比较
 * 集合（新增/删除/重命名），再比较每个文件的存在性与内容。
 *
 * 快照只生成一次，`input_digest` 从同一份快照计算，避免分别读两遍文件得到
 * 两个时间点的摘要与指纹。
 *
 * `selector` 记录"这份清单是怎么枚举出来的"（阶段 / 子阶段 / 粒度 / 单元号等），
 * 确认旧 packet 时按**同一规则**重新枚举，而不是拿旧清单当唯一依据。
 * @param {string} projectRoot - 项目根。
 * @param {Iterable<unknown>} entries - 输入清单（相对项目根）。
 * @param {{selector?: Record<string, any>|null}} [options] - 选择规则。
 * @returns {{version: number, selector: Record<string, any>, fingerprints: Array<Record<string, string>>, paths: string[]}} 快照。
 */
export function sourceSnapshot(projectRoot, entries, options = {}) {
  const root = String(projectRoot)
  const fingerprints = fingerprintInputs(root, entries)
  return {
    version: INPUT_DIGEST_VERSION,
    selector: structuredCloneJson(options?.selector ?? {}),
    fingerprints,
    paths: fingerprints.map((item) => item.path),
  }
}

/**
 * 深拷贝一个 JSON 形状的值（等价 `copy.deepcopy(dict(selector or {}))`）。
 * @param {unknown} value - 待拷贝值。
 * @returns {any} 深拷贝结果。
 */
function structuredCloneJson(value) {
  if (value === null || typeof value !== 'object') return value
  return JSON.parse(JSON.stringify(value))
}

/**
 * 从快照里取出 `{path, sha256, state}` 清单（新旧两种形态都接受）。
 *
 * - 新形态：`{"version":…, "selector":…, "paths":[…], "fingerprints":[…] }`；
 * - 过渡形态：裸的 `[{"path":…, "sha256":…, "state":…}, …]` 清单。
 * @param {unknown} snapshot - 快照或裸清单。
 * @returns {Array<Record<string, string>>} 指纹条目副本；形状不符时返回 `[]`。
 */
export function snapshotEntries(snapshot) {
  if (isMapping(snapshot)) {
    const items = snapshot.fingerprints
    if (Array.isArray(items)) return items.filter(isMapping).map((item) => ({ ...item }))
    return []
  }
  if (Array.isArray(snapshot)) return snapshot.filter(isMapping).map((item) => ({ ...item }))
  return []
}

/**
 * 快照里的选择规则；没有时返回 `{}`。
 * @param {unknown} snapshot - 快照。
 * @returns {Record<string, any>} 选择规则副本。
 */
export function snapshotSelector(snapshot) {
  if (isMapping(snapshot) && isMapping(snapshot.selector)) return { ...snapshot.selector }
  return {}
}

/**
 * 快照声明的版本号；缺失或非整数时返回 `null`。
 * @param {unknown} snapshot - 快照。
 * @returns {number|null} 版本号。
 */
export function snapshotVersion(snapshot) {
  if (isMapping(snapshot)) {
    const version = snapshot.version
    if (typeof version === 'number' && Number.isInteger(version)) return version
  }
  return null
}

/**
 * 判定一个值是否是映射（Python 的 `Mapping` 在 JSON 语境下的等价物）。
 * @param {unknown} value - 候选值。
 * @returns {boolean} 是否是"对象且非数组且非 null"。
 */
function isMapping(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 从**同一份快照**计算输入摘要（阶段名 + 选择规则 + 路径与内容指纹）。
 *
 * 序列化口径照抄源实现：`json.dumps(payload, ensure_ascii=False, sort_keys=True)`
 * ——即 Python 的**默认分隔符** `", "` / `": "`，不是紧凑形式。
 * @param {Record<string, any>} snapshot - 快照。
 * @param {string} phase - 阶段名（P0–P5，或 P6 的子阶段名）。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function snapshotDigest(snapshot, phase) {
  const payload = {
    phase,
    version: snapshot?.version,
    selector: snapshot?.selector || {},
    fingerprints: snapshotEntries(snapshot),
  }
  return sha256Text(jsonDumps(payload, { sortKeys: true }))
}

/**
 * 输入摘要：阶段名 + 条目路径 + 条目**内容指纹**，确定性排序后取 sha256。
 *
 * 为什么必须含内容：`P0–P5` 的作者确认是以"本次读到了什么"为依据的。旧实现
 * 只哈希阶段名与排序后的**路径**，于是同一个文件在确认后又改了正文（路径、ID、
 * 门槛字段都存在）时摘要完全不变，旧确认照样通过——实测
 * `input_digest_equal = true`、`old_confirmation_accepted = pending`。
 * 确认门保护的应该是"审阅时的输入正文"，不是"文件名清单"。
 *
 * `snapshot` 给了就**从它计算**，不再重新枚举/重读文件：同一份草案的摘要与指纹
 * 必须来自同一个时间点，否则两次读盘之间文件被改动就会出现"摘要与指纹互相矛盾"。
 *
 * 不传 `root` 时保持旧行为（只按路径），旧调用方与旧断言不受影响。
 * @param {Iterable<unknown>} entries - 输入清单。
 * @param {string} phase - 阶段名。
 * @param {{root?: string|null, snapshot?: Record<string, any>|null}} [options] - `root` / `snapshot`。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function digestInputs(entries, phase, options = {}) {
  const snapshot = options?.snapshot
  if (snapshot !== null && snapshot !== undefined) return snapshotDigest(snapshot, phase)
  const root = options?.root
  if (root === null || root === undefined) {
    const payload = {
      version: 1,
      phase,
      entries: [...new Set(Array.from(entries ?? [], (item) => String(item)))].sort(compareCasefold),
    }
    return sha256Text(jsonDumps(payload, { sortKeys: true }))
  }
  return snapshotDigest(sourceSnapshot(String(root), entries), phase)
}

/**
 * 构造一条失配记录。
 * @param {Record<string, any>} expected - 审阅时的条目。
 * @param {Record<string, any>} current - 当前条目。
 * @param {string} reason - 中文原因（逐字照抄源实现）。
 * @returns {{path: string, expected: string, actual: string, reason: string}} 失配记录。
 */
function mismatch(expected, current, reason) {
  return {
    path: String(current?.path || expected?.path || ''),
    expected: String(expected?.sha256 || expected?.state || ''),
    actual: String(current?.sha256 || current?.state || ''),
    reason,
  }
}

/**
 * 比较单个来源；一致返回 `null`，否则给出统一的 `{path, expected, actual, reason}`。
 * @param {Record<string, any>} expected - 审阅时的条目。
 * @param {Record<string, any>} current - 当前条目。
 * @returns {{path: string, expected: string, actual: string, reason: string}|null} 失配或 `null`。
 */
function compareOne(expected, current) {
  if (shallowEqual(expected, current)) return null
  if (current?.state === 'missing') return mismatch(expected, current, '来源在审阅之后被删除')
  if (current?.state === 'unreadable') return mismatch(expected, current, '来源在审阅之后变得不可读')
  if (expected?.state === 'missing') return mismatch(expected, current, '来源在审阅之后被创建')
  if (expected?.state === 'unreadable') return mismatch(expected, current, '来源在审阅时不可读，现在可读')
  if (String(expected?.sha256 || '') !== String(current?.sha256 || '')) {
    return mismatch(expected, current, '来源正文在审阅之后被修改')
  }
  return mismatch(expected, current, '来源状态在审阅之后发生变化')
}

/**
 * Python `==` 在"两个 JSON 对象"上的等价比较（键序无关，缺失键视为不存在）。
 * @param {unknown} left - 左值。
 * @param {unknown} right - 右值。
 * @returns {boolean} 是否相等。
 */
function shallowEqual(left, right) {
  if (left === right) return true
  if (!isMapping(left) || !isMapping(right)) return false
  const keysLeft = Object.keys(left)
  const keysRight = Object.keys(right)
  if (keysLeft.length !== keysRight.length) return false
  return keysLeft.every((key) => left[key] === right[key])
}

/**
 * 核对一份来源快照；返回失配清单（空表示没有漂移）。
 *
 * 与只遍历旧清单的做法相比多做一件事：**先比较路径集合**。审阅之后新增的来源
 * 不在旧清单里，只查旧条目永远发现不了；删除与重命名同样要报出来。
 *
 * 路径集合比较**必须**在"旧清单为空"时照常执行：旧清单为空恰恰是最需要它的情形
 * ——按旧清单核对时，任何一条当前来源都不在清单里，循环一遍什么也发现不了，等于
 * 把"审阅时一条来源都没读到、之后库里长出了一堆文件"判成"没有漂移"。因此这里
 * 不再对空指纹清单提前返回；只有 `reselect` 为假或快照不带选择规则（无法重新枚举）
 * 时才退化为"只核旧清单"。
 * @param {unknown} snapshot - 快照或裸清单。
 * @param {string|null|undefined} projectRoot - 项目根；`null` 时返回 `[]`。
 * @param {{reselect?: boolean}} [options] - `reselect` 缺省 `true`。
 * @returns {Array<Record<string, string>>} 失配清单。
 */
export function verifySnapshot(snapshot, projectRoot, options = {}) {
  if (projectRoot === null || projectRoot === undefined) return []
  const reselect = options?.reselect === undefined ? true : options.reselect
  const root = String(projectRoot)
  const entries = snapshotEntries(snapshot)

  const mismatches = []
  const selector = snapshotSelector(snapshot)
  if (reselect && Object.keys(selector).length > 0) {
    const currentPaths = reselectSourcePaths(root, selector)
    if (currentPaths !== null) {
      const expectedSet = new Set(entries.map((item) => String(item.path)))
      const currentSet = new Set(currentPaths)
      const added = [...currentSet].filter((value) => !expectedSet.has(value)).sort(compareCasefold)
      for (const relative of added) {
        mismatches.push({
          path: relative,
          expected: '',
          actual: 'new',
          reason: '来源在审阅之后被新增（不在已审阅的来源清单里）',
        })
      }
      const removed = [...expectedSet].filter((value) => !currentSet.has(value)).sort(compareCasefold)
      for (const relative of removed) {
        mismatches.push({
          path: relative,
          expected: 'tracked',
          actual: 'absent',
          reason: '来源在审阅之后从来源范围内消失（被删除或重命名）',
        })
      }
    }
  }
  for (const expected of entries) {
    const relative = safeRelative(root, expected.path)
    if (relative === null) {
      mismatches.push({
        path: String(expected.path || ''),
        expected: 'safe-relative',
        actual: 'unsafe',
        reason: '来源路径越界或经由重解析点逃逸，不能按它核对',
      })
      continue
    }
    const item = compareOne(expected, pathFingerprint(root, relative))
    if (item !== null) mismatches.push(item)
  }
  return mismatches
}

/**
 * 按当前正文核对一份指纹清单或快照；返回失配项（空表示没有漂移）。
 *
 * 兼容入口：接受新快照结构，也接受裸的 `[{"path","sha256","state"}, …]` 清单。
 * @param {unknown} fingerprints - 快照或裸指纹清单。
 * @param {string|null|undefined} root - 项目根。
 * @returns {Array<Record<string, string>>} 失配清单。
 */
export function verifyFingerprints(fingerprints, root) {
  if (root === null || root === undefined) return []
  if (isMapping(fingerprints)) return verifySnapshot(fingerprints, root)
  if (Array.isArray(fingerprints)) {
    return verifySnapshot(
      { version: INPUT_DIGEST_VERSION, selector: {}, fingerprints },
      root,
      { reselect: false },
    )
  }
  return []
}

/**
 * 按选择规则重新枚举来源路径；无法识别该规则时返回 `null`（调用方退化处理）。
 *
 * `selector` 里的路径都相对**项目根**（与 `write_set` 同源），而 story-bible
 * 目录名由选择规则自己声明，因此迁移过的自定义目录名同样成立。
 * @param {string} projectRoot - 项目根。
 * @param {Record<string, any>} selector - 选择规则。
 * @returns {string[]|null} 相对项目根的来源路径清单，或 `null`。
 */
export function reselectSourcePaths(projectRoot, selector) {
  const root = String(projectRoot)
  const kind = String(selector?.kind || '')
  const storyBibleDir = String(selector?.story_bible_dir || '')
  if (!storyBibleDir) return null
  const storyBible = join(root, storyBibleDir)
  if (!isDir(storyBible)) return null
  try {
    if (kind === 'phase') {
      const phase = String(selector?.phase || '')
      if (!PHASES.includes(phase)) return null
      return readSetFor(storyBible, phase)
    }
    if (kind === 'p6') return reselectP6Paths(storyBible, selector)
  } catch (error) {
    if (error instanceof Error) return null
    throw error
  }
  return null
}

/**
 * 跨模块依赖，**仅供测试注入**。
 *
 * 源实现在函数体内惰性 import `._draft_parts`；本模块用 `node:module` 的同步加载器
 * 在首次使用时解析并记忆化（静态 import 会与 `draft-parts/draft-parts.js` 形成环）。
 * 生产环境保持 `null`；测试可以注入替身。
 * @type {{p6SourcePaths: ((root: string, volume: string, subphase: string, granularity: string, unitNumber: number|undefined) => string[])|null}}
 */
export const dependencies = {
  p6SourcePaths: null,
}

/** 惰性同步加载器，供尚未在同一批次落盘的兄弟模块使用。 */
const requireFromHere = createRequire(import.meta.url)

/** `./draft-parts/index.js` 的模块命名空间（首次使用时加载并记忆化）。 */
let draftPartsLayer

/**
 * 取 P6 的来源枚举入口（记忆化）。
 *
 * `_draft_parts/__init__.py` 会把包内名字转发到包层，源实现因此能按 `_p6_source_paths`
 * 取到；JS 侧的对应物是同目录的 `./draft-parts/index.js`，它显式转发 `p6SourcePaths`
 * （与 `chapterBatchAnswers` / `packetDigest` 同一先例）。
 *
 * **取不到时返回 `null` 是防御分支，不是正常路径**：`null` 会让
 * {@link reselectP6Paths} 退化，{@link verifySnapshot} 随之跳过路径集合比较——P6 确认
 * 当刻就检测不出"审阅之后新增的来源"。测试可经 {@link dependencies} 注入等价实现。
 *
 * 相对路径必须是 `./draft-parts/index.js`：本文件与 `draft-parts/` 同在 `story-bible/`
 * 下，写成 `../draft-parts/` 会指到不存在的 `src/draft-parts/`，`require` 抛
 * `MODULE_NOT_FOUND` 被下面吞掉，于是**生产环境恒 `null`**（实测）。
 * @returns {Function|null} 来源枚举函数，或 `null`。
 */
function p6SourcePathsExport() {
  if (typeof dependencies.p6SourcePaths === 'function') return dependencies.p6SourcePaths
  if (draftPartsLayer === undefined) {
    try {
      draftPartsLayer = requireFromHere('./draft-parts/index.js')
    } catch {
      draftPartsLayer = null
    }
  }
  for (const name of ['p6SourcePaths', '_p6_source_paths']) {
    const value = draftPartsLayer?.[name]
    if (typeof value === 'function') return value
  }
  return null
}

/**
 * P6 的来源范围重新枚举。
 *
 * 实现放在 `_draft_parts`（卷纲模块持有 P6 的选择规则）。这里做**局部解析**：
 * `p-phases` 是 P0–P5 的契约模块，不应在导入期依赖卷纲实现；
 * 拿不到实现时返回 `null`，调用方退化为"只核旧清单"而不是误报。
 * @param {string} storyBible - story-bible 目录。
 * @param {Record<string, any>} selector - 选择规则。
 * @returns {string[]|null} 相对项目根的来源路径清单，或 `null`。
 */
function reselectP6Paths(storyBible, selector) {
  const enumerate = p6SourcePathsExport()
  if (enumerate === null) return null
  try {
    const volume = String(selector?.volume || 'volume-01')
    const subphase = String(selector?.subphase || '')
    const granularity = String(selector?.granularity || 'unit')
    const rawUnit = selector?.unit_number
    const unit = typeof rawUnit === 'number' && Number.isInteger(rawUnit) ? rawUnit : undefined
    // 走 P6 自己的**唯一**枚举入口（路径相对项目根），不要在这里重写拼接规则。
    return [...new Set(enumerate(storyBible, volume, subphase, granularity, unit))].sort(compareCasefold)
  } catch (error) {
    if (error instanceof Error) return null
    throw error
  }
}

/**
 * 本阶段仍为 `locked`、但前置阶段已 `complete` 时给出的解锁指引。
 *
 * 解锁动作由上一阶段确认后的 `update-progress` 变更项完成（其中带
 * `unlock_phase`）。若作者/代理漏了那一步，这里要明确指出下一步做什么，
 * 而不是只报一句"被阻塞"。
 * @param {Record<string, any>} progress - 进度对象。
 * @param {string} phase - 阶段名。
 * @returns {string|null} 解锁指引文案；不需要解锁时 `null`。
 */
export function unlockBlocker(progress, phase) {
  if (phaseStatus(progress, phase) !== 'locked') return null
  const entry = phaseEntry(PHASE_ENTRY, phase)
  if (entry === null || entry === undefined || phaseStatus(progress, entry) !== 'complete') return null
  return `${phase} 尚未解锁：请先应用上一阶段 ${entry} 的 update-progress 变更项（内含 unlock_phase=${phase}）`
}

/** 本模块的公开名字（对应源 `__all__`）。 */
export const __ALL__ = Object.freeze([
  'GATE_FIELDS', 'PHASES', 'PHASE_ARTIFACTS', 'PHASE_CORE_QUESTION', 'PHASE_ENTRY',
  'PHASE_OBJECT_DIRECTORY_RULES', 'PHASE_OBJECT_SLOTS', 'PHASE_QUESTIONS', 'PHASE_READ_DIRS',
  'PHASE_STATUSES', 'PHASE_TARGET', 'PHASE_TITLES', 'PHASE_VOLUMES', 'DEFAULT_VOLUME',
  'PROGRESS_PATH', 'RECORD_DIR',
  'completedPhases', 'digestInputs', 'filledLabels', 'fingerprintInputs',
  'INPUT_DIGEST_VERSION', 'missingArtifacts',
  'missingGateFields', 'nextPhase', 'objectIds', 'pathFingerprint',
  'phaseObjectRouting', 'phaseRecordPath', 'volumeCharactersReady',
  'phaseStatus', 'progressProblem', 'readProgress', 'readSetFor',
  'reselectSourcePaths', 'snapshotDigest', 'snapshotEntries', 'snapshotSelector',
  'snapshotVersion', 'sourceSnapshot',
  'storyBibleDocuments', 'unlockBlocker', 'verifyFingerprints', 'verifySnapshot',
  'QUESTION_TIERS', 'KEY', 'BATCH', 'DEFER', 'MAX_QUESTIONS_PER_TURN',
  'CHECKPOINT_AFTER_RELATED_ANSWERS', 'INTERACTION_POLICY', 'questionTier', 'questionBatch',
])