import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createServer} from 'node:http'
import {randomUUID} from 'node:crypto'
import {createConnectionService} from '../packages/provider-gateway/index.mjs'
import {createPromptSnapshot} from '../packages/prompt-compiler/index.mjs'
import {discoverModelLimits,modelCatalogUrl,fetchModelCatalog,modelLimits} from '../packages/provider-gateway/model-catalog.mjs'

const model=(id,extra={})=>({id,name:id,model:id,protocol:'chat-completion',contextLimit:131072,outputReserve:8192,timeout:30,maxRetries:0,...extra})
const capabilityProvider={id:'capability-supplier',name:'模型限额测试',baseUrl:'https://example.invalid',apiKey:'fake'}
function fixture(t){
  const home=mkdtempSync(join(tmpdir(),'dragon-providers-')),secrets=new Map()
  const credentials={resolve:id=>({value:secrets.get(id)??''}),describe:id=>({configured:secrets.has(id)}),set:(id,value)=>{secrets.set(id,value);return {ok:true}},unset:id=>{secrets.delete(id);return {ok:true}}}
  const service=createConnectionService({home,credentials}),file=join(home,'novel-workshop/connections.json')
  t.after(()=>{service.dispose();rmSync(home,{recursive:true,force:true})})
  return {service,home,secrets,file}
}
async function server(t,handler){const server=createServer(handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));t.after(()=>{server.closeAllConnections();server.close()});return `http://127.0.0.1:${server.address().port}`}

test('numbered general rules preserve legacy text, order and boundaries across settings saves',async t=>{
  const {service,file}=fixture(t)
  const original='保留作者意图。\n\n现有规则中的空行保持原样。'
  const provider={id:'vendor',name:'供应商',baseUrl:'https://example.invalid',apiKey:'fake',models:[model('model-a')]}
  let settings=await service.save({revision:0,provider,defaults:{global:'model-a'},generalGenerationRules:original})
  assert.deepEqual(settings.generalGenerationRuleEntries,[original])
  const entries=[original,'对话符合人物身份。','保留正文时间顺序。']
  settings=await service.save({revision:settings.revision,generalGenerationRuleEntries:[entries[0],' ',...entries.slice(1),'']})
  assert.deepEqual(settings.generalGenerationRuleEntries,entries)
  assert.equal(settings.generalGenerationRules,entries.join('\n\n'))
  settings=await service.save({revision:settings.revision,defaults:{review:'model-a'}})
  assert.deepEqual((await service.read()).generalGenerationRuleEntries,entries)

  const {profile}=await service.resolve({taskType:'prose'})
  const sources={global:[],world:[],volume:[],memories:[],previousProse:[],currentProse:[],excluded:[],warnings:[]}
  const snapshot=createPromptSnapshot({kind:'preparation',phase:'P0'},{sources,generalGenerationRules:profile.generalGenerationRules})
  assert.ok(snapshot.blocks.find(block=>block.id==='general-rules').content.includes(entries.join('\n\n')))
  const before=readFileSync(file,'utf8')
  assert.equal((await service.save({revision:settings.revision,generalGenerationRuleEntries:['甲'.repeat(32000),'乙']})).ok,false)
  assert.equal((await service.save({revision:settings.revision-1,generalGenerationRuleEntries:[]})).code,'CONNECTION_STALE')
  assert.equal(readFileSync(file,'utf8'),before)

  settings=await service.save({revision:settings.revision,generalGenerationRuleEntries:['  ']})
  assert.deepEqual(settings.generalGenerationRuleEntries,[])
  assert.equal((await service.resolve({taskType:'prose'})).profile.generalGenerationRules,'')
  settings=await service.save({revision:settings.revision,generalGenerationRules:original})
  assert.deepEqual(settings.generalGenerationRuleEntries,[original])
})

test('legacy profiles become separate providers without changing IDs, bindings or credentials',async t=>{
  const f=fixture(t),profiles=['old-a','old-b'].map(id=>({...model(id),baseUrl:'https://same.example/v1'}))
  const original={version:1,revision:7,profiles,defaults:{global:'old-a',review:'old-b'},works:{[f.home]:{prose:'old-b'}}}
  mkdirSync(join(f.home,'novel-workshop'),{recursive:true});writeFileSync(f.file,JSON.stringify(original))
  f.secrets.set('NOVEL_WORKSHOP_OLD_A_API_KEY','account-a');f.secrets.set('NOVEL_WORKSHOP_OLD_B_API_KEY','account-b')
  const read=await f.service.read();assert.equal(read.providers.length,2);assert.deepEqual(read.defaults,original.defaults)
  assert.deepEqual(read.profiles.map(p=>p.id),['old-a','old-b']);assert.equal(read.profiles.every(p=>p.keyConfigured),true)
  assert.deepEqual(JSON.parse(readFileSync(f.file,'utf8')),original,'reading must not mutate legacy configuration')
  const saved=await f.service.save({revision:7,provider:{...read.providers[0],models:[{...read.profiles[0],name:'renamed'}]}})
  assert.equal(saved.ok,true);assert.deepEqual(saved.works,original.works);assert.deepEqual(saved.defaults,original.defaults)
  const resolved=await f.service.resolve({connectionId:'old-a'},{source:'saved'});assert.equal(resolved.ok,true)
  assert.equal((await f.service.resolveProviderDraft({provider:saved.providers.find(p=>p.id==='old-a')})).apiKey,'account-a')
  assert.doesNotMatch(readFileSync(f.file,'utf8'),/account-a|account-b/)
})

test('provider can be saved before adding models; multiple models share one encrypted credential reference',async t=>{
  const f=fixture(t),provider={id:'provider-a',name:'我的中转站',baseUrl:'https://relay.example/v1',apiKey:'private-key',models:[]}
  let result=await f.service.save({revision:0,provider});assert.equal(result.ok,true);assert.equal(result.profiles.length,0)
  result=await f.service.save({revision:result.revision,provider:{...provider,apiKey:'',models:[model('model-a'),model('model-b',{outputReserve:4096})]},defaults:{global:'model-a',review:'model-b'}})
  assert.equal(result.ok,true);assert.equal(result.profiles.length,2);assert.equal(f.secrets.size,1)
  assert.ok(result.profiles.every(p=>p.keyConfigured&&p.credentialId==='provider-a'))
  const frozen=structuredClone((await f.service.resolve({connectionId:'model-b'},{source:'saved'})).profile)
  const draft={...provider,apiKey:'',baseUrl:'https://unconfirmed.invalid/v1'}
  await assert.rejects(f.service.resolveProviderDraft({provider:draft}),{code:'MODEL_NOT_CONFIGURED'})
  assert.equal((await f.service.resolveProviderDraft({provider:{...draft,baseUrl:'https://relay.example/another'}})).apiKey,'private-key')
  assert.equal((await f.service.resolveProviderDraft({provider:{...draft,apiKey:'explicit-key'}})).apiKey,'explicit-key')
  result=await f.service.save({revision:result.revision,provider:{...provider,apiKey:'',baseUrl:'https://relay.example/v2',models:[model('model-a'),model('model-b')]}})
  assert.equal((await f.service.resolve({connectionId:'model-b',frozenProfile:frozen},{source:'saved'})).profile.baseUrl,'https://relay.example/v1')
  const rejected=await f.service.save({revision:result.revision,provider:{...draft,models:[model('model-a'),model('model-b')]}})
  assert.equal(rejected.code,'MODEL_NOT_CONFIGURED')
  assert.equal((await f.service.read()).revision,result.revision)
  const changed=await f.service.save({revision:result.revision,provider:{...provider,apiKey:'new-private-key',baseUrl:'https://new.example/v1',models:[model('model-a'),model('model-b')]}})
  assert.equal(changed.ok,true);assert.equal((await f.service.resolve({connectionId:'model-b'},{source:'saved'})).profile.baseUrl,'https://new.example/v1')
  assert.equal((await f.service.resolve({connectionId:'model-b',frozenProfile:frozen},{source:'saved'})).code,'CONNECTION_MISSING')
  assert.doesNotMatch(JSON.stringify(changed)+readFileSync(f.file,'utf8'),/private-key/)
})

test('deletion requires explicit confirmation when referenced and never silently selects another model',async t=>{
  const f=fixture(t),provider={id:'vendor',name:'供应商',baseUrl:'https://relay.example',apiKey:'secret',models:[model('model-a'),model('model-b')]}
  let result=await f.service.save({revision:0,provider,defaults:{global:'model-a',review:'model-a'},workBinding:{root:f.home,taskType:'prose',connectionId:'model-a'}})
  const before=readFileSync(f.file,'utf8')
  const blocked=await f.service.save({revision:result.revision,provider:{...provider,models:[model('model-b')]}})
  assert.equal(blocked.code,'MODELS_IN_USE');assert.equal(blocked.references.length,3);assert.equal(readFileSync(f.file,'utf8'),before)
  result=await f.service.save({revision:result.revision,provider:{...provider,models:[model('model-b')]},confirmRemoval:true})
  assert.equal(result.ok,true);assert.equal(result.defaults.global,undefined);assert.equal(result.defaults.review,undefined);assert.equal(result.works[f.home].prose,undefined)
  result=await f.service.save({revision:result.revision,deleteProviderId:'vendor',confirmRemoval:true});assert.equal(result.ok,true);assert.equal(f.secrets.size,0);assert.equal(result.providers.length,0)
})

test('invalid or stale provider saves preserve config and secrets; model identity cannot be stolen',async t=>{
  const f=fixture(t),provider={id:'vendor',name:'供应商',baseUrl:'https://relay.example',apiKey:'secret',models:[model('model-a')]}
  let result=await f.service.save({revision:0,provider})
  const before=readFileSync(f.file,'utf8')
  for(const input of [{revision:0,provider:{...provider,apiKey:'changed'}},{revision:result.revision,provider:{...provider,models:[model('model-a',{outputReserve:200000})]}},{revision:result.revision,provider:{...provider,id:'other'}}]){
    const fail=await f.service.save(input);assert.equal(fail.ok,false);assert.equal(readFileSync(f.file,'utf8'),before);assert.deepEqual([...f.secrets.values()],['secret'])
  }
})

test('model directory URLs follow the generation endpoint and support explicit endpoint inputs',()=>{
  for(const [input,expected] of [['https://a.example','https://a.example/v1/models'],['https://a.example/api/v1/','https://a.example/api/v1/models'],['https://a.example/api/chat/completions','https://a.example/api/models'],['https://a.example/v1/completions','https://a.example/v1/models'],['https://a.example/v1/models','https://a.example/v1/models']])assert.equal(modelCatalogUrl(input),expected)
  assert.throws(()=>modelCatalogUrl('https://user:secret@a.example'))
  assert.equal(modelCatalogUrl('https://api.deepseek.com'),'https://api.deepseek.com/models')
})

test('catalog limits take precedence, selected model details fill only missing fields and unsupported details are optional',async t=>{
 const requests=[],f=fixture(t),url=await server(t,(req,res)=>{
  requests.push(req.url)
  const values={'/v1/models':{data:[{id:'deepseek-v4-pro',context_window:1048576,max_output_tokens:393216},{id:'vendor/partial',context_window:524288},{id:'missing'}]},'/v1/models/vendor%2Fpartial':{id:'vendor/partial',context_window:1000000,max_output_tokens:262144},'/v1/models/manual':{id:'manual',context_window:2097152,max_output_tokens:300000}}
  if(!Object.hasOwn(values,req.url)){res.writeHead(404);res.end();return}
  res.end(JSON.stringify(values[req.url]))
 })
 const value=await f.service.modelLimits({requestId:randomUUID(),provider:{...capabilityProvider,baseUrl:url},modelIds:['deepseek-v4-pro','vendor/partial','manual','missing']})
 assert.deepEqual(value.modelLimits,{'deepseek-v4-pro':{contextLimit:1048576,outputReserve:393216},'vendor/partial':{contextLimit:524288,outputReserve:262144},manual:{contextLimit:2097152,outputReserve:300000}})
 assert.equal(requests.includes('/v1/models/deepseek-v4-pro'),false)
 assert.equal(requests.includes('/v1/models/missing'),true)
 const failure=await discoverModelLimits({baseUrl:url,apiKey:'unused'},['missing'],{fetchImpl:async()=>{throw new TypeError('network unavailable')}})
 assert.deepEqual(failure,{})
})

test('new settings fall back to one million and 250 thousand, and larger confirmed limits persist',async t=>{
 const f=fixture(t),limits={contextLimit:2097152,outputReserve:393216}
 const saved=await f.service.save({revision:0,provider:{...capabilityProvider,models:[{id:'default-model',model:'default-model'},{id:'small',model:'small',contextLimit:32768},model('reported',{...limits,apiLimits:limits,limitSources:{contextLimit:'api',outputReserve:'api'}})]}})
 assert.equal(saved.ok,true,saved.reason)
 const models=Object.fromEntries(saved.profiles.map(model=>[model.id,model]))
 assert.equal(models['default-model'].contextLimit,1000000);assert.equal(models['default-model'].outputReserve,250000)
 assert.equal(models.small.contextLimit,32768);assert.equal(models.small.outputReserve,8192)
 assert.equal(models.reported.contextLimit,limits.contextLimit);assert.equal(models.reported.outputReserve,limits.outputReserve)
 const previous=JSON.parse(readFileSync(f.file,'utf8'))
 Object.assign(previous.profiles.find(model=>model.id==='default-model'),{contextLimit:131072,outputReserve:8192})
 writeFileSync(f.file,JSON.stringify(previous))
 const reread=(await f.service.read()).profiles.find(model=>model.id==='default-model')
 assert.equal(reread.contextLimit,1000000);assert.equal(reread.outputReserve,250000)
})

test('incompatible capacity pairs still query model details for a usable output limit',async()=>{
 const context=32768,known={corrected:{contextLimit:context,outputReserve:40000},conflict:{outputReserve:40000}},requested=[]
 const limits=await discoverModelLimits(capabilityProvider,['corrected','conflict'],{known,fetchImpl:async url=>{
  const id=url.split('/').at(-1);requested.push(id)
  return Response.json({id,context_window:context,max_output_tokens:id==='corrected'?4096:8192})
 }})
 assert.deepEqual(requested.sort(),['conflict','corrected'])
 assert.deepEqual(limits,{corrected:{contextLimit:context,outputReserve:4096},conflict:{contextLimit:context,outputReserve:8192}})
})

test('discovery uses unsaved fields, deduplicates IDs, hides credentials and never persists or removes models',async t=>{
  const f=fixture(t),requests=[]
  const url=await server(t,(req,res)=>{requests.push({path:req.url,key:req.headers.authorization});res.setHeader('content-type','application/json');res.end(JSON.stringify({data:[{id:'z-model'},{id:'a-model'},{id:'z-model'},{id:42}]}))})
  const result=await f.service.models({requestId:randomUUID(),provider:{id:'draft',name:'未保存',baseUrl:url,apiKey:'draft-secret'}})
  assert.deepEqual(result.models,['a-model','z-model']);assert.equal(requests[0].path,'/v1/models');assert.equal(requests[0].key,'Bearer draft-secret')
  assert.equal((await f.service.read()).providers.length,0);assert.equal(f.secrets.size,0);assert.doesNotMatch(JSON.stringify(result),/draft-secret/)
})

test('directory auth/format failures are not retried; transient failures retry at most four times',async t=>{
  for(const status of [401,404,200]){let calls=0;const url=await server(t,(req,res)=>{calls++;res.writeHead(status);res.end('<html>not a model directory</html>')});await assert.rejects(()=>fetchModelCatalog({baseUrl:url,apiKey:'secret'},{wait:async()=>true}),e=>status===200?e.code==='MODEL_CATALOG_INVALID':e.httpStatus===status);assert.equal(calls,1)}
  let calls=0;const waits=[],url=await server(t,(req,res)=>{calls++;res.writeHead(503,{'Retry-After':'2'});res.end('{}')})
  await assert.rejects(()=>fetchModelCatalog({baseUrl:url,apiKey:'secret'},{wait:async ms=>{waits.push(ms);return true}}),e=>e.reconnects===4&&e.httpStatus===503)
  assert.equal(calls,5);assert.deepEqual(waits,[2000,2000,4000,8000])
})

test('cancel before dispatch and during discovery prevents late results and saves nothing',async t=>{
  const f=fixture(t);let entered
  const started=new Promise(resolve=>{entered=resolve}),url=await server(t,()=>entered())
  const id=randomUUID();f.service.cancelRequest({requestId:id})
  assert.equal((await f.service.models({requestId:id,provider:{}})).cancelled,true)
  const requestId=randomUUID(),pending=f.service.models({requestId,provider:{id:'draft',name:'草稿',baseUrl:url,apiKey:'secret'}})
  await started;f.service.cancelRequest({requestId});assert.equal((await pending).cancelled,true);assert.equal((await f.service.read()).providers.length,0)
})

test('draft model probe uses unsaved model and credentials without saving; repeated IDs do not redispatch',async t=>{
  const f=fixture(t),sent=[];const url=await server(t,async(req,res)=>{let raw='';for await(const part of req)raw+=part;sent.push({body:JSON.parse(raw),key:req.headers.authorization});res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{delta:{content:'OK'},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')})
  const input={requestId:randomUUID(),provider:{id:'draft',name:'草稿',baseUrl:url,apiKey:'draft-secret'},model:model('draft-model')}
  assert.equal((await f.service.probe(input)).ok,true);assert.equal(sent[0].body.model,'draft-model');assert.equal(sent[0].key,'Bearer draft-secret')
  assert.equal((await f.service.probe(input)).cancelled,true);assert.equal(sent.length,1);assert.equal((await f.service.read()).profiles.length,0)
})

test('model capabilities use explicit API fields, deduplicate conservatively and never invent limits',async()=>{
  assert.deepEqual(modelLimits({id:'huge-model-1m',max_tokens:8192}),{})
  assert.deepEqual(modelLimits({context_length:'262144',top_provider:{context_length:131072,max_completion_tokens:32768}}),{contextLimit:131072,outputReserve:32768})
  assert.deepEqual(modelLimits({context_window:0,max_output_tokens:true,contextLimit:NaN,outputReserve:'4k'}),{})
  const result=await fetchModelCatalog({baseUrl:'https://example.invalid/v1',apiKey:'fake'},{fetchImpl:async()=>new Response(JSON.stringify({data:[
    {id:'a',context_length:262144,max_output_tokens:32768},{id:'a',context_window:131072,max_completion_tokens:16384},
    {id:'b',created:2000000,max_tokens:8192},{id:'c',context_length:2097152,max_output_tokens:262144},
    {id:'__proto__',limits:{context_window:64000,max_output_tokens:4096}}
  ]}))})
  assert.deepEqual(result.modelLimits.a,{contextLimit:131072,outputReserve:16384})
  assert.equal(result.modelLimits.b,undefined)
  assert.deepEqual(result.modelLimits.c,{contextLimit:2097152,outputReserve:262144},'advertised limits stay exact even beyond editable app bounds')
  assert.deepEqual(result.modelLimits.__proto__,{contextLimit:64000,outputReserve:4096})
})

test('provider protocol governs every saved model, legacy profile updates and unsaved probes',async t=>{
  const f=fixture(t),sent=[]
  const url=await server(t,async(req,res)=>{let body='';for await(const chunk of req)body+=chunk;sent.push({url:req.url,body:JSON.parse(body)});res.setHeader('content-type','text/event-stream');res.end('data: {"choices":[{"text":"OK","finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')})
  const provider={id:'supplier',name:'统一协议',baseUrl:url+'/v1',apiKey:'fake',protocol:'text-completion',models:[model('a'),model('b')]}
  let saved=await f.service.save({revision:0,provider,defaults:{global:'a'}})
  assert.equal(saved.ok,true);assert.equal(saved.providers[0].protocol,'text-completion');assert.ok(saved.profiles.every(profile=>profile.protocol==='text-completion'))
  const resolved=await f.service.resolve({connectionId:'b'},{source:'saved'});assert.equal(resolved.profile.protocol,'text-completion');assert.equal(resolved.adapter.protocol,'text-completion')
  assert.equal((await f.service.probe({requestId:randomUUID(),provider,model:model('b')})).ok,true)
  assert.equal(sent[0].url,'/v1/completions');assert.equal(typeof sent[0].body.prompt,'string');assert.equal(sent[0].body.messages,undefined)
  const revision=saved.revision
  const invalid=await f.service.save({revision,provider:{...provider,protocol:'unsupported',apiKey:'must-not-save'}})
  assert.equal(invalid.ok,false);assert.equal((await f.service.read()).revision,revision);assert.equal((await f.service.resolveProviderDraft({provider})).apiKey,'fake')
  saved=await f.service.save({revision,profile:{...saved.profiles[0],protocol:'chat-completion'}})
  assert.equal(saved.ok,true);assert.ok(saved.profiles.every(profile=>profile.protocol==='chat-completion'));assert.equal(saved.providers[0].protocol,'chat-completion')
})

test('API capability values and their origins survive save and reread without arbitrary metadata',async t=>{
  const f=fixture(t),profile={...model('a',{contextLimit:262144,outputReserve:32768}),apiLimits:{contextLimit:262144,outputReserve:32768,secret:'never-store'},limitSources:{contextLimit:'api',outputReserve:'manual',secret:'never-store'}}
  const saved=await f.service.save({revision:0,provider:{id:'supplier',name:'API限额',baseUrl:'https://example.invalid/v1',apiKey:'fake',models:[profile]}})
  assert.equal(saved.ok,true)
  const reread=(await f.service.read()).profiles[0]
  assert.deepEqual(reread.apiLimits,{contextLimit:262144,outputReserve:32768});assert.deepEqual(reread.limitSources,{contextLimit:'api',outputReserve:'manual'})
  assert.doesNotMatch(readFileSync(f.file,'utf8'),/never-store/)
})
