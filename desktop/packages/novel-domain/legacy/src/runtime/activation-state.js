/**
 * M8.5 章级时效状态：Story Bible 条目的 delay / cooldown / sticky 过滤与推进。
 *
 * 设计来源：SillyTavern 的 World Info 限时效果（sticky / cooldown / delay），
 * 但语义从「轮」换算到「章」：
 *
 * - `sticky_chapters`   激活后 N 章内持续注入（即使关键词不再命中）
 * - `cooldown_chapters` 结束后静默 N 章，防止同一设定反复挤占上下文预算
 * - `delay_until_chapter` 第 N 章之后才允许激活（后置揭露、防剧透）
 *
 * 本模块是**纯函数优先**的：`applyTimedEffects` 不读文件、不写文件、无副作用，
 * 状态由调用方持有并可在提交成功后落盘；同 `(entries, state, chapter)` 重复调用
 * 结果逐字节一致（幂等）。
 *
 * 状态结构（`memory/state/activation.json`）::
 *
 *     {
 *       "version": 1,
 *       "entries": {
 *         "CHAR-SULI": {
 *           "last_activated_chapter": 147,
 *           "sticky_until": 150,
 *           "cooldown_until": 155,
 *           "activation_count": 12
 *         }
 *       }
 *     }
 *
 * 过滤顺序严格对齐 SillyTavern 的短路顺序（delay 最高优先）：
 *
 * 1. `chapter < delay_until_chapter`            -> 压制（delay）
 * 2. `chapter <= cooldown_until` 且非 sticky    -> 压制（cooldown）
 * 3. `chapter <= sticky_until`                  -> 强制激活（sticky，绕过关键词）
 * 4. 其余                                       -> 走正常关键词流程
 *
 * 向后兼容：三个字段全部可选，缺省即「不启用」；旧条目（无 `activation` 或
 * 无时效字段）行为与升级前完全一致。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/activation_state.py`。
 *
 * 移植层差异（不影响任何可见文案与落盘字段）：
 *
 * - Python 的元组返回（`entry_timing`）在这里是等长数组；`apply_timed_effects` 返回
 *   `[filtered, newState]`，两元素顺序与源实现一致。
 * - `json.dump(..., ensure_ascii=False, indent=2)` + `"\n"` 由 `python-json` 的
 *   `dumps({sortKeys: false, indent: '  ', trailingNewline: true})` 复现：键序**不排序**
 *   （`version` 在前，`entries` 按键码点序排），与源实现逐字节相同。
 * - `atomicWriteText` 已经是"同目录临时文件 → flush → fsync → rename"，等价于源实现的
 *   `NamedTemporaryFile + flush + fsync + os.replace`。
 * - `int(str)` 只接受 ASCII 十进制（允许 `+`/`-` 与 Python 允许的数字间下划线）；
 *   Unicode 数字（`int("٥")` 在 Python 里是 5）不认，会退化成"未设置"。
 * - 源实现直接 `raise ValueError`，这里抛 {@link ActivationStateError}（JS 无 `ValueError`），
 *   `message` 逐字照抄。
 *
 * @module runtime/activation-state
 */

import { readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { atomicWriteText, compareCodePoints, dumps, parseJson } from '../lib/dsh.js'
import { withFileLock } from './locking.js'

/** 源实现的导出清单（`__all__`），按本包命名规则映射为 camelCase。 */
export const __all__ = [
  'STATE_RELATIVE_PATH',
  'advanceState',
  'applyTimedEffects',
  'branchStateOverlay',
  'emptyState',
  'entryTiming',
  'loadState',
  'loadStateFromMapping',
  'resolveStateForBranch',
  'saveState',
  'statePath',
  'updateState',
]

/**
 * 状态文件相对项目根的位置（memory 之外，属于运行时状态）。
 * @type {ReadonlyArray<string>}
 */
export const STATE_RELATIVE_PATH = Object.freeze(['memory', 'state', 'activation.json'])

/** 跨进程锁的等待上限：并发写同一状态时在这里排队，超时给出可诊断的报错。 */
export const LOCK_TIMEOUT = 15.0

// 允许的压制原因（供调用方/测试断言，避免魔法字符串散落）。
/** delay：尚未到允许激活的章号。 */
export const SUPPRESS_DELAY = 'delay'
/** cooldown：上一轮激活后的静默期。 */
export const SUPPRESS_COOLDOWN = 'cooldown'
/** sticky：上一轮激活后的持续注入窗口。 */
export const ACTIVATE_STICKY = 'sticky'

/** Python `int(str)` 认的 ASCII 十进制子集（含数字间的下划线）。 */
const PY_INT_RE = /^[+-]?[0-9](?:_?[0-9])*$/

/**
 * 非法参数（源实现直接 `raise ValueError`，这里保留"按类型分支"的错误类）。
 */
export class ActivationStateError extends Error {
  /**
   * @param {string} message - 中文原因（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'ActivationStateError'
  }
}

/**
 * `isinstance(value, Mapping)` 的近似判定。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是普通对象（非 null、非数组）时为 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * `dict.get(key, fallback)`：键不存在时给 `fallback`。
 * @param {unknown} object - 映射。
 * @param {string} key - 键。
 * @param {unknown} fallback - 缺省值。
 * @returns {unknown} 取值结果。
 */
function getOr(object, key, fallback) {
  if (!isMapping(object)) return fallback
  return Object.hasOwn(object, key) ? object[key] : fallback
}

/**
 * 码点序升序排序（Python `sorted()` 的等价物）。
 * @param {Iterable<string>} values - 待排序的字符串。
 * @returns {string[]} 新数组。
 */
function sortedStrings(values) {
  return [...values].sort(compareCodePoints)
}

/**
 * `Path(root).resolve()` + 状态文件相对段的拼接。
 * @param {string|{toString: () => string}} root - 项目根（字符串或路径对象）。
 * @returns {string} 状态文件绝对路径。
 */
export function statePath(root) {
  return join(resolve(String(root)), ...STATE_RELATIVE_PATH)
}

/**
 * `Path.is_file()` 的等价判断：任何出错都算"不是文件"，不抛。
 * @param {string} path - 文件路径。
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
 * 把任意值规范化为整数；bool 与不可解析值一律返回 `None`（= 字段无效/未设置）。
 *
 * @param {unknown} value - 任意值。
 * @param {number|null} [minimum] - 下限；低于下限按"未设置"处理。
 * @returns {number|null} 整数或 `null`。
 * @remarks 只接受整数与十进制字符串；`1.0`（JS 里与 `1` 同形但源实现是 float）在
 *   Python 里不在 `isinstance(value, int)` 内，因此这里同样只接受 `Number.isInteger`。
 */
function normalizeInt(value, minimum = null) {
  let number
  if (typeof value === 'boolean') return null
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) return null
    number = value
  } else if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim()
    if (!PY_INT_RE.test(text)) return null
    number = Number(text.replace(/_/gu, ''))
    if (!Number.isFinite(number) || !Number.isInteger(number)) return null
  } else {
    return null
  }
  if (minimum !== null && number < minimum) return null
  return number
}

/**
 * 返回一个全新的空状态（深拷贝安全，每次调用都是独立对象）。
 * @returns {{version: number, entries: Record<string, unknown>}} 空状态。
 */
export function emptyState() {
  return { version: 1, entries: {} }
}

/**
 * 从条目的 `activation` 中读取 `[sticky, cooldown, delay]`。
 *
 * - 缺省/非法值 -> `0 / 0 / null`（等价于不启用），保证旧条目行为不变。
 * - `delay_until_chapter` 允许为 1 起；已设置时最小按 1 处理。
 *
 * @param {unknown} entry - Story Bible 条目。
 * @returns {[number, number, number|null]} 时效三元组。
 */
export function entryTiming(entry) {
  const activation = isMapping(entry) ? entry.activation : null
  if (!isMapping(activation)) return [0, 0, null]
  const sticky = normalizeInt(getOr(activation, 'sticky_chapters', null), 0) ?? 0
  const cooldown = normalizeInt(getOr(activation, 'cooldown_chapters', null), 0) ?? 0
  const delay = normalizeInt(getOr(activation, 'delay_until_chapter', null), 1)
  return [sticky, cooldown, delay]
}

/** 源实现的同名 snake_case 别名。 */
export const entry_timing = entryTiming

/**
 * 把状态载荷规范化为规范形状（`loadState` / `loadStateFromMapping` 共享）。
 *
 * @param {unknown} payload - 已解析的 JSON 值或内存字典。
 * @returns {{version: number, entries: Record<string, Record<string, number>>}} 规范状态。
 */
function normalizeStatePayload(payload) {
  if (!isMapping(payload)) return emptyState()
  const rawEntries = getOr(payload, 'entries', null)
  const entries = isMapping(rawEntries) ? rawEntries : {}
  const normalized = {}
  for (const [entryId, record] of Object.entries(entries)) {
    if (entryId === '' || !isMapping(record)) continue
    normalized[entryId] = {
      last_activated_chapter: normalizeInt(getOr(record, 'last_activated_chapter', null), 0) ?? 0,
      sticky_until: normalizeInt(getOr(record, 'sticky_until', null), 0) ?? 0,
      cooldown_until: normalizeInt(getOr(record, 'cooldown_until', null), 0) ?? 0,
      activation_count: normalizeInt(getOr(record, 'activation_count', null), 0) ?? 0,
    }
  }
  return { version: normalizeInt(getOr(payload, 'version', null), 1) ?? 1, entries: normalized }
}

/**
 * 从内存字典规范化状态（不读文件），与 {@link loadState} 同规则。
 * @param {unknown} payload - 状态对象（可为 `null`）。
 * @returns {{version: number, entries: Record<string, Record<string, number>>}} 规范状态。
 */
export function loadStateFromMapping(payload) {
  return normalizeStatePayload(payload)
}

/** 源实现的同名 snake_case 别名。 */
export const load_state_from_mapping = loadStateFromMapping

/**
 * 读取时效状态；文件缺失或损坏时退化为空状态（绝不抛错，保证编译可降级）。
 *
 * @param {string|{toString: () => string}} root - 项目根。
 * @returns {{version: number, entries: Record<string, Record<string, number>>}} 规范状态。
 * @remarks 读取按 `utf-8-sig`（剥 BOM），与源实现一致；顶层的非对象值、`entries`
 *   的非对象值、以及非对象的记录行一律按"没有"处理。
 */
export function loadState(root) {
  const path = statePath(root)
  if (!isFile(path)) return emptyState()
  let payload
  try {
    payload = parseJson(readFileSync(path, 'utf8')).value
  } catch {
    return emptyState()
  }
  return normalizeStatePayload(payload)
}

/** 源实现的同名 snake_case 别名。 */
export const load_state = loadState

/**
 * 原子写入时效状态（同目录临时文件 + flush + fsync + rename）。
 *
 * 键序固定、缩进固定、以 `\n` 收尾，保证同状态两次写出逐字节一致。
 *
 * 注意：本函数只保证**不写坏**，不保证**不丢更新**——调用方若自行
 * `loadState` → 改 → `saveState`，两个进程并发时后写的会覆盖先写的。
 * 需要"读-改-写"安全时用 {@link updateState}。
 *
 * @param {string|{toString: () => string}} root - 项目根。
 * @param {unknown} state - 状态对象。
 * @returns {void}
 * @throws {Error} 写入失败时（`atomicWriteText` 抛 `WRITE_FAILED`）。
 * @remarks `state.entries` 里非对象的记录行按空对象写出（源实现的 `dict(record)`
 *   会抛 `ValueError`；正常路径上记录只来自本模块的 `loadState` / `applyTimedEffects`）。
 */
export function saveState(root, state) {
  const path = statePath(root)
  const rawEntries = getOr(state, 'entries', null)
  const sourceEntries = isMapping(rawEntries) ? rawEntries : {}
  const entries = {}
  for (const entryId of sortedStrings(Object.keys(sourceEntries))) {
    const record = sourceEntries[entryId]
    entries[String(entryId)] = isMapping(record) ? { ...record } : {}
  }
  const payload = {
    version: normalizeInt(getOr(state, 'version', null), 1) ?? 1,
    entries,
  }
  const text = dumps(payload, { sortKeys: false, indent: '  ', trailingNewline: true })
  atomicWriteText(path, text)
}

/** 源实现的同名 snake_case 别名。 */
export const save_state = saveState

/**
 * 在跨进程锁内完成"读 → 改 → 写"，返回写入后的状态。
 *
 * `mutator` 收到当前状态，返回要写入的状态；返回 `None` 表示不改（不写盘）。
 *
 * 为什么需要它：`loadState` → 改 → `saveState` 这条链路在并发下会**丢更新**
 * ——两个进程各自读到同一份旧状态，各改一处，整份写回，后写的把先写的盖掉。
 * （原子替换只防"写坏"，不防"覆盖"。）持锁期间重读，保证改的是最新版本。
 *
 * @param {string|{toString: () => string}} root - 项目根。
 * @param {(state: Record<string, unknown>) => unknown} mutator - 读-改回调；
 *   返回 `null`/`undefined` 表示不写盘（返回当前状态）。
 * @param {{timeout?: number}} [options] - `timeout` 为取锁预算（秒），默认 {@link LOCK_TIMEOUT}。
 * @returns {Record<string, unknown>} 写入后（或跳过写入时读到）的状态。
 * @throws {LockError|LockTimeout} 取锁失败时（见 `./locking.js`）。
 */
export function updateState(root, mutator, options = {}) {
  const timeout = options.timeout ?? LOCK_TIMEOUT
  const path = statePath(root)
  return withFileLock(path, { timeout }, () => {
    const current = loadState(root)
    const updated = mutator(current)
    if (updated === null || updated === undefined) return current
    saveState(root, updated)
    return loadState(root)
  })
}

/** 源实现的同名 snake_case 别名。 */
export const update_state = updateState

/**
 * 取某条目在状态里的记录（缺项一律空对象，不做类型容忍）。
 * @param {unknown} state - 状态对象。
 * @param {string} entryId - 条目 ID。
 * @returns {Record<string, unknown>} 记录或空对象。
 */
function recordOf(state, entryId) {
  const entries = isMapping(state) ? state.entries : null
  if (!isMapping(entries)) return {}
  const record = entries[entryId]
  return isMapping(record) ? record : {}
}

/**
 * 按 SillyTavern 短路顺序给出单个条目的时效判定。
 *
 * 返回 `[decision, reason]`，decision ∈ `{"suppress", "sticky", "normal"}`。
 * 判定只依赖 entry 的静态时效字段与 record 的历史水位，与调用次数无关（幂等）。
 *
 * @param {unknown} entry - Story Bible 条目。
 * @param {unknown} record - 状态里的记录。
 * @param {number} chapter - 当前章号（已规范化的非负整数）。
 * @returns {['suppress'|'sticky'|'normal', string]} 判定与原因码。
 */
function decide(entry, record, chapter) {
  const [stickyCount, cooldownCount, delay] = entryTiming(entry)
  if (stickyCount === 0 && cooldownCount === 0 && delay === null) return ['normal', '']
  if (delay !== null && chapter < delay) return ['suppress', SUPPRESS_DELAY]
  const stickyUntil = normalizeInt(getOr(record, 'sticky_until', null), 0) ?? 0
  const cooldownUntil = normalizeInt(getOr(record, 'cooldown_until', null), 0) ?? 0
  if (chapter <= stickyUntil) return ['sticky', ACTIVATE_STICKY]
  if (chapter <= cooldownUntil) return ['suppress', SUPPRESS_COOLDOWN]
  return ['normal', '']
}

/**
 * 对候选条目做 delay/cooldown/sticky 过滤，并返回本轮推进后的**新**状态。
 *
 * - 不修改入参 `entries` / `state`（纯函数），返回的条目是浅拷贝 + 追加字段。
 * - 被压制的条目直接移出列表（源实现在该分支构造了带 `suppressed` /
 *   `suppressed_reason` 的副本后立刻 `continue`，那个副本被丢弃——这里保持同等行为：
 *   条目只是不出现在结果里）。
 * - 生效（sticky 或正常激活）的条目更新 `last_activated_chapter` /
 *   `sticky_until` / `cooldown_until` / `activation_count`。
 *
 * 幂等性：同 `(entries, state, chapter)` 重复调用返回完全相同的
 * `[filtered, newState]`——因为判定基于状态水位而非调用次数，
 * 而本函数不会对 `state` 做「每章 +1」式推进。真正的跨章推进由
 * {@link advanceState} 在章节提交成功后执行。
 *
 * @param {Iterable<unknown>} entries - 候选条目（非对象项与无 ID 项被跳过）。
 * @param {unknown} state - 当前时效状态（只读）。
 * @param {number} chapter - 当前章号。
 * @returns {[Record<string, unknown>[], {version: number, entries: Record<string, Record<string, number>>}]}
 *   过滤后的条目与新状态。
 * @throws {ActivationStateError} `chapter` 不是非负整数时（源实现 `raise ValueError`）。
 */
export function applyTimedEffects(entries, state, chapter) {
  const chapterValue = normalizeInt(chapter, 0)
  if (chapterValue === null) throw new ActivationStateError('chapter 必须是非负整数')

  const stateEntries = isMapping(state) ? state.entries : null
  const sourceEntries = isMapping(stateEntries) ? stateEntries : {}
  const newEntries = {}
  for (const key of sortedStrings(Object.keys(sourceEntries))) {
    const value = sourceEntries[key]
    if (!isMapping(value)) continue
    newEntries[String(key)] = { ...value }
  }
  const newState = {
    version: normalizeInt(getOr(state, 'version', null), 1) ?? 1,
    entries: newEntries,
  }

  const filtered = []
  const seen = new Set()
  for (const entry of entries) {
    if (!isMapping(entry)) continue
    const entryId = entry.id
    if (typeof entryId !== 'string' || entryId === '' || seen.has(entryId)) continue
    seen.add(entryId)
    const record = recordOf(state, entryId)
    const [decision, _reason] = decide(entry, record, chapterValue)

    if (decision === 'suppress') {
      // 源实现在此构造 `{...entry, suppressed: true, suppressed_reason: <reason>}` 后直接
      // continue——该副本被丢弃（条目只是移出列表），这里不追加，行为一致。
      continue
    }

    // 旧条目（三个时效字段全缺省）完全不参与时效状态：既不压制也不记水位，
    // 保证升级前后行为逐字节一致。
    const [stickyCount, cooldownCount, delay] = entryTiming(entry)
    if (stickyCount === 0 && cooldownCount === 0 && delay === null) {
      filtered.push({ ...entry })
      continue
    }

    const result = { ...entry }
    if (decision === 'sticky') result.forced_sticky = true

    // 生效：更新本条目水位（sticky 由静态字段续期，cooldown 由静态字段设定）。
    const previous = Object.hasOwn(newState.entries, entryId) ? newState.entries[entryId] : {}
    const previousCount = normalizeInt(getOr(previous, 'activation_count', 0)) ?? 0
    newState.entries[entryId] = {
      last_activated_chapter: chapterValue,
      sticky_until: stickyCount > 0 ? chapterValue + stickyCount : 0,
      cooldown_until: stickyCount + cooldownCount > 0 ? chapterValue + stickyCount + cooldownCount : 0,
      activation_count: previousCount + 1,
    }
    filtered.push(result)
  }

  return [filtered, newState]
}

/** 源实现的同名 snake_case 别名。 */
export const apply_timed_effects = applyTimedEffects

/**
 * 只推进指定条目（不返回过滤结果）——供 commit 成功后按「本章实际激活集」落盘。
 *
 * 与 {@link applyTimedEffects} 复用同一套水位计算，保证两条路径结果一致。
 *
 * @param {unknown} state - 当前时效状态（只读）。
 * @param {Iterable<unknown>} entries - 本章实际激活的条目。
 * @param {number} chapter - 当前章号。
 * @returns {{version: number, entries: Record<string, Record<string, number>>}} 推进后的新状态。
 * @throws {ActivationStateError} `chapter` 不是非负整数时。
 */
export function advanceState(state, entries, chapter) {
  const [, advanced] = applyTimedEffects(entries, state, chapter)
  return advanced
}

/** 源实现的同名 snake_case 别名。 */
export const advance_state = advanceState

/**
 * 把主干时效状态与分支 overlay 合并（分支得到自己的副本，不污染主干）。
 *
 * overlay 形如 `{"entries": {"CHAR-SULI": {...}}}`，语义是覆盖/新增单条记录。
 *
 * @param {unknown} formalState - 主干状态（可为 `null`）。
 * @param {unknown} branchOverlay - 分支 overlay（可为 `null`）。
 * @returns {{version: number, entries: Record<string, Record<string, unknown>>}} 合并后的**新**状态。
 * @remarks 入口先经 {@link loadStateFromMapping} 规范化并**深拷贝一层**，
 *   因此修改返回值不会改动 `formalState`。
 */
export function resolveStateForBranch(formalState, branchOverlay) {
  const base = loadStateFromMapping(formalState)
  const overlayEntries = isMapping(branchOverlay) ? branchOverlay.entries : null
  if (!isMapping(overlayEntries)) return base
  for (const entryId of sortedStrings(Object.keys(overlayEntries))) {
    const record = overlayEntries[entryId]
    if (entryId === '') continue
    if (!isMapping(record)) continue
    const existing = Object.hasOwn(base.entries, entryId) ? base.entries[entryId] : {}
    const merged = { ...existing }
    for (const [key, value] of Object.entries(record)) merged[String(key)] = value
    base.entries[entryId] = merged
  }
  return base
}

/** 源实现的同名 snake_case 别名。 */
export const resolve_state_for_branch = resolveStateForBranch

/**
 * 把当前状态打包成可直接塞进 `BranchStore` 的 overlay 片段。
 *
 * @param {unknown} state - 状态对象。
 * @returns {{entries: Record<string, Record<string, unknown>>}} 按键码点序排列的 overlay。
 */
export function branchStateOverlay(state) {
  const rawEntries = isMapping(state) ? state.entries : null
  const sourceEntries = isMapping(rawEntries) ? rawEntries : {}
  const entries = {}
  for (const key of sortedStrings(Object.keys(sourceEntries))) {
    const value = sourceEntries[key]
    entries[String(key)] = isMapping(value) ? { ...value } : {}
  }
  return { entries }
}

/** 源实现的同名 snake_case 别名。 */
export const branch_state_overlay = branchStateOverlay

export default {
  applyTimedEffects,
  advanceState,
  branchStateOverlay,
  emptyState,
  entryTiming,
  loadState,
  loadStateFromMapping,
  resolveStateForBranch,
  saveState,
  statePath,
  updateState,
}
