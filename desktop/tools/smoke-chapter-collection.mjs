import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,relative,isAbsolute} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore,createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'

const home=mkdtempSync(join(tmpdir(),'dragon-collection-reader-')),packaged=process.argv.includes('--packaged')
const chapters=Array.from({length:15},(_,i)=>({number:i+1,title:`灯塔来信${i+1}`,content:`### 章节作用\n推进第${i+1}章的灯塔线索，落实人物本轮需要解决的问题。\n### 场景与人物\n北岬灯塔与港口，守望者和巡守交换各自见到的线索。\n### 行动与阻力\n人物追查失踪商船的信件，却发现海潮阻断了沿岸道路。\n### 结果与变化\n人物获得新的航线图，并决定从旧码头继续追查。\n### 前后承接\n承接上一章收到的消息，为下一章调查留下明确方向。\n### 待定项\n无\n\nCHAPTER_${i+1}_TAIL`})),summary='### 单元摘要\n'+('本单元安排灯塔来信与航线调查，人物从相互试探转为合作，并在旧码头发现线索。'.repeat(20)),candidate={type:'chapter-collection',number:1,title:'北岬单元章节卡',content:summary,unitSummary:summary,chapters}
const service=await createDesktopService({home,generate:async function*(){throw Error('阅读验收不应调用模型')}}),work=await service.call('library.create',{title:'单元章节阅读验收',chapterCount:15}),root=service.rootOf(work.id),store=createWorkflowStore(root),jobId=crypto.randomUUID()
for(const phase of ['P0','P1'])for(const slot of PREPARATION_BLUEPRINTS[phase].slots)store.saveCard({id:slot.id,type:PREPARATION_BLUEPRINTS[phase].type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'全书明确的创作基线。'})
store.saveCard({type:'character',title:'沈舟',volume:'volume-01',character:{status:'confirmed',state:{name:'沈舟',identity:'灯塔守望者'}}})
store.saveCard({type:'world',title:'北岬灯塔',scope:'global',content:'北岬灯塔的航线规则。'})
store.saveCard({type:'volume-outline',volume:'volume-01',title:'灯塔调查卷纲',content:'追查失踪商船并守住灯塔。'})
store.saveCard({type:'unit',volume:'volume-01',number:1,title:'北岬调查',content:'第一单元调查港口的失踪船队。'})
const repo=createWorkflowSqliteRepository(root)
try{const state=repo.read();state.jobs.push({id:jobId,kind:'preparation',phase:'P6',volume:'volume-01',state:'completed',startedAt:new Date().toISOString(),planningVersion:1,planningSchemaVersion:1,candidateCount:1,baseline:Object.fromEntries(store.cards().map(c=>[c.id,c.version])),candidates:{cards:[candidate],plots:[]},chapters:[{number:1,state:'completed',generated:true,text:JSON.stringify({cards:[candidate],plots:[]})}]});state.revision++;repo.write(state)}finally{repo.close()}
await service.close()
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
let app
try{
 const args=[`--user-data-dir=${join(home,'profile')}`];app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
 const page=await app.firstWindow(),errors=[];page.setDefaultTimeout(15000);page.on('pageerror',e=>errors.push(e.message));await page.locator('.book-card').filter({hasText:work.title}).click();await page.getByRole('button',{name:'创作工坊',exact:true}).click();await page.locator('.phase-stepper button').filter({hasText:'P6'}).click();await page.locator('.candidate').first().click()
 const dialog=page.getByRole('dialog',{name:candidate.title,exact:true}),detail=dialog.locator('.collection-chapter-detail'),nav=dialog.getByRole('navigation',{name:'选择章节设定'}),read=()=>page.evaluate(({projectId,jobId})=>window.dragon.call('workflow.inspect',{projectId,query:{jobId,candidateIndex:0}}),{projectId:work.id,jobId})
 await detail.waitFor();assert.equal(await nav.getByRole('button').count(),15)
 // The actual content must be inside the modal viewport immediately, including at small sizes.
 for(const size of [{width:1200,height:760},{width:1000,height:600}]){
  await app.evaluate(({BrowserWindow},size)=>BrowserWindow.getAllWindows()[0].setSize(size.width,size.height),size)
  await page.waitForTimeout(100)
  const layout=await dialog.evaluate(el=>{const p=el.querySelector('.collection-chapter-detail .markdown-preview'),r=p.getBoundingClientRect(),d=el.getBoundingClientRect();return {outerOverflow:el.scrollHeight-el.clientHeight,height:r.height,top:r.top,bottom:r.bottom,dialogBottom:d.bottom,viewport:innerHeight}})
  assert.ok(layout.outerOverflow<=1,JSON.stringify(layout));assert.ok(layout.height>=120,JSON.stringify(layout));assert.ok(layout.top>=0&&layout.bottom<=Math.min(layout.dialogBottom,layout.viewport),JSON.stringify(layout));assert.ok((await detail.textContent()).includes('CHAPTER_1_TAIL'))
 }
 for(let n=1;n<=15;n++){await nav.getByRole('button',{name:`第${n}章 灯塔来信${n}`,exact:true}).click();assert.ok((await detail.textContent()).includes(`CHAPTER_${n}_TAIL`));assert.equal(await nav.locator('[aria-current=page]').count(),1);await detail.locator('.markdown-preview').evaluate(el=>el.scrollTop=el.scrollHeight);const atEnd=await detail.locator('.markdown-preview').evaluate(el=>el.scrollTop+el.clientHeight>=el.scrollHeight-1);assert.ok(atEnd)}
 await nav.getByRole('button',{name:'第1章 灯塔来信1',exact:true}).click();await detail.getByRole('group',{name:'第1章 · 章节设定显示方式',exact:true}).getByRole('button',{name:'编辑',exact:true}).click();const edited=chapters[0].content+'\nEDITED_CHAPTER_ONE';await detail.getByRole('textbox',{name:'第1章 · 章节设定',exact:true}).fill(edited)
 await nav.getByRole('button',{name:'第15章 灯塔来信15',exact:true}).click();assert.ok((await detail.textContent()).includes('CHAPTER_15_TAIL'));await nav.getByRole('button',{name:'第1章 灯塔来信1',exact:true}).click();assert.ok((await detail.textContent()).includes('EDITED_CHAPTER_ONE'))
 await dialog.getByRole('button',{name:'单元摘要',exact:true}).click();assert.ok((await dialog.locator('.collection-summary').textContent()).includes(summary.slice(-40)));await dialog.getByRole('group',{name:'单元摘要显示方式',exact:true}).getByRole('button',{name:'编辑',exact:true}).click();await dialog.getByRole('textbox',{name:'单元摘要',exact:true}).fill(summary+'\nEDITED_SUMMARY');await dialog.getByRole('button',{name:'章节设定 15 章',exact:true}).click();assert.ok((await detail.textContent()).includes('EDITED_CHAPTER_ONE'))
 assert.equal((await read()).chapters[0].content,chapters[0].content)
 await page.screenshot({path:`test-results/p6-reader-${packaged?'packaged':'source'}.png`});await dialog.getByRole('button',{name:'保存设定',exact:true}).click();await dialog.waitFor({state:'hidden'});const after=await read();assert.equal(after.chapters[0].content,edited);assert.deepEqual(after.chapters.slice(1),chapters.slice(1));assert.equal(after.unitSummary,summary+'\nEDITED_SUMMARY');assert.equal(after.adoptedId,undefined);console.log('候选阅读、15章切换和无损编辑通过')
 await page.locator('.candidate').first().click();await dialog.waitFor();assert.ok((await detail.textContent()).includes('EDITED_CHAPTER_ONE'));await dialog.getByRole('button',{name:'取消',exact:true}).click()
 await page.getByRole('button',{name:'采纳全部候选',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.candidate[data-card-kind=formal]').length===1);await page.locator('.saved-section .saved-card').first().click();await dialog.waitFor();assert.ok((await detail.textContent()).includes('EDITED_CHAPTER_ONE'));await nav.getByRole('button',{name:'第15章 灯塔来信15',exact:true}).click();assert.ok((await detail.textContent()).includes('CHAPTER_15_TAIL'));await dialog.getByRole('button',{name:'取消',exact:true}).click();assert.deepEqual(errors,[])
 console.log(JSON.stringify({packaged,chaptersVisibleOnOpen:true,smallWindow:true,all15ChaptersReadable:true,summarySeparate:true,editsSurviveSwitching:true,otherChaptersUnchanged:true,readDoesNotAdopt:true,savedCardReadable:true,modelRequests:0}))
}finally{await app?.close();const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})}
