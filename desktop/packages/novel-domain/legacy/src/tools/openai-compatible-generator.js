/**
 * M6.1 OpenAI-compatible generator —— 外围适配器，不进 `generation_eval.py`。
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/tools/openai_compatible_generator.py`。
 *
 * 协议：stdin 收一个 job JSON（`generation_eval.py generate --generator` 传入），
 * 读取 prompt → POST `{base}/chat/completions` → stdout 回 `{"generation": ...,
 * "model":..., "temperature":..., "top_p":..., "max_tokens":..., "seed":...}`。
 *
 * 消息结构固定（三组 A/B/Oracle 完全同构，唯一变量是 prompt 内容本身）：
 *   system = 固定写作指令（常量，不随 arm 变化）
 *   user   = `job["prompt"]`（规则+上下文+输出标记一体）
 * 不使用多段拼接/按 section 拆分，保证任何 arm 都不会因消息结构差异引入变量。
 *
 * 配置（环境变量）：
 *   `OPENAI_BASE_URL`     必填。兼容三种形态：完整 `/chat/completions` URL、
 *                         以 `/v1` 结尾、或裸 host（自动补 `/v1/chat/completions`）。
 *   `OPENAI_API_KEY`      必填。
 *   `OPENAI_MODEL`        必填。
 *   `OPENAI_TEMPERATURE`  默认 0.7
 *   `OPENAI_TOP_P`        默认 1
 *   `OPENAI_MAX_TOKENS`   默认 2500
 *   `OPENAI_SEED`         可选（接口支持则传并回记；不支持也不影响）
 *   `OPENAI_EXTRA_BODY`   可选。JSON 对象，合并进请求体（如推理模型关思考：
 *                         `{"reasoning_effort":"none"}` 或 `{"enable_thinking":false}`，
 *                         具体字段名取决于服务端）。
 *   `OPENAI_TIMEOUT`      秒，默认 600
 *   `OPENAI_MAX_RETRIES`  默认 3（仅对 429/5xx/超时 有限重试同一请求）
 *
 * 纪律：一个 job = 一次 generation；绝不因"正文质量"自动重抽。
 * 失败：stderr 打印原因，exit 2（runner 记 failed 并继续其余 job）。
 * 零第三方依赖（源实现用 `urllib`）。
 *
 * 移植约定（`PORTING.md` §5 第 9/10/11 条）
 * ---------------------------------------
 * - 本命令**没有** `argparse`（协议是 stdin + 环境变量），仍按同一契约导出
 *   {@link runOpenAICompatibleGenerator}`(argv, io)`；`argv` 不参与任何解析（源实现也不读它），
 *   stdin/环境变量/传输层/退避函数全部走 `io` 注入点；
 * - 源实现的 `_write_stdout_utf8` 不写结尾换行，本模块照抄：`stdout` **没有**尾随 `\n`；
 *   `_write_stderr` 补一个 `\n`，本模块照抄；
 * - `sys.exit(3)` → `exitCode: 3`，`sys.exit(2)` → `exitCode: 2`；
 * - `time.sleep` 用可注入的 {@link defaultSleeper}（与
 *   `../runtime/openai-compatible-adapter.js` 同一种阻塞实现）；
 * - 传输层复用 `../runtime/openai-compatible-adapter.js` 的 `defaultTransport`
 *   （`(url, headers, body, timeout) → [status, headers, body]`），协议层（重试、退避、
 *   错误文案、请求体形状）留在本模块——源实现同样是自带的。
 *
 * 已知行为差异（已显式确认）
 * ------------------------
 * 1. 传输层不跟随 3xx：源实现的 `urllib` 默认跟随重定向，本模块的 `defaultTransport` 把 3xx
 *    当非 2xx 处理（报 `接口返回 HTTP 3xx：...`）。给最终端点即可。
 * 2. 重试耗尽后的 `重试 N 次后仍未成功：{last_error}` 里 HTTP 错误的文本是
 *    `HTTP Error <码>`（Node 的响应对象不提供 reason phrase；源实现是
 *    `HTTP Error 500: Internal Server Error`）。
 * 3. `GEN_BAD_INPUT: {exc}` / `GEN_PARSE: ...` 里的异常文本来自 JS 引擎
 *    （`JSON.parse` / `String(...)`），与 Python 的 `json.JSONDecodeError` / `repr(dict)`
 *    措辞不同；稳定前缀与退出码一致。
 *
 * @module tools/openai-compatible-generator
 */

import { readFileSync } from 'node:fs'

import { dumps, formatFloat, parse, RawNumber } from '../lib/dsh.js'
import { defaultTransport, endpointUrl } from '../runtime/openai-compatible-adapter.js'

/**
 * 固定写作指令（源实现 `SYSTEM_INSTRUCTION` 逐字照抄）。
 * @type {string}
 */
export const SYSTEM_INSTRUCTION = (
  '你是中文长篇网络小说作者。你只负责输出当前章节的正文（小说文本本身），'
  + '不输出任何解释、元评论或 Markdown 代码块标记。正文必须与提供的上下文严格一致，'
  + '不得使用上下文之外未经证实的情节，不得泄露角色尚不知道的真相。'
)

/**
 * 三项必填的环境变量，**顺序即错误文案里的枚举顺序**（源实现 `required` 元组）。
 * @type {ReadonlyArray<string>}
 */
export const REQUIRED_ENV = Object.freeze(['OPENAI_BASE_URL', 'OPENAI_API_KEY', 'OPENAI_MODEL'])

/**
 * 源实现在 `except RuntimeError` 里接住的失败类型（消息里带稳定前缀的是调用方）。
 * 继承 `Error`（源实现继承 `RuntimeError`）。
 */
export class RuntimeError extends Error {
  /**
   * @param {string} message - 中文诊断文案（逐字照抄源实现）。
   */
  constructor(message) {
    super(message)
    this.name = 'RuntimeError'
  }
}

/**
 * 由 `base_url` 推出 chat-completions 端点。
 *
 * 源实现自带 `_endpoint(base_url)`，算法与运行时内核的
 * {@link import('../runtime/openai-compatible-adapter.js').endpointUrl} **逐字相同**
 * （`rstrip("/")` → 已是最全端点就原样返回 → 以 `/v1` 结尾补 `/chat/completions` →
 * 否则补 `/v1/chat/completions`），此处直接复用内核实现，避免两份实现漂移。
 *
 * @param {string} baseUrl - 服务地址。
 * @returns {string} chat-completions 端点 URL。
 */
export function endpoint(baseUrl) {
  return endpointUrl(baseUrl)
}

/**
 * 组装请求体（源实现 `_payload(messages, params)`）。
 *
 * @param {Array<{role: string, content: string}>} messages - 固定两组消息。
 * @param {{model: string, temperature: number, top_p: number, max_tokens: number,
 *   seed?: number|null}} params - 采样参数。
 * @returns {Record<string, unknown>} 请求体（`seed` 为空时**不加**这个键）。
 */
export function buildPayload(messages, params) {
  /** @type {Record<string, unknown>} */
  const body = {
    model: params.model,
    messages,
    temperature: params.temperature,
    top_p: params.top_p,
    max_tokens: params.max_tokens,
  }
  if (params.seed !== null && params.seed !== undefined) body.seed = params.seed
  return body
}

/**
 * 退避等待：**异步**，不阻塞事件循环（与运行时适配器同一种实现，见审计 B04）。
 *
 * 旧实现用 `Atomics.wait` 同步阻塞。源实现是 Python，`time.sleep` 阻塞的是那个单线程
 * 进程本身，所以同步在那里是等价的；Node 里它按住的是整个事件循环，一次 429 重试就能让
 * 同进程的其它会话、取消响应和全部 I/O 停住一秒。这个模块跑在同一个进程里，不能例外。
 *
 * 返回 `Promise`；调用点统一 `await`，注入的同步实现同样成立。
 *
 * @param {number} seconds - 等待秒数（负数按 0 处理）。
 * @returns {Promise<void>} 等待结束。
 */
export function defaultSleeper(seconds) {
  const milliseconds = Math.max(0, Math.trunc(Number(seconds) * 1000))
  if (milliseconds === 0) return Promise.resolve()
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
  })
}

/**
 * 发一次请求并按源实现的策略重试（源实现 `_request`）。
 *
 * 与源实现逐句对应：先试一次；HTTP 错误只在 429/5xx 上重试，最后一次仍失败就抛
 * `接口返回 HTTP <码>：<响应体前 300 字>`；传输层异常与响应解析失败（`ValueError`）同样重试，
 * 最后一次抛 `网络或响应解析失败：<原因>`；每次重试前 `sleep(min(2**attempt, 8))`。
 *
 * `max_retries=0` 时语义上"至少试一次"（源实现就地把 attempts 抬到 1，否则最后一次失败的
 * 消息会退化成 `…: None`，完全无法定位）。
 *
 * @param {object} options - 请求参数。
 * @param {string} options.endpoint - 完整端点 URL。
 * @param {string} options.apiKey - 密钥（放进 `Authorization: Bearer`）。
 * @param {Record<string, unknown>} options.body - 请求体。
 * @param {number} options.timeout - 超时秒数。
 * @param {number} options.maxRetries - 重试次数上限。
 * @param {Function} [options.transport] - 传输层；缺省 `defaultTransport`。
 * @param {(seconds: number) => void|Promise<void>} [options.sleep] - 退避函数；缺省 {@link defaultSleeper}（异步）。
 * @returns {Promise<Record<string, unknown>>} 解析后的响应 JSON。
 * @throws {RuntimeError} `接口返回 HTTP <码>：<详情>` / `网络或响应解析失败：<原因>` /
 *   `重试 <N> 次后仍未成功：<最后一次错误>`。
 * @remarks 源实现是同步的（`urllib`）；Node 的传输层基于事件循环，因此本函数是 `async`。
 *   传输层返回 3xx 时按非 2xx 处理（见模块 docstring 的已知差异 1）。
 */
export async function request(options) {
  const {
    endpoint: url,
    apiKey,
    body,
    timeout,
    maxRetries,
    transport = defaultTransport,
    sleep = defaultSleeper,
  } = options
  const data = Buffer.from(dumps(pythonNumbers(body)), 'utf8')
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  }
  const attempts = Math.max(1, maxRetries)
  /** @type {unknown} */
  let lastError = null
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    /** @type {{kind: 'response', value: unknown}|{kind: 'http', status: number, detail: string}
     *   |{kind: 'failure', error: unknown}} */
    let outcome
    try {
      const response = await transport(url, headers, data, timeout)
      const status = Number(response?.[0] ?? 0)
      const raw = response?.[2] ?? Buffer.alloc(0)
      // 源实现 `raw.decode("utf-8", "replace")`：非法字节替换，不抛。
      const text = Buffer.from(raw).toString('utf8')
      if (status >= 200 && status < 300) {
        // 解析失败（源实现的 ValueError）落到 failure 分支，因此会被重试。
        outcome = { kind: 'response', value: parse(text).value }
      } else {
        outcome = { kind: 'http', status, detail: text.slice(0, 300) }
      }
    } catch (error) {
      outcome = { kind: 'failure', error }
    }
    if (outcome.kind === 'response') return /** @type {Record<string, unknown>} */ (outcome.value)
    if (outcome.kind === 'http') {
      const retryable = outcome.status === 429 || outcome.status >= 500
      if (!retryable || attempt === attempts - 1) {
        throw new RuntimeError(`接口返回 HTTP ${outcome.status}：${outcome.detail}`)
      }
      lastError = new Error(`HTTP Error ${outcome.status}`)
    } else {
      if (attempt === attempts - 1) {
        throw new RuntimeError(`网络或响应解析失败：${errorMessage(outcome.error)}`)
      }
      lastError = outcome.error
    }
    // 必须 `await`：默认退避是异步的（见 `defaultSleeper`），漏掉它会让退避变成
    // "排一个零秒的微任务然后立刻重试"，既没有节流也不再是原来的语义。
    await sleep(Math.min(2 ** attempt, 8)) // 1s,2s,4s… 简单退避
  }
  throw new RuntimeError(`重试 ${attempts} 次后仍未成功：${errorMessage(lastError)}`)
}

/**
 * 读环境变量里的浮点数（源实现 `_env_float`）。
 *
 * @param {string} name - 环境变量名。
 * @param {number} defaultValue - 缺省值。
 * @param {Record<string, string>} env - 环境变量表。
 * @returns {number} 取值。
 * @throws {Error} `name` 为 `ValueError`，`message` 为 `could not convert string to float: '<原值>'`
 *   （源实现让这个异常冒到 `__main__` 的兜底 → `GEN_CRASH`）。
 */
export function envFloat(name, defaultValue, env) {
  const raw = env?.[name]
  if (raw === undefined || raw === null || raw === '') return defaultValue
  return pyFloat(String(raw))
}

/**
 * 读环境变量里的整数（源实现 `_env_int`）。
 *
 * @param {string} name - 环境变量名。
 * @param {number} defaultValue - 缺省值。
 * @param {Record<string, string>} env - 环境变量表。
 * @returns {number} 取值。
 * @throws {Error} `name` 为 `ValueError`，`message` 为
 *   `invalid literal for int() with base 10: '<原值>'`。
 */
export function envInt(name, defaultValue, env) {
  const raw = env?.[name]
  if (raw === undefined || raw === null || raw === '') return defaultValue
  return pyInt(String(raw))
}

/**
 * `float(str)` 的等价物：剥空白、接受 `inf`/`infinity`/`nan`（含符号）与十进制/指数写法。
 *
 * @param {string} raw - 原始文本。
 * @returns {number} 数值。
 * @throws {Error} `name` 为 `ValueError`（措辞照抄 Python）。
 */
function pyFloat(raw) {
  const text = raw.trim()
  if (/^[+-]?(inf|infinity)$/i.test(text)) return text.startsWith('-') ? -Infinity : Infinity
  if (/^[+-]?nan$/i.test(text)) return NaN
  const value = text === '' ? NaN : Number(text)
  if (!Number.isFinite(value)) {
    const error = new Error(`could not convert string to float: '${raw}'`)
    error.name = 'ValueError'
    throw error
  }
  return value
}

/**
 * `int(str)` 的等价物（只接受十进制整数字面量，剥空白）。
 *
 * @param {string} raw - 原始文本。
 * @returns {number} 数值。
 * @throws {Error} `name` 为 `ValueError`（措辞照抄 Python）。
 */
function pyInt(raw) {
  const text = raw.trim()
  if (!/^[+-]?\d+$/.test(text)) {
    const error = new Error(`invalid literal for int() with base 10: '${raw}'`)
    error.name = 'ValueError'
    throw error
  }
  return Number.parseInt(text, 10)
}

/**
 * 字节级读 stdin 并按 UTF-8 解码（源实现 `_read_stdin_utf8`：`sys.stdin.buffer.read()` +
 * `decode("utf-8-sig")`）。
 *
 * @param {string|undefined} injected - `io.stdin` 注入的文本；给定时原样使用（仍剥 BOM）。
 * @returns {string} 文本。
 * @throws {Error} `name` 为 `UnicodeDecodeError`（源实现让 `run()` 捕获它）。
 * @throws {Error} 读 stdin 失败（源实现的 `OSError`，冒到兜底 → `GEN_CRASH`）。
 */
export function readStdinUtf8(injected) {
  if (typeof injected === 'string') {
    return injected.charCodeAt(0) === 0xfeff ? injected.slice(1) : injected
  }
  const buffer = readFileSync(0)
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch (cause) {
    const error = new Error(`'utf-8' codec can't decode byte in stdin`)
    error.name = 'UnicodeDecodeError'
    error.cause = cause
    throw error
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

/**
 * 取值的 Python 真值（`""` / `0` / `null` / `[]` / `{}` 为假）。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 真值判定。
 */
function pyTruthy(value) {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number') return value !== 0
  if (Array.isArray(value)) return value.length > 0
  if (isMapping(value)) return Object.keys(value).length > 0
  return true
}

/**
 * `isinstance(value, dict)` 的近似判定：非 null 的对象且不是数组。
 * @param {unknown} value - 任意值。
 * @returns {boolean} 是映射时返回 true。
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * `str(value)` 的等价渲染（`None` / `True` / `False` 与 Python 一致）。
 * @param {unknown} value - 任意值。
 * @returns {string} 文本。
 */
function pyStr(value) {
  if (value === null || value === undefined) return 'None'
  if (value === true) return 'True'
  if (value === false) return 'False'
  return String(value)
}

/**
 * 异常文案（源实现 f-string 里的 `{exc}`）。
 * @param {unknown} error - 捕获到的值。
 * @returns {string} 文案。
 */
function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * 异常类名（源实现 `type(exc).__name__`）。
 *
 * 本模块用 `error.name` 承载 Python 的异常类名（`ValueError` / `AttributeError` /
 * `UnicodeDecodeError` / `RuntimeError` / `JsonSyntaxError`），因为 JS 的 `Error` 子类
 * 构造器名不足以表达源实现里那几种内建异常。
 *
 * @param {unknown} error - 捕获到的值。
 * @returns {string} 类名。
 */
function errorName(error) {
  if (error instanceof Error) {
    if (typeof error.name === 'string' && error.name && error.name !== 'Error') return error.name
    const ctor = error.constructor?.name
    return typeof ctor === 'string' && ctor ? ctor : 'Exception'
  }
  return 'Exception'
}

/**
 * 让 float 参数保留 Python 的字面量（`1.0` 不写成 `1`，见 `PORTING.md` §9 第 1 条）。
 *
 * @param {unknown} value - 请求体或输出对象。
 * @returns {unknown} 把 `temperature` / `top_p` 换成 {@link RawNumber} 的浅拷贝。
 */
function pythonNumbers(value) {
  if (!isMapping(value)) return value
  const clone = { .../** @type {Record<string, unknown>} */ (value) }
  for (const key of ['temperature', 'top_p']) {
    if (typeof clone[key] === 'number') clone[key] = new RawNumber(formatFloat(clone[key]))
  }
  return clone
}

/**
 * 源实现模块级 `run()`：读 stdin 的 job → 调模型 → 把结果 JSON 写 stdout。
 *
 * 与源实现逐条对应（稳定前缀 + 退出码）：
 * `GEN_MISSING_ENV`（3）、`GEN_BAD_INPUT`（2）、`GEN_BAD_ENV`（3）、
 * `GEN_FAIL`（2）、`GEN_PARSE`（2）、`GEN_EMPTY_CONTENT`（2）。
 *
 * @param {object} [options] - 注入点。
 * @param {Record<string, string>|null} [options.env] - 环境变量表；缺省 `process.env`。
 * @param {string} [options.stdin] - job JSON 文本；缺省从 fd 0 读（CLI 的真实路径）。
 * @param {Function} [options.transport] - 传输层；缺省 `defaultTransport`。
 * @param {(seconds: number) => void|Promise<void>} [options.sleep] - 退避函数；缺省 {@link defaultSleeper}（异步）。
 * @returns {Promise<{exitCode: number, stdout: string, stderr: string, data: unknown}>} 结果。
 *   `stdout` 是成功时的结果 JSON（**无**尾随换行），`data` 是同构对象。
 * @throws {Error} job 不是 JSON 对象（源实现对非 dict 取 `.get` 的 `AttributeError`）、
 *   环境变量不是数字（`ValueError`）：源实现让它们冒到 `__main__` 的兜底 → `GEN_CRASH`。
 * @remarks 一次调用 = 一次生成请求；除 HTTP 请求外无副作用。
 */
export async function runGenerator(options = {}) {
  const env = options.env ?? process.env
  const missing = REQUIRED_ENV.filter((name) => !pyTruthy(env?.[name]))
  if (missing.length > 0) {
    return {
      exitCode: 3,
      stdout: '',
      stderr: `GEN_MISSING_ENV: 需要环境变量 ${missing.join(', ')}\n`,
      data: null,
    }
  }

  /** @type {Record<string, unknown>} */
  let job
  try {
    job = /** @type {any} */ (parse(readStdinUtf8(options.stdin)).value)
  } catch (error) {
    // 源实现只接 `(json.JSONDecodeError, UnicodeDecodeError)`；读 stdin 失败的 `OSError`
    // 照旧冒到兜底 → `GEN_CRASH`。
    const name = error instanceof Error ? error.name : ''
    if (name === 'JsonSyntaxError' || name === 'UnicodeDecodeError') {
      return { exitCode: 2, stdout: '', stderr: `GEN_BAD_INPUT: ${errorMessage(error)}\n`, data: null }
    }
    throw error
  }
  if (!isMapping(job)) {
    // 源实现 `job.get("prompt")` 对 list/str/int/None 抛 AttributeError，由 `__main__` 兜底。
    const error = new Error(`'${pythonTypeName(job)}' object has no attribute 'get'`)
    error.name = 'AttributeError'
    throw error
  }
  const rawPrompt = job.prompt
  const prompt = pyTruthy(rawPrompt) ? pyStr(rawPrompt) : ''
  if (!prompt.trim()) {
    return { exitCode: 2, stdout: '', stderr: 'GEN_BAD_INPUT: job 无 prompt\n', data: null }
  }

  const params = {
    model: env.OPENAI_MODEL,
    temperature: envFloat('OPENAI_TEMPERATURE', 0.7, env),
    top_p: envFloat('OPENAI_TOP_P', 1.0, env),
    max_tokens: envInt('OPENAI_MAX_TOKENS', 2500, env),
    seed: pyTruthy(env.OPENAI_SEED) ? pyInt(String(env.OPENAI_SEED)) : null,
  }
  const messages = [
    { role: 'system', content: SYSTEM_INSTRUCTION },
    { role: 'user', content: prompt },
  ]
  const url = endpoint(String(env.OPENAI_BASE_URL))
  const body = buildPayload(messages, params)
  const extraBody = env.OPENAI_EXTRA_BODY
  if (pyTruthy(extraBody)) {
    /** @type {unknown} */
    let extra
    try {
      extra = parse(String(extraBody)).value
    } catch (error) {
      return {
        exitCode: 3,
        stdout: '',
        stderr: `GEN_BAD_ENV: OPENAI_EXTRA_BODY 不是合法 JSON: ${errorMessage(error)}\n`,
        data: null,
      }
    }
    if (isMapping(extra)) {
      Object.assign(body, extra)
    } else {
      return {
        exitCode: 3,
        stdout: '',
        stderr: 'GEN_BAD_ENV: OPENAI_EXTRA_BODY 必须是 JSON 对象\n',
        data: null,
      }
    }
  }
  const timeout = envInt('OPENAI_TIMEOUT', 600, env)
  const retries = envInt('OPENAI_MAX_RETRIES', 3, env)

  /** @type {Record<string, unknown>} */
  let response
  try {
    response = await request({
      endpoint: url,
      apiKey: String(env.OPENAI_API_KEY),
      body,
      timeout,
      maxRetries: retries,
      transport: options.transport,
      sleep: options.sleep,
    })
  } catch (error) {
    if (!(error instanceof RuntimeError)) throw error
    return { exitCode: 2, stdout: '', stderr: `GEN_FAIL: ${error.message}\n`, data: null }
  }

  let content
  let choice
  try {
    choice = response.choices[0]
    content = choice.message.content
    if (content === undefined || content === null) throw new TypeError('content')
  } catch {
    return {
      exitCode: 2,
      stdout: '',
      stderr: `GEN_PARSE: 响应无 choices[0].message.content: ${JSON.stringify(response).slice(0, 300)}\n`,
      data: null,
    }
  }
  if (!pyTruthy(content) || !String(content).trim()) {
    const finishReason = choice?.finish_reason ?? null
    const usage = response.usage
    const reasoning = isMapping(usage) && isMapping(usage.completion_tokens_details)
      ? usage.completion_tokens_details.reasoning_tokens ?? null
      : null
    const hint = pyTruthy(reasoning)
      ? '（推理模型把 max_tokens 全用于 thinking；请提高 OPENAI_MAX_TOKENS 或关思考）'
      : ''
    return {
      exitCode: 2,
      stdout: '',
      stderr: 'GEN_EMPTY_CONTENT: 接口返回空正文'
        + `（finish_reason=${pyStr(finishReason)} reasoning_tokens=${pyStr(reasoning)}`
        + ` max_tokens=${pyStr(params.max_tokens)}）${hint}\n`,
      data: null,
    }
  }

  /** @type {Record<string, unknown>} */
  const out = {
    generation: content,
    model: params.model,
    temperature: params.temperature,
    top_p: params.top_p,
    max_tokens: params.max_tokens,
    seed: params.seed,
  }
  const usage = response.usage
  if (isMapping(usage)) {
    /** @type {Record<string, unknown>} */
    const picked = {}
    for (const key of ['prompt_tokens', 'completion_tokens', 'total_tokens']) {
      if (Object.prototype.hasOwnProperty.call(usage, key)) picked[key] = usage[key]
    }
    out.usage = picked
  }
  // 源实现 `json.dumps(out, ensure_ascii=False)` + 字节写 stdout（**不补换行**）。
  return {
    exitCode: 0,
    stdout: dumps(pythonNumbers(out)),
    stderr: '',
    data: out,
  }
}

/**
 * 运行 `openai_compatible_generator.py`。
 *
 * 这是源实现 `if __name__ == "__main__": try: sys.exit(run()) except Exception: GEN_CRASH` 的
 * 等价物：任何逃出 {@link runGenerator} 的异常都变成 `GEN_CRASH: <类名>: <消息> | <栈尾>` 与
 * 退出码 2，而不是裸栈。
 *
 * @param {string[]|null} [argv] - 命令行参数。源实现**不读任何 argv**（协议是 stdin + 环境变量），
 *   这里只是保持 `runXxx(argv, io)` 契约，参数会被忽略。
 * @param {object} [io] - 注入点；字段会原样转发给 {@link runGenerator}：
 *   `{env, stdin, transport, sleep}`。
 * @returns {Promise<{ok: boolean, exitCode: number, stdout: string, stderr: string, data: unknown}>}
 *   结果；`data` 是成功时的结果对象（`generation`/`model`/采样参数/`seed`/可选 `usage`）。
 * @remarks 无文件副作用（唯一的外部交互是模型 HTTP 请求）。
 */
export async function runOpenAICompatibleGenerator(argv = null, io = {}) {
  return emitOutput(io, await openAICompatibleGeneratorResult(argv, io))
}

/**
 * 把输出按宿主约定转发到注入的写端口（`PORTING.md` §5 第 10 条的注入点）。
 *
 * 返回值里的 `stdout`/`stderr` 仍是**唯一权威**（`src/operations.js` 用的就是它们）；
 * 转发只是照顾"只监听 `io` 的宿主"，与同包的 `commands/generate-chapter.js` 保持同一约定。
 *
 * @param {object} io - 命令注入点。
 * @param {{stdout: string, stderr: string}} result - 命令结果。
 * @returns {object} 原样返回 `result`。
 */
function emitOutput(io, result) {
  if (typeof io?.writeStdout === 'function' && result.stdout) io.writeStdout(result.stdout)
  if (typeof io?.writeStderr === 'function' && result.stderr) io.writeStderr(result.stderr)
  return result
}

/**
 * {@link runOpenAICompatibleGenerator} 的实现体（含 `GEN_CRASH` 兜底）。
 * 与导出入口的唯一差别是不向 `io.writeStdout` / `io.writeStderr` 转发。
 *
 * @param {string[]|null} [argv] - 被忽略（源实现只读 stdin 与环境变量）。
 * @param {object} [io] - 注入点。
 * @returns {Promise<object>} 同 {@link runOpenAICompatibleGenerator}。
 */
async function openAICompatibleGeneratorResult(argv = null, io = {}) {
  void argv
  try {
    const result = await runGenerator(io ?? {})
    return {
      ok: result.exitCode === 0,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      data: result.data,
    }
  } catch (error) {
    // 源实现 `traceback.format_exc()[-400:]`：只留栈尾，够定位又不淹没输出。
    const trace = error instanceof Error && typeof error.stack === 'string'
      ? error.stack
      : String(error)
    return {
      ok: false,
      exitCode: 2,
      stdout: '',
      stderr: `GEN_CRASH: ${errorName(error)}: ${errorMessage(error)} | ${trace.slice(-400)}\n`,
      data: null,
    }
  }
}

/**
 * Python `type(value).__name__` 的近似渲染（用于 `AttributeError` 文案）。
 * @param {unknown} value - 任意值。
 * @returns {string} 类型名。
 */
function pythonTypeName(value) {
  if (value === null || value === undefined) return 'NoneType'
  if (Array.isArray(value)) return 'list'
  if (isMapping(value)) return 'dict'
  if (typeof value === 'string') return 'str'
  if (typeof value === 'number') return Number.isInteger(value) ? 'int' : 'float'
  if (typeof value === 'boolean') return 'bool'
  return typeof value
}
