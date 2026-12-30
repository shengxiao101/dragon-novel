import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {randomUUID} from 'node:crypto'
import {createServer} from 'node:http'
import {createBookIdeation} from '../packages/workflow-runtime/book-ideation.mjs'
import {bookIdeationMessages,parseBookIdeation} from '../packages/prompt-compiler/book-ideation.mjs'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'

const input=(extra={})=>({requestId:randomUUID(),title:'',idea:'',genre:'悬疑',volumeCount:2,chapterCount:120,...extra})
const answer={title:'月下归人',idea:'失去记忆的巡夜人为了查明旧案，与知道真相却不肯开口的搭档追寻城市失踪者。'}
function ideation(stream,resolve){return createBookIdeation({connections:{resolve:resolve??(async request=>({ok:true,profile:{model:'setting-model',outputReserve:8192,generalGenerationRules:'保留作者的核心设定'},adapter:{stream}}))}})}

test('pure ideation contract carries authors intent and only returns editable title and idea',()=>{
 const data=input({title:'  我的书名  ',idea:'不改变双主角关系'})
 const messages=bookIdeationMessages(data,'使用中文')
 assert.match(messages[0].content,/保留核心设定/);assert.match(messages[0].content,/使用中文/)
 assert.equal(JSON.parse(messages[1].content.split('\n')[1]).idea,data.idea)
 assert.doesNotMatch(JSON.stringify(messages),/龙娘|立绘/)
 assert.deepEqual(parseBookIdeation('```json\n'+JSON.stringify({...answer,title:'被擅自改名',volumeCount:99})+'\n```',data),{...answer,title:data.title})
 assert.deepEqual(parseBookIdeation(JSON.stringify(answer),input()),answer)
 for(const raw of ['not json','{}','{"title":"新书","idea":""}',JSON.stringify({...answer,idea:'字'.repeat(20001)})])assert.throws(()=>parseBookIdeation(raw,input()),{code:'IDEATION_INVALID_RESPONSE'})
})

test('requestReset discards interrupted output; calls setting resolver and preserves existing title',async()=>{
 let resolvedInput,requestBody
 const flow=ideation(null,async request=>{resolvedInput=request;return {ok:true,profile:{model:'setting',outputReserve:1000},adapter:{async *stream(body){requestBody=body;yield {text:'旧的半截'};yield {requestReset:true};yield {text:JSON.stringify(answer),finish_reason:'stop'}}}}})
 const result=await flow.generate(input({title:'我的名字'}))
 assert.deepEqual(resolvedInput,{taskType:'setting'});assert.equal(requestBody.model,'setting');assert.equal(result.title,'我的名字');assert.equal(result.idea,answer.idea);assert.equal(flow.activeCount(),0)
})

test('closing while resolving connection cancels before dispatch; duplicate requests never dispatch twice',async()=>{
 let release,dispatched=0
 const flow=ideation(null,()=>new Promise(r=>{release=r})),data=input(),pending=flow.generate(data)
 assert.equal(flow.activeCount(),1);await assert.rejects(flow.generate(input()),/已有/)
 flow.cancel(data);release({ok:true,profile:{},adapter:{async *stream(){dispatched++}}})
 assert.equal((await pending).cancelled,true);assert.equal(dispatched,0)
 assert.equal((await flow.generate(data)).cancelled,true)
 const newer=input();flow.cancel(newer);assert.equal((await flow.generate(newer)).cancelled,true)
})

test('cancel during stream and service dispose discard partial content without failure',async()=>{
 for(const dispose of [false,true]){
  let started,release
  const ready=new Promise(r=>started=r),flow=ideation(async function*(){yield {text:'部分内容'};started();await new Promise(r=>release=r);throw Error('socket closed')})
  const data=input(),pending=flow.generate(data);await ready
  if(dispose)flow.dispose();else flow.cancel(data)
  release();assert.deepEqual(await pending,{ok:true,cancelled:true})
 }
})

test('invalid or truncated response fails without adopting partial content',async()=>{
 for(const text of ['{}','拒绝提供协助']){
  const flow=ideation(async function*(){yield {text,finish_reason:'stop'}})
  await assert.rejects(flow.generate(input()))
 }
 const flow=ideation(async function*(){yield {text:JSON.stringify(answer),finish_reason:'length'}})
 await assert.rejects(flow.generate(input()),/未完整返回/)
})

test('real projectless ideation uses setting/default selection, reconnects and cancels without creating a work',async t=>{
 let hits=0,slow=false,receivedSlow,modelIds=[],bodies=[]
 const server=createServer(async(req,res)=>{
  let raw='';for await(const chunk of req)raw+=chunk
  const data=JSON.parse(raw);hits++;modelIds.push(data.model);bodies.push(raw)
  if(slow){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': waiting\n\n');receivedSlow();return}
  if(hits===1){res.writeHead(503);res.end('{}');return}
  res.writeHead(200,{'Content-Type':'text/event-stream'})
  res.write(`data: ${JSON.stringify({choices:[{delta:{content:JSON.stringify(answer)},finish_reason:'stop'}]})}\n\n`);res.end('data: [DONE]\n\n')
 })
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const home=mkdtempSync(join(tmpdir(),'dragon-ideation-')),events=[],service=await createDesktopService({home,onEvent:e=>events.push(e)})
 t.after(async()=>{await service.close();server.closeAllConnections();server.close();rmSync(home,{recursive:true,force:true})})
 let settings=await service.call('settings.read')
 for(const id of ['default','setting'])settings=await service.call('settings.save',{revision:settings.revision,profile:{id,name:id,model:id,baseUrl:`http://127.0.0.1:${server.address().port}/v1`,apiKey:'local-test',contextLimit:131072,outputReserve:8192,timeout:15,maxRetries:0},defaults:{global:'default',...(id==='setting'?{setting:'setting'}:{})}})
 const data=input(),result=await service.call('library.ideate',data)
 assert.equal(result.idea,answer.idea);assert.deepEqual(modelIds,['setting','setting']);assert.equal(bodies[0],bodies[1])
 assert.deepEqual((await service.call('library.list')).works,[]);assert.deepEqual(readdirSync(join(home,'works')),[])
 assert.equal(events.filter(e=>e.type==='reconnect'&&e.data.state==='reconnecting').length,1)
 settings=await service.call('settings.save',{revision:settings.revision,defaults:{setting:''}})
 await service.call('library.ideate',input());assert.equal(modelIds.at(-1),'default')
 slow=true;const ready=new Promise(r=>receivedSlow=r),next=input(),pending=service.call('library.ideate',next);await ready
 assert.ok(service.activeCount()>0,'建书构思仍在等待模型响应，却被主窗口判为空闲')
 await service.call('library.cancel-ideation',{requestId:next.requestId})
 const cancelled=await Promise.race([pending,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('cancel did not abort HTTP request')),3000);timer.unref()})])
 assert.equal(cancelled.cancelled,true);assert.equal(service.activeCount(),0);assert.equal(events.filter(e=>e.type==='app-error').length,0)
})
