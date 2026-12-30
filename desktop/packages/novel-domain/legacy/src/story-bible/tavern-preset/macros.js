/**
 * 酒馆（SillyTavern）模板宏求值器。
 *
 * 对齐 `SillyTavern/public/scripts/macros.js:evaluateMacros` 的求值顺序：
 *
 * 1. 旧式尖括号宏 —— `<USER>` / `<BOT>` / `<CHAR>` / `<CHARIFNOTGROUP>` / `<GROUP>`。
 * 2. 变量族宏 —— `{{setvar}}` / `{{addvar}}` / `{{incvar}}` / `{{decvar}}` /
 *    `{{getvar}}`，以及 `*globalvar` 变体。酒馆把它们放在 `preEnvMacros` 里，
 *    且 **setvar 系列排在 getvar 之前**，因此同一个文本块内“先定义后读取”成立；
 *    同一个 {@link MacroScope} 跨块共享变量表，对应酒馆的 `chat_metadata.variables`，
 *    所以顺序靠前的提示词块能给自己之后的块定义变量。
 * 3. 控制宏 —— `{{newline}}` → 换行、`{{trim}}` → 连同前后换行一起删除、
 *    `{{noop}}` → 空串。
 * 4. 运行时宏 —— `{{user}}` / `{{char}}` / `{{lastusermessage}}` 等，由调用方通过
 *    {@link MacroScope} 的 `env` 提供；没有映射的保持原文字面量并记入 `unresolved`。
 * 5. 注释宏 —— `{{// …}}`。
 * 6. 时间族宏 —— `{{time}}` / `{{date}}` / `{{weekday}}` / `{{isotime}}` /
 *    `{{isodate}}` / `{{datetimeformat …}}` / `{{time_UTC±N}}`，取值来自
 *    {@link MacroScope} 的 `now`（缺省＝真实当前时间，与酒馆一致）。
 * 7. `{{reverse:…}}`。
 * 8. `{{random::…}}` —— 与酒馆一致：**真随机**抽取候选；想复现可注入 `rng_seed`。
 * 9. `{{pick::…}}` —— 与酒馆一致：**一致种子**（chat 标识 + 原文 + 匹配位置）抽取，
 *    同一份文本每次得到同一个候选。
 *
 * 酒馆在把 prompt 送进模型**之前**完成求值，所以本模块的输出就是“模型实际看到的文本”。
 *
 * 确定性说明（与酒馆行为对齐后的边界）
 * ------------------------------------
 * `{{setvar}}` 族、`{{trim}}`、注释、`{{reverse}}`、`{{pick}}` 全部是纯函数；
 * `{{random}}` 与时间族宏按酒馆行为取真随机 / 真实时间。因此：
 *
 * - 预设**不使用** `{{random}}` 与时间族宏时，同一预设 + 同一输入 → 逐字节一致；
 * - 使用它们的预设，每次抽取值与时间戳都记入 {@link MacroScope}（`random_draws` /
 *   `resolved_time`），写进生成记录，因此**当次生成的 Prompt 可复现可审计**；
 *   想跨运行复现，给 `rng_seed` 与 `now` 传固定值即可。
 *
 * 已知实现差异（无法等价，已显式声明）
 * ------------------------------------
 * - `{{random}}` 的熵源：源实现用 Python `random.Random("<seed>:<n>")`（MT19937）；
 *   JS 侧改为 `sha256("<seed>:<n>")` 的高 53 位。**可复现性这一契约保持不变**，
 *   但同一 `rng_seed` 在两个语言下抽出的候选**不保证相同**（与 `_string_hash`
 *   的“实现不同，语义一致”同一取舍）。
 * - `{{pick}}` 的种子：源实现 `int.from_bytes(sha256(...).digest()[:8], "big")`，
 *   JS 用 `Buffer.readBigUInt64BE(0)`，**逐位等价**。
 *
 * @module story-bible/tavern-preset/macros
 */

import { createHash } from 'node:crypto'

/** 本模块导出的全部名字（对照源实现的 `__all__`）。 */
export const __ALL__ = Object.freeze([
  'MacroScope', 'evaluateMacros', 'findUnresolvedMacros', 'knownRuntimeNames',
])

// --------------------------------------------------------------------------
// 酒馆正则（逐条对应 variables.js:getVariableMacros 与 macros.js:evaluateMacros）
// --------------------------------------------------------------------------

const SETVAR = /\{\{setvar::([^:]+)::([^}]*)}}/gi
const ADDVAR = /\{\{addvar::([^:]+)::([^}]+)}}/gi
const INCVAR = /\{\{incvar::([^}]+)}}/gi
const DECVAR = /\{\{decvar::([^}]+)}}/gi
const GETVAR = /\{\{getvar::([^}]+)}}/gi
const SETGLOBALVAR = /\{\{setglobalvar::([^:]+)::([^}]*)}}/gi
const ADDGLOBALVAR = /\{\{addglobalvar::([^:]+)::([^}]+)}}/gi
const INCGLOBALVAR = /\{\{incglobalvar::([^}]+)}}/gi
const DECGLOBALVAR = /\{\{decglobalvar::([^}]+)}}/gi
const GETGLOBALVAR = /\{\{getglobalvar::([^}]+)}}/gi

const LEGACY_USER = /<USER>/gi
const LEGACY_BOT = /<BOT>/gi
const LEGACY_CHAR = /<CHAR>/gi
const LEGACY_CHAR_IF_NOT_GROUP = /<CHARIFNOTGROUP>/gi
const LEGACY_GROUP = /<GROUP>/gi

const NEWLINE = /\{\{newline}}/gi
const TRIM = /(?:\r?\n)*\{\{trim}}(?:\r?\n)*/gi
const NOOP = /\{\{noop}}/gi
const COMMENT = /\{\{\/\/([\s\S]*?)\}\}/g
const REVERSE = /\{\{reverse:(.+?)}}/gi

// 时间族（macros.js postEnvMacros 顺序：time/date/weekday/isotime/isodate → datetimeformat → time_UTC）
const TIME = /\{\{time}}/gi
const DATE = /\{\{date}}/gi
const WEEKDAY = /\{\{weekday}}/gi
const ISOTIME = /\{\{isotime}}/gi
const ISODATE = /\{\{isodate}}/gi
const DATETIMEFORMAT = /\{\{datetimeformat +([^}]*)}}/gi
const TIME_UTC = /\{\{time_UTC([-+]\d+)}}/gi

// random / pick（酒馆 postEnvMacros 最后两条）
const RANDOM = /\{\{random\s?::?([^}]+)}}/gi
const PICK = /\{\{pick\s?::?([^}]+)}}/gi

// 审计用：任何残留的 {{…}} 宏
const ANY_MACRO = /\{\{([^{}]*)\}\}/g
const MACRO_NAME = /^([A-Za-z_][A-Za-z0-9_]*)/

// 酒馆 `substituteParams` 的 env 与 `MacrosParser` 注册名中的常用子集
const KNOWN_RUNTIME_NAMES = new Set([
  'user', 'char', 'bot', 'group', 'persona', 'description', 'personality',
  'scenario', 'persona_description', 'char_description', 'char_personality',
  'lastusermessage', 'lastcharmessage', 'lastmessage', 'input', 'original',
  'model', 'maxprompt', 'maxcontext', 'maxresponse', 'time', 'date', 'weekday',
  'isotime', 'isodate', 'datetimeformat', 'idle_duration', 'random', 'pick', 'roll',
  'newline', 'trim', 'reverse', 'outlet', 'banned_words',
  // 群聊族（env-macros.js:30-50）：`charIfNotGroup` 是 `group` 的**隐藏别名**，
  // 两者取值完全相同；`groupNotMuted` 排除 muted；`notChar` 是除当前发言者之外的人。
  'charIfNotGroup', 'groupNotMuted', 'notChar',
])

/**
 * `group` 的别名：取值与 `group` 一致（酒馆 env-macros.js:31 把它们注册成同一个
 * handler）。旧式 `<CHARIFNOTGROUP>` 也归一到这个名字（MacroEngine.js:283-293）。
 * @type {ReadonlyArray<string>}
 */
export const GROUP_ALIASES = ['charIfNotGroup']

const WEEKDAYS_ZH = ['星期一', '星期二', '星期三', '星期四', '星期五', '星期六', '星期日']
const WEEKDAYS_ZH_SHORT = ['周一', '周二', '周三', '周四', '周五', '周六', '周日']

// --------------------------------------------------------------------------
// Python 语义的小工具（`_js_number` / `_js_string` / 真值判定）
// --------------------------------------------------------------------------

/**
 * 模拟 Python `repr(float)` 的字面量形态（整数浮点走 `str(int(v))` 分支，
 * 由 {@link jsString} 处理）。
 *
 * @param {number} value - 数值。
 * @returns {string} 字面量文本。
 */
function pyFloatRepr(value) {
  if (Number.isNaN(value)) return 'NaN'
  if (value === Infinity) return 'Infinity'
  if (value === -Infinity) return '-Infinity'
  if (Number.isInteger(value) && Math.abs(value) < 1e21) return String(value)
  const magnitude = Math.abs(value)
  if (magnitude !== 0 && (magnitude < 1e-4 || magnitude >= 1e16)) {
    const [mantissa, exponent] = value.toExponential().split('e')
    const exp = Number(exponent)
    return `${mantissa}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`
  }
  return String(value)
}

/**
 * 模拟 JavaScript `String(x)` 的常见形态（源实现的 `_js_string`）。
 *
 * @param {unknown} value - 任意值。
 * @returns {string} 文本形态。
 */
function jsString(value) {
  if (typeof value === 'number') return pyFloatRepr(value)
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  if (value === null || value === undefined) return ''
  return String(value)
}

/**
 * 模拟 JavaScript `Number(x)`；无法转换时返回 `null`（对应 NaN）。
 *
 * @param {unknown} value - 任意值。
 * @returns {number|null} 数值；无法转换时为 `null`。
 */
function jsNumber(value) {
  if (typeof value === 'boolean') return value ? 1.0 : 0.0
  if (typeof value === 'number') return value
  const text = jsString(value).trim()
  if (text === '') return 0.0
  const lower = text.toLowerCase()
  if (lower === 'infinity' || lower === '+infinity') return Infinity
  if (lower === '-infinity') return -Infinity
  if (lower === 'nan' || lower === '+nan' || lower === '-nan') return NaN
  if (lower.startsWith('0x')) {
    if (!/^0x[0-9a-fA-F]+$/.test(lower)) return null
    return Number.parseInt(text.slice(2), 16)
  }
  const number = Number(text)
  return Number.isNaN(number) ? null : number
}

/**
 * Python 真值判定（`x or 0` 的语义）。与 JS 的差别只在一处：
 * **`NaN` 在 Python 里为真**，而 JS 里为假——这里按 Python 判定。
 *
 * @param {unknown} value - 任意值。
 * @returns {boolean} 真值判定结果。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (value === true) return true
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'string') return value.length > 0
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'object') return Object.keys(value).length > 0
  return true
}

/**
 * 把任意映射的键字符串化后浅拷贝（对应 `{str(k): v for k, v in (x or {}).items()}`）。
 *
 * @param {object|Map<string, unknown>|null|undefined} source - 源映射。
 * @returns {Record<string, unknown>} 字符串键的浅拷贝。
 */
function stringKeyedMap(source) {
  /** @type {Record<string, unknown>} */
  const out = {}
  if (source === null || source === undefined) return out
  if (source instanceof Map) {
    for (const [key, value] of source) out[String(key)] = value
    return out
  }
  for (const [key, value] of Object.entries(source)) out[String(key)] = value
  return out
}

/**
 * 键是否存在（Python 映射的 `key in mapping`）。
 *
 * @param {object|Map<string, unknown>} mapping - 映射。
 * @param {string} key - 键。
 * @returns {boolean} 存在返回 `true`。
 */
function hasKey(mapping, key) {
  if (mapping instanceof Map) return mapping.has(key)
  return Object.prototype.hasOwnProperty.call(mapping, key)
}

/**
 * 取映射里的值；不存在时返回 `undefined`（对应 `dict.get` 的缺省 `None`）。
 *
 * @param {object|Map<string, unknown>} mapping - 映射。
 * @param {string} key - 键。
 * @returns {unknown} 值。
 */
function getKey(mapping, key) {
  return hasKey(mapping, key) ? (mapping instanceof Map ? mapping.get(key) : mapping[key]) : undefined
}

// --------------------------------------------------------------------------
// Python datetime 的等价表示
// --------------------------------------------------------------------------

/**
 * Python `datetime` 的字段化表示：`offsetMinutes === null` 表示 **naive**
 * （无时区），与 `datetime.tzinfo is None` 同义。
 *
 * @typedef {object} PyDateTime
 * @property {number} year - 年。
 * @property {number} month - 月（1-12）。
 * @property {number} day - 日。
 * @property {number} hour - 时。
 * @property {number} minute - 分。
 * @property {number} second - 秒。
 * @property {number} microsecond - 微秒。
 * @property {number|null} offsetMinutes - 时区偏移（分钟）；`null` = naive。
 */

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?([+-]\d{2}:?\d{2})?$/

/**
 * 解析 ISO 8601 文本（对应 `datetime.fromisoformat`）；失败返回 `null`。
 *
 * @param {string} text - ISO 文本。
 * @returns {PyDateTime|null} 解析结果。
 */
function parseIso(text) {
  const match = ISO_RE.exec(text)
  if (match === null) return null
  const [, y, mo, d, h, mi, s, frac, zone] = match
  const year = Number(y)
  const month = Number(mo)
  const day = Number(d)
  const hour = Number(h ?? '0')
  const minute = Number(mi ?? '0')
  const second = Number(s ?? '0')
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  if (hour > 23 || minute > 59 || second > 59) return null
  let microsecond = 0
  if (frac !== undefined) microsecond = Number(frac.padEnd(6, '0').slice(0, 6))
  let offsetMinutes = null
  if (zone !== undefined) {
    const sign = zone.startsWith('-') ? -1 : 1
    const digits = zone.slice(1).replace(':', '')
    offsetMinutes = sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)))
  }
  return { year, month, day, hour, minute, second, microsecond, offsetMinutes }
}

/**
 * 当前本地时间（对应 `datetime.now()`：naive，取本机本地钟面）。
 *
 * @returns {PyDateTime} 本地时间字段。
 */
function localNow() {
  const date = new Date()
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
    microsecond: date.getMilliseconds() * 1000,
    offsetMinutes: null,
  }
}

/**
 * 对应源实现的 `_coerce_now`：`null`/不可解析一律返回 `null`。
 *
 * 接受的输入：ISO 字符串、{@link PyDateTime} 形状的对象、JS `Date`（按**本地**
 * 钟面解释，与 Python 的 naive `datetime` 同一语义）。
 *
 * @param {unknown} value - 注入的时钟值。
 * @returns {PyDateTime|null} 归一化结果；不可用时 `null`。
 */
function coerceNow(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'object' && !(value instanceof Date)) {
    if (typeof (/** @type {any} */ (value)).year === 'number'
      && typeof (/** @type {any} */ (value)).month === 'number'
      && typeof (/** @type {any} */ (value)).day === 'number') {
      const source = /** @type {any} */ (value)
      return {
        year: source.year,
        month: source.month,
        day: source.day,
        hour: source.hour ?? 0,
        minute: source.minute ?? 0,
        second: source.second ?? 0,
        microsecond: source.microsecond ?? 0,
        offsetMinutes: source.offsetMinutes ?? null,
      }
    }
  }
  if (value instanceof Date) {
    return {
      year: value.getFullYear(),
      month: value.getMonth() + 1,
      day: value.getDate(),
      hour: value.getHours(),
      minute: value.getMinutes(),
      second: value.getSeconds(),
      microsecond: value.getMilliseconds() * 1000,
      offsetMinutes: null,
    }
  }
  const text = String(value).trim()
  if (!text) return null
  const normalized = text.replace('Z', '+00:00')
  return parseIso(normalized)
}

/**
 * Python `datetime.isoformat(sep, timespec="seconds")`。
 *
 * @param {PyDateTime} moment - 时间字段。
 * @param {string} [sep='T'] - 日期与时间之间的分隔符。
 * @returns {string} ISO 文本。
 */
function isoformat(moment, sep = 'T') {
  const pad = (value, width) => String(value).padStart(width, '0')
  let text = `${pad(moment.year, 4)}-${pad(moment.month, 2)}-${pad(moment.day, 2)}`
    + `${sep}${pad(moment.hour, 2)}:${pad(moment.minute, 2)}:${pad(moment.second, 2)}`
  if (moment.offsetMinutes !== null && moment.offsetMinutes !== undefined) {
    const sign = moment.offsetMinutes < 0 ? '-' : '+'
    const abs = Math.abs(moment.offsetMinutes)
    text += `${sign}${pad(Math.floor(abs / 60), 2)}:${pad(abs % 60, 2)}`
  }
  return text
}

/**
 * Python `datetime.weekday()`（星期一 = 0）。
 *
 * @param {PyDateTime} moment - 时间字段。
 * @returns {number} 星期序号。
 */
function pyWeekday(moment) {
  const jsDay = new Date(Date.UTC(moment.year, moment.month - 1, moment.day)).getUTCDay()
  return (jsDay + 6) % 7
}

/**
 * 把 {@link PyDateTime} 换算成 epoch 毫秒（naive 按本机本地时区解释）。
 *
 * @param {PyDateTime} moment - 时间字段。
 * @returns {number} epoch 毫秒。
 */
function toEpochMs(moment) {
  const millis = Math.floor(moment.microsecond / 1000)
  if (moment.offsetMinutes === null || moment.offsetMinutes === undefined) {
    return new Date(
      moment.year, moment.month - 1, moment.day,
      moment.hour, moment.minute, moment.second, millis,
    ).getTime()
  }
  return Date.UTC(
    moment.year, moment.month - 1, moment.day,
    moment.hour, moment.minute, moment.second, millis,
  ) - moment.offsetMinutes * 60000
}

/**
 * 由 epoch 毫秒构造 **UTC 钟面**的 {@link PyDateTime}（对应 `astimezone(utc)` 后的字段）。
 *
 * @param {number} epochMs - epoch 毫秒。
 * @returns {PyDateTime} UTC 字段。
 */
function fromUtcMs(epochMs) {
  const date = new Date(epochMs)
  return {
    year: date.getUTCFullYear(),
    month: date.getUTCMonth() + 1,
    day: date.getUTCDate(),
    hour: date.getUTCHours(),
    minute: date.getUTCMinutes(),
    second: date.getUTCSeconds(),
    microsecond: date.getUTCMilliseconds() * 1000,
    offsetMinutes: 0,
  }
}

// --------------------------------------------------------------------------
// MacroScope
// --------------------------------------------------------------------------

/**
 * 一次宏求值会话的共享状态。
 *
 * `local` / `global_` 对应酒馆的 chat 级变量与全局变量；
 * `env` 是运行时宏映射（`{{user}}` 等），由调用方按项目语义提供。
 *
 * `chat_id` 与 `rng_seed` / `now` 对应酒馆的 chat 标识、随机熵源与时钟：
 * `{{pick}}` 用 `chat_id` 组成一致种子，`{{random}}` 用 `rng_seed`
 * （`null` = 真随机，与酒馆一致），时间族宏用 `now`（`null` = 当前时间）。
 * 想跨运行逐字节复现，把 `chat_id` / `rng_seed` / `now` 都固定住即可。
 *
 * 构造参数是源实现的 keyword-only 参数，JS 侧用一个字段对象承载（与
 * `runtime/preset-adapter.js` 的跨批次契约一致）。
 */
export class MacroScope {
  /**
   * @param {object} [payload] - 字段对象。
   * @param {Record<string, unknown>|Map<string, unknown>|null} [payload.local] - chat 级变量表。
   * @param {Record<string, unknown>|Map<string, unknown>|null} [payload.global_] - 全局变量表。
   * @param {Record<string, unknown>|Map<string, unknown>|null} [payload.env] - 运行时宏取值。
   * @param {string} [payload.chat_id] - chat 标识（`{{pick}}` 的种子）。
   * @param {number|boolean|null} [payload.rng_seed] - 随机种子；非整数（且非布尔）视为 `null`。
   * @param {unknown} [payload.now] - 时间族宏的取值时刻；`null` = 真实当前时间。
   */
  constructor(payload = {}) {
    const {
      local = null, global_ = null, env = null, chat_id = '', rng_seed = null, now = null,
    } = payload ?? {}
    /** @type {Record<string, unknown>} */
    this.local = stringKeyedMap(local)
    /** @type {Record<string, unknown>} */
    this.global_ = stringKeyedMap(global_)
    /** @type {Record<string, unknown>} */
    this.env = stringKeyedMap(env)
    /** @type {string[]} */
    this.unresolved = []
    /** @type {Set<string>} */
    this.unresolvedSeen = new Set()
    // `{{pick}}` 的稳定取值次数（`{{random}}` 记在 random_draws）。
    /** @type {Record<string, number>} */
    this.deterministic = {}
    /** @type {string} */
    this.chat_id = String(chat_id || '')
    /** @type {number|boolean|null} */
    this.rng_seed = typeof rng_seed === 'boolean' || Number.isInteger(rng_seed) ? rng_seed : null
    // 每次 `{{random}}` / `{{pick}}` 的实取值，写进生成记录后可审计可复现。
    /** @type {Array<Record<string, unknown>>} */
    this.random_draws = []
    // 时间族宏的求值时间戳（ISO），同样用于审计。
    /** @type {Record<string, string>} */
    this.resolved_time = {}
    /** @type {PyDateTime|null} */
    this.nowValue = coerceNow(now)
  }

  // -- 时钟 ---------------------------------------------------------------

  /**
   * 时间族宏的取值时刻；未注入 `now` 时用真实当前时间（与酒馆一致）。
   * @returns {PyDateTime} 时间字段。
   */
  get now() {
    return this.nowValue ?? localNow()
  }

  /**
   * 记下某个时间族宏的求值时刻（首次写入生效，`setdefault` 语义）。
   * @param {string} key - 审计键（`isotime` / `time_UTC-8` …）。
   * @returns {PyDateTime} 取值时刻。
   */
  markTime(key) {
    const moment = this.now
    if (!Object.prototype.hasOwnProperty.call(this.resolved_time, key)) {
      this.resolved_time[key] = isoformat(moment, ' ')
    }
    return moment
  }

  // -- 变量读写（variables.js:getLocalVariable / setLocalVariable） --------

  /**
   * 读局部变量（酒馆 `getLocalVariable` 的强制转换规则）。
   * @param {string} name - 变量名。
   * @returns {unknown} 数值化后的取值；缺失为空串。
   */
  getLocal(name) {
    return readVariable(this.local, name)
  }

  /**
   * 写局部变量。
   * @param {string} name - 变量名。
   * @param {unknown} value - 取值。
   * @returns {unknown} 写入的取值。
   */
  setLocal(name, value) {
    this.local[name] = value
    return value
  }

  /**
   * 读全局变量。
   * @param {string} name - 变量名。
   * @returns {unknown} 数值化后的取值；缺失为空串。
   */
  getGlobal(name) {
    return readVariable(this.global_, name)
  }

  /**
   * 写全局变量。
   * @param {string} name - 变量名。
   * @param {unknown} value - 取值。
   * @returns {unknown} 写入的取值。
   */
  setGlobal(name, value) {
    this.global_[name] = value
    return value
  }

  /**
   * `{{addvar}}` 的语义：能数值化就相加，否则退化为字符串拼接。
   * @param {string} name - 变量名。
   * @param {unknown} value - 增量。
   * @returns {unknown} 新取值。
   */
  addLocal(name, value) {
    return addValue(name, value, (key) => this.getLocal(key), (key, item) => this.setLocal(key, item))
  }

  /**
   * `{{addglobalvar}}` 的语义。
   * @param {string} name - 变量名。
   * @param {unknown} value - 增量。
   * @returns {unknown} 新取值。
   */
  addGlobal(name, value) {
    return addValue(name, value, (key) => this.getGlobal(key), (key, item) => this.setGlobal(key, item))
  }

  /**
   * 记下一个未识别的宏名（去重、保序；用集合判重，避免 O(n²)）。
   * @param {string} name - 宏名。
   * @returns {void}
   */
  noteUnresolved(name) {
    const key = name.toLowerCase()
    if (this.unresolvedSeen.has(key)) return
    this.unresolvedSeen.add(key)
    this.unresolved.push(name)
  }

  /**
   * 确定性快照（键序固定）供审计与复现。
   * @returns {Record<string, unknown>} 快照对象。
   */
  toJSON() {
    /** @type {Record<string, string>} */
    const local = {}
    for (const key of Object.keys(this.local).sort()) local[key] = jsString(this.local[key])
    /** @type {Record<string, string>} */
    const global = {}
    for (const key of Object.keys(this.global_).sort()) global[key] = jsString(this.global_[key])
    /** @type {Record<string, string>} */
    const env = {}
    for (const key of Object.keys(this.env).sort()) env[key] = jsString(this.env[key])
    /** @type {Record<string, number>} */
    const picks = {}
    for (const key of Object.keys(this.deterministic).sort()) picks[key] = this.deterministic[key]
    /** @type {Record<string, string>} */
    const times = {}
    for (const key of Object.keys(this.resolved_time).sort()) times[key] = this.resolved_time[key]
    return {
      local,
      global,
      env,
      chat_id: this.chat_id,
      rng_seed: this.rng_seed,
      unresolved: [...this.unresolved],
      deterministic_picks: picks,
      random_draws: this.random_draws.map((draw) => ({ ...draw })),
      resolved_time: times,
    }
  }
}

/**
 * 变量的强制转换读取（酒馆 `variables.js` 的取值规则）。
 *
 * @param {Record<string, unknown>} table - 变量表。
 * @param {string} name - 变量名。
 * @returns {unknown} 数值化后的取值；缺失或空串时为空串。
 */
function readVariable(table, name) {
  const value = hasKey(table, name) ? table[name] : ''
  if (value === null || value === undefined) return ''
  const text = jsString(value)
  if (text.trim() === '') return ''
  const number = jsNumber(text)
  if (number === null) return text
  return number
}

/**
 * `{{addvar}}` / `{{addglobalvar}}` 的共享实现。
 *
 * @param {string} name - 变量名。
 * @param {unknown} value - 增量。
 * @param {(name: string) => unknown} getter - 读取器。
 * @param {(name: string, value: unknown) => unknown} setter - 写入器。
 * @returns {unknown} 新取值。
 */
function addValue(name, value, getter, setter) {
  let current = getter(name)
  if (!pyTruthy(current)) current = 0
  const increment = jsNumber(value)
  const currentNumber = jsNumber(current)
  if (increment === null || currentNumber === null) {
    const text = jsString(pyTruthy(current) ? current : '') + jsString(value)
    setter(name, text)
    return text
  }
  const newValue = currentNumber + increment
  setter(name, newValue)
  return newValue
}

// --------------------------------------------------------------------------
// 求值主流程
// --------------------------------------------------------------------------

/**
 * 按酒馆 `evaluateMacros` 的顺序求值 `text`，返回模型实际看到的文本。
 *
 * 副作用：会写入 `scope` 的变量表、`unresolved`、`deterministic`、
 * `random_draws`、`resolved_time`。**同一个 scope 不要复用**——酒馆的
 * `{{setvar}}` 链路依赖"先定义后读取"，复用会让变量泄漏到下一次求值。
 *
 * @param {string} text - 待求值文本；非字符串或空串返回 `''`。
 * @param {MacroScope} scope - 求值会话状态。
 * @returns {string} 求值后的文本。
 */
export function evaluateMacros(text, scope) {
  if (typeof text !== 'string' || !text) return ''
  let content = text

  // --- 1. 旧式尖括号宏（酒馆 preEnvMacros 首位） -------------------------
  content = applyLegacy(content, scope)

  // --- 2. 变量族宏（同一次 replace 内 setvar 系列先于 getvar） ------------
  content = content.replace(SETVAR, (match, name, value) => assign(scope, name.trim(), value, (k, v) => scope.setLocal(k, v)))
  content = content.replace(ADDVAR, (match, name, value) => assign(scope, name.trim(), value, (k, v) => scope.addLocal(k, v)))
  content = content.replace(INCVAR, (match, name) => jsString(scope.addLocal(name.trim(), 1)))
  content = content.replace(DECVAR, (match, name) => jsString(scope.addLocal(name.trim(), -1)))
  content = content.replace(GETVAR, (match, name) => jsString(scope.getLocal(name.trim())))
  content = content.replace(SETGLOBALVAR, (match, name, value) => assign(scope, name.trim(), value, (k, v) => scope.setGlobal(k, v)))
  content = content.replace(ADDGLOBALVAR, (match, name, value) => assign(scope, name.trim(), value, (k, v) => scope.addGlobal(k, v)))
  content = content.replace(INCGLOBALVAR, (match, name) => jsString(scope.addGlobal(name.trim(), 1)))
  content = content.replace(DECGLOBALVAR, (match, name) => jsString(scope.addGlobal(name.trim(), -1)))
  content = content.replace(GETGLOBALVAR, (match, name) => jsString(scope.getGlobal(name.trim())))

  // --- 3. 控制宏 ---------------------------------------------------------
  content = content.replace(NEWLINE, () => '\n')
  content = content.replace(TRIM, '')
  content = content.replace(NOOP, '')

  // --- 4. 运行时宏（env） ------------------------------------------------
  // 4a. 群聊族：`charIfNotGroup` / `groupNotMuted` / `notChar`。
  //     这三个**不能只靠 env 里有没有对应键**——它们各自有回退语义，而单聊时
  //     env 里常常没有 `group`（群成员列表为空）。酒馆此时返回的是角色名
  //     （MacroEnvBuilder.js:194：`!selected_group → currentChar ?? ''`），
  //     所以要显式求值，而不是等步骤 4 的字面替换。
  for (const [alias, value] of Object.entries(groupFamilyValues(scope))) {
    const pattern = new RegExp(`\\{\\{${escapeRegExp(alias)}}}`, 'gi')
    content = content.replace(pattern, () => jsString(value))
  }

  for (const name of Object.keys(scope.env).sort()) {
    const value = scope.env[name]
    if (value === null || value === undefined) continue
    const pattern = new RegExp(`\\{\\{${escapeRegExp(name)}}}`, 'gi')
    content = content.replace(pattern, () => jsString(value))
  }

  // --- 5. 注释宏（酒馆 postEnvMacros 中段） ------------------------------
  content = content.replace(COMMENT, '')

  // --- 6. 时间族宏 -------------------------------------------------------
  content = applyTimeMacros(content, scope)

  // --- 7. reverse / random / pick（酒馆 postEnvMacros 末段顺序） ---------
  content = content.replace(REVERSE, (match, body) => [...body].reverse().join(''))
  content = content.replace(RANDOM, (match, body, offset) => draw({ index: offset, group: body }, text, scope, 'random'))
  content = content.replace(PICK, (match, body, offset) => draw({ index: offset, group: body }, text, scope, 'pick'))

  recordUnresolved(content, scope)
  return content
}

/**
 * 转义正则元字符（`re.escape` 的最小等价物）。
 *
 * @param {string} text - 原文本。
 * @returns {string} 转义后的文本。
 */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * 按顺序取第一个“有非空值”的 env 键；全都取不到返回 `null`。
 *
 * 显式写了空值（键存在但为空串）也算取到——遵循酒馆 `?? ''` 的语义，
 * 把“确实是空”与“根本没有”区分开。
 *
 * @param {MacroScope} scope - 作用域。
 * @param {string[]} keys - 候选键（顺序即优先级）。
 * @returns {string|null} 取值；全落空时 `null`。
 */
function firstEnv(scope, keys) {
  for (const key of keys) {
    const value = getKey(scope.env, key)
    if (value !== null && value !== undefined && String(value).trim()) return String(value)
  }
  for (const key of keys) {
    if (hasKey(scope.env, key)) return ''
  }
  return null
}

/**
 * 群聊族三个宏的取值（酒馆 `MacroEnvBuilder.getGroupValue` 的对应物）。
 *
 * 对照 `SillyTavern-release/public/scripts/macros/definitions/env-macros.js`：
 *
 * | 宏 | 取值 |
 * |---|---|
 * | `group` / `charIfNotGroup` | 群聊：全体成员名（含 muted）；单聊：**角色名** |
 * | `groupNotMuted` | 同上，但排除 muted 成员 |
 * | `notChar` | 除当前发言者之外的人（含 user）；单聊时就是**另一方** |
 *
 * 单聊回退有酒馆自己的测试背书（`tests/frontend/MacroEngine.e2e.js`）：
 *
 * ```js
 * const input = 'Group: <GROUP>, CharIfNotGroup: <CHARIFNOTGROUP>.';
 * // Without an active group, both markers fall back to the current character name.
 * expect(output).toBe('Group: Character, CharIfNotGroup: Character.');
 * ```
 *
 * 本项目的 env 由 `tavern-preset/env.js#deriveEnv` 推导：首位角色卡是 `user`
 * （视角角色）、第二位是 `char`、其余是 `group`。因此：
 *
 * - `group` / `charIfNotGroup`：`charIfNotGroup → group → char → user`。
 *   单聊没有 `group` 时落到角色名（与酒馆一致）；群聊有 `group` 时优先用它，
 *   **不会把整组成员替换成单一角色名**。
 * - `groupNotMuted`：本项目不建模 muted 成员，因此与 `group` 同值
 *   （酒馆在“无人被静音”时也是同值）。
 * - `notChar`：对方阵营——取 `user`，单聊且没有其它角色时回落角色名，
 *   与 `MacroEnvBuilder.e2e.js` 的 `notChar: 'UserSolo'` 同义。
 *
 * 取不到的键**不写入**返回字典，调用方保持原文（交给后续 unresolved 审计）——
 * 不凭空造空值，避免“以为求值成功、其实输出空白”。
 *
 * @param {MacroScope} scope - 作用域。
 * @returns {Record<string, string>} 宏名 → 取值。
 */
function groupFamilyValues(scope) {
  /** @type {Record<string, string>} */
  const values = {}
  const group = firstEnv(scope, ['charIfNotGroup', 'group', 'char', 'user'])
  if (group !== null) {
    for (const alias of GROUP_ALIASES) values[alias] = group
    // `group` 自己只在 env 真有这个键时才需要覆盖（否则交给步骤 4 的原样处理）；
    // 但单聊回退同样要生效，因此这里一并写入。
    values.group = group
  }
  // `groupNotMuted`：本项目不建模 muted 成员，与 `group` 同源；
  // 调用方若显式给了这个键则以它为准。
  const notMuted = firstEnv(scope, ['groupNotMuted']) ?? group
  if (notMuted !== null) values.groupNotMuted = notMuted
  // `notChar` = “除当前发言角色之外的人”。调用方（`env.deriveEnv`）会显式给出；
  // 它没给时退化为“视角角色之外的人”。准确取值需要“谁在发言”，本项目没有建模——
  // 见 `env.deriveEnv` 的降级说明。
  const notChar = firstEnv(scope, ['notChar', 'others']) ?? firstEnv(scope, ['user', 'char'])
  if (notChar !== null) values.notChar = notChar
  return values
}

/**
 * 变量赋值的公共返回：**永远返回空串**（宏本身不产出文本）。
 *
 * @param {MacroScope} scope - 作用域（未使用，保留签名以对照源实现）。
 * @param {string} name - 变量名。
 * @param {string} value - 取值。
 * @param {(name: string, value: unknown) => unknown} setter - 写入器。
 * @returns {string} 空串。
 */
function assign(scope, name, value, setter) {
  if (!name) return ''
  setter(name, value)
  return ''
}

/**
 * 旧式 `<...>` 标记（MacroEngine.js:283-293 的 preProcessor）。
 *
 * 每条标记都走**与 `{{…}}` 相同的回退链**，因为酒馆的 preProcessor 就是先把
 * `<CHARIFNOTGROUP>` 归一成 `{{charIfNotGroup}}` 再交给同一个求值器：
 *
 * ```js
 * // tests/frontend/MacroEngine.e2e.js —— 单聊回退
 * const input = 'Group: <GROUP>, CharIfNotGroup: <CHARIFNOTGROUP>.';
 * expect(output).toBe('Group: Character, CharIfNotGroup: Character.');
 * ```
 *
 * 所以 `<GROUP>` 也必须能在**没有 `group` 键**（单聊）时回落到角色名。
 * 只查 `scope.env.get("group")` 会让它在单聊下静默留原文——比进 unresolved 更隐蔽。
 * 同理 `<CHAR>`/`<BOT>` 回落到 `user`，`<USER>` 回落到 `char`。
 *
 * @param {string} content - 当前正文。
 * @param {MacroScope} scope - 作用域。
 * @returns {string} 替换后的正文。
 */
function applyLegacy(content, scope) {
  const groupFamily = groupFamilyValues(scope)
  /** @type {Array<[RegExp, string[]]>} */
  const mapping = [
    [LEGACY_USER, ['user', 'char', 'charIfNotGroup']],
    [LEGACY_CHAR_IF_NOT_GROUP, ['charIfNotGroup', 'group', 'char', 'user']],
    [LEGACY_GROUP, ['charIfNotGroup', 'group', 'char', 'user']],
    [LEGACY_BOT, ['char', 'bot', 'user']],
    [LEGACY_CHAR, ['char', 'bot', 'user']],
  ]
  for (const [pattern, keys] of mapping) {
    /** @type {string|null} */
    let value = null
    let matched = false
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(groupFamily, key)) {
        value = groupFamily[key]
        matched = true
        break
      }
      const candidate = getKey(scope.env, key)
      if (candidate !== null && candidate !== undefined && String(candidate).trim()) {
        value = String(candidate)
        matched = true
        break
      }
    }
    if (!matched) {
      // 全部落空时，只要 env 里显式写过其中之一为空，就按酒馆的 `?? ''` 取值，
      // 而不是把标记留在正文里。
      for (const key of keys) {
        if (hasKey(scope.env, key)) {
          value = ''
          break
        }
      }
    }
    if (value === null) continue
    content = content.replace(pattern, () => jsString(value))
  }
  return content
}

// --------------------------------------------------------------------------
// 时间族宏（moment 的 zh-CN 本地化格式）
// --------------------------------------------------------------------------

/**
 * 支持 moment 常用占位符的子集；未识别的占位符原样保留。
 *
 * @param {PyDateTime} moment - 时间字段。
 * @param {string} fmt - 格式串。
 * @returns {string} 格式化结果。
 */
function formatTokens(moment, fmt) {
  const weekday = pyWeekday(moment)
  const hour12 = (moment.hour % 12) || 12
  /** @type {Record<string, string>} */
  const tokens = {
    YYYY: String(moment.year).padStart(4, '0'),
    YY: String(moment.year % 100).padStart(2, '0'),
    MMMM: `${moment.month}月`,
    MMM: `${moment.month}月`,
    MM: String(moment.month).padStart(2, '0'),
    M: String(moment.month),
    DD: String(moment.day).padStart(2, '0'),
    D: String(moment.day),
    dddd: WEEKDAYS_ZH[weekday],
    ddd: WEEKDAYS_ZH_SHORT[weekday],
    dd: WEEKDAYS_ZH_SHORT[weekday].slice(-1),
    HH: String(moment.hour).padStart(2, '0'),
    H: String(moment.hour),
    hh: String(hour12).padStart(2, '0'),
    h: String(hour12),
    mm: String(moment.minute).padStart(2, '0'),
    m: String(moment.minute),
    ss: String(moment.second).padStart(2, '0'),
    s: String(moment.second),
    A: moment.hour < 12 ? '上午' : '下午',
    a: moment.hour < 12 ? 'am' : 'pm',
    SSS: String(Math.floor(moment.microsecond / 1000)).padStart(3, '0'),
  }
  const ordered = Object.keys(tokens).sort((left, right) => right.length - left.length)
  const pattern = new RegExp(ordered.join('|'), 'g')
  return fmt.replace(pattern, (match) => tokens[match])
}

/**
 * 时间族宏的求值顺序（macros.js postEnvMacros 顺序）。
 *
 * @param {string} content - 当前正文。
 * @param {MacroScope} scope - 作用域。
 * @returns {string} 替换后的正文。
 */
function applyTimeMacros(content, scope) {
  if (!content.includes('{{')) return content
  content = content.replace(ISOTIME, () => formatTokens(scope.markTime('isotime'), 'HH:mm'))
  content = content.replace(ISODATE, () => formatTokens(scope.markTime('isodate'), 'YYYY-MM-DD'))
  content = content.replace(TIME, () => formatTokens(scope.markTime('time'), 'HH:mm'))
  content = content.replace(DATE, () => formatTokens(scope.markTime('date'), 'YYYY年M月D日'))
  content = content.replace(WEEKDAY, () => formatTokens(scope.markTime('weekday'), 'dddd'))
  content = content.replace(DATETIMEFORMAT, (match, fmt) => formatTokens(scope.markTime('datetimeformat'), fmt.trim()))
  content = content.replace(TIME_UTC, (match, offset) => utcTime(scope, Number(offset)))
  return content
}

/**
 * `{{time_UTC±N}}`：把求值时刻换算到目标时区后按 `HH:mm` 输出。
 *
 * naive 的 `now` 先按本机本地时区解释（对应 `datetime.astimezone()`），
 * 与源实现一致。
 *
 * @param {MacroScope} scope - 作用域。
 * @param {number} offsetHours - 目标时区偏移（小时）。
 * @returns {string} `HH:mm`。
 */
function utcTime(scope, offsetHours) {
  const moment = scope.now
  const shifted = fromUtcMs(toEpochMs(moment) + offsetHours * 3600000)
  scope.markTime(`time_UTC${offsetHours >= 0 ? '+' : '-'}${Math.abs(offsetHours)}`)
  return formatTokens(shifted, 'HH:mm')
}

// --------------------------------------------------------------------------
// random / pick
// --------------------------------------------------------------------------

/**
 * 按酒馆 `getRandomReplaceMacro` 的规则切分候选列表。
 *
 * @param {string} listString - 候选串。
 * @returns {string[]} 候选数组。
 */
function splitOptions(listString) {
  if (listString.includes('::')) return listString.split('::')
  const placeholder = '\x00COMMA\x00'
  const parts = listString.replace(/\\,/g, placeholder).split(',')
  return parts.map((part) => part.trim().replaceAll(placeholder, ','))
}

/**
 * 对应酒馆 `getStringHash` 的稳定字符串哈希（实现不同，语义一致）：
 * 这里是 `sha256` 前 8 字节的大端无符号整数，与源实现的
 * `int.from_bytes(hashlib.sha256(...).digest()[:8], "big")` **逐位等价**。
 *
 * @param {string} value - 待哈希文本。
 * @returns {bigint} 64 位无符号整数。
 */
function stringHash(value) {
  const digest = createHash('sha256').update(value, 'utf8').digest()
  return digest.readBigUInt64BE(0)
}

/**
 * `{{random}}` 真随机；`{{pick}}` 一致种子（chat + 原文 + 位置）。
 *
 * @param {{index: number, group: string}} match - 匹配信息（`group` = 候选串，`index` = 原文偏移）。
 * @param {string} rawContent - 求值前的原文（`{{pick}}` 的种子来源）。
 * @param {MacroScope} scope - 作用域。
 * @param {'random'|'pick'} kind - 宏种类。
 * @returns {string} 抽出的候选。
 */
function draw(match, rawContent, scope, kind) {
  const options = splitOptions(match.group)
  if (options.length === 0) return ''
  /** @type {number} */
  let index
  if (kind === 'pick') {
    const seed = stringHash(`${scope.chat_id}-${stringHash(rawContent)}-${match.index}`)
    index = Number(seed % BigInt(options.length))
    scope.deterministic.pick = (scope.deterministic.pick ?? 0) + 1
  } else {
    const rng = makeRng(scope)
    index = Math.trunc(rng * options.length)
    if (index >= options.length) index = options.length - 1
  }
  scope.random_draws.push({
    macro: kind,
    offset: match.index,
    options: options.length,
    index,
    value: options[index],
  })
  return options[index]
}

/**
 * 返回 `[0,1)` 的随机数：注入 `rng_seed` 时可复现，否则真随机（酒馆行为）。
 *
 * 源实现用 `random.Random(f"{seed}:{len(random_draws)}")`（MT19937 + 字符串种子）；
 * JS 侧改用 `sha256("<seed>:<n>")` 的高 53 位。**可复现性契约不变**，
 * 但同一 `rng_seed` 在两个语言下抽出的候选不保证相同（见模块头注释）。
 *
 * @param {MacroScope} scope - 作用域。
 * @returns {number} `[0,1)` 的随机数。
 */
function makeRng(scope) {
  if (scope.rng_seed === null) return Math.random()
  const digest = createHash('sha256')
    .update(`${scope.rng_seed}:${scope.random_draws.length}`, 'utf8')
    .digest()
  return Number(digest.readBigUInt64BE(0) >> 11n) * (2 ** -53)
}

// --------------------------------------------------------------------------
// 审计
// --------------------------------------------------------------------------

/**
 * 取宏体里的宏名；取不到时退化为宏体的前 32 个码点。
 *
 * @param {string} body - 宏体（`{{` 与 `}}` 之间的内容）。
 * @returns {string} 宏名。
 */
function macroName(body) {
  const match = MACRO_NAME.exec(body)
  if (match) return match[1]
  return [...String(body).trim()].slice(0, 32).join('')
}

/**
 * 把残留的 `{{…}}` 宏名记入 `scope.unresolved`（去重、保序）。
 *
 * @param {string} content - 求值后的正文。
 * @param {MacroScope} scope - 作用域。
 * @returns {void}
 */
function recordUnresolved(content, scope) {
  for (const match of content.matchAll(ANY_MACRO)) {
    const name = macroName(match[1])
    if (name) scope.noteUnresolved(name)
  }
}

/**
 * 返回文本里残留的 `{{…}}` 宏名（去重、保序）。
 *
 * @param {string} text - 待审计文本。
 * @returns {string[]} 宏名列表。
 */
export function findUnresolvedMacros(text) {
  /** @type {string[]} */
  const names = []
  const seen = new Set()
  for (const match of String(text ?? '').matchAll(ANY_MACRO)) {
    const name = macroName(match[1])
    if (name && !seen.has(name.toLowerCase())) {
      seen.add(name.toLowerCase())
      names.push(name)
    }
  }
  return names
}

/**
 * 酒馆运行时宏名参考集合（供文档/CLI 提示使用）。
 *
 * @returns {string[]} 排序后的宏名列表。
 */
export function knownRuntimeNames() {
  return [...KNOWN_RUNTIME_NAMES].sort()
}