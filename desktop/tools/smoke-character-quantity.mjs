import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,relative,isAbsolute} from 'node:path'
import {createServer} from 'node:http'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore,createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
const home=mkdtempSync(join(tmpdir(),'dragon-quantity-ui-')),packaged=process.argv.includes('--packaged')
const proposal=i=>({title:`守望者${i}`,content:`守望者${i}的独立人物资料`,origin:'adapted',evidence:[],state:{name:`守望者${i}`,identity:'灯塔守望者',appearance:'银发紫眸',personality:'谨慎坚定',motivation:'寻找失踪的亲人',currentCondition:'驻守海港灯塔'}})
const reply=amount=>({discussion:'按本卷需要补充具体人物',cards:Array.from({length:amount},(_,i)=>proposal(i+1)),plots:[]})
const service=await createDesktopService({home,generate:async function*(){yield{text:JSON.stringify(reply(6)),finish_reason:'stop'}}}),work=await service.call('library.create',{title:'按需角色界面验收',chapterCount:15}),projectId=work.id,root=service.rootOf(projectId),store=createWorkflowStore(root)
for(const phase of ['P0','P1'])for(const slot of PREPARATION_BLUEPRINTS[phase].slots)store.saveCard({id:slot.id,type:PREPARATION_BLUEPRINTS[phase].type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'全书明确创作基线与长期规划。'})
const started=await service.call('workflow.write',{projectId,requestId:crypto.randomUUID(),input:{action:'start',kind:'preparation',phase:'P2',volume:'volume-01',mode:'adapt',candidateCount:5}})
for(let i=0;i<100;i++){const value=await service.call('workflow.inspect',{projectId,query:{jobId:started.job.id}});if(value.job.state!=='running'){assert.equal(value.job.state,'completed',value.job.reason);break}await new Promise(r=>setTimeout(r,10))}
await service.close();const repository=createWorkflowSqliteRepository(root);try{const state=repository.read(),job=state.jobs.find(j=>j.id===started.job.id);job.state='failed';job.reason='准备候选无效：候选超过目标数量，请先审阅调整';job.candidates=null;job.chapters[0].generated=false;job.chapters[0].state='incomplete';state.revision++;repository.write(state)}finally{repository.close()}
const file=join(home,'角色.json');writeFileSync(file,JSON.stringify({name:'守望者',description:'守望者驻守灯塔。',personality:'谨慎',scenario:'海港',first_mes:'你好',mes_example:''}))
const requests=[],server=createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;requests.push(JSON.parse(raw));const result=reply(requests.length===1?3:6);res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{delta:{content:JSON.stringify(result)},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')});await new Promise(r=>server.listen(0,'127.0.0.1',r))
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
let app
try{
 const args=[`--user-data-dir=${join(home,'profile')}`];app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000});await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]})},file)
 const page=await app.firstWindow(),errors=[];page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(e.message));await page.locator('.book-card').filter({hasText:work.title}).click();await page.getByRole('button',{name:'创作工坊',exact:true}).click();await page.locator('.phase-stepper button').filter({hasText:'P2'}).click()
 const reference=page.getByLabel('角色参考人数',{exact:true});assert.equal(await reference.inputValue(),'');assert.equal(await reference.getAttribute('placeholder'),'按需生成')
 console.log('quantity: legacy recovery without model');await page.locator('.results-panel').getByRole('button',{name:'查看报告',exact:true}).click();const report=page.getByRole('dialog',{name:'候选复核报告',exact:true});await report.getByRole('button',{name:'重新检查并恢复候选',exact:true}).click();await page.locator('.candidate-grid .candidate').nth(5).waitFor();assert.equal(requests.length,0)
 await page.evaluate(async({url})=>{const settings=await window.dragon.call('settings.read');await window.dragon.call('settings.save',{revision:settings.revision,profile:{id:'quantity-model',name:'验收模型',model:'local-test',baseUrl:url,protocol:'chat-completion',contextLimit:131072,outputReserve:8192,timeout:60,apiKey:'isolated-test'},defaults:{setting:'quantity-model'}})},{url:`http://127.0.0.1:${server.address().port}/v1`})
 const create=page.locator('.generation-controls').getByRole('button',{name:'让龙娘构思',exact:true})
 console.log('quantity: reference five, returned three');await reference.fill('5');await create.click();await page.waitForFunction(()=>document.querySelectorAll('.candidate-grid .candidate').length===3);assert.match(JSON.stringify(requests[0]),/参考约5人/);assert.doesNotMatch(JSON.stringify(requests[0]),/共生成5张不同人物卡/)
 console.log('quantity: automatic batch returns six');await reference.fill('');await create.click();await page.waitForFunction(()=>document.querySelectorAll('.candidate-grid .candidate').length===6);assert.equal(requests.length,2);assert.doesNotMatch(JSON.stringify(requests[1]),/参考约5人/)
 console.log('quantity: imported adaptation is optional too');await page.getByRole('button',{name:'角色档案',exact:true}).click();await page.getByRole('button',{name:'导入角色卡',exact:true}).click();const dialog=page.getByRole('dialog',{name:'导入角色卡',exact:true});await dialog.getByRole('button',{name:'选择 JSON / PNG 角色卡',exact:true}).click();await dialog.getByRole('button',{name:'保存来源并继续',exact:true}).click();await dialog.getByRole('button',{name:'结合本作改编',exact:true}).click();assert.equal(await dialog.getByLabel('改编参考人数',{exact:true}).inputValue(),'');await dialog.getByLabel('改编参考人数',{exact:true}).fill('5');await dialog.getByRole('button',{name:'让龙娘改编',exact:true}).click();await dialog.getByLabel('候选外貌',{exact:true}).waitFor();assert.equal(await dialog.locator('.import-candidate-row').count(),6);assert.equal(requests.length,3);assert.match(JSON.stringify(requests[2]),/参考约5人/)
 const choose=i=>dialog.locator('.import-candidate-row button').nth(i).click()
 const entry=dialog.getByLabel('角色生效章',{exact:true}),appearance=dialog.getByLabel('候选外貌',{exact:true})
 await entry.fill('3');await appearance.fill('暂存的外貌');await choose(1)
 assert.equal(await entry.inputValue(),'1')
 await dialog.getByRole('button',{name:'采纳所选 6'}).click()
 await page.waitForFunction(()=>document.querySelector('[aria-label="候选外貌"]')?.value==='暂存的外貌')
 assert.equal(await entry.inputValue(),'3')
 await dialog.getByRole('button',{name:'保存候选'}).click()
 await page.waitForFunction(()=>!document.querySelector('.import-candidate-row.active')?.textContent.includes('修改待保存'))
 await choose(1);await entry.fill('6');await dialog.getByRole('button',{name:'采纳所选 6'}).click()
 await dialog.getByText('已采纳 6 张角色卡，正文事实未改变。',{exact:true}).waitFor()
 const imported=await page.evaluate(async id=>(await window.dragon.call('workspace.read',{projectId:id})).cards.filter(c=>c.type==='character'),projectId)
 assert.equal(imported.length,6)
 const readCharacter=title=>page.evaluate(({projectId,cardId})=>window.dragon.call('card.read',{projectId,cardId}),{projectId,cardId:imported.find(c=>c.title===title).id})
 assert.equal((await readCharacter('守望者1')).character.state.appearance,'暂存的外貌')
 assert.equal((await readCharacter('守望者1')).character.effectiveFrom.number,3)
 assert.equal((await readCharacter('守望者2')).character.effectiveFrom.number,6)
 assert.equal((await readCharacter('守望者6')).character.effectiveFrom.number,1)
 assert.deepEqual(errors,[]);console.log(JSON.stringify({packaged,automaticDefault:true,softReference:true,allCandidatesRetained:true,legacyRecoveryWithoutModel:true,importAdaptation:true,requests:requests.length}))
}finally{await app?.close();server.closeAllConnections();await new Promise(r=>server.close(r));const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})}
