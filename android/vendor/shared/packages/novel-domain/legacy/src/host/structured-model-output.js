// Accept a complete terminal JSON object after a model's explanation, without
// repairing damaged JSON or choosing between multiple task results.
// Result wrappers are transport syntax emitted by a function/tool-capable
// host. Keep the tag vocabulary deliberately narrow: arbitrary XML-looking
// text (especially <think>...</think>) is model content and must continue
// through the normal structured-output parser instead of being unwrapped.
const resultEnvelope = /^(?:<((?:(?:functions|function)\.)?(?:submit_[A-Za-z][\w.-]*|response|result|tool[_ -]?call|function[_ -]?call))>|\[\s*(?:tool[_ -]?call|function[_ -]?call)\s*\])\s*([\s\S]*?)\s*(?:<\/\1>|\[\s*\/(?:tool[_ -]?call|function[_ -]?call)\s*\])$/i

/**
 * Some session hosts expose a declared result call as text surrounded by a
 * function envelope. The envelope is transport syntax, not part of the JSON.
 * Only the standard function/tool wrappers are removed; arbitrary XML remains
 * ordinary model text and is therefore still rejected when it follows JSON.
 */
function unwrapResultEnvelope(text) {
  const match = resultEnvelope.exec(String(text).trim())
  return match ? match[2].trim() : String(text).trim()
}

export function parseStructuredModelOutput(text, {label='结果', matchesResult=()=>true, retainedMessage='原回复已保留', combineResults, recoverTruncated=false}={}) {
  let body = unwrapResultEnvelope(text)
  const unfenced = body.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  try { return JSON.parse(unfenced) } catch {}
  body = body.replace(/^(?:\s*(?:<think>[\s\S]*?<\/think>|<｜begin▁of▁thinking｜>[\s\S]*?<｜end▁of▁thinking｜>))+/i, '').trim()
  const roots = []
  const separator=(from,to)=>/^(?:\s|```(?:json)?)*$/i.test(body.slice(from,to))
  function combine(end,tail){
    if(!combineResults||!separator(roots.at(-1)?.end??0,end)||
        !roots.every((root,i)=>matchesResult(root.value)&&separator(roots[i-1]?.end??0,root.start)))return null
    const values=roots.map(root=>root.value)
    if(tail)values.push(tail)
    return values.length?combineResults(values):null
  }
  for (let start = 0; start < body.length; start++) {
    if (body[start] !== '{') continue
    if (!/^\{\s*(?:"|\})/.test(body.slice(start))) continue
    const stack = []; let quoted = false, escaped = false, end = -1, mismatched=false, lastCompleteArrayObject=0
    for (let i = start; i < body.length; i++) {
      const char = body[i]
      if (quoted) {
        if (escaped) escaped = false
        else if (char === '\\') escaped = true
        else if (char === '"') quoted = false
      } else if (char === '"') quoted = true
      else if (char === '{' || char === '[') stack.push(char)
      else if (char === '}' || char === ']') {
        if (stack.pop() !== (char === '}' ? '{' : '[')) {mismatched=true;break}
        if (!stack.length) { end = i + 1; break }
        if(recoverTruncated&&char==='}'&&stack.length===2&&stack[1]==='[')lastCompleteArrayObject=i+1
      }
    }
    if (end < 0) {
      if(recoverTruncated&&!mismatched){
        let tail
        // Close the array immediately after its last complete entry. The
        // caller still checks that this is a candidate array with stable IDs.
        if(lastCompleteArrayObject)try{const value=JSON.parse(body.slice(start,lastCompleteArrayObject)+']}');if(matchesResult(value))tail=value}catch{}
        const partial=combine(start,tail)
        if(partial)return partial
      }
      throw Error(`${label} JSON 不完整或括号不匹配，请复核或重新生成；${retainedMessage}`)
    }
    try { roots.push({ value: JSON.parse(body.slice(start, end)), start, end }) } catch {}
    start = end - 1
  }
  const terminal = roots.find(root => /^(?:\s*```)?\s*$/.test(body.slice(root.end)))
  if (!terminal) throw Error(`回复末尾没有完整的${label} JSON，请补齐 JSON 或重新生成；${retainedMessage}`)
  if (roots.some(root => root !== terminal && matchesResult(root.value))) {
    const combined=combine(body.length)
    if(combined)return combined
    throw Error(`回复包含多份${label} JSON，请保留要使用的一份后再保存`)
  }
  return terminal.value
}
