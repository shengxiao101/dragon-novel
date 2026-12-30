import {stripLeadingModelReasoning,hasLeadingModelReasoning} from '../../../../novel-contracts/model-response.mjs'
import { sha256Text } from '../lib/hashing.js'
import { parseStructuredModelOutput } from './structured-model-output.js'
import { normalizeWorkflowReview } from './workflow-v2-review.js'
import {responseRefusalCode,assertNotModelRefusal,ModelRequestError,projectModelFailure} from '../runtime/model-failure.js'

export const visibleCharacters = text => Array.from(String(text ?? '')).filter(c => !/\p{White_Space}/u.test(c)).length
export const proseLength = (text, target, selection = false) => ({ version: 'visible-codepoints-v1', actual: visibleCharacters(text), target: selection ? null : target, deficit: selection ? 0 : Math.max(0, target - visibleCharacters(text)) })
export const usableBody = (text, finish) => typeof text === 'string' && finish === 'stop' && !hasLeadingModelReasoning(text) && visibleCharacters(extractGeneratedProse(text)) > 0 && !responseRefusalCode(text)
// Only strip a standalone model preamble, never a character's quoted dialogue.
const withoutAnswerHeading = text => text.replace(/^\s*好的[，,]\s*这是(?:你|您)(?:需求|需要|要求)的最终输出[：:][ \t]*\r?\n(?:[ \t]*\r?\n)*/u,'')
function proseAfterReasoning(raw){
  const body=stripLeadingModelReasoning(raw)
  if(!hasLeadingModelReasoning(body))return withoutAnswerHeading(body)
  // Some replies repeat the opening token instead of emitting an end token.
  // Require exactly two markers and an explicit transition on its own line.
  const marker='<｜begin▁of▁thinking｜>'
  const parts=body.trimStart().split(marker)
  if(parts.length!==3||parts[0]||!parts[1].trim()||/<｜|<\/?(?:think|prewrite)>/iu.test(parts[2]))return ''
  const answer=/^\s*好的[，,][ \t]*正文开始[。:：][ \t]*\r?\n(?:[ \t]*\r?\n)+/u.exec(parts[2])
  return answer ? parts[2].slice(answer[0].length) : ''
}
export function extractGeneratedProse(raw,{preserveLeadingWhitespace=false,preserveTrailingWhitespace=false}={}){
  let body=proseAfterReasoning(raw)
  if(!preserveLeadingWhitespace)body=body.trimStart()
  if(!preserveTrailingWhitespace)body=body.trimEnd()
  if(hasLeadingModelReasoning(body))return ''
  const fenced=/^\s*```(?:text|markdown)?[ \t]*\r?\n([\s\S]*?)\r?\n```\s*$/i.exec(body)
  if(fenced){body=proseAfterReasoning(fenced[1]);if(hasLeadingModelReasoning(body))return '';if(!preserveLeadingWhitespace)body=body.trimStart();if(!preserveTrailingWhitespace)body=body.trimEnd()}
  if(hasLeadingModelReasoning(body))return ''
  try{const value=JSON.parse(body);if(value&&typeof value==='object'&&(value.error||value.protocol||value.findings&&value.facts))return ''}catch{}
  return body
}
const strings = value => (Array.isArray(value) ? value : []).filter(s => typeof s === 'string').slice(0, 60).map(s => s.slice(0, 4000))

export function validationResponseError(raw,finish,streamDiagnostics) {
  const refusal = responseRefusalCode(raw)
  if (finish !== 'cancelled' && (refusal || finish === 'content_filter')) return new ModelRequestError(projectModelFailure({code:refusal || 'CONTENT_FILTER'}))
  if (finish !== 'stop') {
    const characters=String(raw??'').length
    const detail=finish==='length'?'校验达到模型输出 Token 上限':finish==='cancelled'?'校验请求已取消':`校验未收到正常结束事件；已接收 ${characters} 字符${streamDiagnostics?.reasoningCharacters>0?`，另有 ${streamDiagnostics.reasoningCharacters} 字符推理内容`:''}`
    return Object.assign(new Error(`${detail}，本轮回退并保留上一可用正文`),{code:finish==='length'?'OUTPUT_LIMIT_REACHED':finish==='cancelled'?'CANCELLED':'VALIDATION_STREAM_INCOMPLETE'})
  }
  if(!String(raw??'').trim())return Object.assign(new Error('校验未返回修订正文或报告，本轮回退并保留上一可用正文'),{code:'VALIDATION_EMPTY_RESPONSE'})
  return null
}
function parseValidationReport(raw) {
  try {
    return parseStructuredModelOutput(raw, { label: '正文校验修订', matchesResult: v => v?.protocol === 'prose-validation-v1', retainedMessage: '上一可用正文已保留' })
  } catch (error) {
    // Some streams insert a continuation marker into the last fact's certainty.
    // Only discard that fact when the entire rest is one intact JSON document.
    // Never alter prose, close a truncated object or infer a missing certainty.
    const tail = /"certainty"\s*:\s*"[a-z_]*"\s*<<<AUTO_CONTINUE>>>"\s*}\s*]\s*}\s*$/
    if (!tail.test(raw)) throw error
    let report
    try { report = JSON.parse(raw.replace(tail, '"certainty":null}]}')) } catch { throw error }
    if (!Array.isArray(report?.facts) || report.facts.at(-1)?.certainty !== null ||
        Object.keys(report).at(-1) !== 'facts') throw error
    report.facts.pop()
    return report
  }
}

export function acceptProseValidation(raw, { text, inputHash, complete, finish, streamDiagnostics, sources = [], selection, lockedTexts = [],target }) {
  const failure=validationResponseError(raw,finish,streamDiagnostics)
  if(failure)throw failure
  const value = parseValidationReport(raw)
  if (value?.protocol !== 'prose-validation-v1' || value.inputHash !== inputHash || typeof value.changed !== 'boolean') throw Error('校验协议或输入版本不匹配，本轮回退')
  if (!value.changed && (!complete || value.text !== undefined && value.text !== text)) throw Error('保持原文响应夹带修改稿或不能补全片段，本轮回退')
  if (value.changed && typeof value.text !== 'string') throw Error('校验未返回可用正文，本轮回退')
  const result = value.changed ? withoutAnswerHeading(value.text) : text
  assertNotModelRefusal(result)
  if (!usableBody(result, finish)) throw Error('校验未返回可用正文，本轮回退')
  if (!complete && result.replace(/\s/gu,'') === text.replace(/\s/gu,'')) throw Error('校验原样返回未完成片段，本轮回退')
  if (selection && (result === selection.text || [selection.text.slice(0, selection.from),selection.text.slice(selection.to)].some(outside=>outside.length>=20&&result.includes(outside)))) throw Error('选段响应包含受保护的段外正文，本轮回退')
  if (lockedTexts.some(quote => text.includes(quote) && !result.includes(quote))) throw Error('校验修改了锁定原句，本轮回退')
  const issues = (Array.isArray(value.issues) ? value.issues : []).slice(0, 100).filter(i => i && typeof i.message === 'string').map(i => {
    const evidence = (Array.isArray(i.evidence) ? i.evidence : []).filter(e => sources.some(s => s.id === e?.sourceId && s.version === e.version && timelyEvidence(s,target) && typeof e.quote === 'string' && e.quote.trim() && (s.content ?? s.text ?? '').includes(e.quote)))
    const quoted = typeof i.currentQuote === 'string' && i.currentQuote.trim() && (text.includes(i.currentQuote) || result.includes(i.currentQuote))
    return { category: String(i.category ?? 'suggestion'), message: i.message.slice(0, 4000), evidence, currentQuote: quoted ? i.currentQuote : null, confidence: evidence.length && quoted ? 'sourced' : 'uncertain' }
  })
  const records=list=>(Array.isArray(list)?list:[]).filter(v=>v&&typeof v==='object'&&!Array.isArray(v))
  const normalized = normalizeWorkflowReview({...value,facts:records(value.facts).filter(f=>!f.characterId||sources.some(s=>s.characterId===f.characterId)),findings:[],suggestions:records(value.suggestions)}, result)
  // Unverifiable model summaries cannot replace the actual branch ending.
  return { text: result, version: sha256Text(result), changed: value.changed, issues, changes: strings(value.changes), remaining: strings(value.remaining), decisions: strings(value.decisions),
    review: { ...normalized, summary: result.slice(-1600), status: 'advisory', findings: issues.map(i => ({ ...i, kind: 'suggestion' })) } }
}

function timelyEvidence(source,target){
  if(!target||!source.volume)return true
  const order=Number(source.volume.split('-')[1])-Number(target.volume.split('-')[1])
  if(order>0)return false
  if(order<0)return true
  if(source.type==='unit-memory')return Number(source.number)*15<target.number
  if(source.type==='prose')return Number(source.number)<target.number
  return true
}
