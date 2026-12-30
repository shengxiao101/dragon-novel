/**
 * 卷末状态包的设定侧消费契约：读入、校验、判定 `state_basis`。
 *
 * 创作侧导出状态包（`novel-maker/runtime/volume_state.py`），设定侧**只读**消费它，
 * 据此生成本卷角色对象。所有权不变：设定侧不直接写正文 memory。
 *
 * 判定 `state_basis` 的四条规则（方案 6.2.3 / 6.2.4 / 9.5）：
 *
 * 1. 卷号不符 → 作用域错误，不能拿来当"上一卷的结束状态"；
 * 2. `state_status` 不是 `committed` → **不能**当已发生事实。要么拒绝，
 *    要么（调用方显式声明在做预规划时）降级为 `planned-ending` 并明确它只是计划；
 * 3. `memory_through` 缺失 → 没有截止章节就无从谈起"卷末"，报 `ROLE_END_STATE_UNVERIFIED`；
 * 4. `memory_through` 落后于 `main_through` → 正文已经写了、但还没进入记忆的那几章
 *    **不算已发生状态**，以 memory 的截止点为准并给出警告。
 *
 * 源实现：`novel-setting-skill/scripts/story_bible/volume_state.py`。
 *
 * 与源实现的两处实现层差异（不影响任何可见文案或落盘字段）：
 *
 * - 读取 JSON 走 `lib/json.js` 的 `parseJson`（Python 兼容解析器）：**浮点字面量**
 *   （`1.0`）与超出 `Number.MAX_SAFE_INTEGER` 的整数被保留为 `RawNumber`，随后
 *   `packageDigest` 把它们原样写回规范 JSON，摘要因此与 Python 逐字节相同；
 * - 包里的数字 token 记在模块内 `WeakMap` 里，键是 `loadVolumeEndState` 返回的那个对象。
 *
 * @module story-bible/volume-state
 */

import { readFileSync, statSync } from 'node:fs'
import { TextDecoder } from 'node:util'

import { digestJson } from '../lib/hashing.js'
import { parseJson } from '../lib/json.js'
import { RawNumber } from '../lib/python-json.js'
import { normalizeVolumeToken } from './object-paths.js'

/** 状态包的 schema 版本；不认识的版本必须报错，不能忽略。 */
export const PACKAGE_SCHEMA_VERSION = 1

/** `state_status` 的合法取值。 */
export const STATE_STATUSES = Object.freeze(['committed', 'uncommitted', 'planned'])

/** 状态依据取值，与 `object_paths.STATE_BASIS_VALUES` 同源语义。 */
export const STATE_BASIS_COMMITTED = 'committed-ending'
/** 预规划模式下允许的降级依据（**只是计划**，不是已发生事实）。 */
export const STATE_BASIS_PLANNED = 'planned-ending'
/** 第一卷没有上一卷结束状态，依据是 P2 建立的本卷对象。 */
export const STATE_BASIS_INITIAL = 'initial'

/** 严格 UTF-8 解码器：非法字节序列抛错（等价 Python 的 `UnicodeDecodeError`）。 */
const UTF8 = new TextDecoder('utf-8', { fatal: true })

/**
 * 一条诊断。字段名与 `identity` / `artifacts` 的校验输出保持同一种形状。
 * @typedef {object} VolumeStateIssue
 * @property {string} code - 稳定诊断码。
 * @property {string} path - 定位（字段名或文件路径）。
 * @property {string} message - 中文原因（逐字照抄源实现）。
 * @property {string} level - `error` 或 `warning`。
 */

/**
 * 读文件字节并严格解码成 UTF-8 文本（剥 BOM）。
 *
 * 不用 `readFileSync(path, 'utf8')`：Node 会把非法字节序列静默替换成 U+FFFD，而源实现的
 * `read_text(encoding="utf-8-sig")` 会抛 `UnicodeError`——静默替换会把"文件损坏"变成
 * "正文里有几个怪字符"。
 * @param {string} path - 文件路径。
 * @returns {string} 文件文本（UTF-8，无 BOM）。
 * @throws {TypeError} 字节不是有效 UTF-8 时。
 */
function readUtf8(path) {
  return UTF8.decode(readFileSync(path))
}

/**
 * `Path.is_file()` 的等价判断：任何出错都算"不是文件"，不抛。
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
 * Python `repr()` 的等价文本，用于诊断文案里的取值回显。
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
 * f-string 里直接插值时的文本（`None` 渲染成 `None`，不是 `undefined`）。
 * @param {unknown} value - 值。
 * @returns {string} 文本。
 */
function pyText(value) {
  if (value === null || value === undefined) return 'None'
  return String(value)
}

/**
 * 取 Python `type(exc).__name__` 的等价异常名。
 *
 * JavaScript 的异常分类不是 Python 的，这里按**意图**映射：JSON 语法失败是
 * `JSONDecodeError`，UTF-8 解码失败是 `UnicodeDecodeError`，文件不存在是
 * `FileNotFoundError`，其余按操作系统级 `OSError` 报告。只影响那条"状态包无法解析"
 * 的中文诊断里的异常名。
 * @param {unknown} error - 抛出的值。
 * @returns {string} Python 异常名。
 */
function pythonExceptionName(error) {
  if (error instanceof SyntaxError) return 'JSONDecodeError'
  if (error instanceof TypeError) return 'UnicodeDecodeError'
  if (error?.code === 'ENOENT') return 'FileNotFoundError'
  if (error?.code === 'EACCES' || error?.code === 'EPERM') return 'PermissionError'
  if (error?.code === 'EISDIR') return 'IsADirectoryError'
  if (error?.name && error.name !== 'Error') return error.name
  return 'OSError'
}

/**
 * 是否是对象（Python `isinstance(x, Mapping)`）。
 * @param {unknown} value - 值。
 * @returns {boolean} 是否是普通对象。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 取属性，缺失时给 `null`（Python `Mapping.get` 的语义：缺键是 `None`，不是 `undefined`）。
 * @param {unknown} source - 对象。
 * @param {string} key - 键。
 * @returns {unknown} 值或 `null`。
 */
function getValue(source, key) {
  if (!isMapping(source)) return null
  const value = source[key]
  return value === undefined ? null : value
}

/**
 * 取选项；同时接受 camelCase 与源实现的 snake_case 拼写。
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
 * 构造一条诊断（源实现的私有 `_bad`）。
 * @param {string} code - 稳定诊断码。
 * @param {string} path - 定位。
 * @param {string} message - 中文原因。
 * @param {string} [level] - 级别，默认 `error`。
 * @returns {VolumeStateIssue} 诊断。
 */
function bad(code, path, message, level = 'error') {
  return { code, path, message, level }
}

/**
 * 该 token 在 Python 里是 `int` 吗（没有小数点也没有指数）。
 * @param {string} token - JSON 数字字面量。
 * @returns {boolean} 是否是整数写法。
 */
function isIntegerToken(token) {
  return !token.includes('.') && !/[eE]/.test(token)
}

/**
 * 该值在 Python 侧是否是 `int`（不是 `bool`，也不是 `float`）。
 *
 * JS 只有一个 number 类型，`10.0` 与 `10` 都是 `10`。由 {@link loadVolumeEndState}
 * 读入的包带着自己的数字 token 表，凡是**带小数点或指数**的 token 在 Python 里都是
 * `float`，因此不算合法的"截止章节号"；超过 `Number.MAX_SAFE_INTEGER` 的整数字面量
 * 会被 `lib/python-json` 包成 `RawNumber`，它按 token 判断仍是 `int`。
 * 表里没有该值时按 `int` 处理（调用方在内存里现造的包没有 token 可查，只能按数值判断）。
 * @param {unknown} value - 值。
 * @param {Map<number, string>|undefined} tokens - 数字 token 表。
 * @returns {boolean} 是否是 Python 意义上的 `int`。
 */
function isPythonInt(value, tokens) {
  if (value instanceof RawNumber) return isIntegerToken(value.token)
  if (typeof value !== 'number' || !Number.isInteger(value)) return false
  const token = tokens?.get(value)
  if (token === undefined) return true
  return isIntegerToken(token)
}

/**
 * 把 `int` 值还原成 JS 数字（`RawNumber` 由 token 解析；超出安全整数范围会丢精度，
 * 这一点与"JS 只有 double"是同一件事，见 `lib/python-json` 的说明）。
 * @param {unknown} value - 通过 {@link isPythonInt} 判断的值。
 * @returns {number} 数值。
 */
function toNumber(value) {
  return value instanceof RawNumber ? Number(value.token) : /** @type {number} */ (value)
}

/**
 * 已读入状态包 → 它的数字 token。键是 {@link loadVolumeEndState} 返回的那个对象。
 * @type {WeakMap<object, Map<number, string>>}
 */
const packageNumberTokens = new WeakMap()

/**
 * 读卷末状态包；返回 `[包, 诊断]`。读不到或结构非法时返回 `[null, 诊断]`。
 *
 * 文件缺失（`VOLUME_STATE_MISSING`）与结构非法（`VOLUME_STATE_INVALID`）都是**诊断**，
 * 不是抛出的异常——调用方要能如实报告"没有依据"，而不是崩溃。
 * @param {string} path - 状态包文件路径。
 * @returns {[Record<string, unknown>|null, VolumeStateIssue[]]} 包与诊断。
 */
export function loadVolumeEndState(path) {
  if (!isFile(path)) {
    return [null, [bad('VOLUME_STATE_MISSING', String(path),
      '找不到卷末状态包；请先让创作侧运行 '
      + 'scripts/export_volume_end_state.py 导出已提交的卷末状态')]]
  }
  let parsed
  try {
    parsed = parseJson(readUtf8(path))
  } catch (error) {
    return [null, [bad('VOLUME_STATE_INVALID', String(path),
      `状态包无法解析：${pythonExceptionName(error)}`)]]
  }
  const payload = parsed.value
  if (!isMapping(payload)) {
    return [null, [bad('VOLUME_STATE_INVALID', String(path), '状态包顶层必须是对象')]]
  }
  // 源实现用 `json.loads`，Python 自己区分 `int` 与 `float`，因此"读进来再算摘要"天然
  // 保真。JS 只有一个 number 类型，必须把源文本里的数字拼写带过来，否则包里写了
  // `chapter_count: 10.0` 时 {@link packageDigest} 会与 Python 不同。
  const copy = { ...payload }
  packageNumberTokens.set(copy, parsed.rawNumbers)
  return [copy, []]
}

/**
 * 结构 + 作用域校验；返回诊断列表（空表示结构与卷号都对得上）。
 * @param {unknown} payload - 状态包。
 * @param {{volume?: unknown, [key: string]: unknown}} [options] - 目标卷号（可选）。
 * @returns {VolumeStateIssue[]} 诊断列表。
 */
export function validateVolumeEndState(payload, options) {
  const volume = option(options, 'volume', 'volume', null)
  const problems = []
  if (!isMapping(payload)) {
    return [bad('VOLUME_STATE_INVALID', '卷末状态包', '顶层必须是对象')]
  }
  const version = getValue(payload, 'schema_version')
  // Python 写的是 `payload.get("schema_version") != 1`，而 `True == 1`，所以布尔 `true`
  // 在源实现里也能过这一关；照抄这个判断，避免"同一份文件两侧判定不同"。
  if (!(version === PACKAGE_SCHEMA_VERSION || version === true)) {
    problems.push(bad(
      'VOLUME_STATE_INVALID', 'schema_version',
      `schema_version 必须为 ${PACKAGE_SCHEMA_VERSION}：${pyRepr(version)}；`
      + '不认识的版本要报错，不能忽略不认识的字段',
    ))
  }
  const declared = getValue(payload, 'volume')
  if (!(typeof declared === 'string' && declared.trim() !== '')) {
    problems.push(bad('VOLUME_STATE_INVALID', 'volume', '状态包缺少卷号'))
  } else if (volume !== null) {
    const expected = normalizeVolumeToken(volume)
    if (expected === undefined) {
      problems.push(bad('VOLUME_INVALID', 'volume', `目标卷号无法规范化：${pyRepr(volume)}`))
    } else if (normalizeVolumeToken(declared) !== expected) {
      problems.push(bad(
        'VOLUME_METADATA_MISMATCH', 'volume',
        `状态包是 ${declared}，不能用来准备 ${expected}`,
      ))
    }
  }
  const stateStatus = getValue(payload, 'state_status')
  if (!STATE_STATUSES.includes(stateStatus)) {
    problems.push(bad('VOLUME_STATE_INVALID', 'state_status',
      `state_status 非法：${pyRepr(stateStatus)}`))
  }
  const branch = getValue(payload, 'branch')
  if (!(typeof branch === 'string' && branch.trim() !== '')) {
    problems.push(bad('VOLUME_STATE_INVALID', 'branch',
      '状态包必须写明来源分支：分支切换后旧包要能判定失效'))
  }
  const digests = getValue(payload, 'memory_digests')
  if (!isMapping(digests) || Object.keys(digests).length === 0) {
    problems.push(bad('VOLUME_STATE_INVALID', 'memory_digests',
      '状态包必须记录被读文件的摘要，否则无法判断它是否已过期'))
  }
  return problems
}

/**
 * 判定本次角色准备可以用什么样的状态依据。
 *
 * 返回 `{ok, state_basis, code, message, package_volume, committed_through, warnings}`。
 *
 * `previous_volume` 为空（即在准备第一卷）时不要求状态包：第一卷没有"上一卷结束状态"，
 * 依据是 P2 建立的本卷对象（`initial`）。有上一卷却没有可用状态包时**不能**默默按
 * "上一卷开头卡"继承——那正是 T22 要挡住的做法。
 * @param {unknown} payload - 已读入的上一卷状态包，或 `null`。
 * @param {{volume: unknown, allowPlanned?: boolean, allow_planned?: boolean,
 *   previousVolume?: unknown, previous_volume?: unknown}} options - 本次目标卷、上一卷与是否允许预规划。
 * @returns {{ok: boolean, state_basis: string|null, code: string|null, message: string,
 *   package_volume: unknown, committed_through: number|null, warnings: string[]}} 判定结果。
 */
export function resolveStateBasis(payload, options) {
  const volume = option(options, 'volume', 'volume', null)
  const previousVolume = option(options, 'previousVolume', 'previous_volume', null)
  const allowPlanned = option(options, 'allowPlanned', 'allow_planned', false) === true
  const result = {
    ok: false,
    state_basis: null,
    code: null,
    message: '',
    package_volume: null,
    committed_through: null,
    warnings: [],
  }
  if (previousVolume === null || previousVolume === undefined) {
    return {
      ...result,
      ok: true,
      state_basis: STATE_BASIS_INITIAL,
      message: '第一卷没有上一卷结束状态，依据是 P2 建立的本卷对象',
    }
  }
  if (payload === null || payload === undefined) {
    return {
      ...result,
      code: 'ROLE_END_STATE_UNVERIFIED',
      message: `准备 ${pyText(normalizeVolumeToken(volume))} 需要上一卷`
        + `（${pyText(normalizeVolumeToken(previousVolume))}）**已提交**的卷末状态；`
        + '只有上一卷开头的角色卡不能当结束状态继承。请先导出卷末状态包',
    }
  }
  const problems = validateVolumeEndState(payload, { volume: previousVolume })
    .filter((item) => item.level === 'error')
  if (problems.length > 0) {
    return { ...result, code: problems[0].code, message: problems[0].message }
  }
  const status = getValue(payload, 'state_status')
  const through = getValue(payload, 'memory_through')
  const tokens = packageNumberTokens.get(payload)
  result.package_volume = getValue(payload, 'volume')
  if (!(isPythonInt(through, tokens) && toNumber(through) >= 1)) {
    return {
      ...result,
      code: 'ROLE_END_STATE_UNVERIFIED',
      message: '状态包没有可用的截止章节（memory_through），无法据此继承上一卷结束状态',
    }
  }
  const throughNumber = toNumber(through)
  result.committed_through = throughNumber
  if (status !== 'committed') {
    if (!allowPlanned) {
      return {
        ...result,
        code: 'ROLE_END_STATE_UNVERIFIED',
        message: `状态包是 ${pyRepr(status)}（来自分支 ${pyRepr(getValue(payload, 'branch'))} 或未提交草稿），`
          + '不能作为上一卷已发生状态；只有作者明确选择预规划模式时才能降级为'
          + ' planned-ending 草案',
      }
    }
    const warnings = [
      `状态包是 ${pyRepr(status)}：本卷角色卡按 planned-ending 生成，**只是计划**，`
      + '不得当作已发生事实写入正文事实或交接记录',
    ]
    return { ...result, ok: true, state_basis: STATE_BASIS_PLANNED, warnings }
  }
  const mainThrough = getValue(payload, 'main_through')
  if (isPythonInt(mainThrough, tokens) && toNumber(mainThrough) > throughNumber) {
    result.warnings.push(
      `正文已写到第 ${toNumber(mainThrough)} 章，但 memory 只同步到第 ${throughNumber} 章；`
      + `本次继承以 memory 截止点（第 ${throughNumber} 章）为准，`
      + '尚未进入记忆的章节不算已发生状态',
    )
  }
  return { ...result, ok: true, state_basis: STATE_BASIS_COMMITTED }
}

/**
 * 状态包内容摘要（用于把"依据的哪一份状态"记进本卷对象与交接记录）。
 *
 * 摘要**排除 `package_digest` 自身**，否则自引用会让每次计算都变。由
 * {@link loadVolumeEndState} 读入的包会带上自己的数字 token，因此 `10.0` 不会被写成 `10`。
 * @param {Record<string, unknown>} payload - 状态包。
 * @returns {string} 64 位小写十六进制摘要。
 */
export function packageDigest(payload) {
  const body = {}
  if (isMapping(payload)) {
    for (const [key, value] of Object.entries(payload)) {
      if (key === 'package_digest') continue
      body[key] = value
    }
  }
  const tokens = isMapping(payload) ? packageNumberTokens.get(payload) : undefined
  return digestJson(body, tokens ? { rawNumbers: tokens } : undefined)
}
