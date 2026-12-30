import {answerPrefix,responseRefusalCode} from '../../../../novel-contracts/model-response.mjs'
export {responseRefusalCode}

/** Safe model failure projection. Provider text may contain credentials and is never persisted. */
const reasons = {
  AUTH: '模型凭据无效或已过期，请检查当前提供方的 API 密钥。',
  PERMISSION: '当前凭据没有调用该模型的权限，请检查提供方与模型权限。',
  BAD_REQUEST: '模型拒绝了请求格式或参数，请检查协议、模型名和预设参数。',
  NOT_FOUND: '模型或 API 端点不存在，请检查模型名与地址。',
  RATE_LIMIT: '提供方限流或额度不足，请检查额度并稍后重试。',
  SERVER: '提供方服务暂时不可用，请稍后重试。',
  TIMEOUT: '模型请求超时，请检查提供方响应速度或稍后重试。',
  TRANSPORT: '模型网络连接失败，请检查网络、代理与提供方地址。',
  STREAM_INTERRUPTED: '模型已开始返回内容，但响应流在生成途中异常结束，尚未收到正常结束标记；已接收片段已保留，不能作为完整候选采纳。',
  CONTENT_FILTER: '提供方因内容安全或使用政策拒绝了本次请求，请检查角色来源、预设与作者要求后重试；拒绝说明不属于生成候选。',
  MODEL_INPUT_MISSING: '模型表示缺少本次任务所需原文或资料，未返回可用正文；请检查修订输入与提示词预览。失败说明不会作为正文采纳。',
  MODEL_REFUSAL: '模型明确拒绝了本次写作或修订请求；拒绝说明已保留供查看，不能作为正文保存、采纳或进入后续上下文。',
  NO_ADAPTER: '会话提供方没有可用的模型适配器，请检查宿主的提供方设置。',
  MISSING_CREDENTIAL: '宿主当前提供方未配置 API 凭据，请在宿主模型设置中为该提供方保存密钥后重试。',
  INVALID_CREDENTIAL: '宿主当前提供方的 API 密钥为空白或格式无效，请重新保存原始密钥，检查是否混入了额外说明。',
  UNKNOWN_MODEL: '宿主当前提供方未配置该模型或模型不存在，请重新选择该提供方支持的模型。',
  UNSUPPORTED_REASONING_EFFORT: '当前模型不支持所选推理强度，请在宿主会话模型设置中选择受支持的推理强度。',
  UNSUPPORTED_OPTION: '宿主当前模型适配器不支持请求中的参数，请检查预设参数；pi-ai 适配器不支持 stop 停止序列。',
  UNSUPPORTED_CONTENT: '宿主当前模型不支持请求中的内容类型，请检查预设与模型支持的输入类型。',
  INVALID_REQUEST: '提供方拒绝了请求格式或参数，请检查预设、模型协议及请求大小。',
  CONTEXT_WINDOW_EXCEEDED: '请求超过模型上下文容量，请缩短预设或创作上下文，或选择上下文容量更大的模型。',
  QUOTA: '当前提供方账户的额度或余额已耗尽，请检查账户额度后重试。',
  STREAM_CLOSED: '提供方响应流提前中断，请检查网络与提供方服务后重新生成；已有输出已保留。',
  LLM_STREAM_IDLE_TIMEOUT: '宿主模型响应流等待超时，请检查提供方响应速度与宿主的流空闲超时设置；已有输出已保留。',
  PI_AI_ERROR: '宿主 pi-ai 模型调用以未分类错误结束，现有信息不足以区分提供方、网络或适配器原因，请查看本次流诊断。',
  PROVIDER_STOPPED: '提供方返回了异常结束原因，当前回复没有正常完成；已有输出已保留，请检查模型服务或协议兼容性。',
  PROVIDER_TOOL_CALL_ERROR: '提供方因工具调用格式或调用限制停止生成；当前任务需要完整文本或 JSON，已有输出已保留，请检查模型的工具调用兼容性。',
  SESSION_API_UNEXPECTED_TOOL_CALL: '模型返回了未声明、重复或不适用的工具调用，无法作为本次结构化任务结果；已有输出和上一可用版本已保留。',
  SESSION_API_RESULT_INVALID: '结构化结果通道返回的 JSON 不完整、字段格式错误或任务版本不匹配；已有输出和上一可用版本已保留。',
  SESSION_API_RESULT_CONFLICT: '模型返回了两份不一致的 JSON 结果，无法确定有效结果；已有输出和上一可用版本已保留。',
  OUTPUT_LIMIT_REACHED: '模型的输出 Token 上限已在推理或生成过程中耗尽，请提高会话或预设的最大输出 Token，或缩短预设中的推理要求；已有输出已保留。',
  SESSION_API_INCOMPLETE_RESPONSE: '提供方返回了未完成的 Responses 响应，但没有填写原因，请检查最大输出 Token 与提供方的 Responses 兼容性；已有输出已保留。',
  SESSION_API_TEXT_CONFLICT: '宿主最终文本与已接收的流式片段不一致，已保留片段；请检查提供方流式协议兼容性。',
  SESSION_API_FINISH_UNSUPPORTED: '宿主返回了无法识别的生成结束类型，已保留已有输出；请检查宿主与提供方的协议兼容性。',
  EMPTY_RESPONSE: '提供方没有返回有效文本，请检查模型与协议。',
  SESSION_API_TIMEOUT: '会话 API 连续 5 分钟未返回任何生成事件，已超时；已有输出已保留。',
  SESSION_API_DEADLINE_EXCEEDED: '会话 API 生成超过 30 分钟，已停止；已有输出已保留。',
  SESSION_API_ROLE_UNSUPPORTED: '会话 API 不支持预设中的消息角色，请使用 system、user 或 assistant。',
  ADAPTER_CONFIG_REQUIRED: '请先填写模型连接信息。',
  ADAPTER_INVALID_STREAM: '提供方返回了无法解析的流式响应，请检查 API 协议与模型。',
  ADAPTER_INVALID_RESPONSE: '提供方返回了无效响应，请检查 API 协议与模型。',
}

// Exact SDK messages, with finite reason tokens only. Arbitrary provider text
// (which can contain credentials or prompt excerpts) never becomes a diagnostic.
const providerStopCodes = Object.freeze({
  content_filter:'CONTENT_FILTER',SAFETY:'CONTENT_FILTER',BLOCKLIST:'CONTENT_FILTER',PROHIBITED_CONTENT:'CONTENT_FILTER',SPII:'CONTENT_FILTER',
  IMAGE_SAFETY:'CONTENT_FILTER',IMAGE_PROHIBITED_CONTENT:'CONTENT_FILTER',IMAGE_RECITATION:'CONTENT_FILTER',RECITATION:'CONTENT_FILTER',
  network_error:'TRANSPORT',MAX_TOKENS:'OUTPUT_LIMIT_REACHED',max_tokens:'OUTPUT_LIMIT_REACHED',length:'OUTPUT_LIMIT_REACHED',
  MALFORMED_FUNCTION_CALL:'PROVIDER_TOOL_CALL_ERROR',UNEXPECTED_TOOL_CALL:'PROVIDER_TOOL_CALL_ERROR',TOO_MANY_TOOL_CALLS:'PROVIDER_TOOL_CALL_ERROR',
  OTHER:'PROVIDER_STOPPED',LANGUAGE:'PROVIDER_STOPPED',FINISH_REASON_UNSPECIFIED:'PROVIDER_STOPPED',NO_IMAGE:'PROVIDER_STOPPED',IMAGE_OTHER:'PROVIDER_STOPPED',error:'PROVIDER_STOPPED',
})
const providerCodeAliases = Object.freeze({
  context_length_exceeded:'CONTEXT_WINDOW_EXCEEDED',CONTEXT_LENGTH_EXCEEDED:'CONTEXT_WINDOW_EXCEEDED',
  insufficient_quota:'QUOTA',quota_exceeded:'QUOTA',rate_limit_exceeded:'RATE_LIMIT',rate_limit:'RATE_LIMIT',
  invalid_request_error:'INVALID_REQUEST',bad_request:'INVALID_REQUEST',authentication_error:'AUTH',unauthorized:'AUTH',
  permission_error:'PERMISSION',model_not_found:'NOT_FOUND',overloaded_error:'SERVER',internal_server_error:'SERVER',
  timeout:'TIMEOUT',stream_closed:'TRANSPORT',
})
function sdkStopReason(message) {
  const value=/^(?:Provider finish_reason:|Provider stopped with:|Unhandled stop reason:)\s*([A-Za-z_]{1,64})\s*$/u.exec(message??'')?.[1]
  return value&&Object.hasOwn(providerStopCodes,value)?value:undefined
}

// pi-ai intentionally flattens provider exceptions to `errorMessage` before
// handing them to the Host.  The Host adapter then carries those messages as
// PI_AI_ERROR, even when the text identifies a stable, actionable class.  Keep
// this classifier finite and text-only: it is used to choose a safe diagnostic
// code, never to persist or echo arbitrary provider text.
function classifyPiAiMessage(message) {
  if (typeof message !== 'string' || !message) return undefined
  if (/\b(?:401|403)\b/.test(message)) return 'AUTH'
  if (/\binsufficient[\s_-]+(?:quota|balance|credits?)\b/i.test(message)
    || /\b(?:quota|usage[\s_-]+limit)[\s_-]+(?:exceeded|exhausted|reached)\b/i.test(message)
    || /\bexceed(?:ed|s)?[\s_-]+(?:(?:your|the)[\s_-]+)?(?:current[\s_-]+)?quota\b/i.test(message)
    || /\b(?:balance|credits?)[\s_-]+(?:exhausted|depleted)\b/i.test(message)
    || /\bout[\s_-]+of[\s_-]+(?:credits?|budget)\b/i.test(message)) return 'QUOTA'
  if (/\b429\b|rate[\s_-]?limit/i.test(message)) return 'RATE_LIMIT'
  if (/\b(?:context[\s_-](?:length|window)|maximum(?:\s+allowed)?\s+context\s+(?:length|window))\b.{0,80}\b(?:exceed(?:ed|s)?|overflow|limit)/i.test(message)
    || /\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b/i.test(message)
    || /\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b/i.test(message)
    || /\bmaximum(?:\s+allowed|\s+supported)?\s+context\s+(?:length|window)\b.{0,120}\b(?:requested|provided|received|input)\b/i.test(message)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (/\b413\b|failed to buffer the request body:\s*length limit exceeded|payload too large|request body too large/i.test(message)) return 'INVALID_REQUEST'
  if (/\b400\b|invalid[\s_-]?request/i.test(message)) return 'INVALID_REQUEST'
  if (/\b5\d\d\b/.test(message)) return 'SERVER'
  if (/\btime(?:d)?\s*out\b|timeout/i.test(message)) return 'TIMEOUT'
  // Provider-specific streams use all of these wordings for a response that
  // closed before its terminal event.  Treat it as transport truncation so a
  // partial chapter remains visible and can be safely resumed.
  if (/stream ended (?:before|without)\b/i.test(message)
    || /\b(?:network|connection|socket|fetch)\b|\bECONN[A-Z]+\b/i.test(message)
    || /\b(?:other side closed|HTTP2 request did not get a response|WebSocket closed unexpectedly)\b/i.test(message)
    || /\bterminated\b|premature close/i.test(message)) return 'TRANSPORT'
  return undefined
}

function failureCandidates(error) {
  const candidates = []
  const seen = new Set()
  const visit = (value, depth = 0) => {
    if (!value || (typeof value !== 'object' && typeof value !== 'function') || depth > 5 || seen.has(value)) return
    seen.add(value); candidates.push(value)
    for (const key of ['failure', 'error', 'reason', 'details', 'data', 'cause']) {
      try { visit(value[key], depth + 1) } catch { /* hostile provider object */ }
    }
  }
  visit(error)
  return candidates
}

function failureText(error) {
  const candidates = failureCandidates(error)
  // Prefer pi-ai's dedicated errorMessage and nested provider text over the
  // wrapper's generic `PI_AI_ERROR`/`pi-ai stream error` message.
  for (const candidate of candidates) try {
    if (typeof candidate.errorMessage === 'string' && candidate.errorMessage) return candidate.errorMessage
  } catch { /* ignore */ }
  const fallback = []
  for (const candidate of candidates) for (const key of ['message', 'reason']) try {
    if (typeof candidate[key] === 'string' && candidate[key]) fallback.push(candidate[key])
  } catch { /* ignore */ }
  return fallback.find(value => !/^(?:PI_AI_ERROR|pi-ai stream error)$/i.test(value)) ?? fallback[0] ?? ''
}

/** Recognize a provider error notice, not policy words quoted inside a story/card. */
export function isProviderRejectionText(value) {
  return responseRefusalCode(value) === 'CONTENT_FILTER'
}


export function assertNotModelRefusal(text) {
  const code = responseRefusalCode(text)
  if (code) throw new ModelRequestError(projectModelFailure({code}))
}

/** Gate completion at the response boundary, including gateways that return errors as text. */
export async function* checkedModelStream(stream, { cancellation } = {}) {
  let prefix = answerPrefix(), finish = '', receivedCharacters = 0
  const rejected = () => !cancellation?.cancelled && finish !== 'cancelled' && (finish === 'content_filter' ? 'CONTENT_FILTER' : responseRefusalCode(prefix.text))
  try {
    for await (const chunk of stream) {
      if(chunk.requestReset){prefix=answerPrefix();finish='';receivedCharacters=0}
      receivedCharacters += typeof chunk.text === 'string' ? chunk.text.length : 0
      prefix.push(chunk.text)
      if (chunk.finish_reason) finish = chunk.finish_reason
      yield chunk
    }
  } catch (error) {
    // A gateway can emit its policy notice and then tear down the stream.
    // Its explicit notice is more specific than the resulting socket error.
    if (rejected()) throw new ModelRequestError(projectModelFailure({ code: rejected() }))
    const diagnostic = projectStreamFailure(error, {receivedCharacters})
    if (diagnostic.code === 'STREAM_INTERRUPTED') throw Object.assign(new ModelRequestError(diagnostic),{streamDiagnostics:error?.streamDiagnostics})
    throw error
  }
  if (rejected()) throw new ModelRequestError(projectModelFailure({ code: rejected() }))
}

/** Separate initial connection failures from failures after visible model output. */
export function projectStreamFailure(error, {source, receivedCharacters = 0} = {}) {
  const diagnostic = projectModelFailure(error, {source})
  if (!Number.isSafeInteger(receivedCharacters) || receivedCharacters <= 0) return diagnostic
  diagnostic.receivedCharacters??=receivedCharacters
  if(diagnostic.code==='PI_AI_ERROR')diagnostic.reason=`模型调用在生成途中以未分类错误结束，当前响应未完整结束；已接收 ${receivedCharacters.toLocaleString('zh-CN')} 字符，片段已保留。不能仅凭此代码确定提供方、网络或适配器责任。（PI_AI_ERROR）`
  if(diagnostic.code!=='TRANSPORT')return diagnostic
  return {...diagnostic,code:'STREAM_INTERRUPTED',sourceCode:'TRANSPORT',receivedCharacters,
    reason:`${reasons.STREAM_INTERRUPTED}（已接收 ${receivedCharacters.toLocaleString('zh-CN')} 字符）${diagnostic.transportCause ? `（${diagnostic.transportCause}）` : ''}${diagnostic.providerStopReason?`（提供方结束原因：${diagnostic.providerStopReason}）`:''}`}
}

const transportCodes = new Set(['ECONNRESET','ECONNREFUSED','ECONNABORTED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','EPIPE','UND_ERR_SOCKET','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT'])
export function safeTransportCause(error) {
  const seen = new Set()
  for (let current = error, depth = 0; current && depth < 6 && !seen.has(current); depth++, current = current.cause) {
    seen.add(current)
    if (transportCodes.has(current.code)) return current.code
  }
}

/** Only allowlisted codes and numeric HTTP status leave the provider boundary. */
export function projectModelFailure(error, { source } = {}) {
  if (error instanceof ModelRequestError) return { ...error.diagnostic }
  const candidates = failureCandidates(error)
  const message = failureText(error)
  // Host LlmError stores serializable HTTP facts on failure, not on the Error itself.
  const carried = candidates.find(candidate => candidate !== error && (candidate?.code === error?.code || candidate?.message === message))
  const status = error?.httpStatus ?? error?.status ?? carried?.status
    ?? candidates.find(candidate => Number.isInteger(candidate?.status))?.status
    ?? Number(/^ADAPTER_HTTP_ERROR: status=(\d{3})$/.exec(message)?.[1])
  let explicitCode = candidates.map(candidate => candidate?.code).map(value => {
    if (typeof value !== 'string') return undefined
    return Object.hasOwn(reasons, value) ? value : providerCodeAliases[value]
  }).find(Boolean)
  let code = explicitCode ?? (Object.hasOwn(reasons, message) ? message : '')
  const providerStopReason=(!code||code==='PI_AI_ERROR')?(sdkStopReason(message)??sdkStopReason(carried?.message)):undefined
  if(providerStopReason)code=providerStopCodes[providerStopReason]
  if(code==='PI_AI_ERROR'&&message==='Response incomplete without a provider reason')code='SESSION_API_INCOMPLETE_RESPONSE'
  // PI_AI_ERROR is the adapter's fallback, not a diagnosis.  Reclassify it
  // from the flattened provider wording while retaining explicit Host codes.
  if (code === 'PI_AI_ERROR' || !code) code = classifyPiAiMessage(message) ?? code
  if (error?.name === 'TimeoutError') code = 'TIMEOUT'
  if (message.startsWith('ADAPTER_TRANSPORT_ERROR:')&&!code) code = 'TRANSPORT'
  if (['content_filter','SAFETY','PROHIBITED_CONTENT','BLOCKED_REASON_SAFETY'].includes(error?.code)
    || isProviderRejectionText(message) || isProviderRejectionText(carried?.message)) code = 'CONTENT_FILTER'
  else if (responseRefusalCode(message) || responseRefusalCode(carried?.message)) code = responseRefusalCode(message) || responseRefusalCode(carried?.message)
  const transportCause = ['TRANSPORT','STREAM_CLOSED','TIMEOUT'].includes(code) ? safeTransportCause(error) : undefined
  const details = {...(transportCause?{transportCause}:{}),...(providerStopReason?{providerStopReason}:{})}
  const reasonText=()=>`${reasons[code]}${providerStopReason?`（提供方结束原因：${providerStopReason}）`:''}`
  if (Number.isInteger(status) && status >= 400 && status <= 599) {
    const httpCode = status === 401 ? 'AUTH' : status === 403 ? 'PERMISSION' : status === 404 ? 'NOT_FOUND' : status===408?'TIMEOUT':status===425?'SERVER'
      : status === 429 ? 'RATE_LIMIT' : status >= 500 ? 'SERVER' : 'BAD_REQUEST'
    // Keep specific Host causes (quota, context overflow, unsupported options),
    // while HTTP status refines generic transport/protocol categories.
    if (!code || status<500&&['TIMEOUT','TRANSPORT','STREAM_CLOSED','STREAM_INTERRUPTED'].includes(code) || ['AUTH','PERMISSION','BAD_REQUEST','INVALID_REQUEST','PI_AI_ERROR','NOT_FOUND','RATE_LIMIT','SERVER'].includes(code)) code = httpCode
    return { code, ...details, httpStatus: status, reason: `${reasonText()}（HTTP ${status}）` }
  }
  if (code) return { code, ...details, reason: `${reasonText()}（${code}）` }
  code = source === 'session' ? 'SESSION_API_GENERATION_FAILED' : 'MODEL_REQUEST_FAILED'
  return { code, reason: source === 'session'
    ? `会话 API 生成失败，请检查宿主的提供方、模型与凭据设置。（${code}）`
    : `模型请求失败，提供方未返回可识别的错误代码，请检查连接。（${code}）` }
}

export class ModelRequestError extends Error {
  constructor(diagnostic) {
    super(diagnostic.reason)
    this.name = 'ModelRequestError'
    this.code = diagnostic.code
    this.errorId=diagnostic.errorId;this.requestId=diagnostic.requestId;this.reconnects=diagnostic.reconnects;this.retryExhausted=diagnostic.retryExhausted;this.retryTerminal=diagnostic.retryTerminal;this.attemptUsages=diagnostic.attemptUsages
    if (diagnostic.httpStatus !== undefined) this.httpStatus = diagnostic.httpStatus
    this.diagnostic = Object.freeze({ ...diagnostic })
  }
}
