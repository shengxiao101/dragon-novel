/**
 * M1 稳定 JSON/hash 序列化工具，仅使用 Node 内置模块。
 *
 * 与设定侧 ``lib/json.js`` 的关系：那个模块服务于**已知会往返读改写**的项目文件，
 * 靠 `rawNumbers` 侧表把 `1.0` 的字面量钉住；本模块服务于**领域对象**，
 * 只接受 JSON 原生类型，形状由 `_primitive` 决定，因此规范 JSON 由本文件内的
 * 渲染器直接产出（数字按 `formatInt`/`formatFloat` 渲染，与 Python `repr` 对齐）。
 * 两者的 `canonical_json` 在输入都是 JSON 原生类型时逐字节等价。
 *
 * 错误形状：源 ``class SerializationError(ValueError)`` 不带稳定码，只有中文文案。
 * 本移植保留类名与**逐字符照抄的 message**，并把 `code` 设为 `'SerializationError'`
 * （与 `lib/errors.js` 的 `NovelError` 同形：`code` 字段可寻址，`message` 供作者阅读）。
 * 另有 `reason` 字段承载与 `message` 相同的中文文案，便于上层按形状分支。
 *
 * @module runtime/serialization
 */

import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { atomicWriteText } from '../lib/dsh.js'
import { formatFloat, formatInt, parse as parsePythonJson, quoteString } from '../lib/dsh.js'

/**
 * 原子写文本：先写同目录临时文件，再 `rename` 覆盖。
 *
 * 为什么必须有：普通 `writeFileSync` 在中途被中断（Ctrl-C、崩溃、断电、
 * 并发进程互踩）时会留下**被截断的文件**，而下游读它的代码会当成合法输入解析。
 * 设定侧所有写入都走原子替换，创作侧此前有四处漏了（`delta` 结果、草案元数据、
 * 上下文包 `--out`），本函数就是给这些地方补齐。
 *
 * 源实现里的 `write_text_atomic` **不在** `__all__` 内，但被
 * `runtime/compiler.py`、`runtime/draft_store.py`、`runtime/delta.py`、
 * `scripts/generate_chapter.py` 按名字导入；本移植据此把它作为公开导出。
 * 落盘保证（UTF-8 无 BOM、LF、fsync、同目录原子替换）由共享基础层的
 * `atomicWriteText` 提供，语义一致。
 * @param {string} path - 目标文件路径；父目录会被自动创建。
 * @param {string} text - 完整文本内容。
 * @returns {string} 目标文件路径。
 * @throws {Error} `code: 'WRITE_FAILED'` 当发布失败；原有文件保持不变。
 */
export function writeTextAtomic(path, text) {
  return atomicWriteText(path, text)
}

/**
 * 对象不能被编码为稳定 JSON。
 * @extends Error
 */
export class SerializationError extends Error {
  /**
   * @param {string} reason - 中文失败原因，逐字符照抄源实现。
   */
  constructor(reason) {
    super(reason)
    this.name = 'SerializationError'
    this.code = 'SerializationError'
    this.reason = reason
  }
}

/**
 * 判定一个值是否是"数据类"领域对象。
 *
 * Python 用 `dataclasses.is_dataclass()`。JS 侧没有 dataclass 语法，本仓库的移植约定
 * 给了两条并列的**契约标记**，任一成立即算领域对象：
 * 1. `toJSON()` 实例方法（本仓库领域对象类的统一转换入口，取代 Python 的
 *    `dataclasses.asdict` / `to_dict`），或
 * 2. `__dataclass_fields__` 静态标记（挂在构造函数上，或直接挂在对象上）。
 *
 * 两者都不是"任意类实例"，所以普通的业务 dict 仍会被 `dumps_model` 拒绝。
 * @param {unknown} value - 待判定值。
 * @returns {boolean} 是否为数据类领域对象。
 */
function isDataclass(value) {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false
  if (typeof value.toJSON === 'function') return true
  if (value.__dataclass_fields__ !== undefined) return true
  return typeof value.constructor === 'function' && value.constructor.__dataclass_fields__ !== undefined
}

/**
 * 取数据类的声明字段名（按声明顺序，与 Python `dataclasses.fields()` 一致）。
 * @param {object} value - 数据类实例或类。
 * @returns {string[]} 字段名列表。
 */
function dataclassFieldNames(value) {
  const declared = value.__dataclass_fields__
    ?? (typeof value.constructor === 'function' ? value.constructor.__dataclass_fields__ : undefined)
  if (declared !== null && typeof declared === 'object') return Object.keys(declared)
  return Object.keys(value)
}

/**
 * 递归地把领域对象转换成只含 JSON 原生类型的值。
 *
 * 领域对象的字段来源与源实现一致——**声明字段**，而不是"实例上恰好有的键"：
 * 有 `toJSON()` 就按类自己声明的形状取值（它决定 `name: undefined` 这类字段是否出现，
 * 与 Python 侧 `to_dict()` 省略 `name=None` 的行为对齐），否则按 `__dataclass_fields__`
 * 声明的顺序取值。
 * @param {unknown} value - 待转换值。
 * @returns {unknown} 只含 `null`/`string`/`number`/`boolean`/数组/普通对象的值。
 * @throws {SerializationError} 浮点为 NaN/±Infinity 或类型不受支持。
 */
function primitive(value) {
  if (isDataclass(value)) {
    const hasToJSON = typeof value.toJSON === 'function'
    const declared = hasToJSON ? value.toJSON() : value
    if (declared !== null && typeof declared === 'object') {
      const out = {}
      const names = hasToJSON ? Object.keys(declared) : dataclassFieldNames(value)
      for (const name of names) out[name] = primitive(declared[name])
      return out
    }
  }
  if (value === null || value === undefined) return value
  if (typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (Number.isNaN(value) || value === Infinity || value === -Infinity) {
      throw new SerializationError('不允许序列化 NaN 或无穷大')
    }
    return value
  }
  if (Array.isArray(value)) return value.map((item) => primitive(item))
  if (typeof value === 'object') {
    const out = {}
    for (const [key, item] of Object.entries(value)) out[key] = primitive(item)
    return out
  }
  throw new SerializationError(`不支持的 JSON 值类型：${typeof value}`)
}

/**
 * 把领域对象转换成只含 JSON 原生类型的值。
 * @param {unknown} value - 领域对象或 JSON 原生值。
 * @returns {unknown} 只含 JSON 原生类型的值（对象/数组为新建副本）。
 * @throws {SerializationError} 见 {@link primitive}。
 */
export function toPrimitive(value) {
  return primitive(value)
}

/**
 * 渲染规范 JSON：紧凑、键按码点序、非 ASCII 原样输出。
 *
 * 等价于 Python
 * `json.dumps(v, ensure_ascii=False, sort_keys=True, separators=(",", ":"))`。
 * @param {unknown} value - **已经过** {@link primitive} 的值。
 * @param {{numbers?: 'int'|'float', rawNumbers?: Map<number, string>|null}} [options] -
 *   数字渲染方式；`'float'` 让整数值渲染成 `1.0`（领域对象里的 Python `float` 字段需要用这一档）。
 * @returns {string} 规范 JSON 文本。
 */
function renderCanonical(value, options) {
  const numbers = options.numbers ?? 'int'
  const rawNumbers = options.rawNumbers ?? null
  const render = (item) => {
    if (item === null || item === undefined) return 'null'
    if (typeof item === 'boolean') return item ? 'true' : 'false'
    if (typeof item === 'number') {
      // 数字原始字面量优先：它来自 Python 侧数据（`parseJson` 的 `rawNumbers`），
      // 而 JS 的 Number 无法区分 `1` 与 `1.0`。丢掉这张表就会让摘要漂移。
      const raw = rawNumbers?.get(item)
      if (raw !== undefined) return raw
      return numbers === 'float' ? formatFloat(item) : formatInt(item)
    }
    if (typeof item === 'string') return quoteString(item)
    if (Array.isArray(item)) return `[${item.map(render).join(',')}]`
    if (typeof item === 'object') {
      const keys = Object.keys(item).sort(compareCodeUnits)
      return `{${keys.map((key) => `${quoteString(key)}:${render(item[key])}`).join(',')}}`
    }
    throw new SerializationError(`不支持的 JSON 值类型：${typeof item}`)
  }
  return render(value)
}

/**
 * 按 UTF-16 码元比较字符串（BMP 内等价于 Python 的码点序）。
 * @param {string} left - 左值。
 * @param {string} right - 右值。
 * @returns {number} 负数/0/正数。
 */
function compareCodeUnits(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

/**
 * 生成稳定、紧凑、UTF-8 友好的规范 JSON 字符串。
 * @param {unknown} value - 领域对象或 JSON 原生值。
 * @param {{numbers?: 'int'|'float', rawNumbers?: Map<number, string>|null}} [options] - 数字渲染方式。
 *   读取过 Python 侧 JSON（{@link loadModel} / `parseJson`）的值应把同一张 `rawNumbers`
 *   传回来，否则 `1.0` 会被写成 `1`，摘要随之漂移。
 * @returns {string} 规范 JSON 文本。
 * @throws {SerializationError} 值含 NaN/±Infinity 或不受支持的类型。
 */
export function canonicalJson(value, options = {}) {
  return renderCanonical(primitive(value), options)
}

/**
 * 对规范 JSON 的 UTF-8 字节计算小写 SHA-256。
 * @param {unknown} value - 领域对象或 JSON 原生值。
 * @param {{numbers?: 'int'|'float', rawNumbers?: Map<number, string>|null}} [options] - 数字渲染方式。
 * @returns {string} 裸 64 位小写十六进制摘要。
 * @throws {SerializationError} 同 {@link canonicalJson}。
 */
export function sha256Json(value, options = {}) {
  return createHash('sha256').update(canonicalJson(value, options), 'utf8').digest('hex')
}

/**
 * 序列化领域对象；拒绝非数据类对象以避免隐式字段漂移。
 * @param {unknown} model - 数据类领域对象。
 * @param {{rawNumbers?: Map<number, string>|null}} [options] - 数字原始字面量侧表，
 *   用于把从文件读回的对象按原字面量写出去（见 {@link loadModel}）。
 * @returns {string} 规范 JSON 文本。
 * @throws {SerializationError} `model` 不是数据类领域对象，或值不可序列化。
 */
export function dumpsModel(model, options = {}) {
  if (!isDataclass(model)) {
    throw new SerializationError('dumps_model 需要 dataclass 领域对象')
  }
  return canonicalJson(model, options)
}

/**
 * 从 JSON 文本调用指定领域对象的严格转换入口。
 *
 * 与源实现的一处**必要适配**（两条，都只放宽查找，不改变语义）：
 * 1. Python 的 `from_dict` 在 JS 侧改名为 `fromJSON`（见 PORTING.md 的
 *    `to_dict`/`from_dict` → `toJSON`/`fromJSON`）。查找顺序是 `from_dict` →
 *    `fromJSON` → `fromDict`。
 * 2. Python `json.loads` 让 `1.0` 保持 float、`1` 保持 int，JS 无此区分。这里用
 *    Python 兼容解析器拿到数字**原始字面量**侧表，并通过 `options.numbers` 把它交给
 *    `fromJSON(payload, context)`；返回的领域对象若要再 `dumpsModel` 出去，调用方应把
 *    同一张表传给 `dumpsModel(value, { rawNumbers })`，否则 `1.0` 会被写成 `1`。
 *    单参 `fromJSON` 实现不受影响。
 * @param {string} payload - JSON 文本。
 * @param {Function} modelType - 领域对象类。
 * @param {{numbers?: {rawNumbers?: Map<number, string>|null}}} [options] - 数字侧表出口；
 *   传入的对象的 `rawNumbers` 会被填充。
 * @returns {unknown} 领域对象实例。
 * @throws {SerializationError} JSON 无法解析、`modelType` 没有转换入口、
 *   或转换入口抛出 `Error`（领域校验失败）。
 */
export function loadsModel(payload, modelType, options = {}) {
  let data
  let rawNumbers = null
  try {
    const parsed = parsePythonJson(payload)
    data = parsed.value
    rawNumbers = parsed.rawNumbers
  } catch (error) {
    throw new SerializationError(`JSON 无法解析：${errorMessage(error)}`)
  }
  const fromDict = resolveFromDict(modelType)
  if (fromDict === null) throw new SerializationError('model_type 必须提供 from_dict')
  if (options.numbers !== undefined && options.numbers !== null) {
    options.numbers.rawNumbers = rawNumbers
  }
  try {
    return fromDict.call(modelType, data, { rawNumbers })
  } catch (error) {
    if (error instanceof Error) {
      throw new SerializationError(`领域对象校验失败：${errorMessage(error)}`)
    }
    throw error
  }
}

/**
 * 找出领域对象类的严格转换入口。
 * @param {unknown} modelType - 领域对象类。
 * @returns {Function|null} 可调用的转换函数，或 `null`。
 */
function resolveFromDict(modelType) {
  if (typeof modelType !== 'function' && (modelType === null || typeof modelType !== 'object')) return null
  for (const name of ['from_dict', 'fromJSON', 'fromDict']) {
    const candidate = modelType[name]
    if (typeof candidate === 'function') return candidate
  }
  return null
}

/**
 * 以 UTF-8 保存稳定 JSON；不负责候选/正文的授权语义。
 *
 * 原子写：半写的模型文件会被下游 `loadModel` 当成合法输入解析。
 * @param {string} path - 目标文件路径。
 * @param {unknown} model - 数据类领域对象。
 * @param {{rawNumbers?: Map<number, string>|null}} [options] - 数字原始字面量侧表，
 *   读改写同一份模型文件时必须传（否则 `1.0` 会写成 `1`）。
 * @returns {string} 目标文件路径。
 * @throws {SerializationError} `model` 不可序列化。
 * @throws {Error} `code: 'WRITE_FAILED'` 当原子发布失败（来自 `atomicWriteText`）。
 */
export function saveModel(path, model, options = {}) {
  atomicWriteText(path, dumpsModel(model, options) + '\n')
  return path
}

/**
 * 以 UTF-8 读取并严格解析领域对象。
 * @param {string} path - 模型文件路径。
 * @param {Function} modelType - 领域对象类，必须提供转换入口（见 {@link loadsModel}）。
 * @param {{numbers?: {rawNumbers?: Map<number, string>|null}}} [options] - 同 {@link loadsModel}。
 * @returns {unknown} 解析出的领域对象。
 * @throws {SerializationError} 文件不可读、JSON 无法解析或领域校验失败。
 */
export function loadModel(path, modelType, options = {}) {
  let payload
  try {
    payload = readFileSync(path, 'utf8')
  } catch (error) {
    throw new SerializationError(`无法读取模型：${errorMessage(error)}`)
  }
  return loadsModel(payload, modelType, options)
}

/**
 * 渲染异常文本，与 Python `str(exc)` 的形状对齐。
 * @param {unknown} error - 抛出的值。
 * @returns {string} 异常文本。
 */
function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}
