/**
 * 模型接入配置：把 base_url / api_key / model 放进技能自带的配置文件。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/model_config.py`。
 *
 * 位置
 * ----
 * ``assets/config/模型API.md``（技能自带；源实现里的技能根是 ``skills/novel-maker/``）。
 * 与设定侧的 ``assets/config/ComfyUI.md`` 同一套约定：**机器相关的取值放在技能自带的
 * 配置文件里**，代码只声明字段名。
 *
 * 取值优先级
 * ----------
 * **环境变量覆盖配置文件。** 理由：配置文件是"这台机器平时用什么"，而环境变量是
 * "这一次跑用什么"——按次切换模型/端点（换 key、指向本地 ollama、CI 里注入）比改文件
 * 更常见，也更安全（不必把临时 key 落盘）。
 *
 *     NOVEL_OPENAI_BASE_URL / NOVEL_OPENAI_API_KEY / NOVEL_OPENAI_MODEL
 *     NOVEL_OPENAI_TIMEOUT / NOVEL_OPENAI_MAX_RETRIES
 *
 * **两处都没有 → 明确报错**（{@link ModelConfigError}），不回退到任何默认端点。凭空猜一个
 * 端点只会把请求发到别处去，而那是最不该静默发生的事。
 *
 * 密钥安全
 * --------
 * 本文件含明文密钥，因此 ``novel-maker-skill/.gitignore`` 已把它排除；{@link ModelCredentials#toJSON}
 * 只回显密钥的前 6 位。
 *
 * 与源实现的**刻意差异**（仅定位方式，取值规则逐条照抄）
 * ----------------------------------------------------
 * 源实现用 `Path(__file__).resolve().parents[1]` 硬编码"技能根就在上一层"。JS 目标的目录层级
 * 与 Python 不同（`src/runtime/`），照抄层数只会拼出不存在的路径，所以改为
 * **显式候选路径列表**：从本模块所在目录逐级向上，在每个祖先目录里依次探测
 * {@link CONFIG_RELATIVE_CANDIDATES} 的每一个相对路径；取**第一个已存在**的候选，
 * 一个都不存在时退回到"含 `package.json` 的包根 + {@link CONFIG_RELATIVE}"。
 * 候选顺序见 {@link modelConfigCandidates}。
 *
 * @module runtime/model-config
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 相对技能根/包根的配置文件路径（与源实现 `CONFIG_RELATIVE` 逐字相同）。 */
export const CONFIG_RELATIVE = Object.freeze(['assets', 'config', '模型API.md'])

/**
 * 从每个祖先目录向下探测的相对路径列表，**顺序即优先级**：
 *
 * 1. `assets/config/模型API.md` —— JS 包的安装期布局（`<pkg>/assets/config/模型API.md`）；
 * 2. `skills/novel-maker/assets/config/模型API.md` —— 仓库布局下从 `novel-maker-skill/` 起算；
 * 3. `novel-maker-skill/skills/novel-maker/assets/config/模型API.md` —— 仓库布局下从工作区根起算。
 *
 * @type {ReadonlyArray<ReadonlyArray<string>>}
 */
export const CONFIG_RELATIVE_CANDIDATES = Object.freeze([
  Object.freeze(['assets', 'config', '模型API.md']),
  Object.freeze(['skills', 'novel-maker', 'assets', 'config', '模型API.md']),
  Object.freeze(['novel-maker-skill', 'skills', 'novel-maker', 'assets', 'config', '模型API.md']),
])

/**
 * 配置缺失或非法。源实现继承 `RuntimeError`，这里继承 `Error`。
 */
export class ModelConfigError extends Error {
  /**
   * @param {string} message - 中文诊断文案（逐字照抄源实现，含全角标点）。
   */
  constructor(message) {
    super(message)
    this.name = 'ModelConfigError'
  }
}

/**
 * 配置键 → 值类型标签。键是 `"组.键"`；标签 `'str' | 'int' | 'float'` 对应源实现的
 * `_ALLOWED` 里的 `str / int / float`。未登记的键一律报错，不静默忽略。
 * @type {Readonly<Record<string, 'str'|'int'|'float'>>}
 */
export const ALLOWED_FIELDS = Object.freeze({
  'api.base_url': 'str',
  'api.api_key': 'str',
  'api.model': 'str',
  'api.timeout_seconds': 'float',
  'api.max_retries': 'int',
  'api.logit_bias_supported': 'str',
  'api.protocol': 'str',
  'api.text_template': 'str',
})

/** 必填项，**顺序即错误文案里的枚举顺序**。 */
const REQUIRED = Object.freeze([['api', 'base_url'], ['api', 'api_key'], ['api', 'model']])

/**
 * 环境变量名 → 配置键（插入顺序即错误文案里的 `/` 连接顺序）。环境变量优先。
 * @type {Readonly<Record<string, string>>}
 */
export const ENV_KEYS = Object.freeze({
  NOVEL_OPENAI_BASE_URL: 'api.base_url',
  NOVEL_OPENAI_API_KEY: 'api.api_key',
  NOVEL_OPENAI_MODEL: 'api.model',
  NOVEL_OPENAI_TIMEOUT: 'api.timeout_seconds',
  NOVEL_OPENAI_MAX_RETRIES: 'api.max_retries',
  NOVEL_OPENAI_LOGIT_BIAS_SUPPORTED: 'api.logit_bias_supported',
  NOVEL_OPENAI_PROTOCOL: 'api.protocol',
  NOVEL_OPENAI_TEXT_TEMPLATE: 'api.text_template',
})

/** 围栏代码块：`` ```yaml `` 或 `` ```yml ``（源实现 `_FENCE_RE`，DOTALL → `[\s\S]`）。 */
const FENCE_RE = /```ya?ml\s*\n([\s\S]*?)```/

/** 缩进标量行：`组下的一项`（源实现 `_SCALAR_RE`）。 */
const SCALAR_RE = /^([ \t]*)([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*?)\s*$/

/** 整数：源实现 `re.fullmatch(r"-?\d+", value)`。 */
const INT_RE = /^-?\d+$/

/** 浮点：Python `float()` 接受的十进制写法（含 inf/nan 与指数）。 */
const FLOAT_RE = /^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/
const FLOAT_INF_RE = /^[+-]?(inf|infinity)$/i
const FLOAT_NAN_RE = /^[+-]?nan$/i

/** UTF-8 严格解码器；等价于 Python 的 `encoding="utf-8-sig"`（剥 BOM，非法字节报错）。 */
const UTF8 = new TextDecoder('utf-8', { fatal: true })

/**
 * Python `repr()` 对字符串的最小等价实现：单引号包裹，转义反斜杠、单引号与控制字符。
 * 只用于拼错误文案（源实现用 `{raw!r}`），非 ASCII 原样保留（与 Python 3 一致）。
 *
 * @param {string} text - 原始文本。
 * @returns {string} 形如 `'abc'` 的字面量文本。
 */
function pyReprString(text) {
  let out = "'"
  for (const char of String(text)) {
    if (char === '\\') out += '\\\\'
    else if (char === "'") out += "\\'"
    else if (char === '\n') out += '\\n'
    else if (char === '\r') out += '\\r'
    else if (char === '\t') out += '\\t'
    else if (char.codePointAt(0) < 0x20 || char.codePointAt(0) === 0x7f) {
      out += '\\x' + char.codePointAt(0).toString(16).padStart(2, '0')
    } else out += char
  }
  return out + "'"
}

/**
 * Python `str.expandtabs(4)`：制表符推进到**下一个 4 的倍数**列。
 *
 * 不能简单地把 `\t` 换成 4 个空格：`" \t"` 展开后是 4 列而不是 5 列，缩进判定会漂。
 *
 * @param {string} text - 待展开文本。
 * @param {number} [tabSize=4] - 制表位宽度。
 * @returns {string} 展开后的文本（不含制表符）。
 */
function expandTabs(text, tabSize = 4) {
  let out = ''
  let column = 0
  for (const char of String(text)) {
    if (char === '\t') {
      const pad = tabSize - (column % tabSize)
      out += ' '.repeat(pad)
      column += pad
    } else {
      out += char
      column += 1
    }
  }
  return out
}

/**
 * 去掉行尾注释（`#` 之前的内容），但引号内的 `#` 保留。
 *
 * 与源实现逐条对应：进入引号后只在同种引号处退出；引号外的第一个 `#` 截断。
 *
 * @param {string} raw - 原始值文本。
 * @returns {string} 剥注释后的文本（可能带行尾空格，未 trim）。
 */
function stripComment(raw) {
  let quote = ''
  const text = String(raw)
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (quote) {
      if (char === quote) quote = ''
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === '#') return text.slice(0, index)
  }
  return text
}

/**
 * 把配置里的原始文本转成目标类型。空串在 `float` 上是**错误**（Python `float("")` 抛错，
 * 而 JS 的 `Number("")` 会静默给 0——这里显式拦住）。
 *
 * @param {string} raw - 原始值文本。
 * @param {'str'|'int'|'float'} kind - 目标类型标签。
 * @returns {string|number} 转换后的值。
 * @throws {ModelConfigError} `配置项必须是整数：<repr>` 或 `配置项必须是数字：<repr>`——
 *   注意文案里的 `<repr>` 是**原始文本**（`{raw!r}`），不是转换后的值。
 */
function coerceValue(raw, kind) {
  let value = stripComment(raw).trim()
  if (value && value[0] === value[value.length - 1] && (value[0] === "'" || value[0] === '"')) {
    value = value.slice(1, -1)
  }
  if (kind === 'str') return value
  if (kind === 'int') {
    if (!INT_RE.test(value)) throw new ModelConfigError(`配置项必须是整数：${pyReprString(raw)}`)
    return Number.parseInt(value, 10)
  }
  if (FLOAT_INF_RE.test(value)) return value[0] === '-' ? -Infinity : Infinity
  if (FLOAT_NAN_RE.test(value)) return NaN
  if (!FLOAT_RE.test(value)) throw new ModelConfigError(`配置项必须是数字：${pyReprString(raw)}`)
  return Number(value)
}

/**
 * 解析配置文件正文。对应源实现的私有 `_parse`（被 parity 测试直接调用，故导出）。
 *
 * @param {string} text - 文件正文。
 * @param {{path?: string|URL}} [options] - 源实现的 keyword-only 参数 `path`；只用于错误文案。
 * @returns {Record<string, string|number>} 键是 `"组.键"` 的取值表（插入顺序即文件出现顺序）。
 * @throws {ModelConfigError} 缺围栏 / 行无法解析 / 顶层给了标量 / 缩进项在分组之前 / 未登记的键 /
 *   类型转换失败。文案逐字照抄源实现。
 */
export function parseModelConfig(text, options = {}) {
  const path = options.path === undefined || options.path === null ? '' : String(options.path)
  const match = FENCE_RE.exec(String(text))
  if (match === null) {
    throw new ModelConfigError(`配置缺少 \`\`\`yaml 代码块：${path}`)
  }
  /** @type {Record<string, string|number>} */
  const values = {}
  let group = null
  for (const line of match[1].split(/\r\n|\r|\n/)) {
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    const entry = SCALAR_RE.exec(line)
    if (entry === null) {
      throw new ModelConfigError(`配置行无法解析：${pyReprString(line.trim())}`)
    }
    const indent = expandTabs(entry[1]).length
    const key = entry[2]
    const raw = entry[3]
    if (indent === 0) {
      if (raw) {
        throw new ModelConfigError(`配置顶层只能是分组：${pyReprString(line.trim())}`)
      }
      group = key
      continue
    }
    if (group === null) {
      throw new ModelConfigError(`缩进项出现在任何分组之前：${pyReprString(line.trim())}`)
    }
    const spec = ALLOWED_FIELDS[`${group}.${key}`]
    if (spec === undefined) {
      throw new ModelConfigError(`未登记的配置项：${group}.${key}`)
    }
    values[`${group}.${key}`] = coerceValue(raw, spec)
  }
  return values
}

/**
 * 候选配置路径（**顺序即优先级**，见 {@link CONFIG_RELATIVE_CANDIDATES}）。
 *
 * @param {{configPath?: string|null, skillRoot?: string|null, moduleUrl?: string|URL}} [options]
 *   `configPath` 显式指定文件（最高优先级，直接放在首位）；`skillRoot` 显式指定技能根
 *   （按 {@link CONFIG_RELATIVE} 拼接）；`moduleUrl` 覆盖向上探测的起点（默认本模块）。
 * @returns {string[]} 去重后的绝对/相对路径列表（未做存在性判断）。
 */
export function modelConfigCandidates(options = {}) {
  const out = []
  if (options.configPath) out.push(String(options.configPath))
  if (options.skillRoot) out.push(join(String(options.skillRoot), ...CONFIG_RELATIVE))
  const moduleFile = options.moduleUrl ? fileURLToPath(options.moduleUrl) : fileURLToPath(import.meta.url)
  let directory = dirname(moduleFile)
  for (;;) {
    for (const relative of CONFIG_RELATIVE_CANDIDATES) {
      out.push(join(directory, ...relative))
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  const seen = new Set()
  const unique = []
  for (const candidate of out) {
    const folded = candidate.toLowerCase()
    if (seen.has(folded)) continue
    seen.add(folded)
    unique.push(candidate)
  }
  return unique
}

/**
 * 从本模块向上找到最近的包根（含 `package.json` 的祖先目录）。
 *
 * @param {{moduleUrl?: string|URL}} [options] - 探测起点覆盖。
 * @returns {string|null} 包根绝对路径；一个都找不到时返回 `null`。
 */
function packageRoot(options = {}) {
  const moduleFile = options.moduleUrl ? fileURLToPath(options.moduleUrl) : fileURLToPath(import.meta.url)
  let directory = dirname(moduleFile)
  for (;;) {
    if (existsSync(join(directory, 'package.json'))) return directory
    const parent = dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
}

/**
 * 技能自带的模型配置路径。
 *
 * 与源实现的差异：不硬编码"技能根在上一层"，而是取 {@link modelConfigCandidates} 里
 * **第一个已存在**的候选；都不存在时退回到包根（或本模块目录）下的 {@link CONFIG_RELATIVE}。
 * 与源实现相同的是：**本函数只算路径，不判断可读性、不读文件**——文件不存在交给
 * {@link loadModelConfig} 返回 `null`。
 *
 * @param {{configPath?: string|null, skillRoot?: string|null, moduleUrl?: string|URL}} [options] - 同 {@link modelConfigCandidates}。
 * @returns {string} 配置文件路径（字符串形式，等价于源实现的 `Path`）。
 */
export function modelConfigPath(options = {}) {
  const candidates = modelConfigCandidates(options)
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  const root = packageRoot(options)
  if (root !== null) return join(root, ...CONFIG_RELATIVE)
  return resolve(dirname(fileURLToPath(import.meta.url)), ...CONFIG_RELATIVE)
}

/**
 * 读配置文件；**文件不存在返回 `null`**（调用方据此转用环境变量或报错）。
 *
 * @param {string|null} [path] - 配置文件路径；`null` 走 {@link modelConfigPath}。
 * @returns {Record<string, string|number>|null} 取值表；文件不存在时 `null`。
 * @throws {ModelConfigError} 正文非法（缺围栏、未登记的键…）。
 * @throws {Error} 文件存在但读不了（权限/IO），以及非法 UTF-8——与源实现「读取失败不吞」
 *   的行为一致。
 */
export function loadModelConfig(path = null) {
  const target = path === null || path === undefined ? modelConfigPath() : String(path)
  if (!existsSync(target)) return null
  return parseModelConfig(UTF8.decode(readFileSync(target)), { path: target })
}

/**
 * 已解析的凭据 + 来源（便于报告"这次用的是文件还是环境变量"，不必猜）。
 *
 * 源实现用 `__slots__`；JS 类实例字段等价。取值用 {@link ModelCredentials#get}
 * （JS 不能重载 `[]`，源实现的 `__getitem__` 没有 JS 等价写法）。
 */
export class ModelCredentials {
  /**
   * @param {Record<string, string|number>} values - 合并后的取值表（键是 `"组.键"`）。
   * @param {string} source - `'env'` | `'file'` | `'env+file'`。
   * @param {string|null} path - 实际读到的配置文件路径；没读文件时为 `null`。
   */
  constructor(values, source, path) {
    this.values = values
    this.source = source
    this.path = path
  }

  /**
   * 取值；缺键时抛错（对应源实现的 `__getitem__`，即 Python 的 `KeyError`）。
   *
   * @param {string} key - 配置键，例如 `'api.base_url'`。
   * @returns {string|number} 该键的取值。
   * @throws {Error} 键不存在（`message` 为键名，等价于 Python `KeyError`）。
   */
  value(key) {
    if (!Object.prototype.hasOwnProperty.call(this.values, key)) {
      throw new Error(String(key))
    }
    return this.values[key]
  }

  /**
   * 取值或默认值（对应源实现的 `get`）。
   *
   * @param {string} key - 配置键。
   * @param {unknown} [defaultValue=null] - 缺键时的返回值。
   * @returns {unknown} 取值或默认值。
   */
  get(key, defaultValue = null) {
    return Object.prototype.hasOwnProperty.call(this.values, key)
      ? this.values[key]
      : defaultValue
  }

  /**
   * 脱敏输出：密钥只留前 6 位，绝不在报告里回显完整值。
   *
   * @returns {{source: string, path: string|null} & Record<string, unknown>} 可外报对象；
   *   `api.api_key` 形如 `abc123…(41)`，空密钥为 `""`。
   * @remarks 源实现用 `len(key)`（Python 码点数），这里用 `String.length`（UTF-16 码元数）；
   *   密钥是 ASCII 时两者相同。
   */
  toJSON() {
    const shown = { ...this.values }
    const key = String(shown['api.api_key'] || '')
    shown['api.api_key'] = key ? `${key.slice(0, 6)}…(${key.length})` : ''
    return { source: this.source, path: this.path ? String(this.path) : null, ...shown }
  }
}

/**
 * 合并配置文件与环境变量（**环境变量优先**），返回已校验的凭据。
 *
 * 缺项时抛 {@link ModelConfigError} 并点名缺的是哪一项、以及查过哪些位置：
 * `MODEL_MISSING_CONFIG: 缺少 a、b；已查 <path>（存在/不存在）与环境变量 X/Y/...`。
 *
 * @param {string|null} [configPath] - 配置文件路径；`null` 走 {@link modelConfigPath}。
 * @param {{model?: string|null, env?: Record<string, string>|null}} [options] - 源实现的
 *   keyword-only 参数 `model`（显式指定的模型名，优先级最高）与 `env`
 *   （环境变量表；`null` 时读 `process.env`，**空对象表示不使用任何环境变量**）。
 * @returns {ModelCredentials} 凭据与来源。
 * @throws {ModelConfigError} 三项必填项任一缺失（含配置文件本身非法时的解析错误）。
 */
export function resolveCredentials(configPath = null, options = {}) {
  const { model = null } = options
  const environ = options.env === undefined || options.env === null ? process.env : options.env
  const target = configPath === null || configPath === undefined ? modelConfigPath() : String(configPath)
  const fromFile = loadModelConfig(target)
  const merged = { ...(fromFile ?? {}) }
  const usedFile = fromFile !== null
  let usedEnv = false
  for (const [envKey, configKey] of Object.entries(ENV_KEYS)) {
    const raw = String(environ[envKey] ?? '').trim()
    if (!raw) continue
    merged[configKey] = coerceValue(raw, ALLOWED_FIELDS[configKey])
    usedEnv = true
  }
  if (model) merged['api.model'] = model

  // 源实现写的是 `str(merged.get(key) or "")`：0 / 0.0 因此也算"缺"。
  const missing = REQUIRED.filter(([group, key]) => !String(merged[`${group}.${key}`] || '').trim())
  if (missing.length > 0) {
    throw new ModelConfigError(
      'MODEL_MISSING_CONFIG: 缺少 '
      + missing.map(([group, key]) => `${group}.${key}`).join('、')
      + `；已查 ${target}（${usedFile ? '存在' : '不存在'}）`
      + '与环境变量 ' + Object.keys(ENV_KEYS).join('/'),
    )
  }
  const source = usedEnv && usedFile ? 'env+file' : (usedEnv ? 'env' : 'file')
  return new ModelCredentials(merged, source, usedFile ? target : null)
}
