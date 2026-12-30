import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore} from '../packages/project-store/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=','base64')
const customWorkflow=JSON.stringify({one:{class_type:'CLIPTextEncode',inputs:{text:'{{prompt}}'}},two:{class_type:'CLIPTextEncode',inputs:{text:'{{negative}}'}},three:{class_type:'KSampler',inputs:{positive:['one',0],negative:['two',0],seed:'{{seed}}'}},four:{class_type:'SaveImage',inputs:{images:['three',0],filename_prefix:'test'}}})

async function fixture(t){
 const home=mkdtempSync(join(tmpdir(),'dragon-comfy-')),requests=[],submissions=new Map(),events=[];let mode='success',serial=0,service
 const server=createServer(async(req,res)=>{
  const url=new URL(req.url,'http://localhost');let body='';for await(const part of req)body+=part;requests.push({path:url.pathname,body:body?JSON.parse(body):null})
  res.setHeader('Content-Type','application/json')
  if(url.pathname==='/object_info/CheckpointLoaderSimple'){res.end(JSON.stringify({CheckpointLoaderSimple:{input:{required:{ckpt_name:[['test.safetensors','second.safetensors']]}}}}));return}
  if(url.pathname==='/prompt'){const id=String(++serial);submissions.set(id,{mode,graph:JSON.parse(body).prompt});res.end(JSON.stringify({prompt_id:id}));return}
  if(url.pathname.startsWith('/history/')){const id=url.pathname.split('/').at(-1),entry=submissions.get(id)
   if(entry.mode==='transient'&&!entry.retried){entry.retried=true;res.writeHead(503).end('{}');return}
   if(entry.mode==='preview'){
    res.end(JSON.stringify({[id]:{outputs:{
     '3':{images:[{filename:'bad.png',type:'temp'}]},
     '7':{images:[{filename:'portrait.png',type:'output'}]}
    }}}));return
   }
   res.end(JSON.stringify(entry.mode==='wait'?{}:{[id]:entry.mode==='failure'?{status:{messages:[['execution_error',{exception_message:'工作流执行失败'}]]}}:{outputs:{[entry.graph.four?'four':'7']:{images:[{filename:entry.mode==='bad-png'?'bad.png':'portrait.png',subfolder:'',type:'output'}]}}}}));return}
  if(url.pathname==='/view'){res.setHeader('Content-Type','image/png');res.end(mode==='truncated'?png.subarray(0,-8):url.searchParams.get('filename')==='bad.png'?Buffer.from('not a PNG'):png);return}
  res.writeHead(404).end('{}')
 })
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const models=[]
 const options={home,onEvent:e=>events.push(e),generate:async function*(input){assert.equal(input.kind,'portrait-prompt');models.push(input);if(mode==='detail-failure'&&input.portraitSettings.refineDraft)throw Error('补全失败');yield {text:JSON.stringify({positive:'1girl, silver hair, violet eyes',negative:'blurry',explanation:'依据已保存外貌生成',warnings:[]}),finish_reason:'stop'}}}
 service=await createDesktopService(options)
 t.after(async()=>{await service.close();server.closeAllConnections();server.close();rmSync(home,{recursive:true,force:true})})
 let sequence=0
 return {home,events,requests,submissions,models,get service(){return service},setMode(value){mode=value},url:`http://127.0.0.1:${server.address().port}`,async restart(){await service.close();service=await createDesktopService(options)},command:(projectId,input)=>service.call('workflow.write',{projectId,requestId:`comfy-${++sequence}`,input}),async setup(){
  const work=await service.call('library.create',{title:'立绘验收',chapterCount:15}),root=service.rootOf(work.id),store=createWorkflowStore(root)
  const card=store.saveCard({id:'hero',type:'character',volume:'volume-01',title:'白发少女',character:{state:{name:'白发少女',appearance:'银白长发、紫色眼睛、白色衣裙'},effectiveFrom:{volume:'volume-01',number:1},asOf:{volume:'volume-01',number:0},status:'confirmed'}})
  const {config}=await service.call('comfy.read');await service.call('comfy.save',{expectedRevision:config.revision,config:{...config,url:this.url,checkpoint:'test.safetensors'}})
  return {work,card,store}
 },async settle(work,card){for(let i=0;i<300;i++){const result=await service.call('portrait.read',{projectId:work.id,cardId:card.id});if(result.portraitJob?.state!=='running'&&result.promptJob?.state!=='running'&&service.activeCount()===0)return result;await new Promise(r=>setTimeout(r,10))}assert.fail('portrait did not settle')}}
}

test('global ComfyUI configuration works before creating a book and validates revisions and API graphs',async t=>{
 const f=await fixture(t),initial=await f.service.call('comfy.read'),tested=await f.service.call('comfy.test',{url:f.url})
 assert.deepEqual(tested.checkpoints,['test.safetensors','second.safetensors']);assert.equal((await f.service.call('library.list')).works.length,0)
 const saved=await f.service.call('comfy.save',{config:{...initial.config,url:f.url,workflow:customWorkflow},expectedRevision:0});assert.equal(saved.config.revision,1)
 await assert.rejects(f.service.call('comfy.save',{config:saved.config,expectedRevision:0}),/已变化/)
 await assert.rejects(f.service.call('comfy.save',{config:{...saved.config,workflow:'{"nodes":[]}'},expectedRevision:1}),/API 格式/)
 await assert.rejects(f.service.call('comfy.save',{config:{...saved.config,width:777},expectedRevision:1}),/8 的倍数/)
 await f.restart();assert.equal((await f.service.call('comfy.read')).config.workflow,customWorkflow)
})

test('real HTTP portrait is persisted, version reads avoid resending image data, and reopening restores it',async t=>{
 const f=await fixture(t),{work,card}=await f.setup()
 const started=await f.command(work.id,{action:'portrait-start',cardId:card.id,expectedVersion:card.version,prompt:'silver hair',negative:'blur'})
 assert.equal(started.portraitJob.state,'running')
 const result=await f.settle(work,card);assert.equal(result.portraitJob.state,'completed');assert.equal(result.portrait.image,'data:image/png;base64,'+png.toString('base64'))
 assert.equal(f.requests.find(r=>r.path==='/prompt').body.prompt['2'].inputs.text,'silver hair')
 const repeat=await f.service.call('portrait.read',{projectId:work.id,cardId:card.id,portraitVersion:result.portrait.id});assert.equal(repeat.portrait.image,null)
 await f.restart();const reopened=await f.service.call('portrait.read',{projectId:work.id,cardId:card.id});assert.equal(reopened.portrait.id,result.portrait.id);assert.ok(reopened.portrait.image)
})

test('custom API workflow substitutes author text literally and keeps numeric seed',async t=>{
 const f=await fixture(t),{work,card}=await f.setup(),{config}=await f.service.call('comfy.read')
 await f.service.call('comfy.save',{config:{...config,checkpoint:'',workflow:customWorkflow},expectedRevision:config.revision})
 const prompt='portrait $& {{negative}}'
 await f.command(work.id,{action:'portrait-start',cardId:card.id,expectedVersion:card.version,prompt,negative:'blur'})
 assert.equal((await f.settle(work,card)).portraitJob.state,'completed')
 const graph=[...f.submissions.values()][0].graph;assert.equal(graph.one.inputs.text,prompt);assert.equal(graph.two.inputs.text,'blur');assert.equal(typeof graph.three.inputs.seed,'number')
})

for(const failure of ['failure','bad-png','truncated'])test(`background ${failure} reports one error and retains the previous portrait`,async t=>{
 const f=await fixture(t),{work,card}=await f.setup()
 await f.command(work.id,{action:'portrait-start',cardId:card.id,expectedVersion:card.version,prompt:'first'});const original=await f.settle(work,card)
 f.setMode(failure);await f.command(work.id,{action:'portrait-start',cardId:card.id,expectedVersion:card.version,prompt:'second'});const failed=await f.settle(work,card)
 assert.equal(failed.portraitJob.state,'failed');assert.equal(failed.portrait.id,original.portrait.id)
 const errors=f.events.filter(e=>e.type==='app-error');assert.equal(errors.length,1);assert.equal(errors[0].data.title,'角色立绘失败')
})

test('stop only cancels waiting and sends no global interrupt to the ComfyUI queue',async t=>{
 const f=await fixture(t),{work,card}=await f.setup();f.setMode('wait')
 const started=await f.command(work.id,{action:'portrait-start',cardId:card.id,expectedVersion:card.version,prompt:'waiting'})
 await f.command(work.id,{action:'portrait-stop',portraitJobId:started.portraitJob.id})
 const result=await f.settle(work,card);assert.equal(result.portraitJob.state,'stopped');assert.equal(result.portrait,null)
 assert.equal(f.requests.some(r=>r.path==='/interrupt'),false);assert.equal(f.events.filter(e=>e.type==='app-error').length,0)
})

test('changed character versions cannot replace existing portraits; shutdown releases pending renders',async t=>{
 const f=await fixture(t),{work,card,store}=await f.setup();f.setMode('wait')
 await f.command(work.id,{action:'portrait-start',cardId:card.id,expectedVersion:card.version,prompt:'old appearance'})
 store.saveCard({...card,expectedVersion:card.version,title:card.title,character:{...card.character,state:{...card.character.state,appearance:'新的黑色长发'}}})
 for(let i=0;i<100&&!f.submissions.size;i++)await new Promise(r=>setTimeout(r,10))
 for(const entry of f.submissions.values())entry.mode='success'
 const result=await f.settle(work,card);assert.equal(result.portraitJob.state,'failed');assert.equal(result.portrait,null);assert.match(result.portraitJob.reason,/已修改/)
 const current=store.getCard(card.id);f.setMode('wait');await f.command(work.id,{action:'portrait-start',cardId:card.id,expectedVersion:current.version,prompt:'new appearance'})
 await f.restart();assert.equal((await f.service.call('portrait.read',{projectId:work.id,cardId:card.id})).portrait,null)
})

test('portrait card image is scoped to a work, card and exact render, with no bytes in the workspace', async t=>{
 const f=await fixture(t), {work,card}=await f.setup()
 const other=await f.setup()
 const draw=async(seed)=>{
  await f.command(work.id,{action:'portrait-start',cardId:card.id,expectedVersion:card.version,prompt:'portrait',seed})
  return (await f.settle(work,card)).portrait
 }
 const first=await draw(0)
 assert.equal(first.seed,0)
 assert.equal(f.submissions.get('1').graph['5'].inputs.seed,0)
 assert.deepEqual([first.width,first.height],[1,1])
 const read=(projectId,imageId)=>f.service.call('portrait.image',{projectId,cardId:card.id,imageId})
 assert.equal((await read(other.work.id,first.id)).image,null)
 const current=await draw(1234)
 assert.notEqual(first.id,current.id)
 assert.equal((await read(work.id,first.id)).image,null)
 const snapshot=await f.service.call('workspace.read',{projectId:work.id})
 assert.equal(snapshot.portraits[card.id].id,current.id)
 assert.equal(JSON.stringify(snapshot).includes('data:image/'),false)
 await f.restart()
 assert.equal((await read(work.id,current.id)).image,current.image)
 await assert.rejects(f.command(work.id,{action:'portrait-start',cardId:card.id,expectedVersion:card.version,prompt:'bad',seed:-1}),/种子/)
})

for(const mode of ['preview','transient'])test('ComfyUI reads final output once without duplicate submission: '+mode,async t=>{
 const f=await fixture(t), {work,card}=await f.setup()
 f.setMode(mode)
 await f.command(work.id,{action:'portrait-start',cardId:card.id,expectedVersion:card.version,prompt:'portrait'})
 assert.equal((await f.settle(work,card)).portraitJob.state,'completed')
 assert.equal(f.requests.filter(r=>r.path==='/prompt').length,1)
 assert.equal(f.requests.filter(r=>r.path==='/view').length,1)
})

test('custom graph detects only actual inputs and enforces UTF-8 byte limit',async t=>{
 const f=await fixture(t), {config}=await f.service.call('comfy.read')
 const save=workflow=>f.service.call('comfy.save',{config:{...config,workflow},expectedRevision:0})
 const graph=JSON.parse(customWorkflow)
 graph.one._meta={title:'{{prompt}} {{negative}} {{seed}}'}
 graph.one.inputs.text='literal'
 await assert.rejects(save(JSON.stringify(graph)),/正向/)
 graph.one.inputs.text='{{prompt}}'
 await assert.rejects(save(JSON.stringify(graph)+'界'.repeat(90000)),/256 KiB/)
 graph.two.inputs.text='fixed'
 graph.three.inputs.seed=123
 await save(JSON.stringify(graph))
 const result=await f.service.call('comfy.read')
 assert.equal(result.config.supportsNegative,false)
 assert.equal(result.config.supportsSeed,false)
})

test('prompt must reach SaveImage and style follows connected nodes',async t=>{
 const f=await fixture(t), {config}=await f.service.call('comfy.read')
 const save=graph=>f.service.call('comfy.save',{config:{...config,workflow:JSON.stringify(graph)},expectedRevision:0})
 const graph=JSON.parse(customWorkflow)
 graph.three.inputs.positive=['missing',0]
 await assert.rejects(save(graph),/正向节点/)
 graph.three.inputs.positive=['two',0]
 graph.three.inputs.negative=['one',0]
 await assert.rejects(save(graph),/位置相反/)
 graph.three.inputs.positive=['one',0]
 graph.three.inputs.negative=['zero',0]
 graph.zero={class_type:'ConditioningZeroOut',inputs:{conditioning:['one',0]}}
 graph.one.class_type='CLIPTextEncodeFlux'
 graph.three.inputs.latent_image=['latent',0]
 graph.latent={class_type:'EmptySD3LatentImage',inputs:{width:1024,height:768}}
 const {config:custom}=await save(graph)
 assert.equal(custom.resolvedStyle,'natural')
 assert.equal(custom.supportsNegative,false)
 assert.deepEqual(custom.workflowSize,{width:1024,height:768})
 const {config:tags}=await f.service.call('comfy.save',{expectedRevision:1,config:{...custom,promptStyle:'tags'}})
 assert.equal(tags.resolvedStyle,'tags')
 await f.restart()
 assert.equal((await f.service.call('comfy.read')).config.resolvedStyle,'tags')
})

test('AI portrait prompt uses the saved character without changing its fields',async t=>{
 const f=await fixture(t),{work,card,store}=await f.setup()
 for(const plan of Object.values(PREPARATION_BLUEPRINTS))for(const slot of plan.slots)store.saveCard({id:slot.id,type:plan.type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'全书基线与长期规划。'})
 await f.command(work.id,{action:'character-portrait-prompt',volume:'volume-01',cardId:card.id,expectedVersion:card.version,state:card.character.state,effectiveFrom:card.character.effectiveFrom})
 const result=await f.settle(work,card);assert.equal(result.promptJob.state,'completed');assert.match(result.promptJob.candidate.positive,/silver hair/);assert.equal(store.getCard(card.id).version,card.version)
 assert.equal(f.models.length,2)
 assert.equal(f.models[0].portraitSettings.promptStyle,'tags')
 assert.equal(f.models[1].portraitSettings.refineDraft,true)
 assert.equal(f.models[1].dynamicPayload.positive,'1girl, silver hair, violet eyes')
 assert.equal(f.submissions.size,0)
 assert.match(result.promptJob.candidate.warnings[0],/仍较简略/)
 f.setMode('detail-failure')
 await f.command(work.id,{action:'character-portrait-prompt',volume:'volume-01',cardId:card.id,expectedVersion:card.version})
 const fallback=await f.settle(work,card)
 assert.equal(f.models.length,4)
 assert.equal(fallback.promptJob.state,'completed')
 assert.match(fallback.promptJob.candidate.positive,/silver hair/)
 assert.match(fallback.promptJob.candidate.warnings[0],/保留首轮/)
 assert.equal(f.events.filter(e=>e.type==='app-error').length,1)
 await f.command(work.id,{action:'character-portrait-prompt',volume:'volume-01',cardId:card.id,expectedVersion:card.version,instructions:'只要 3 个标签'})
 await f.settle(work,card)
 assert.equal(f.models.length,5)
 assert.equal(f.submissions.size,0)
})
