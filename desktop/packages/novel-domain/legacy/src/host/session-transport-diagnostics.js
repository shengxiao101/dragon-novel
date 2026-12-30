/** Capture safe socket codes before the Host flattens adapter errors into finish events. */
import {AsyncLocalStorage} from 'node:async_hooks'
import {channel} from 'node:diagnostics_channel'
import {safeTransportCause} from '../runtime/model-failure.js'

const scopes = new AsyncLocalStorage()
const requestStarts = channel('undici:request:create')
const requestErrors = channel('undici:request:error')
const responseHeaders = channel('undici:request:headers')
const owners = new WeakMap()
let listeners = 0
function started({request} = {}) {
  const scope = scopes.getStore()
  if (scope && request && typeof request === 'object') owners.set(request,scope)
}
function observe({error,request} = {}) {
  const scope = request && typeof request === 'object' ? owners.get(request) : scopes.getStore()
  if (!scope) return
  try {
    const code = safeTransportCause(error)
    if (code) {scope.transportCause = code;scope.transportErrorAt=Date.now()}
  } catch { /* Diagnostics must never replace the request's own outcome. */ }
  finally {if (request && typeof request === 'object') owners.delete(request)}
}

function headers({request,response}={}) {
  const scope=request&&typeof request==='object'?owners.get(request):undefined
  if(!scope)return
  try{
    if(Number.isInteger(response?.statusCode)&&response.statusCode>=100&&response.statusCode<=599){scope.httpStatus=response.statusCode;scope.responseHeadersAt=Date.now()}
    const entries=response?.headers
    if(!Array.isArray(entries))return
    for(let i=0;i+1<entries.length;i+=2){
      const name=String(entries[i]).toLowerCase()
      if(!['x-request-id','request-id','x-amzn-requestid'].includes(name))continue
      const value=String(entries[i+1])
      if(/^[A-Za-z0-9_.:-]{1,128}$/.test(value)&&!/(?:^sk-|bearer|api[_-]?key|password|secret)/i.test(value)){scope.providerRequestId=value;break}
    }
  }catch{/* Observe only safe response metadata, never all headers or response data. */}
}

/** Only this iterator's async work owns a scope; no URL, headers, body or key is retained. */
export async function* traceSessionTransport(stream, trace) {
  const iterator = stream[Symbol.asyncIterator]()
  if (listeners++ === 0) {requestStarts.subscribe(started); requestErrors.subscribe(observe);responseHeaders.subscribe(headers)}
  let done = false, failed = false
  try {
    while (true) {
      const next = await scopes.run(trace, () => iterator.next())
      if (next.done) {done = true; return}
      yield next.value
    }
  } catch (error) {
    failed = true
    throw error
  } finally {
    try {
      if (!done && iterator.return) try {await scopes.run(trace, () => iterator.return())} catch (error) {if (!failed) throw error}
    } finally {
      if (--listeners === 0) {requestStarts.unsubscribe(started); requestErrors.unsubscribe(observe);responseHeaders.unsubscribe(headers)}
    }
  }
}
