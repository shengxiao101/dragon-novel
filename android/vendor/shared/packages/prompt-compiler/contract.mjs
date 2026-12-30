const failure=message=>Object.assign(Error(message),{code:'PROMPT_INPUT_INVALID'})
export function assertKeys(value,keys,label){
  if(!value||typeof value!=='object'||Array.isArray(value))throw failure(`${label}必须是对象`)
  for(const key of Object.keys(value))if(!keys.includes(key))throw failure(`${label}.${key}不属于已支持字段`)
}
/** One bounded traversal. Avoid allocating a second serialized copy just to measure input. */
export function assertData(value,{optional=false,limit=32*1024*1024}={}){
  let bytes=0;const ancestors=new Set()
  const visit=(item,path,depth)=>{
    if(depth>40)throw failure('提示词快照嵌套过深')
    if(item===undefined&&optional)return
    if(item===null||typeof item==='boolean'){bytes+=5;return}
    if(typeof item==='number'&&Number.isFinite(item)){bytes+=24;return}
    if(typeof item==='string'){bytes+=Buffer.byteLength(JSON.stringify(item));if(bytes>limit)throw failure('提示词快照超过32 MiB');return}
    if(!item||typeof item!=='object'||(!Array.isArray(item)&&Object.getPrototypeOf(item)!==Object.prototype&&Object.getPrototypeOf(item)!==null))throw failure(`${path}必须是可序列化资料`)
    if(ancestors.has(item))throw failure('提示词快照不能循环引用')
    ancestors.add(item);bytes+=2
    for(const [key,child]of Object.entries(item)){
      const boundary=path==='$'||path==='$.input'||/(?:^|\.)(?:profile|worldbook)$/.test(path)
      if(boundary&&['root','sessionId','apiKey','api_key'].includes(key))throw failure(`${path}.${key}不属于提示词编译输入`)
      bytes+=Buffer.byteLength(key)+4;visit(child,`${path}.${key}`,depth+1)
      if(bytes>limit)throw failure('提示词快照超过32 MiB')
    }
    ancestors.delete(item)
  }
  visit(value,'$',0)
}
export function assertEnvironment(value){
  const time=typeof value?.time==='string'?value.time:value?.time?.iso
  if(typeof time!=='string'||!Number.isFinite(Date.parse(time))||!Number.isInteger(value?.randomSeed))throw Object.assign(Error('提示词需要冻结的有效时间和整数随机种子'),{code:'PROMPT_ENVIRONMENT_REQUIRED'})
}
export const finalOptionKeys=['revision','environment','profile','outputLimit','worldbook','fixedBookIds','canonicalExclusions','previousBlockHashes','placementStrategy','responseContract','layoutState']
export const requestKeys=['contractVersion','task','sources','preset','profile','environment','outputLimit','generalGenerationRules','skills','worldbook','fixedBookIds','canonicalExclusions','previousBlockHashes','placementStrategy','responseContract','layoutState']
