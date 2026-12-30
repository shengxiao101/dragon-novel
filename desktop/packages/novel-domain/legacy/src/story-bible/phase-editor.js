import { GATE_FIELDS, PHASES, PHASE_TITLES, PHASE_CORE_QUESTION, PHASE_QUESTIONS } from './p-phases.js'

const english = {
  题材:'Genre',目标读者:'Audience',一句话定位:'One-line premise',篇幅假设:'Length plan',语气:'Tone',非目标:'Exclusions',
  promise_id:'Promise ID',承诺内容:'Reader promise',建立位置:'Introduction',兑现窗口:'Payoff window',兑现证据:'Payoff evidence',关联剧情线:'Storyline',
  '主角稳定 ID':'Protagonist ID',主角姓名:'Protagonist name',主角欲望:'Desire',主角缺口:'Inner gap',对手与反制:'Opposition',失败代价:'Failure cost',成功代价:'Success cost',
  核心规则:'Core rules',规则边界:'Limits',规则代价:'Rule costs',资源循环:'Resource cycle',势力与信息差:'Factions and information',
  开局失衡状态:'Opening imbalance',首次不可逆选择:'First irreversible choice',中段重定义:'Midpoint change',阶段完成条件:'Milestones',结局方向:'Ending direction',
  谜团清单:'Mysteries',伏笔清单:'Foreshadowing',升级与资源账本:'Progression and resources',冲突账本:'Conflicts',审计阻塞项:'Blocking issues',
  读者承诺:'Reader promises',核心角色:'Core characters',世界规则:'World rules',势力条目:'Factions',主线转折:'Story turns',
  姓名:'Name',稳定ID:'Stable ID',欲望:'Desire',缺口:'Inner gap',编号:'ID',内容:'Content',边界:'Limits',代价:'Cost',资源:'Resource',信息差:'Information gap',
  节点:'Turn',选择:'Choice',剧情线:'Storyline title',剧情线编号:'Storyline ID',建立:'Setup',兑现:'Payoff',状态:'Status',关联:'References',问题:'Issue',处理:'Resolution',
}
const lists = {
  P1: {读者承诺:['promise_id','承诺内容','建立位置','兑现窗口','兑现证据','关联剧情线']},
  P2: {核心角色:['姓名','稳定ID','欲望','缺口','对手与反制','失败代价','成功代价']},
  P3: {世界规则:['编号','内容','边界','代价','资源'],势力条目:['编号','姓名','欲望','资源','信息差']},
  P4: {主线转折:['节点','选择','代价','剧情线','剧情线编号']},
  P5: {谜团清单:['编号','内容','建立','兑现','状态','关联'],伏笔清单:['编号','内容','建立','兑现','状态','关联'],升级与资源账本:['编号','内容','代价','兑现','状态','关联'],冲突账本:['编号','内容','代价','状态','关联'],审计阻塞项:['问题','处理']},
}
const examples={
  题材:['城市悬疑，以调查失踪案为核心。','Urban mystery about a disappearance.'],
  目标读者:['喜欢线索推理和角色成长的成年读者。','Adult readers who enjoy clues and character growth.'],
  一句话定位:['钟表匠失踪后，学徒发现城中每一只钟都停在同一分钟。','An apprentice investigates why every clock stopped when the clockmaker vanished.'],
  篇幅假设:['3 卷，每卷 30 章，每单元 5 章。','Three volumes, thirty chapters each, five chapters per unit.'],
  语气:['冷静克制，紧张感来自线索与选择。','Restrained tone, with tension from clues and choices.'],
  非目标:['不使用无代价复活，不用巧合解决核心谜团。','No cost-free resurrection or coincidence solving the mystery.'],
  promise_id:['PROMISE-RAIN（后续账本沿用此编号）。','PROMISE-RAIN, reused by subsequent ledgers.'],
  承诺内容:['最终说明钟表匠失踪的原因。','Reveal why the clockmaker disappeared.'],
  建立位置:['第一章：主角发现停摆的钟。','Chapter one, when the protagonist finds the stopped clock.'],
  兑现窗口:['第一卷结尾。','End of volume one.'],
  兑现证据:['找到本人，并以物证排除错误解释。','Find the clockmaker and rule out false theories with evidence.'],
  关联剧情线:['ARC-MAIN；填写已有剧情线的稳定编号。','ARC-MAIN; use the stable ID of an existing storyline.'],
  '主角稳定 ID':['CHAR-SHEN-V01；姓名改变时编号保持不变。','CHAR-SHEN-V01; keep the ID when the name changes.'],
  主角姓名:['沈砚。','Shen Yan.'],
  主角欲望:['找到失踪的师父。','Find the missing mentor.'],
  主角缺口:['不愿相信伙伴，凡事独自承担。','Distrusts allies and takes every burden alone.'],
  对手与反制:['城主封锁调查，主角从旧工坊寻找旁证。','The governor blocks the investigation; the apprentice seeks workshop records.'],
  失败代价:['失去最后一条线索，师父身份被定为叛徒。','Lose the final lead and leave the mentor branded a traitor.'],
  成功代价:['公开自身秘密，失去原有庇护。','Expose a personal secret and lose protection.'],
  核心规则:['计时术能回看一分钟，但不能改变已经发生的事。','Timecraft reveals the previous minute but cannot change it.'],
  规则边界:['只能在原地点使用，同一事件只能回看一次。','Works only at the original location, once per event.'],
  规则代价:['每次使用会失去一段私人记忆。','Every use costs a personal memory.'],
  资源循环:['记忆碎片换取计时许可，许可决定调查权限。','Memory fragments buy permits that determine access to investigation.'],
  势力与信息差:['钟塔议会知道停摆原因，工坊只掌握维修记录。','The council knows the cause; the workshop only has maintenance records.'],
  开局失衡状态:['师父失踪，学徒成为唯一嫌疑人。','The mentor vanishes and the apprentice becomes the sole suspect.'],
  首次不可逆选择:['公开证据，彻底失去城主保护。','Publish evidence and permanently lose the governor’s protection.'],
  中段重定义:['失踪并非绑架，而是主动隐藏真相。','The disappearance was a voluntary attempt to hide the truth.'],
  阶段完成条件:['找到当晚见证者，并排除两个错误解释。','Find a witness and rule out two false theories.'],
  结局方向:['揭开真相，但师徒关系无法回到过去。','Reveal the truth while changing the mentor relationship forever.'],
}
const label = key => ({zh:key==='promise_id'?'承诺编号':key==='剧情线'?'剧情线标题':key,en:english[key]??key})
export const STORYLINE_IDENTITY={
 titleField:'剧情线',idField:'剧情线编号',pattern:'^[\\p{L}\\p{N}_-]{1,96}$',reservedPattern:'^(con|prn|aux|nul|com\\d|lpt\\d)$',
 messages:{
  missingTitle:{zh:'主线转折第 {n} 条需要填写剧情线标题。',en:'Story turn {n} needs a storyline title.'},
  missingId:{zh:'主线转折第 {n} 条需要填写剧情线编号，例如 ARC-MAIN；同一剧情线复用编号。',en:'Story turn {n} needs a storyline ID, e.g. ARC-MAIN; reuse it for the same storyline.'},
  invalidId:{zh:'主线转折第 {n} 条的剧情线编号无效：请使用 1–96 个字母、数字、汉字、下划线或连字符，例如 ARC-MAIN；不能含路径、标点或系统保留名。',en:'Story turn {n} has an invalid storyline ID. Use 1–96 letters, numbers, underscores or hyphens, e.g. ARC-MAIN; no paths, punctuation or reserved names.'},
  titleConflict:{zh:'主线转折第 {n} 条与第 {first} 条共用剧情线编号 {id}，但标题不一致；请统一标题或使用不同编号。',en:'Story turn {n} shares storyline ID {id} with turn {first}, but their titles differ. Match the titles or use different IDs.'},
 },
}
export function isStableEntryId(value){return typeof value==='string'&&new RegExp(STORYLINE_IDENTITY.pattern,'u').test(value.trim())&&!new RegExp(STORYLINE_IDENTITY.reservedPattern,'i').test(value.trim())}
function normalizeStorylineTurns(rows){return rows.map(row=>Object.hasOwn(row,'剧情线编号')?{...row}:{...row,剧情线编号:isStableEntryId(row.剧情线)?row.剧情线:''})}
export function storylineTurnIssues(rows){
 if(!Array.isArray(rows))return []
 const issues=[],seen=new Map()
 rows.forEach((row,index)=>{
  if(!Object.values(row).some(value=>typeof value==='string'&&value.trim()))return
  const title=(row.剧情线??'').trim(),id=(row.剧情线编号??'').trim(),params={n:index+1}
  if(!title)issues.push({index,key:'剧情线',messageKey:'missingTitle',params})
  if(!id)issues.push({index,key:'剧情线编号',messageKey:'missingId',params})
  else if(!isStableEntryId(id))issues.push({index,key:'剧情线编号',messageKey:'invalidId',params})
  else if(title){const previous=seen.get(id);if(previous&&previous.title!==title)issues.push({index,key:'剧情线',messageKey:'titleConflict',params:{...params,first:previous.index+1,id}});else if(!previous)seen.set(id,{title,index})}
 })
 return issues
}
export function validateStorylineTurns(rows){
 if(!Array.isArray(rows))return []
 const normalized=normalizeStorylineTurns(rows),issues=storylineTurnIssues(normalized)
 if(issues.length){const reason=issues.map(issue=>STORYLINE_IDENTITY.messages[issue.messageKey].zh.replace(/\{(\w+)\}/g,(_,key)=>String(issue.params[key]))).join('；');throw Object.assign(new Error(reason),{code:'STORYLINE_IDENTITY_INVALID'})}
 return normalized.filter(row=>Object.values(row).some(value=>typeof value==='string'&&value.trim())).map(row=>({...row,剧情线:row.剧情线.trim(),剧情线编号:row.剧情线编号.trim()}))
}
const ledgerOptions=['seeded','active','revealed','paid','deferred','cancelled']
const foreshadowOptions=['planned','planted','reinforced','suspected','revealed','paid_off','abandoned','invalidated']
const statusLabels={seeded:'已建立',active:'进行中',revealed:'已揭示',paid:'已兑现',deferred:'延后',cancelled:'已取消',planned:'已规划',planted:'已埋设',reinforced:'已强化',suspected:'已察觉',paid_off:'已回收',abandoned:'已放弃',invalidated:'已失效'}
const statusMessages={missing:{zh:'{list}第 {n} 条需要选择状态。',en:'Choose a status for {list}, entry {n}.'},invalid:{zh:'{list}第 {n} 条的状态“{value}”无效，请选择：{options}。',en:'Invalid status "{value}" in {list}, entry {n}. Choose: {options}.'}}
const statusMessage=(key,params)=>statusMessages[key].zh.replace(/\{(\w+)\}/g,(_,key)=>String(params[key]))
export function validateLedgerStatuses(answers){
 for(const field of phaseEditorFields('P5')){
  const status=field.items.find(item=>item.key==='状态')
  if(!status||!Array.isArray(answers[field.key]))continue
  answers[field.key].forEach((row,index)=>{
   const value=row.状态,params={list:field.key,n:index+1,value,options:status.options.join('、')}
   if(!value)throw Error(statusMessage('missing',params))
   if(!status.options.includes(value))throw Error(statusMessage('invalid',params))
  })
 }
}
/** Repair model candidate choices only; unknown states require author review, never a guessed transition. */
export function normalizeLedgerCandidate(input,previous={}){
 const answers=structuredClone(input),warnings=[]
 for(const field of phaseEditorFields('P5')){
  const status=field.items.find(item=>item.key==='状态'),rows=answers[field.key]
  if(!status||!Array.isArray(rows))continue
  const saved=new Map((Array.isArray(previous[field.key])?previous[field.key]:[]).filter(row=>row?.编号).map(row=>[row.编号,row.状态]))
  rows.forEach((row,index)=>{
   if(!row||typeof row!=='object'||Array.isArray(row)||row.状态!==undefined&&typeof row.状态!=='string')return
   const value=(row.状态??'').trim(),canonical=status.options.find(option=>option===value||statusLabels[option]===value)
   if(canonical){row.状态=canonical;return}
   if(!Object.values(row).some(v=>typeof v==='string'&&v.trim()))return
   const retained=saved.get(row.编号)
   row.状态=status.options.includes(retained)?retained:''
   warnings.push(`${field.key}第 ${index+1} 条的状态${value?`“${value.slice(0,96)}”无效`:'缺失'}，内容已保留，${row.状态?'保留已有状态，请复核':'请从该条的状态列表中选择'}。`)
  })
 }
 return {answers,warnings}
}
export function phaseEditorFields(phase) {
  if(!PHASES.includes(phase)) throw Error('请选择 P0–P5 的有效阶段。')
  const extras=phase==='P1'?['承诺内容']:phase==='P2'?['主角姓名']:[]
  const keys=[...GATE_FIELDS[phase],...extras,...Object.keys(lists[phase]??{}).filter(k=>!GATE_FIELDS[phase].includes(k))]
  return keys.map(key=>({key,label:label(key),hint:{zh:lists[phase]?.[key]?'可添加多条；使用稳定编号，后续阶段会沿用。没有条目时保留空清单。':`填写具体的${label(key).zh}，可先写简短要点。${examples[key]?`例如：${examples[key][0]}`:''}`,en:lists[phase]?.[key]?'Add entries with stable IDs for later stages. Keep an empty list when there are none.':`Describe ${label(key).en.toLowerCase()} with specific details. ${examples[key]?`Example: ${examples[key][1]}`:''}`},required:GATE_FIELDS[phase].includes(key)&&PHASE_QUESTIONS[phase].find(q=>q.field===key)?.tier!=='defer',type:lists[phase]?.[key]?'list':'text',contentKey:(lists[phase]?.[key]??[]).find(k=>['内容','承诺内容','欲望','节点','问题'].includes(k)),...(phase==='P4'&&key==='主线转折'?{identity:STORYLINE_IDENTITY}:{}),items:(lists[phase]?.[key]??[]).map(k=>({key:k,label:label(k),...(phase==='P4'&&k==='剧情线'?{singleLine:true,hint:{zh:'填写自然的剧情线标题，可含空格、标点；标题不用于文件编号。',en:'Use a natural storyline title, including spaces or punctuation. It is not a file ID.'}}:phase==='P4'&&k==='剧情线编号'?{singleLine:true,hint:{zh:'填写稳定编号，例如 ARC-MAIN；同一剧情线的多条转折复用编号，已有编号保持不变。',en:'Use a stable ID, e.g. ARC-MAIN. Reuse it for turns on the same storyline; keep existing IDs.'}}:{}),...(phase==='P5'&&k==='状态'?{options:key==='伏笔清单'?foreshadowOptions:ledgerOptions,required:true,messages:statusMessages,optionLabels:statusLabels}:{})}))}))
}
export function normalizePhaseAnswers(phase, input) {
  const answers=structuredClone(input??{})
  if(phase==='P4'&&Array.isArray(answers.主线转折))answers.主线转折=normalizeStorylineTurns(answers.主线转折)
  if(phase==='P1'&&Array.isArray(answers.读者承诺)&&answers.读者承诺.length)for(const [k,v]of Object.entries(answers.读者承诺[0]))if(!answers[k])answers[k]=v
  if(phase==='P2'&&Array.isArray(answers.核心角色)&&answers.核心角色.length){
    const first=answers.核心角色[0],map={姓名:'主角姓名',稳定ID:'主角稳定 ID',欲望:'主角欲望',缺口:'主角缺口',对手与反制:'对手与反制',失败代价:'失败代价',成功代价:'成功代价'}
    for(const [k,to]of Object.entries(map))if(!answers[to])answers[to]=first[k]
  }
  return answers
}
export function validatePhaseAnswers(phase, input, {maxBytes=1024*1024}={}) {
  const fields=phaseEditorFields(phase),allowed=new Map(fields.map(f=>[f.key,f]))
  if(!input||typeof input!=='object'||Array.isArray(input)||Buffer.byteLength(JSON.stringify(input))>maxBytes)throw Error('阶段内容须为不超过 1 MiB 的字段对象。')
  for(const [key,value]of Object.entries(input)){
    const field=allowed.get(key)
    if(!field)throw Error(`本阶段不可编辑字段：${key}`)
    if(typeof value==='string'){if(value.trim()==='待作者确认')throw Error(`${key} 尚未填写。`);continue}
    if(field.type!=='list'||!Array.isArray(value)||value.length>128)throw Error(`${key} 须为文字或条目列表。`)
    const keys=new Set(field.items.map(f=>f.key)),seen=new Set()
    for(const [index,item] of value.entries()){
      if(!item||typeof item!=='object'||Array.isArray(item)||Object.entries(item).some(([k,v])=>!keys.has(k)||typeof v!=='string'))throw Error(`${key} 包含无效条目字段。`)
      const id=item.promise_id??item.稳定ID??item.编号
      if(phase==='P5'&&item.状态){const status=field.items.find(f=>f.key==='状态');if(status&&!status.options.includes(item.状态))throw Error(statusMessage('invalid',{list:key,n:index+1,value:item.状态.slice(0,96),options:status.options.join('、')}))}
      if(id){if(/[\\/]|\.\.|:/.test(id))throw Error(`${key} 的编号不可包含路径。`);if(seen.has(id))throw Error(`${key} 的编号重复。`);seen.add(id)}
    }
  }
  return structuredClone(input)
}
export function phaseEditorMetadata(phase){return {phase,title:PHASE_TITLES[phase],question:PHASE_CORE_QUESTION[phase],fields:phaseEditorFields(phase)}}
