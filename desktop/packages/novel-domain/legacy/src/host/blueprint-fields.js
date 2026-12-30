import {GATE_FIELDS,REFINEMENT_ROUNDS,ROLE_STATE_FIELDS,DRIVER_AXES,TYPE_PROFILES} from '../story-bible/p6-state.js'
import {CHARACTER_CARD_FIELDS} from '../story-bible/volume-audit.js'
import {entityIdOf} from '../story-bible/object-paths.js'
export const LENGTH_OPTIONS=[{value:'8×120',label:{zh:'8 卷 × 每卷 120 章',en:'8 volumes × 120 chapters'}},{value:'8×60',label:{zh:'8 卷 × 每卷 60 章',en:'8 volumes × 60 chapters'}},{value:'6×100',label:{zh:'6 卷 × 每卷 100 章',en:'6 volumes × 100 chapters'}}]
export function parseLengthPlan(value){
 const text=String(value??''),m=text.match(/(\d+)\s*[×xX*]\s*(\d+)/)||text.match(/(\d+)\s*卷[^\d]*(\d+)\s*章/)
 return m&&+m[1]>0&&+m[1]<=64&&+m[2]>0&&+m[2]<=2000?{volumes:+m[1],chaptersPerVolume:+m[2],totalChapters:+m[1]*+m[2]}:null
}
export function planningEditorMetadata(phase,packet){
 if(!/^P6[abcd]$/.test(phase))throw Error('无效的卷纲阶段。')
 const proposed=packet.proposed_fields??{}
 let keys=phase==='P6a'?[...GATE_FIELDS.P6a,'角色状态卡','主驱动轴','主类型配置','追读契约']:phase==='P6b'?REFINEMENT_ROUNDS[Math.max(0,Math.min(3,(packet.refinement_round??1)-1))][2]:phase==='P6c'?Object.hasOwn(proposed,'本批章节')?['本批章节']:Object.keys(proposed):[]
 const defaults={...proposed}
 if(phase==='P6a'){
  defaults.卷级承诺='';defaults.阶段目标=''
  defaults.角色状态卡=Object.fromEntries([...new Set((packet.source_ids??[]).filter(id=>id.startsWith('CHAR-')).map(entityIdOf))].map(id=>[id,Object.fromEntries([...ROLE_STATE_FIELDS.slice(1),...CHARACTER_CARD_FIELDS].map(key=>[key,'']))]))
  defaults.主类型配置='稳健成长流';defaults.主驱动轴=DRIVER_AXES.slice(0,3)
 }
 const clean=v=>typeof v==='string'&&/^待作者/.test(v)?'':Array.isArray(v)?v.map(clean):v&&typeof v==='object'?Object.fromEntries(Object.entries(v).map(([k,x])=>[k,clean(x)])):v
 return {phase,title:phase,round:packet.refinement_round??null,unit:packet.next_unit_number??null,question:packet.review_questions?.[0]?.question??'',fields:keys.map(key=>({key,label:{zh:key,en:key},required:(GATE_FIELDS[phase]??[]).includes(key)||phase==='P6b',type:typeof defaults[key]==='object'?'structured':'text',template:clean(defaults[key]??''),...(key==='主类型配置'?{options:Object.keys(TYPE_PROFILES).map(value=>({value,label:{zh:value,en:value}}))}:{}),hint:{zh:'填写本步的具体结果；AI 可补齐空项并润色已有内容。',en:'Describe this step. AI fills blanks and polishes existing text.'}}))}
}
export function enrichWizardFields(phase,fields){
 const mapping=phase==='P1'?{读者承诺:{promise_id:'promise_id',承诺内容:'承诺内容',建立位置:'建立位置',兑现窗口:'兑现窗口',兑现证据:'兑现证据',关联剧情线:'关联剧情线'}}:phase==='P2'?{核心角色:{姓名:'主角姓名',稳定ID:'主角稳定 ID',欲望:'主角欲望',缺口:'主角缺口',对手与反制:'对手与反制',失败代价:'失败代价',成功代价:'成功代价'}}:{}
 const order=phase==='P1'?['承诺内容','建立位置','兑现窗口','兑现证据','关联剧情线','promise_id','读者承诺']:phase==='P2'?['主角姓名','主角欲望','主角缺口','对手与反制','失败代价','成功代价','主角稳定 ID','核心角色']:fields.map(f=>f.key)
 return fields.map(f=>({...f,singleLine:['题材','目标读者','主角姓名','promise_id','主角稳定 ID'].includes(f.key),...(mapping[f.key]?{mirrors:mapping[f.key],additional:true}:{}),...(phase==='P0'&&f.key==='篇幅假设'?{options:LENGTH_OPTIONS}:{}),...(phase==='P1'&&f.key==='承诺内容'?{required:true}:{}),...(phase==='P2'&&f.key==='主角姓名'?{required:true}:{})})).sort((a,b)=>order.indexOf(a.key)-order.indexOf(b.key))
}
export function validatePlanningAnswers(metadata,answers){
 if(!answers||typeof answers!=='object'||Array.isArray(answers)||Buffer.byteLength(JSON.stringify(answers))>1024*1024)throw Error('卷纲草稿须为不超过 1 MiB 的字段对象。')
 const allowed=new Set(metadata.fields.map(f=>f.key))
 const visit=(value,depth=0)=>{if(depth>16)throw Error('卷纲字段嵌套过深。');if(typeof value==='string'||typeof value==='number'||typeof value==='boolean'||value===null)return;if(!value||typeof value!=='object')throw Error('卷纲字段内容无效。');if(Array.isArray(value)&&value.length>128)throw Error('条目数量超过上限。');for(const[key,child]of Object.entries(value)){if(['__proto__','constructor','prototype'].includes(key))throw Error('卷纲字段名称无效。');visit(child,depth+1)}}
 for(const[key,value]of Object.entries(answers)){if(!allowed.has(key))throw Error(`本阶段不可编辑字段：${key}`);visit(value)}
 return structuredClone(answers)
}
