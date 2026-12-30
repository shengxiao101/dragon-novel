/**
 * Committing a candidate into the work, reachable from the browser.
 *
 * ## Why this module exists
 *
 * `src/submission-service.js` is a **complete** implementation of the only path that
 * writes committed prose and memory — lock acquisition, per-step recovery,
 * `prose_saved_memory_pending`, rollback — and it had **no caller anywhere**: not in
 * `src/`, not in `index.js`, not in the tools. It was exposed as the Cordis service
 * `novelWorkshopSubmissions` (`index.js:2087-2094`) whose own comment says the client
 * can use it, and the browser could not reach a Cordis service.
 *
 * So the submission path had never been exercised end to end, and the `writes` model
 * it takes had never been populated by real code. This module is that caller: it
 * turns a **candidate** into the writes a submission needs, and exposes the
 * preview / commit / rollback steps.
 *
 * ## Two actions, and why the second one can be honest about failing
 *
 * Design §4.2 gives the submission area two clearly named actions:
 *
 * - 「保存为正式正文」 — write `main/` only.
 * - 「保存正文并同步记忆」 — write prose **and** the memory delta, showing both
 *   diffs on one page.
 *
 * The memory half needs a **delta**, and a delta is model-produced content: the
 * chapter has to be read and its changes to the memory partitions proposed. Nothing
 * in the plugin produces one automatically, so this module includes a delta when one
 * exists for the chapter and otherwise **says so** rather than silently committing
 * prose only. That is the design's own rule: 「若只保存正文，主屏明确显示『正文已保存，
 * 记忆待同步』」.
 *
 * ## The candidate is re-read, not trusted
 *
 * The caller names a `recordId`; this module reads the record itself and takes the
 * draft from it. A caller that could pass the text would be able to commit anything
 * into `main/`, which is the one place the design says must only ever receive
 * reviewed prose.
 *
 * @module host/submission-channel
 */

import { existsSync } from 'node:fs'
import { resolveAndValidateProjectPath } from '../lib/paths.js'
import { PARTITION_FILES, validate_delta } from '../runtime/delta.js'
import { MemoryCommitter } from '../runtime/commit.js'
import { withRegularFileSync } from './regular-file.js'

import {
  KIND_MEMORY,
  KIND_PROSE,
  createSubmission,
  commitSubmission,
  inspectSubmission,
  listSubmissions,
  previewSubmission,
  rollbackSubmission,
  resumeSubmission,
} from '../submission-service.js'
import { readGenerationRecord } from './candidate-service.js'
import { chapterNumberOf } from './project-service.js'
import { commitWorldbookEffects, loadWorldbookState, saveWorldbookState } from './worldbook-state.js'
import {prepareSubmissionGuard,validateSubmissionGuard,formalSubmissionText,submissionBody,submissionProseAlreadyWritten,isMainWrite} from './submission-workflow-contract.js'
import {createWorkflowService} from './workflow-v2-service.js'

/** Where committed prose lives, relative to the work root. */
export const PROSE_RELATIVE = 'main'

/**
 * Whether a candidate may be committed at all.
 *
 * The design document's rule is explicit: 「存在硬错误时可以继续手工修改或生成修订稿，
 * 但不能提升为正式正文」. A draft with hard failures is therefore refused here rather
 * than at the write, so the refusal happens before a lock is taken.
 *
 * @param {object} record - a generation record.
 * @returns {{ok: boolean, reason: string}} the verdict.
 */
export function assertCommittable(record) {
  if (record === null || typeof record !== 'object') return { ok: false, reason: '生成记录不可读' }
  const state = String(record.state ?? '')
  if (state !== 'reviewed') {
    return { ok: false, reason: `只有 reviewed 的草稿可以提交，当前状态是 ${state}` }
  }
  const hard = Array.isArray(record.review?.hard_failures) ? record.review.hard_failures : []
  if (hard.length > 0) {
    return { ok: false, reason: `草稿有 ${hard.length} 条硬错误，不能提升为正式正文` }
  }
  if (typeof record.draft !== 'string' || record.draft.trim() === '') {
    return { ok: false, reason: '草稿正文为空' }
  }
  return { ok: true, reason: '' }
}

/**
 * Build the prose write for one candidate.
 *
 * The chapter file name comes from the caller because the catalogue owns it: a name
 * derived from the chapter number here would be a second naming scheme, and the
 * design document is explicit that a file name is not an identity across volumes
 * (audit B16).
 *
 * @param {object} record - the generation record.
 * @param {string} chapterFile - the `main/` file name.
 * @returns {{ok: boolean, reason: string, writes: object[]}} the writes.
 */
export function buildProseWrites(record, chapterFile) {
  const name = typeof chapterFile === 'string' ? chapterFile.trim() : ''
  if (name === '') return { ok: false, reason: '缺少 chapterFile（正文文件名）', writes: [] }
  // A file name is joined into a path, so it must not be able to name one.
  if (name.includes('/') || name.includes('\\') || name.includes('..')) {
    return { ok: false, reason: `chapterFile 不能包含路径分隔符：${name}`, writes: [] }
  }
  return {
    ok: true,
    reason: '',
    writes: [{
      path: `${PROSE_RELATIVE}/${name}`,
      kind: KIND_PROSE,
      content: String(record.draft),
    }],
  }
}

/**
 * Find the memory delta for one chapter, if one has been produced.
 *
 * A delta is model-produced: the chapter has to be read and its changes to the memory
 * partitions proposed. Nothing produces one automatically, so this looks for one
 * beside the work and reports its absence rather than inventing an empty delta — an
 * empty delta committed as "memory synchronised" would be a lie the main screen then
 * repeats.
 *
 * @param {string} root - work root.
 * @param {number|null} chapter - the chapter number.
 * @returns {{found: boolean, path: string, delta: object|null, reason: string}} the lookup.
 */
export function findChapterDelta(root, chapter) {
  if (typeof root !== 'string' || root === '' || !Number.isInteger(chapter) || chapter < 1) {
    return { found: false, path: '', delta: null, reason: '缺少作品根或章号，无法定位记忆增量' }
  }
  // The runtime writes deltas under `.novel-runtime/deltas/` when a chapter's delta is
  // produced; the name carries the chapter so a lookup is exact rather than a scan.
  const checked = resolveAndValidateProjectPath(root, `.novel-runtime/deltas/chapter-${String(chapter).padStart(4, '0')}.json`, 'read')
  const path = checked.absolute ?? ''
  if (!checked.ok) return { found: false, path, delta: null, reason: checked.reason }
  if (!existsSync(path)) {
    return {
      found: false,
      path,
      delta: null,
      reason: `还没有为第 ${chapter} 章生成记忆增量；本次只能保存正文，主屏会显示「正文已保存，记忆待同步」`,
    }
  }
  try {
    const delta = withRegularFileSync(path, file => JSON.parse(file.readText()))
    if (delta === null || typeof delta !== 'object' || Array.isArray(delta)) throw new Error('记忆增量不是可读的 JSON 对象')
    return { found: true, path, delta, reason: '' }
  } catch (error) {
    return { found: false, path, delta: null, reason: `记忆增量不可读：${String(error?.message ?? error)}` }
  }
}

/**
 * Build a submission for one candidate.
 *
 * @param {object} input - `{ root, recordId, chapterFile, projectId, branch, includeMemory }`.
 * @returns {Promise<{ok: boolean, reason: string, submission: object|null, memory: object}>} the outcome.
 */
export async function prepareCandidateSubmission(input,options={}) {
  const root = typeof input?.root === 'string' ? input.root : ''
  const recordId = typeof input?.recordId === 'string' ? input.recordId : ''
  if (root === '') return { ok: false, reason: '缺少作品根目录', submission: null, memory: { found: false, reason: '' } }
  if (recordId === '') return { ok: false, reason: '缺少 recordId', submission: null, memory: { found: false, reason: '' } }

  const record = readGenerationRecord(root, recordId)
  const committable = assertCommittable(record)
  if (!committable.ok) return { ok: false, reason: committable.reason, submission: null, memory: { found: false, reason: '' } }

  const prose = buildProseWrites(record, input?.chapterFile)
  if (!prose.ok) return { ok: false, reason: prose.reason, submission: null, memory: { found: false, reason: '' } }

  const chapter = Number.isInteger(record.context_packet?.chapter)
    ? record.context_packet.chapter
    : Number.isInteger(record.context_packet?.request?.chapter) ? record.context_packet.request.chapter
    : null
  const targetChapter = chapterNumberOf(input.chapterFile.trim())
  if (chapter !== null && targetChapter !== null && chapter !== targetChapter) {
    return { ok: false, reason: `候选属于第 ${chapter} 章，不能提交到第 ${targetChapter} 章；请选择对应章节`,
      submission: null, memory: { found: false, reason: '' } }
  }
  const memory = input?.includeMemory === true
    ? findChapterDelta(root, chapter)
    : { found: false, path: '', delta: null, reason: '' }

  let workflowGuard
  try{workflowGuard=prepareSubmissionGuard(root,recordId,prose.writes[0].path,{workflow:options.workflow,volume:input.volume,number:input.number})}
  catch(error){return {ok:false,code:error.code??'SUBMISSION_WORKFLOW_FAILED',reason:String(error.message??error),submission:null,memory}}
  const writes = prose.writes.map(write=>({...write,content:formalSubmissionText(record,workflowGuard.target)}))
  if (input?.includeMemory === true && memory.found !== true) {
    return { ok: false, reason: memory.reason, submission: null, memory }
  }

  let memoryPlan = []
  try {
    if (input?.includeMemory === true) {
      if (memory.delta.chapter !== chapter || memory.delta.source !== prose.writes[0].path) {
        throw new Error('记忆增量的章号或正文来源与本次提交不一致；请为当前候选重新生成增量')
      }
      if (!Array.isArray(memory.delta.proposed_changes) || memory.delta.proposed_changes.length === 0) {
        throw new Error('记忆增量没有实际变更，不能标记为已同步')
      }
      const validated = validate_delta(root, memory.delta, { sourceText: record.draft })
      if (validated.validation.status !== 'passed') {
        throw new Error(validated.validation.issues.map(issue => issue.message).join('；'))
      }
      // Validate all paths before the shared planner reads their current contents.
      const targets = new Set(['manifest.md', 'state/current.md', 'state/activation.json',
        ...validated.proposed_changes.map(change => PARTITION_FILES[change.target])])
      for (const target of targets) {
        const checked = resolveAndValidateProjectPath(root, `memory/${target}`, 'read')
        if (!checked.ok) throw new Error(checked.reason)
      }
      const plan = new MemoryCommitter(root).apply(validated, {
        authorized: true, dryRun: true, pendingSourceText: record.draft, includeContent: true,
      })
      if (plan.status !== 'preview') throw new Error(plan.failed?.map(item => item.message).join('；') || '无法规划记忆更新')
      memoryPlan = plan.files
      writes.push(...plan.files.map(file => ({ path: `memory/${file.path}`, kind: KIND_MEMORY, content: file.content })))
    }
    const submission = await createSubmission({
      root,
      projectId: typeof input?.projectId === 'string' && input.projectId !== '' ? input.projectId : 'work',
      branch: typeof input?.branch === 'string' && input.branch !== '' ? input.branch : 'mainline',
      candidateId: recordId,
      workflowGuard,
      writes,
    })
    for (const file of memoryPlan) {
      const captured = submission.files.find(entry => entry.path === `memory/${file.path}`)
      if (captured?.beforeContent !== file.beforeContent) throw new Error(`准备提交期间记忆已变动，请重新预览：memory/${file.path}`)
    }
    return { ok: true, reason: '', submission, memory }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), submission: null, memory }
  }
}

/**
 * Preview a submission: what it would change, without changing it.
 *
 * The returned `authorization` is the point of the preview. `commitSubmission`
 * recomputes the prose digest, the delta digest and the file set, and refuses with
 * `AUTHORIZATION_MISMATCH` if any of them moved — "授权绑定具体结果" (design §8.5).
 * So the caller shows the author the file list, and what comes back here is exactly
 * what they are authorising. Recomputing it at commit time would authorise whatever
 * the files happen to say then, which is the thing the rule exists to prevent.
 *
 * @param {string} root - work root.
 * @param {object} submission - the record from {@link prepareCandidateSubmission}.
 * @returns {Promise<{ok: boolean, reason: string, files: object[], authorization: object|null}>} the preview.
 */
export async function previewCandidateSubmission(root, submission,options={}) {
  try {
    if(submission?.root!==root)throw Error('提交预览与作品根目录不一致')
    validateSubmissionGuard(submission,options)
    const preview = await previewSubmission(submission)
    const summary = submission?.summary ?? {}
    const files = Array.isArray(preview?.files) ? preview.files.map(file => {
      const frozen = submission.files.find(entry => entry.path === file.path)
      return { ...file, beforeContent: frozen?.beforeContent ?? null, content: frozen?.content ?? '' }
    }) : []
    return {
      ok: true,
      reason: '',
      files,
      authorization: {
        proseDigest: summary.proseDigest ?? null,
        deltaDigest: summary.deltaDigest ?? null,
        // The file set the author is shown, taken from the preview rather than from
        // the submission's own list: the two agree today, and taking it from the
        // preview is what keeps them agreeing if the preview ever filters.
        fileSet: files.map((file) => String(file.path ?? '')).filter((path) => path !== ''),
      },
    }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), files: [], authorization: null }
  }
}

/**
 * Commit a submission.
 *
 * `commitSubmission` returns `ok: false` **with a `code`** for the expected refusals
 * (`AUTHORIZATION_MISMATCH`, `BASELINE_DRIFT`, `SUBMISSION_RESUME_REQUIRED`) rather
 * than throwing — treating any non-throw as success would report a refused commit as
 * a completed one.
 *
 * @param {object} submission - the record.
 * @param {object} [authorization] - the `authorization` from the preview.
 * @returns {Promise<{ok: boolean, code: string, reason: string, state: string, applied: boolean, writes: number, steps: object[]}>} the outcome.
 */
export async function commitCandidateSubmission(submission, authorization,options={}) {
  // The authorisation is attached to the record the author is committing: the record
  // is what `commitSubmission` reads, and passing it separately would let a caller
  // commit one record with another's authorisation.
  const authorised = authorization === null || authorization === undefined
    ? submission
    : { ...submission, authorizations: authorization }
  const workflow=options.workflow??createWorkflowService()
  try {
    const root = typeof authorised?.root === 'string' ? authorised.root : ''
    const candidateId = typeof authorised?.candidateId === 'string' ? authorised.candidateId : ''
    const candidate = root !== '' && candidateId !== '' ? readGenerationRecord(root, candidateId) : null
    if (candidate === null) {
      return {
        ok: false, code: 'CANDIDATE_RECORD_UNAVAILABLE',
        reason: '无法读取生成记录，不能确认世界书时效状态；未提交正文。',
        state: '', applied: false, writes: 0, steps: [],
      }
    }
    const committable = assertCommittable(candidate)
    const prose = authorised.files?.filter(file => file.kind === KIND_PROSE) ?? []
    if (!committable.ok || prose.length !== 1 || submissionBody(prose[0].content) !== candidate.draft) {
      return { ok: false, code: 'CANDIDATE_CHANGED', reason: committable.reason || '候选正文已变动；请重新预览提交',
        state: '', applied: false, writes: 0, steps: [] }
    }
    const before = root === '' ? null : loadWorldbookState(root).pending
    if (before !== null && !ownsPendingEffects(root, candidateId, candidate, before.recordId)) {
      return {
        ok: false, code: 'WORLD_BOOK_EFFECTS_PENDING', reason: '另一条候选的世界书时效差分尚未处理',
        state: '', applied: false, writes: 0, steps: [],
      }
    }
    if(!authorised.workflowGuard)return {ok:false,code:'SUBMISSION_WORKFLOW_REQUIRED',reason:'旧提交缺少卷级校验，请重新准备提交',applied:false,writes:0,steps:[]}
    workflow.stageExternalSubmission(root,authorised)
    const result = await commitSubmission(authorised,{...options,beforeProse:record=>validateSubmissionGuard(record,{workflow})})
    if (result?.ok === true && root !== '' && candidateId !== '') {
      if (before !== null) {
        const committed = commitWorldbookEffects(root, { recordId: before.recordId, adoptionId: candidateId, advance: 1 })
        if (committed.committed !== true) {
          return {
            ok: false, code: 'WORLD_BOOK_EFFECT_COMMIT_FAILED',
            reason: `正文已提交，但世界书时效待处理：${committed.reason}`,
            state: String(result.state ?? ''), applied: result.applied === true,
            writes: Number.isInteger(result.writes) ? result.writes : 0,
            steps: Array.isArray(result.steps) ? result.steps : [],
          }
        }
      } else if (result.applied === true) {
        // An adopted chapter with no timed operation still advances the chapter
        // clock. Only do this when the candidate used a worldbook, and only on the
        // first submission application (not an idempotent retry).
        if (candidate.worldbook?.enabled === true) {
          const loaded = loadWorldbookState(root, { unit: 'adopted_chapter_step' })
          if (!(loaded.state.adoptedRecords ?? []).includes(candidateId)) {
            loaded.state.position += 1
            loaded.state.adoptedRecords = [...(loaded.state.adoptedRecords ?? []), candidateId]
            saveWorldbookState(root, loaded.state)
          }
        }
      }
    }
    const persisted=inspectSubmission(root,authorised.id)??authorised
    const adoption=workflow.settleExternalSubmission(root,persisted,{...options,completed:result.ok===true,written:submissionProseAlreadyWritten(persisted),reason:result.message??result.code??''})
    return {
      ...result,
      adoption,
      ok: result?.ok === true,
      code: String(result?.code ?? ''),
      reason: result?.ok === true ? '' : String(result?.code ?? '提交被拒绝'),
      state: String(result?.state ?? ''),
      applied: result?.applied === true,
      writes: Number.isInteger(result?.writes) ? result.writes : 0,
      steps: Array.isArray(result?.steps) ? result.steps : [],
    }
  } catch (error) {
    // A memory failure is reported as itself: `prose_saved_memory_pending` means the
    // prose IS on disk, and collapsing that into a generic failure would tell the
    // author nothing was written when half of it was.
    return {
      ok: false,
      code: String(error?.code ?? ''),
      reason: String(error?.message ?? error),
      state: String(error?.state ?? ''),
      applied: false,
      writes: 0,
      steps: Array.isArray(error?.steps) ? error.steps : [],
    }
  } finally {if(!options.workflow)workflow.dispose()}
}

/** Recovery finishes the immutable journal; generation gates do not interrupt written prose. */
export async function resumeCandidateSubmission(locator,options={}) {
  const workflow=options.workflow??createWorkflowService()
  try {
    const persisted=inspectSubmission(locator.root,locator.id)
    if(!persisted)return {ok:false,code:'SUBMISSION_NOT_FOUND',reason:'提交记录不存在',writes:0,resumed:false}
    if(persisted.workflowGuard)workflow.stageExternalSubmission(locator.root,persisted)
    else workflow.quarantineExternalSubmission(locator.root,persisted)
    const result=await resumeSubmission(locator,{...options,beforeProse:persisted.workflowGuard?record=>validateSubmissionGuard(record,{workflow}):()=>{}})
    if(result.ok&&persisted.workflowGuard){
      const final=inspectSubmission(locator.root,locator.id)
      const candidate=readGenerationRecord(locator.root,final.candidateId),before=loadWorldbookState(locator.root).pending
      if(before&&candidate&&ownsPendingEffects(locator.root,final.candidateId,candidate,before.recordId)){
        const effect=commitWorldbookEffects(locator.root,{recordId:before.recordId,adoptionId:final.candidateId,advance:1})
        if(!effect.committed)return {...result,ok:false,code:'WORLD_BOOK_EFFECT_COMMIT_FAILED',reason:effect.reason}
      }else if(before)return {...result,ok:false,code:'WORLD_BOOK_EFFECTS_PENDING',reason:'另一条候选仍有未结算的世界书效果'}
      else if(candidate?.worldbook?.enabled){
        const loaded=loadWorldbookState(locator.root,{unit:'adopted_chapter_step'})
        if(!(loaded.state.adoptedRecords??[]).includes(final.candidateId)){loaded.state.position++;loaded.state.adoptedRecords=[...(loaded.state.adoptedRecords??[]),final.candidateId];saveWorldbookState(locator.root,loaded.state)}
      }
      result.adoption=workflow.settleExternalSubmission(locator.root,final,{...options,completed:true})
    }
    if(result.ok&&!persisted.workflowGuard)result.adoption={ok:false,code:'LEGACY_SCOPE_UNASSIGNED',sourcePaths:persisted.files.filter(f=>f.kind==='prose').map(f=>f.path),reason:'旧事务已恢复；正文缺少可验证的卷章归属，待明确关联后进入正式历史'}
    return {...result,code:String(result.code??''),state:String(result.state??''),reason:result.ok?'':result.message??result.code??'',writes:result.writes??0,resumed:result.resumed===true,
      skipped:result.skipped??[],conflicts:result.conflicts??[],steps:result.steps??[],effects:result.effects??[]}
  }catch(error){return {ok:false,code:error.code??'SUBMISSION_RESUME_FAILED',state:'',reason:String(error.message??error),writes:0,resumed:false,skipped:[],conflicts:[],steps:[],effects:[]}}
  finally{if(!options.workflow)workflow.dispose()}
}

/** All exposed low-level submission methods enforce the application adoption contract. */
export function createWorkflowSubmissionService({workflow,acquireActivity=()=>()=>{}}={}) {
  const active=async(root,operation)=>{const release=acquireActivity(root,'submission');try{return await operation()}finally{release()}}
  return {
    async createSubmission(input={}) {
      const prose=input.writes?.filter(w=>w.kind==='prose'||isMainWrite(w.path))??[]
      if(!prose.length)return createSubmission(input)
      if(prose.some(w=>w.kind!=='prose'))throw Error('main目录写入必须声明为正式正文')
      if(prose.length!==1)throw Error('正文提交需要且只能有一个正式章节')
      const guard=prepareSubmissionGuard(input.root,input.candidateId,prose[0].path,{workflow,volume:input.volume,number:input.number})
      const candidate=readGenerationRecord(input.root,input.candidateId)
      if(prose[0].content!==candidate.draft&&prose[0].content!==formalSubmissionText(candidate,guard.target))throw Error('提交正文与候选不同')
      return createSubmission({...input,workflowGuard:guard,writes:input.writes.map(w=>w.kind==='prose'?{...w,content:formalSubmissionText(candidate,guard.target)}:w)})
    },
    async previewSubmission(record,options={}){validateSubmissionGuard(record,{workflow});return previewSubmission(record,options)},
    commitSubmission:(record,options={})=>active(record.root,()=>record.files?.some(f=>isMainWrite(f.path)&&f.kind!=='prose')?Promise.resolve({ok:false,code:'SUBMISSION_PATH_INVALID'}):record.files?.some(f=>f.kind==='prose')?commitCandidateSubmission(record,record.authorizations,{...options,workflow}):commitSubmission(record,options)),
    resumeSubmission:(locator,options={})=>active(locator.root,()=>inspectSubmission(locator.root,locator.id)?.files?.some(f=>f.kind==='prose')?resumeCandidateSubmission(locator,{...options,workflow}):resumeSubmission(locator,options)),
    rollbackSubmission:(record,options={})=>active(record.root,()=>record.files?.some(f=>f.kind==='prose')?rollbackCandidateSubmission(record.root,record.id,{...options,workflow}):rollbackSubmission(record,options)),inspectSubmission,
  }
}

/** Only a verified continuation/revision lineage can adopt its source's effects. */
function ownsPendingEffects(root, candidateId, candidate, ownerId) {
  const seen = new Set()
  let id = candidateId
  let record = candidate
  for (let depth = 0; depth < 64; depth += 1) {
    if (id === ownerId) return true
    if (seen.has(id) || record?.worldbook?.enabled !== true || !['continue', 'revise'].includes(record?.operation)) return false
    seen.add(id)
    id = record.source_generation_id
    record = readGenerationRecord(root, id)
    if (record === null) return false
  }
  return false
}

/**
 * Roll one submission back.
 *
 * `rollbackSubmission` takes the **record**, not `(root, id)`, so the record is read
 * from disk first — which is also the safer order: the on-disk record is what the
 * commit actually wrote, and rolling back a caller's in-memory copy could undo
 * something else.
 *
 * A conflict is reported as itself. `ok: false` with `SUBMISSION_FILE_CONFLICT` means
 * the author edited a file after the commit; the design's rule is that their edit is
 * **preserved** and listed, not overwritten.
 *
 * @param {string} root - work root.
 * @param {string} id - the submission id.
 * @returns {Promise<{ok: boolean, code: string, reason: string, state: string, reverted: number, conflicts: object[]}>} the outcome.
 */
export async function rollbackCandidateSubmission(root, id,options={}) {
  const failure = { ok: false, code: '', reason: '', state: '', reverted: 0, conflicts: [] }
  if (typeof root !== 'string' || root === '') return { ...failure, reason: '缺少作品根目录' }
  if (typeof id !== 'string' || id === '') return { ...failure, reason: '缺少提交 id' }
  let record
  try {
    record = inspectSubmission(root, id)
  } catch (error) {
    return { ...failure, reason: String(error?.message ?? error) }
  }
  if (record === null || typeof record !== 'object') return { ...failure, reason: `提交记录不存在：${id}` }
  try {
    const candidateId = typeof record.candidateId === 'string' ? record.candidateId : ''
    const candidate = candidateId === '' ? null : readGenerationRecord(root, candidateId)
    if (candidate === null) {
      return {
        ...failure,
        code: 'CANDIDATE_RECORD_UNAVAILABLE',
        reason: '无法读取生成记录，不能确认世界书时效状态；未回退正文。',
      }
    }
    if (candidate?.worldbook?.enabled === true) {
      // The worldbook clock is committed independently from the prose transaction.
      // Its state currently stores neither a per-submission inverse nor a revision
      // that could prove no later chapter depended on this position. Refuse before
      // touching the prose files; guessing a prior clock could corrupt timed effects.
      return {
        ...failure,
        code: 'WORLD_BOOK_ROLLBACK_UNSUPPORTED',
        reason: '该章节提交已推进世界书时效状态；当前没有可验证的逆向记录，因此未回退正文。',
      }
    }
    const result = await rollbackSubmission(record,options)
    if(record.workflowGuard){const workflow=options.workflow??createWorkflowService();try{workflow.reconcileExternalRollback(root,record)}finally{if(!options.workflow)workflow.dispose()}}
    return {
      ok: result?.ok === true,
      code: String(result?.code ?? ''),
      reason: result?.ok === true ? '' : String(result?.code ?? '回退被拒绝'),
      state: String(result?.state ?? ''),
      reverted: Array.isArray(result?.reverted) ? result.reverted.length : 0,
      conflicts: Array.isArray(result?.conflicts) ? result.conflicts : [],
    }
  } catch (error) {
    return { ...failure, code: String(error?.code ?? ''), reason: String(error?.message ?? error) }
  }
}

/**
 * List one work's submissions.
 * @param {string} root - work root.
 * @param {object} [filter] - `{ state }`.
 * @returns {{ok: boolean, reason: string, submissions: object[]}} the listing.
 */
export function listWorkSubmissions(root, filter = {}) {
  if (typeof root !== 'string' || root === '') return { ok: false, reason: '缺少作品根目录', submissions: [] }
  try {
    const rows = listSubmissions(root, filter)
    return { ok: true, reason: '', submissions: Array.isArray(rows) ? rows : [] }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), submissions: [] }
  }
}

/**
 * Inspect one submission's record.
 * @param {string} root - work root.
 * @param {string} id - the submission id.
 * @returns {{ok: boolean, reason: string, record: object|null}} the record.
 */
export function inspectWorkSubmission(root, id) {
  try {
    const record = inspectSubmission(root, id)
    return { ok: true, reason: '', record: record ?? null }
  } catch (error) {
    return { ok: false, reason: String(error?.message ?? error), record: null }
  }
}

export { KIND_MEMORY, KIND_PROSE }
