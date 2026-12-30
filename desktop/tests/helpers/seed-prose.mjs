import {mkdirSync,writeFileSync} from 'node:fs'
import {dirname} from 'node:path'
import {createWorkflowStore,createWorkflowSqliteRepository,chapterIdentity} from '../../packages/project-store/index.mjs'
import {createWorkflowService} from '../../packages/novel-domain/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
import {sha256Text} from '../../packages/novel-domain/legacy/src/lib/hashing.js'

export function seedTwenty(f,{through=20}={}){
 const store=createWorkflowStore(f.root),write=(path,text)=>{const absolute=store.path(path,'write');mkdirSync(dirname(absolute),{recursive:true});writeFileSync(absolute,text)}
 for(const phase of ['P0','P1'])for(const slot of PREPARATION_BLUEPRINTS[phase].slots)store.saveCard({id:slot.id,type:PREPARATION_BLUEPRINTS[phase].type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'全书基线与长期规划。'})
 const character=store.saveCard({id:'keeper',type:'character',volume:'volume-01',title:'守望者',character:{status:'confirmed',state:{name:'守望者',resources:[]},asOf:{volume:'volume-01',number:0},effectiveFrom:{volume:'volume-01',number:1}}})
 const workflow=createWorkflowService()
 try{workflow.write(f.root,{action:'complete-phase',volume:'volume-01',phase:'P2'});workflow.write(f.root,{action:'complete-phase',volume:'volume-01',phase:'P3',skip:true})}finally{workflow.dispose()}
 store.saveCard({id:'volume-plan',type:'volume-outline',volume:'volume-01',title:'卷纲',content:'本卷调查来信的来源。'})
 for(let number=1;number<=2;number++){
  store.saveCard({id:`unit-${number}`,type:'unit',volume:'volume-01',number,title:`单元${number}`,content:'单元行动规划。'})
  store.saveChapterCollection({id:`chapters-${number}`,volume:'volume-01',number,title:`单元章节${number}`,unitSummary:'单元规划摘要。',content:'单元规划摘要。',chapters:Array.from({length:15},(_,i)=>({number:(number-1)*15+i+1,title:`规划${i+1}`,content:'本章根据线索调查。'}))})
 }
 const repository=createWorkflowSqliteRepository(f.root)
 try{
  const state=repository.read();state.prose=[];state.facts=[];state.transactions=[]
  for(let number=1;number<=through;number++){
   const id=chapterIdentity('volume-01',number),text=`第${number}章的已发生剧情。${number===5?'获得保留的钥匙。':number===15?'获得应被遗忘的勋章。':''}`,sourcePath=`main/${id}.md`,raw=`---\nchapter: ${number}\nvolume: volume-01\nstatus: committed\n---\n${text}`,version=sha256Text(text)
   const prose={id,volume:'volume-01',number,text,version,sourcePath,fileHash:sha256Text(raw),adopted:true};write(sourcePath,raw);state.prose.push(prose)
   const memoryPath=`memory/chapter-facts/${id}.md`,memoryRaw=`第${number}章原句证据`;write(memoryPath,memoryRaw)
   const fields=[5,15].includes(number)?[{entity:'守望者',characterId:character.characterId,field:'resources',operation:'add',value:number===5?'保留的钥匙':'应被遗忘的勋章',quote:text,certainty:'asserted'}]:[]
   state.facts.push({chapterId:id,volume:'volume-01',number,text,sourceHash:version,summary:text,fields,memoryPath,memoryHash:sha256Text(memoryRaw)})
   state.transactions.push({id:`tx-${number}`,chapterId:id,status:'completed',prose,worldbookBase:{unit:'adopted_chapter_step',position:number-1,sticky:number===11?{retained:{start:8,end:12}}:{},cooldown:{}}})
  }
  const firstUnit=state.prose.slice(0,15),memory=store.saveCard({id:'memory-1',type:'unit-memory',volume:'volume-01',number:1,status:'formal',title:'前十五章记忆',content:'已完成单元的事件，其中有应被遗忘的勋章。',sourceChapterIds:firstUnit.map(p=>p.id),sourceVersions:Object.fromEntries(firstUnit.map(p=>[p.id,p.version]))})
  if(through>=30){const chapters=state.prose.slice(15,30);store.saveCard({id:'memory-2',type:'unit-memory',volume:'volume-01',number:2,status:'formal',title:'后十五章记忆',content:'后十五章正式剧情。',sourceChapterIds:chapters.map(p=>p.id),sourceVersions:Object.fromEntries(chapters.map(p=>[p.id,p.version]))})}
  state.jobs=[{id:'old-batch',kind:'prose',volume:'volume-01',state:'completed',sourceSnapshot:{runtime:{prose:state.prose}},chapters:state.prose.map(p=>({...p,state:'completed'}))}]
  state.revision++;repository.write(state)
  repository.writeAux('unit-memory-jobs',{jobs:[{id:'memory-job',cardId:memory.id,volume:'volume-01',number:1,state:'completed',sourceChapterIds:firstUnit.map(p=>p.id),sourceVersions:memory.sourceVersions}]})
  write('.novel-workshop/worldbook-state.json',JSON.stringify({unit:'adopted_chapter_step',position:through,sticky:{future:{start:18,end:22}},cooldown:{},adoptedRecords:state.prose.map(p=>p.id)}))
  return {store,character}
 }finally{repository.close()}
}
