import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {getQuickJS} from 'quickjs-emscripten';
import {getProjectWorkflow} from '../vendor/shared/packages/prompt-compiler/src/host/volume-workflow-state.js';
import * as desktop from '../vendor/shared/packages/prompt-compiler/index.mjs';
import {PREPARATION_BLUEPRINTS} from '../vendor/shared/packages/novel-contracts/preparation-blueprints.mjs';
import {utf8} from '../packages/mobile-adapters/utf8.mjs';
import {applyCatalogLimits,catalogLimits} from '../apps/mobile/model-catalog.mjs';
const code=readFileSync(new URL('../generated/compiler.js',import.meta.url),'utf8');
const cases=JSON.parse(readFileSync(new URL('../vendor/shared/tests/golden/compiler-baseline.json',import.meta.url),'utf8'));
function run(vm,input){const result=vm.evalCode(`DragonCompiler.invoke(${JSON.stringify(JSON.stringify(input))})`);if(result.error){const error=vm.dump(result.error);result.error.dispose();throw Error(error.message);}const value=JSON.parse(vm.dump(result.value));result.value.dispose();return value;}
async function context(t){const q=await getQuickJS(),vm=q.newContext();vm.runtime.setMemoryLimit(128*1024*1024);const loaded=vm.evalCode(code);if(loaded.error){const error=vm.dump(loaded.error);loaded.error.dispose();vm.dispose();throw Error(JSON.stringify(error));}loaded.value.dispose();t.after(()=>vm.dispose());return vm;}
test('所有桌面基线在无 Node/DOM 的 QuickJS 中保持消息、参数、预算和审计一致',async t=>{
 const vm=await context(t);
 for(const entry of cases){
  const expected=desktop.compilePrompt(desktop.createPromptSnapshot(entry.input,{sources:entry.sources}),entry.options);
  const actual=run(vm,{operation:'compile-snapshot',input:entry.input,sources:entry.sources,options:entry.options});
  assert.deepEqual(actual,JSON.parse(JSON.stringify(expected)),entry.input.kind);
 }
});
test('Unicode UTF-8、孤立代理项及 JSON SHA256 与桌面字节一致',async t=>{
 const vm=await context(t);
 for(const text of ['龙娘🐉\r\n','\ud800','\udfff','é\u0000','𠮷']){
  assert.deepEqual(utf8(text),new Uint8Array(Buffer.from(text)));
  const result=run(vm,{operation:'hash',value:{text,number:1.25},text});
  assert.equal(result.bytes,Buffer.byteLength(text));assert.equal(result.hash,createHash('sha256').update(result.canonical).digest('hex'));
 }
});
test('公开编译入口拒绝密钥、宿主路径、未知字段和未冻结时间',async t=>{
 const vm=await context(t),e=cases[0];
 const input={contractVersion:'prompt-compile-v1',task:e.input,sources:e.sources,preset:e.options.revision,profile:e.options.profile,environment:{time:'2026-10-23T00:00:00Z',randomSeed:42}};
 assert.ok(run(vm,input).wire);assert.deepEqual(run(vm,input),run(vm,input));
 for(const extra of [{apiKey:'secret'},{root:'C:/private'},{unknown:true},{environment:{randomSeed:42}}])assert.throws(()=>run(vm,{...input,...extra}));
 assert.match(run(vm,input).provenance.compilerRevision,/android-v1:/);
});
test('共享阶段门禁不允许未完成准备时正式生成正文',async t=>{
 const vm=await context(t),project={volumes:[{id:'volume-01',chapterCount:15}],cards:[],scale:{locked:true,volumeCount:1,volumes:[{id:'volume-01',chapterCount:15}]}},runtime={jobs:[],prose:[]};
 assert.equal(run(vm,{operation:'gate',project,runtime}).scaleReady,true);
 assert.throws(()=>run(vm,{operation:'check-allowed',project,runtime,task:{kind:'prose',volume:'volume-01'}}),/准备/);
});

test('新书 P2 等待 P0 和 P1，独立角色来源仍可使用',async t=>{
 const vm=await context(t),volume='volume-01',volumes=[{id:volume,chapterCount:15}];
 const project={volumes,cards:[],scale:{locked:true,volumeCount:1,volumes}},runtime={jobs:[],prose:[]};
 const task={kind:'preparation',phase:'P2',volume};
 const check=(extra={},taskFields={})=>run(vm,{operation:'check-allowed',project,runtime,task:{...task,...taskFields},...extra});
 const gate=run(vm,{operation:'gate',project,runtime}).volumes[0].phases;
 assert.equal(gate.P0.navigationAllowed,true);
 assert.equal(gate.P2.allowed,true);
 assert.equal(gate.P2.navigationAllowed,false);
 assert.throws(()=>check(),/请先保存并完成前一准备阶段/);
 const sourceTask={sourceId:'source-example',mode:'extract'};
 assert.throws(()=>check({},sourceTask),/请先保存并完成前一准备阶段/);
 assert.throws(()=>check({allowCharacterSource:true},{...sourceTask,sourceId:' '}),/请先保存并完成前一准备阶段/);
 assert.equal(check({allowCharacterSource:true},sourceTask).allowed,true);
 const addBlueprint=phase=>{
  const {type,slots}=PREPARATION_BLUEPRINTS[phase];
  project.cards.push(...slots.map(slot=>({id:slot.id,version:'1',type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'已确认设定'})));
 };
 addBlueprint('P0');
 assert.throws(()=>check(),/请先保存并完成前一准备阶段/);
 addBlueprint('P1');
 assert.equal(check().navigationAllowed,true);
});
test('章节候选序列化并重解析不会把15章正文重复并入单元概述',async t=>{
 const vm=await context(t),raw=JSON.parse(readFileSync(new URL('../android/app/src/test/resources/generation-fixtures.json',import.meta.url),'utf8')).P6;
 const options={phase:'P6',planningVersion:1,planningSchemaVersion:1,count:1};
 const first=run(vm,{operation:'candidates',text:JSON.stringify(raw),options});
 const wire=run(vm,{operation:'candidates-wire',cards:first.cards}).text;
 const second=run(vm,{operation:'candidates',text:wire,options});
 assert.equal(second.cards[0].unitSummary,first.cards[0].unitSummary);assert.equal(second.cards[0].content,first.cards[0].content);
});

test('预览隐去准备内容和拒答，正常正文不会变成错误码',async t=>{
 const vm=await context(t);
 const preview=text=>run(vm,{operation:'prose-preview',text}).text;
 assert.equal(preview('<think>未结束的推理'),'');
 assert.equal(preview('```markdown\n<think>隐藏</think>'),'');
 assert.equal(preview('<think>隐藏</think>\n银龙推开了窗。'),'银龙推开了窗。');
 assert.equal(preview('{"findings":[]}'),'');
 assert.equal(run(vm,{operation:'prose-refusal',text:'银龙推开了窗。'}).code,null);
 assert.equal(run(vm,{operation:'prose-refusal',text:'无法完成本次改写任务。缺少待改写原文。'}).code,'MODEL_INPUT_MISSING');
 assert.equal(run(vm,{operation:'rewrite-source',text:'待写'}).kind,'none');
 assert.equal(run(vm,{operation:'rewrite-source',text:'银龙推开了窗。'}).kind,'fragment');
});

test('模型目录采用明确限额，刷新不覆盖手动预算',()=>{
 const rows=catalogLimits([{id:'model',context_length:'64000',top_provider:{max_completion_tokens:9000}},{id:'model',limits:{context_window:32000,max_output_tokens:8000}},{id:'bad\nmodel',context_length:32000},{id:'unknown',max_input_tokens:4000}]);
 assert.deepEqual(rows,[{id:'model',contextLimit:32000,outputReserve:8000},{id:'unknown',contextLimit:undefined,outputReserve:undefined}]);
 const existing={contextLimit:15000,outputReserve:4000,limitSources:{contextLimit:'api',outputReserve:'manual'}};
 assert.deepEqual(applyCatalogLimits(existing,rows[0]),{...existing,contextLimit:32000});
 assert.equal(applyCatalogLimits(existing,{contextLimit:1024,outputReserve:2000}).contextLimit,15000);
});


test('移动导入沿用 PC 的预设诊断、角色卡规格和世界书词条映射',async t=>{
 const vm=await context(t);
 const load=(operation,value,options={})=>run(vm,{operation,text:JSON.stringify(value),...options});
 const preset=load('preset-normalize',{prompts:[],temperature:0.7,custom:{keep:true}},{name:'测试.json'});
 assert.deepEqual(preset.normalized.custom,{keep:true});
 assert.deepEqual(preset.unknownFields,['custom']);
 const inspect=data=>load('character-source',data,{preview:true,draftWorldbook:true});
 assert.equal(inspect({spec:'chara_card_v3',spec_version:'3.0',data:{name:'银龙'}}).characterName,'银龙');
 assert.throws(()=>inspect({spec:'chara_card_v3',spec_version:'4.0',data:{name:'银龙'}}),/CARD_SPEC_VERSION/);
 assert.throws(()=>inspect({spec:'chara_card_v2',data:{name:'银龙'}}),/CARD_SPEC_VERSION/);
 const book=value=>load('worldbook-normalize',value,{name:'测试.json'});
 const novel=book({lorebookVersion:5,entries:[{displayName:'灯塔',keys:['灯塔'],text:'海边灯塔',enabled:true,contextConfig:{budgetPriority:23}}]});
 assert.equal(novel.sourceFormat,'novel_lorebook');
 assert.equal(novel.entries[0].content,'海边灯塔');assert.equal(novel.entries[0].order,23);
 const agnai=book({kind:'memory',entries:[{name:'灯塔',keywords:['灯塔'],entry:'记忆正文',enabled:true,weight:7}]});
 assert.equal(agnai.sourceFormat,'agnai_memory_book');
 assert.deepEqual(agnai.entries[0].key,['灯塔']);assert.equal(agnai.entries[0].content,'记忆正文');
 const risu=book({type:'risu',data:[{key:'灯塔,海岸',secondkey:'雾',content:'记忆',insertorder:25}]});
 assert.deepEqual(risu.entries[0].keysecondary,['雾']);assert.equal(risu.entries[0].order,25);
 const embedded={spec:'chara_card_v3',spec_version:'3.0',data:{name:'银龙',character_book:{entries:[{id:5,keys:['雾'],comment:'世界',content:'记忆'}]}}};
 assert.equal(inspect(embedded).worldbookEntries,1);
 const entry=book(embedded).entries[0];
 assert.equal(entry.comment,'世界');assert.equal(entry.disable,true);assert.equal(entry.selective,false);
 const rawOnly=book({entries:[{unsupported:true}]});
 assert.equal(rawOnly.activationSupported,false);assert.deepEqual(rawOnly.rawEntries,[{unsupported:true}]);
});

test('编辑旧世界书沿用已绑定的书 ID 和词条键',async t=>{
 const vm=await context(t);
 const text=JSON.stringify({entries:{0:{uid:0,key:['港口'],content:'潮汐每天出现两次'}}});
 const saved=run(vm,{operation:'worldbook-normalize',name:'改名后的世界书.json',id:'wb-existing',text,sourceFormat:'world_json'});
 assert.equal(saved.bookId,'wb-existing');
 assert.equal(saved.entries[0]._plugin.bookId,'wb-existing');
 assert.match(saved.entryKeys[0],/^wb-existing/);
 assert.deepEqual(saved.entryIndex[saved.entryKeys[0]],saved.entries[0]);
});

test('接近 20 MiB 的世界书使用原件参数，返回单份规范化词条',async t=>{
 const vm=await context(t);
 const content='港🐉"\\\r\n'.repeat(1_350_000);
 const text='\uFEFF'+JSON.stringify({entries:{0:{uid:0,key:['港口'],content}},customField:true});
 const bytes=Buffer.byteLength(text);
 assert.ok(bytes>19*1024*1024&&bytes<=20*1024*1024);
 const hash=createHash('sha256').update(text).digest('hex');
 const bridge=vm.getProp(vm.global,'DragonCompiler');
 const invoke=vm.getProp(bridge,'invoke');
 const input=vm.newString(JSON.stringify({operation:'worldbook-normalize',name:'世界书.json',compact:true,rawDigest:{bytes,hash}}));
 const original=vm.newString(text);
 try{
  const result=vm.unwrapResult(vm.callFunction(invoke,bridge,input,original));
  try{
   const record=JSON.parse(vm.getString(result));
   assert.equal(record.rawHash,hash);
   assert.equal(record.rawBytes,bytes);
   assert.equal(record.entryCount,1);
   assert.ok(record.entries[0].content===content);
   assert.ok(!('rawText' in record)&&!('entryIndex' in record));
   assert.equal(record.bookLevel.customField,true);
  }finally{result.dispose()}
 }finally{original.dispose();input.dispose();invoke.dispose();bridge.dispose()}
});

test('生成投影保留大预设的提示词、绑定标识和采样请求',async t=>{
 const vm=await context(t),fixture=cases[0];
 const {keys}=run(vm,{operation:'preset-runtime-fields'});
 const fields=['version','type',...keys];
 for(const bundled of [false,true]){
  const data={...fixture.options.revision.normalized,temperature:0.62,extensions:{embedded:'x'.repeat(900000)}};
  const preset={id:'full',revision:2,rawHash:'original-digest',
   sourceFormat:bundled?'prompt_manager_bundle':fixture.options.revision.sourceFormat,
   normalized:bundled?{version:1,type:'preset',data,top_p:0.85}:data,rawText:JSON.stringify(data)};
  const select=value=>Object.fromEntries(Object.entries(value).filter(([key])=>fields.includes(key)));
  const {rawText,...rest}=preset;
  const projected={...rest,normalized:{...select(rest.normalized),...(bundled?{data:select(data)}:{})}};
  const input={contractVersion:'prompt-compile-v1',task:fixture.input,sources:fixture.sources,
   profile:fixture.options.profile,environment:fixture.options.environment};
  const original=run(vm,{...input,preset}),actual=run(vm,{...input,preset:projected});
  assert.deepEqual(actual.wire,original.wire);
  assert.deepEqual(actual.contextAudit,original.contextAudit);
  assert.equal(actual.provenance.outputHash,original.provenance.outputHash);
 }
});

test('工作流正文索引与桌面判定一致，含拒答、重复章节和记忆来源版本',async t=>{
 const vm=await context(t);
 const volumes=[1,2].map(n=>({id:'volume-0'+n,chapterCount:15}));
 const prose=volumes.flatMap(({id:volume})=>Array.from({length:15},(_,i)=>({
  volume,number:i+1,id:volume+'-'+i,version:'revision-'+i,adopted:true,text:'海风吹过灯塔。'
 })));
 const memory={type:'unit-memory',id:'memory',volume:volumes[0].id,number:1,version:'r1',status:'formal',content:'备忘',
  sourceChapterIds:prose.slice(0,15).map(chapter=>chapter.id),
  sourceVersions:Object.fromEntries(prose.slice(0,15).map(chapter=>[chapter.id,chapter.version]))};
 const project={volumes,scale:{volumeCount:2,locked:true,volumes},cards:[memory]};
 const refusal=' <think> '+ 'reason '.repeat(3000) +'</think>\n我无法完成这个任务。涉及内容安全。';
 for(const input of [prose,prose.map(chapter=>chapter===prose[2]?{...chapter,text:refusal}:chapter),
  [...prose,{...prose[2],id:'duplicate'}],[...prose,{...prose[0],volume:volumes[1].id,number:99}]]){
  const {refused}=run(vm,{operation:'workflow-classify',texts:input.map(chapter=>chapter.text)});
  const runtime={prose:input.map(({text,...chapter},i)=>({...chapter,refused:refused[i]}))};
  assert.deepEqual(run(vm,{operation:'gate',project,runtime,workflowSummaries:true}),getProjectWorkflow(project,{prose:input}));
 }
});

test('P0–P6 use their own review rules and recheck patched defects',async t=>{
 const vm=await context(t);
 const fixtures=JSON.parse(readFileSync(new URL('../android/app/src/test/resources/generation-fixtures.json',import.meta.url),'utf8'));
 fixtures.P2={cards:[{type:'character',title:'沈岚',content:'沿海灯塔的巡守人。',state:{
  name:'沈岚',identity:'灯塔巡守人',appearance:'穿蓝布长衫',personality:'谨慎而守信',motivation:'找回失落的海图',currentCondition:'正在查访港口'
 }}],plots:[]};
 fixtures.P3={cards:[{type:'world',title:'雾潮港',content:'每月初海雾封锁外港。',key:'harbor',parent:null}],plots:[]};
 for(const phase of ['P0','P1','P2','P3','P4','P5','P6']){
  const options={kind:'preparation',phase,volume:'volume-01',incrementalVersion:1,...(
   ['P0','P1'].includes(phase)?{blueprintVersion:1,blueprintSchemaVersion:2}:
   phase==='P2'?{characterGenerationVersion:1,planningVersion:1}:
   {planningVersion:1,planningSchemaVersion:1,...(['P5','P6'].includes(phase)?{count:1}:{})}
  )};
  const good=fixtures[phase],broken=structuredClone(good);
  if(['P0','P1','P5'].includes(phase))broken.cards.pop();
  else if(phase==='P2')broken.cards[0].state.personality='';
  else if(phase==='P3')broken.cards[0].content='';
  else if(phase==='P4')broken.cards[0].title='';
  else broken.cards[0].chapters.pop();
  const report=text=>run(vm,{operation:'report',text,options});
  assert.deepEqual(report(JSON.stringify(good)).rows.filter(row=>!row.valid),[],phase);
  const text=JSON.stringify(broken),failed=report(text);
  assert.ok(failed.rows.some(row=>!row.valid),phase);
  assert.equal(failed.repairable,true,phase);
  const reply=structuredClone(good);
  if(phase==='P4')reply.cards[0].repairTarget='index:0';
  const merged=run(vm,{operation:'improvement-merge',text,response:JSON.stringify(reply),options});
  assert.deepEqual(report(merged.text).rows.filter(row=>!row.valid),[],phase);
 }
});

test('新任务使用 v4，上下文布局和预设宏审计与桌面版一致',async t=>{
 const vm=await context(t);
 const entry=structuredClone(cases[0]);
 Object.assign(entry.options.profile,{promptLayoutVersion:3,contextStrategyVersion:4,dynamicSystemPlacement:'tail'});
 const expected=desktop.compilePrompt(desktop.createPromptSnapshot(entry.input,{sources:entry.sources}),entry.options);
 const actual=run(vm,{operation:'compile-snapshot',input:entry.input,sources:entry.sources,options:entry.options});
 assert.equal(actual.contextAudit.worldbookTrace.layoutReport.contextStrategyVersion,4);
 assert.deepEqual(actual,JSON.parse(JSON.stringify(expected)));
});
test('P2 参考人数不截断有效人物，允许本轮无需新增，结构损坏时先恢复',async t=>{
 const vm=await context(t);
 const options={phase:'P2',mode:'adapt',count:1,characterGenerationVersion:1,planningVersion:1};
 for(const count of [0,3]){
  const cards=Array.from({length:count},(_,i)=>({type:'character',title:'沈岚'+i,content:'沿海灯塔的巡守人。',state:{
   name:'沈岚'+i,identity:'灯塔巡守人',appearance:'穿蓝布长衫',personality:'谨慎而守信',motivation:'找回失落的海图',currentCondition:'正在查访港口'
  }}));
  const response=JSON.stringify({discussion:count?'整理人物':'无需新增人物',cards,plots:[]});
  const plan=run(vm,{operation:'improvement-plan',text:'返回内容损坏',options});
  assert.equal(plan.recover,true);
  const {text}=run(vm,{operation:'improvement-merge',text:'返回内容损坏',response,options:{...options,recover:true}});
  assert.equal(run(vm,{operation:'candidates',text,options}).cards.length,count);
  assert.ok(run(vm,{operation:'report',text,options}).rows.every(row=>row.valid));
 }
});
