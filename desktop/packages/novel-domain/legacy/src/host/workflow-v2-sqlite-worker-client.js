import { Worker } from 'node:worker_threads'
import { randomUUID } from 'node:crypto'

/** Async worker facade for maintenance, migration and background export jobs. */
export function createWorkflowSqliteWorker(root) {
  const worker = new Worker(new URL('./workflow-v2-sqlite-worker.mjs', import.meta.url), { workerData: { root } })
  const pending = new Map()
  let closed = false, closing = false, closePromise
  const fail = error => { closed = true; for (const entry of pending.values()) entry.reject(error); pending.clear() }
  worker.on('message', message => {
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    if (message.ok) entry.resolve(message.value)
    else { const error = Object.assign(Error(message.error?.message ?? 'SQLite worker failed'), message.error); entry.reject(error) }
  })
  worker.on('error', fail)
  worker.on('exit', code => fail(Object.assign(Error(`SQLite worker exited (${code})`), {code:'SQLITE_WORKER_EXITED'})))
  const call = (method, ...args) => new Promise((resolve, reject) => {
    if (closed || closing && method !== 'close') { reject(Object.assign(Error('SQLite worker closed'), {code:'SQLITE_WORKER_CLOSED'})); return }
    const id = randomUUID(); pending.set(id, { resolve, reject })
    try { worker.postMessage({ id, method, args }) } catch (error) { pending.delete(id); reject(error) }
  })
  function close() {
    if (closePromise) return closePromise
    closing=true
    closePromise=(async()=>{
      try { if(!closed)await call('close') }
      finally { fail(Object.assign(Error('SQLite worker closed'),{code:'SQLITE_WORKER_CLOSED'}));await worker.terminate() }
    })()
    return closePromise
  }
  return { read: () => call('read'), write: state => call('write', state), close }
}
