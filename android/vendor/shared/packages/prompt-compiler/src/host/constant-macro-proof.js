/** A deliberately narrow proof: local literal writes and subsequent reads in
 * one source block. External/global, nested, arithmetic and unknown macros
 * remain dynamic. Equality of two rendered samples is never evidence. */
export function constantLocalMacroProof(text){
  const known=new Set();let at=0,seen=false
  for(const match of String(text).matchAll(/\{\{([^{}]*)\}\}/g)){
    if(/[{}]/.test(String(text).slice(at,match.index)))return false
    at=match.index+match[0].length;seen=true
    const token=match[1].trim()
    if(token==='trim')continue
    const write=/^setvar::([A-Za-z_][A-Za-z0-9_]*)::([^{}:\r\n]*)$/.exec(token)
    if(write){known.add(write[1]);continue}
    const read=/^getvar::([A-Za-z_][A-Za-z0-9_]*)$/.exec(token)
    if(!read||!known.has(read[1]))return false
  }
  return seen&&!/[{}]/.test(String(text).slice(at))
}
