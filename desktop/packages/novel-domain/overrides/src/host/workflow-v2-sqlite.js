import {readWorkflowJson} from './workflow-v2-json.js'
/**
 * Structured SQLite repository for workflow-v2 runtime state.
 *
 * JSON remains the compatibility format until an explicit, verified migration
 * creates `.novel-workshop/workflow-v2/storage.json`.  Once that marker exists
 * all runtime checkpoints go through this repository.  The repository keeps
 * stable query columns separate from the extensible payload so old and new
 * fields can coexist without putting the complete runtime in one SQLite cell.
 */
import { createRequire } from 'node:module'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { atomicWriteJson } from '../lib/fsx.js'
import { sha256Text } from '../lib/hashing.js'
import { canonicalJson } from '../lib/json.js'
import {resolveProjectPathWithin} from '../lib/paths.js'

const schemaVersion = 1
const relativeDir = '.novel-workshop/workflow-v2'
const dbName = 'state.sqlite'
const markerName = 'storage.json'
const backupDir = 'migration-backups'
const emptyRuntime = () => ({ revision: 0, jobs: [], prose: [], drafts: [], facts: [], transactions: [], conversations: {} })
const require = createRequire(import.meta.url)
const partial = Symbol('read-only workspace')
const storageError = (code, message) => Object.assign(Error(message), { code })
function ownerAlive(value) {
  const owner = parse(value)
  if (!Number.isInteger(owner?.pid) || owner.pid < 1) return true
  try { process.kill(owner.pid, 0); return true } catch (error) { return error.code !== 'ESRCH' }
}

function projectFile(root, relative) {
  const verdict=resolveProjectPathWithin(root,relative,'write')
  if(!verdict.ok)throw storageError(verdict.code,verdict.reason)
  return verdict.absolute
}
function paths(root) {
  // SQLite also opens its journal/shared-memory neighbours by filename.
  // Validate those entries before giving the native driver any path.
  for(const suffix of ['-wal','-shm','-journal'])projectFile(root,`${relativeDir}/${dbName}${suffix}`)
  return {dir:projectFile(root,relativeDir),db:projectFile(root,`${relativeDir}/${dbName}`),
    marker:projectFile(root,`${relativeDir}/${markerName}`),json:projectFile(root,`${relativeDir}/runtime.json`),backups:projectFile(root,`${relativeDir}/${backupDir}`)}
}

const requiredTables=['meta','content_objects','prose','drafts','facts','jobs','job_chapters','transactions','attempt_chunks','changes','aux_state']

function createSchema(db) {
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS content_objects (
      hash TEXT PRIMARY KEY, kind TEXT NOT NULL, content TEXT NOT NULL,
      byte_length INTEGER NOT NULL, created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS prose (
      id TEXT PRIMARY KEY, volume TEXT NOT NULL, chapter_number INTEGER NOT NULL,
      version TEXT NOT NULL, source_path TEXT, adopted INTEGER NOT NULL DEFAULT 0,
      content_hash TEXT REFERENCES content_objects(hash), payload TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS prose_volume_number ON prose(volume, chapter_number);
    CREATE TABLE IF NOT EXISTS drafts (
      id TEXT PRIMARY KEY, volume TEXT NOT NULL, chapter_number INTEGER NOT NULL,
      version TEXT NOT NULL, content_hash TEXT REFERENCES content_objects(hash),
      payload TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS facts (
      chapter_id TEXT PRIMARY KEY, volume TEXT NOT NULL, chapter_number INTEGER NOT NULL,
      source_hash TEXT, content_hash TEXT REFERENCES content_objects(hash),
      fields_json TEXT NOT NULL, payload TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, volume TEXT NOT NULL, phase TEXT,
      state TEXT NOT NULL, started_at TEXT, updated_at TEXT NOT NULL, payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS jobs_volume_state ON jobs(volume, state, updated_at);
    CREATE TABLE IF NOT EXISTS job_chapters (
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      chapter_number INTEGER NOT NULL, state TEXT, generated INTEGER NOT NULL DEFAULT 0,
      adopted INTEGER NOT NULL DEFAULT 0, version TEXT, payload TEXT NOT NULL,
      PRIMARY KEY(job_id, chapter_number)
    );
    CREATE INDEX IF NOT EXISTS job_chapters_state ON job_chapters(state, adopted);
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY, chapter_id TEXT, status TEXT NOT NULL, started_at TEXT,
      payload TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS transactions_chapter_status ON transactions(chapter_id, status);
    CREATE TABLE IF NOT EXISTS attempt_chunks (
      job_id TEXT NOT NULL, chapter_number INTEGER NOT NULL, attempt_id TEXT NOT NULL,
      sequence INTEGER NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL,
      byte_length INTEGER NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(job_id, chapter_number, attempt_id, sequence)
    );
    CREATE TABLE IF NOT EXISTS changes (
      revision INTEGER PRIMARY KEY, id TEXT NOT NULL, kind TEXT NOT NULL,
      changed_at TEXT NOT NULL, checksum TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS aux_state (
      name TEXT PRIMARY KEY, payload TEXT NOT NULL, updated_at TEXT NOT NULL
    );
  `)
  db.prepare('INSERT OR IGNORE INTO meta(key,value) VALUES(?,?)').run('schema_version', String(schemaVersion))
}

function json(value) { return JSON.stringify(value ?? null) }
function parse(value, fallback = null) { try { return value == null ? fallback : JSON.parse(value) } catch { return fallback } }
function persisted(value, fallback = null) {
  if (value == null) return fallback
  try { return JSON.parse(value) } catch { throw storageError('SQLITE_PAYLOAD_INVALID','数据库记录损坏，已停止读取；请保留原库并恢复备份') }
}
function persistedObject(value, fallback) {
  const parsed=persisted(value,fallback)
  if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw storageError('SQLITE_PAYLOAD_INVALID','数据库记录结构损坏，已停止读取；请保留原库并恢复备份')
  return parsed
}
function persistedRow(row, property='id', column=property) {
  const value=persistedObject(row.payload)
  if(typeof value[property]!=='string'||!value[property]||value[property]!==row[column])throw storageError('SQLITE_PAYLOAD_INVALID','数据库记录身份不一致，已停止读取；请保留原库并恢复备份')
  return value
}
function contentHash(text) { return sha256Text(String(text ?? '')) }
function putContent(db, text, kind) {
  if (typeof text !== 'string') return null
  // JSON preserves lone UTF-16 surrogates too. Raw UTF-8 hashing/SQLite TEXT
  // replaces them and can silently merge two different received responses.
  const encoded = json(text), hash = sha256Text(`json-utf16-v1\u0000${encoded}`)
  db.prepare('INSERT OR IGNORE INTO content_objects(hash,kind,content,byte_length,created_at) VALUES(?,?,?,?,?)')
    .run(hash, `json-utf16-v1:${kind}`, encoded, Buffer.byteLength(encoded), new Date().toISOString())
  return hash
}

function chapterNumber(value) { return Number.isInteger(value) ? value : Number(value ?? 0) }
function runtimeRevision(value,required=false) {
  if(value===undefined&&!required)return 0
  const revision=Number(value)
  if(typeof value!=='string'||!/^\d+$/.test(value)||!Number.isSafeInteger(revision)||revision<0)throw storageError('SQLITE_DATABASE_INVALID','数据库版本元数据损坏，已停止读写；请保留原库并恢复备份')
  return revision
}

export function createWorkflowSqliteRepository(root) {
  const p = paths(root)
  const marker = sqliteStorageMarker(root)
  if (marker?.backend === 'sqlite' && !existsSync(p.db)) throw storageError('SQLITE_DATABASE_MISSING', '已迁移作品的数据库缺失，请恢复原库；不能创建空库')
  mkdirSync(p.dir, { recursive: true })
  let DatabaseSync
  try { ({ DatabaseSync } = require('node:sqlite')) } catch { throw storageError('SQLITE_UNAVAILABLE', '当前宿主不支持 SQLite，请使用 JSON 后端或升级宿主') }
  const db = new DatabaseSync(p.db)
  const ownerKey = `owner:${randomUUID()}`
  let maintenance = false, closed = false, observedRevision = 0
  try {
    const existing = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='meta'").get()
    if (existing) {
      const version = Number(db.prepare('SELECT value FROM meta WHERE key=?').get('schema_version')?.value)
      if (version !== schemaVersion) throw storageError('SQLITE_SCHEMA_UNSUPPORTED', '数据库版本不受当前插件支持，请保留原库并使用相应版本')
      const tables=new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row=>row.name))
      if(requiredTables.some(name=>!tables.has(name)))throw storageError('SQLITE_DATABASE_INVALID','数据库表结构不完整，已停止打开；请保留原库并恢复备份')
      if(marker?.backend==='sqlite'){
        const metadata=new Map(db.prepare("SELECT key,value FROM meta WHERE key IN ('revision','runtime_extra','conversations')").all().map(row=>[row.key,row.value]))
        runtimeRevision(metadata.get('revision'),true)
        if(['runtime_extra','conversations'].some(key=>!metadata.has(key)))throw storageError('SQLITE_DATABASE_INVALID','数据库运行状态元数据不完整，已停止打开；请保留原库并恢复备份')
      }
    } else if (marker?.backend === 'sqlite') throw storageError('SQLITE_DATABASE_INVALID', '已迁移作品的数据库结构损坏，请恢复原库')
    createSchema(db)
    observedRevision = runtimeRevision(db.prepare('SELECT value FROM meta WHERE key=?').get('revision')?.value,marker?.backend==='sqlite')
    db.exec('BEGIN IMMEDIATE')
    const lock = db.prepare('SELECT value FROM meta WHERE key=?').get('maintenance_owner')
    if (lock && ownerAlive(lock.value)) throw storageError('SQLITE_MAINTENANCE_BUSY', '作品正在迁移或降级，请等待维护结束后重新打开')
    if (lock) db.prepare('DELETE FROM meta WHERE key=?').run('maintenance_owner')
    db.prepare('INSERT INTO meta(key,value) VALUES(?,?)').run(ownerKey, json({pid:process.pid,token:ownerKey,openedAt:new Date().toISOString()}))
    db.exec('COMMIT')
  } catch (error) { try { db.exec('ROLLBACK') } catch {} db.close(); throw error }

  // Only retain small fields used by the desktop task list. Never retain
  // response bodies, candidate cards or frozen prompt snapshots here.
  let jobIndex
  function summarizeJob(job) {
    const { id, kind, volume, phase, state, chapters, candidates } = job
    const endpoints = chapters.length ? [{number:chapters[0].number},{number:chapters.at(-1).number}] : []
    return { id, kind, volume, phase, state, source:!!job.source, reason:String(job.reason??'').slice(0,600),
      chapters:endpoints, pendingCandidateCount:(candidates?.cards??[]).filter(c=>!c.adoptedId&&!c.discarded).length }
  }
  function loadJobs(state, selectJob) {
    // Check both other connections and writes on this connection, inside
    // the same transaction as the selected job and the chapter records.
    const version = selectJob && db.prepare('PRAGMA data_version').get().data_version
    const changes = selectJob && db.prepare('SELECT total_changes() AS n').get().n
    if (selectJob && jobIndex?.revision===state.revision && jobIndex.version===version &&
        jobIndex.changes===changes && !Object.keys(state.preparationImpacts??{}).length) {
      const rows = structuredClone(jobIndex.rows)
      const selected = selectJob(rows)
      if (selected !== null) {
        if (selected) {
          const original = persistedRow(db.prepare('SELECT id,payload FROM jobs WHERE id=?').get(selected.id))
          original.chapters = db.prepare('SELECT chapter_number,payload FROM job_chapters WHERE job_id=? ORDER BY chapter_number')
            .all(selected.id).map(readChapterRow)
          rows[rows.indexOf(selected)] = original
        }
        state.jobs = rows
        state[partial] = true
        return
      }
    }
    const chaptersByJob = new Map()
    for (const row of db.prepare('SELECT job_id,chapter_number,payload FROM job_chapters ORDER BY job_id,chapter_number').iterate()) {
      if (!chaptersByJob.has(row.job_id)) chaptersByJob.set(row.job_id, [])
      chaptersByJob.get(row.job_id).push(readChapterRow(row))
    }
    for (const row of db.prepare('SELECT id,payload FROM jobs ORDER BY rowid').iterate()) {
      const job = persistedRow(row)
      job.chapters = chaptersByJob.get(job.id) ?? []
      state.jobs.push(job)
    }
    if (selectJob) jobIndex = state.jobs.length<=4096 ? {version,changes,revision:state.revision,rows:state.jobs.map(summarizeJob)} : undefined
  }
  function readChapterRow(row) {
    const chapter = persistedObject(row.payload)
    if(chapterNumber(chapter.number)!==row.chapter_number)throw storageError('SQLITE_PAYLOAD_INVALID','数据库章节编号不一致，已停止读取')
    return chapter
  }

  function read({selectJob}={}) {
    paths(root)
    db.exec('BEGIN')
    try {
    const state = { ...emptyRuntime(), ...persistedObject(db.prepare('SELECT value FROM meta WHERE key=?').get('runtime_extra')?.value, {}) }
    const revision = db.prepare('SELECT value FROM meta WHERE key=?').get('revision')?.value
    state.revision = runtimeRevision(revision,marker?.backend==='sqlite')
    loadJobs(state, selectJob)
    const readRows = (table,property='id',column=property) => db.prepare(`SELECT ${column},payload FROM ${table}`).all().map(row=>persistedRow(row,property,column))
    state.prose = readRows('prose'); state.drafts = readRows('drafts'); state.facts = readRows('facts','chapterId','chapter_id')
    state.transactions = readRows('transactions')
    state.conversations = persistedObject(db.prepare('SELECT value FROM meta WHERE key=?').get('conversations')?.value, {})
    db.exec('COMMIT')
    observedRevision = state.revision
    return state
    } catch (error) { try { db.exec('ROLLBACK') } catch {} throw error }
  }

  // A chapter click must not register a second database owner or invalidate
  // the workspace job index. Share the project's existing connection.
  function readProseRange({volume,start,end,includeDrafts=false}) {
    paths(root)
    const items=new Map()
    db.exec('BEGIN')
    try {
      const where=volume==null?'':'volume=? AND '
      const args=volume==null?[start,end]:[volume,start,end]
      for(const table of includeDrafts?['prose','drafts']:['prose']){
        const rows=db.prepare(`SELECT id,volume,chapter_number,payload FROM ${table}
          WHERE ${where}chapter_number BETWEEN ? AND ? ORDER BY volume,chapter_number`)
        for(const row of rows.iterate(...args)){
          const item=persistedRow(row)
          if(item.volume!==row.volume||item.number!==row.chapter_number||typeof item.text!=='string')
            throw storageError('SQLITE_PAYLOAD_INVALID','正文记录损坏，请先恢复作品')
          if(includeDrafts||item.adopted===true)items.set(`${item.volume}:${item.number}`,item)
        }
      }
      db.exec('COMMIT')
      return [...items.values()]
    } catch(error){try{db.exec('ROLLBACK')}catch{}throw error}
  }

  // Dormant books only need a shelf summary. A running job needs full
  // recovery, so leave it to the normal snapshot reader.
  function readShelfProgress(accept) {
    paths(root)
    db.exec('BEGIN')
    try {
      if (db.prepare("SELECT 1 FROM jobs WHERE state='running' LIMIT 1").get()) return null
      const progress = []
      const rows = db.prepare('SELECT id,volume,chapter_number,payload FROM prose WHERE adopted=1 ORDER BY updated_at DESC,volume DESC,chapter_number DESC')
      for (const row of rows.iterate()) {
        const item = persistedRow(row)
        if (!item.adopted || item.volume !== row.volume || chapterNumber(item.number) !== row.chapter_number)
          throw storageError('SQLITE_PAYLOAD_INVALID','数据库正文索引与内容不一致，已停止读取')
        if (accept(item)) progress.push({volume:item.volume,number:item.number,version:item.version})
      }
      return progress
    } finally { db.exec('ROLLBACK') }
  }

  function recordRevision(revision, now, counts) {
    db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run('revision', String(revision))
    const checksum = sha256Text(json({revision, ...counts}))
    db.prepare('INSERT OR REPLACE INTO changes(revision,id,kind,changed_at,checksum) VALUES(?,?,?,?,?)').run(revision, randomUUID(), 'runtime-checkpoint', now, checksum)
  }

  // Between the start and end checkpoints only the active chapter changes.
  // If a different commit intervened, let the caller reload the snapshot.
  function writeChapterProgress(jobId, chapter, expectedRevision) {
    paths(root)
    db.exec('BEGIN IMMEDIATE')
    try {
      const current = runtimeRevision(db.prepare("SELECT value FROM meta WHERE key='revision'").get()?.value, true)
      if (current !== expectedRevision || current !== observedRevision) {
        db.exec('ROLLBACK')
        return null
      }
      const revision = current + 1
      if (!Number.isSafeInteger(revision)) throw storageError('SQLITE_REVISION_INVALID','运行状态版本无效，已停止保存')
      const result = db.prepare(`UPDATE job_chapters SET state=?,generated=?,adopted=?,version=?,payload=?
        WHERE job_id=? AND chapter_number=? AND EXISTS
        (SELECT 1 FROM jobs WHERE id=? AND kind='prose' AND state='running')`)
        .run(chapter.state ?? null, chapter.generated ? 1 : 0, chapter.adopted ? 1 : 0,
          chapter.version ?? null, json(chapter), jobId, chapterNumber(chapter.number), jobId)
      if (result.changes !== 1) throw storageError('SQLITE_REVISION_CONFLICT','正文任务已变化，无法保存片段')
      const counts = db.prepare(`SELECT (SELECT count(*) FROM jobs) AS jobs,
        (SELECT count(*) FROM prose) AS prose, (SELECT count(*) FROM transactions) AS transactions`).get()
      recordRevision(revision, new Date().toISOString(), counts)
      db.exec('COMMIT')
      observedRevision = revision
      return revision
    } catch (error) { try { db.exec('ROLLBACK') } catch {} throw error }
  }

  function write(state, {importSnapshot=false}={}) {
    if (state[partial]) throw storageError('SQLITE_PARTIAL_STATE','不能用工作区摘要覆盖完整任务')
    paths(root)
    const now = new Date().toISOString()
    const revision = Number(state.revision ?? 0)
    if(!Number.isSafeInteger(revision)||revision<0)throw storageError('SQLITE_REVISION_INVALID','运行状态版本无效，已停止保存')
    // Only the exclusive JSON migration may preserve an imported revision.
    // Ordinary checkpoints must advance exactly from their own base revision,
    // not from the connection's most recent unrelated polling read.
    if(importSnapshot&&(!maintenance||marker?.backend==='sqlite'))throw storageError('SQLITE_MAINTENANCE_BUSY','只有独占迁移可以导入运行状态快照')
    db.exec('BEGIN IMMEDIATE')
    try {
      const currentRevision = runtimeRevision(db.prepare('SELECT value FROM meta WHERE key=?').get('revision')?.value,marker?.backend==='sqlite')
      if (currentRevision !== observedRevision||!importSnapshot&&revision!==currentRevision+1) throw storageError('SQLITE_REVISION_CONFLICT', '作品状态已被其他连接更新，请重新读取后再保存')
      const insertContent = (text, kind) => putContent(db, typeof text === 'string' ? text : null, kind)
      const sync = (items, table, keySpec, insertSql, values) => {
        const key = typeof keySpec === 'string' ? keySpec : keySpec.column, getKey = typeof keySpec === 'string' ? item => item[key] : keySpec.get
        const seen = new Set(), existingRows = db.prepare(`SELECT ${key},payload FROM ${table}`), existingById = db.prepare(`SELECT ${key},payload FROM ${table} WHERE ${key}=?`), upsert = db.prepare(insertSql), remove = db.prepare(`DELETE FROM ${table} WHERE ${key}=?`)
        for (const item of items) {
          const id = getKey(item); if (!id) continue; seen.add(id)
          const payload = json(item), old = existingById.get(id)
          if (!old || old.payload !== payload) upsert.run(...values(item, payload))
        }
        for (const row of existingRows.all()) if (!seen.has(row[key])) remove.run(row[key])
      }
      sync(state.prose ?? [], 'prose', 'id', 'INSERT INTO prose(id,volume,chapter_number,version,source_path,adopted,content_hash,payload,updated_at) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET volume=excluded.volume,chapter_number=excluded.chapter_number,version=excluded.version,source_path=excluded.source_path,adopted=excluded.adopted,content_hash=excluded.content_hash,payload=excluded.payload,updated_at=excluded.updated_at', item => [item.id, item.volume ?? '', chapterNumber(item.number), item.version ?? contentHash(item.text), item.sourcePath ?? null, item.adopted ? 1 : 0, insertContent(item.text, 'prose'), json(item), now])
      sync(state.drafts ?? [], 'drafts', 'id', 'INSERT INTO drafts(id,volume,chapter_number,version,content_hash,payload,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET volume=excluded.volume,chapter_number=excluded.chapter_number,version=excluded.version,content_hash=excluded.content_hash,payload=excluded.payload,updated_at=excluded.updated_at', item => [item.id, item.volume ?? '', chapterNumber(item.number), item.version ?? contentHash(item.text), insertContent(item.text, 'draft'), json(item), now])
      sync(state.facts ?? [], 'facts', { column: 'chapter_id', get: item => item.chapterId }, 'INSERT INTO facts(chapter_id,volume,chapter_number,source_hash,content_hash,fields_json,payload,updated_at) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(chapter_id) DO UPDATE SET volume=excluded.volume,chapter_number=excluded.chapter_number,source_hash=excluded.source_hash,content_hash=excluded.content_hash,fields_json=excluded.fields_json,payload=excluded.payload,updated_at=excluded.updated_at', item => [item.chapterId, item.volume ?? '', chapterNumber(item.number), item.sourceHash ?? null, insertContent(item.text, 'fact'), json(item.fields ?? []), json(item), now])
      // Retain unchanged rows (and their timestamps) instead of rewriting the
      // entire job history to WAL for every streaming checkpoint.
      const jobInsert = db.prepare('INSERT INTO jobs(id,kind,volume,phase,state,started_at,updated_at,payload) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,volume=excluded.volume,phase=excluded.phase,state=excluded.state,started_at=excluded.started_at,updated_at=excluded.updated_at,payload=excluded.payload WHERE jobs.payload<>excluded.payload')
      const chapterInsert = db.prepare('INSERT INTO job_chapters(job_id,chapter_number,state,generated,adopted,version,payload) VALUES(?,?,?,?,?,?,?) ON CONFLICT(job_id,chapter_number) DO UPDATE SET state=excluded.state,generated=excluded.generated,adopted=excluded.adopted,version=excluded.version,payload=excluded.payload WHERE job_chapters.payload<>excluded.payload')
      const currentJobs = new Set((state.jobs ?? []).map(job => job.id)), currentChapters = new Set()
      for (const job of state.jobs ?? []) {
        const chapters = job.chapters ?? []
        const { chapters: ignored, ...jobPayload } = job
        void ignored
        jobInsert.run(job.id, job.kind ?? '', job.volume ?? '', job.phase ?? null, job.state ?? '', job.startedAt ?? null, now, json(jobPayload))
        for (const chapter of chapters) { currentChapters.add(`${job.id}\u0000${chapterNumber(chapter.number)}`); chapterInsert.run(job.id, chapterNumber(chapter.number), chapter.state ?? null, chapter.generated ? 1 : 0, chapter.adopted ? 1 : 0, chapter.version ?? null, json(chapter)) }
      }
      for (const row of db.prepare('SELECT id FROM jobs').all()) if (!currentJobs.has(row.id)) db.prepare('DELETE FROM jobs WHERE id=?').run(row.id)
      for (const row of db.prepare('SELECT job_id,chapter_number FROM job_chapters').all()) if (!currentChapters.has(`${row.job_id}\u0000${row.chapter_number}`)) db.prepare('DELETE FROM job_chapters WHERE job_id=? AND chapter_number=?').run(row.job_id, row.chapter_number)
      const txInsert = db.prepare('INSERT INTO transactions(id,chapter_id,status,started_at,payload,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET chapter_id=excluded.chapter_id,status=excluded.status,started_at=excluded.started_at,payload=excluded.payload,updated_at=excluded.updated_at WHERE transactions.payload<>excluded.payload')
      const currentTransactions = new Set()
      for (const tx of state.transactions ?? []) { currentTransactions.add(tx.id); txInsert.run(tx.id, tx.chapterId ?? null, tx.status ?? '', tx.startedAt ?? null, json(tx), now) }
      for (const row of db.prepare('SELECT id FROM transactions').all()) if (!currentTransactions.has(row.id)) db.prepare('DELETE FROM transactions WHERE id=?').run(row.id)
      db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run('conversations', json(state.conversations ?? {}))
      const known = new Set(['revision', 'jobs', 'prose', 'drafts', 'facts', 'transactions', 'conversations'])
      const extra = Object.fromEntries(Object.entries(state).filter(([key]) => !known.has(key)))
      db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run('runtime_extra', json(extra))
      recordRevision(revision, now, { jobs: (state.jobs ?? []).length, prose: (state.prose ?? []).length, transactions: (state.transactions ?? []).length })
      db.exec('COMMIT')
      observedRevision = revision
    } catch (error) { try { db.exec('ROLLBACK') } catch {} throw error }
  }

  // Auxiliary workflow runtimes (character lifecycle and unit-memory jobs)
  // share the same per-project database.  They are kept as named documents
  // because their schemas evolve independently from the chapter projection;
  // unlike the old JSON sidecars they are still committed under the same
  // SQLite journal and have no second authoritative write path.
  const auxObserved = new Map()
  const auxSnapshots = new WeakMap()
  function readAux(name, fallback = null) {
    paths(root)
    const row = db.prepare('SELECT payload FROM aux_state WHERE name=?').get(String(name))
    auxObserved.set(String(name), row?.payload ?? null)
    const value=row ? (['character-runtime','unit-memory-jobs'].includes(String(name))?persistedObject(row.payload):persisted(row.payload, fallback)) : fallback
    if(value&&typeof value==='object')auxSnapshots.set(value,{name:String(name),payload:row?.payload??null})
    return value
  }
  function writeAux(name, value) {
    paths(root)
    const now = new Date().toISOString()
    db.exec('BEGIN IMMEDIATE')
    try {
    const current = db.prepare('SELECT payload FROM aux_state WHERE name=?').get(String(name))?.payload ?? null
    const snapshot=value&&typeof value==='object'?auxSnapshots.get(value):null
    if(snapshot&&snapshot.name!==String(name))throw storageError('SQLITE_REVISION_CONFLICT','运行状态快照不属于当前资料，请重新读取')
    const expected=snapshot?snapshot.payload:auxObserved.get(String(name))
    if ((snapshot||auxObserved.has(String(name))) && expected !== current) throw storageError('SQLITE_REVISION_CONFLICT', '人物或记忆状态已被其他连接更新，请重新读取')
    const payload=json(value)
    db.prepare('INSERT INTO aux_state(name,payload,updated_at) VALUES(?,?,?) ON CONFLICT(name) DO UPDATE SET payload=excluded.payload,updated_at=excluded.updated_at')
      .run(String(name), payload, now)
    db.exec('COMMIT')
    auxObserved.set(String(name), payload)
    if(value&&typeof value==='object')auxSnapshots.set(value,{name:String(name),payload})
    } catch (error) { try { db.exec('ROLLBACK') } catch {} throw error }
  }

  function beginMaintenance() {
    paths(root)
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of db.prepare("SELECT key,value FROM meta WHERE key LIKE 'owner:%'").all()) {
        if (row.key === ownerKey) continue
        if (ownerAlive(row.value)) throw storageError('SQLITE_MAINTENANCE_BUSY', '作品仍被其他连接或 Worker 打开，请关闭作品后再迁移或降级')
        db.prepare('DELETE FROM meta WHERE key=?').run(row.key)
      }
      db.prepare('INSERT OR REPLACE INTO meta(key,value) VALUES(?,?)').run('maintenance_owner', json({pid:process.pid,token:ownerKey}))
      db.exec('COMMIT');maintenance=true
    } catch (error) { try { db.exec('ROLLBACK') } catch {} throw error }
  }
  function close() {
    if (closed) return
    try {
      db.prepare('DELETE FROM meta WHERE key=?').run(ownerKey)
      if (maintenance) db.prepare('DELETE FROM meta WHERE key=?').run('maintenance_owner')
    } finally { closed=true;db.close() }
  }
  return { paths: p, read, write, readProseRange, readShelfProgress, writeChapterProgress, readAux, writeAux, beginMaintenance, close, db, schemaVersion }
}

export function sqliteStorageMarker(root) {
  const marker = projectFile(root,`${relativeDir}/${markerName}`)
  if (!existsSync(marker)) return null
  let value
  try { value = JSON.parse(readFileSync(marker, 'utf8')) } catch { throw storageError('SQLITE_MARKER_INVALID', '存储标记损坏，已停止写入，请恢复标记和数据库') }
  if (!value || !['sqlite', 'json'].includes(value.backend) || value.schemaVersion !== schemaVersion) throw storageError('SQLITE_SCHEMA_UNSUPPORTED', '存储后端或版本不受支持，已停止写入')
  return value
}

export function sqliteStorageEnabled(root) {
  const marker = sqliteStorageMarker(root)
  if (!marker && existsSync(projectFile(root,`${relativeDir}/${dbName}`))) throw storageError('SQLITE_RECOVERY_REQUIRED', '发现未完成发布的数据库，已停止旧 JSON 写入，请先恢复迁移')
  return marker?.backend === 'sqlite' && marker?.schemaVersion === schemaVersion
}

/**
 * Verify, back up, and atomically enable SQLite for one project.  The JSON
 * runtime is retained as a rollback source; the marker is written last.
 */
export function migrateRuntimeToSqlite(root, { force = false } = {}) {
  const p = paths(root)
  mkdirSync(p.dir, { recursive: true })
  // Never reimport an obsolete JSON backup over a live migrated database.
  const orphan=!sqliteStorageMarker(root)&&existsSync(p.db)
  if (!(orphan&&force)&&sqliteStorageEnabled(root)) return { ok: true, alreadyEnabled: true, marker: sqliteStorageMarker(root), dbPath: p.db }
  const hasJson = existsSync(p.json)
  const raw = hasJson ? readFileSync(p.json, 'utf8') : JSON.stringify(emptyRuntime())
  const state = readWorkflowJson(root,emptyRuntime())
  const sidecars = [
    ['character-runtime', projectFile(root, '.novel-workshop/characters-v3/runtime.json'), { jobs: [], closures: {}, migrations: [], roster: {}, casts: {} }],
    ['unit-memory-jobs', projectFile(root, '.novel-workshop/workflow-v2/unit-memory-jobs.json'), { jobs: [] }]
  ].map(([name,file,fallback])=>{
    const raw=existsSync(file)?readFileSync(file,'utf8'):null
    return {name,file,raw,value:raw===null?fallback:JSON.parse(raw)}
  })
  if ([state,...sidecars.map(s=>s.value)].some(value=>(value.jobs ?? []).some(job => ['running','queued','pending'].includes(job.state))) ||
      (state.transactions ?? []).some(tx => tx.status !== 'completed') ||
      (state.externalSubmissions ?? []).some(tx => !['completed','aborted','rolled-back'].includes(tx.status))) {
    throw storageError('SQLITE_MIGRATION_BUSY', '作品仍有执行中任务或待恢复事务，请停止任务并完成恢复后再迁移')
  }
  mkdirSync(p.backups, { recursive: true })
  const backupName=`runtime-${new Date().toISOString().replace(/[:.]/g, '-')}.json`
  const backupPath = projectFile(root,`${relativeDir}/${backupDir}/${backupName}`)
  writeFileSync(backupPath, raw + (raw.endsWith('\n') ? '' : '\n'))
  for(const sidecar of sidecars)if(sidecar.raw!==null)writeFileSync(projectFile(root,`${relativeDir}/${backupDir}/${backupName}.${sidecar.name}.json`),sidecar.raw)
  // Publish the JSON authority before the first SQLite file can appear.
  const sourceMarker={backend:'json',schemaVersion,migrationStartedAt:new Date().toISOString()}
  if(!orphan&&!sqliteStorageMarker(root))atomicWriteJson(p.marker,sourceMarker)
  const repository = createWorkflowSqliteRepository(root)
  try {
    repository.beginMaintenance()
    // Explicit recovery never discards the unpublished database, including its WAL.
    if(orphan){
      repository.db.prepare('VACUUM INTO ?').run(backupPath+'.sqlite')
      // A missing marker with no JSON source may be a complete, populated library.
      // Recover that database instead of replacing it with an empty snapshot.
      if(!hasJson&&repository.db.prepare("SELECT count(*) AS n FROM meta WHERE key IN ('revision','runtime_extra','conversations')").get().n===3){
        const restored=repository.read()
        for(const {name,value} of sidecars)if(repository.readAux(name,null)===null)repository.writeAux(name,value)
        const marker={backend:'sqlite',schemaVersion,enabledAt:new Date().toISOString(),dbPath:relativeDir+'/'+dbName,sourceRevision:restored.revision,source:'recovered-sqlite'}
        atomicWriteJson(p.marker,marker)
        return {ok:true,marker,backupPath:backupPath+'.sqlite',dbPath:p.db}
      }
      atomicWriteJson(p.marker,sourceMarker)
    }
    repository.write({ ...emptyRuntime(), ...state },{importSnapshot:true})
    for (const {name,value} of sidecars) {
      repository.writeAux(name, value)
      if(canonicalJson(repository.readAux(name))!==canonicalJson(value))throw storageError('SQLITE_MIGRATION_VERIFY_FAILED','附属运行状态迁移校验失败，已保留原件')
    }
    const roundTrip = repository.read()
    if (sha256Text(canonicalJson(roundTrip)) !== sha256Text(canonicalJson({ ...emptyRuntime(), ...state }))) {
      throw Object.assign(Error('SQLite 迁移校验失败，已保留 JSON 原件和 SQLite 临时库'), { code: 'SQLITE_MIGRATION_VERIFY_FAILED' })
    }
    if((hasJson?readFileSync(p.json,'utf8'):existsSync(p.json)?readFileSync(p.json,'utf8'):raw)!==raw ||
      sidecars.some(s=>(existsSync(s.file)?readFileSync(s.file,'utf8'):null)!==s.raw))throw storageError('SQLITE_MIGRATION_SOURCE_CHANGED','迁移期间原始运行状态已变化，已停止切换并保留原件')
    const marker = { backend: 'sqlite', schemaVersion, enabledAt: new Date().toISOString(), dbPath: `${relativeDir}/${dbName}`, jsonBackup: `${relativeDir}/${backupDir}/${backupPath.split(/[\\/]/).at(-1)}`, sourceRevision: state.revision ?? 0, source: hasJson ? 'runtime.json' : 'empty-runtime' }
    atomicWriteJson(p.marker, marker)
    return { ok: true, marker, backupPath, dbPath: p.db }
  } finally {
    repository.close()
  }
}

export function disableSqliteStorage(root) {
  const p = paths(root)
  if (!existsSync(p.marker)) { sqliteStorageEnabled(root); return { ok: true, alreadyDisabled: true } }
  const marker = sqliteStorageMarker(root)
  if (marker.backend === 'json') return { ok: true, alreadyDisabled: true }
  const repository = createWorkflowSqliteRepository(root)
  try {
  repository.beginMaintenance()
  const state = repository.read()
  const characterRuntime = repository.readAux('character-runtime', null)
  const unitMemoryJobs = repository.readAux('unit-memory-jobs', null)
  atomicWriteJson(p.json, state)
  if (characterRuntime) atomicWriteJson(projectFile(root, '.novel-workshop/characters-v3/runtime.json'), characterRuntime)
  if (unitMemoryJobs) atomicWriteJson(projectFile(root, '.novel-workshop/workflow-v2/unit-memory-jobs.json'), unitMemoryJobs)
  atomicWriteJson(p.marker, { ...marker, backend: 'json', disabledAt: new Date().toISOString(), exportedRevision: state.revision })
  return { ok: true, revision: state.revision }
  } finally {repository.close()}
}

export { schemaVersion as SQLITE_SCHEMA_VERSION }
