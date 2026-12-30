import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,relative,isAbsolute} from 'node:path'
import {createServer} from 'node:http'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {BLUEPRINT_V2} from '../packages/novel-contracts/blueprint-contract.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
const home=mkdtempSync(join(tmpdir(),'dragon-report-ui-')),packaged=process.argv.includes('--packaged'),slots=PREPARATION_BLUEPRINTS.P0.slots,slot=slots[0].id,names=Object.keys(BLUEPRINT_V2[slot].minimums),[a,b]=names
const body=(id,overrides={})=>BLUEPRINT_V2[id].sections.map(section=>`## ${section}\n${section==='结构化登记'?Object.entries(BLUEPRINT_V2[id].minimums).map(([name,min])=>`### ${name}\n${overrides[name]??'设'.repeat(min)}\n`).join('\n'):'全书设定说明。'}`).join('\n\n')
const cards=slots.map(s=>({slot:s.id,title:s.title??s.name??s.id,status:'candidate',authority:'ai',content:body(s.id,s.id===slot?{[a]:'短',[b]:'短'}:{})})),requests=[]
const splitReply=cards.map(card=>JSON.stringify({cards:[card],plots:[]})).join('')
const service=await createDesktopService({home,generate:async function*(){yield{text:splitReply,finish_reason:'stop'}}}),work=await service.call('library.create',{title:'复核报告验收',chapterCount:15}),projectId=work.id
await service.call('workflow.write',{projectId,requestId:crypto.randomUUID(),input:{action:'save-prose-validation',expectedRevision:0,policy:{rounds:1,authorFirst:false,preparationAutoReview:false}}})
let autoScenario=false
const started=await service.call('workflow.write',{projectId,requestId:crypto.randomUUID(),input:{action:'start',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2}})
for(let i=0;i<100;i++){const state=await service.call('workflow.inspect',{projectId,query:{jobId:started.job.id}});if(state.job.state!=='running'){assert.equal(state.job.state,'failed');break}await new Promise(r=>setTimeout(r,10))}
await service.close()
const server=createServer(async(req,res)=>{let text='';for await(const chunk of req)text+=chunk;requests.push(JSON.parse(text));const first=requests.length===(autoScenario?4:1),reply=autoScenario&&requests.length===3?{cards,plots:[]}:{cards:[{slot,content:body(slot,{[a]:first?'修'.repeat(BLUEPRINT_V2[slot].minimums[a]):'坏',[b]:first?'短':'复'.repeat(BLUEPRINT_V2[slot].minimums[b])})}],plots:[]};res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{delta:{content:autoScenario&&requests.length===3?splitReply:JSON.stringify(reply)},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')});await new Promise(r=>server.listen(0,'127.0.0.1',r))
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
let app
try{
 const args=[`--user-data-dir=${join(home,'profile')}`];app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
 const page=await app.firstWindow(),errors=[];page.setDefaultTimeout(15000);page.on('pageerror',error=>errors.push(error.message))
 await page.locator('.book-card').filter({hasText:work.title}).click();await page.getByRole('button',{name:'创作工坊',exact:true}).click()
 await page.evaluate(async({url})=>{const settings=await window.dragon.call('settings.read');await window.dragon.call('settings.save',{revision:settings.revision,profile:{id:'report-model',name:'验收模型',model:'local-test',baseUrl:url,protocol:'chat-completion',contextLimit:131072,outputReserve:8192,timeout:60,apiKey:'isolated-test'},defaults:{setting:'report-model'}})},{url:`http://127.0.0.1:${server.address().port}/v1`})
 const report=page.getByRole('dialog',{name:'候选复核报告',exact:true}),results=page.locator('.results-panel')
 console.log('report: initial full inspection');await results.getByRole('button',{name:'查看报告',exact:true}).click();await report.getByRole('button',{name:'全部检查项',exact:true}).click();assert.ok(await report.getByText(a,{exact:true}).count());assert.ok(await report.getByText(b,{exact:true}).count());await report.getByRole('button',{name:'返回候选',exact:true}).click()
 console.log('report: automatic open after partial repair');await results.getByRole('button',{name:'复核并改进',exact:true}).click();await report.getByRole('button',{name:'继续修复剩余项',exact:true}).waitFor();await report.getByRole('button',{name:'本轮变化',exact:true}).click();await report.getByText('本轮已修复',{exact:true}).first().waitFor();assert.equal(requests.length,1)
 for(const [width,height]of[[1000,600],[1200,760]]){await app.evaluate(({BrowserWindow},{width,height})=>{const win=BrowserWindow.getAllWindows()[0];win.setMinimumSize(800,500);win.setSize(width,height)},{width,height});assert.equal(await report.locator('.modal-actions').evaluate(node=>{const b=node.getBoundingClientRect();return b.bottom<=innerHeight&&b.top>=0}),true);assert.equal(await report.evaluate(n=>n.scrollHeight<=n.clientHeight+1&&n.scrollWidth<=n.clientWidth+1),true)}
 await report.getByRole('button',{name:'全部检查项',exact:true}).click();await page.screenshot({path:'test-results/preparation-report.png'});await report.getByRole('button',{name:'剩余问题',exact:true}).click()
 console.log('report: repeat repair keeps previously fixed term');await report.getByRole('button',{name:'继续修复剩余项',exact:true}).click();await results.getByRole('button',{name:'采纳全部候选',exact:true}).waitFor();assert.equal(await report.count(),0);assert.equal(requests.length,2)
 const snapshot=await page.evaluate(({projectId,jobId})=>window.dragon.call('workflow.inspect',{projectId,query:{jobId}}),{projectId,jobId:started.job.id});assert.equal(snapshot.job.state,'completed');assert.ok(JSON.parse(snapshot.job.chapters[0].text).cards[0].content.includes('修'.repeat(BLUEPRINT_V2[slot].minimums[a])))
 await results.getByRole('button',{name:'查看报告',exact:true}).click();await report.getByText('当前检查项全部通过。',{exact:true}).waitFor();assert.equal(await report.getByRole('button',{name:'继续修复剩余项',exact:true}).isDisabled(),true);assert.deepEqual(errors,[])
 console.log('report: workshop settings enable automatic repair with a two-round maximum')
 await report.getByRole('button',{name:'返回候选',exact:true}).click()
 await report.waitFor({state:'hidden'})
 await page.getByRole('button',{name:'创作设置',exact:true}).click()
 const policy=page.getByRole('dialog',{name:'让这一章，更合心意',exact:true})
 const toggle=policy.getByRole('switch',{name:'自动复核并改进',exact:true}),limit=policy.getByRole('spinbutton',{name:'最多复核轮数',exact:true})
 assert.equal(await toggle.getAttribute('aria-checked'),'false')
 assert.equal(await limit.inputValue(),'3')
 await toggle.click();await limit.fill('2');await policy.getByRole('button',{name:'保存创作设置',exact:true}).click();await policy.waitFor({state:'hidden'})
 autoScenario=true
 await page.getByRole('button',{name:'让龙娘构思',exact:true}).click()
 let autoJob
 for(let i=0;i<100;i++){
  const snapshot=await page.evaluate(id=>window.dragon.call('workspace.read',{projectId:id,query:{volume:'volume-01',kind:'preparation',phase:'P0'}}),projectId)
  if(snapshot.job?.id!==started.job.id&&snapshot.job?.state!=='running'){autoJob=snapshot.job;break}
  await new Promise(resolve=>setTimeout(resolve,100))
 }
 assert.equal(autoJob?.state,'completed',autoJob?.reason)
 assert.equal(autoJob.preparationAutoReview.rounds,2)
 assert.equal(requests.length,5)
 await results.getByRole('button',{name:'采纳全部候选',exact:true}).waitFor()
 assert.equal(await report.count(),0)
 assert.deepEqual(errors,[])
 console.log(JSON.stringify({packaged,automaticRounds:2,fullReport:true,openedAfterFailure:true,quietSuccess:true,twoRepairs:true,previouslyFixedPreserved:true,threeTabs:true,smallWindow:true,manualReopen:true,requests:requests.length}))
}finally{await app?.close();server.closeAllConnections();await new Promise(r=>server.close(r));const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})}
