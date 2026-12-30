import {mergeUsageSnapshot} from '../../../../novel-contracts/usage-snapshot.mjs'
import { sha256Text } from '../lib/hashing.js'
import { parseStructuredModelOutput } from './structured-model-output.js'
import {taskDescriptor} from './unified-prompt-builder.js'

function validateReview(value) {
  const record = entry => entry !== null && typeof entry === 'object' && !Array.isArray(entry)
  if (!record(value) || !Array.isArray(value.facts) || !Array.isArray(value.findings) ||
      !value.facts.every(record) || !value.findings.every(record) ||
      value.suggestions !== undefined && (!Array.isArray(value.suggestions) || !value.suggestions.every(record))) {
    throw Error('正文检查结果格式无效：需要 JSON 对象及 facts、findings 数组，条目须为对象；正文已保留，可恢复检查')
  }
  return value
}

/** Model assertions become usable facts only with a literal source quote. */
export function normalizeWorkflowReview(value, text, previousFacts = []) {
  const facts = (Array.isArray(value?.facts) ? value.facts : []).slice(0, 200).filter(f => typeof f?.quote === 'string' && f.quote.trim() && text.includes(f.quote)).map(f => ({
    entity: String(f.entity ?? ''), characterId: /^char-[\w-]+$/.test(f.characterId) ? f.characterId : undefined,
    field: String(f.field ?? ''), value: Array.isArray(f.value) ? f.value.map(String) : String(f.value ?? ''), quote: f.quote,
    operation: ['set','add','remove'].includes(f.operation) ? f.operation : 'set',
    targetCharacterId: /^char-[\w-]+$/.test(f.targetCharacterId) ? f.targetCharacterId : undefined,
    certainty: ['hypothesis','negated'].includes(f.certainty) ? f.certainty : 'asserted', confirmed: f.confirmed !== false,
    decision:f.decision==='excluded'?'excluded':undefined,
  }))
  const findings = (Array.isArray(value?.findings) ? value.findings : []).slice(0, 100).filter(f=>f&&typeof f==='object').map(f => {
    const prior = previousFacts.find(p => p.chapterId === f.previousChapterId)
    const sourced = !!(typeof f.currentQuote==='string'&&typeof f.previousQuote==='string'&&f.currentQuote.trim() && f.previousQuote.trim() && text.includes(f.currentQuote) && prior?.text?.includes(f.previousQuote))
    return { message: String(f.message ?? ''), kind: f.kind === 'contradiction' && sourced ? 'continuity' : 'suggestion', sourced,
      currentQuote: sourced ? f.currentQuote : null, previousQuote: sourced ? f.previousQuote : null, previousChapterId: sourced ? f.previousChapterId : null }
  })
  const suggestions=(Array.isArray(value?.suggestions)?value.suggestions:[]).slice(0,30).filter(c=>['character','world','setting'].includes(c?.type)&&typeof c.title==='string'&&c.title.trim()&&typeof c.content==='string'&&c.content.trim()&&typeof c.quote==='string'&&c.quote.trim()&&text.includes(c.quote)).map(c=>({type:c.type,title:c.title.trim(),content:c.content,quote:c.quote}))
  return { sourceHash: sha256Text(text), summary: String(value?.summary ?? text.slice(-1600)).slice(0, 2000), facts, findings,
    usage:value?.usage?Object.fromEntries(Object.entries(value.usage).filter(([,v])=>Number.isFinite(v)&&v>=0)):undefined,
    suggestions,
    status: findings.some(f => f.kind === 'continuity') ? 'needs-author' : 'advisory' }
}
export function createWorkflowReviewer(generate) {
  return async (input, cancellation) => {
    let text = '', finish = '',usage={}
    // Older injected reviewers consume `context` as a diagnostic/read-only
    // view. Never forward it to the unified request compiler, where a
    // caller-supplied full context is intentionally rejected.
    const {context: legacyContext, ...requestInput} = input
    // The prose request carries `prose-v1` for its original generation.  A
    // continuity review is a new task and must select its own registered
    // contract rather than combining kind=review with the prose contract id.
    const reviewInput={ ...requestInput, kind: 'review', taskType: 'review', mode:'review', blueprintMode:undefined, contractId: 'review-v1', selection: undefined, compilationId:undefined, preview:false, contextProfile:undefined,
      task:taskDescriptor({kind:'review',phase:input.phase,volume:input.volume,unit:input.unit,number:input.number,
        mode:'review',instructions:input.instructions??'检查当前章节连续性',targetLength:input.targetLength,contractId:'review-v1'}) }
    for await (const chunk of generate(reviewInput, cancellation)) {
      if(chunk.requestReset){text='';finish='';usage=undefined}
      if(chunk.diagnostics)input.onDiagnostics?.(chunk.diagnostics)
      if(chunk.usage){usage=mergeUsageSnapshot(usage,chunk.usage);input.onUsage?.(usage)}
      text += chunk.text ?? ''; if (chunk.finish_reason) finish = chunk.finish_reason
    }
    if (finish !== 'stop') throw Error('正文检查未完成，正文已保留，可恢复检查')
    // Validate the model response before projecting it. Stored author decisions
    // and older advisory records may legitimately contain no extracted facts.
    const value = validateReview(parseStructuredModelOutput(text, {label:'正文检查结果',matchesResult:value=>value?.facts!==undefined||value?.findings!==undefined,retainedMessage:'正文已保留，可恢复检查'}))
    return {...value,usage}
  }
}
