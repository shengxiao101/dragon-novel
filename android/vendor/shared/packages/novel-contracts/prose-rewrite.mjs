import {responseRefusalCode,stripLeadingModelReasoning,hasLeadingModelReasoning} from './model-response.mjs'

/** A short real fragment remains a source; placeholders and failure notices do not. */
export function selectRewriteSource(value,targetLength=2500) {
  const none={kind:'none',mode:'generate',source:undefined}
  if(typeof value!=='string'||responseRefusalCode(value))return none
  const source=stripLeadingModelReasoning(value),text=source.trim()
  if(!text||hasLeadingModelReasoning(source)||!/[\p{L}]/u.test(text))return none
  if(/^(?:待写|待创作|暂无正文|正文待生成|暂无内容|未开始|占位|TODO|TBD|placeholder)$/iu.test(text))return none
  if(/^(?:#{1,6}\s*)?第\s*[\d〇零一二三四五六七八九十百千万]+\s*章\s*[：:。.]?$/u.test(text))return none
  try{const value=JSON.parse(text.replace(/^```json\s*/i,'').replace(/\s*```$/,''));if(value&&typeof value==='object'&&(value.error||value.protocol||value.findings&&value.facts))return none}catch{}
  const length=Array.from(source).filter(char=>!/\p{White_Space}/u.test(char)).length
  return {kind:length<targetLength?'fragment':'complete',mode:'revise',source}
}
