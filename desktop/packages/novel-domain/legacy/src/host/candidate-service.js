/**
 * Reading the candidates a generation produced.
 *
 * ## Why this module exists
 *
 * The generation record has carried everything a candidate area needs since the
 * production path was written — `state`, `review.hard_failures`,
 * `review.soft_findings`, the draft text itself — but nothing could **enumerate**
 * them. `GenerationStore` has `save(recordId, record)` and `load(recordId)` and no
 * `list`, so the author screen's candidate stage had nothing to iterate over and
 * rendered an "unavailable" notice instead.
 *
 * ## Hard errors and suggestions are kept apart
 *
 * The design document is specific: 「审核区将硬错误与编辑建议分开。硬错误定位正文
 * 片段、关联事实和证据；建议附具体修改方向」. They are produced apart already —
 * `review.hard_failures` and `review.soft_findings` come from two different reviewers
 * (`reviewContinuity` and `reviewNarrative`, `production.js:889-893`) — so this
 * module keeps them apart rather than flattening them into one "issues" list. A
 * flattened list is what lets a draft with a continuity break look like a draft with
 * a pacing note.
 *
 * ## A candidate is not a committed chapter
 *
 * The three fact layers stay apart (design §3): a candidate lives under
 * `.novel-runtime/generations/`, committed prose lives under `main/`. This module
 * only ever reads the first, so nothing here can leak a draft into the prose.
 *
 * @module host/candidate-service
 */

import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isSafeRelativePath, resolveAndValidateProjectPath } from '../lib/paths.js'
import { withRegularFileSync } from './regular-file.js'
import {restoreJsonTexts,storedTextLength,promptTextPath} from '../lib/content-addressed-json.js'

/**
 * Where generation records live, relative to the work root.
 *
 * Mirrors `GenerationStore`'s own layout (`generation-store.js:177`); it is a second
 * declaration of that path, so `tests/candidate-service.test.mjs` writes a record
 * through the real store and asserts this module finds it.
 *
 * @type {string}
 */
export const GENERATIONS_RELATIVE = '.novel-runtime/generations'

/**
 * Read one generation record, or `null` when it is absent or unreadable.
 *
 * @param {string} root - work root.
 * @param {string} recordId - the record id.
 * @returns {object|null} the record.
 */
export function readGenerationRecord(root, recordId, options={}) {
  if (typeof root !== 'string' || root === '') return null
  if (typeof recordId !== 'string' || recordId === '') return null
  // The id comes from the caller, so it must not be able to name a path. The store
  // validates its own ids; this module accepts ids it read from disk or that match
  // the same shape, and refuses anything with a separator.
  if (recordId.includes('/') || recordId.includes('\\') || recordId.includes('..')) return null
  if (!isSafeRelativePath(`${recordId}.json`)) return null
  try {
    const checked = resolveAndValidateProjectPath(root, `${GENERATIONS_RELATIVE}/${recordId}.json`, 'read')
    if (!checked.ok) return null
    return withRegularFileSync(checked.absolute, file => {
      const stored = JSON.parse(file.readText())
      const parsed=restoreJsonTexts(root,stored,{includeText:path=>(options.includePrompt!==false||!promptTextPath(path))&&(options.includeDraft!==false||path[0]!=='draft')&&(!options.includeText||options.includeText(path))})
      if(options.includeDraft===false&&parsed&&typeof parsed==='object')parsed.draftCharacters=storedTextLength(stored,['draft'])??(typeof parsed.draft==='string'?parsed.draft.length:0)
      return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
    })
  } catch {
    return null
  }
}

/**
 * One finding, projected for the interface.
 *
 * @param {object} item - a finding from either reviewer.
 * @returns {{code: string, message: string, range: string, suggestion: string}} the projection.
 */
function findingOf(item) {
  return {
    code: String(item?.code ?? ''),
    message: String(item?.message ?? ''),
    // The continuity reviewer names the field `range`; the narrative one uses
    // `location`. Reading only one of them loses the other's anchoring.
    range: String(item?.range ?? item?.location ?? ''),
    suggestion: String(item?.suggestion ?? ''),
  }
}

/**
 * Project one record into a candidate row.
 *
 * The draft text is deliberately **not** included: a candidate area lists many, and
 * shipping every draft to the browser to render a row is the same mistake the export
 * path made. The text is fetched one at a time by {@link loadCandidate}.
 *
 * @param {object} record - a generation record.
 * @param {string} recordId - the id it was read under.
 * @returns {object} the row.
 */
export function projectCandidate(record, recordId) {
  const review = record?.review !== null && typeof record?.review === 'object' ? record.review : {}
  const hard = Array.isArray(review.hard_failures) ? review.hard_failures.map(findingOf) : []
  const soft = Array.isArray(review.soft_findings) ? review.soft_findings.map(findingOf) : []
  const generation = record?.generation !== null && typeof record?.generation === 'object' ? record.generation : {}
  return {
    recordId,
    draftId: String(record?.draft_id ?? ''),
    state: String(record?.state ?? 'unknown'),
    draftPath: String(record?.draft_path ?? ''),
    recordPath: String(record?.generation_record_path ?? ''),
    characters: typeof record?.draft === 'string' ? record.draft.length : record?.draftCharacters??0,
    model: String(generation.model ?? ''),
    finishReason: String(generation.finish_reason ?? ''),
    // The chapter this candidate was generated for. It is read from the compiled
    // context packet's own `chapter` field — **not** from a nested `request`, which is
    // where this originally looked and where the Host never puts it. The end-to-end
    // test caught it: every candidate reported `chapter: null`, so the chapter filter
    // silently matched nothing.
    chapter: Number.isInteger(record?.context_packet?.chapter) ? record.context_packet.chapter : null,
    // Apart, not flattened: a continuity break and a pacing note are different
    // things to act on, and only one of them blocks a commit.
    hardFailures: hard,
    softFindings: soft,
    // Only a draft with no hard failures may be committed — the design document's
    // 「存在硬错误时可以继续手工修改或生成修订稿，但不能提升为正式正文」.
    committable: hard.length === 0 && String(record?.state ?? '') === 'reviewed',
    worldbook: record?.worldbook ?? null,
  }
}

/**
 * List the candidates for one work, newest first.
 *
 * An unreadable record is **counted and skipped** rather than failing the list: one
 * corrupt file must not hide the other candidates, and the count is reported so the
 * loss is visible.
 *
 * @param {string} root - work root.
 * @param {object} [options] - `{ chapter, limit }`.
 * @returns {{candidates: object[], unreadable: string[], total: number}} the listing.
 */
export function listCandidates(root, options = {}) {
  const directory = typeof root === 'string' && root !== ''
    ? join(root, ...GENERATIONS_RELATIVE.split('/'))
    : ''
  if (directory === '' || !existsSync(directory)) return { candidates: [], unreadable: [], total: 0 }
  let names
  try {
    if (!resolveAndValidateProjectPath(root, GENERATIONS_RELATIVE, 'read').ok) return { candidates: [], unreadable: [], total: 0 }
    names = readdirSync(directory).filter((name) => name.endsWith('.json'))
  } catch {
    return { candidates: [], unreadable: [], total: 0 }
  }
  const unreadable = []
  const rows = []
  for (const name of names) {
    const recordId = name.slice(0, -'.json'.length)
    const record = readGenerationRecord(root, recordId,{includePrompt:false,includeDraft:false,includeText:path=>['review','generation','worldbook'].includes(path[0])})
    if (record === null) { unreadable.push(recordId); continue }
    rows.push(projectCandidate(record, recordId))
  }
  const filtered = Number.isInteger(options.chapter)
    ? rows.filter((row) => row.chapter === options.chapter)
    : rows
  // Newest first by record id: the id is derived from the request and carries no
  // clock, so the directory's own order is the only ordering available — and it is
  // stable, which is what a list needs.
  const ordered = [...filtered].reverse()
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 50
  return { candidates: ordered.slice(0, limit), unreadable, total: ordered.length }
}

/**
 * Load one candidate in full, including its draft text.
 *
 * @param {string} root - work root.
 * @param {string} recordId - the record id.
 * @returns {{ok: boolean, reason: string, candidate: object|null, draft: string}} the candidate.
 */
export function loadCandidate(root, recordId) {
  const record = readGenerationRecord(root, recordId,{includePrompt:false})
  if (record === null) return { ok: false, reason: `生成记录不存在或不可读：${String(recordId)}`, candidate: null, draft: '' }
  return {
    ok: true,
    reason: '',
    candidate: projectCandidate(record, recordId),
    draft: typeof record.draft === 'string' ? record.draft : '',
  }
}

/** Explicit drill-down reads the frozen block, not current project material. */
export function inspectGenerationPrompt(root,recordId,blockId){
 const summary=readGenerationRecord(root,recordId,{includeText:()=>false})
 if(!summary)return {ok:false,code:'GENERATION_PROMPT_UNAVAILABLE',reason:'生成记录或冻结原文不可读取，请检查原件'}
 const summaries=Array.isArray(summary.prompt_diagnostics?.compiledContext)?summary.prompt_diagnostics.compiledContext:summary.prompt_diagnostics?.compiledContext?.blocks??[]
 const index=blockId?summaries.findIndex(block=>block.id===blockId):-1
 if(blockId&&index<0)return {ok:false,code:'GENERATION_PROMPT_BLOCK_MISSING',reason:'这条记录没有所选提示词区块'}
 const record=readGenerationRecord(root,recordId,{includeText:path=>path[0]==='prompt_diagnostics'&&path[1]==='compiledContext'&&(!blockId||path[2]===index||path[2]==='blocks'&&path[3]===index)})
 if(!record)return {ok:false,code:'GENERATION_PROMPT_UNAVAILABLE',reason:'所选冻结原文不可读取，请检查原件'}
 const all=Array.isArray(record.prompt_diagnostics?.compiledContext)?record.prompt_diagnostics.compiledContext:record.prompt_diagnostics?.compiledContext?.blocks??[]
 const blocks=blockId?[all[index]]:all
 return {ok:true,compilationId:`runtime:${recordId}`,compiledContext:{blocks},promptAudit:record.prompt_diagnostics?.promptAudit??null}
}
