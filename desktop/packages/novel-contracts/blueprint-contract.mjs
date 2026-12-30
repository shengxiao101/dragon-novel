import {unicodeLength,blueprintFieldRanges} from './content-inspection.mjs'
/**
 * The v2 contract for the nine global preparation cards.
 *
 * `blueprintVersion` identifies the fixed card set and remains at v1 for
 * compatibility. `blueprintSchemaVersion` identifies the richer body format.
 * Keeping the two versions separate lets old jobs be replayed safely while
 * all new P0/P1 work can opt into the structured contract.
 */
export const BLUEPRINT_SCHEMA_VERSION = 2
// Keep author-facing targets unchanged. All decided cards use the same half
// minimum, including generated plans and cards whose status changes on adoption.
export const BLUEPRINT_CANDIDATE_MINIMUM_RATIO = 0.5

const removedFields = Object.freeze({
  positioning: Object.freeze(['不属于本作的内容']),
  boundaries: Object.freeze(['禁止出现', '硬约束说明'])
})

const common = Object.freeze({
  scope: 'global',
  sections: Object.freeze(['卡片职责', '全书基线', '结构化登记', '详细说明', '跨卡引用', '候选方案', '开放决策', '变更影响']),
  // `open` is intentionally valid for a field/card whose decision is still
  // pending. `planned` is kept separate from `confirmed`: a plan is not a
  // fact that has already happened in the story.
  statuses: Object.freeze(['confirmed', 'planned', 'mixed', 'candidate', 'open']),
  authorities: Object.freeze(['author', 'mixed', 'ai'])
})

const slot = (id, minChars, hint, minimums = {}) => Object.freeze({
  id, minChars, hint,
  minimums: Object.freeze(minimums),
  ...common
})

export const BLUEPRINT_V2 = Object.freeze({
  positioning: slot('positioning', 1200, '作品身份、题材、规模、目标读者、卖点与基调边界', {
    全书身份: 120, 题材与读者: 200, 规模: 40, 核心卖点: 280, 一句话定位: 50, 全书主题: 180, 全书术语: 160, 基调变化范围: 150
  }),
  experience: slot('experience', 1800, '读者承诺、核心情绪、持续阅读动力、节奏回报与失败模式', {
    读者承诺: 400, 核心情绪: 250, 持续阅读动力: 200, 单元回报: 840, 体验失败模式: 240, 体验验收标准: 250
  }),
  style: slot('style', 2200, '视角、叙述距离、信息差、语言、对白、内心、场景、动作、节奏与情绪', {
    视角与叙述距离: 180, 信息差: 140, 语言: 180, 对白: 180, 内心活动: 140, 场景与感官: 180, 动作感: 140, 节奏: 180, 情绪: 180, 禁止表达: 300, 正向示例: 360, 反向示例: 300
  }),
  boundaries: slot('boundaries', 1600, '作者必须保留、允许发挥、软偏好与冲突处理', {
    必须保留: 300, 允许发挥: 300, 软偏好说明: 150, 冲突优先级: 180, 例外处理: 180, 主动改变设定的规则: 150
  }),
  premise: slot('premise', 2800, '核心前提、开局状态、戏剧问题、初始矛盾、世界边界、初始角色概念与开场事件链', {
    核心前提: 200, 开局状态: 300, 核心戏剧问题: 100, 初始矛盾: 180, 世界和时间边界: 250, 社会与制度背景: 200, 初始角色概念: 400, 初始关系: 300, 开场事件链: 450, 开局必须成立的事实: 240
  }),
  engine: slot('engine', 3500, '触发—目标—阻力—行动—后果—代价—下一轮压力的持续推进循环', {
    总引擎: 180, 推进循环: 1960, 升级阶梯: 600, 资源和代价: 300, 关系推进循环: 450, 恢复循环: 300, 防重复规则: 360, 单元节奏: 400
  }),
  mainline: slot('mainline', 6000, '全书核心问题、终局条件、长期承诺、八卷路线、伏笔与兑现登记', {
    全书核心问题: 150, 全书终局条件: 250, 长期主线承诺: 800, 八卷主线: 3600, 全书伏笔登记: 400, 结局兑现登记: 300, 主线不可偏离条件: 300
  }),
  growth: slot('growth', 4500, '角色概念弧线、阶段变化、可观察行为、退步方式与关系轨迹', {
    角色弧线: 2400, 关系轨迹: 1000, 关系转折: 400, 关系退步: 280, 阶段终点: 320, 必须经过事件: 240
  }),
  subplots: slot('subplots', 4000, '支线主题、生命周期、进入升级、关键选择、主线与角色关系、暂停和收束', {
    支线登记: 2400, 支线优先级: 250, 支线容量限制: 180, 支线交叉关系: 320, 不得无限延伸规则: 150
  })
})

export const blueprintV2For = slotId => BLUEPRINT_V2[slotId] ?? null

/** Count non-whitespace Unicode code points; punctuation is intentionally kept. */
export function nonWhitespaceUnicodeLength(value) {
  return unicodeLength(value)
}

export function metadataForBlueprint(slotId, value = {}) {
  const schema = blueprintV2For(slotId)
  return {
    schemaVersion: BLUEPRINT_SCHEMA_VERSION,
    scope: 'global',
    status: ['confirmed', 'planned', 'mixed', 'candidate', 'open'].includes(value.status) ? value.status : 'candidate',
    authority: ['author', 'mixed', 'ai'].includes(value.authority) ? value.authority : 'ai',
    revision: Number.isInteger(value.revision) && value.revision > 0 ? value.revision : 1,
    dependsOn: Array.isArray(value.dependsOn) ? value.dependsOn.map(String).filter(Boolean) : [],
    decisionRefs: Array.isArray(value.decisionRefs) ? value.decisionRefs.map(String).filter(Boolean) : [],
    impactNotes: Array.isArray(value.impactNotes) ? value.impactNotes.map(String).filter(Boolean) : [],
    minChars: schema?.minChars ?? null
  }

  
}

/**
 * Validate only v2 cards. Legacy cards remain readable and editable, and are
 * intentionally not rejected during migration.
 */
export function inspectBlueprintBody(slotId,content,{schemaVersion=1,enforceSections=true,status='candidate'}={}){
 const text=String(content??''),length=unicodeLength(text),schema=blueprintV2For(slotId),legacy=Number(schemaVersion)<BLUEPRINT_SCHEMA_VERSION
 const result={length,legacy,minimum:0,sections:schema?.sections??[],missingSections:[],fields:[],issues:[]}
 if(legacy)return result
 if(!schema){result.issues.push({code:'BLUEPRINT_UNKNOWN',path:'slot',message:`未知全书卡用途：${slotId}`});return result}
 const ratio=status==='open'?0:BLUEPRINT_CANDIDATE_MINIMUM_RATIO
 result.minimum=Math.ceil(schema.minChars*ratio)
 if(length<result.minimum)result.issues.push({code:'TOTAL_SHORT',path:'content',actual:length,minimum:result.minimum,message:`“${slotId}”卡内容不足：原最低要求${schema.minChars}个，当前按50%至少需要${result.minimum}个非空白 Unicode 字符（当前 ${length}）`})
 result.missingSections=enforceSections?schema.sections.filter(section=>!new RegExp(`^##\\s+${section}\\s*$`,'mu').test(text)):[]
 for(const section of result.missingSections)result.issues.push({code:'SECTION_MISSING',path:`section:${section}`,message:`缺少结构分区：${section}`})
 if(status==='open'&&!/待决定|待确定|开放决策/u.test(text))result.issues.push({code:'OPEN_DECISION_MISSING',path:'status',message:`“${slotId}”卡标记为 open 时必须明确写出待决定内容`})
 result.fields=Object.entries(schema.minimums).map(([name,minimum])=>{
  const entries=blueprintFieldRanges(text,name),first=entries[0],actual=first?unicodeLength(text.slice(first.bodyStart,first.end)):null,required=Math.ceil(minimum*ratio)
  const valid=first?actual>=required:status==='open'
  const code=first?'FIELD_SHORT':'FIELD_MISSING',detail=first?`${name}（原最低要求${minimum}，当前按50%至少需要${required}，当前${actual}）`:`${name}（缺少字段）`
  if(!valid)result.issues.push({code,path:`field:${name}`,actual,minimum:required,message:detail})
  return {name,required,actual,valid,entries,code:valid?'OK':code}
 })
 return result
}
export function validateBlueprintBody(slotId,content,options={}){
 const report=inspectBlueprintBody(slotId,content,options)
 if(report.legacy)return {ok:true,length:report.length,legacy:true,missingSections:[]}
 const first=report.issues[0]
 if(first){
  if(first.code==='SECTION_MISSING')throw Error(`“${slotId}”卡缺少结构分区：${report.missingSections.join('、')}`)
  if(first.code==='FIELD_MISSING'||first.code==='FIELD_SHORT')throw Error(`“${slotId}”卡字段不足：${report.issues.filter(i=>i.path.startsWith('field:')).map(i=>i.message).join('、')}`)
  throw Error(first.message)
 }
 return {ok:true,length:report.length,legacy:false,missingSections:[]}
}

export function blueprintStructureInstructions(slotId) {
  const schema = blueprintV2For(slotId)
  if (!schema) return ''
  const fields = Object.entries(schema.minimums).map(([name, count]) => `${name}≥${count}`).join('；')
  const candidateFields = Object.entries(schema.minimums).map(([name, count]) => `${name}≥${Math.ceil(count * BLUEPRINT_CANDIDATE_MINIMUM_RATIO)}`).join('；')
  const removed = removedFields[slotId]?.length ? `已取消字段：${removedFields[slotId].join('、')}；生成、润色或复核改进时不再输出这些字段，旧卡中对应字段也应移除。` : ''
  return `必须按以下一级分区输出：${schema.sections.map(name => `## ${name}`).join('、')}；每个字段必须使用对应的三级标题（### 字段名）。${removed}正文不得用重复同义句凑字数；原始目标为至少 ${schema.minChars} 个非空白 Unicode 字符，标点计入；当前校验至少 ${Math.ceil(schema.minChars * BLUEPRINT_CANDIDATE_MINIMUM_RATIO)} 个。字段原始最低要求：${fields}；当前字段最低要求（已按50%计算，不再减半）：${candidateFields}；status=candidate/mixed/planned/confirmed 时统一执行原最低值的50%，status=open 时明确写“待决定”。AI生成不得标记confirmed或冒充作者确认；authority 只能为 author/mixed/ai；使用角色概念标签，不生成或猜测 characterId。`
}

