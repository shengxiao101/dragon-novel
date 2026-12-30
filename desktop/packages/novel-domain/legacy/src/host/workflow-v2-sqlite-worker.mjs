import { parentPort, workerData } from 'node:worker_threads'
import { createWorkflowSqliteRepository } from './workflow-v2-sqlite.js'

const repository = createWorkflowSqliteRepository(workerData.root)
parentPort.on('message', message => {
  const { id, method, args = [] } = message
  try {
    if (method === 'close') {
      repository.close()
      parentPort.postMessage({id,ok:true,value:null})
      parentPort.close()
      return
    }
    if (!['read','write'].includes(method)) throw Object.assign(Error('Unsupported SQLite worker method'),{code:'SQLITE_WORKER_METHOD_INVALID'})
    const value = repository[method](...args)
    parentPort.postMessage({ id, ok: true, value })
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: { name: error.name, message: error.message, code: error.code } })
  }
})
parentPort.on('close', () => repository.close())
