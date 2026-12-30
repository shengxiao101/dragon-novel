/**
 * 安全的软关联检索层：离线 BM25 + 可注入持久向量后端。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/retrieval.py`。
 *
 * 定位（对齐升级报告 §9"硬设定靠规则、软关联靠 RAG"）：
 * - 确定性层（compiler 的 ID/tag/alias/分区读取）负责 canon/state/threads/knowledge；
 * - 本模块只回答"软关联"问题，例如：苏璃是从哪一章开始怀疑林夜的、
 *   九幽剑在哪些章节埋过伏笔 —— 这类没有稳定 ID 可查的历史情节。
 *
 * 设计约束：
 * - 默认不依赖 numpy/向量库：中文用字符 bigram 分词 + BM25 打分，全部纯 JS；
 * - 显式提供 embedder 时可建立 source-hash 增量向量索引；
 * - 语料只来自 memory 的"情节/时序层"：details/*_details.md（逐块概要）、
 *   timeline/events.md、threads/*.md、arcs/*.md、relations/relationships.md；
 * - 语料刻意排除 knowledge/（真相与信息差台账）与 story-bible/（canon 计划区）：
 *   这两个来源属于确定性层，且有 POV 保密语义，绝不能经语义检索反向泄漏；
 * - 同一输入、同一语料下结果完全确定（排序稳定、无随机）。
 *
 * API：
 *   buildCorpus(root)            -> CorpusDoc[]       id/kind/text/chapter/ref
 *   tokenize(text)               -> string[]          字符 bigram + 词元
 *   search(root, queries, topK)  -> object[]          packet 可直接用的检索项
 *
 * 移植层差异（不影响任何可见文本与落盘字段）：
 *
 * - Python `re.split(r"[\s\W_]+", ...)` 在 Unicode 模式下 `\w` ≈ `str.isalnum() + "_"`
 *   （**汉字、全角字母、片假名都算词字符**，所以"苏璃怀疑林夜"整串是一个词）。
 *   JS `\w` 只是 ASCII，直接照抄会把每个汉字都切碎。这里用
 *   `[\p{L}\p{N}_]` 的**连续段提取**（`match` 而非 `split`）复刻"连续词字符成词"，
 *   已对 Python 逐例比对（见 `tests/retrieval.test.js` 与金标夹具）。
 * - `Path.glob()` → `readdirSync` + 文件名正则（`*_details.md` 不递归，与源一致）。
 * - `Path.read_text(encoding="utf-8-sig")` → `readFileSync` + 剥 BOM，读取失败返回 `""`。
 * - `hashlib.sha256` → `node:crypto`。
 * - CLI（`argparse`）不在算法模块里移植：{@link runRetrieval} 接受 argv 数组，
 *   返回 `{ok, exitCode, stdout, stderr, data}`；`print` 的每一行原样落进 `stdout`。
 *
 * @module runtime/retrieval
 */

import { createHash } from 'node:crypto'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { jsonDumps } from '../lib/dsh.js'
import { round4 } from './budget.js'
import { configureUtf8Stdio } from './cli-io.js'
import { SemanticIndex } from './semantic-index.js'

/** 源实现的导出清单。 */
export const __all__ = [
  'CORPUS_FILES', 'ID_HEADING_RE', 'DETAILS_RE', 'TIMELINE_LINE_RE', 'tokenize', 'CorpusDoc',
  'buildCorpus', 'BM25Retriever', 'SemanticRetriever', 'makeRetriever', 'search',
  'runRetrieval', 'RetrievalError',
]

/**
 * 检索层的非法配置：未知检索器类型、`semantic` 缺 embedder、CLI 参数错误。
 * 源实现直接 `raise ValueError(...)`，这里保留**同名错误类**以便上层按类型分支。
 */
export class RetrievalError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'RetrievalError'
  }
}

// --------------------------------------------------------------------------
// 语料来源白名单（相对 memory/）：只有"情节/时序"层进语料。
// 理由见模块 docstring——knowledge 与 story-bible 走确定性层并受 POV 过滤保护。
// --------------------------------------------------------------------------

/**
 * 白名单文件 → `kind`。顺序即扫描顺序，影响 `seen` 去重的先后与结果下标。
 * @type {ReadonlyArray<readonly [string, string]>}
 */
export const CORPUS_FILES = Object.freeze([
  ['timeline/events.md', 'episode'],
  ['threads/open.md', 'thread'],
  ['threads/closed.md', 'thread'],
  ['arcs/progress.md', 'thread'],
  ['relations/relationships.md', 'note'],
])

/**
 * 分节 ID 两种形态都支持：F-001（模板惯例）与 THREAD-LINYE-IDENTITY（长稳定 ID）。
 *
 * Python `\d` 在 Unicode 下含 `Nd` 全类，JS `\d` 只是 ASCII，故用 `\p{Nd}`；
 * `(?P<name>)` → `(?<name>)`；无 `re.MULTILINE`，`$` 只锚串尾（源实现逐行匹配前先 `strip`）。
 */
export const ID_HEADING_RE = /^#{2,4}[ \t]*(?<id>[A-Za-z]{1,12}(?:-[A-Za-z0-9]{2,}){1,4}|\p{Nd}+)(?:(?:[ \t]*[:：][ \t]*|[ \t]+)(?<title>.+))?$/u

/** `001-020_details.md` 形态的详情块文件名。 */
export const DETAILS_RE = /^(?<start>\p{Nd}{1,4})-(?<end>\p{Nd}{1,4})_details\.md$/u

/** timeline 散文事件行：`- [C001—C010] 标题：正文` 或 `- [C026] 标题：正文`。 */
export const TIMELINE_LINE_RE = /^-[ \t]*\[(?:C|第)?[ \t]*(?<start>\p{Nd}{1,4})(?:[ \t]*[—\-至到][ \t]*(?:C|第)?[ \t]*(?<end>\p{Nd}{1,4}))?[ \t]*\]/u

/** CJK 统一表意文字范围（含扩展 A），其余按非汉字处理。 */
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/gu

/**
 * 连续"词字符"段（Python `\w` 的语义近似）：字母（含汉字/全角/片假名）+ 数字 + 下划线。
 *
 * 仅供文档说明与断言使用；实际分词走 {@link SEPARATOR_RE} + {@link pythonWordSplit}。
 * 注意源实现的**分隔符里含下划线**（`[\s\W_]`，见 {@link SEPARATOR_RE}），
 * 所以 `x_y` 切成 `['x', 'y']`，与 `\w+` 的直觉相反。
 */
const WORD_RUN_RE = /[\p{L}\p{N}_]+/gu

/**
 * Python `\s` 的等价字符类（含 `U+001C..U+001F` 与 `U+0085`，这两组 JS `\s` 不含），
 * 用于 {@link CorpusDoc.preview} 的空白折叠 —— 源实现写的是 `re.sub(r"\s+", " ", ...)`。
 */
const PY_WHITESPACE_RE = /[\t\n\v\f\r \u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/gu

/**
 * 读取 UTF-8（可带 BOM）文本，失败返回空串（源实现吞 `OSError` / `UnicodeError`）。
 *
 * **必须复刻 Python 的 universal newlines**：`Path.read_text` 与 `open(..., "r")` 默认
 * 把 `\r\n` / `\r` / `\r\r\n` 全部折成 `\n`，而 `readFileSync(path, 'utf8')` **原样返回**。
 * 本项目文件是 LF，但作者手改或 Windows 编辑器落盘会带 CRLF —— 不折行会让语料正文
 * 带上 `\r`，进而让 `source_hash` 与索引口径漂移（源实现不会）。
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
 * 是否存在一个目录（对应 `Path.is_dir()`）。
 * @param {string} path - 目标路径。
 * @returns {boolean} 是否为目录。
 */
function isDir(path) {
  try {
    return statSync(path).isDirectory()
  } catch {
    return false
  }
}

/**
 * 源实现的分隔符类：Python `r"[\s\W_]+"`（Unicode 模式）。
 *
 * 两个容易踩的反直觉点，都在这里显式写清：
 *
 * 1. Python 的 `\W` 是 `\w` 的**补集**，而 `\w` 含下划线 —— 所以 `\W` **本身就能匹配
 *    `_`**，显式写成 `[\s\W_]` 只是把下划线再说一遍。因此 `a_b` 会被切成 `['a', 'b']`。
 *    JS 侧对应写法是 `[^\p{L}\p{N}]`（**不能**写成 `[^\p{L}\p{N}_]`，那样会把 `_`
 *    排除在分隔符之外，中文语料里带下划线的 ID 就会分词不同）。
 * 2. JS 的 `\w` 只有 ASCII，因此必须用 `\p{L}\p{N}` 显式展开；`\s` 也按 Python 的定义
 *    展开（多出 `U+001C..U+001F`、`U+0085`）。
 */
const SEPARATOR_RE = /[\t\n\v\f\r \u001c-\u001f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]|[^\p{L}\p{N}]/gu

/**
 * `re.split(r"[\s\W_]+", text)` 的逐字等价实现（含首尾与相邻空段）。
 *
 * 直接用 `split` 做不到：JS `String.prototype.split` 在分隔符落在首尾时**不产生**
 * 空串，而 Python 会（`re.split` 保留首尾空段）。分词循环随后丢弃空段，
 * 所以这里只要求"非空段与其出现顺序一致"。
 *
 * @param {string} text - 已小写的输入文本。
 * @returns {string[]} 与 Python `re.split` 同序的段（含空串）。
 */
function pythonWordSplit(text) {
  /** @type {string[]} */
  const parts = []
  let cursor = 0
  for (const match of text.matchAll(SEPARATOR_RE)) {
    parts.push(text.slice(cursor, match.index))
    cursor = match.index + match[0].length
  }
  parts.push(text.slice(cursor))
  return parts
}

/**
 * 中文按连续汉字段产生**重叠字符 bigram**，英文/数字词元整词保留。
 *
 * 例子：`'苏璃怀疑林夜'` → `[苏璃, 璃怀, 怀疑, 疑林, 林夜]`；`'Chapter 1'` → `[chapter, 1]`。
 * bigram 对中文信息检索足够表达相邻语义，且零依赖、可复现。
 *
 * 单字符汉字段整体成一个词元（`'〇'` → `['〇']`）；混合段（如 `'〇A'`）整体保留，
 * 与源实现 `if cjk and "".join(cjk) == word` 的判定一致。
 * 连续分隔符产生的空段被丢弃（源实现 `if not word: continue`）。
 *
 * @param {string} text - 任意文本（先 `toLowerCase()`，与 Python `str.lower()` 对应）。
 * @returns {string[]} 词元列表，顺序即出现顺序。
 */
export function tokenize(text) {
  /** @type {string[]} */
  const tokens = []
  for (const word of pythonWordSplit(String(text ?? '').toLowerCase())) {
    if (!word) {
      continue
    }
    const cjk = word.match(CJK_RE) ?? []
    if (cjk.length > 0 && cjk.join('') === word) {
      if (word.length === 1) {
        tokens.push(word)
      } else {
        for (let index = 0; index < word.length - 1; index += 1) {
          tokens.push(word.slice(index, index + 2))
        }
      }
    } else {
      tokens.push(word)
    }
  }
  return tokens
}

/**
 * 一条语料文档：转成 `context-packet.schema.json` 的 context_item 形状。
 */
export class CorpusDoc {
  /**
   * @param {string} itemId - 稳定 id（`D-001-020` / `F-001` / `C001` / `threads/open`）。
   * @param {string} kind - `episode` / `thread` / `note`。
   * @param {string} text - 语料正文（整段，不是预览）。
   * @param {number} chapter - 覆盖到的**末尾**章号；非 timeline 语料为 `0`。
   * @param {string} ref - 证据路径，形如 `memory/timeline/events.md`。
   */
  constructor(itemId, kind, text, chapter, ref) {
    this.id = itemId
    this.kind = kind
    this.text = text
    this.chapter = chapter
    this.ref = ref
  }

  /**
   * 转成 context_item：`text` 是 180 字符预览（超长补 `…`），`score` 保留 4 位小数。
   *
   * @param {number} score - BM25 分数。
   * @returns {{id: string, kind: string, text: string, score: number, evidence: string}} 检索项。
   */
  toItem(score) {
    return {
      id: this.id,
      kind: this.kind,
      text: this.preview(),
      // 用 `budget.js` 的 `round4`，不要在这里写 `Math.round(score * 1e4) / 1e4`：
      // 后者是「半数远离零」，而源实现是 Python 的 `round()`——「半数取偶」。
      // 两份实现混用时，同一个分值会在预算统计里是 0.0372、在检索排序里是 0.0373，
      // 两条候选极接近时排序结果就与金标/Python 侧漂移。
      score: round4(score),
      evidence: this.ref,
    }
  }

  /**
   * 正文压缩预览：空白折叠成单空格、`trim`、截断到 `limit` 字符。
   *
   * 截断按 **UTF-16 码元**切分（与 Python 按码点切分在 BMP 内等价；中文语料全在 BMP）。
   *
   * @param {number} [limit] - 字符上限，默认 180。
   * @returns {string} 预览文本；被截断时以 `…` 结尾。
   */
  preview(limit = 180) {
    const compact = String(this.text ?? '').replace(PY_WHITESPACE_RE, ' ').trim()
    return compact.slice(0, limit) + (compact.length > limit ? '…' : '')
  }
}

/**
 * 把 `## X-001 标题` 分节文档切成 `[id, 标题, 节正文]` 三元组。
 *
 * 遇到无 ID 的普通小节（如 `# 人物关系`、`## 概览`）跳过；头部一级标题并入首节正文。
 * 节正文按 `\n` 连接后 `trim`（Python `splitlines()` 会把 `\r\n`、`\v`、`\f` 都当行界，
 * 这里同样按 `[\r\n\v\f\u2028\u2029]` 切分）。**行尾空白不会被剥掉**（与源一致）。
 *
 * @param {string} content - 文件全文。
 * @returns {Array<[string, string, string]>} 分节列表，顺序即文档出现顺序。
 */
export function splitIdBlocks(content) {
  /** @type {Array<[string, string, string[]]>} */
  const blocks = []
  /** @type {[string, string, string[]]|null} */
  let current = null
  for (const line of String(content ?? '').split(/\r\n|\r|\n|\v|\f|\u2028|\u2029/)) {
    const match = line.trim().match(ID_HEADING_RE)
    if (match) {
      if (current) {
        blocks.push(current)
      }
      const title = String(match.groups.title ?? '').trim()
      current = [match.groups.id, title, []]
      continue
    }
    if (current !== null) {
      current[2].push(line)
    }
  }
  if (current) {
    blocks.push(current)
  }
  /** @type {Array<[string, string, string]>} */
  const result = []
  for (const [itemId, title, bodyLines] of blocks) {
    const body = bodyLines.join('\n').trim()
    result.push([itemId, title, body])
  }
  return result
}

/**
 * 扫描 memory 情节层，产出带稳定 id/ref 的语料。返回顺序稳定（按路径排序）。
 *
 * 三类来源：`details/*_details.md` 每块一条；白名单分节文件每个 ID 节一条；
 * timeline 无分节但有多行 `- [C###]` 事件时逐事件一条，其余文件整文件一条。
 *
 * @param {string} root - novel 项目根（其下有 `memory/`）。
 * @returns {CorpusDoc[]} 语料；`memory/` 不存在或为空时返回 `[]`。
 */
export function buildCorpus(root) {
  const memory = join(String(root), 'memory')
  /** @type {CorpusDoc[]} */
  const docs = []
  /** @type {Set<string>} 键为 `${bucket}\u0000${id}`，与 Python 的 tuple 键同义 */
  const seen = new Set()

  // 1) details/*_details.md：每块一条（覆盖 N-M 章的历史概要）。
  const detailsDir = join(memory, 'details')
  if (isDir(detailsDir)) {
    let names = []
    try {
      names = readdirSync(detailsDir)
    } catch {
      names = []
    }
    for (const name of names.slice().sort(compareText)) {
      // Path.glob("*_details.md") 只匹配普通文件，不递归；这里同样跳过子目录。
      const path = join(detailsDir, name)
      let entry
      try {
        entry = statSync(path)
      } catch {
        continue
      }
      if (!entry.isFile()) continue
      const match = name.match(DETAILS_RE)
      const content = readText(path)
      if (!match || !content.trim()) {
        continue
      }
      const itemId = `D-${match.groups.start}-${match.groups.end}`
      const key = `details\u0000${itemId}`
      if (seen.has(key)) {
        continue
      }
      seen.add(key)
      // 语料正文即文件全文（标题已含首行），不额外拼标题避免重复。
      docs.push(new CorpusDoc(
        itemId, 'episode', content.trim(),
        Number.parseInt(match.groups.end, 10), rel(memory, path),
      ))
    }
  }

  // 2) 白名单分节文件（timeline/threads/arcs/relations）：每 ID 节一条。
  for (const [relative, kind] of CORPUS_FILES) {
    const path = join(memory, ...relative.split('/'))
    const content = readText(path)
    if (!content.trim()) {
      continue
    }
    const blocks = splitIdBlocks(content)
    if (blocks.length > 0) {
      for (const [itemId, title, body] of blocks) {
        const key = `${relative}\u0000${itemId}`
        if (seen.has(key)) {
          continue
        }
        seen.add(key)
        const text = body ? `${itemId} ${title}\n${body}` : `${itemId} ${title}`
        docs.push(new CorpusDoc(itemId, kind, text, 0, rel(memory, path)))
      }
      continue
    }
    // 散文文件（如真实项目的 "- 拒赔线（…）：…" 列表行，无 ## ID 分节）：
    // timeline/events.md 逐 `- [C###]` 事件行切成事件 doc（id=C###）；其余整文件一条。
    if (relative === 'timeline/events.md') {
      const eventLines = content.split(/\r\n|\r|\n|\v|\f|\u2028|\u2029/)
        .filter((line) => TIMELINE_LINE_RE.test(line.trim()))
      if (eventLines.length >= 2) {
        for (const raw of eventLines) {
          const line = raw.trim()
          const match = line.match(TIMELINE_LINE_RE)
          const start = Number.parseInt(match.groups.start, 10)
          const end = match.groups.end ? Number.parseInt(match.groups.end, 10) : start
          const eventId = start === end
            ? `C${String(start).padStart(3, '0')}`
            : `C${String(start).padStart(3, '0')}-C${String(end).padStart(3, '0')}`
          const key = `timeline\u0000${eventId}`
          if (seen.has(key)) {
            continue
          }
          seen.add(key)
          docs.push(new CorpusDoc(
            eventId, 'episode', lstripDashSpace(line), end, rel(memory, path),
          ))
        }
        continue
      }
    }
    // 非 timeline 或 timeline 无事件行：整文件一条，id=文件名（如 threads/open），
    // 行增删不漂移。
    const fileKey = `prose\u0000${relative}`
    if (seen.has(fileKey)) {
      continue
    }
    seen.add(fileKey)
    docs.push(new CorpusDoc(
      removeSuffix(relative, '.md'), kind, content.trim(), 0, rel(memory, path),
    ))
  }
  return docs
}

/**
 * `str.lstrip("- ")` 的等价实现：剥掉开头所有 `-` 与空格。
 * @param {string} text - 输入文本。
 * @returns {string} 剥前缀结果。
 */
function lstripDashSpace(text) {
  return text.replace(/^[- ]+/u, '')
}

/**
 * `str.removesuffix(suffix)`（Python 3.9+）：仅在结尾命中时剥掉一次。
 * @param {string} text - 输入文本。
 * @param {string} suffix - 要剥掉的后缀。
 * @returns {string} 结果文本。
 */
function removeSuffix(text, suffix) {
  return text.endsWith(suffix) ? text.slice(0, text.length - suffix.length) : text
}

/**
 * 按 UTF-16 码元序比较文本（`Array.prototype.sort` 默认序；Python `sorted(str)`
 * 按码点序，BMP 内一致，语料文件名均为 BMP）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 比较结果。
 */
function compareText(left, right) {
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/**
 * 语料路径 → `memory/<POSIX 相对路径>` 形式的证据引用。
 *
 * 对应源实现的 `f"memory/{path.relative_to(memory).as_posix()}"`：**相对基准是
 * `memory/` 目录本身**，因此 root 传绝对路径或相对路径都得到同一个引用
 * （直接做字符串前缀剥离会在 root 为相对路径时退化成绝对路径，把证据文案写坏）。
 *
 * @param {string} memory - `memory` 目录路径（绝对或相对）。
 * @param {string} path - 语料文件路径（与 `memory` 同一基准）。
 * @returns {string} 形如 `memory/timeline/events.md` 的证据路径。
 */
function rel(memory, path) {
  return `memory/${relative(memory, path).split('\\').join('/')}`
}

export { rel as relativeRef }

// --------------------------------------------------------------------------
// BM25（无依赖实现）
// --------------------------------------------------------------------------

/** BM25 词频饱和系数。 */
const K1 = 1.5
/** BM25 文档长度归一化系数。 */
const B = 0.75

/**
 * 对所有语料算 BM25 分数；查询词与语料同用 bigram 词元。
 *
 * 求和顺序与源实现**逐字对应**（Python `dict` 保序 = JS 对象插入序），
 * 因此浮点累加顺序一致，分数可逐位复现。
 *
 * @param {CorpusDoc[]} docs - 语料。
 * @param {string[]} queryTerms - 已分词（未去重）的查询词元。
 * @returns {number[]} 与 `docs` 等长、同序的分数；`docs` 或 `queryTerms` 为空时全 `0.0`。
 */
export function bm25Scores(docs, queryTerms) {
  if (!docs || docs.length === 0 || !queryTerms || queryTerms.length === 0) {
    return new Array(docs ? docs.length : 0).fill(0.0)
  }
  const docTokens = docs.map((doc) => tokenize(doc.text))
  const lengths = docTokens.map((tokens) => tokens.length)
  const avgdl = docs.length > 0
    ? lengths.reduce((total, value) => total + value, 0) / docs.length
    : 0.0

  /** @type {Record<string, number>} */
  const df = {}
  for (const tokens of docTokens) {
    for (const term of new Set(tokens)) {
      df[term] = (df[term] ?? 0) + 1
    }
  }

  /**
   * @param {string} term - 词元。
   * @returns {number} IDF；未出现的词元返回 `0.0`。
   */
  const idf = (term) => {
    const docFreq = df[term] ?? 0
    if (docFreq === 0) {
      return 0.0
    }
    return Math.log(1 + (docs.length - docFreq + 0.5) / (docFreq + 0.5))
  }

  /** @type {number[]} */
  const scores = []
  for (let index = 0; index < docTokens.length; index += 1) {
    const tokens = docTokens[index]
    if (tokens.length === 0) {
      scores.push(0.0)
      continue
    }
    const docLen = lengths[index]
    /** @type {Record<string, number>} */
    const tf = {}
    for (const term of tokens) {
      tf[term] = (tf[term] ?? 0) + 1
    }
    let total = 0.0
    for (const term of queryTerms) {
      const termFreq = tf[term] ?? 0
      if (termFreq === 0) {
        continue
      }
      const denominator = avgdl ? termFreq + K1 * (1 - B + B * docLen / avgdl) : 1.0
      total += idf(term) * termFreq * (K1 + 1) / denominator
    }
    scores.push(total)
  }
  return scores
}

// --------------------------------------------------------------------------
// Retriever 抽象：上层（compiler / eval）只依赖 retrieve()；默认 BM25，
// 显式配置 embedder 时可使用持久 SemanticRetriever。
// --------------------------------------------------------------------------

/**
 * 检索器协议：接收查询列表，返回按相关度降序的 context_item 列表。
 *
 * 约定与 {@link search} 相同：kind/ref/score/evidence 字段、语料白名单、
 * 已完成章节边界与 exclude_ids 过滤由子类负责或由调用侧负责。
 *
 * **这是一个抽象基类**：它不能直接被实例化，子类必须覆写 {@link Retriever#retrieve}。
 *
 * 源实现的基类方法体是 `raise NotImplementedError`；JS 无该内建，这里抛
 * {@link RetrievalError} 并保留同义文案。但**只有抛出是不够的**：任何忘了覆写
 * `retrieve()` 的子类要等到第一次真正检索时才炸，而那时它已经在一个生成循环里了 ——
 * 失败点离缺陷点很远，堆栈指向调用方而不是那个漏写的方法。
 *
 * 因此构造函数里补了一道 `new.target` 断言：**直接 `new Retriever()` 立刻报错**。
 * 子类实例化不受影响（`new.target` 在子类构造里是子类本身）。
 */
export class Retriever {
  /**
   * @throws {RetrievalError} 直接实例化抽象基类时。
   */
  constructor() {
    if (new.target === Retriever) {
      throw new RetrievalError(
        'Retriever 是抽象基类：请继承它并覆写 retrieve()，不要直接实例化',
      )
    }
  }

  /**
   * @param {string[]} queries - 检索意图列表。
   * @param {number} [topK] - 返回条数上限。
   * @param {string|null} [kindFilter] - 只返回该 kind。
   * @param {number} [minChapter] - 章区间下界（0 = 不限）。
   * @param {number|null} [maxChapter] - 章区间上界（0 = 不限，除非 `chapter_bound`）。
   * @param {Set<string>|string[]|null} [excludeIds] - 排除的 id。
   * @param {boolean} [chapterBound] - 是否把 `maxChapter` 当硬上限。
   * @returns {Array<Record<string, unknown>>} 检索项。
   * @throws {RetrievalError} 基类未实现。
   */
  retrieve(queries, topK = 3, kindFilter = null, minChapter = 0, maxChapter = 0,
    excludeIds = null, chapterBound = false) { // eslint-disable-line no-unused-vars
    throw new RetrievalError('Retriever.retrieve 未实现')
  }
}

/**
 * 确定性 BM25 检索器：字符 bigram 分词 + BM25 打分（默认实现）。
 */
export class BM25Retriever extends Retriever {
  /**
   * @param {string} root - novel 项目根（含 `memory/`）。
   */
  constructor(root) {
    super()
    this.root = root
  }

  /**
   * 直接转发到 {@link search}（语料每次重建，无缓存——与源实现一致）。
   * @param {string[]} queries - 检索意图列表。
   * @param {number} [topK] - 返回条数上限。
   * @param {string|null} [kindFilter] - 只返回该 kind。
   * @param {number} [minChapter] - 章区间下界（0 = 不限）。
   * @param {number|null} [maxChapter] - 章区间上界（0 = 不限，除非 `chapterBound`）。
   * @param {Set<string>|string[]|null} [excludeIds] - 排除的 id。
   * @param {boolean} [chapterBound] - 是否把 `maxChapter` 当硬上限。
   * @returns {Array<Record<string, unknown>>} 检索项。
   */
  retrieve(queries, topK = 3, kindFilter = null, minChapter = 0, maxChapter = 0,
    excludeIds = null, chapterBound = false) {
    return search(this.root, queries, {
      top_k: topK,
      kind_filter: kindFilter,
      min_chapter: minChapter,
      max_chapter: maxChapter,
      exclude_ids: excludeIds,
      chapter_bound: chapterBound,
    })
  }
}

/**
 * Persistent vector retriever over the same safe memory corpus.
 *
 * 构造即建索引：扫描语料 → 计算 `source_hash` → `upsert`（未变的条目不会重新向量化）。
 * 索引落在 `<root>/.novel-runtime/indexes/semantic.json`。
 */
export class SemanticRetriever extends Retriever {
  /**
   * @param {string} root - novel 项目根（含 `memory/`）。
   * @param {{embedder: (text: string) => number[]}} options - 必需；文本向量化函数。
   * @throws {Error} 索引写入失败时（磁盘/权限）。
   */
  constructor(root, { embedder } = {}) {
    super()
    this.root = String(root)
    this.index = new SemanticIndex(
      join(this.root, '.novel-runtime', 'indexes', 'semantic.json'),
      { embedder },
    )
    const documents = []
    for (const doc of buildCorpus(this.root)) {
      const sourceHash = createHash('sha256')
        .update(`${doc.ref}\0${doc.chapter}\0${doc.text}`, 'utf8')
        .digest('hex')
      documents.push({
        id: doc.id,
        text: doc.text,
        source_hash: sourceHash,
        metadata: { kind: doc.kind, chapter: doc.chapter, evidence: doc.ref },
      })
    }
    this.index.upsert(documents)
  }

  /**
   * 向量检索 → context_item 形状。
   *
   * @param {string[]} queries - 检索意图列表；非字符串与全空白项被丢弃，
   *   其余用**单个空格**连接成一次查询（不逐条查询）。
   * @param {number} [topK] - 返回条数上限。
   * @param {string|null} [kindFilter] - 只返回该 kind（映射到 `source_kinds`）。
   * @param {number} [minChapter] - 章区间下界（0 = 不限）。
   * @param {number|null} [maxChapter] - 章区间上界；向量索引沿用"0 = 不限"。
   * @param {Set<string>|string[]|null} [excludeIds] - 排除的 id。
   * @param {boolean} [chapterBound] - **本检索器不使用**（保留以对齐协议签名）。
   * @returns {Array<{id: string, kind: string, text: string, score: number,
   *   evidence: string, retrieval_kind: string}>} 检索项，按分数降序、同分按 id 升序。
   */
  retrieve(queries, topK = 3, kindFilter = null, minChapter = 0, maxChapter = 0,
    excludeIds = null, chapterBound = false) { // eslint-disable-line no-unused-vars
    const hits = this.index.query(
      queries.filter((query) => typeof query === 'string' && query.trim()).join(' '),
      {
        top_k: topK,
        source_kinds: kindFilter ? new Set([kindFilter]) : null,
        min_chapter: minChapter,
        // 向量索引沿用同一约定："0 = 不限"；硬上限由调用方在 chapter_bound=True 时
        // 传一个非 0 的上界（编译器的第一章因此得到"没有更早的历史"，而不是"不限"）。
        max_chapter: Number(maxChapter || 0),
        exclude_ids: excludeIds,
      },
    )
    return hits.map((hit) => ({
      id: hit.id,
      kind: hit.metadata.kind ?? 'note',
      text: hit.text,
      score: hit.score,
      evidence: hit.metadata.evidence ?? '',
      retrieval_kind: 'semantic',
    }))
  }
}

/**
 * 建检索器：默认离线 BM25；只有显式给出 `embedder` 才允许 `semantic`。
 *
 * @param {string} root - novel 项目根。
 * @param {string} [kind] - `"bm25"`（默认）或 `"semantic"`。
 * @param {{embedder?: ((text: string) => number[]) | null}} [options] - 向量化函数。
 * @returns {Retriever} 检索器实例。
 * @throws {RetrievalError} `"semantic 检索器需要 embedder"` / `"未知检索器类型：<kind>"`
 *   （文案逐字照抄源实现）。
 */
export function makeRetriever(root, kind = 'bm25', { embedder = null } = {}) {
  if (kind === 'bm25') {
    return new BM25Retriever(root)
  }
  if (kind === 'semantic') {
    if (embedder === null || embedder === undefined) {
      throw new RetrievalError('semantic 检索器需要 embedder')
    }
    return new SemanticRetriever(root, { embedder })
  }
  throw new RetrievalError(`未知检索器类型：${kind}`)
}

/**
 * 按语义相关性返回 top_k 条上下文（已按 context_item 形状）。
 *
 * - `queries`：自然语言检索意图，如 `['苏璃何时开始怀疑林夜']`；
 * - `kindFilter`：可选，仅返回该 kind（episode/…）；
 * - `minChapter` / `maxChapter`：可选的历史区间过滤；
 * - `excludeIds`：排除已由确定性层注入的 id，避免冗余重复；
 * - `chapterBound`：**是否把 `maxChapter` 当成硬上限**；
 * - 返回空列表表示语料为空或无命中。
 *
 * **"没有上限"与"上限为 0"不能靠同一个值表达**（方案 8.4 最后一项 / T56）：
 *
 * - `chapterBound=false`（默认，兼容既有调用方与基准工具）：`maxChapter` 为 0
 *   或 `null` 时**不过滤**——"0 = 不限"是既有公开行为，基准语料大量依赖它；
 * - `chapterBound=true`：`maxChapter` 是硬上限，`0` 表示"只取覆盖到第 0 章的
 *   内容"，即**一条都不要**。编译器走这条路。
 *
 * @param {string} root - novel 项目根（含 `memory/`）。
 * @param {string[]} queries - 检索意图列表；非字符串与全空白项被丢弃。
 * @param {object} [options] - 选项。
 * @param {number} [options.top_k] - 返回条数上限，默认 3。
 * @param {string|null} [options.kind_filter] - 只返回该 kind。
 * @param {number} [options.min_chapter] - 章区间下界，默认 0（不限制）。
 * @param {number|null} [options.max_chapter] - 章区间上界，默认 0（不限制）。
 * @param {Set<string>|string[]|null} [options.exclude_ids] - 排除的 id。
 * @param {boolean} [options.chapter_bound] - `max_chapter` 是否为硬上限，默认 `false`。
 * @returns {Array<{id: string, kind: string, text: string, score: number, evidence: string}>}
 *   检索项；空语料、无查询或全部分数 `<= 0` 时返回 `[]`。
 */
export function search(root, queries, options = {}) {
  const {
    top_k: topK = 3,
    kind_filter: kindFilter = null,
    min_chapter: minChapter = 0,
    max_chapter: maxChapter = 0,
    exclude_ids: excludeIds = null,
    chapter_bound: chapterBound = false,
  } = options

  const cleanQueries = (queries ?? []).filter(
    (query) => typeof query === 'string' && query.trim(),
  )
  if (cleanQueries.length === 0) {
    return []
  }
  const corpus = buildCorpus(root)
  if (corpus.length === 0) {
    return []
  }

  const exclude = new Set(excludeIds ?? [])
  const terms = tokenize(cleanQueries.join(' '))
  const scores = bm25Scores(corpus, terms)
  const applyMax = chapterBound || (maxChapter !== null && maxChapter !== 0)
  /** @type {Array<{score: number, index: number, doc: CorpusDoc}>} */
  const ranked = []
  for (let index = 0; index < corpus.length; index += 1) {
    const doc = corpus[index]
    if (exclude.has(doc.id)) {
      continue
    }
    if (kindFilter && doc.kind !== kindFilter) {
      continue
    }
    if (minChapter && doc.chapter < minChapter) {
      continue
    }
    if (applyMax && maxChapter !== null && doc.chapter > maxChapter) {
      continue
    }
    if (!(scores[index] > 0)) {
      continue
    }
    ranked.push({ score: scores[index], index, doc })
  }
  ranked.sort((left, right) => (right.score - left.score) || (left.index - right.index))
  return ranked.slice(0, topK).map((entry) => entry.doc.toItem(entry.score))
}

// --------------------------------------------------------------------------
// CLI：python runtime/retrieval.py <novel-root> --query "…" [--top-k N] [--json]
// --------------------------------------------------------------------------

/** CLI 程序的用法行（`argparse` 的 `prog`）。 */
const CLI_USAGE = 'retrieval.py [-h] [--query QUERY] [--top-k TOP_K] [--kind KIND] [--json] root'

/**
 * 解析检索 CLI 参数（`argparse` 的最小等价：一个位置参数 + 三个取值参数 + 一个开关）。
 *
 * 错误文案按 `argparse` 的英文原文照抄，`exitCode` 为 2。
 *
 * @param {string[]} argv - 参数（不含程序名）。
 * @returns {{ok: true, root: string, queries: string[], topK: number, kind: string|null,
 *   asJson: boolean} | {ok: false, message: string}} 解析结果。
 */
export function parseRetrievalArgv(argv) {
  let root = null
  /** @type {string[]} */
  const queries = []
  let topK = 3
  let kind = null
  let asJson = false
  const args = Array.from(argv ?? [])
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]
    if (token === '--query') {
      if (index + 1 >= args.length) {
        return { ok: false, message: 'argument --query: expected one argument' }
      }
      queries.push(args[index + 1])
      index += 1
      continue
    }
    if (token === '--top-k') {
      if (index + 1 >= args.length) {
        return { ok: false, message: 'argument --top-k: expected one argument' }
      }
      const raw = args[index + 1]
      if (!/^[+-]?\d+$/u.test(raw)) {
        return { ok: false, message: `argument --top-k: invalid int value: '${raw}'` }
      }
      topK = Number.parseInt(raw, 10)
      index += 1
      continue
    }
    if (token === '--kind') {
      if (index + 1 >= args.length) {
        return { ok: false, message: 'argument --kind: expected one argument' }
      }
      kind = args[index + 1]
      index += 1
      continue
    }
    if (token === '--json') {
      asJson = true
      continue
    }
    if (token === '-h' || token === '--help') {
      return { ok: false, message: 'help' }
    }
    if (token.startsWith('-') && token !== '-') {
      return { ok: false, message: `unrecognized arguments: ${token}` }
    }
    if (root === null) {
      root = token
      continue
    }
    return { ok: false, message: `unrecognized arguments: ${token}` }
  }
  if (root === null) {
    return { ok: false, message: 'the following arguments are required: root' }
  }
  return { ok: true, root, queries, topK, kind, asJson }
}

/**
 * 跑检索 CLI。
 *
 * 人类可读输出的行与列宽逐字照抄源实现：
 * `[0.123] episode D-001-020  <- memory/details/001-020_details.md` 及其下一行缩进 4 空格的预览；
 * 无命中时打印 `无命中（语料为空或分数为 0）。`。
 * `--json` 分支用 Python `json.dumps(..., ensure_ascii=False, indent=2)` 的等价文本。
 *
 * @param {string[]|null} [argv] - 参数（不含程序名）。
 * @param {{cwd?: string}} [io] - 注入点；相对路径按 `cwd`（默认 `process.cwd()`）解析。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}}
 *   结果对象；参数错误时 `exitCode: 2`、`stdout` 为空、`stderr` 带 `argparse` 风格两行文案。
 */
export function runRetrieval(argv = null, io = {}) {
  configureUtf8Stdio()
  const parsed = parseRetrievalArgv(argv ?? [])
  if (!parsed.ok) {
    if (parsed.message === 'help') {
      return {
        ok: true,
        exitCode: 0,
        stdout: `usage: ${CLI_USAGE}\n\n轻量语义检索（M4，无 embedding 依赖）\n`,
        stderr: '',
        data: null,
      }
    }
    return {
      ok: false,
      exitCode: 2,
      stdout: '',
      stderr: `usage: ${CLI_USAGE}\nretrieval.py: error: ${parsed.message}\n`,
      data: null,
    }
  }
  const root = io.cwd ? join(io.cwd, parsed.root) : parsed.root
  const items = search(root, parsed.queries, {
    top_k: parsed.topK,
    kind_filter: parsed.kind,
  })
  if (parsed.asJson) {
    return {
      ok: true,
      exitCode: 0,
      stdout: `${jsonDumps(items, { indent: '  ' })}\n`,
      stderr: '',
      data: items,
    }
  }
  let stdout = ''
  if (items.length === 0) {
    stdout += '无命中（语料为空或分数为 0）。\n'
  }
  for (const item of items) {
    stdout += `[${item.score.toFixed(3)}] ${item.kind} ${item.id}  <- ${item.evidence}\n`
    stdout += `    ${item.text}\n`
  }
  return { ok: true, exitCode: 0, stdout, stderr: '', data: items }
}

/** 源实现里 CLI 私有函数 `_run_cli` 的别名（返回 `exitCode`，不返回结果对象）。 */
export function runCli(argv = null, io = {}) {
  return runRetrieval(argv, io).exitCode
}

/** 源实现里私有函数的公开别名：`_read_text` / `_split_id_blocks` / `_bm25_scores`。 */
export {
  readText as readTextSig,
  splitIdBlocks as splitIdBlocksCompat,
  bm25Scores as bm25ScoresCompat,
}
