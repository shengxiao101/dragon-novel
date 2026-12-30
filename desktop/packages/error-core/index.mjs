/** Stable wire facts only: no UI, workflow, host or transport dependencies. */
const cancellationCodes=new Set(['CANCELLED','GENERATION_CANCELLED','CONNECTION_TEST_CANCELLED','ABORT_ERR','AbortError'])
const failureCodes=new Set(['TIMEOUT','TRANSPORT','STREAM_INTERRUPTED','STREAM_CLOSED','SERVER','RATE_LIMIT'])
export function isCancellation(value){
  const source=value?.diagnostic??value
  if(failureCodes.has(source?.code)||failureCodes.has(value?.code)||value?.name==='TimeoutError')return false
  const code=source?.code??value?.code
  if(typeof code==='string'&&code!=='APP_ERROR'&&!cancellationCodes.has(code))return false
  return cancellationCodes.has(source?.code)||cancellationCodes.has(value?.code)||source?.outcome==='cancelled'||value?.name==='AbortError'||source?.name==='AbortError'
}
export function resultError(result={}){
  const error=new Error(result.reason??result.message??'操作失败')
  for(const key of ['code','diagnostic','httpStatus','reconnects','retryTerminal','retryExhausted','errorId','requestId','jobId','compilationId','streamDiagnostics','blockingItems','progress'])if(result[key]!==undefined)error[key]=result[key]
  return error
}
export const shortReasons=Object.freeze({AUTH:'API Key无效，请检查设置',PERMISSION:'没有调用该模型的权限',NOT_FOUND:'模型或API地址不存在',BAD_REQUEST:'请求参数或格式不正确',INVALID_REQUEST:'请求参数或格式不正确',QUOTA:'账户余额或额度不足',RATE_LIMIT:'服务暂时限流',SERVER:'模型服务暂时不可用',TRANSPORT:'网络连接失败',STREAM_INTERRUPTED:'模型响应中断',EMPTY_RESPONSE:'模型未返回有效内容',TIMEOUT:'模型请求超时',MODEL_NOT_CONFIGURED:'请先配置模型连接',CONNECTION_MISSING:'所选模型连接不存在',CONTEXT_WINDOW_EXCEEDED:'输入超过模型上下文上限',CONTEXT_BUDGET_EXCEEDED:'输入超过模型上下文上限',CONTENT_FILTER:'模型拒绝了本次请求',MODEL_REFUSAL:'模型拒绝了本次请求',MODEL_INPUT_MISSING:'模型表示缺少修订原文或资料',ENOSPC:'磁盘空间不足',EACCES:'没有文件访问权限',EPERM:'文件被占用或没有访问权限',ENOENT:'文件或目录不存在',ENGINE_EXITED:'创作引擎已退出，请重启软件',ADAPTER_INVALID_STREAM:'模型返回的响应格式不正确',ADAPTER_INVALID_RESPONSE:'模型返回的响应格式不正确',PARTIAL_COMMIT:'部分内容已保存，请查看剩余项'})
