import {mkdirSync,writeFileSync} from 'node:fs'
import {createPromptSnapshot,compilePrompt} from '../../release/dsh-novel-workshop/src/host/unified-prompt-builder.js'
import {createRevision} from '../../release/dsh-novel-workshop/src/compat/preset-revision.js'
import {buildMacroEnvironment} from '../../release/dsh-novel-workshop/src/compat/preset-compile.js'
import {importWorldbook} from '../../release/dsh-novel-workshop/src/compat/worldbook-import.js'
// Explicit baseline refresh only. Normal builds never rewrite golden expectations.
const sources={global:[],world:[],volume:[],memories:[],previousProse:[],currentProse:[],excluded:[],warnings:[],position:{volume:'volume-01',chapter:1,unit:1,index:0}}
const revision=createRevision({sourceName:'golden.json',now:'2026-10-23T00:00:00.000Z',rawText:JSON.stringify({temperature:.7,prompts:[{identifier:'main',role:'system',content:'COMPILER_PRESET {{user}} {{random::甲::乙}}'},{identifier:'chatHistory',marker:true}],prompt_order:[{character_id:100001,order:[{identifier:'main',enabled:true},{identifier:'chatHistory',enabled:true}]}]})})
const profile={model:'local-test',contextLimit:131072,outputReserve:16384,protocol:'chat-completion',capabilities:{supported:['temperature','top_p','max_tokens','stop']}}
const environment=buildMacroEnvironment({author:'作者',time:'2026-10-23T00:00:00.000Z',randomSeed:42,recentMessages:[]})
const cases=[{kind:'preparation',phase:'P0',blueprintVersion:1,blueprintSchemaVersion:2,count:4},{kind:'prose',volume:'volume-01',number:1,instructions:'海边收到一封信',targetLength:2500},{kind:'unit-memory',volume:'volume-01',unit:1,memorySource:[{number:1,text:'信来自未来。'}]}].map(input=>{const snapshot=createPromptSnapshot(input,{sources}),options={revision,environment,profile,outputLimit:8192},result=compilePrompt(snapshot,options);return {input,sources,snapshot,options,wire:result.wire,budget:result.budget,audit:result.contextAudit}})
const worldbook=importWorldbook({entries:{0:{uid:0,key:['海岸'],content:'海岸有一座古老灯塔。',constant:true,position:0,order:100},1:{uid:1,key:['信'],content:'来信封蜡有银龙徽记。',constant:true,position:4,depth:1,order:100}}},{sourceName:'golden-world.json',now:'2026-10-23T00:00:00.000Z'})
for(const extra of [{worldbook:{books:[worldbook],context:{chapterTask:'银龙在海岸调查来信'},state:{unit:'adopted_chapter_step',position:0,sticky:{},cooldown:{}}}},{profile:{...profile,protocol:'text-completion',textTemplate:{}}},{profile:{...profile,contextLimit:1024,outputReserve:512},outputLimit:256}]){
 const input={kind:'prose',volume:'volume-01',number:1,instructions:'银龙在海岸调查来信',targetLength:2500},snapshot=createPromptSnapshot(input,{sources}),options={revision,environment,profile,outputLimit:8192,...extra},result=compilePrompt(snapshot,options);cases.push({input,sources,snapshot,options,wire:result.wire,budget:result.budget,audit:result.contextAudit})
}
mkdirSync('tests/golden',{recursive:true});writeFileSync('tests/golden/compiler-baseline.json',JSON.stringify(cases,null,2));console.log('旧插件基线已保存；运行测试不再依赖目录外源码。')
