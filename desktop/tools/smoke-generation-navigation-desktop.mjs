import {_electron as electron} from 'playwright'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync,realpathSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,relative,isAbsolute} from 'node:path'
import assert from 'node:assert/strict'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {seedTwenty} from '../tests/helpers/seed-prose.mjs'

const home=mkdtempSync(join(tmpdir(),'dragon-generation-navigation-')),packaged=process.argv.includes('--packaged'),denseUsage=process.argv.includes('--dense-usage'),stallTail=process.argv.includes('--stall-tail'),requests=[],held=[]
let app,service,repository,server
const generated='守望者沿旧航道追查来信，在码头发现了寄信人的落款，决定沿着灯塔留下的线索继续调查。'.repeat(12)
const reply=res=>{
 res.writeHead(200,{'content-type':'text/event-stream'})
 const frame=content=>'data: '+JSON.stringify(content)+'\n\n'
 const finish=()=>res.end(frame({choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:1000,completion_tokens:3200}})+'data: [DONE]\n\n')
 const frames=denseUsage?Array.from({length:3000},(_,i)=>frame({choices:[{delta:{content:''},finish_reason:null}],usage:{prompt_tokens:1000,completion_tokens:i+1}})).join(''):''
 if(stallTail){
  res.write(frames+frame({choices:[{delta:{content:generated.slice(0,20)}}]})+frame({choices:[{delta:{content:generated.slice(20)}}]}))
  return finish
 }
 res.write(frames+frame({choices:[{delta:{content:generated},finish_reason:'stop'}],usage:{prompt_tokens:1000,completion_tokens:3200}}))
 res.end('data: [DONE]\n\n');return ()=>{}
}
try{
 service=await createDesktopService({home});const work=await service.call('library.create',{title:'桌面连续切章验收',chapterCount:45}),root=service.rootOf(work.id),{store}=seedTwenty({root})
 store.saveCard({id:'unit-3',type:'unit',volume:'volume-01',number:3,title:'单元3',content:'继续调查来信。'})
 store.saveChapterCollection({id:'chapters-3',volume:'volume-01',number:3,title:'单元章节3',unitSummary:'调查来信',content:'调查来信',chapters:Array.from({length:15},(_,i)=>({number:31+i,title:'调查',content:'本章沿航线继续调查。'}))})
 repository=createWorkflowSqliteRepository(root);const state=repository.read();state.jobs=[];state.revision++;repository.write(state);repository.close();repository=null
 await service.close();service=null
 server=createServer(async(req,res)=>{const chunks=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));held.push(res)})
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
 const args=[`--user-data-dir=${join(home,'profile')}`]
 app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
 const page=await app.firstWindow(),errors=[];page.setDefaultTimeout(20000);page.on('pageerror',e=>errors.push(e.message))
 await page.locator('.book-card').filter({hasText:work.title}).click();await page.getByRole('button',{name:'正文书房',exact:true}).click()
 await page.evaluate(async({id,url})=>{
  const settings=await window.dragon.call('settings.read');await window.dragon.call('settings.save',{revision:settings.revision,profile:{id:'local',name:'本地模拟',model:'local-test',baseUrl:url,protocol:'chat-completion',contextLimit:262144,outputReserve:8192,timeout:60,apiKey:'local-test-only'},defaults:{global:'local'}})
  const snapshot=await window.dragon.call('workspace.read',{projectId:id,query:{volume:'volume-01',kind:'prose'}})
  await window.dragon.call('workflow.write',{projectId:id,requestId:crypto.randomUUID(),input:{action:'save-prose-validation',expectedRevision:snapshot.validationPolicy.revision,policy:{rounds:0,autoRetry:0,authorFirst:false,chapterOutline:false}}})
 },{id:work.id,url:`http://127.0.0.1:${server.address().port}/v1`})
 await page.locator('.chapter-list button').filter({hasText:'第 14 章'}).click()
 await page.waitForFunction(()=>!document.querySelector('[aria-label="章节正文"]').disabled)
 await page.locator('.writing-controls input[type=number]').nth(0).fill('100')
 await page.locator('.writing-controls input[type=number]').nth(1).fill('20')
 await page.getByRole('button',{name:'开始创作 20 章',exact:true}).click()
 for(let i=0;i<300&&!held.length;i++)await new Promise(r=>setTimeout(r,100));assert.equal(held.length,1)
 for(const number of [13,12,14,13]){await page.locator('.chapter-list button').filter({hasText:`第 ${number} 章`}).click();await page.waitForFunction(n=>{const el=document.querySelector('[aria-label="章节正文"]');return !el.disabled&&(n===14?el.readOnly:el.value.includes(`第${n}章的已发生剧情`))},number)}
 assert.equal(await page.getByRole('button',{name:'暂停',exact:true}).isEnabled(),true)
 const finishFirst=reply(held.shift())
 const navigatingAt=Date.now()
 await page.locator('.chapter-list button').filter({hasText:'第 12 章'}).click()
 await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]')?.value.includes('第12章的已发生剧情'))
 await page.locator('.chapter-list button').filter({hasText:'第 13 章'}).click()
 await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]')?.value.includes('第13章的已发生剧情'))
 const navigationDuringBurstMs=Date.now()-navigatingAt;assert.ok(navigationDuringBurstMs<10000,'Chapter reads stalled while draining cumulative usage frames')
 if(stallTail){
  let preserved
  const deadline=Date.now()+(denseUsage?45000:6000)
  do{
   await new Promise(r=>setTimeout(r,200))
   preserved=await page.evaluate(async({id,text})=>{const {job}=await window.dragon.call('workflow.inspect',{projectId:id,query:{kind:'prose',volume:'volume-01',skipPointContext:true}});const generation=job.chapters.find(c=>c.number===14).generation;return {matches:generation.raw===text,status:generation.status,characters:generation.raw?.length}},{id:work.id,text:generated})
  }while(!preserved.matches&&Date.now()<deadline)
  assert.equal(preserved.matches,true,JSON.stringify(preserved));assert.equal(preserved.status,'running')
  finishFirst()
 }
 for(let i=0;i<300&&requests.length<2;i++)await new Promise(r=>setTimeout(r,100));if(requests.length!==2)console.log(await page.locator('.writing-dock').textContent());assert.equal(requests.length,2)
 await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]')?.value.includes('第13章的已发生剧情'))
 await page.locator('.chapter-list button').filter({hasText:'第 14 章'}).click()
 await page.waitForFunction(text=>document.querySelector('[aria-label="章节正文"]')?.value===text,generated)
 await page.locator('.chapter-list button').filter({hasText:'第 13 章'}).click()
 await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]')?.value.includes('第13章的已发生剧情'))
 await page.getByRole('button',{name:'暂停',exact:true}).click()
 reply(held.shift())() // Pause finishes the in-flight chapter before stopping.
 await page.waitForFunction(()=>document.querySelector('.writing-dock')?.dataset.jobState==='paused',null,{timeout:denseUsage?60000:20000})
 const result=await page.evaluate(async id=>{const x=await window.dragon.call('workspace.read',{projectId:id,query:{volume:'volume-01',kind:'prose'}});return {state:x.job.state,numbers:x.job.chapters.map(c=>c.number),adopted14:x.job.chapters.find(c=>c.number===14).adopted}},work.id)
 assert.deepEqual(result.numbers,Array.from({length:20},(_,i)=>14+i));assert.equal(result.adopted14,true);assert.equal(result.state,'paused');assert.deepEqual(errors,[])
 // Native recovery must remain usable without asking the renderer to close.
 const closed=app.waitForEvent('close',{timeout:20000})
 await app.evaluate(({BrowserWindow,dialog})=>{dialog.showMessageBox=async()=>({response:1,checkboxChecked:false});BrowserWindow.getAllWindows()[0].emit('unresponsive')}).catch(()=>{})
 await closed
 const liveness=readFileSync(join(home,'desktop-liveness.jsonl'),'utf8');assert.match(liveness,/renderer-unresponsive/);assert.ok(!liveness.includes('local-test-only'));assert.ok(liveness.length<65536)
 console.log(JSON.stringify({packaged,denseUsageFramesPerReply:denseUsage?3000:0,stalledTailCheckpointed:stallTail,navigationDuringBurstMs,batchStart:14,batchCount:20,canonicalOldChaptersReadable:true,newChapterAdoptedAndReadable:true,pauseWorks:true,nativeUnresponsiveExit:true,boundedMetadataLog:true,pageErrors:0,localModelRequests:requests.length,realModelRequests:0,userDataChanged:false}))
}finally{
 if(app){await app.evaluate(({app})=>app.exit(0)).catch(()=>{});await app.close().catch(()=>{})}
 await service?.close();repository?.close()
 if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}
 const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})
}
