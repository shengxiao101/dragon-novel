/**
 * Production OpenAI-compatible chat-completions adapter.
 *
 * 源实现：`novel-maker-skill/skills/novel-maker/runtime/openai_compatible_adapter.py`。
 *
 * 契约要点（逐条对应源实现）：
 *
 * - 端点推导 {@link endpointUrl}：`base_url` 已是 `/chat/completions` 时原样用；以 `/v1`
 *   结尾时补 `/chat/completions`；否则补 `/v1/chat/completions`。
 * - 重试：**只**对 `408 / 409 / 425 / 429` 与 `5xx` 重试，最多 `max_retries` 次，
 *   退避 `min(2 ** attempt, 4)` 秒；传输层异常（超时/网络）同样计入重试次数。
 *   非 2xx 的最终结果抛 {@link AdapterError}，`message` 为 `ADAPTER_HTTP_ERROR: status=<码>`。
 * - 响应形状不对（缺 `choices`、`message.content` 不是字符串、非法 JSON、非法 UTF-8）
 *   抛 {@link AdapterResponseError}，`message` 为稳定码 `ADAPTER_INVALID_RESPONSE`
 *   （流式为 `ADAPTER_INVALID_STREAM`）。
 * - `usage` 透出标准 token 键及受支持的 cache token 计数，且数值按源实现的 `int(value)`
 *   截断（`12.9` → `12`）；缺少的 cache 计数保持缺少。
 * - 流式按 SSE 逐行解析，遇到 `data: [DONE]` 正常结束；取消令牌命中时补一个
 *   `finish_reason: "cancelled"` 的增量后结束。
 * - **非流式同样可取消**（`generate(request, { cancellation })`）：令牌在每次请求之前与
 *   每次重试之间检查，命中即返回 `finish_reason: "cancelled"` 的空结果，不再发起调用。
 *   源实现的 `generate` 没有这个参数，因为 Python 侧靠的是外部 `threading.Event` +
 *   调用方放弃等待；这里没有等价的"放弃"机制，取消必须一路传到传输层之前。
 *
 * 与源实现的**刻意差异**（Node 无同步网络 I/O）
 * ------------------------------------------
 * 1. `generate()` 返回 `Promise<GenerationResult>`，`stream()` 是**异步生成器**，
 *    transport 的返回形状保持源实现的 3 元组 `[status, headers, body]`（JS 用数组）。
 *    transport 可以是同步函数（测试替身常用），`await` 同步返回值同样成立。
 * 2. 默认 transport 用 `node:http` / `node:https`（源实现用 `urllib.request`），
 *    HTTP 状态码非 2xx 时**不 reject**，与源实现从 `HTTPError` 里取 `code/body` 的行为一致。
 * 3. 请求体用 `JSON.stringify`（紧凑分隔符）而非 `json.dumps` 的 `", "` / `": "`——
 *    HTTP 正文的空白不影响语义。
 * 4. `ADAPTER_TRANSPORT_ERROR: <名>` 里的 `<名>` 取 `error.constructor.name`（等价于源实现的
 *   `type(exc).__name__`）；Node 的网络错误几乎都是 `Error`，源实现那里是
 *   `URLError` / `ConnectionResetError` 等具体类名。
 * 5. 构造参数里的三个必填项缺失时，源实现抛的是裸 `ValueError("ADAPTER_CONFIG_REQUIRED")`；
 *   JS 无 `ValueError`，这里抛同消息的 {@link AdapterConfigError}。
 *
 * @module runtime/openai-compatible-adapter
 */

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

import { GenerationChunk, GenerationResult, filterPayloadForCapabilities } from './model-adapter.js'
import { validateTextTemplate } from './text-completion.js'
import { ModelRequestError, projectModelFailure } from './model-failure.js'

/**
 * 适配器传输层/协议层错误。源实现继承 `RuntimeError`，这里继承 `Error`。
 */
export class AdapterError extends Error {
  /**
   * @param {string} message - 稳定诊断码文本（`ADAPTER_HTTP_ERROR: status=429` 等）。
   */
  constructor(message) {
    super(message)
    this.name = 'AdapterError'
  }
}

/**
 * 响应形状非法（不是"网关报错"，而是"网关没按契约回"）。
 * 继承 {@link AdapterError}，与源实现的继承链一致。
 */
export class AdapterResponseError extends AdapterError {
  /**
   * @param {string} message - `ADAPTER_INVALID_RESPONSE` 或 `ADAPTER_INVALID_STREAM`。
   */
  constructor(message) {
    super(message)
    this.name = 'AdapterResponseError'
  }
}

/**
 * 必填构造参数缺失。对应源实现抛出的裸 `ValueError("ADAPTER_CONFIG_REQUIRED")`。
 */
export class AdapterConfigError extends Error {
  /**
   * @param {string} message - 稳定诊断码文本。
   */
  constructor(message) {
    super(message)
    this.name = 'AdapterConfigError'
  }
}

/** 需要重试的 HTTP 状态码（与源实现集合逐字相同）。 */
const RETRYABLE_STATUS = Object.freeze(new Set([408, 409, 425, 429]))
const STREAM_USAGE_FALLBACK = Symbol('stream usage fallback')

/** usage 中安全透出的扁平计数键。 */
const USAGE_KEYS = Object.freeze(new Set([
  'prompt_tokens',
  'completion_tokens',
  'total_tokens',
  'prompt_cache_hit_tokens',
  'prompt_cache_miss_tokens',
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
]))

const usageCount = value => Number.isSafeInteger(value) && value >= 0
const isUsageObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const metadataKeys = [
  'promptTokenCount','prompt_token_count','cachedContentTokenCount','cached_content_token_count',
  'candidatesTokenCount','candidates_token_count','totalTokenCount','total_token_count',
  'thoughtsTokenCount','thoughts_token_count',
]

// Some chat relays forward Gemini counters separately from OpenAI usage.
// Only copy numeric metadata, never the response body or arbitrary extensions.
function responseUsage(data) {
  const usage = isUsageObject(data.usage) ? data.usage : undefined
  const metadata = data.usageMetadata ?? data.usage_metadata ?? usage?.usageMetadata ?? usage?.usage_metadata
  if (!isUsageObject(metadata)) return usage
  const counters = metadataKeys.filter(key => usageCount(metadata[key]))
  if (!counters.length) return usage
  const result = {...usage}
  for (const key of counters) if (!usageCount(result[key])) result[key] = metadata[key]
  return result
}

/**
 * 保留已知 token 计数并添加规范化 cache 字段。无效值与缺失值都不输出，避免把未知写成 0。
 * @param {unknown} value - Provider 的 usage 值。
 * @returns {Record<string, number>|undefined} 已识别的用量。
 */
function normaliseUsage(value) {
  const usage = value !== null && typeof value === 'object' ? value : {}
  const safe = {}
  const toCount = candidate => usageCount(candidate) ? candidate : undefined
  for (const [key, candidate] of Object.entries(usage)) {
    if (USAGE_KEYS.has(key)) {
      const count = toCount(candidate)
      if (count !== undefined) safe[key] = count
    }
  }
  for (const key of ['prompt_tokens_details','input_tokens_details']) {
    const cachedTokens = toCount(usage[key]?.cached_tokens)
    if(cachedTokens!==undefined)safe[key] = {cached_tokens:cachedTokens}
  }
  // Explicit standard counters (including zero) win. Anthropic input and cache
  // buckets are disjoint, so never substitute an inclusive Gemini denominator.
  const buckets = safe.cache_read_input_tokens !== undefined || safe.cache_creation_input_tokens !== undefined
  const prompt = toCount(usage.promptTokenCount) ?? toCount(usage.prompt_token_count)
  const output = toCount(usage.candidatesTokenCount) ?? toCount(usage.candidates_token_count)
  const total = toCount(usage.totalTokenCount) ?? toCount(usage.total_token_count)
  if (!buckets && safe.prompt_tokens === undefined && safe.input_tokens === undefined && prompt !== undefined) safe.prompt_tokens = prompt
  if (safe.completion_tokens === undefined && safe.output_tokens === undefined && output !== undefined) safe.completion_tokens = output
  if (safe.total_tokens === undefined && total !== undefined) safe.total_tokens = total
  const cacheRead = safe.prompt_cache_hit_tokens ?? safe.prompt_tokens_details?.cached_tokens ?? safe.input_tokens_details?.cached_tokens ?? safe.cache_read_input_tokens
    ?? (buckets ? undefined : toCount(usage.cachedContentTokenCount) ?? toCount(usage.cached_content_token_count))
  const cacheMiss = toCount(usage.prompt_cache_miss_tokens)
  if (cacheRead !== undefined) safe.cacheReadTokens = cacheRead
  if (cacheMiss !== undefined) safe.cacheMissTokens = cacheMiss
  return Object.keys(safe).length ? safe : undefined
}

const countKey = key => /^[a-z][a-z0-9_]{0,63}$/i.test(key)
  && !/(?:secret|credential|authorization|password|api_?key)|^(?:constructor|prototype|(?:access|refresh|session|auth)_?token|token|pin)$/i.test(key)

/** Keep a bounded snapshot of provider counters for audit only, including unfamiliar keys. */
function captureProviderUsage(state, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  let changed = false
  const add = (target, key, count) => {
    if (!usageCount(count) || target[key] === count) return
    if (!Object.hasOwn(target, key)) {
      if (state.fields >= 48) return
      state.fields++
    }
    target[key] = count
    changed = true
  }
  let inspected = 0
  for (const key in value) {
    if (++inspected > 96) break
    if (!Object.hasOwn(value, key) || !countKey(key)) continue
    const entry = value[key]
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const current = state.snapshot[key]
      if (typeof current === 'number') continue
      const section = current ?? Object.create(null)
      let inspectedDetails = 0
      for (const detail in entry) {
        if (++inspectedDetails > 32) break
        if (Object.hasOwn(entry, detail) && countKey(detail)) add(section, detail, entry[detail])
      }
      if (Object.keys(section).length) state.snapshot[key] = section
    } else if (typeof state.snapshot[key] !== 'object') {
      add(state.snapshot, key, entry)
    }
  }
  return changed ? structuredClone(state.snapshot) : undefined
}

export const hasStreamHttpErrorDetails = status => status === 400 || status === 422 || status === 429

/** Classify bounded error details without exposing the provider body or echoed prompt. */
export async function readStreamHttpErrorCode(status, body) {
  const chunks = []
  let length = 0
  try {
    for await (const chunk of body ?? []) {
      length += chunk.byteLength
      if (length > 16 * 1024) return undefined
      chunks.push(Buffer.from(chunk))
    }
    const problem = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const error = problem?.error ?? problem
    if (status === 429) return ['insufficient_quota','quota_exceeded'].includes(error?.code) ? 'QUOTA' : undefined
    const message = typeof error === 'string' ? error : error?.message
    const field = /^(?:stream_options(?:\.include_usage)?|include_usage)$/
    if (error?.param != null && !field.test(error.param)) return undefined
    if (field.test(error?.param) && ['unsupported_parameter','unknown_parameter','unrecognized_parameter'].includes(error?.code)) return 'STREAM_USAGE_UNSUPPORTED'
    if (typeof message === 'string' && /^(?:invalid request:\s*)?(?:(?:unknown|unrecognized|unsupported|unexpected)\s+(?:request\s+)?(?:parameter|field|argument)\s*[:=]?\s*['"`‘“]?(?:stream_options(?:\.include_usage)?|include_usage)\b|(?:parameter\s+)?['"`‘“]?(?:stream_options(?:\.include_usage)?|include_usage)['"`’”]?\s+(?:(?:is|are)\s+)?(?:not supported|not allowed|unsupported|unrecognized|unknown)\b)/i.test(message.trim())) return 'STREAM_USAGE_UNSUPPORTED'
  } catch { /* Keep the HTTP status when diagnostics are incomplete or malformed. */ }
}

/**
 * `Retry-After` 的上限（秒）。提供方可以让我们等，但不能无限期等：一个畸大的
 * `Retry-After: 86400` 会把作者的一次生成挂成"看起来死掉了"。
 */
const MAX_RETRY_AFTER_SECONDS = 60

/**
 * 一次 `generate()` 里**所有**退避时间之和的上限（秒）。
 *
 * 指数退避本身收敛（`min(2**attempt, 4)`），但 `maxRetries` 是作者可配的：设成 60 时
 * 总等待会累积到分钟级，而作者只看到"一直在转"。上限命中后不再重试，直接按最后一次
 * 的状态码失败——**大声失败**优于无限沉默。
 */
const MAX_TOTAL_RETRY_SECONDS = 120

/** 严格 UTF-8 解码器：等价于 Python 的 `decode("utf-8-sig")`（剥 BOM、非法字节报错）。 */
const UTF8 = new TextDecoder('utf-8', { fatal: true })

// Some compatible gateways ignore stream:true and send a single JSON response.
// Detect that shape only at the start, never by reinterpreting an SSE fragment.
async function* responseLines(lines) {
  let mode, bytes = 0
  const json = []
  for await (const raw of lines) {
    if (mode === 'sse') { yield raw; continue }
    let line
    try { line = typeof raw === 'string' ? raw : UTF8.decode(raw) }
    catch { throw new AdapterResponseError('ADAPTER_INVALID_STREAM') }
    if (!mode) {
      if (!line.trim()) continue
      mode = line.trimStart().startsWith('{') ? 'json' : 'sse'
      if (mode === 'sse') { yield line; continue }
    }
    bytes += Buffer.byteLength(line) + 1
    if (bytes > 16 * 1024 * 1024 || json.length >= 65536) throw new AdapterResponseError('ADAPTER_INVALID_RESPONSE')
    json.push(line)
  }
  if (mode === 'json') yield 'data: ' + json.join('\n')
}

/**
 * 由 `base_url` 推出 chat-completions 端点。幂等：已是完整端点时原样返回。
 *
 * @param {string} baseUrl - 服务地址（例如 `https://api.example.test/v1`）。
 * @returns {string} chat-completions 端点 URL。
 */
export function endpointUrl(baseUrl) {
  const value = String(baseUrl).replace(/\/+$/, '')
  if (value.endsWith('/chat/completions')) return value
  if (value.endsWith('/v1')) return value + '/chat/completions'
  return value + '/v1/chat/completions'
}

/**
 * 该异常是否属于源实现里 `except (TimeoutError, OSError)` 覆盖的那一类。
 *
 * Node 的网络错误都带 `code`（`ECONNRESET` / `ENOTFOUND` / …），超时错误用
 * `name = 'TimeoutError'` 标记（见 {@link defaultTransport}）。**不带 `code` 且不是超时**
 * 的异常（例如测试替身里的断言失败）在源实现里同样不会被吞，这里也原样上抛。
 *
 * @param {unknown} error - 捕获到的异常。
 * @returns {boolean} 属于传输层错误返回 `true`。
 */
function isTransportError(error) {
  if (error === null || typeof error !== 'object') return false
  const candidate = /** @type {{name?: unknown, code?: unknown}} */ (error)
  return candidate.name === 'TimeoutError' || candidate.name === 'AbortError'
    || (typeof candidate.code === 'string' && /^(?:TRANSPORT|EAI_[A-Z0-9_]+|E[A-Z0-9]+|UND_ERR_[A-Z_]+|ERR_(?:SOCKET|STREAM|TLS|HTTP2)_[A-Z_]+)$/.test(candidate.code))
}

/**
 * 异常类名（源实现错误文案里的 `type(exc).__name__`）。
 *
 * @param {unknown} error - 捕获到的异常。
 * @returns {string} 构造器名；拿不到时退化为 `'Error'`。
 */
function errorTypeName(error) {
  const name = error?.constructor?.name
  return typeof name === 'string' && name ? name : 'Error'
}

/**
 * 退避等待：**异步**，不阻塞事件循环。
 *
 * 源实现用 `time.sleep`，在单线程的 Python 里"阻塞"就等于"这次调用独占进程"，没有别的
 * 任务会被饿死。Node 不是这样：`Atomics.wait` 会把**整个事件循环**按住，包括同进程里
 * 其它会话的状态处理、取消响应和 I/O 回调。一次 429 重试就能让界面在这一秒里完全不动，
 * 而"停止生成"恰恰要在这个窗口里生效。
 *
 * 因此这里返回 `Promise`，把等待交还给事件循环。`sleeper` 仍可被注入覆盖：返回
 * `Promise` 或返回 `undefined` 的同步函数都接受（调用点统一 `await`）。
 *
 * @param {number} seconds - 等待秒数（负数按 0 处理）。
 * @returns {Promise<void>} 等待结束。
 */
function defaultSleeper(seconds) {
  const milliseconds = Math.max(0, Math.trunc(Number(seconds) * 1000))
  if (milliseconds === 0) return Promise.resolve()
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds)
  })
}

/**
 * 解析 `Retry-After` 响应头（秒数或 HTTP 日期）。
 *
 * 提供方明确说了"多久之后再来"时，比指数退避更权威；但也不能被一个畸大的值挂住整个
 * 请求，因此统一夹到 {@link MAX_RETRY_AFTER_SECONDS}。
 *
 * @param {Record<string, unknown>} headers - 响应头（`normaliseHeaders` 的结果）。
 * @returns {number|null} 秒数；无法解析时 `null`。
 */
function retryAfterSeconds(headers) {
  if (headers === null || typeof headers !== 'object') return null
  let raw = null
  for (const [key, value] of Object.entries(headers)) {
    if (String(key).toLowerCase() !== 'retry-after') continue
    raw = Array.isArray(value) ? value[0] : value
    break
  }
  if (raw === null || raw === undefined) return null
  const text = String(raw).trim()
  if (text === '') return null
  // 纯数字形式：秒。
  if (/^\d+(\.\d+)?$/.test(text)) {
    const seconds = Number(text)
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds, MAX_RETRY_AFTER_SECONDS) : null
  }
  // HTTP 日期形式：换算成相对现在的秒数。
  const when = Date.parse(text)
  if (Number.isNaN(when)) return null
  const delta = (when - Date.now()) / 1000
  if (!Number.isFinite(delta) || delta <= 0) return null
  return Math.min(delta, MAX_RETRY_AFTER_SECONDS)
}

/**
 * 把 Node 的响应头对象规整成普通对象（源实现返回 `dict(response.headers.items())`）。
 *
 * @param {Record<string, unknown>} headers - `http.IncomingMessage#headers`。
 * @returns {Record<string, unknown>} 浅拷贝。
 */
function normaliseHeaders(headers) {
  return { ...(headers ?? {}) }
}

/**
 * 已取消的非流式结果。
 *
 * 取消是**正常结局**，不是故障，所以这里返回一个结果而不是抛异常：抛异常会让调用方
 * 把它归入"生成失败"，而作者需要看到的是一句「生成已被取消」。`finish_reason` 取
 * `"cancelled"`，与流式路径（`stream()` 的取消收尾、`collectStream`）用的是同一个稳定码，
 * 上游按它映射出 `GENERATION_CANCELLED`。
 *
 * `text` 固定为空串：非流式没有可保留的片段（见 {@link OpenAICompatibleAdapter#generate}）。
 *
 * @param {string} model - 请求实际使用的模型名。
 * @returns {GenerationResult} `finish_reason: "cancelled"` 的空结果。
 */
function cancelledResult(model) {
  return new GenerationResult({
    text: '',
    model,
    finish_reason: 'cancelled',
    incomplete: true,
  })
}

/**
 * 默认传输层：一次 POST，返回 `[status, headers, body]`。
 *
 * 非 2xx **不 reject**（对应源实现把 `urllib.error.HTTPError` 的 `code/headers/read()`
 * 当正常返回值）；超时以 `name === 'TimeoutError'` 的错误 reject。
 *
 * @param {string} url - 完整端点 URL。
 * @param {Record<string, string>} headers - 请求头。
 * @param {Buffer|Uint8Array|string} body - 请求体。
 * @param {number} timeout - 超时秒数（源实现传给 `urllib` 的秒数）。
 * @returns {Promise<[number, Record<string, unknown>, Buffer]>} 状态码、响应头、响应体。
 */
export function defaultTransport(url, headers, body, timeout) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const send = target.protocol === 'https:' ? httpsRequest : httpRequest
    const request = send(target, { method: 'POST', headers, timeout: timeout * 1000 }, (response) => {
      const chunks = []
      response.on('data', (chunk) => chunks.push(chunk))
      response.on('error', reject)
      response.on('end', () => {
        resolve([response.statusCode ?? 0, normaliseHeaders(response.headers), Buffer.concat(chunks)])
      })
    })
    watchConnection(request,target,timeout)
    request.on('error', reject)
    request.on('timeout', () => {
      const error = new Error('请求超时')
      error.name = 'TimeoutError'
      request.destroy(error)
    })
    request.end(body)
  })
}

function watchConnection(request,target,timeout){
  const timer=setTimeout(()=>{const error=Object.assign(new Error('网络连接建立超时'),{name:'TimeoutError',code:'ETIMEDOUT'});request.destroy(error)},Math.min(timeout,15)*1000)
  timer.unref?.()
  const clear=()=>clearTimeout(timer)
  request.once('socket',socket=>{if(!socket.connecting)clear();else socket.once(target.protocol==='https:'?'secureConnect':'connect',clear)})
  request.once('response',clear);request.once('close',clear)
}

/**
 * 默认流式传输层：按行产出 SSE 原始字节。
 *
 * 对应源实现的 `_urllib_stream_transport`：非 2xx 抛
 * {@link AdapterError}`("ADAPTER_HTTP_ERROR: status=<码>")`；否则逐行产出（行尾换行一并产出，
 * 消费方会 `trim`）。
 *
 * @param {string} url - 完整端点 URL。
 * @param {Record<string, string>} headers - 请求头。
 * @param {Buffer|Uint8Array|string} body - 请求体。
 * @param {number} timeout - 超时秒数。
 * @param {{signal?: AbortSignal|null}} [options] - `signal` 会在 abort 时销毁底层请求，
 *   使等待中的读取**立即**结束，而不是等到服务端下一次发送或超时。
 * @returns {AsyncGenerator<Buffer>} 逐行（含换行）的原始字节。
 * @throws {AdapterError} 非 2xx。
 */
export async function* defaultStreamTransport(url, headers, body, timeout, options = {}) {
  const target = new URL(url)
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest
  // The signal must reach the socket. Waiting on `for await (const piece of response)`
  // only ends when the server sends something or the socket closes, so a server that
  // sends one frame and then goes quiet leaves the read parked forever — checking a
  // cancellation flag between lines never runs, because there is no next line.
  // Destroying the request is what actually ends the wait.
  const signal = options.signal ?? null
  if (signal !== null && signal.aborted === true) {
    const error = new Error('请求已取消')
    error.name = 'AbortError'
    throw error
  }
  let onAbort = null, timeoutError
  try {
  const response = await new Promise((resolve, reject) => {
    const request = send(target, { method: 'POST', headers, timeout: timeout * 1000 }, resolve)
    watchConnection(request,target,timeout)
    request.on('error', reject)
    request.on('timeout', () => {
      const error = new Error('请求超时')
      error.name = 'TimeoutError'
      timeoutError=error;request.destroy(error)
    })
    if (signal !== null) {
      onAbort = () => {
        const error = new Error('请求已取消')
        error.name = 'AbortError'
        request.destroy(error)
      }
      signal.addEventListener('abort', onAbort, { once: true })
    }
    request.end(body)
  })
    const status = response.statusCode ?? 0
    if (status < 200 || status >= 300) {
      let providerCode
      if (hasStreamHttpErrorDetails(status)) {
        const timer = setTimeout(() => response.destroy(), Math.min(timeout * 1000, 2000))
        try { providerCode = await readStreamHttpErrorCode(status, response) }
        finally { clearTimeout(timer) }
      }
      response.destroy()
      throw Object.assign(new AdapterError(`ADAPTER_HTTP_ERROR: status=${status}`),{httpStatus:status,code:providerCode,retryAfter:response.headers['retry-after']})
    }
    let buffer = Buffer.alloc(0)
    try {
      for await (const piece of response) {
        buffer = Buffer.concat([buffer, piece])
        let index = buffer.indexOf(0x0a)
        while (index >= 0) {
          yield buffer.subarray(0, index + 1)
          buffer = buffer.subarray(index + 1)
          index = buffer.indexOf(0x0a)
        }
      }
    } catch (error) {
      if(timeoutError)throw timeoutError
      // Node's stream iterator reports a destroyed request as a bare
      // `Error: aborted`, dropping the `AbortError` name we passed to `destroy`.
      // Re-tag it so callers can tell our abort from a genuine network fault.
      if (signal !== null && signal.aborted === true) {
        const aborted = new Error('请求已取消')
        aborted.name = 'AbortError'
        throw aborted
      }
      throw error
    }
    if (buffer.length > 0) yield buffer
  } finally {
    // The listener outlives the read otherwise, and a later abort would destroy an
    // already-finished request — or, worse, a request this generator no longer owns.
    if (signal !== null && onAbort !== null) signal.removeEventListener('abort', onAbort)
  }
}

/**
 * 从构造载荷里取一个字段：先 camelCase，再 snake_case（跨批次调用方的兼容垫片）。
 *
 * @param {Record<string, unknown>} payload - 构造载荷。
 * @param {string} camel - camelCase 键名（JS 侧首选）。
 * @param {string} snake - 源实现/串行接口的 snake_case 键名。
 * @param {unknown} fallback - 两者都缺时的默认值。
 * @returns {unknown} 取到的值。
 */
function pickOption(payload, camel, snake, fallback) {
  if (payload[camel] !== undefined) return payload[camel]
  if (payload[snake] !== undefined) return payload[snake]
  return fallback
}

/**
 * OpenAI 兼容的 chat-completions 适配器。
 *
 * 源实现只保留 `endpoint` 与 `model` 两个公开属性，密钥存在下划线属性里（`repr` 不会
 * 回显它）。JS 侧保持同一约定，但**不靠下划线命名**：密钥放在 ECMAScript 私有字段
 * `#apiKey` 里，因此它既不可枚举、不可 `JSON.stringify`、也不可被外部读写。
 *
 * 旧实现是 `this._apiKey = String(apiKey)`，并在注释里声称"下划线命名保证不会被
 * `JSON.stringify` 回显"。那句话是**错的**：下划线只是命名习惯，`_apiKey` 是普通的可
 * 枚举自有属性，`JSON.stringify(adapter)` 会把它原样写出来，任何把适配器塞进日志、错误
 * 上下文或调试投影的路径都会连带泄漏密钥。私有字段让这个保证变成语言层面的，而不是
 * 靠调用方记得"不要序列化 adapter"。
 */
export class OpenAICompatibleAdapter {
  /** @type {string} 密钥。私有字段：不可枚举、不可序列化、外部不可读写。 */
  #apiKey

  /**
   * @param {object} payload - 构造载荷（源实现是 keyword-only 参数；这里用字段对象）。
   * @param {string} [payload.baseUrl] - 服务地址（必填）。也接受 `base_url`。
   * @param {string} [payload.apiKey] - 密钥（必填）。也接受 `api_key`。
   * @param {string} [payload.model] - 默认模型名（必填）。
   * @param {Function} [payload.transport] - 非流式传输层，签名 `(url, headers, body, timeout)`，
   *   返回 3 元组 `[status, headers, body]`（可为同步函数）。
   * @param {Function} [payload.streamTransport] - 流式传输层，签名同上，返回可迭代/异步可迭代的原始行。
   * @param {number} [payload.timeout=600] - 超时秒数。
   * @param {number} [payload.maxRetries=2] - 重试次数上限（负数按 0 处理）。
   * @param {(seconds: number) => void|Promise<void>} [payload.sleeper] - 退避函数，
   *   默认异步等待（不阻塞事件循环）。
   * @throws {AdapterConfigError} `ADAPTER_CONFIG_REQUIRED`（base_url / api_key / model 任一为空）。
   */
  constructor(payload = {}) {
    const baseUrl = pickOption(payload, 'baseUrl', 'base_url', '')
    const apiKey = pickOption(payload, 'apiKey', 'api_key', '')
    const model = payload.model ?? ''
    if (!baseUrl || !apiKey || !model) {
      throw new AdapterConfigError('ADAPTER_CONFIG_REQUIRED')
    }
    /** @type {string} 推导后的 chat-completions 端点。 */
    this.protocol = payload.protocol ?? 'chat-completion'
    if (!['chat-completion', 'text-completion'].includes(this.protocol)) throw new AdapterConfigError('ADAPTER_PROTOCOL_UNSUPPORTED')
    this.textTemplate = validateTextTemplate(payload.textTemplate ?? {})
    this.endpoint = this.protocol === 'text-completion'
      ? (/\/completions\/?$/.test(String(baseUrl)) ? String(baseUrl).replace(/\/(?:chat\/)?completions\/?$/, '/completions') : endpointUrl(String(baseUrl)).replace(/\/chat\/completions$/, '/completions'))
      : endpointUrl(String(baseUrl))
    this.#apiKey = String(apiKey)
    /** @type {string} 默认模型名。 */
    this.model = String(model)
    /** @type {Function} 非流式传输层。 */
    this.transport = pickOption(payload, 'transport', 'transport', defaultTransport)
    /** @type {Function} 流式传输层。 */
    this.streamTransport = pickOption(payload, 'streamTransport', 'stream_transport', defaultStreamTransport)
    /** @type {number} 超时秒数。 */
    this.timeout = pickOption(payload, 'timeout', 'timeout', 600)
    /** @type {number} 重试上限。 */
    this.maxRetries = Math.max(0, Math.trunc(Number(pickOption(payload, 'maxRetries', 'max_retries', 2))))
    /** @type {(seconds: number) => void|Promise<void>} 退避函数（默认异步，不阻塞事件循环）。 */
    this.sleeper = pickOption(payload, 'sleeper', 'sleeper', defaultSleeper)
    /**
     * 连接/模型能力描述（审计 B03）。给出时，**每一次**线上请求体都会在构造那一行之前
     * 过一遍白名单；未给出时行为一字不变（"不知道"与"不支持"是两件不同的事实）。
     *
     * @type {{supported?: string[]|'*', unsupported?: string[], required?: string[], aliases?: Record<string, string>}|null}
     */
    this.capabilities = pickOption(payload, 'capabilities', 'capabilities', null)
  }

  /**
   * 构造**最终线上请求体**——能力过滤唯一允许发生的地方（审计 B03）。
   *
   * `stream()` 与 `generate()` 都必须走这里。任何"自己调 `request.toPayload()`"的路径
   * 都会绕过白名单，而那正是旧实现的问题：过滤停在预览侧，真实请求照旧带出后端不认识的
   * 字段。把构造收进一个方法，绕过它就成了一件显眼的事，而不是一次疏忽。
   *
   * @param {object} request - 生成请求。
   * @param {boolean} stream - 是否流式。
   * @returns {Record<string, unknown>} 过滤后的请求体。
   * @throws {AdapterConfigError} `CAPABILITY_REQUIRED_UNSUPPORTED`：必要参数不被支持。
   */
  buildPayload(request, stream) {
    const caps = this.capabilities
    const canonical = Array.isArray(caps?.supported) || caps?.aliases?.max_tokens != null
      || (caps?.supported == null && Array.isArray(caps?.unsupported) && caps.unsupported.includes('max_tokens'))
    const payload = request.toPayload({ stream, canonical })
    if (this.protocol === 'text-completion' ? typeof payload.prompt !== 'string' : typeof payload.prompt === 'string') {
      throw new AdapterConfigError('ADAPTER_PROTOCOL_PAYLOAD_MISMATCH')
    }
    payload.model = request.model || this.model
    const filtered = filterPayloadForCapabilities(payload, this.capabilities)
    if (filtered.ok !== true) {
      // 大声失败而不是降级发送：缺一个必要字段的请求不是作者批准过的那一条。
      throw new AdapterConfigError(`${filtered.code}: ${filtered.reason}`)
    }
    return filtered.payload
  }

  /**
   * 可外报的白名单投影：只含连接**身份**，不含凭据。
   *
   * 日志、错误上下文和调试输出应当用这个，而不是把 adapter 本身传出去。即便有人仍然
   * 直接序列化实例，`#apiKey` 也不会出现——这里是第二道防线，不是唯一一道。
   *
   * @returns {{endpoint: string, model: string, timeout: number, maxRetries: number}} 安全投影。
   */
  describe() {
    return {
      endpoint: this.endpoint,
      model: this.model,
      timeout: this.timeout,
      maxRetries: this.maxRetries,
    }
  }

  /**
   * 可取消的异步退避。
   *
   * 与"直接 `await this.sleeper(n)`"的差别只有一个，但正是 B04 的关键：**取消令牌在等待
   * 期间也被监听**。作者按下「停止生成」时，如果正卡在一次 4 秒退避里，旧实现要等满这
   * 4 秒才会走到下一个检查点——界面上那 4 秒是"没有响应"的。这里以 25ms 的粒度轮询，
   * 令牌一置位就结束等待，调用点在下一步立刻返回 `cancelled` 结果，不再发下一次请求。
   *
   * 注：`sleeper` 若被注入成**同步阻塞**函数（例如测试里的 `Atomics.wait` 替身），轮询
   * 同样无法打断它——阻塞的是调用线程本身。这是注入方的选择，默认实现是异步的。
   *
   * @param {number} seconds - 退避秒数。
   * @param {import('./model-adapter.js').CancellationToken|null} cancellation - 取消令牌；`null` 时不可取消。
   * @returns {Promise<void>} 等待结束（正常睡满或提前被取消）。
   */
  async waitBackoff(seconds, cancellation) {
    if (cancellation === null || cancellation === undefined) {
      await this.sleeper(seconds)
      return
    }
    if (cancellation.cancelled === true) return
    let poll = null
    const cancelled = new Promise((resolve) => {
      poll = setInterval(() => {
        if (cancellation.cancelled === true) resolve('cancelled')
      }, 25)
    })
    try {
      await Promise.race([
        Promise.resolve(this.sleeper(seconds)).then(() => 'slept'),
        cancelled,
      ])
    } finally {
      if (poll !== null) clearInterval(poll)
    }
  }

  /**
   * 退避一次，并决定是否**还值得**再试。
   *
   * 三件事在这里统一：指数退避与 `Retry-After` 取大者、夹住单次与总额度上限、等待期间
   * 保持可取消。
   *
   * @param {number} backoff - 指数退避秒数（`min(2 ** attempt, 4)`）。
   * @param {Record<string, unknown>|null} headers - 本次响应头；传输层异常时为 `null`。
   * @param {number} retryDeadline - 本次调用所有退避的总额度截止时刻（`Date.now()` 毫秒）。
   * @param {import('./model-adapter.js').CancellationToken|null} cancellation - 取消令牌。
   * @returns {Promise<boolean>} 是否应当继续下一次尝试；`false` 表示额度用尽，应就地收尾。
   */
  async retryAfterPause(backoff, headers, retryDeadline, cancellation) {
    const advised = retryAfterSeconds(headers)
    // 提供方说的时间比我们算的更权威；两者取大者，但都受单次上限约束。
    const seconds = advised === null ? backoff : Math.min(Math.max(backoff, advised), MAX_RETRY_AFTER_SECONDS)
    if (Date.now() + seconds * 1000 > retryDeadline) return false
    await this.waitBackoff(seconds, cancellation)
    return true
  }

  /**
   * 非流式生成。
   *
   * 重试循环与源实现逐句对应：先试一次，命中可重试状态（或传输层异常）且还有额度时退避重试；
   * 传输层异常用尽额度后抛 `ADAPTER_TRANSPORT_ERROR: <类名>`，状态码最终不在 2xx 时抛
   * `ADAPTER_HTTP_ERROR: status=<码>`。
   *
   * ## 取消（`options.cancellation`）
   *
   * 令牌在**每次请求之前**与**每次重试之间**检查，命中即返回一个
   * `finish_reason: "cancelled"`、`incomplete: true`、`text: ""` 的结果，**不抛异常**：
   * 作者点「停止生成」是正常结局而不是故障，调用方（`production.js`）据此走
   * `generation_failed` 分支——不落草稿、不报告成功。
   *
   * 为什么在响应到手之后还要再查一次：非流式传输层没有可中断的 `signal`，请求发出后就
   * 收不回来了（与流式路径不同，见 {@link OpenAICompatibleAdapter#stream} 的 `AbortController`）。
   * 那一份响应要么是完整的、要么不存在——**没有"片段"可言**，所以取消后拿到的整段正文
   * 一律丢弃，而不是当作 fragment 保留（流式路径保留片段，是因为那里的片段是真实的、
   * 逐块累积出来的部分结果）。
   *
   * @param {GenerationRequest} request - 生成请求（构造时已校验）。
   * @param {{cancellation?: CancellationToken|null}} [options] - 源实现没有的 keyword-only 参数；
   *   `cancellation.cancelled` 为真时不再发起（或重试）请求。
   * @returns {Promise<GenerationResult>} 结果；`model` 取响应里的 model，缺省回落到请求的 model。
   *   已取消时为 `finish_reason: "cancelled"` 的空结果。
   * @throws {AdapterError} `ADAPTER_TRANSPORT_ERROR: <名>` / `ADAPTER_HTTP_ERROR: status=<码>`。
   * @throws {AdapterResponseError} `ADAPTER_INVALID_RESPONSE`。
   */
  async generate(request, options = {}) {
    const cancellation = options.cancellation ?? null
    const cancelled = () => cancellation !== null && cancellation.cancelled === true
    // The capability whitelist runs here, at the wire boundary (audit B03): the body
    // that goes on the socket is the filtered one, not a preview of one.
    const payload = this.buildPayload(request, false)
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const headers = {
      Authorization: `Bearer ${this.#apiKey}`,
      'Content-Type': 'application/json; charset=utf-8',
    }
    let status = 0
    let raw = Buffer.alloc(0)
    let finalHeaders=null
    // 一次调用里所有退避时间的总额度：指数退避本身收敛，但 `maxRetries` 是作者可配的，
    // 没有总额度时一次生成可以静静地等上几分钟（见 `MAX_TOTAL_RETRY_SECONDS`）。
    const retryDeadline = Date.now() + MAX_TOTAL_RETRY_SECONDS * 1000
    for (let attempt = 0; attempt < this.maxRetries + 1; attempt += 1) {
      // 每次请求（含每次重试）之前：已经取消就不再花钱，也不再重试。
      if (cancelled()) return cancelledResult(payload.model)
      // 本次响应的**响应头**（用于 `Retry-After`）。名字不能叫 `headers`：外层那个
      // `headers` 是**请求头**，也就是携带 `Authorization: Bearer <密钥>` 的那一份。
      // 早先这里写成了 `let headers = null`，于是 `this.transport(endpoint, null, …)`
      // 把请求头整个丢掉——密钥根本没上线，而"密钥仍然真的被用于 Authorization 头"
      // 那条用例正是为此存在的。
      let responseHeaders = null
      try {
        const response = await this.transport(this.endpoint, headers, body, this.timeout)
        status = response[0]
        responseHeaders = response[1]
        finalHeaders=responseHeaders
        raw = response[2]
      } catch (error) {
        if (!isTransportError(error)) throw error
        if (cancelled()) return cancelledResult(payload.model)
        if (attempt >= this.maxRetries) {
          throw Object.assign(new AdapterError(`ADAPTER_TRANSPORT_ERROR: ${errorTypeName(error)}`),{cause:error,code:error.name==='TimeoutError'?'TIMEOUT':'TRANSPORT'})
        }
        if (!(await this.retryAfterPause(Math.min(2 ** attempt, 4), null, retryDeadline, cancellation))) break
        continue
      }
      // 请求已发出、响应已到手：此时取消不再省下一次调用，但必须让结果变成"已取消"，
      // 否则调用方会把整段正文当成功写盘。
      if (cancelled()) return cancelledResult(payload.model)
      if (!RETRYABLE_STATUS.has(status) && status < 500) break
      if (attempt >= this.maxRetries) break
      if (!(await this.retryAfterPause(Math.min(2 ** attempt, 4), responseHeaders, retryDeadline, cancellation))) break
    }
    if (!(status >= 200 && status < 300)) {
      let providerCode
      try{if(['insufficient_quota','quota_exceeded'].includes(JSON.parse(UTF8.decode(raw))?.error?.code))providerCode='QUOTA'}catch{}
      throw Object.assign(new AdapterError(`ADAPTER_HTTP_ERROR: status=${status}`),{httpStatus:status,code:providerCode,retryAfter:finalHeaders?.['retry-after']})
    }
    let data
    let choice
    let content
    let refusalCode
    try {
      data = JSON.parse(UTF8.decode(raw))
      choice = data.choices[0]
      content = this.protocol === 'text-completion' ? choice.text : choice.message?.content
      refusalCode = choice.finish_reason === 'content_filter' ? 'CONTENT_FILTER'
        : this.protocol !== 'text-completion' && typeof choice.message?.refusal === 'string' && choice.message.refusal.trim() ? 'MODEL_REFUSAL' : null
      if (typeof content !== 'string' && !refusalCode) throw new TypeError('content')
    } catch (error) {
      throw new AdapterResponseError('ADAPTER_INVALID_RESPONSE')
    }
    const safeUsage = normaliseUsage(responseUsage(data))
    if (refusalCode) throw new ModelRequestError({...projectModelFailure({code:refusalCode}),attemptUsages:[safeUsage]})
    return new GenerationResult({
      text: content,
      model: String(data.model || payload.model),
      finish_reason: choice.finish_reason ?? null,
      usage: safeUsage,
    })
  }

  async *#openStream(payload, headers, signal, cancellation) {
    const open = value => responseLines(this.streamTransport(this.endpoint, headers, Buffer.from(JSON.stringify(value), 'utf8'), this.timeout, { signal }))
    let received = false
    try {
      for await (const line of open(payload)) {
        received = true
        yield line
      }
    } catch (error) {
      if (received || !payload.stream_options || error.code !== 'STREAM_USAGE_UNSUPPORTED' || signal.aborted || cancellation?.cancelled) throw error
      const { stream_options, ...compatiblePayload } = payload
      yield STREAM_USAGE_FALLBACK
      if (!signal.aborted && !cancellation?.cancelled) yield* open(compatiblePayload)
    }
  }

  /**
   * 逐块产出 OpenAI 兼容的 SSE 增量，并在取消时干净收尾。
   *
   * 逐行语义与源实现一致：空行与 `:` 开头的心跳跳过；非 `data:` 行跳过；
   * `data: [DONE]` 直接结束（不产出增量）；其余按 JSON 解析 `choices[0].delta.content`。
   * 取消令牌在**每行之前**检查，命中即产出一个 `finish_reason: "cancelled"` 的空增量后返回。
   *
   * @param {GenerationRequest} request - 生成请求。
   * @param {{cancellation?: CancellationToken|null, signal?: AbortSignal|null}} [options] -
   *   源实现 keyword-only 的 `cancellation`；`signal` 直接传给传输层。
   * @returns {AsyncGenerator<GenerationChunk>} 增量流。
   * @throws {AdapterError} `ADAPTER_HTTP_ERROR: status=<码>` / `ADAPTER_TRANSPORT_ERROR: <名>`。
   * @throws {AdapterResponseError} `ADAPTER_INVALID_STREAM`。
   */
  async *stream(request, options = {}) {
    const cancellation = options.cancellation ?? null
    // Same wire boundary as `generate()`: streaming must not be the path that skips
    // the capability whitelist.
    const payload = this.buildPayload(request, true)
    if (options.omitStreamUsage) delete payload.stream_options
    const headers = {
      Authorization: `Bearer ${this.#apiKey}`,
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'text/event-stream',
    }
    // Bridge the cooperative token to a real abort. Checking `cancellation.cancelled`
    // between lines only works while lines keep arriving: against a server that sends
    // one frame and then stalls, the loop is parked on the socket and the check never
    // runs. The controller gives the transport something it can act on immediately.
    const controller = new AbortController()
    const externalSignal = options.signal ?? null
    if (externalSignal !== null && externalSignal.aborted === true) controller.abort()
    const forwardAbort = externalSignal === null ? null : () => controller.abort()
    if (forwardAbort !== null) externalSignal.addEventListener('abort', forwardAbort, { once: true })
    const pollCancellation = cancellation === null
      ? null
      : setInterval(() => {
        if (cancellation.cancelled) controller.abort()
      }, 50)
    let terminalReason = '', hasText = false
    let sawReasoning = false, emptyDeltas = 0, suppressedFrames = 0
    try {
      if(cancellation?.cancelled||controller.signal.aborted){yield new GenerationChunk({finish_reason:'cancelled'});return}
      const lines = this.#openStream(payload, headers, controller.signal, cancellation)
      // 提供方在增量里显式给出的结束原因。它与"传输层流到此结束"是**两件不同的事实**：
      // 只有前者能证明模型写完了。`[DONE]` 只说明 SSE 收尾，不构成完整性证据。
      // A corrupt frame mid-answer is a truncated attempt. A malformed first
      // frame is more likely a protocol mismatch and must not loop.
      // A single role/handshake frame is not evidence of generation. Reasoning
      // or repeated empty deltas are progress, even before the first answer token.
      const interruption = () => {
        if (terminalReason) return null
        if (hasText) return new ModelRequestError(projectModelFailure({code:'STREAM_INTERRUPTED'}))
        if (sawReasoning || emptyDeltas >= 2) return new ModelRequestError(projectModelFailure({code:'EMPTY_RESPONSE'}))
        return null
      }
      const invalidFrame = () => interruption() ?? new AdapterResponseError('ADAPTER_INVALID_STREAM')
      let previousProviderDiagnostics = '',providerDiagnosticUpdates=0
      const providerUsageState = { snapshot: Object.create(null), fields: 0 }
      for await (const rawLine of lines) {
        if (cancellation !== null && cancellation.cancelled) {
          yield new GenerationChunk({ finish_reason: 'cancelled' })
          return
        }
        if (rawLine === STREAM_USAGE_FALLBACK) {
          yield { streamUsageFallback: true }
          continue
        }
        let line
        try {
          line = typeof rawLine === 'string' ? rawLine : UTF8.decode(rawLine)
        } catch (error) {
          throw invalidFrame()
        }
        line = line.trim()
        if (!line || line.startsWith(':')) continue
        if (!line.startsWith('data:')) continue
        const dataText = line.slice(5).trim()
        if (!dataText) continue
        if (dataText === '[DONE]') {
          // `data: [DONE]` 是传输层的收尾，**不是**生成层的结论。旧实现在这里无条件产出
          // `finish_reason: 'stop'`，于是提供方先前给出的 `length` / `content_filter` 被
          // 覆盖成"正常结束"，截断的正文以 `incomplete: false` 一路走到候选与提交。
          //
          // 现在的规则分两种情形：
          // - **此前没有任何显式原因**：`[DONE]` 是这次流唯一的结束证据，按兼容规则产出
          //   `stop`（大量提供方只在 `[DONE]` 之前发内容、不发 `finish_reason`；把这种流
          //   一律判成 `no_termination` 会把正常生成全部拦死）。
          // - **此前已有显式原因**：它才是真实结局，`[DONE]` 只结束流，不产出任何增量，
          //   让 `collectStream` 归并时保留先前的 `length` / `content_filter` / `cancelled`。
          if (!hasText && (!terminalReason || terminalReason === 'stop')) {
            throw new ModelRequestError(projectModelFailure({code:'EMPTY_RESPONSE'}))
          }
          if (!terminalReason) {
            yield new GenerationChunk({ text: '', finish_reason: 'stop' })
          }
          return
        }
        let choice
        let content
        let frameUsage
        let refusalCode
        let usageOnlyFrame = false, reasoningStarted = false
        let providerDiagnostics
        try {
          const data = JSON.parse(dataText)
          if (data.error) {
            // SSE errors arrive under HTTP 200. Keep the classified reason
            // without forwarding the provider's message or echoed credentials.
            const e = data.error
            // Compatible gateways also put the HTTP status in a string or in error.code.
            const status = [e.status, e.status_code, data.status, data.status_code, e.code]
              .find(value => (typeof value === 'number' || typeof value === 'string') && /^[45]\d{2}$/.test(String(value)))
            const diagnostic = projectModelFailure({
              code: e.code, status: status === undefined ? undefined : Number(status), error: {code:e.type},
              message: typeof e === 'string' ? e : e.message
            })
            if (diagnostic.code === 'MODEL_REQUEST_FAILED' && !diagnostic.httpStatus) {
              const interrupted = interruption()
              if (interrupted) throw interrupted
            }
            throw new ModelRequestError(diagnostic)
          }
          providerDiagnostics=Object.fromEntries(['id','model','system_fingerprint','request_id'].filter(key=>typeof data[key]==='string'&&data[key].length<=256&&!/[\r\n]/.test(data[key])).map(key=>[key,data[key]]))
          // Some compatible proxies omit choices entirely on their usage frame.
          frameUsage = responseUsage(data)
          if (Array.isArray(data.choices)&&data.choices.length===0 || data.choices==null&&frameUsage) {
            usageOnlyFrame = true
          } else {
            choice = data.choices[0]
            // A full message can also be wrapped in a single SSE frame.
            // Do not append a provider's cumulative copy to previous deltas.
            const delta = choice.delta ?? {}
            content = this.protocol === 'text-completion' ? (choice.text ?? '') : (delta.content ?? '')
            if (this.protocol === 'chat-completion' && !hasText && !content && choice.message?.content != null) {
              content = choice.message.content
            }
            if (!hasText && !content && choice.delta) {
              reasoningStarted = !sawReasoning && [delta.reasoning_content,delta.reasoning].some(v=>typeof v==='string' && v.length)
              if (reasoningStarted) sawReasoning = true
              if (delta.content === '') emptyDeltas++
            }
            refusalCode = choice.finish_reason === 'content_filter' ? 'CONTENT_FILTER'
              : this.protocol !== 'text-completion' && [delta.refusal,choice.message?.refusal].some(value=>typeof value==='string' && value.trim()) ? 'MODEL_REFUSAL' : null
            if (typeof content !== 'string' && !refusalCode) throw new TypeError('content')
          }
        } catch (error) {
          if (error instanceof ModelRequestError) throw error
          throw invalidFrame()
        }
        if(Object.keys(providerDiagnostics??{}).length){const value=JSON.stringify(providerDiagnostics);if(value!==previousProviderDiagnostics&&providerDiagnosticUpdates<8){providerDiagnosticUpdates++;previousProviderDiagnostics=value;yield {providerDiagnostics}}}
        const usage = normaliseUsage(frameUsage)
        const providerUsage = captureProviderUsage(providerUsageState, frameUsage)
        if (usageOnlyFrame) {
          if (usage || providerUsage) yield new GenerationChunk({ usage, providerUsage })
          continue
        }
        // Refusal metadata is authoritative even alongside nonempty content.
        // Keep billable usage, never forward that frame as successful prose.
        if (refusalCode) {
          if (usage || providerUsage) yield new GenerationChunk({ usage, providerUsage })
          throw new ModelRequestError(projectModelFailure({code:refusalCode}))
        }
        if (choice.finish_reason !== null && choice.finish_reason !== undefined && choice.finish_reason !== '') {
          terminalReason = choice.finish_reason
        }
        if (content.trim()) hasText = true
        // One phase transition per attempt, without exposing the reasoning payload.
        if (reasoningStarted && !terminalReason) yield {reasoningStarted:true}
        // Keep diagnostics, usage and termination, but avoid persisting unchanged
        // chapters for every burst of reasoning. Still yield to IPC/cancellation.
        if (!content && !choice.finish_reason && !usage && !providerUsage) {
          if (++suppressedFrames % 256 === 0) await new Promise(resolve=>setImmediate(resolve))
          continue
        }
        yield new GenerationChunk({
          text: content,
          finish_reason: choice.finish_reason ?? null,
          usage,
          providerUsage,
        })
      }
      // 迭代也可以**不带异常**地结束：传输层若在收到 abort 后干净地收尾（而不是抛错），
      // 下面那个 `catch` 根本不会执行，`collectStream` 拿到的是一条没有任何结束标记的流，
      // 于是被分类成 `no_termination` —— 作者按了「停止生成」，界面回报的却是一份
      // "被截断的草稿"，与取消是两件完全不同的事（见 `classifyTermination`）。
      // 与 `catch` 里同一条判据：**信号才是权威**，不是错误对象。
      if (controller.signal.aborted === true
        || (cancellation !== null && cancellation.cancelled === true)) {
        yield new GenerationChunk({ finish_reason: 'cancelled' })
        return
      }
      if (terminalReason === 'stop' && !hasText) throw new ModelRequestError(projectModelFailure({code:'EMPTY_RESPONSE'}))
    } catch (error) {
      // An abort we asked for is a clean stop, not a transport failure: the author
      // cancelled, or the Job was cancelled. Reporting it as
      // `ADAPTER_TRANSPORT_ERROR: …` would look like a network fault and would hide
      // the partial text the caller already collected.
      //
      // The signal, not the error, is the authority here. Destroying the request
      // makes the `for await` over the response surface a bare `Error: aborted` —
      // the `AbortError` name is lost by Node's stream iterator — so testing the
      // name alone would misclassify our own abort as a transport fault.
      const abortedByUs = controller.signal.aborted === true
        || (cancellation !== null && cancellation.cancelled === true)
      if (abortedByUs) {
        yield new GenerationChunk({ finish_reason: 'cancelled' })
        return
      }
      if (error instanceof AdapterError || error instanceof ModelRequestError) throw error
      // Once the provider has terminated a nonempty answer, a socket failure
      // while awaiting usage or [DONE] cannot invalidate its explicit finish.
      // The emitted 'length' still marks incomplete prose for the caller.
      if (hasText && (terminalReason === 'stop' || terminalReason === 'length') && isTransportError(error)) return
      if (isTransportError(error)) {
        throw Object.assign(new AdapterError(`ADAPTER_TRANSPORT_ERROR: ${errorTypeName(error)}`),{cause:error,code:error.name==='TimeoutError'?'TIMEOUT':'TRANSPORT'})
      }
      throw error
    } finally {
      // The poller and the forwarded listener must not outlive this stream: a later
      // abort would otherwise touch a request this generator no longer owns.
      if (pollCancellation !== null) clearInterval(pollCancellation)
      if (forwardAbort !== null) externalSignal.removeEventListener('abort', forwardAbort)
    }
  }
}
