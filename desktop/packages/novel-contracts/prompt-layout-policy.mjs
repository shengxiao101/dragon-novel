export const PROMPT_LAYOUT_V3='instruction-reference-v3'
export const SYSTEM_SEMANTICS=['unknown','single-leading','cumulative','replace-in-history']
export function resolveSystemPolicy(value={}){
  const semantics=value.semantics??'unknown'
  if(!SYSTEM_SEMANTICS.includes(semantics))throw Error('不支持的系统指令语义')
  const evidence=typeof value.evidence==='string'?value.evidence.trim():''
  if(semantics!=='unknown'&&!evidence)throw Error('模型系统语义需要明确的能力依据')
  if(evidence.length>256)throw Error('模型能力依据不能超过256字符')
  return {semantics,evidence:evidence||'not-declared',version:1}
}
