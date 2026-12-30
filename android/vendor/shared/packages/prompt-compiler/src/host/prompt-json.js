/** Stable JSON text across runtime storage round trips; array order stays meaningful. */
export function promptJson(value){
  return JSON.stringify(value??null,(_key,item)=>{
    if(!item||typeof item!=='object'||Array.isArray(item))return item
    return Object.fromEntries(Object.keys(item).sort().map(key=>[key,item[key]]))
  })
}
