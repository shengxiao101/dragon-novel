/**
 * 可注入的 token 计数抽象。
 *
 * 精确计数依赖调用方提供的后端；未知模型永远显式退回启发式计数，并在
 * 返回值中标记 fallback，避免把估算结果伪装成供应商精确值。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/tokenizer.py`。
 *
 * 移植层差异（不影响任何可见文案与返回值形状）
 * ------------------------------------------
 *
 * - **`tiktoken` 惰性加载**：源实现用 `importlib.import_module("tiktoken")`，导入失败即
 *   `ImportError` → 返回 `None`。JS 侧没有内置的"可选依赖导入"，本文件改用
 *   `createRequire(import.meta.url)("tiktoken")` 并在 **第一次需要时**解析（惰性 + 记忆化），
 *   失败一律返回 `null`（与 Python 的 `ImportError` 分支等价）。同时导出
 *   {@link dependencies}，测试可注入等价替身替代"真实存在的 tiktoken"。
 * - **`repr(str)`**：`warning` 与 `TokenizerError` 文案里带 `{model!r}`，本文件用
 *   {@link pyRepr} 复刻（单引号优先；串内有单引号且无双引号时改用双引号）。
 * - **`str(None)` 在 Python 是 `"None"`**：`message.get("role")` 显式写 `None` 时源实现统计的是
 *   字符串 `"None"`。本文件用 {@link pyText} 复刻，`null`/`undefined` 都得到 `"None"`。
 * - **码点 vs 码元**：源实现的 `_CJK_RE` / `_WORD_RE` 是 Python 正则（按**码点**），
 *   `len(text)` 也是码点数。JS 侧一律用 {@link codePointLength} / `Array.from` 取码点数，
 *   `\p{Nd}` 之类按码点的类也逐字照抄（不缩小范围）。
 * - **`math.ceil(len/4)`** → `Math.ceil`：对 `[A-Za-z0-9_]` 的整数字节长度两者完全一致，
 *   只是源码里的浮点写法（Python 的 `/`）在 JS 里改用整数写法避免不必要的浮点。
 *
 * @module runtime/tokenizer
 */

import { createRequire } from 'node:module'

/** CJK 统一表意文字（含扩展 A）：与源实现 `[\u4e00-\u9fff\u3400-\u4dbf]` 逐字相同。 */
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/gu

/** 拉丁数字词：与源实现 `[A-Za-z0-9_]+` 逐字相同。 */
const WORD_RE = /[A-Za-z0-9_]+/g

/** `tiktoken` 的模块名（惰性解析的目标）。 */
const TIKTOKEN_MODULE = 'tiktoken'

/**
 * tokenizer 后端返回非法结果。
 *
 * 源实现是 `class TokenizerError(ValueError)`：本类保持同名，`message` 与源实现的
 * f-string 逐字相同（`"tokenizer 不认识模型 '<model>'"` / `"tokenizer 后端必须返回非负整数"`）。
 *
 * @extends Error
 */
export class TokenizerError extends Error {
  /**
   * @param {string} message - 与源实现逐字相同的中文原因。
   */
  constructor(message) {
    super(message)
    this.name = 'TokenizerError'
  }
}

/**
 * `repr()` 对字符串的引号选择与转义（单引号优先，串内有单引号且无双引号时改用双引号）。
 *
 * 只用于 `{model!r}` 这类标量插值，与 `versioning.js` 的 `pyQuote` 同形；这里本地实现
 * 一份是因为 `src/lib/**` 已冻结，不允许新增共享导出。
 *
 * @param {string} text - 文本。
 * @returns {string} Python 风格的带引号字面量。
 */
function pyQuote(text) {
  const quote = text.includes("'") && !text.includes('"') ? '"' : "'"
  let out = ''
  for (const character of text) {
    if (character === '\\') out += '\\\\'
    else if (character === quote) out += `\\${character}`
    else if (character === '\n') out += '\\n'
    else if (character === '\r') out += '\\r'
    else if (character === '\t') out += '\\t'
    else if (character < ' ') out += `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`
    else out += character
  }
  return `${quote}${out}${quote}`
}

/**
 * `repr()` 的常用子集：标量、字符串、数组、对象。
 * @param {unknown} value - 任意值。
 * @returns {string} Python 风格的 `repr` 文本。
 */
function pyRepr(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'bigint') return String(value)
  if (typeof value === 'string') return pyQuote(value)
  if (Array.isArray(value)) return `[${value.map((item) => pyRepr(item)).join(', ')}]`
  if (typeof value === 'object') {
    const entries = Object.entries(value).map(([key, item]) => `${pyRepr(key)}: ${pyRepr(item)}`)
    return `{${entries.join(', ')}}`
  }
  return String(value)
}

/**
 * `str(value)` 的等价物：Python 的 `str(None)` 是 `"None"`（不是空串），
 * 因此 `message.get("role")` 显式写 `None` 时统计的是那 4 个字符。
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
  if (Array.isArray(value)) return pyRepr(value)
  if (typeof value === 'object') return pyRepr(value)
  return String(value)
}

/**
 * `len(text)` 与 `len(match.group(0))` 的码点数等价物。
 *
 * 源实现的 `len(str)` 按 **Unicode 码点**计数，JS 的 `.length` 按 UTF-16 码元。ASCII 与
 * BMP 输入两者一致；星平面字符（如 emoji）在源实现记 1、按码元记 2，本移植统一取码点数
 * 以求与 Python 同尺。
 *
 * @param {string} text - 文本。
 * @returns {number} 码点数。
 */
function codePointLength(text) {
  return Array.from(text).length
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
 * 注入点对象：
 *
 * - {@link optionalTiktokenBackendDependency}：`_optional_tiktoken_backend` 的替换点。
 *   源实现里它是模块函数，测试用 `mock.patch.object` 整体替换；JS 的 ESM 绑定不可写，
 *   因此这里给一个**可写字段**。生产运行时保持 `null`（按惰性 `require` 解析）。
 *
 * @type {{optionalTiktokenBackend: (() => (object|null))|null}}
 */
export const dependencies = {
  optionalTiktokenBackend: null,
}

/** 惰性 `require`（源实现用 `importlib.import_module`）。 */
const _require = createRequire(import.meta.url)

/** 已解析的 `tiktoken` 模块（记忆化；`null` 表示"已确认不可用"）。 */
let _tiktokenModule = null
/** 是否已经尝试解析过 `tiktoken`（区分"没试过"与"试过且不可用"）。 */
let _tiktokenResolved = false

/**
 * 可选的精确计数后端（源实现 `_optional_tiktoken_backend`）。
 *
 * 依赖被注入（或本机恰好装了 `tiktoken`）时返回 {@link TiktokenBackend}，否则返回 `null`，
 * 使技能在离线环境仍可用。记忆化：解析只做一次。
 *
 * @returns {TiktokenBackend|null} 后端或 `null`。
 */
function _optionalTiktokenBackend() {
  if (!_tiktokenResolved) {
    try {
      const module = _require(TIKTOKEN_MODULE)
      _tiktokenModule = module === null || module === undefined ? null : module
    } catch {
      // 源实现的 `except ImportError: return None`。
      _tiktokenModule = null
    }
    _tiktokenResolved = true
  }
  return _tiktokenModule === null ? null : new TiktokenBackend(_tiktokenModule)
}

/**
 * {@link dependencies} 里的注入替身（`null` 时走惰性 `require`）。
 * @returns {TiktokenBackend|null} 可用的后端。
 */
function optionalTiktokenBackend() {
  const injected = dependencies.optionalTiktokenBackend
  if (injected !== null && injected !== undefined) return injected()
  return _optionalTiktokenBackend()
}

/**
 * Optional exact text-token backend for OpenAI-compatible model names.
 *
 * The dependency is injected so the skill remains usable offline. Message
 * framing follows the common chat-completions contract; provider-specific
 * framing should supply its own backend instead of claiming exactness.
 *
 * 源实现的 `supports_model` / `_encoding` 是 Python 方法，本移植保持 class 形态，
 * `module` 字段照抄（源实现是公开属性 `self.module`）。
 */
export class TiktokenBackend {
  /**
   * @param {{encoding_for_model: (model: string) => unknown}} module - 注入的 tiktoken 模块。
   */
  constructor(module) {
    /** 注入的 tiktoken 模块（源实现 `self.module`）。 */
    this.module = module
  }

  /**
   * 取模型的编码器（源实现 `_encoding`）。
   *
   * 等价说明：Python 捕获 `(KeyError, ValueError)`；JS 侧的后端是任意对象，
   * 这里按"任何异常都视为不认识该模型"处理（等价于源实现只把这两类异常当"不认识"，
   * 其余异常上抛的差别只可能出现在非 Python 后端上，而 JS 侧不存在 KeyError）。
   *
   * @param {string} model - 模型名。
   * @returns {unknown} 编码器，不认识时为 `null`。
   */
  _encoding(model) {
    try {
      const encoding = this.module.encoding_for_model(model)
      return encoding === undefined ? null : encoding
    } catch {
      return null
    }
  }

  /**
   * @param {string} model - 模型名。
   * @returns {boolean} 该模型是否被后端精确支持。
   */
  supportsModel(model) {
    return this._encoding(model) !== null
  }

  /**
   * @param {string} text - 文本。
   * @param {string} model - 模型名。
   * @returns {number} 精确 token 数。
   * @throws {TokenizerError} 后端不认识该模型（文案与源实现逐字相同）。
   */
  countText(text, model) {
    const encoding = this._encoding(model)
    if (encoding === null) {
      throw new TokenizerError(`tiktoken 不认识模型 ${pyRepr(model)}`)
    }
    return Array.from(encoding.encode(text)).length
  }

  /**
   * @param {Record<string, unknown>[]} messages - 消息列表。
   * @param {string} model - 模型名。
   * @returns {number} 精确 token 数（含 chat-completions 固定框架）。
   * @throws {TokenizerError} 后端不认识该模型（文案与源实现逐字相同）。
   */
  countMessages(messages, model) {
    const encoding = this._encoding(model)
    if (encoding === null) {
      throw new TokenizerError(`tiktoken 不认识模型 ${pyRepr(model)}`)
    }
    let total = 3
    for (const message of messages) {
      total += 3
      total += Array.from(encoding.encode(pyText(message?.role ?? null))).length
      total += Array.from(encoding.encode(pyText(message?.content ?? null))).length
      if (truthy(message?.name)) {
        total += 1 + Array.from(encoding.encode(pyText(message.name))).length
      }
    }
    return total
  }
}

/**
 * `bool(value)` 的 Python 语义（`0`/`""`/`None`/空容器为假）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 真值判定。
 */
function truthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0
  if (typeof value === 'bigint') return value !== 0n
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
}

/**
 * `getattr(backend, name, None)` 的近似：返回可调用的方法或 `null`。
 *
 * 等价说明：源实现把 **`dict` 实例**与普通对象分开处理（`isinstance(backend, dict)` 时走
 * `backend.get(name)`）。JS 侧用 {@link isMapping} + `typeof backend.get === 'function'`
 * 复刻：只有"对象且带 `get` 方法"才走映射分支，普通对象与类实例走属性分支。
 *
 * @param {unknown} backend - 后端。
 * @param {string} name - 方法名。
 * @returns {((...args: unknown[]) => unknown)|null} 方法或 `null`。
 */
function _backendMethod(backend, name) {
  if (typeof backend?.get === 'function') {
    const value = backend.get(name)
    return typeof value === 'function' ? value : null
  }
  const value = backend?.[name]
  return typeof value === 'function' ? value : null
}

/**
 * `_supports_model`：后端是否支持该模型。
 *
 * 查表顺序与源实现一致：`supports_model` 方法 → `supported_models` 容器 → 后端本身当映射。
 *
 * @param {unknown} backend - 后端。
 * @param {string} model - 模型名。
 * @returns {boolean} 是否支持。
 */
function _supportsModel(backend, model) {
  const supports = backend?.['supports_model'] ?? backend?.['supportsModel']
  if (typeof supports === 'function') return Boolean(supports.call(backend, model))
  const supported = _attribute(backend, 'supported_models')
  if (supported !== null && supported !== undefined) {
    if (typeof supported.has === 'function') return Boolean(supported.has(model))
    if (Array.isArray(supported)) return supported.includes(model)
    if (typeof supported[Symbol.iterator] === 'function') return [...supported].includes(model)
    return false
  }
  if (isMapping(backend)) return Object.hasOwn(backend, model)
  return false
}

/**
 * `getattr(value, name, None)` 的近似（只看属性，不调用）。
 * @param {unknown} value - 目标。
 * @param {string} name - 属性名。
 * @returns {unknown} 属性值或 `null`。
 */
function _attribute(value, name) {
  if (value === null || value === undefined) return null
  const result = value[name]
  return result === undefined ? null : result
}

/**
 * `_validate_count`：后端返回值必须是非负整数。
 *
 * 等价说明：Python 的 `isinstance(value, int)` 对 `True`/`False` 也为真，但源实现**显式排除**
 * `bool`；JS 侧 `typeof true !== 'number'` 天然被拒，行为一致。字符串数字（如 `"12"`）
 * 在 Python 不是 `int`、在 JS 不是 number，同样被拒。
 *
 * @param {unknown} value - 后端返回值。
 * @returns {number} 非负整数。
 * @throws {TokenizerError} 不是非负整数时（文案与源实现逐字相同）。
 */
function _validateCount(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new TokenizerError('tokenizer 后端必须返回非负整数')
  }
  return value
}

/**
 * 无依赖 fallback：中文按字，拉丁数字词按约四字符一个 token。
 *
 * @param {string} text - 文本。
 * @returns {number} 估算 token 数；空串为 0。
 */
export function heuristicCountText(text) {
  if (!text) return 0
  const cjk = [...text.matchAll(CJK_RE)].length
  let words = 0
  let wordCharacters = 0
  for (const match of text.matchAll(WORD_RE)) {
    const length = codePointLength(match[0])
    words += Math.max(1, Math.ceil(length / 4))
    wordCharacters += length
  }
  const punctuation = codePointLength(text) - cjk - wordCharacters
  return cjk + words + Math.max(0, punctuation)
}

/**
 * Tokenizer：把"是否有精确后端"这一决定集中在一处。
 *
 * 源实现 `__init__` 里 `backend if backend is not None else _optional_tiktoken_backend()`：
 * 显式传 `null`/`undefined` 都会走自动探测（与 Python 把 `None` 当缺省一致）。
 */
export class Tokenizer {
  /**
   * @param {unknown} [backend] - 注入的后端；缺省时自动探测可用的精确后端。
   */
  constructor(backend = null) {
    this.backend = backend === null || backend === undefined ? optionalTiktokenBackend() : backend
  }

  /**
   * 统计文本 token，并**显式标注**结果是精确值还是 fallback 估算。
   *
   * @param {string} text - 文本。
   * @param {string} model - 模型名。
   * @returns {{tokens: number, model: string, backend: string, exact: boolean, fallback: boolean,
   *   warning: string|null}} 计数信息；未知模型时 `backend: "heuristic"`、`fallback: true`。
   * @throws {TypeError} `text` 不是字符串（文案 `"text 必须是字符串"`，同源实现的 `TypeError`）。
   * @throws {TokenizerError} 后端返回了非整数。
   */
  countTextInfo(text, model) {
    if (typeof text !== 'string') {
      throw new TypeError('text 必须是字符串')
    }
    const method = this.backend === null || this.backend === undefined
      ? null
      : _backendMethod(this.backend, 'count_text') ?? _backendMethod(this.backend, 'countText')
    if (method !== null && _supportsModel(this.backend, model)) {
      return {
        tokens: _validateCount(method.call(this.backend, text, model)),
        model,
        backend: 'injected',
        exact: true,
        fallback: false,
        warning: null,
      }
    }
    return {
      tokens: heuristicCountText(text),
      model,
      backend: 'heuristic',
      exact: false,
      fallback: true,
      warning: `未知模型 ${pyRepr(model)}，已使用 heuristic fallback token 估算`,
    }
  }

  /**
   * 统计消息列表 token，并显式标注精确/估算。
   *
   * 等价说明：fallback 路径的固定开销是**总计 2 + 每条 4**（源实现 `total = 2` 与
   * `total += 4`），与精确后端（`TiktokenBackend`）的 3/3 框架不同——两者各自照抄。
   *
   * @param {Record<string, unknown>[]} messages - 消息列表。
   * @param {string} model - 模型名。
   * @returns {{tokens: number, model: string, backend: string, exact: boolean, fallback: boolean,
   *   warning: string|null}} 计数信息。
   * @throws {TypeError} `messages` 不是数组（`"messages 必须是 list"`）或某条不是映射
   *   （`"每条 message 必须是 dict"`）。
   * @throws {TokenizerError} 后端返回了非整数。
   */
  countMessagesInfo(messages, model) {
    if (!Array.isArray(messages)) {
      throw new TypeError('messages 必须是 list')
    }
    const method = this.backend === null || this.backend === undefined
      ? null
      : _backendMethod(this.backend, 'count_messages') ?? _backendMethod(this.backend, 'countMessages')
    if (method !== null && _supportsModel(this.backend, model)) {
      return {
        tokens: _validateCount(method.call(this.backend, messages, model)),
        model,
        backend: 'injected',
        exact: true,
        fallback: false,
        warning: null,
      }
    }
    let total = 2
    for (const message of messages) {
      if (!isMapping(message)) {
        throw new TypeError('每条 message 必须是 dict')
      }
      total += 4 + heuristicCountText(pyText(message?.role ?? null))
      total += heuristicCountText(pyText(message?.content ?? null))
    }
    return {
      tokens: total,
      model,
      backend: 'heuristic',
      exact: false,
      fallback: true,
      warning: `未知模型 ${pyRepr(model)}，已使用 heuristic fallback token 估算`,
    }
  }

  /**
   * @param {string} text - 文本。
   * @param {string} model - 模型名。
   * @returns {number} token 数（精确或估算）。
   * @throws {TypeError|TokenizerError} 见 {@link Tokenizer#countTextInfo}。
   */
  countText(text, model) {
    return this.countTextInfo(text, model).tokens
  }

  /**
   * @param {Record<string, unknown>[]} messages - 消息列表。
   * @param {string} model - 模型名。
   * @returns {number} token 数（精确或估算）。
   * @throws {TypeError|TokenizerError} 见 {@link Tokenizer#countMessagesInfo}。
   */
  countMessages(messages, model) {
    return this.countMessagesInfo(messages, model).tokens
  }
}

/**
 * 模块级便捷函数（源实现的同名薄封装）。
 * @param {string} text - 文本。
 * @param {string} model - 模型名。
 * @param {{backend?: unknown}} [options] - `backend` 为注入的后端。
 * @returns {ReturnType<Tokenizer['countTextInfo']>} 计数信息。
 */
export function countTextInfo(text, model, options = {}) {
  return new Tokenizer(options.backend ?? null).countTextInfo(text, model)
}

/**
 * @param {Record<string, unknown>[]} messages - 消息列表。
 * @param {string} model - 模型名。
 * @param {{backend?: unknown}} [options] - `backend` 为注入的后端。
 * @returns {ReturnType<Tokenizer['countMessagesInfo']>} 计数信息。
 */
export function countMessagesInfo(messages, model, options = {}) {
  return new Tokenizer(options.backend ?? null).countMessagesInfo(messages, model)
}

/**
 * @param {string} text - 文本。
 * @param {string} model - 模型名。
 * @param {{backend?: unknown}} [options] - `backend` 为注入的后端。
 * @returns {number} token 数。
 */
export function countText(text, model, options = {}) {
  return countTextInfo(text, model, options).tokens
}

/**
 * @param {Record<string, unknown>[]} messages - 消息列表。
 * @param {string} model - 模型名。
 * @param {{backend?: unknown}} [options] - `backend` 为注入的后端。
 * @returns {number} token 数。
 */
export function countMessages(messages, model, options = {}) {
  return countMessagesInfo(messages, model, options).tokens
}

/**
 * 保留源实现的**私有名**导出（测试需要 patch 它，与 `compiler-knowledge.js` 保留
 * `ID_LINE_RE` 的处置相同）。生产代码只经由 {@link dependencies} 或默认惰性解析使用。
 *
 * @type {() => (TiktokenBackend|null)}
 */
export const _optional_tiktoken_backend = optionalTiktokenBackend

/** `snake_case` 别名（源实现的公开名）。 */
export const heuristic_count_text = heuristicCountText
export const count_text_info = countTextInfo
export const count_messages_info = countMessagesInfo
export const count_text = countText
export const count_messages = countMessages

/** 源实现的 `__all__`。 */
export const __all__ = [
  'Tokenizer',
  'TokenizerError',
  'TiktokenBackend',
  'count_messages',
  'count_messages_info',
  'count_text',
  'count_text_info',
  'heuristic_count_text',
]
