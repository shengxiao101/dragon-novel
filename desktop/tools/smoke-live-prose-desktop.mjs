import {_electron as electron} from 'playwright'
import {createServer} from 'node:http'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,relative,isAbsolute} from 'node:path'
import assert from 'node:assert/strict'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {seedTwenty} from '../tests/helpers/seed-prose.mjs'

const home=mkdtempSync(join(tmpdir(),'dragon-live-prose-')),packaged=process.argv.includes('--packaged'),dynamicPreset=process.argv.includes('--dynamic-preset'),requests=[],held=[]
const interruptReasoning=process.argv.includes('--interrupt-reasoning')
const interruptBoth=interruptReasoning||process.argv.includes('--interrupt-both'),interrupted=[]
const replacementSystem=process.argv.includes('--replacement-system')
const zeroUsageTail=process.argv.includes('--zero-usage-tail')
const usageOnly=process.argv.includes('--usage-only')
if(usageOnly&&!zeroUsageTail)throw Error('--usage-only requires --zero-usage-tail')
const first='守望者走进港口，发现一封新的来信。\n',middle='他沿着码头查找线索，并在灯塔下找到旧日的航海记录。\n'.repeat(120),tail='最后，他决定第二天去拜访灯塔的看守人。'
const generated=first+middle+tail,frame=content=>'data: '+JSON.stringify({choices:[{delta:{content}}],...(zeroUsageTail?{usage:{prompt_tokens:10000,prompt_cache_hit_tokens:8000,prompt_cache_miss_tokens:2000,completion_tokens:2,total_tokens:10002}}:{})})+'\n\n'
const finish=res=>{
 if(zeroUsageTail)res.write('data: '+JSON.stringify({choices:[],usage:{prompt_tokens:0,prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:0,completion_tokens:500,total_tokens:500}})+'\n\n')
 res.end('data: '+JSON.stringify({choices:[{delta:{},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')
}
let app,service,server
try{
 service=await createDesktopService({home});const work=await service.call('library.create',{title:'实时正文隔离验收',chapterCount:30}),root=service.rootOf(work.id);seedTwenty({root})
 const repository=createWorkflowSqliteRepository(root);try{const state=repository.read();state.jobs=[];state.revision++;repository.write(state)}finally{repository.close()}
 if(dynamicPreset){
  const prompts=[{identifier:'main',role:'user',content:'CACHE_STATIC_USER'},{identifier:'rules',role:'system',content:'CACHE_STATIC_RULE'},{identifier:'variable',role:'system',content:'{{setvar::creative_hint::CURRENT_VALUE}}{{getvar::creative_hint}}'},{identifier:'clock',role:'system',content:'CACHE_DYNAMIC_TIME={{time}}'},{identifier:'chatHistory',marker:true}]
  await service.call('presets.import',{projectId:work.id,name:'dynamic-test.json',text:JSON.stringify({prompts,prompt_order:[{character_id:100001,order:prompts.map(p=>({identifier:p.identifier,enabled:true}))}]})})
 }
 await service.close();service=null
 server=createServer(async(req,res)=>{
  const chunks=[];for await(const chunk of req)chunks.push(Buffer.from(chunk))
  const payload=JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if(interruptBoth&&requests.length<2&&interrupted.length===requests.length){
   interrupted.push(payload)
   res.writeHead(200,{'content-type':'text/event-stream'})
   if(interruptReasoning)res.write('data: {"choices":[{"delta":{"reasoning_content":"PRIVATE"}}]}\n\n'.repeat(600))
   else res.write(frame(requests.length?'{"protocol":"prose-validation-v1","discard":"':'中断的正文片段，不能出现在新稿中'))
   res.end('data: {"error":{"code":"unlisted","message":"private detail"}}\n\n')
   return
  }
  requests.push(payload);held.push(res)
 })
 await new Promise(r=>server.listen(0,'127.0.0.1',r))
 const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
 const args=[`--user-data-dir=${join(home,'profile')}`]
 app=await electron.launch({...packaged?{executablePath:resolve(process.env.DRAGON_SMOKE_EXECUTABLE??'artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
 const page=await app.firstWindow(),errors=[];page.setDefaultTimeout(20000);page.on('pageerror',e=>errors.push(e.message))
 await page.locator('.book-card').filter({hasText:work.title}).click();await page.getByRole('button',{name:'正文书房',exact:true}).click()
 await page.evaluate(async({id,url,replacementSystem})=>{
  const settings=await window.dragon.call('settings.read');await window.dragon.call('settings.save',{revision:settings.revision,profile:{id:'local',name:'本地模拟',model:'local-test',baseUrl:url,protocol:'chat-completion',contextLimit:262144,outputReserve:8192,timeout:60,apiKey:'local-only',...(replacementSystem?{systemPolicy:{semantics:'replace-in-history',evidence:'local-mock-route',binding:{baseUrl:url,model:'local-test',protocol:'chat-completion'}}}:{})},defaults:{global:'local'}})
  const snapshot=await window.dragon.call('workspace.read',{projectId:id,query:{volume:'volume-01',kind:'prose'}})
  await window.dragon.call('workflow.write',{projectId:id,requestId:crypto.randomUUID(),input:{action:'save-prose-validation',expectedRevision:snapshot.validationPolicy.revision,policy:{rounds:1,autoRetry:0,authorFirst:false,chapterOutline:false}}})
 },{id:work.id,url:`http://127.0.0.1:${server.address().port}/v1`,replacementSystem})
 await page.locator('.chapter-list button').filter({hasText:'第 14 章'}).click()
 const body=page.getByRole('textbox',{name:'章节正文',exact:true})
 await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]').value.includes('第14章的已发生剧情'))
 for(const name of ['目标字数','连续章节']){
  const field=page.getByRole('spinbutton',{name,exact:true}),original=await field.inputValue()
  await field.fill('');assert.equal(await field.inputValue(),'')
  assert.equal(await page.getByRole('button',{name:'重新创作这一章',exact:true}).isDisabled(),true)
  await field.fill(original)
 }
 await page.getByRole('button',{name:'导出',exact:true}).click()
 const exportDialog=page.getByRole('dialog',{name:'把故事，带到更远的地方',exact:true})
 await exportDialog.getByRole('spinbutton',{name:'起始章节',exact:true}).fill('')
 assert.equal(await exportDialog.getByRole('spinbutton',{name:'起始章节',exact:true}).inputValue(),'')
 assert.equal(await exportDialog.getByRole('button',{name:'导出正文',exact:true}).isDisabled(),true)
 await exportDialog.getByRole('button',{name:'取消',exact:true}).click()
 await page.getByRole('button',{name:'创作设置',exact:true}).click()
 await page.getByRole('button',{name:'删除正文',exact:true}).click()
 const deleteDialog=page.getByRole('dialog',{name:'清理正文与关联记忆',exact:true})
 await deleteDialog.getByRole('spinbutton',{name:'最新章节数量',exact:true}).fill('')
 assert.equal(await deleteDialog.getByRole('spinbutton',{name:'最新章节数量',exact:true}).inputValue(),'')
 assert.equal(await deleteDialog.getByRole('button',{name:'预览删除范围',exact:true}).isDisabled(),true)
 await deleteDialog.getByRole('button',{name:'取消',exact:true}).click()
 await page.locator('.writing-controls input[type=number]').nth(0).fill('100')
 await page.getByRole('button',{name:'重新创作这一章',exact:true}).click()
 for(let i=0;i<300&&!held.length;i++)await new Promise(r=>setTimeout(r,100));assert.equal(held.length,1)
 if(dynamicPreset){assert.equal(requests[0].messages[0].role,'system');assert.ok(requests[0].messages[0].content.includes('CACHE_STATIC_RULE'));assert.ok(!requests[0].messages[0].content.includes('CACHE_DYNAMIC_TIME='));assert.ok(requests[0].messages.findIndex(m=>m.role==='system'&&m.content.includes('CACHE_DYNAMIC_TIME='))>requests[0].messages.findIndex(m=>m.content.includes('第13章的已发生剧情')));assert.ok(!requests[0].messages[0].content.includes('第13章的已发生剧情'));assert.ok(requests[0].messages.some(m=>m.role==='user'&&m.content.includes('第13章的已发生剧情')));assert.ok(requests[0].messages.some(m=>m.role==='user'&&m.content==='CACHE_STATIC_USER'))}
 const generationMessages=requests[0].messages
 const unitPlan=generationMessages.findIndex(m=>m.content.startsWith('【单元1】'))
 const chapterPlan=generationMessages.findIndex(m=>m.content.startsWith('【单元章节1】'))
 const firstProse=generationMessages.findIndex(m=>m.content.startsWith('【正式正文'))
 assert.ok(unitPlan>=0&&unitPlan<chapterPlan&&chapterPlan<firstProse)
 if(replacementSystem){const effective=requests[0].messages.filter(m=>m.role==='system').at(-1);assert.ok(effective.content.includes('CACHE_STATIC_RULE'));assert.ok(effective.content.includes('CACHE_DYNAMIC_TIME='));assert.ok(effective.content.includes('任务中已注册'))}
 const res=held.shift();res.writeHead(200,{'content-type':'text/event-stream'})
 res.write('data: '+JSON.stringify({choices:[{delta:{reasoning_content:'PRIVATE_REASONING'}}]})+'\n\n'+frame('<think>PRIVATE_WRAPPER'))
 await page.waitForFunction(()=>document.querySelector('.prose-live-status'))
 await page.waitForTimeout(350);assert.ok(!(await body.inputValue()).includes('PRIVATE'))
 res.write(frame('</think>\n'+first))
 const sentAt=Date.now()
 await page.waitForFunction(text=>document.querySelector('[aria-label="章节正文"]').value===text,first)
 const firstPreviewMs=Date.now()-sentAt
 // Counter correctness and the existing latency budget are separate checks.
 // The normal live smoke still enforces its original 2.5 second budget.
 if(!usageOnly)assert.ok(firstPreviewMs<2500,`first preview: ${firstPreviewMs}ms`)
 const formal=await page.evaluate(id=>window.dragon.call('chapter.read',{projectId:id,volume:'volume-01',number:14}),work.id)
 assert.match(formal.text,/第14章的已发生剧情/)
 assert.equal(await body.getAttribute('readonly'),'')
 res.write(frame(middle))
 await page.waitForFunction(text=>document.querySelector('[aria-label="章节正文"]').value===text,first+middle)
 const atBottom=await body.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<48);assert.equal(atBottom,true)
 await body.evaluate(el=>{el.scrollTop=0;el.dispatchEvent(new Event('scroll'))})
 await page.getByRole('button',{name:'跟随最新内容 ↓'}).waitFor()
 res.write(frame(tail))
 await page.waitForFunction(text=>document.querySelector('[aria-label="章节正文"]').value===text,generated)
 assert.equal(await body.evaluate(el=>el.scrollTop),0)
 await page.getByRole('button',{name:'跟随最新内容 ↓'}).click()
 assert.equal(await body.evaluate(el=>el.scrollHeight-el.scrollTop-el.clientHeight<48),true)
 await page.locator('.chapter-list button').filter({hasText:'第 13 章'}).click()
 await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]').value.includes('第13章的已发生剧情'))
 await page.locator('.chapter-list button').filter({hasText:'第 14 章'}).click()
 await page.waitForFunction(text=>document.querySelector('[aria-label="章节正文"]').value===text,generated)
 finish(res)
 for(let i=0;i<300&&!held.length;i++)await new Promise(r=>setTimeout(r,100));assert.equal(held.length,1)
 assert.deepEqual(requests[1].messages.slice(0,-1),generationMessages.slice(0,-1))
 const validation=held.shift();validation.writeHead(200,{'content-type':'text/event-stream'})
 validation.write(frame('{"protocol":"prose-validation-v1",'))
 await page.waitForFunction(()=>document.querySelector('.prose-live-status')?.textContent.includes('正在校验'))
 assert.equal(await body.inputValue(),generated)
 validation.write(frame(JSON.stringify({inputHash:createHash('sha256').update(generated).digest('hex'),changed:false,issues:[],changes:[],remaining:[],decisions:[],facts:[]}).slice(1)))
 finish(validation)
 await page.waitForFunction(()=>document.querySelector('.writing-dock')?.dataset.jobState==='completed')
 await page.waitForFunction(text=>document.querySelector('[aria-label="章节正文"]').value===text,generated)
 assert.ok((await body.getAttribute('placeholder')).includes('\n\n'),'正文占位文字应使用真实换行')
 const saved=await page.evaluate(id=>window.dragon.call('chapter.read',{projectId:id,volume:'volume-01',number:14}),work.id)
 assert.equal(saved.text,generated)
 if(interruptBoth){
  assert.equal(interrupted.length,2)
  // The seeded 15-chapter unit may start a separate memory rebuild after adoption.
  assert.deepEqual(interrupted,requests.slice(0,2))
  const audit=await page.evaluate(id=>window.dragon.call('prompt-audit.list',{projectId:id}),work.id)
  const chapterCalls=audit.items.filter(r=>r.dispatched&&r.number===14&&['prose','prose-validation'].includes(r.stage))
  assert.equal(chapterCalls.length,2)
  assert.ok(chapterCalls.every(r=>r.status==='completed'))
  const {job}=await page.evaluate(id=>window.dragon.call('workflow.inspect',{projectId:id,query:{volume:'volume-01',kind:'prose'}}),work.id)
  const chapter=job.chapters.find(c=>c.number===14)
  assert.equal(chapter.generation.reconnects,1)
  assert.equal(chapter.validationRounds[0].reconnects,1)
  assert.equal(chapter.validationRounds[0].complete,true)
 }
 if(zeroUsageTail){
  const audit=await page.evaluate(id=>window.dragon.call('prompt-audit.list',{projectId:id}),work.id)
  const rows=audit.items.filter(row=>row.dispatched&&row.status==='completed'&&row.number===14&&['prose','prose-validation'].includes(row.stage))
  assert.equal(rows.length,2)
  for(const row of rows){assert.equal(row.usageNormalized.promptTokens,10000);assert.equal(row.usageNormalized.cache.hitTokens,8000);assert.equal(row.usageNormalized.completionTokens,500);assert.equal(row.usageNormalized.totalTokens,10500)}
 }
 // Exercise the lightweight layout diagnostic and source mapping in the real renderer.
 await page.getByRole('button',{name:'查看提示词拼接',exact:true}).click()
 await page.locator('.audit-cache-panel>summary').waitFor()
 await page.locator('.audit-cache-panel>summary').click()
 assert.ok((await page.locator('.audit-cache-panel').innerText()).includes('动态消息后置'))
 await page.getByRole('combobox',{name:'缓存前缀比较',exact:true}).click()
 await page.getByRole('option').filter({hasText:'正文生成'}).first().click()
 await page.locator('.audit-cache-panel [role=status]').waitFor()
 assert.ok((await page.locator('.audit-cache-panel [role=status]').innerText()).includes('首条系统指令未变'))
 await page.locator('.audit-block-list button').filter({hasText:'⑨ 当前单元已有正文'}).click()
 await page.getByRole('button',{name:'引用来源',exact:true}).click()
 await page.getByText('来源到最终消息的映射',{exact:true}).waitFor()
 assert.ok((await page.locator('.audit-source-list').innerText()).includes('system → user'))
 await page.getByRole('combobox',{name:'审计请求',exact:true}).click()
 await page.getByRole('option').filter({hasText:'正文生成'}).first().click()
 await page.getByRole('button',{name:'本次结果',exact:true}).click()
 await page.locator('.audit-original').filter({hasText:generated.slice(-60)}).waitFor()
 await page.screenshot({path:'test-results/layout-v3-audit.png'})
 await page.getByRole('button',{name:'关闭提示词审计',exact:true}).click()
 assert.deepEqual(errors,[])
 // Manual edits remain protected from later task/snapshot refreshes.
 await body.fill('作者手动修改的正文。')
 await page.waitForTimeout(1400);assert.equal(await body.inputValue(),'作者手动修改的正文。')
 console.log(JSON.stringify({packaged,replacementSystem,zeroUsageTail,firstPreviewMs,dynamicPresetRolePreserved:dynamicPreset||undefined,generationReviewPrefixEqual:dynamicPreset||undefined,layoutAuditAndSources:true,partialBeforeFinish:true,formalKeptUntilAdoption:true,reasoningHidden:true,validationJsonHidden:true,automaticFollow:true,manualScrollPreserved:true,chapterSwitchDuringStream:true,manualEditsPreserved:true,pageErrors:errors.length,localModelRequests:requests.length+interrupted.length,interrupted:interrupted.length,realModelRequests:0,userDataChanged:false}))
}finally{
 if(app){await app.evaluate(({app})=>app.exit(0)).catch(()=>{});await app.close().catch(()=>{})}
 await service?.close()
 if(server){server.closeAllConnections();await new Promise(r=>server.close(r))}
 const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:100})
}
