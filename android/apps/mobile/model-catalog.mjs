const positive=values=>values.filter(v=>typeof v==='number'||typeof v==='string'&&/^\d+$/.test(v)).map(Number).filter(v=>Number.isSafeInteger(v)&&v>0&&v<=1e9);
export function catalogLimits(items){
 const byId=new Map();
 for(const item of items){
  if(typeof item?.id!=='string'||!item.id.trim()||item.id.length>256||/[\x00-\x1f\x7f]/.test(item.id))continue;
  const {id}=item,prev=byId.get(id)??{id};
  const contexts=positive([prev.contextLimit,item.context_length,item.context_window,item.max_context_length,item.contextLimit,item.top_provider?.context_length,item.limits?.context_length,item.limits?.context_window]).filter(v=>v>=512);
  const outputs=positive([prev.outputReserve,item.max_output_tokens,item.max_completion_tokens,item.outputReserve,item.top_provider?.max_completion_tokens,item.top_provider?.max_output_tokens,item.limits?.max_output_tokens]);
  byId.set(id,{id,contextLimit:contexts.length?Math.min(...contexts):undefined,outputReserve:outputs.length?Math.min(...outputs):undefined});
 }
 return [...byId.values()].sort((a,b)=>a.id.localeCompare(b.id));
}
export function applyCatalogLimits(model,record){
 const sources={...model.limitSources};
 const context=record.contextLimit??model.contextLimit;
 const output=record.outputReserve;
 const contextLimit=sources.contextLimit!=='manual'&&context>(sources.outputReserve==='manual'?model.outputReserve:0)?context:model.contextLimit;
 if(contextLimit===record.contextLimit&&sources.contextLimit!=='manual')sources.contextLimit='api';
 const fromApi=sources.outputReserve!=='manual'&&output>0&&output<contextLimit;
 const outputReserve=fromApi?output:model.outputReserve>=contextLimit?Math.max(1,Math.floor(contextLimit/4)):model.outputReserve;
 if(fromApi)sources.outputReserve='api';
 else if(outputReserve!==model.outputReserve)sources.outputReserve='compatible-default';
 return {...model,contextLimit,outputReserve,limitSources:sources};
}
