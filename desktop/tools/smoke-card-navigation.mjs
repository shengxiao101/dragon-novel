import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,relative,isAbsolute} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore,createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'

const home=mkdtempSync(join(tmpdir(),'dragon-card-navigation-')),packaged=process.argv.includes('--packaged')
const service=await createDesktopService({home}),work=await service.call('library.create',{title:'卡片异步导航验收',chapterCount:15,volumeCount:2}),store=createWorkflowStore(service.rootOf(work.id))
for(const phase of ['P0','P1'])for(const slot of PREPARATION_BLUEPRINTS[phase].slots)store.saveCard({id:slot.id,type:PREPARATION_BLUEPRINTS[phase].type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'全书明确创作基线。'})
store.saveCard({type:'character',title:'沈舟',volume:'volume-01',character:{status:'confirmed',state:{name:'沈舟',identity:'灯塔守望者'}}})
const card=store.saveCard({type:'world',title:'北岬灯塔',scope:'global',content:'灯塔航线与守望者的详细资料。'})
const secondCard=store.saveCard({type:'world',title:'海岸驿站',scope:'global',content:'驿站的补给与通行规则。'})
const repository=createWorkflowSqliteRepository(service.rootOf(work.id)),jobId=crypto.randomUUID()
try{const state=repository.read();state.jobs.push({id:jobId,kind:'preparation',phase:'P3',volume:'volume-01',state:'completed',startedAt:new Date().toISOString(),candidates:{cards:[{type:'world',title:'海港候选',content:'尚未采纳的海港规划。'}],plots:[]},chapters:[{number:1,state:'completed',generated:true,text:'保留结果'}]});state.revision++;repository.write(state)}finally{repository.close()}
await service.close()
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
let app
try{
 const args=[`--user-data-dir=${join(home,'profile')}`];app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
 const page=await app.firstWindow();page.setDefaultTimeout(15000);await page.locator('.book-card').filter({hasText:work.title}).click()
 // Delay only a read response, after the real service has read it. No model or user data is used.
 await app.evaluate(({ipcMain})=>{const handlers=ipcMain._invokeHandlers,original=handlers.get('dragon:call');ipcMain.removeHandler('dragon:call');ipcMain.handle('dragon:call',async(...args)=>{const result=await original(...args);if(globalThis.delayedCardMethod===args[1]){globalThis.delayedCardMethod=null;await new Promise(resolve=>globalThis.releaseCardRead=resolve)}return result})})
 const hold=method=>app.evaluate((_,method)=>{globalThis.delayedCardMethod=method;globalThis.releaseCardRead=null},method)
 const held=async()=>{for(let i=0;i<100;i++){if(await app.evaluate(()=>!!globalThis.releaseCardRead))return;await new Promise(r=>setTimeout(r,10))}throw Error('未拦截到卡片读取')}
 const release=()=>app.evaluate(()=>{globalThis.releaseCardRead?.();globalThis.releaseCardRead=null})
 const openWorld=async()=>{await page.getByRole('button',{name:'世界与记忆',exact:true}).click();await page.locator('.saved-card').filter({hasText:card.title}).waitFor()}
 await openWorld();await hold('card.read');await page.locator('.saved-card').filter({hasText:card.title}).click();await held();await page.getByRole('button',{name:'正文书房',exact:true}).click();await release();await page.waitForTimeout(200);assert.equal(await page.getByRole('dialog').count(),0,'切换页面后迟到的正式卡片弹窗仍出现')
 console.log('正式卡读取期间切页不会弹回旧详情')
 await openWorld();await hold('card.read');await page.locator('.saved-card').filter({hasText:card.title}).click();await held();await page.getByRole('button',{name:'设置',exact:true}).click();const settings=page.getByRole('dialog',{name:'设置',exact:true});await settings.waitFor();await release();await page.waitForTimeout(200);assert.equal(await page.getByRole('dialog').count(),1,'旧卡片读取盖住了设置弹窗');assert.equal(await page.getByRole('dialog',{name:card.title,exact:true}).count(),0);await settings.getByRole('button',{name:'关闭弹窗',exact:true}).click()
 await openWorld();await hold('card.read');await page.locator('.saved-card').filter({hasText:card.title}).click();await held();await page.getByRole('combobox',{name:'当前卷',exact:true}).click();await page.getByRole('option',{name:'第2卷',exact:true}).click();await release();await page.waitForTimeout(200);assert.equal(await page.getByRole('dialog').count(),0,'切换卷后迟到的正式卡片弹窗仍出现')
 console.log('切卷的迟到读取被丢弃');await page.getByRole('combobox',{name:'当前卷',exact:true}).click();await page.getByRole('option',{name:'第1卷',exact:true}).click();await page.locator('.saved-card').filter({hasText:card.title}).click();const dialog=page.getByRole('dialog',{name:card.title,exact:true});await dialog.waitFor();assert.ok((await dialog.textContent()).includes('灯塔航线'))
 // While an existing editor is visible, a background duplicate read must not reopen it after close.
 await hold('card.read');await page.locator('.saved-card').filter({hasText:card.title}).dispatchEvent('click');await held();await dialog.getByRole('button',{name:'取消',exact:true}).click();await release();await page.waitForTimeout(200);assert.equal(await page.getByRole('dialog').count(),0,'已关闭的卡片被迟到读取重新打开')
 console.log('关闭后的迟到读取被丢弃');await page.getByRole('button',{name:'创作工坊',exact:true}).click();await page.locator('.phase-stepper button').filter({hasText:'P3'}).click();await hold('workflow.inspect');await page.locator('.candidate').first().click();await held();await page.getByRole('button',{name:'世界与记忆',exact:true}).click();await page.getByRole('button',{name:'创作工坊',exact:true}).click();await release();await page.waitForTimeout(200);assert.equal(await page.getByRole('dialog').count(),0,'离开再返回后，上一页面的候选请求仍弹出')
 await page.locator('.phase-stepper button').filter({hasText:'P3'}).click();await page.locator('.candidate').first().click();const candidate=page.getByRole('dialog',{name:'海港候选',exact:true});await candidate.waitFor();assert.ok((await candidate.textContent()).includes('尚未采纳的海港规划'));await candidate.getByRole('button',{name:'取消',exact:true}).click()
 console.log('候选离开返回检查通过');await openWorld();await page.locator('.saved-card').filter({hasText:card.title}).click();await dialog.waitFor();await dialog.getByRole('textbox',{name:'卡片名称',exact:true}).fill('北岬灯塔·已修订');await hold('workflow.write');await dialog.getByRole('button',{name:'保存设定',exact:true}).click();await held();await dialog.getByRole('button',{name:'取消',exact:true}).click();await page.locator('.saved-card').filter({hasText:secondCard.title}).click();const nextDialog=page.getByRole('dialog',{name:secondCard.title,exact:true});await nextDialog.waitFor();await release();await page.getByText('设定已保存',{exact:true}).waitFor();assert.equal(await nextDialog.count(),1,'上一张卡的保存响应关闭了新打开的编辑器');assert.ok((await nextDialog.textContent()).includes('驿站的补给'));await nextDialog.getByRole('button',{name:'取消',exact:true}).click()
 console.log(JSON.stringify({packaged,staleFormalPage:false,staleFormalVolume:false,closedEditorNotReopened:true,returnedPageDoesNotAcceptOldCandidate:true,currentReadsWork:true,lateSaveDoesNotCloseNewEditor:true,modelRequests:0}))
}catch(error){console.error(error);throw error}finally{await app?.close();const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})}
