/**
 * Retrieval benchmark 工具（A1 前置评估，不引入 embedding）。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/retrieval_eval.py`。
 *
 * 用法：
 *     python runtime/retrieval_eval.py <novel-root> --queries queries.jsonl --top-k 5 [--json]
 *
 * queries.jsonl 每行一个 JSON 对象：
 *     {"query": "苏璃是从什么时候开始怀疑林夜的",
 *      "expected_ids": ["D-61-90", "THREAD-LINYE-IDENTITY"],
 *      "note": "可选：为什么期望命中这些"}
 *
 * 评估口径：
 * - 对每条 query 用当前默认检索器（BM25Retriever）取 top_k；
 * - Recall@k = |命中 ∩ 期望| / |期望|（若 expected_ids 为空则跳过该条不计分）；
 * - 汇总输出：样本数、平均 Recall@k、命中率（至少命中一个的比例）、逐条明细。
 *
 * 用同一份 queries 与同一 novel 语料跑即可得到基线；当 BM25 出现
 * "Recall@k 不足 / 同义召回差 / 抽象关系召回差"时，再考虑换 vector retriever
 * （通过 make_retriever 替换，本工具与 compiler 无需改动）。
 *
 * 跨批次协作者：`retrieval.make_retriever`。本模块按 `runtime/commit.js` 的既有约定，
 * 用 `createRequire` 惰性解析同目录 `./retrieval.js`，并导出 `dependencies` 注入点
 * （键 `makeRetriever`），使测试可以注入替身而不依赖其它批次的落盘时序。
 *
 * @module runtime/retrieval-eval
 */

import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { errorMessage, jsonDumps } from '../lib/dsh.js'
import { configureUtf8Stdio } from './cli-io.js'

/** `make_retriever`（`retrieval.js`，F 批次）的相对 specifier。 */
export const RETRIEVAL_SPECIFIER = './retrieval.js'

/** 跨批次协作者缺失时的稳定诊断码。 */
export const RETRIEVAL_EVAL_DEPENDENCY_MISSING = 'RETRIEVAL_EVAL_DEPENDENCY_MISSING'

/**
 * 跨批次协作者无法加载时的**大声失败**（无 Python 对应物，见 `compiler-eval.js` 的同名类）。
 *
 * @extends Error
 */
export class RetrievalEvalDependencyError extends Error {
  /**
   * @param {string} code - 稳定诊断码。
   * @param {string} reason - 中文原因。
   * @param {object} [details] - 结构化上下文。
   */
  constructor(code, reason, details = {}) {
    super(`${code}: ${reason}`)
    this.name = 'RetrievalEvalDependencyError'
    this.code = code
    this.details = details
  }
}

const require = createRequire(import.meta.url)

/**
 * 跨批次协作者注入点。
 *
 * 键 `makeRetriever` 是 `retrieval.js` 的 `make_retriever`（`(root) => {retrieve(queries, top_k)}`）。
 * 生产运行时保持 `null`（由惰性加载解析）；测试可临时替换为替身，替换后请复原。
 *
 * @type {{makeRetriever: Function|null}}
 */
export const dependencies = {
  makeRetriever: null,
}

/** 已加载的跨批次模块（按 specifier 记忆化）。 @type {Map<string, Record<string, unknown>>} */
const lazyModules = new Map()

/**
 * 取 `make_retriever`（先看注入点，再惰性加载同目录模块）。
 * @returns {Function} `(root) => Retriever`。
 * @throws {RetrievalEvalDependencyError} 两条路径都取不到时。
 */
function makeRetrieverAndDie() {
  const injected = dependencies.makeRetriever
  if (typeof injected === 'function') return injected
  let loaded = lazyModules.get(RETRIEVAL_SPECIFIER)
  if (loaded === undefined) {
    try {
      loaded = require(RETRIEVAL_SPECIFIER)
    } catch (error) {
      throw new RetrievalEvalDependencyError(
        RETRIEVAL_EVAL_DEPENDENCY_MISSING,
        `依赖模块无法加载：${RETRIEVAL_SPECIFIER}：${errorMessage(error)}`,
        { specifier: RETRIEVAL_SPECIFIER, cause: error },
      )
    }
    lazyModules.set(RETRIEVAL_SPECIFIER, loaded)
  }
  // 命名注意：`retrieval.js`（F 批次）导出的是 camelCase `makeRetriever`，不是
  // Python 名 `make_retriever`；两个名字都接受，优先 camelCase。
  const candidate = loaded.makeRetriever ?? loaded.make_retriever
  if (typeof candidate !== 'function') {
    throw new RetrievalEvalDependencyError(
      RETRIEVAL_EVAL_DEPENDENCY_MISSING,
      `依赖模块缺少 make_retriever：${RETRIEVAL_SPECIFIER}`,
      { specifier: RETRIEVAL_SPECIFIER },
    )
  }
  return candidate
}

/**
 * `isinstance(value, dict)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 可当作映射时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Python 真值语义的等价判定。
 *
 * **必须显式排除空串**：Python 里 `'   '` 为真、`''` 为假，而 JS 里两者都为真。
 * `load_queries` 的 `if not entry.get("query")` 与 `entry["query"]` 的空串判定都依赖
 * 这一点，否则空 query 会被放行（源实现会拒绝）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} Python 视角下为"真"时返回 true。
 */
function pyTruthy(value) {
  if (value === null || value === undefined) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0 && !Number.isNaN(value)
  if (typeof value === 'boolean') return value
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * 读取文本并按 `utf-8-sig` 剥掉 BOM。
 * @param {string} path - 文件路径。
 * @returns {string} 文件内容（无前导 BOM）。
 */
function readTextSig(path) {
  const text = readFileSync(path, 'utf8')
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 按 `\n` / `\r` / `\r\n` 断行（等价 Python `str.splitlines()` 的常见形态）。
 * @param {string} text - 文本。
 * @returns {string[]} 行数组（不含行尾符）。
 */
function splitLines(text) {
  return text.split(/\r\n|\r|\n/u)
}

/**
 * 解析 queries JSONL 文件。
 *
 * 空行与 `#` 开头的行被跳过；每行必须是带非空 `query` 的对象，否则抛错。
 *
 * @param {string} path - JSONL 文件路径。
 * @returns {Array<Record<string, unknown>>} 查询条目（保序、保原字段）。
 * @throws {Error} 某行不是带非空 `query` 的对象时，message 为
 *   `<path>:<行号> 必须是带非空 query 的对象`（行号从 1 起，含被跳过的行）。
 * @throws {SyntaxError} 某行不是合法 JSON。
 */
export function loadQueries(path) {
  /** @type {Array<Record<string, unknown>>} */
  const entries = []
  const lines = splitLines(readTextSig(String(path)))
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    if (line === '' || line.startsWith('#')) continue
    const entry = JSON.parse(line)
    if (!isMapping(entry) || !pyTruthy(entry.query)) {
      throw new Error(`${path}:${index + 1} 必须是带非空 query 的对象`)
    }
    entries.push(entry)
  }
  return entries
}

/** 源实现的 camelCase 别名。 */
export const load_queries = loadQueries

/**
 * 对查询集跑一次 benchmark。
 *
 * 逐条口径（照抄源实现）：
 * - `expected` = `expected_ids` 里的真值项；为空 → 该条 `recall: null`、`note` 取
 *   `entry.note` 或 `无期望命中，跳过计分`、不计分；
 * - `relevant` = `relevant_ids`，缺失时回退 `expected_ids`（用于"无关上下文比例"）；
 * - `forbidden` 非空才计入 `pov_leak_rate` 的分母，命中任意 forbidden 才算泄漏；
 * - `provenance_completeness` 的分母是**全部命中项**（含未计分 query 的命中）；
 * - 取整一律 `round(x, 4)`，`None` 表示"分母为 0"。
 *
 * @param {string} root - 项目根（含 `memory/` 情节层语料）。
 * @param {string} queriesFile - queries JSONL 文件。
 * @param {{topK?: number, makeRetriever?: Function}} [options] - `topK` 缺省 5。
 * @returns {Record<string, unknown>} 报告对象（键顺序与源实现一致）。
 * @throws {Error} 见 {@link loadQueries}。
 */
export function runBenchmark(root, queriesFile, options = {}) {
  const topK = options.topK === undefined ? 5 : options.topK
  const makeRetriever = options.makeRetriever ?? makeRetrieverAndDie()
  const queries = loadQueries(queriesFile)
  const retriever = makeRetriever(root, 'bm25')
  /** @type {Array<Record<string, unknown>>} */
  const details = []
  let scored = 0
  let totalRecall = 0.0
  let hitAny = 0
  let canonRecallSum = 0.0
  let canonRecallCount = 0
  let foreshadowRecallSum = 0.0
  let foreshadowRecallCount = 0
  let totalHits = 0
  let irrelevantHits = 0
  let provenanceHits = 0
  let leakQueries = 0
  let leakQueryCount = 0

  for (let index = 0; index < queries.length; index += 1) {
    const entry = queries[index]
    const expected = new Set(
      (Array.isArray(entry.expected_ids) ? entry.expected_ids : []).filter((item) => item).map((item) => String(item)),
    )
    const hits = retriever.retrieve([entry.query], topK)
    const hitIds = new Set(hits.map((item) => item.id))
    totalHits += hits.length
    provenanceHits += hits.filter((item) => String(item.evidence === undefined ? '' : item.evidence).trim() !== '').length
    const relevantSource = Array.isArray(entry.relevant_ids) ? entry.relevant_ids : (Array.isArray(entry.expected_ids) ? entry.expected_ids : [])
    const relevant = new Set(relevantSource.filter((item) => item).map((item) => String(item)))
    if (relevant.size > 0) {
      irrelevantHits += hits.filter((item) => !relevant.has(String(item.id === undefined ? '' : item.id))).length
    }
    const forbidden = new Set(
      (Array.isArray(entry.forbidden_ids) ? entry.forbidden_ids : []).filter((item) => item).map((item) => String(item)),
    )
    if (forbidden.size > 0) {
      leakQueryCount += 1
      if ([...forbidden].some((item) => hitIds.has(item))) leakQueries += 1
    }
    if (expected.size === 0) {
      details.push({
        no: index + 1,
        query: entry.query,
        note: entry.note === undefined ? '无期望命中，跳过计分' : entry.note,
        recall: null,
      })
      continue
    }
    const recall = [...expected].filter((item) => hitIds.has(item)).length / expected.size
    totalRecall += recall
    canonRecallSum += recall
    canonRecallCount += 1
    if (['foreshadowing', 'active_foreshadow', '伏笔'].includes(entry.type)) {
      foreshadowRecallSum += recall
      foreshadowRecallCount += 1
    }
    scored += 1
    if ([...expected].some((item) => hitIds.has(item))) hitAny += 1
    details.push({
      no: index + 1,
      query: entry.query,
      type: entry.type === undefined ? '' : entry.type,
      expected_ids: [...expected].sort(compareCodePoints),
      recall: round4(recall),
      hit_ids: [...hitIds].sort(compareCodePoints),
      note: entry.note === undefined ? '' : entry.note,
    })
  }

  return {
    retriever: 'bm25',
    top_k: topK,
    total: queries.length,
    scored,
    avg_recall_at_k: scored ? round4(totalRecall / scored) : null,
    hit_rate: scored ? round4(hitAny / scored) : null,
    necessary_canon_recall: canonRecallCount ? canonRecallSum / canonRecallCount : null,
    irrelevant_context_ratio: totalHits ? irrelevantHits / totalHits : 0.0,
    pov_leak_rate: leakQueryCount ? leakQueries / leakQueryCount : 0.0,
    active_foreshadow_recall: foreshadowRecallCount ? foreshadowRecallSum / foreshadowRecallCount : null,
    provenance_completeness: totalHits ? provenanceHits / totalHits : 1.0,
    by_type: _recallByType(details),
    details,
  }
}

/** 源实现的 camelCase 别名。 */
export const run_benchmark = runBenchmark

/**
 * 按 UTF-8 码点序比较（等价 Python 的字符串排序）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 负数 / 0 / 正数。
 */
function compareCodePoints(left, right) {
  const a = [...String(left)]
  const b = [...String(right)]
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    const diff = a[index].codePointAt(0) - b[index].codePointAt(0)
    if (diff !== 0) return diff
  }
  return a.length - b.length
}

/**
 * Python `round(x, 4)` 的等价实现：**四舍六入五取偶**（banker's rounding）。
 *
 * 为什么要单独写：JS 的 `Math.round` 是"四舍五入"，且 `x * 10000` 会引入二进制误差，
 * 报告里的数值会被测试逐字段比对，因此这里复刻 Python 的取偶规则，并对
 * `.5` 边界做"是否真的落在中点"的双精度检查（Python 用的是十进制精确比较）。
 *
 * @param {number} value - 待取整的值。
 * @returns {number} 四位小数结果。
 */
function round4(value) {
  if (Number.isNaN(value) || !Number.isFinite(value)) return value
  const factor = 10000
  const scaled = value * factor
  const floor = Math.floor(scaled)
  const rest = scaled - floor
  let rounded
  if (rest < 0.5) {
    rounded = floor
  } else if (rest > 0.5) {
    rounded = floor + 1
  } else {
    // 中点：只有 scaled 的小数部分**确实**是十进制 0.5 时才取偶，否则按真实方向取整。
    const exact = Number.isInteger(scaled) ? '' : decimalTail(scaled)
    rounded = exact === '5' ? (floor % 2 === 0 ? floor : floor + 1) : (rest > 0.5 ? floor + 1 : floor)
  }
  return rounded / factor
}

/**
 * 取一个双精度数的十进制尾数（去掉整数部分与结尾的 0），用于判定它是不是 0.5。
 * @param {number} value - 有限正数。
 * @returns {string} 例如 `0.5` 返回 `"5"`，`0.5000000001` 返回 `"5000000001"`。
 */
function decimalTail(value) {
  const text = String(value)
  const dot = text.indexOf('.')
  if (dot < 0) return ''
  return text.slice(dot + 1).replace(/0+$/u, '')
}

/** 源实现里私有函数的公开别名。 */
export const roundFour = round4

/**
 * 按 query 的 `type` 字段分组的 Recall@k 汇总，用于定位 BM25 的强弱类型。
 *
 * `type` 缺失或为空 → 归入 `"?"`；分组按 `count` **降序**输出（并列时保持首次出现
 * 顺序——源实现依赖 Python 的稳定排序）。
 *
 * @param {Array<Record<string, unknown>>} details - `run_benchmark` 的明细。
 * @returns {Record<string, {count: number, avg_recall: number}>} 分组汇总。
 */
export function _recallByType(details) {
  /** @type {Map<string, {count: number, recallSum: number}>} */
  const grouped = new Map()
  for (const detail of details) {
    if (detail.recall === null || detail.recall === undefined) continue
    const typeName = (detail.type === undefined || detail.type === null ? '' : String(detail.type)) || '?'
    let bucket = grouped.get(typeName)
    if (bucket === undefined) {
      bucket = { count: 0, recallSum: 0.0 }
      grouped.set(typeName, bucket)
    }
    bucket.count += 1
    bucket.recallSum += Number(detail.recall)
  }
  const names = [...grouped.keys()].sort((left, right) => grouped.get(right).count - grouped.get(left).count)
  /** @type {Record<string, {count: number, avg_recall: number}>} */
  const result = {}
  for (const name of names) {
    const bucket = grouped.get(name)
    result[name] = { count: bucket.count, avg_recall: round4(bucket.recallSum / bucket.count) }
  }
  return result
}

/** 源实现里私有函数的公开别名。 */
export const recallByType = _recallByType
export const _recall_by_type = _recallByType

/**
 * 渲染人类可读报表（`--json` 之外的分支）。
 *
 * 逐条口径：`recall` 为 null 的行打 `#NN [--] <query>（<note>）`；否则打两行——
 * `#NN [R=x.xx] <query>` 与缩进 4 空的 `期望 [...] | 命中 [...]`。
 * `<note>` / `expected_ids` / `hit_ids` 走 Python `repr` 的等价渲染（JS 数组字面量
 * 用单引号，见下）。
 *
 * @param {Record<string, unknown>} report - `run_benchmark` 的报告。
 * @returns {string} 文本（`\n` 连接，无结尾换行）。
 */
export function _formatReport(report) {
  const lines = [
    `Retriever: ${report.retriever}  top_k=${report.top_k}`,
    `样本 ${report.total} 条，计分 ${report.scored} 条`,
    `平均 Recall@${report.top_k} = ${pyStr(report.avg_recall_at_k)}`,
    `命中率（至少命中 1 个期望）= ${pyStr(report.hit_rate)}`,
    '---',
  ]
  for (const detail of report.details) {
    if (detail.recall === null || detail.recall === undefined) {
      lines.push(`#${String(detail.no).padStart(2, '0')} [--] ${detail.query}（${detail.note}）`)
    } else {
      lines.push(
        `#${String(detail.no).padStart(2, '0')} [R=${Number(detail.recall).toFixed(2)}] ${detail.query}\n`
        + `    期望 ${pyReprList(detail.expected_ids)} | 命中 ${pyReprList(detail.hit_ids)}`,
      )
    }
  }
  return lines.join('\n')
}

/** 源实现里私有函数的公开别名。 */
export const formatReport = _formatReport
export const _format_report = _formatReport

/**
 * Python `str(value)` 的等价渲染（`None` → `None`，浮点按 `repr`）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (typeof value === 'number') return pyFloatRepr(value)
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'True' : 'False'
  return String(value)
}

/**
 * Python `float.__repr__` 的等价渲染（整数浮点带 `.0`）。
 * @param {number} value - 数值。
 * @returns {string} 文本。
 */
function pyFloatRepr(value) {
  if (Number.isInteger(value) && Number.isFinite(value)) return `${value}.0`
  return String(value)
}

/**
 * Python `repr(list[str])` 的等价渲染：`['a', 'b']`。
 * @param {unknown} value - 列表。
 * @returns {string} 文本。
 */
function pyReprList(value) {
  if (!Array.isArray(value)) return pyStr(value)
  return `[${value.map((item) => `'${String(item)}'`).join(', ')}]`
}

/**
 * 源实现的 argparse 参数表（`--help` 文本逐字照抄）。
 * @type {string}
 */
export const RETRIEVAL_EVAL_CLI_USAGE = 'retrieval_eval.py [-h] [--queries QUERIES] [--top-k TOP_K] [--json] root'

/** 源实现的 argparse 帮助正文（逐行）。 @type {string} */
export const RETRIEVAL_EVAL_CLI_HELP = 'Retrieval benchmark：对 queries.jsonl 评估当前检索器 Recall@k\n'
  + '\n'
  + 'positional arguments:\n'
  + '  root                  novel 项目根（含 memory/ 情节层语料）\n'
  + '\n'
  + 'options:\n'
  + '  -h, --help            show this help message and exit\n'
  + '  --queries QUERIES     查询集 JSONL 文件\n'
  + '  --top-k TOP_K\n'
  + '  --json                输出 JSON 报告\n'

/**
 * 解析 `retrieval_eval.py` 的 CLI 参数（源实现 argparse 的显式移植）。
 *
 * `--top-k` 只接受整数字面量；非整数按 argparse 的文案抛
 * `argument --top-k: invalid int value: '<原样>'`。
 *
 * @param {string[]} argv - 命令行参数（**不含**程序名）。
 * @returns {{ok: true, help: boolean, root: string|null, queries: string|null, topK: number, asJson: boolean}
 *   |{ok: false, message: string}} 解析结果。
 */
export function parseRetrievalEvalArgv(argv) {
  const args = [...(argv ?? [])].map(String)
  let root = null
  let queries = null
  let topK = 5
  let asJson = false
  let index = 0
  /** @param {string} raw @returns {number|null} */
  const toInt = (raw) => (/^[+-]?\d+$/u.test(raw) ? Number.parseInt(raw, 10) : null)
  while (index < args.length) {
    const token = args[index]
    if (token === '-h' || token === '--help') {
      return { ok: true, help: true, root: null, queries: null, topK, asJson: false }
    }
    if (token === '--json') {
      asJson = true
      index += 1
      continue
    }
    const [name, inlineValue] = token.startsWith('--') && token.includes('=')
      ? [token.slice(0, token.indexOf('=')), token.slice(token.indexOf('=') + 1)]
      : [token, null]
    if (name === '--queries' || name === '--top-k') {
      let raw = inlineValue
      if (raw === null) {
        if (index + 1 >= args.length) return { ok: false, message: `argument ${name}: expected one argument` }
        raw = args[index + 1]
        index += 1
      }
      if (name === '--queries') {
        queries = raw
      } else {
        const parsed = toInt(raw)
        if (parsed === null) return { ok: false, message: `argument --top-k: invalid int value: '${raw}'` }
        topK = parsed
      }
      index += 1
      continue
    }
    if (token.startsWith('-') && token !== '-') return { ok: false, message: `unrecognized arguments: ${token}` }
    if (root === null) {
      root = token
      index += 1
      continue
    }
    return { ok: false, message: `unrecognized arguments: ${token}` }
  }
  if (root === null) return { ok: false, message: 'the following arguments are required: root' }
  if (queries === null) return { ok: false, message: 'the following arguments are required: --queries' }
  return { ok: true, help: false, root, queries, topK, asJson }
}

/**
 * 汇总 stdout 行：每行补一个 `\n`（等价于逐行 `print()`）。
 * @param {string[]} lines - 行数组。
 * @returns {string} 文本。
 */
function printLines(lines) {
  return lines.map((line) => `${line}\n`).join('')
}

/**
 * CLI（源实现的 `_run_cli` / `__main__`）。
 *
 * 源实现：`python runtime/retrieval_eval.py <root> --queries <file.jsonl> [--top-k 5] [--json]`。
 * 本移植按 `PORTING.md` §5.9/§5.10 改为导出函数并返回 `{ok, exitCode, stdout, stderr, data}`。
 *
 * 退出码：源实现在这条路径上**恒返回 0**（即使有查询未命中也不递增），本移植照抄。
 *
 * @param {string[]|null} [argv] - 命令行参数（**不含**程序名）；`null` 取 `process.argv.slice(2)`。
 * @param {{cwd?: string}} [io] - 注入点：`cwd` 用于解析相对路径（缺省 `process.cwd()`）。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 */
export function runRetrievalEvalCli(argv = null, io = {}) {
  configureUtf8Stdio()
  const args = argv === null || argv === undefined ? process.argv.slice(2) : [...argv].map(String)
  const parsed = parseRetrievalEvalArgv(args)
  if (!parsed.ok) {
    return {
      ok: false,
      exitCode: 2,
      stdout: '',
      stderr: `usage: ${RETRIEVAL_EVAL_CLI_USAGE}\nretrieval_eval.py: error: ${parsed.message}\n`,
      data: null,
    }
  }
  if (parsed.help) {
    return {
      ok: true,
      exitCode: 0,
      stdout: `usage: ${RETRIEVAL_EVAL_CLI_USAGE}\n\n${RETRIEVAL_EVAL_CLI_HELP}`,
      stderr: '',
      data: null,
    }
  }
  const cwd = io.cwd === undefined || io.cwd === null ? process.cwd() : String(io.cwd)
  const report = runBenchmark(resolve(cwd, parsed.root), resolve(cwd, parsed.queries), { topK: parsed.topK })
  if (parsed.asJson) {
    return {
      ok: true,
      exitCode: 0,
      stdout: `${jsonDumps(report, { indent: '  ' })}\n`,
      stderr: '',
      data: report,
    }
  }
  return {
    ok: true,
    exitCode: 0,
    stdout: printLines([_formatReport(report)]),
    stderr: '',
    data: report,
  }
}

/** 源实现里 `_run_cli` 的别名（返回 exitCode）。 */
export function runCli(argv = null, io = {}) {
  return runRetrievalEvalCli(argv, io).exitCode
}

export default {
  RETRIEVAL_EVAL_CLI_HELP,
  RETRIEVAL_EVAL_CLI_USAGE,
  RetrievalEvalDependencyError,
  dependencies,
  loadQueries,
  runBenchmark,
  runRetrievalEvalCli,
}
