import { canonicalJson } from '../lib/json.js'
import { sha256Text } from '../lib/hashing.js'
export const VARIANT_PHASES = ['P0','P1','P4','P5','P6']
const clean = value => String(value??'').replace(/\s+/g,' ').trim()
const normalizeProse=value=>String(value??'').normalize('NFKC').replace(/^\s*#{1,6}\s+[^\r\n]*(?:\r?\n|$)/,'').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'')
const creativeSlots=['positioning','experience','style']
// P1's inherited premise and deliberately unplanned subplots are not novelty targets.
const storySlots=['engine','mainline','growth']
const planText=card=>card.chapters?.length?card.chapters.map(c=>c.content).join('\n\n'):card.unitSummary??card.content
const comparisonSlot=card=>card.blueprintSlot??card.number??'outline'
export function savedPreparationPlans(store,phase,volume){
  const type={P0:'direction',P1:'story',P4:'volume-outline',P5:'unit',P6:'chapter-collection'}[phase]
  const cards=store.cards({type,...(!['P0','P1'].includes(phase)?{volume}:{})}).filter(c=>!c.missing&&(!['P0','P1'].includes(phase)||c.scope==='global'&&!c.volume))
  if(phase!=='P6')return cards
  const chapters=store.cards({type:'chapter',volume})
  return cards.map(c=>({...c,chapters:c.chapters?.length?c.chapters:(c.chapterIds??[]).map(id=>chapters.find(p=>p.id===id)).filter(Boolean)}))
}
export function proseSimilarity(a,b){
  a=normalizeProse(a);b=normalizeProse(b)
  if(!a||!b)return 0
  if(a===b)return 1
  // Very short constrained notes do not provide enough prose for this heuristic.
  if(Math.min(a.length,b.length)<80)return 0
  const grams=text=>{const counts=new Map();for(let i=0;i<text.length-1;i++){const key=text.slice(i,i+2);counts.set(key,(counts.get(key)??0)+1)}return counts}
  const left=grams(a),right=grams(b);let common=0
  for(const [key,n] of left)common+=Math.min(n,right.get(key)??0)
  return 2*common/(a.length+b.length-2)
}
export function repeatedPlanningCards(job,cards){
  if(!['P4','P5','P6'].includes(job.phase)||job.variant?.comparisonVersion!==3)return []
  const previous=(job.variant.comparisonSets??[]).flat()
  return cards.filter(c=>previous.some(p=>p.slot===comparisonSlot(c)&&proseSimilarity(p.content,planText(c))>=0.7))
}
export function repeatedPreparation(job,cards){
  if(job.variant?.signatures?.includes(candidateSignature(cards)))return '模型返回了与旧方案完全相同的一套卡片，请补充本轮创作要求后重新生成'
  const isP0=job.phase==='P0'&&job.variant?.comparisonVersion===1
  const isP1=job.phase==='P1'&&job.variant?.comparisonVersion===2
  const isPlan=['P4','P5','P6'].includes(job.phase)&&job.variant?.comparisonVersion===3
  if(!isP0&&!isP1&&!isPlan)return ''
  const slots=isP0?creativeSlots:storySlots,threshold=isP0?0.6:0.55
  for(const previous of [(job.variant.comparisonSets??[]).flat()]){
    const similar=isPlan?repeatedPlanningCards(job,cards):cards.filter(c=>slots.includes(c.blueprintSlot)&&previous.some(p=>p.slot===comparisonSlot(c)&&proseSimilarity(p.content,planText(c))>=threshold))
    if(isPlan&&similar.length)return `${job.phase}候选仍高度沿用旧方案（${similar.map(c=>c.title).join('、')}）。请依据上游规划重新设计具体事件、选择与后果；原回复已保留`
    if(similar.length>=2)return `${job.phase}候选仍高度沿用旧方案（${similar.map(c=>c.title).join('、')}），主要是措辞调整。请重新设计${isP0?'定位、阅读体验与叙事策略':'推进机制、主线展开与成长路径'}，或补充希望改变的方向；原回复已保留`
  }
  return ''
}
export const candidateSignature = cards => sha256Text(canonicalJson(cards.map(c=>({
  slot:c.blueprintSlot??c.number??null,content:normalizeProse(c.unitSummary??c.content),
  chapters:(c.chapters??[]).map(p=>({number:p.number,content:normalizeProse(p.content)}))
})).sort((a,b)=>String(a.slot).localeCompare(String(b.slot)))))
export function preparationVariant(state,store,phase,volume,mode) {
  if(!VARIANT_PHASES.includes(phase)||mode==='polish')return undefined
  const jobs=state.jobs.filter(j=>j.kind==='preparation'&&j.phase===phase&&(['P0','P1'].includes(phase)||j.volume===volume))
  const previous=jobs.filter(j=>j.candidates?.cards?.length).at(-1)?.candidates.cards
  const saved=savedPreparationPlans(store,phase,volume)
  const references=previous??saved
  const sets=[previous,saved].filter(c=>c?.length),unique=sets.filter((c,i)=>sets.findIndex(p=>candidateSignature(p)===candidateSignature(c))===i)
  return {attempt:jobs.length+1,signatures:[previous,saved].filter(c=>c?.length).map(candidateSignature),
    ...(phase==='P0'?{comparisonVersion:1,comparisonSets:unique.map(cards=>cards.filter(c=>creativeSlots.includes(c.blueprintSlot)).map(c=>({slot:c.blueprintSlot,content:normalizeProse(c.content)})))}:{}),
    ...(phase==='P1'?{comparisonVersion:2,comparisonSets:unique.map(cards=>cards.filter(c=>storySlots.includes(c.blueprintSlot)).map(c=>({slot:c.blueprintSlot,content:normalizeProse(c.content)})))}:{}),
    ...(['P4','P5','P6'].includes(phase)?{comparisonVersion:3,phase,comparisonSets:unique.map(cards=>cards.map(c=>({slot:comparisonSlot(c),content:normalizeProse(planText(c))})))}:{}),
    previous:references.map(c=>({title:c.title,number:c.number,slot:c.blueprintSlot,summary:clean(c.unitSummary??c.content).slice(0,['P5','P6'].includes(phase)?240:1800),chapters:(c.chapters??[]).map(p=>`${p.number}: ${p.title} ${clean(p.content).slice(0,240)}`).join('\n').slice(0,4000)}))}
}
export function variantInstructions(variant,retry=0) {
  if(!variant)return ''
  return '\n本次是独立生成一套完整新方案，不是润色、改编或补写以前的候选。只依据作者本轮要求、创作起点、明确的背景设定和已确认上游规划，从空白重新构思本阶段的完整产物。本阶段旧候选、旧正式卡片和此前模型讨论不作为创作依据。'+(retry?'上一轮未通过重复检查，请再次从空白独立构思；不要尝试在旧回复上换词或追加句子。':'')+'保留作者确定的人物、关键事件、结局、篇幅与禁写项；固定用途、编号和数量保持规定。没有确定的部分可留白。不同方案须体现具体选择、行动后果、阅读组织或事件路线的变化，不能只改标题和措辞。只返回规定的JSON。'
}
