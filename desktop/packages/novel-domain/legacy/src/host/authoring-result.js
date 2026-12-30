/** Extract one complete result without guessing how to repair broken JSON. */
export function parseAuthoringResult(raw) {
 const invalid=()=>Object.assign(new Error('未能识别唯一、完整的阶段结果。原始回复已保留；请识别已有结果或重新生成，并要求只返回本阶段 JSON。'),{code:'AUTHORING_RESULT_INVALID'})
 if(typeof raw!=='string'||Buffer.byteLength(raw)>2*1024*1024)throw invalid()
 const results=[],lower=raw.toLowerCase();let start=-1,stack=[],quoted=false,escaped=false
 for(let i=0;i<raw.length;i++) {
  const ch=raw[i]
  if(!stack.length) {
   const tag=raw.slice(i,i+12).match(/^<(think|analysis)>/i)
   if(tag){const end=lower.indexOf(`</${tag[1].toLowerCase()}>`,i+tag[0].length);if(end<0)throw invalid();i=end+tag[1].length+2;continue}
   if(ch!=='{'&&ch!=='[')continue
   // Prose such as [P1] and {原有承诺} is not a JSON container.
   const next=raw.slice(i+1).trimStart()[0]
   if(ch==='{'&&next!=='"'&&next!=='}')continue
   if(ch==='['&&!['{','[','"',']','-','0','1','2','3','4','5','6','7','8','9','t','f','n'].includes(next))continue
   start=i;stack.push(ch);quoted=false;escaped=false;continue
  }
  if(quoted){if(escaped)escaped=false;else if(ch==='\\')escaped=true;else if(ch==='"')quoted=false;continue}
  if(ch==='"'){quoted=true;continue}
  if(ch==='{'||ch==='['){stack.push(ch);if(stack.length>256)throw invalid();continue}
  if(ch!=='}'&&ch!==']')continue
  if(stack.pop()!==(ch==='}'?'{':'['))throw invalid()
  if(stack.length)continue
  let value
  try{value=JSON.parse(raw.slice(start,i+1))}catch{if(raw.slice(start,i+1).includes('"answers"'))throw invalid();continue}
  // Do not promote a result embedded in an array, or choose between several results.
  if(Array.isArray(value)){if(value.some(v=>v&&typeof v==='object'&&Object.hasOwn(v,'answers')))throw invalid();continue}
  if(value&&Object.hasOwn(value,'answers'))results.push(value)
 }
 if(stack.length||results.length!==1)throw invalid()
 const result=results[0]
 if((Object.hasOwn(result,'discussion')&&typeof result.discussion!=='string')||!result.answers||typeof result.answers!=='object'||Array.isArray(result.answers))throw invalid()
 return {...result,discussion:result.discussion??''}
}
