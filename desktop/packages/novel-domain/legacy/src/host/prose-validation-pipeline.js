import {mergeUsageSnapshot} from '../../../../novel-contracts/usage-snapshot.mjs'
import { randomUUID } from 'node:crypto'
import { sha256Text } from '../lib/hashing.js'
import { taskDescriptor } from './unified-prompt-builder.js'
import { acceptProseValidation, proseLength, usableBody,extractGeneratedProse } from './prose-validation-local.js'
import { responseRefusalCode, projectModelFailure } from '../runtime/model-failure.js'
import {scheduledModelStream} from './model-stream-scheduling.js'

const STREAM_CHECKPOINT_INTERVAL_MS = 1000
const STREAM_CHECKPOINT_MAX_BYTES = 64 * 1024

/** Durable, bounded stages. A running checkpoint is unknown after restart and is never silently resent. */
export async function runProseChapter({ job, index, generate, token, control, request, persist }) {
  const chapter = job.chapters[index], policy = job.validationPolicy
  chapter.validationRounds ??= []
  if(['running','cancelled'].includes(chapter.generation?.status)&&chapter.generation.dispatched===false)chapter.generation=undefined
  chapter.validationRounds=chapter.validationRounds.filter(s=>!(['running','cancelled'].includes(s.status)&&s.dispatched===false))
  chapter.executionState = 'generating'
  chapter.state = 'running'
  let selected = usableBody(chapter.selectedVersion?.text, 'stop') ? chapter.selectedVersion : null
  if (!selected) chapter.selectedVersion = null
  // Old checkpoints could mark refusal text complete. Preserve its diagnostic
  // outside the prose buffer, and never ask a reviewer to "complete" it.
  const reject = (text, code) => {
    chapter.responseRejected = true
    chapter.rejectedResponse = {text, ...projectModelFailure({code})}
    chapter.generated = !!selected; chapter.adopted = false
    chapter.text = selected?.text ?? ''; chapter.version = sha256Text(chapter.text)
    chapter.review = null; chapter.provisionalFacts = null
  }
  const oldRefusal = responseRefusalCode(chapter.text)
  if (oldRefusal) {
    chapter.generation ??= {id:`${job.id}:${chapter.number}:generation:rejected-legacy`,status:'failed',raw:chapter.text,complete:false,code:oldRefusal}
    reject(chapter.text, oldRefusal)
  }
  // The old formal chapter is the rewrite input, not a successfully generated
  // replacement. A failed rewrite must pause here instead of adopting it again.
  if (!selected && job.checkOnly && usableBody(chapter.sourceText, 'stop')) selected = { text: chapter.sourceText, version: sha256Text(chapter.sourceText), stage: 'existing', complete: true }
  const cachedRefusal = responseRefusalCode(chapter.generation?.raw) || responseRefusalCode(chapter.generation?.text)
  if (cachedRefusal && selected?.stage !== 'manual') {
    reject(chapter.generation.raw || chapter.generation.text,cachedRefusal)
    Object.assign(chapter.generation,{status:chapter.generation.status==='cancelled'?'cancelled':'failed',complete:false,...projectModelFailure({code:cachedRefusal})})
  }
  // Earlier versions could mark reasoning/report text as complete prose.
  // Recheck cached completion before it becomes a validator's source. Keep
  // the original response as a diagnostic, never ask AI to invent its body.
  if (chapter.generation?.complete && !usableBody(chapter.generation.text,'stop') && !cachedRefusal) {
    const step=chapter.generation
    step.raw ||= step.text ?? ''
    Object.assign(step,{status:'failed',complete:false,text:'',version:sha256Text(''),code:'EMPTY_RESPONSE',reason:'旧生成结果没有可用正文，原始响应已保留，请重新生成'})
    if(!selected){chapter.text='';chapter.version=step.version;chapter.generated=false;chapter.review=null;chapter.provisionalFacts=null}
  }
  if (!chapter.generation && chapter.generated && usableBody(chapter.text, 'stop')) {
    chapter.generation = { id: `${job.id}:${chapter.number}:generation:imported`, status: 'imported', text: chapter.text, version: sha256Text(chapter.text), complete: true }
  }
  const publish = version => {
    selected = version; chapter.selectedVersion = version
    chapter.text = version.text; chapter.version = version.version; chapter.generated = true
    chapter.bufferCommit = (chapter.bufferCommit ?? 0) + 1
    chapter.length = proseLength(version.text,job.targetLength,!!job.selection)
    chapter.needsReview = false
    delete chapter.responseRejected; delete chapter.rejectedResponse
  }
  const mergeBody = body => !body.trim() ? '' : job.selection ? job.selection.text.slice(0, job.selection.from) + body + job.selection.text.slice(job.selection.to) : body
  async function call(step, input, validation = false) {
    step.status = 'running'; step.startedAt = new Date().toISOString(); step.usage = null; step.dispatched=!generate.tracksDispatch
    step.auditResultId = randomUUID()
    input.auditResultId = step.auditResultId
    step.metrics = { ...(step.metrics ?? {}), startedAt: Date.now(), persistCount: 0, receivedBytes: 0 }
    const checkpoint = () => {
      step.metrics.persistCount++
      step.metrics.lastPersistAt = Date.now()
      if (step.status === 'running' && step.metrics.persistCount > 1) persist({chapterOnly:true})
      else persist()
    }
    checkpoint()
    // Streaming used to serialize the entire runtime every ~100 ms. Runtime
    // history grows with every attempt, so that turned a small delta into a
    // repeated whole-workspace write. Keep the received tail bounded and commit
    // it on a time/size boundary; lifecycle transitions below still force a
    // synchronous durable checkpoint.
    let last = Date.now(), pendingText = '', pendingBytes = 0
    const flushText = () => {
      if (!pendingText) return
      step.raw = (step.raw ?? '') + pendingText
      pendingText = ''; pendingBytes = 0
    }
    try {
      const stream=generate(input,token)
      for await (const chunk of generate.streamScheduled?stream:scheduledModelStream(stream,{token})) {
        if(chunk.requestReset){
          flushText()
          if(!validation && !step.finish && step.raw){
            const fragment=extractGeneratedProse(step.raw,{preserveLeadingWhitespace:!!chapter.continuation,preserveTrailingWhitespace:true})
            if(!/^\s*(?:<|\x60\x60\x60|\{|\[\s*\{)/u.test(fragment) && usableBody(fragment,'stop') && !responseRefusalCode(step.raw))
              step.interruptedFragment={text:fragment,attempt:(step.reconnects??0)+1}
          }
          step.raw='';step.finish=undefined;step.streamDiagnostics=undefined;step.usage=null
          step.reconnectAttempts=chunk.attemptUsages;step.reconnects=chunk.reconnect?.attempt;checkpoint()
        }
        if(chunk.requestDispatched){flushText();step.dispatched=true;step.metrics.dispatchObservedAt ??= Date.now();checkpoint()}
        if(chunk.outlineRequest){chapter.outlineRequests??=[];chapter.outlineRequests.push(chunk.outlineRequest);checkpoint()}
        const delta = chunk.text ?? ''
        if (delta) { const deltaBytes = Buffer.byteLength(delta, 'utf8'); pendingText += delta; pendingBytes += deltaBytes; step.metrics.receivedBytes += deltaBytes; step.metrics.firstTextAt ??= Date.now() }
        step.metrics.firstEventAt ??= Date.now()
        if (chunk.finish_reason) step.finish = chunk.finish_reason
        if (chunk.usage) step.usage = mergeUsageSnapshot(step.usage,chunk.usage)
        if (chunk.streamDiagnostics) step.streamDiagnostics = chunk.streamDiagnostics
        if (chunk.diagnostics) { step.diagnostics = chunk.diagnostics; if (!validation) chapter.diagnostics = chunk.diagnostics }
        // Cancellation may happen while next() is pending. This event has
        // already arrived (including billable usage); retain it before stopping
        // while keeping the result in cancelled, unpublished state.
        if (control.stop) { flushText(); step.status = 'cancelled'; checkpoint(); break }
        const now = Date.now()
        // Delivered text is already bounded by the shared stream scheduler.
        // Do not leave its first/timed delivery in a second buffer while the
        // provider stalls waiting to send another event.
        if (chunk.progressCheckpoint || delta || now - last >= STREAM_CHECKPOINT_INTERVAL_MS || pendingBytes >= STREAM_CHECKPOINT_MAX_BYTES || chunk.diagnostics || chunk.finish_reason || chunk.usage) {
          flushText(); checkpoint(); last = Date.now()
        }
      }
      if (control.stop) step.status = 'cancelled'
      else step.status = 'returned'
    } catch (error) {
      flushText()
      if(error.streamDiagnostics)step.streamDiagnostics=error.streamDiagnostics
      step.status = error.code === 'CONTEXT_BUDGET_EXCEEDED' || step.diagnostics?.blocked ? 'skipped' : 'failed'
      step.reason = error.message; step.code = error.code
      step.errorId=error.errorId;step.reconnects=error.reconnects;step.retryExhausted=error.retryExhausted;step.retryTerminal=error.retryTerminal;step.reconnectAttempts=error.attemptUsages
      step.httpStatus=error.httpStatus;step.requestId=error.requestId;step.model=error.diagnostic?.model;step.transportCause=error.diagnostic?.transportCause
    }
    flushText(); step.metrics.finishedAt = Date.now(); step.finishedAt = new Date().toISOString(); checkpoint()
  }
  if (!chapter.generation) {
    const step = chapter.generation = { id: `${job.id}:${chapter.number}:generation:${job.attempt ?? 0}`, inputHash: sha256Text(JSON.stringify(request.task)), raw: '' }
    await call(step, request)
    let returnedBody = extractGeneratedProse(step.raw,{preserveLeadingWhitespace:!!chapter.continuation,preserveTrailingWhitespace:step.finish!=='stop'||step.status!=='returned'})
    // Never join two attempts or treat a disconnected fragment as completed.
    // It can be repaired by the configured validation round, or left for review.
    if(step.interruptedFragment && step.status==='failed' && !step.raw.trim() && !step.finish &&
        ['TRANSPORT','STREAM_INTERRUPTED','STREAM_CLOSED','TIMEOUT','EMPTY_RESPONSE','MODEL_REQUEST_FAILED','SERVER'].includes(step.code)){
      returnedBody=step.interruptedFragment.text
      step.recoveredAttempt=step.interruptedFragment.attempt
      step.reason=(step.reason??'生成中断')+'，已保留第'+step.recoveredAttempt+'次请求的未完成片段'
    }
    delete step.interruptedFragment
    const refusal = responseRefusalCode(returnedBody) || (step.finish === 'content_filter' ? 'CONTENT_FILTER' : ['MODEL_REFUSAL','MODEL_INPUT_MISSING','CONTENT_FILTER'].includes(step.code) ? step.code : false)
    const body = (responseRefusalCode(chapter.continuation) ? '' : chapter.continuation ?? '') + (refusal ? '' : returnedBody)
    const text = mergeBody(body)
    // An empty continuation cannot prove that an earlier truncated fragment is complete.
    step.text = text; step.version = sha256Text(text); step.complete = step.status === 'returned' && usableBody(returnedBody, step.finish)
    if (refusal) {
      step.text = ''; step.version = sha256Text(''); step.complete = false
      Object.assign(step,projectModelFailure({code:refusal}))
      if (step.status !== 'cancelled') step.status = 'failed'
      reject(step.raw,refusal)
    }
    if (step.status === 'returned' && !step.complete) {
      step.status = 'failed'; step.reason = step.finish === 'stop' ? '生成未返回可用正文，已保留原始响应' : '生成响应未完整结束，已保留正文片段'
    }
    if(job.selection&&(body===job.selection.text||[job.selection.text.slice(0,job.selection.from),job.selection.text.slice(job.selection.to)].some(outside=>outside.length>=20&&body.includes(outside)))){step.complete=false;step.reason='生成响应包含选段外正文，已保留受保护版本';step.status='failed'}
    chapter.finishReason = step.finish
    if (step.complete) chapter.continuation = undefined
    if (step.complete) { step.status = 'completed'; publish({ text, version: step.version, stage: 'generation', complete: true }); chapter.effectSourceHash = step.version }
    else if (!refusal) { chapter.text = text; chapter.version = step.version }
    persist()
    if (control.stop) return false
  } else if (['running', 'returned'].includes(chapter.generation.status)) {
    // Returned-but-not-committed is also ambiguous: do not promote an unvalidated checkpoint.
    chapter.generation.text ??= mergeBody((chapter.continuation??'')+extractGeneratedProse(chapter.generation.raw??'',{preserveLeadingWhitespace:!!chapter.continuation,preserveTrailingWhitespace:true}))
    chapter.generation.version = sha256Text(chapter.generation.text)
    if (!selected) { chapter.text = chapter.generation.text; chapter.version = chapter.generation.version }
    chapter.continuation = undefined
    chapter.generation.status = 'unknown'; chapter.generation.reason = '宿主中断，原始调用结果未提交；不自动重发'; persist()
  }
  const generationRefusal = responseRefusalCode(chapter.generation?.text) || responseRefusalCode(chapter.generation?.raw)
    || (['MODEL_REFUSAL','MODEL_INPUT_MISSING','CONTENT_FILTER'].includes(chapter.generation?.code) ? chapter.generation.code : false)
  if (generationRefusal && selected?.stage !== 'manual' || oldRefusal && !selected) {
    const code = generationRefusal || oldRefusal
    const step = chapter.generation
    reject(chapter.rejectedResponse?.text ?? step?.raw ?? step?.text ?? '',code)
    if (step) {
      step.complete = false
      if (step.status !== 'cancelled') Object.assign(step,{status:'failed',...projectModelFailure({code})})
    }
    // Refused regeneration must not promote the previous draft or cause an
    // automatic follow-up request. The author can still recover the old body.
    chapter.state = 'chapter-text-unavailable'; chapter.executionState = 'chapter-text-unavailable'
    job.missingChapter = chapter.number
    job.reason = `第${chapter.number}章未返回可用正文，未进入后续校验或采纳；批次已暂停：${projectModelFailure({code}).reason}`
    persist(); return false
  }
  // A cached preview rejected before dispatch is recoverable by the service.
  // Do not validate/publish the old chapter and return success first: that
  // hides the rejection and prevents the frozen-request recovery from running.
  if (request.compilationId && chapter.generation?.code === 'PREVIEW_STALE' && chapter.generation.dispatched === false) {
    chapter.text = selected?.text ?? chapter.text; chapter.version = selected?.version ?? chapter.version
    chapter.state = 'pending'; chapter.executionState = 'generating'; chapter.generated = false
    job.reason = chapter.generation.reason
    persist(); return false
  }
  if (!selected && chapter.generation.complete && usableBody(chapter.generation.text,'stop')) { publish({ text: chapter.generation.text, version: chapter.generation.version, stage: 'generation', complete: true }); persist() }
  // A validation pass can complete a non-empty truncated fragment, but it
  // cannot repair a request that produced no text at all. Previously we still
  // created validation checkpoints in that case, counted them as skipped
  // (including budget skips), then replaced the useful generation error with
  // the generic "missing complete prose" message. Stop here so the author sees
  // the actual generation failure and the call metrics describe only work that
  // could have been attempted.
  if (!selected && !proseLength(chapter.text ?? '', job.targetLength, !!job.selection).actual &&
      ['failed', 'skipped'].includes(chapter.generation?.status)) {
    chapter.generated = false; chapter.state = 'chapter-text-unavailable'; chapter.executionState = 'chapter-text-unavailable'
    chapter.review = null; chapter.provisionalFacts = null; job.missingChapter = chapter.number
    const reason = chapter.generation.reason || '模型未返回正文'
    job.reason = `第${chapter.number}章生成失败，未进入校验；批次已暂停：${reason}`
    persist(); return false
  }
  for (let round = 1; round <= policy.rounds; round++) {
    if (control.stop) return false
    const existing = chapter.validationRounds.find(s => s.round === round)
    if (existing) {
      if (['running', 'returned'].includes(existing.status)) { existing.status = 'unknown'; existing.reason = '宿主中断，本轮状态未知；不重复调用'; if(selected)publish(selected);persist() }
      if (existing.complete && usableBody(chapter.selectedVersion?.text,'stop')) selected = chapter.selectedVersion
      continue
    }
    const fullText = selected?.text ?? chapter.generation.text ?? chapter.text ?? ''
    const text = job.selection ? fullText.slice(job.selection.from, fullText.length - (job.selection.text.length - job.selection.to)) : fullText
    const inputHash = sha256Text(text)
    const step = { id: `${job.id}:${chapter.number}:validation:${round}:${inputHash}:${job.attempt ?? 0}`, round, inputHash, inputVersion: sha256Text(fullText), before: proseLength(text, job.targetLength, !!job.selection), raw: '' }
    chapter.validationRounds.push(step); chapter.executionState = `validation-${round}`
    if (!step.before.actual) {
      Object.assign(step, {status:'skipped',dispatched:false,reason:'没有可供校验补全的正文片段',finishedAt:new Date().toISOString()})
      persist(); continue
    }
    const validationInput = { ...request, kind: 'prose-validation', taskType: 'review', mode: 'revise', contractId: 'prose-validation-v1', compilationId: undefined, contextProfile: undefined,
      frozenEnvironment: job.frozenEnvironments?.review,
      continuation: undefined, rewriteSource: undefined, selection: job.selection ? { ...job.selection, text: fullText, to: job.selection.from + text.length } : undefined,
      validationInput: { text, inputHash, incomplete: !selected, round, scope:job.selection?'selection':'chapter', protectedBefore:job.selection?.text.slice(0,job.selection.from),protectedAfter:job.selection?.text.slice(job.selection.to),length: step.before, previous: chapter.validationRounds.filter(s => s.round < round).map(s => ({ round: s.round, status: s.status, issues: s.issues, changes: s.changes, remaining: s.remaining, decisions: s.decisions })), originalHash: chapter.generation.version, originalLength: proseLength(chapter.generation.text, job.targetLength, !!job.selection), originalDifferences:round===2&&chapter.generation.text!==fullText?changedPassages(chapter.generation.text??'',fullText):undefined },
      task: taskDescriptor({ kind: 'prose-validation', volume: job.volume, number: chapter.number, mode: 'revise', instructions: job.instructions, targetLength: job.targetLength, contractId: 'prose-validation-v1' }) }
    await call(step, validationInput, true)
    if (control.stop) return false
    if (step.status === 'returned') {
      try {
        const accepted = acceptProseValidation(step.raw, { text, inputHash, complete: !!selected, finish: step.finish, streamDiagnostics:step.streamDiagnostics, sources: request.evidenceSources, selection: job.selection,target:{volume:job.volume,number:chapter.number} })
        const body = job.selection ? job.selection.text.slice(0, job.selection.from) + accepted.text + job.selection.text.slice(job.selection.to) : accepted.text
        step.text = body; step.version = sha256Text(body); step.complete = true; step.status = accepted.changed ? 'revised' : 'unchanged'
        Object.assign(step, { issues: accepted.issues, changes: accepted.changes, remaining: accepted.remaining, decisions: accepted.decisions, after: proseLength(accepted.text, job.targetLength, !!job.selection) })
        publish({ text: body, version: step.version, stage: `validation-${round}`, complete: true })
        // Facts belong only to this exact final body. A later valid unchanged response also replaces them.
        chapter.review = { ...accepted.review, sourceHash: step.version, summary: body.slice(-1600) }
        chapter.provisionalFacts = { ...chapter.review, adopted: false }
      } catch (error) { step.status = 'failed'; step.reason = error.message; step.code=error.code }
    }
    if(!step.complete&&selected)publish(selected)
    persist()
    if (['MODEL_REFUSAL','MODEL_INPUT_MISSING','CONTENT_FILTER'].includes(step.code)) break
  }
  if (!selected) {
    chapter.generated = false; chapter.state = 'chapter-text-unavailable'; chapter.executionState = 'chapter-text-unavailable'
    chapter.review = null; chapter.provisionalFacts = null; job.missingChapter = chapter.number
    job.reason = `第${chapter.number}章没有完整可用正文，批次已暂停；请重新生成或继续补全本章`
    persist(); return false
  }
  delete chapter.continuation
  chapter.selectedVersion = selected; chapter.text = selected.text; chapter.version = selected.version
  chapter.state = 'completed'; chapter.executionState = 'completed'; chapter.generated = true; chapter.needsReview = false
  chapter.length = proseLength(chapter.text, job.targetLength, !!job.selection)
  chapter.usedExisting = selected.stage === 'existing'
  if(chapter.usedExisting && !chapter.bufferCommit)publish(selected)
  if (chapter.review?.sourceHash !== chapter.version) {
    chapter.review = { status: 'advisory', sourceHash: chapter.version, summary: chapter.text.slice(-1600), facts: [], findings: [], suggestions: [] }
    chapter.provisionalFacts = { ...chapter.review, extraction: 'source-text', adopted: false }
  }
  delete job.missingChapter; persist(); return true
}

function changedPassages(before,after){
  let start=0,end=0
  while(start<before.length&&start<after.length&&before[start]===after[start])start++
  while(end<before.length-start&&end<after.length-start&&before[before.length-end-1]===after[after.length-end-1])end++
  // Optional comparison is bounded; the current draft itself is never truncated.
  return {offset:start,original:before.slice(start,before.length-end).slice(0,4000),revised:after.slice(start,after.length-end).slice(0,4000)}
}

export function proseCallStats(job) {
  const steps = job.chapters.flatMap(c => [c.generation, ...(c.outlineRequests??[]), ...(c.validationRounds ?? []), ...(c.previousAttempts ?? []).flatMap(a => [a.generation, ...(a.validationRounds ?? []), ...(a.outlineRequests??[])])]).filter(Boolean)
  return { planned: job.plannedRequests??job.chapters.length * (1 + job.validationPolicy.rounds + (job.validationPolicy.chapterOutline?1:0)) - (job.checkOnly ? 1 : 0),
    recorded: steps.filter(s => s.dispatched!==false&&!['imported', 'skipped', 'unknown'].includes(s.status)).length,
    unknown: steps.filter(s => s.status === 'unknown').length, failed: steps.filter(s => s.status === 'failed').length, skipped: steps.filter(s => s.status === 'skipped').length }
}
