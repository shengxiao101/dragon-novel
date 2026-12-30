import { existsSync, readFileSync, readdirSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { atomicWriteJson } from '../lib/fsx.js'
import { writeTextAtomic } from '../runtime/serialization.js'
import { sha256Text } from '../lib/hashing.js'

const directory = '.novel-workshop/characters-v3/transactions'
export function characterTransactions(path) {
  const completed = new Set()
  const hashAt = relative => existsSync(path(relative)) ? sha256Text(readFileSync(path(relative), 'utf8')) : null
  function complete(record, journal) {
    // Validate the complete write set before any write; do not recover over author edits.
    for (const target of record.targets) {
      const hash = hashAt(target.path)
      const nextHash=target.remove?null:sha256Text(target.text)
      if (hash !== target.previousHash && hash !== nextHash) throw Error(`角色事务恢复遇到文件冲突：${target.path}；双方内容已保留`)
    }
    for (const target of record.targets) {
      if(target.remove){if(existsSync(path(target.path)))unlinkSync(path(target.path,'write'))}
      else if(hashAt(target.path)!==sha256Text(target.text))writeTextAtomic(path(target.path,'write'),target.text)
    }
    record.status = 'completed'; atomicWriteJson(path(journal, 'write'), record)
    completed.add(journal)
  }
  function recover() {
    if (!existsSync(path(directory))) return
    for (const entry of readdirSync(path(directory), { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const journal = `${directory}/${entry.name}`
      if(completed.has(journal))continue
      const record = JSON.parse(readFileSync(path(journal), 'utf8'))
      if (record.status !== 'completed') complete(record, journal)
      else completed.add(journal)
    }
  }
  function commit(targets) {
    recover()
    const journal = `${directory}/${randomUUID()}.json`
    const record = { status: 'pending', targets: targets.map(target => {
      const previousHash=hashAt(target.path)
      if(Object.hasOwn(target,'expectedHash')&&target.expectedHash!==previousHash)throw Object.assign(Error(`事务来源已变化：${target.path}；原件未覆盖`),{code:'STALE_SOURCE'})
      const {expectedHash,...write}=target;void expectedHash
      return {...write,previousHash}
    }) }
    atomicWriteJson(path(journal, 'write'), record); complete(record, journal)
  }
  return { recover, commit }
}
