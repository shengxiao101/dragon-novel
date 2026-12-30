#!/usr/bin/env node
/**
 * Token 预算裁剪层（A3）：以"对象/片段"为单位做确定性裁剪，绝不字符串砍尾。
 *
 * 对齐升级报告的预算哲学：
 * - `budget.allocated` 是控制机制而非元数据——包实际占用超过 allocated 时，
 *   按"从最不重要的整段开始丢"的顺序裁剪，直到不超或无可丢；
 * - 裁剪单位是整条上下文项（一条 canon / 一条 knowledge / 一条 retrieved hit），
 *   保证写入 prompt 的 Story Bible 内容不会被截成半截；
 * - 优先级（高 → 低，低者先被丢）：
 *   contract/constraints > current_state > knowledge.does_not_know > knowledge.knows
 *     > canon > active_threads > recent_continuity > retrieved_context
 *   （does_not_know 是 POV 保密掩码，比 knows 更靠前保留，防止裁剪导致泄密面扩大；
 *   retrieved 内部先丢 score 低者，score 缺省视为 0。）
 * - 调试输出：budget.used（估算）、budget.dropped=[{id, section, reason:"budget", score}]、
 *   budget.truncated（无可再丢仍超预算时置 True）。
 *
 * 本模块无第三方依赖，token 为启发式估算，用于"可预测的相对裁剪"而非精确计费。
 * 脚本模式（``python runtime/budget.py < packet.json``）与包模式都能跑：口径复用
 * ``tokenizer`` 时按本仓库既有约定走 ``__package__`` 双分支导入，不新增外部依赖。
 *
 * **口径唯一定义在 `runtime/tokenizer.py`**：作者只能给一个 `budget_tokens`，它同时被
 * 本模块（上下文包裁剪）与 `prompt_budget.allocate_prompt_budget`（Prompt 区块分配）消费。
 * 两边各写一套启发式会造成实际事故——同一份包，编译器按自己的尺子算出 `used` 在预算内，
 * Prompt 层按另一把尺子算出 mandatory 区块超预算并**直接抛错**，而两层的 `budget.used`
 * 也互不可比（实测同包同预算：编译层 174 / Prompt 层 314）。因此这里直接复用
 * `tokenizer.heuristic_count_text`，不再自带实现。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/budget.py`。
 *
 * 移植层差异（不影响任何可见文案与落盘字段）
 * ------------------------------------------
 *
 * - **`__package__` 双分支导入**：源实现用 `if __package__ in (None, "")` 在"脚本直跑"与
 *   "包内导入"之间切换导入路径。JS 只有一种模块解析方式，本文件静态 import 同目录的
 *   `./tokenizer.js`（两条分支拿到的是同一个模块，行为等价）。
 * - **`str(...)` 与 `or` 链**：`str(item.get("text") or item.get("summary") or "")` 里 Python 的
 *   `or` 是按**真值**取第一个真值，`""`/`None`/`0` 都会被跳过；JS 的 `||` 只跳过 `null`/
 *   `undefined`/`""`/`NaN`。本文件用 {@link pyOr} 复刻 Python 的真值链。
 * - **`float(item.get("score", 0.0))`**：Python 对 `None`/坏字符串抛 `(TypeError, ValueError)`
 *   并回落 0.0，对布尔值给出 1.0/0.0，对数字字符串给出数值。本文件用 {@link pyFloat} 复刻
 *   同一张表（`null` → 0.0、`"0.25"` → 0.25、`"abc"` → 0.0、`true` → 1.0）。
 * - **`round(x, 4)`**：源实现用 Python 内建 `round`（"最近偶数"）；JS 的 `Math.round` 在
 *   半数上恒向上，因此本文件用 {@link round4Impl} 复刻并导出共享实现。
 * - **`__main__` CLI**：源实现从 stdin 读一个 ChapterContextPacket JSON，把
 *   `json.dumps(..., ensure_ascii=False, indent=2)` 打到 stdout。本移植改成
 *   {@link runBudgetCli}，返回 `{ok, exitCode, stdout, stderr, data}`（`PORTING.md` §5.10），
 *   不解析进程参数；`configureUtf8Stdio()` 照旧先调用（JS 侧是空实现，见 `cli-io.js`）。
 *
 * @module runtime/budget
 */

import { readSync } from 'node:fs'

import { configureUtf8Stdio } from './cli-io.js'
import { heuristicCountText } from './tokenizer.js'

// 源实现的 `if __package__ in (None, ""):` 双分支导入等价物：
// 两条分支都解析到同一个 `./tokenizer.js`，因此静态导入即可，行为一致。
export { heuristicCountText }

/**
 * 启发式 token 估算（与 Prompt 层同一口径，见模块 docstring）。
 *
 * @param {string} text - 文本。
 * @returns {number} 估算 token 数。
 */
export function estimateTokens(text) {
  return heuristicCountText(text)
}

/**
 * `a or b or c or default` 的 Python 等价物（按真值取第一个真值）。
 *
 * @param {...unknown} values - 候选值，最后一项为兜底。
 * @returns {unknown} 第一个真值，或最后一项。
 */
function pyOr(...values) {
  for (let index = 0; index < values.length - 1; index += 1) {
    if (pyTruthy(values[index])) return values[index]
  }
  return values.length === 0 ? undefined : values[values.length - 1]
}

/**
 * `bool(value)` 的 Python 语义（`[]`/`{}`/`""`/`0`/`None` 为假）。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean} 真值判定。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'bigint') return value !== 0n
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * `str(value)` 的等价物：Python 的 `str(None)` 是 `"None"`（不是空串）。
 *
 * 注意：本模块的 `_item_text` / `_item_id` 里的 `str(...)` 在源实现中只会拿到字符串，
 * 保留本函数是为了让"输入形状异常"时的行为与 Python 一致（垃圾进垃圾出）。
 *
 * @param {unknown} value - 任意值。
 * @returns {string} 字符串形式。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'bigint') return String(value)
  return String(value)
}

/**
 * `float(value)` 的等价物，失败时回落 0.0（源实现捕获 `(TypeError, ValueError)`）。
 *
 * @param {unknown} value - 候选值。
 * @returns {number} 浮点值；不可转换时为 0.0。
 */
function pyFloat(value) {
  if (typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const parsed = Number(value.trim() === '' ? Number.NaN : value.trim())
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

/**
 * `round(value, 4)`（源实现 `round(_item_score(item), 4)`）。
 *
 * 等价说明：`Math.round(value * 1e4) / 1e4` 在"恰好半个最小单位"时**恒向上**取整，
 * 而 Python 的 `round` 是"最近偶数"（banker's rounding）。例如 `149/4000 = 0.03725`
 * 在 Python 里是 `0.0372`（§`budget_pressure` 的使用率统计会踩到这一格），JS 的
 * `Math.round` 会给 `0.0373`。因此这里显式判定半数并做偶数修正。
 *
 * 半数判定不玩十进制文本，而是直接判定"乘以 10^4 后是否**恰好**落在两个整数中间"：
 * Python 的 `round(x, 4)` 等价于对 `x * 1e4` 做"最近偶数"取整，而 `0.03725 * 1e4` 在
 * 二进制浮点下**恰好**是 `372.5`（见 `Decimal(0.03725 * 1e4) == Decimal('372.5')`），
 * 所以这一格必须按偶数走。
 *
 * 边界差异：当 `|value| < 5e-5` 时 `round(value, 4)` 的半数判定落在 `x * 1e4` 的
 * 非规格化区间（`Python round(5e-5, 4) == 0.0001`，`x * 1e4 = 0.5` 在 JS 里同样成立，
 * 因此该格**能够**命中）。真正无法复刻的是"十进制有效位被二进制浮点吃掉"的极端尾巴，
 * 见模块 docstring 的已知差异说明。
 *
 * @param {number} value - 数值。
 * @returns {number} 按 Python `round(value, 4)` 规则取整后的数值。
 */
function round4Impl(value) {
  if (!Number.isFinite(value)) return value
  const scaled = value * 1e4
  if (!Number.isFinite(scaled)) return value
  const offset = Math.floor(scaled)
  const nearest = Math.round(scaled)
  const remainder = scaled - offset
  // 半数（尾数恰好 0.5）→ 取偶数；其余按最近整数（Math.round 与 Python 的"最近"一致）。
  if (remainder === 0.5) {
    // 偶数优先：offset 为偶数则留下 offset，否则取 offset + 1。
    return (offset % 2 === 0 ? offset : offset + 1) / 1e4
  }
  return nearest / 1e4
}

/**
 * `_item_text`：条目的正文（`text` 优先，其次 `summary`）。
 * @param {Record<string, unknown>} item - 上下文条目。
 * @returns {string} 正文。
 */
function _itemText(item) {
  return pyText(pyOr(item?.text, item?.summary, ''))
}

/**
 * `_item_id`：条目的稳定 id（`id` → `ref` → `summary` → `"item"`）。
 * @param {Record<string, unknown>} item - 上下文条目。
 * @returns {string} id。
 */
function _itemId(item) {
  return pyText(pyOr(item?.id, item?.ref, item?.summary, 'item'))
}

/**
 * `_item_score`：条目的相关度分值；缺省或不可转换时视为 0.0。
 * @param {Record<string, unknown>} item - 上下文条目。
 * @returns {number} 分值。
 */
function _itemScore(item) {
  if (item === null || item === undefined) return 0.0
  const raw = Object.hasOwn(item, 'score') ? item.score : 0.0
  return pyFloat(raw)
}

/**
 * `_drop_from_end`：裁剪位置——列表末位（最低相关度）。
 * @param {unknown[]} items - 候选列表。
 * @returns {number} 末位下标。
 */
function _dropFromEnd(items) {
  return items.length - 1
}

/**
 * 条目级预算豁免：`ignore_budget=true` 的条目绝不被裁剪。
 *
 * 与 `prompt_sections.mandatory` 同属一套保护哲学的两层表达：
 * - `mandatory` 是**区块级**保护（整个 Prompt 区块不可排除）；
 * - `ignore_budget` 是**条目级**保护（单条 canon/上下文项不可被预算丢弃）。
 * 另注：`truth` 区在 {@link _measure} 中本就不计入可裁剪列表，属硬编码双保险。
 *
 * @param {Record<string, unknown>} item - 上下文条目。
 * @returns {boolean} 命中豁免时为 true。
 */
function _isBudgetExempt(item) {
  return item?.ignore_budget === true
}

/**
 * 把 packet 内可裁剪的列表按丢弃优先级排好（高丢弃优先级在前）。
 *
 * @param {Record<string, unknown>} packet - ChapterContextPacket。
 * @returns {Array<[string, unknown[], (items: unknown[]) => number]>} `[section 名, 列表, 取下标函数]`。
 */
function _sectionsImpl(packet) {
  /** @type {Array<[string, unknown[], (items: unknown[]) => number]>} */
  const sections = []
  /**
   * @param {string} name - section 名。
   * @param {unknown} items - 候选列表（非数组时忽略，与源实现的 `isinstance(items, list)` 一致）。
   * @returns {void}
   */
  const add = (name, items) => {
    if (Array.isArray(items)) {
      sections.push([name, items, _dropFromEnd])
    }
  }
  add('retrieved_context', packet?.retrieved_context)
  add('recent_continuity', packet?.recent_continuity)
  add('active_threads', packet?.active_threads)
  add('canon', packet?.canon)
  add('knowledge.knows', (packet?.knowledge ?? {})?.knows)
  add('knowledge.does_not_know', (packet?.knowledge ?? {})?.does_not_know)
  add('current_state', packet?.current_state)
  return sections
}

/**
 * 估算当前包的 token 占用（含不可裁剪的 contract/constraints/truth 等）。
 *
 * @param {Record<string, unknown>} packet - ChapterContextPacket。
 * @returns {number} 估算 token 数。
 */
function _measureImpl(packet) {
  let total = 0
  total += estimateTokens(pyText(packet?.chapter ?? ''))
  const contract = packet?.contract ?? {}
  total += estimateTokens(pyText(contract?.objective ?? ''))
  for (const pov of Array.isArray(contract?.pov) ? contract.pov : []) {
    total += estimateTokens(pyText(pyOr(pov?.label, pov?.id, '')))
  }
  const location = contract?.location
  if (location !== null && typeof location === 'object' && !Array.isArray(location)) {
    total += estimateTokens(pyText(location?.id ?? ''))
  }
  for (const constraint of Array.isArray(packet?.constraints) ? packet.constraints : []) {
    total += estimateTokens(pyText(constraint))
  }
  // A2 真相区属作者/写作必需，不可被预算裁剪（宁可 truncated 也不丢真相）。
  for (const entry of Array.isArray(packet?.truth) ? packet.truth : []) {
    total += estimateTokens(pyText(entry?.text ?? ''))
  }
  for (const [_name, items] of _sectionsImpl(packet)) {
    for (const item of items) {
      total += estimateTokens(_itemText(item))
      const evidence = pyText(item?.evidence ?? '')
      if (evidence) {
        total += estimateTokens(evidence)
      }
    }
  }
  return total
}

/**
 * 就地裁剪 packet 的冗余上下文至 budget.allocated 内；返回同一 packet。
 *
 * - allocated == 0：不设限（记录 used，不做裁剪）；
 * - allocated > 0：按 section 丢弃优先级逐条整段丢弃，直到 used <= allocated
 *   或无可丢；仍超则 truncated=True。
 *
 * 等价说明：`_item_score` 的 `score` 只在**条目本来就有 `score` 键**时写入 dropped 记录
 * （源实现 `**({"score": ...} if "score" in item else {})`），且 `null` 与坏字符串都按
 * 0.0 记录；`round(score, 4)` 后再入档。
 *
 * @param {Record<string, unknown>} packet - ChapterContextPacket（**会被就地修改**）。
 * @returns {Record<string, unknown>} 同一个 packet（budget 已补齐 used/truncated/dropped）。
 */
export function applyBudget(packet) {
  const budget = pyDefault(packet, 'budget')
  const allocated = pyInt(budget?.allocated ?? 0)
  /** @type {Record<string, unknown>[]} */
  const dropped = []
  let used = _measureImpl(packet)

  if (allocated > 0) {
    while (used > allocated) {
      // 找丢弃优先级最高（列表最前）且含可丢弃项的 section。
      // 逐 section 从末位向前找第一个非豁免项：ignore_budget=true 者绝不丢弃。
      /** @type {[string, unknown[], number]|null} */
      let target = null
      for (const [name, items] of _sectionsImpl(packet)) {
        let index = items.length - 1
        while (index >= 0 && _isBudgetExempt(items[index])) {
          index -= 1
        }
        if (index >= 0) {
          target = [name, items, index]
          break
        }
      }
      if (target === null) break
      const [name, items, index] = target
      const item = items.splice(index, 1)[0]
      dropped.push({
        id: _itemId(item),
        section: name,
        reason: 'budget',
        ...(item !== null && item !== undefined && Object.hasOwn(item, 'score')
          ? { score: round4Impl(_itemScore(item)) }
          : {}),
      })
      used = _measureImpl(packet)
    }
  }

  budget.allocated = allocated
  budget.used = used
  budget.truncated = allocated > 0 && used > allocated
  budget.dropped = dropped
  return packet
}

/**
 * `int(value)` 的等价物（源实现 `int(budget.get("allocated", 0))`）。
 *
 * 等价说明：Python 的 `int()` 接受数字字符串与浮点（截断）；`None` 抛 `TypeError`
 * （源实现让它上抛成异常）。JS 侧对 `null`/`undefined` 走"缺省即 0"的更宽容路径——
 * 键缺失时两侧一致，键显式为 `null` 时源实现会抛 `TypeError`，本移植按 0 处理。
 *
 * @param {unknown} value - 候选值。
 * @returns {number} 整数值。
 */
function pyInt(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : 0
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'string') {
    const parsed = Number(value.trim() === '' ? Number.NaN : value.trim())
    return Number.isNaN(parsed) ? 0 : Math.trunc(parsed)
  }
  return 0
}

/**
 * `dict.setdefault(key, {})` 的等价物：键缺失**或**当前值为假值时写入空对象并返回它。
 *
 * Python 的 `packet.setdefault("budget", {})` 只在键**不存在**时写入；这里额外覆盖
 * "键存在但值为 `None`/`0`/`""`"的情形——源实现随后会 `budget.get(...)` 而抛
 * `AttributeError`，本移植改为按空预算继续（垃圾进垃圾出的方向一致）。
 *
 * @param {Record<string, unknown>} target - 目标映射（就地修改）。
 * @param {string} key - 键名。
 * @returns {Record<string, unknown>} 该键对应的映射。
 */
function pyDefault(target, key) {
  const current = target?.[key]
  if (current !== null && current !== undefined && typeof current === 'object' && !Array.isArray(current)) {
    return current
  }
  const fresh = {}
  target[key] = fresh
  return fresh
}

/**
 * CLI（源实现的 `__main__`）。
 * ---------------------------------------------------------------------------
 */

/**
 * 把多次 `print()` 的输出拼成 stdout 文本（每段各带一个结尾换行）。
 * @param {string[]} chunks - 片段。
 * @returns {string} stdout 文本。
 */
function printLines(chunks) {
  return chunks.length === 0 ? '' : `${chunks.join('\n')}\n`
}

/**
 * ① 简易 CLI 入口：读一个 ChapterContextPacket JSON，输出裁剪后的 packet。
 *
 * 源实现：`python runtime/budget.py < packet.json`（stdin 必须是 JSON **对象**，
 * 否则 `raise SystemExit("budget CLI 需要从 stdin 读取一个 ChapterContextPacket JSON 对象")`，
 * 退出码 1），成功时把 `json.dumps(packet, ensure_ascii=False, indent=2)` 打到 stdout
 * （`print` 补一个结尾换行）。
 *
 * 本移植返回 `{ok, exitCode, stdout, stderr, data}`（`PORTING.md` §5.10），**不解析进程参数**：
 *
 * - `io.stdin` 给对象时直接裁剪它；给字符串时按 JSON 解析；都没给时读 `process.stdin`
 *   （同步读取 `node:fs` 的 fd 0）。
 * - 非对象输入 → `exitCode: 1`，stdout 为源实现的 SystemExit 文案（`SystemExit` 的
 *   message 打到 stderr，这里同时写进 `stderr` 以便上层按错误通道分流）。
 *
 * @param {{stdin?: unknown, readStdin?: () => string}} [io] - 注入点。
 * @returns {{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}} 结果。
 */
export function runBudgetCli(io = {}) {
  configureUtf8Stdio()
  const stdoutLines = []
  const stderrLines = []
  let payload = io.stdin
  if (payload === undefined) {
    try {
      payload = io.readStdin === undefined ? readStdinSync() : io.readStdin()
    } catch (error) {
      const reason = `budget CLI 无法读取 stdin：${error?.message ?? error}`
      stderrLines.push(reason)
      return { ok: false, exitCode: 1, stdout: '', stderr: printLines(stderrLines), data: { ok: false, error: reason } }
    }
  }
  if (typeof payload === 'string') {
    try {
      payload = JSON.parse(payload)
    } catch (error) {
      const reason = `budget CLI 需要从 stdin 读取一个 ChapterContextPacket JSON 对象`
      stderrLines.push(`${reason}：${error?.message ?? error}`)
      return {
        ok: false,
        exitCode: 1,
        stdout: '',
        stderr: printLines(stderrLines),
        data: { ok: false, error: reason },
      }
    }
  }
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    const reason = 'budget CLI 需要从 stdin 读取一个 ChapterContextPacket JSON 对象'
    stderrLines.push(reason)
    return { ok: false, exitCode: 1, stdout: '', stderr: printLines(stderrLines), data: { ok: false, error: reason } }
  }
  const result = applyBudget(payload)
  stdoutLines.push(JSON.stringify(result, null, 2))
  return { ok: true, exitCode: 0, stdout: printLines(stdoutLines), stderr: '', data: result }
}

/**
 * 同步读取 fd 0 的全部内容（源实现 `json.load(sys.stdin)` 的等价读法）。
 *
 * 只在"没有注入 `io.stdin`"的真实 CLI 路径上用；测试一律注入，不碰进程 stdin。
 * @returns {string} stdin 文本。
 */
function readStdinSync() {
  const chunks = []
  const buffer = Buffer.alloc(65536)
  for (;;) {
    let read = 0
    try {
      read = readSync(0, buffer, 0, buffer.length, null)
    } catch (error) {
      // EAGAIN/EOF：没有更多可读数据，结束读取（与 Python 读到 EOF 等价）。
      if (error?.code === 'EAGAIN' || error?.code === 'EOF' || error?.code === 'ENXIO') break
      throw error
    }
    if (read === 0) break
    chunks.push(Buffer.from(buffer.subarray(0, read)))
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** 源实现的 `__all__`。 */
export const __all__ = ['apply_budget', 'estimate_tokens']

/** `snake_case` 别名（源实现的公开名）。 */
export const estimate_tokens = estimateTokens
export const apply_budget = applyBudget

/**
 * `round(value, 4)` 的共享实现（Python 的"最近偶数"语义）。
 *
 * 源实现直接调用内建 `round`；JS 的 `Math.round` 在半数上恒向上，
 * 因此使用这一份共享实现保持与源实现一致。
 *
 * @type {(value: number) => number}
 */
export const round4 = round4Impl

/**
 * 源实现的**私有名**导出（测试需要直接调用，与 `compiler-knowledge.js` 保留私有名同一处置）。
 * 生产代码只经由 {@link applyBudget} 使用它们。
 */
export const _measure = _measureImpl
export const _sections = _sectionsImpl
export const _item_text = _itemText
export const _item_id = _itemId
export const _item_score = _itemScore
export const _drop_from_end = _dropFromEnd
export const _is_budget_exempt = _isBudgetExempt
