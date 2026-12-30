import {DEFAULT_GENERAL_GENERATION_RULES} from '../../vendor/shared/packages/prompt-compiler/src/host/unified-generation-rules.js';
import {sha256Text} from '../../vendor/shared/packages/prompt-compiler/src/lib/hashing.js';
import {validateUnitMemory,unitMemoryLength,preparationDependencies} from '../../vendor/shared/packages/prompt-compiler/src/host/volume-workflow-state.js';
import {acceptProseValidation} from '../../vendor/shared/packages/novel-domain/legacy/src/host/prose-validation-local.js';
import {parseStructuredModelOutput} from '../../vendor/shared/packages/novel-domain/legacy/src/host/structured-model-output.js';
import {normalizeCharacterCard,characterText,renderCharacter,CHARACTER_FIELDS} from '../../vendor/shared/packages/novel-domain/legacy/src/host/character-schema.js';
import {planPreparationReview,mergePreparationImprovement,preparationImprovementProtection} from '../../vendor/shared/packages/novel-domain/legacy/src/host/preparation-improvement.js';
import {classifyPreset} from '../../vendor/shared/packages/prompt-compiler/src/compat/preset-formats.js';
import {canonicalJson} from '../../vendor/shared/packages/prompt-compiler/src/lib/python-json.js';
import {createRevision,presetId} from '../../vendor/shared/packages/novel-domain/legacy/src/compat/preset-revision.js';
import {bookIdOf,bookEntryKey,importWorldbook} from '../../vendor/shared/packages/novel-domain/legacy/src/compat/worldbook-import.js';
import {decodeCardText,normalizeCard} from '../../vendor/shared/packages/novel-domain/legacy/src/story-bible/character-cards-decode.js';
import {parseFrontmatter} from '../../vendor/shared/packages/novel-domain/legacy/src/runtime/frontmatter.js';
import {bookIdeationMessages,parseBookIdeation} from '../../vendor/shared/packages/prompt-compiler/book-ideation.mjs';
import {formatTextPrompt} from '../../vendor/shared/packages/prompt-compiler/src/runtime/text-completion.js';
import {BLUEPRINT_V2} from '../../vendor/shared/packages/novel-contracts/blueprint-contract.mjs';
import {PREPARATION_BLUEPRINTS} from '../../vendor/shared/packages/novel-contracts/preparation-blueprints.mjs';
import {planningSectionTemplate} from '../../vendor/shared/packages/novel-contracts/planning-card-contract.mjs';
import {applyTimedEffectDiff} from '../../vendor/shared/packages/prompt-compiler/src/compat/worldbook-activate.js';
const record=v=>v&&typeof v==='object'&&!Array.isArray(v);
const required=(ok,message)=>{if(!ok)throw Error(message)};
export function domain(input){
 switch(input.operation){
 case 'builtin-preset':{
  const ids=['worldInfoBefore','charDescription','charPersonality','scenario','worldInfoAfter','personaDescription','dialogueExamples','chatHistory'];
  const data={prompts:ids.map(identifier=>({identifier,marker:true})),prompt_order:[{character_id:100001,order:ids.map(identifier=>({identifier,enabled:true}))}]};
  return createRevision({sourceName:'novel-workflow-v2.json',rawText:JSON.stringify({version:1,type:'prompts',data}),now:'2026-01-01T00:00:00.000Z'});
 }
 case 'default-rules':return {generalGenerationRules:DEFAULT_GENERAL_GENERATION_RULES};
 case 'worldbook-commit':{const state=structuredClone(input.state??input.diff?.baseSnapshot??{unit:'chapter',position:0,sticky:{},cooldown:{}});if(input.diff){applyTimedEffectDiff(state,input.diff);state.position=input.diff.position;state.unit=input.diff.unit;}return {state};}
 case 'preparation-template':{
  const phase=input.phase,blueprint=PREPARATION_BLUEPRINTS[phase];let cards;
  if(blueprint)cards=blueprint.slots.map(s=>({slot:s.id,title:s.title,status:'confirmed',authority:'author',content:'# '+s.title+'\n'+BLUEPRINT_V2[s.id].sections.map(section=>'## '+section+'\n'+(section==='结构化登记'?Object.entries(BLUEPRINT_V2[s.id].minimums).map(([field,min])=>'### '+field+'\n请填写具体设定（至少 '+min+' 字）。').join('\n'):'请填写具体设定。')).join('\n')}));
  else if(phase==='P2')cards=[{type:'character',title:'人物姓名',content:'人物简介',state:{name:'人物姓名',identity:'身份',appearance:'外貌',personality:'性格',motivation:'动机',currentCondition:'当前处境'},plan:'',authorNotes:{notes:'',secrets:''}}];
  else if(phase==='P3')cards=[{type:'world',key:'world-1',parent:null,title:'世界条目',content:'明确的规则与边界'}];
  else cards=Array.from({length:phase==='P4'?1:input.units??1},(_,i)=>({type:{P4:'volume-outline',P5:'unit',P6:'chapter-collection'}[phase],title:phase==='P4'?'本卷卷纲':`第${i+1}单元`,...(phase==='P4'?{}:{number:i+1}),content:phase==='P6'?'本单元明确的目标、转折和收束。':planningSectionTemplate(phase),...(phase==='P6'?{chapters:Array.from({length:15},(_,n)=>({number:i*15+n+1,title:`第${i*15+n+1}章`,content:planningSectionTemplate('P6')}))}:{})}));
  return {text:JSON.stringify({cards,plots:[],discussion:'作者手动录入'},null,2)};
 }
 case 'book-ideation-request':{const messages=bookIdeationMessages(input.input,input.rules);return {wire:{model:input.profile.model,messages,max_tokens:Math.min(8192,input.profile.outputReserve),...(input.profile.protocol==='text-completion'?{prompt:formatTextPrompt(messages,input.profile.textTemplate)}:{})}};}
 case 'book-ideation-result':return parseBookIdeation(input.text,input.input);
 case 'memory-valid':return {valid:validateUnitMemory(input.card??{},input.prose??[])};
 case 'memory-result':{
  const parsed=parseStructuredModelOutput(input.text,{label:'单元记忆',matchesResult:v=>v?.content!==undefined});
  required(record(parsed)&&Object.keys(parsed).length===1&&typeof parsed.content==='string'&&parsed.content.trim(),'记忆必须返回仅包含 content 的 JSON 对象');
  const card={...input.card,content:parsed.content.trim()};required(unitMemoryLength(card)<=1000,'记忆实际注入长度超过1000字');return card;
 }
 case 'validation-result':return acceptProseValidation(input.raw,input.options);
 case 'outline-result':{
  const v=parseStructuredModelOutput(input.text,{label:'临时章纲'}),nonempty=s=>typeof s==='string'&&s.trim();
  required(record(v)&&nonempty(v.purpose)&&nonempty(v.endingHook)&&Array.isArray(v.beats)&&v.beats.length===4&&v.beats.every((b,i)=>b?.stage===['开端','推进','转折','收束'][i]&&['scene','action','conflict','turn'].every(k=>nonempty(b[k])))&&['characterChanges','continuity'].every(k=>Array.isArray(v[k])&&v[k].length&&v[k].every(nonempty)),'章纲字段不完整，本章尚未发送正文请求');return v;
 }
 case 'character-normalize':return normalizeCharacterCard(input.card,input.existing,input.volumes);
 case 'character-fields':return {fields:CHARACTER_FIELDS};
 case 'character-text':return {text:characterText(input.card)};
 case 'improvement-plan':{
  const plan=planPreparationReview(input.text,input.options);
  return plan?{targets:plan.targets,locked:plan.locked,recover:plan.recover}:{};
 }
 case 'improvement-protection':return {keys:preparationImprovementProtection(input.text,input.options)};
 case 'improvement-merge':return {text:mergePreparationImprovement(input.text,input.response,input.options)};
 case 'candidates-wire':return {text:JSON.stringify({cards:input.cards.map(c=>({...c,...(c.type==='chapter-collection'&&typeof c.unitSummary==='string'?{content:c.unitSummary}:{}),...(c.blueprintSlot?{slot:c.blueprintSlot}:{}),...(c.characterState?{state:c.characterState}:{}),plan:c.characterPlan,authorNotes:c.characterAuthorNotes})),plots:input.plots??[],discussion:input.discussion??''})};
 case 'external-import-id':return {id:input.preset?presetId(input.name):bookIdOf(input.name)};
 case 'preset-normalize':{
  const revision=createRevision({sourceName:input.name,rawText:input.text,revision:input.revision,now:input.time,rawFormat:input.sourceFormat});
  return {...revision,id:input.id??revision.id,classification:classifyPreset(revision.normalized)};
 }
 case 'worldbook-normalize':return worldbookProjection(importWorldbook(undefined,{sourceName:input.name,rawText:input.text,revision:input.revision,now:input.time,sourceFormat:input.sourceFormat,rawDigest:input.rawDigest}),input.id,input.compact);
 case 'character-source':return inspectCharacterSource(input);
 case 'character-source-material':return {text:JSON.stringify(withoutCharacterAssets(JSON.parse(input.text)))};
 case 'card-from-markdown':{
  const meta=parseFrontmatter(input.text),body=input.text.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/,'').trim();
  const card={...input.card,content:body};if(card.type==='character'){const raw=body.match(/```json\s*([\s\S]*?)```/);if(raw){try{card.character=JSON.parse(raw[1]);card.characterId=card.character.characterId}catch{}}}
  if(card.type==='chapter-collection'){card.unitSummary=meta.unit_summary??card.unitSummary;const starts=[...body.matchAll(/^##\s*第(\d+)章\s*[·.]?\s*([^\r\n]*)\r?\n?/gm)];card.chapters=starts.map((m,i)=>({number:Number(m[1]),title:m[2].trim(),content:body.slice(m.index+m[0].length,starts[i+1]?.index??body.length).trim()}));}
  if(card.type==='unit-memory')Object.assign(card,{status:meta.memory_status??card.status,sourceChapterIds:meta.source_chapter_ids??card.sourceChapterIds,sourceVersions:meta.source_versions??card.sourceVersions});
  return card;
 }
 default:return null;
 }
}
function worldbookProjection(book,id=book.bookId,compact=false){
 const {rawOriginal,entryIndex,...normalized}=book;
 if(id&&id!==book.bookId){
  normalized.entries=book.entries.map(entry=>({...entry,_plugin:{...entry._plugin,bookId:id,key:bookEntryKey(id,entry.uid)}}));
  normalized.entryKeys=normalized.entries.map(entry=>entry._plugin.key);
 }
 const result={...normalized,bookId:id??book.bookId,name:book.sourceName,entryCount:book.entries.length};
 if(!compact){
  result.rawText=rawOriginal;
  result.entryIndex=id===book.bookId?entryIndex:Object.fromEntries(normalized.entries.map(entry=>[entry._plugin.key,entry]));
 }
 return result;
}
function inspectCharacterSource({text,preview,draftWorldbook,includeWorldbook,time}){
 const raw=decodeCardText(text.replace(/^\uFEFF/,''));
 const card=normalizeCard(raw);
 const result={
  contentHash:sha256Text(canonicalJson(raw)),characterName:card.name,specVersion:card.spec_version,
  hasEmbeddedWorldbook:card.character_book!==null,worldbookEntries:0,
 };
 if(preview){
  const snippets={name:card.name,description:card.description,personality:card.personality,scenario:card.scenario,firstMessage:card.first_mes,creatorNotes:card.creator_notes};
  result.sourcePreview=Object.fromEntries(Object.entries(snippets).map(([key,value])=>[key,value.slice(0,8192)]));
  result.textPreview=text.slice(0,65536);
  result.truncated=text.length>65536;
 }
 if(card.character_book&&(draftWorldbook||includeWorldbook)){
  try{
   const wrapper={spec:'chara_card_v2',spec_version:'2.0',data:{name:card.name,character_book:card.character_book}};
   const hash=sha256Text(JSON.stringify(card.character_book));
   const book=importWorldbook(wrapper,{sourceName:card.name.slice(0,80)+' · 内嵌世界书-'+hash.slice(0,12)+'.json',now:time});
   result.worldbookEntries=book.entries.length;
   result.worldbookName=card.character_book.name||card.name+' · 内嵌世界书';
   result.worldbookWarnings=book.warnings;
   if(includeWorldbook)result.worldbook=worldbookProjection(book);
  }catch(error){result.worldbookError=String(error.message??error);}
 }
 return result;
}
function withoutCharacterAssets(value){
 if(Array.isArray(value))return value.map(withoutCharacterAssets);
 if(!record(value))return value;
 return Object.fromEntries(Object.entries(value).filter(([key,item])=>
  !['assets','originalBase64','base64'].includes(key)&&!(typeof item==='string'&&/^data:[^;]+;base64,/.test(item))
 ).map(([key,item])=>[key,withoutCharacterAssets(item)]));
}
