import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,relative,isAbsolute} from 'node:path'
import {createServer} from 'node:http'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore} from '../packages/project-store/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
const home=mkdtempSync(join(tmpdir(),'dragon-candidate-ui-')),packaged=process.argv.includes('--packaged'),requests=[]
const role=name=>({title:name,content:`${name}驻守海岸灯塔，正在寻找失散的亲人。`,origin:'adapted',evidence:[],state:{name,identity:'海岸灯塔守望者',appearance:'银发紫眸，佩戴铜铃',personality:'谨慎坚定，遇事先行观察',motivation:'寻找失踪亲人并守住灯塔',currentCondition:'在灯塔等待商船来信'}})
const oldReply={discussion:'UNADOPTED_HISTORY_MARKER：沈舟的提案仍未采纳。',cards:[role('沈舟')],plots:[]},freshReply={discussion:'本轮独立构思',cards:[role('林晚')],plots:[]}
const service=await createDesktopService({home,generate:async function*(){yield{text:JSON.stringify(oldReply),finish_reason:'stop'}}}),work=await service.call('library.create',{title:'候选上下文隔离验收',chapterCount:15}),store=createWorkflowStore(service.rootOf(work.id))
for(const phase of ['P0','P1'])for(const slot of PREPARATION_BLUEPRINTS[phase].slots)store.saveCard({id:slot.id,type:PREPARATION_BLUEPRINTS[phase].type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'正式全书创作基线。'})
const first=await service.call('workflow.write',{projectId:work.id,requestId:crypto.randomUUID(),input:{action:'start',kind:'preparation',phase:'P2',volume:'volume-01',instructions:'OLD_AUTHOR_NOTE'}})
for(let i=0;i<150;i++){const {job}=await service.call('workflow.inspect',{projectId:work.id,query:{jobId:first.job.id}});if(job.state!=='running'){assert.equal(job.state,'completed',job.reason);assert.equal(job.candidates.cards[0].adoptedId,undefined);break}await new Promise(r=>setTimeout(r,10))}await service.close()
const server=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;requests.push(JSON.parse(raw));res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{delta:{content:JSON.stringify(freshReply)},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')});await new Promise(r=>server.listen(0,'127.0.0.1',r))
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
let app
try{
 const args=[`--user-data-dir=${join(home,'profile')}`];app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
 const page=await app.firstWindow(),errors=[];page.setDefaultTimeout(20000);page.on('pageerror',e=>errors.push(e.message));await page.locator('.book-card').filter({hasText:work.title}).click();await page.getByRole('button',{name:'创作工坊',exact:true}).click();await page.locator('.phase-stepper button').filter({hasText:'P2'}).click()
 await page.evaluate(async url=>{const settings=await window.dragon.call('settings.read');await window.dragon.call('settings.save',{revision:settings.revision,profile:{id:'local',name:'验收模型',model:'local-test',baseUrl:url,protocol:'chat-completion',contextLimit:131072,outputReserve:8192,timeout:30,apiKey:'isolated-test'},defaults:{setting:'local'}})},`http://127.0.0.1:${server.address().port}/v1`)
 await page.locator('.creation-intro textarea').fill('CURRENT_AUTHOR_NOTE');await page.getByRole('button',{name:'预览提示词',exact:true}).click();const dialog=page.getByRole('dialog',{name:'提示词与请求审计',exact:true});await page.waitForFunction(()=>document.querySelectorAll('.audit-block-list>button').length===11)
 const frozen=await page.evaluate(async projectId=>{const rows=await window.dragon.call('prompt-audit.list',{projectId}),row=rows.items.find(r=>r.preview),summary=await window.dragon.call('prompt-audit.read',{projectId,compilationId:row.compilationId,view:'summary'});let input={projectId,compilationId:row.compilationId,view:'block',blockId:'task',limit:64000},page=await window.dragon.call('prompt-audit.read',input),body='';const count=page.messages.length;for(let message=0;message<count;message++){page=await window.dragon.call('prompt-audit.read',{...input,message});body+=page.text;while(page.nextOffset!==null){page=await window.dragon.call('prompt-audit.read',{...input,message,offset:page.nextOffset});body+=page.text}}return {body,sources:summary.blocks.flatMap(b=>b.sourceIds??[])}},work.id)
 assert.match(frozen.body,/CURRENT_AUTHOR_NOTE/);assert.doesNotMatch(frozen.body,/UNADOPTED_HISTORY_MARKER|OLD_AUTHOR_NOTE|沈舟/);assert.ok(!frozen.sources.some(id=>id.startsWith('dynamic:preparation-history:')));assert.equal(requests.length,0)
 await dialog.getByRole('button',{name:'发送当前预览',exact:true}).click();await page.locator('.candidate-grid .candidate').filter({hasText:'林晚'}).waitFor();assert.equal(requests.length,1);assert.match(JSON.stringify(requests[0]),/CURRENT_AUTHOR_NOTE/);assert.doesNotMatch(JSON.stringify(requests[0]),/UNADOPTED_HISTORY_MARKER|OLD_AUTHOR_NOTE|沈舟/)
 const original=await page.evaluate(({projectId,jobId})=>window.dragon.call('workflow.inspect',{projectId,query:{jobId,phase:'P2',volume:'volume-01'}}),{projectId:work.id,jobId:first.job.id});assert.ok(!original.job.candidates.cards[0].adoptedId);assert.ok(JSON.stringify(original.conversation).includes('UNADOPTED_HISTORY_MARKER'));assert.deepEqual(errors,[])
 console.log(JSON.stringify({packaged,previewClean:true,actualRequestClean:true,historyRetained:true,originalCandidateUnadopted:true,requests:requests.length}))
}finally{await app?.close();server.closeAllConnections();await new Promise(r=>server.close(r));const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})}
