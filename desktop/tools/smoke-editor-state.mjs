import {chromium} from 'playwright'
import {createServer} from 'node:http'
import {readFileSync,mkdirSync} from 'node:fs'
import {resolve,extname,relative,isAbsolute} from 'node:path'
import assert from 'node:assert/strict'
const root=resolve('dist')
const server=createServer((req,res)=>{
 const file=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://localhost').pathname)),rel=relative(root,file)
 if(rel.startsWith('..')||isAbsolute(rel)){res.writeHead(403).end();return}
 try{const bytes=readFileSync(file===root?resolve(root,'index.html'):file);res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.png':'image/png'})[extname(file)]??'text/html');res.end(bytes)}catch{res.writeHead(404).end()}
})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true})
async function editor(options={}){
 const page=await browser.newPage({viewport:{width:1200,height:760}}),errors=[]
 page.on('pageerror',e=>errors.push(e.message))
 if(options.clock)await page.clock.install()
 await page.addInitScript(options=>{
  const id='00000000-0000-0000-0000-000000000001',callbacks=[],records={'volume-01:1':{text:'第一章原文',version:'v1'},'volume-01:2':{text:'第二章原文',version:'v2'}},work={id,title:'状态回归作品',genre:'奇幻',volumeCount:2,chapterCount:15}
  if(options.rememberWork)localStorage.setItem('dragon:last-project',id)
  if(options.deletedDraft){records['volume-01:1']={text:'',version:null,deletionVersion:'deleted-1'};localStorage.setItem(`dragon:editor:${id}:volume-01:1`,JSON.stringify({text:'已经删除的旧页面文字',version:null}))}
  if(options.staleDraft)localStorage.setItem(`dragon:editor:${id}:volume-01:1`,JSON.stringify({text:'过期本地编辑',version:'older-than-v1'}))
  const state=window.__test={id,records,holdSave:false,releaseSave:null,holdRead:false,releaseRead:null,serial:0,emit(data){callbacks.forEach(fn=>fn({projectId:id,type:'workspace',data}))},emitError(data){callbacks.forEach(fn=>fn({projectId:id,type:'app-error',data}))},emitReconnect(data){callbacks.forEach(fn=>fn({projectId:id,type:'reconnect',data}))},snapshot(query={}){return {metadata:work,viewScope:query,proseDeletionVersion:state.deletionVersion??null,volumes:[{id:'volume-01',title:'第一卷',chapterCount:15},{id:'volume-02',title:'第二卷',chapterCount:30}],cards:[],jobs:[],job:null,prose:Object.entries(records).map(([key,p])=>({volume:key.split(':')[0],number:Number(key.split(':')[1]),...p,characters:p.text.length})),catalogue:{chapters:[]},workflowGate:{id:query.volume??'volume-01',preparationComplete:false,phases:{}},validationPolicy:{rounds:1,autoRetry:0,chapterOutline:false,authorFirst:false,revision:0}}}}
  state.settingsData=options.settingsOnly?{revision:7,profiles:[{id:'existing',name:'已经保存的配置',model:'saved-model',baseUrl:'http://127.0.0.1:9/v1',keyConfigured:true,contextLimit:131072,outputReserve:8192,timeout:600}],defaults:{global:'existing'},generalGenerationRules:'保存的规则'}:{profiles:[],defaults:{},revision:0}
  state.holdInitialSettings=!!options.holdInitialSettings;state.holdSettingsSave=false
  const loading=options.holdLibrary?new Promise(resolve=>{state.releaseLibrary=resolve}):null
  window.dragon={desktop:false,onEvent(fn){callbacks.push(fn);return()=>{}},window(){},saveFile:async()=>false,call:async(method,input={})=>{
   if(loading&&(method==='library.list'||method==='settings.read'))await loading
   if(method==='library.read')return {...work,version:'v1'}
   if(method==='library.delete'){state.deleted=true;return {ok:true,deleted:true}}
   if(method==='library.list'&&state.deleted)return {works:[]}
   if(method==='library.list')return {works:options.unavailable?[{...work,id:'00000000-0000-0000-0000-000000000002',title:'损坏作品',unavailable:true,issue:'测试存储标记损坏'},work]:[work]}
   if(method==='settings.read'){const result=structuredClone(state.settingsData);if(state.holdInitialSettings){state.holdInitialSettings=false;await new Promise(r=>{state.releaseInitialSettings=r})}return result}
   if(method==='settings.model-limits')return {ok:true,modelLimits:{}}
   if(method==='comfy.read')return {config:{url:'http://localhost:8188',checkpoint:'',width:512,height:512,steps:20,cfg:7,negative:''}}
   if(method==='settings.save'){if(state.holdSettingsSave){state.holdSettingsSave=false;await new Promise(r=>{state.releaseSettingsSave=r})}if(input.revision!==state.settingsData.revision)throw Error('设置版本冲突');const next={...state.settingsData,revision:state.settingsData.revision+1};if(input.provider){const {apiKey,models,...provider}=input.provider;next.providers=[provider];next.profiles=models.map(model=>({...model,providerId:provider.id,providerName:provider.name}));if(input.defaults)next.defaults=input.defaults}else if(input.defaults)next.defaults=input.defaults;else next.generalGenerationRules=input.generalGenerationRules;state.settingsData=next;return structuredClone(next)}
   if(method==='worldbooks.list')return {books:[{bookId:'sample',sourceName:'世界书示例',entryCount:1,revision:1,activationSupported:true}],bindings:[]}
   if(method==='workspace.read'){
    state.workspaceReads=(state.workspaceReads??0)+1
    if(state.delayVolume===input.query?.volume)await new Promise(r=>{state.releaseVolume=r})
    const snapshot=state.snapshot(input.query);if(options.readyForWriting)snapshot.workflowGate.preparationComplete=true;return snapshot
   }
   if(method==='workflow.write'&&input.input?.action==='start'){state.started=input.input;return {ok:true}}
   if(method==='prose-progress.read')return null
   if(method==='chapter.read'){if(state.failRead===input.number){state.failRead=null;throw Error('暂时无法读取测试章节')}const value={number:input.number,volume:input.volume,...(records[`${input.volume}:${input.number}`]??{text:'',version:null})};if(state.holdRead){state.holdRead=false;await new Promise(r=>{state.releaseRead=r})}return value}
   if(method==='chapter.save'){if(state.holdSave){state.holdSave=false;await new Promise(r=>{state.releaseSave=r})}const key=`${input.volume}:${input.number}`;if((records[key]?.version??null)!==input.expectedVersion||(input.deletionVersion??null)!==(records[key]?.deletionVersion??null)){if(input.reloadOnConflict&&!state.legacyConflict)return {ok:true,reloaded:true,chapter:{...records[key],volume:input.volume,number:input.number}};throw Error('正文版本冲突')}records[key]={text:input.text,version:`save-${++state.serial}`,deletionVersion:records[key]?.deletionVersion??null,buffer:true};return {ok:true,buffer:true}}
   if(method==='prose.delete-preview')return {ok:true,preview:{chapters:Object.keys(records).length,memoryCards:0,token:'delete',ranges:[{title:'第一卷',from:1,to:2}]},bufferHash:'buffers'}
   if(method==='prose.delete'){const deletedChapters=Object.keys(records).map(key=>({volume:key.split(':')[0],number:Number(key.split(':')[1])}));for(const key of Object.keys(records))delete records[key];return {ok:true,deletedChapters}}
   if(method==='export.prose')return {name:'正文.txt',text:'第一章原文'}
   throw Error('测试未实现：'+method)
  }}
 },options)
 await page.goto(`http://127.0.0.1:${server.address().port}/`)
 if(options.settingsOnly||options.libraryOnly)return {page,errors}
 await page.getByRole('button',{name:/状态回归作品 奇幻/}).click()
 await page.getByRole('button',{name:'正文书房',exact:true}).click()
 await page.waitForFunction(expected=>{const el=document.querySelector('[aria-label="章节正文"]');return el&&!el.disabled&&el.value===expected},options.deletedDraft?'':'第一章原文')
 return {page,errors}
}
try{
 {
  const {page,errors}=await editor({libraryOnly:true,rememberWork:true})
  await page.locator('.book-card').waitFor()
  assert.equal(await page.evaluate(()=>window.__test.workspaceReads??0),0,'书架不应自动加载上次作品的完整工作区')
  await page.close()
 }
 {
  const {page,errors}=await editor({libraryOnly:true})
  await page.locator('.book-card').waitFor()
  await page.evaluate(()=>window.__test.emit({progress:{volume:'volume-01',number:7,count:7}}))
  await page.locator('.continue-book').filter({hasText:'回到第 7 章'}).waitFor({timeout:2500})
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({libraryOnly:true,holdLibrary:true})
  await page.getByRole('button',{name:'设置',exact:true}).click()
  const icons=page.locator('.empty-emblem svg, .busy-indicator svg')
  await page.locator('.busy-indicator svg').waitFor()
  assert.equal(await icons.count(),2)
  for(const reducedMotion of ['no-preference','reduce']){
   await page.emulateMedia({reducedMotion})
   const moving=await icons.evaluateAll(async nodes=>{
    const sample=()=>nodes.map(node=>getComputedStyle(node).transform)
    const angles=nodes.map(()=>new Set())
    for(let i=0;i<10;i++){
     sample().forEach((value,index)=>angles[index].add(value))
     await new Promise(resolve=>setTimeout(resolve,90))
    }
    return angles.map(values=>values.size>=3)
   })
   assert.deepEqual(moving,[true,true],reducedMotion+' 书架与右下角的加载圆环应持续旋转')
  }
  await page.evaluate(()=>window.__test.releaseLibrary())
  await page.locator('.busy-indicator').waitFor({state:'detached'})
  await page.locator('.empty-emblem').waitFor({state:'detached'})
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({readyForWriting:true})
  const body=page.getByLabel('章节正文')
  await body.fill('临时改动')
  await body.fill('第一章原文')
  await page.waitForTimeout(250)
  const undoDirty=await page.locator('.editor-dirty').count()
  page.on('dialog',dialog=>dialog.accept())
  await page.getByRole('button',{name:/第 03 章/}).click()
  await page.waitForFunction(()=>document.querySelector('.prose-editor').value===''&&!document.querySelector('.prose-editor').disabled)
  await body.fill('试写几行')
  await body.fill('')
  await page.getByRole('button',{name:'开始创作这一章'}).click()
  await page.waitForTimeout(250)
  const blankDirty=await page.locator('.editor-dirty').count()
  const status=await page.evaluate(()=>({drafts:Object.keys(localStorage).filter(k=>k.startsWith('dragon:editor:')),start:window.__test.started?.start}))
  assert.deepEqual({...status,undoDirty,blankDirty},{drafts:[],start:3,undoDirty:0,blankDirty:0})
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({readyForWriting:true})
  await page.evaluate(()=>{
    const state=window.__test
    state.records['volume-01:4']={version:'v4',text:'第四章已有正文'}
    const snapshot=state.snapshot({volume:'volume-01',kind:'prose'})
    snapshot.workflowGate.preparationComplete=true
    state.emit(snapshot)
  })
  await page.getByRole('button',{name:/第 03 章/}).click()
  await page.waitForFunction(()=>document.querySelector('.prose-editor').value===''&&!document.querySelector('.prose-editor').disabled)
  await page.getByLabel('连续章节').fill('2')
  await page.getByRole('button',{name:'开始创作 2 章'}).click()
  await page.waitForFunction(()=>window.__test.started)
  assert.equal(await page.evaluate(()=>window.__test.started.regenerate),true,'空章开头的批次也要保留后续各章的重写来源')
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({libraryOnly:true})
  await page.evaluate(()=>{
   const {id}=window.__test
   for(const key of ['dragon:editor:'+id+':volume-01:2','dragon:character-import:'+id+':volume-02:draft:job:0','dragon:character-import:other:volume-01'])localStorage.setItem(key,'测试内容')
  })
  await page.getByRole('button',{name:/状态回归作品 奇幻/}).click({button:'right'})
  await page.getByRole('menuitem',{name:'删除',exact:true}).click({timeout:3000})
  await page.getByRole('button',{name:'确认删除',exact:true}).click()
  await page.waitForFunction(()=>window.__test.deleted&&!document.querySelector('.card-delete-dialog'))
  assert.deepEqual(await page.evaluate(()=>Object.keys(localStorage).filter(key=>key.startsWith('dragon:character-import:')||key.startsWith('dragon:editor:'))),['dragon:character-import:other:volume-01'])
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({readyForWriting:true})
  await page.evaluate(()=>{
   const s=window.__test
   s.batch=(adopted)=>{
    const snap=s.snapshot({volume:'volume-01',kind:'prose'})
    snap.workflowGate.preparationComplete=true
    snap.job={id:'batch',kind:'prose',volume:'volume-01',state:'running',chapters:[{number:1,targetVersion:'v1',adopted},{number:2,targetVersion:'v2'}]}
    s.emit(snap)
   }
   s.batch(false)
  })
  await page.waitForSelector('.prose-live-status')
  const search=page.getByLabel('章号或标题')
  await search.fill('2');await search.press('Enter')
  await page.waitForFunction(()=>document.querySelector('.prose-editor')?.value==='第二章原文')
  assert.equal(await page.getByLabel('章节正文').evaluate(el=>el.readOnly),true)
  assert.equal(await page.locator('.prose-live-status').count(),0,'a queued chapter is not the active stream')
  await page.evaluate(()=>window.__test.batch(true))
  await page.waitForSelector('.prose-live-status')
  assert.deepEqual(errors,[])
  await page.close()
 }
 {
  const {page,errors}=await editor({readyForWriting:true})
  await page.evaluate(()=>{const s=window.__test;localStorage.setItem('dragon:editor:'+s.id+':volume-01:2',JSON.stringify({text:'第二章手动修改',version:'v2'}))})
  await page.getByLabel('连续章节').fill('2')
  await page.getByRole('button',{name:'开始创作 2 章'}).click()
  await page.getByText(/第 2 章有未保存/).first().waitFor({timeout:3000})
  assert.deepEqual(errors,[])
  await page.close()
 }
 {
  const {page,errors}=await editor()
  const jump=async n=>{
   const search=page.getByLabel('章号或标题')
   await search.fill(String(n));await search.press('Enter')
   await page.waitForFunction(n=>document.querySelector('.chapter-list .selected')?.innerText.includes('第 '+n+' 章')&&!document.querySelector('.prose-editor').disabled,n)
  }
  await jump(14)
  await page.evaluate(()=>{
   const original=Storage.prototype.setItem
   Storage.prototype.setItem=function(key,value){
    if(key.endsWith(':volume-01:14'))throw new DOMException('full','QuotaExceededError')
    return original.call(this,key,value)
   }
  })
  const body=page.getByLabel('章节正文')
  await body.fill('第十四章暂存失败的草稿')
  await page.locator('.error-card').waitFor()
  page.once('dialog',dialog=>dialog.accept())
  await jump(13)
  await page.waitForFunction(()=>window.__test.serial>=0&&document.querySelector('.editor-toolbar').textContent.includes('妥善保存'))
  assert.equal(await body.inputValue(),'')
  assert.equal(await page.evaluate(()=>localStorage.getItem('dragon:editor:'+window.__test.id+':volume-01:13')),null)
  assert.equal(await page.locator('.error-card').count(),1)
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({readyForWriting:true})
  await page.evaluate(()=>{
   const state=window.__test, snapshot=state.snapshot({volume:'volume-01',kind:'prose'})
   snapshot.job={id:'first-volume',kind:'prose',state:'running',volume:'volume-01',chapters:[{number:2}]}
   state.delayVolume='volume-02'
   state.emit(snapshot)
  })
  const stop=page.getByRole('button',{name:'停止',exact:true})
  await stop.waitFor()
  await page.getByLabel('当前卷').click()
  await page.getByRole('option',{name:'第二卷',exact:true}).click()
  await page.waitForFunction(()=>!!window.__test.releaseVolume)
  assert.equal(await stop.count(),0,'第二卷读取期间不能操作第一卷的任务')
  assert.equal(await page.getByRole('button',{name:'查看提示词拼接'}).isDisabled(),true)
  await page.evaluate(()=>window.__test.releaseVolume())
  await page.waitForFunction(()=>!document.querySelector('.writing-dock .full-width')?.disabled)
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({readyForWriting:true})
  const batch=page.getByRole('spinbutton',{name:'连续章节'})
  const spacing=async value=>{
   await batch.fill(value)
   return page.locator('.writing-dock .range-hint').evaluate(hint=>{
    const dock=hint.parentElement,rect=hint.getBoundingClientRect()
    return {above:rect.top-dock.getBoundingClientRect().top-dock.clientTop,
            below:dock.querySelector('.full-width').getBoundingClientRect().top-rect.bottom}
   })
  }
  const normal=await spacing('11')
  assert.deepEqual(await spacing(''),normal,'清空连续章节后提示行间距应保持一致')
  assert.deepEqual(await spacing('16'),normal,'章节数超限时提示行间距应保持一致')
  await batch.fill('1')
  const jump=page.getByLabel('章号或标题')
  await jump.fill('13');await jump.press('Enter')
  await page.waitForFunction(()=>document.querySelector('.chapter-list .selected')?.innerText.includes('第 13 章')&&!document.querySelector('[aria-label="章节正文"]').disabled)
  const amount=page.getByRole('spinbutton',{name:'连续章节'})
  assert.equal(await amount.getAttribute('max'),'3')
  await amount.fill('4');assert.ok(await page.locator('.writing-dock .full-width').isDisabled())
  await amount.fill('3');assert.ok(await page.getByText('第 13–15 章',{exact:true}).isVisible())
  await amount.fill('1');await jump.fill('1');await jump.press('Enter')
  await page.getByRole('button',{name:'重新创作这一章'}).waitFor()
  const chapter=page.getByLabel('章节正文',{exact:true}),generate=page.locator('.writing-dock .full-width')
  await generate.waitFor();assert.equal(await generate.isEnabled(),true)
  await page.evaluate(()=>{window.__test.failRead=2})
  await page.getByRole('button',{name:/第 02 章/}).click()
  await page.locator('.error-card').filter({hasText:'暂时无法读取测试章节'}).waitFor()
  assert.equal(await chapter.isDisabled(),true,'读取失败的章节不能当作空稿编辑')
  assert.equal(await generate.isDisabled(),true,'读取失败时不能开始生成或覆盖已有章节')
  await page.getByRole('button',{name:'重新读取正文',exact:true}).click()
  await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]').value==='第二章原文')
  assert.equal(await chapter.isEnabled(),true);assert.equal(await generate.isEnabled(),true)
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({clock:true})
  await page.evaluate(()=>{window.__test.emitReconnect({requestId:'net',state:'reconnecting',attempt:2});})
  assert.equal(await page.locator('.statusbar').count(),0)
  const layout=await page.locator('.page-body').boundingBox();assert.ok(Math.abs(layout.y+layout.height-760)<2,JSON.stringify(layout))
  assert.equal(await page.locator('.error-card').count(),0)
  await page.evaluate(()=>{window.__test.emitReconnect({requestId:'net',state:'ended'});for(let i=1;i<=4;i++)window.__test.emitError({id:`notice-${i}`,title:`第${i}章校验失败`,code:'TRANSPORT',message:'网络连接中断，Bearer example-secret',reconnects:4})})
  await page.locator('.error-card').nth(2).waitFor()
  assert.equal(await page.locator('.error-card').count(),3)
  assert.equal(await page.locator('.error-card').first().locator('b').textContent(),'第2章校验失败')
  for(const card of await page.locator('.error-card').all()){const box=await card.boundingBox();assert.ok(box.width<=302&&box.height<=96,JSON.stringify(box))}
  assert.doesNotMatch(await page.locator('.error-notifications').textContent(),/example-secret/)
  await page.clock.runFor(250)
  mkdirSync('test-results',{recursive:true});await page.locator('.error-notifications').screenshot({path:'test-results/09-error-notifications.png',animations:'disabled'})
  await page.locator('.error-card').last().getByRole('button',{name:'详情',exact:true}).click()
  await page.getByRole('dialog',{name:'报错详情'}).waitFor()
  assert.doesNotMatch(await page.getByRole('dialog',{name:'报错详情'}).textContent(),/example-secret/)
  await page.getByRole('button',{name:'关闭报错详情',exact:true}).click()
  await page.evaluate(()=>window.__test.emitError({id:'notice-4',title:'重复投递',message:'同一次失败'}))
  assert.equal(await page.locator('.error-card').count(),3)
  await page.clock.runFor(31000)
  await page.locator('.error-card').waitFor({state:'detached'})
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({staleDraft:true})
  assert.equal(await page.getByLabel('章节正文').inputValue(),'第一章原文')
  assert.equal(await page.evaluate(()=>localStorage.getItem(`dragon:editor:${window.__test.id}:volume-01:1`)),null)
  assert.deepEqual(errors,[]);await page.close()
 }
 for(const legacyConflict of [false,true]){
  const {page,errors}=await editor()
  await page.getByLabel('章节正文').fill('应该直接丢弃的旧修改')
  await page.evaluate(legacy=>{window.__test.legacyConflict=legacy;window.__test.records['volume-01:1']={text:'已经采纳的最新正文',version:'latest'}},legacyConflict)
  await page.getByRole('button',{name:'保存正文',exact:true}).click()
  await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]').value==='已经采纳的最新正文')
  await page.getByRole('status').filter({hasText:'已自动读取最新正文'}).waitFor()
  assert.equal(await page.evaluate(()=>localStorage.getItem(`dragon:editor:${window.__test.id}:volume-01:1`)),null)
  assert.equal(await page.getByRole('status').filter({hasText:'版本冲突'}).count(),0)
  await page.getByLabel('章节正文').fill('最新版基础上的正常修改')
  await page.getByRole('button',{name:'保存正文',exact:true}).click()
  await page.waitForFunction(()=>window.__test.records['volume-01:1'].text==='最新版基础上的正常修改')
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor()
  await page.getByLabel('章节正文').fill('收到新版后丢弃的旧输入')
  await page.evaluate(()=>{window.__test.records['volume-01:1']={text:'事件推送后的最新正文',version:'new-event'};window.__test.emit(window.__test.snapshot({volume:'volume-01',kind:'prose'}))})
  await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]').value==='事件推送后的最新正文')
  assert.equal(await page.evaluate(()=>localStorage.getItem(`dragon:editor:${window.__test.id}:volume-01:1`)),null)
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor()
  page.on('dialog',dialog=>dialog.accept())
  await page.evaluate(()=>{window.__test.holdSave=true})
  await page.getByLabel('章节正文').fill('第一章将冲突的旧修改')
  await page.getByRole('button',{name:'保存正文',exact:true}).click()
  await page.waitForFunction(()=>typeof window.__test.releaseSave==='function')
  await page.getByRole('button',{name:/第 02 章/}).click()
  await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]').value==='第二章原文')
  await page.getByLabel('章节正文').fill('第二章正在输入的内容')
  await page.evaluate(()=>{window.__test.records['volume-01:1']={text:'第一章最新正文',version:'late-conflict'};window.__test.releaseSave()})
  await page.getByRole('status').filter({hasText:'已自动读取最新正文'}).waitFor()
  assert.equal(await page.getByLabel('章节正文').inputValue(),'第二章正在输入的内容')
  assert.equal(await page.evaluate(()=>localStorage.getItem(`dragon:editor:${window.__test.id}:volume-01:1`)),null)
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor()
  await page.evaluate(()=>{
   const original=window.__test.snapshot
   window.__test.snapshot=(query={})=>({...original(query),cards:[{id:'memory-1',type:'unit-memory',volume:'volume-01',number:1,title:'第一单元旧记忆',excerpt:'更新前的资料',memoryValid:false}],memoryStatus:{jobs:[{id:'memory-job',volume:'volume-01',number:1,state:window.__test.memoryPending?'running':'failed',reason:'模拟记忆请求失败'}]}})
  })
  await page.getByRole('button',{name:'世界与记忆',exact:true}).click()
  await page.getByRole('button',{name:/^记忆 /}).click()
  await page.getByText('第 1 单元记忆更新失败：模拟记忆请求失败',{exact:true}).waitFor()
  await page.getByText('记忆已失效，等待更新 · 第 1 单元',{exact:true}).waitFor()
  assert.equal(await page.getByRole('button',{name:'整理／重试记忆',exact:true}).isEnabled(),true)
  await page.evaluate(()=>{window.__test.memoryPending=true;window.__test.emit(window.__test.snapshot({volume:'volume-01'}))})
  await page.getByText('记忆正在自动更新…',{exact:true}).waitFor()
  assert.equal(await page.getByRole('button',{name:'整理／重试记忆',exact:true}).isDisabled(),true)
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({deletedDraft:true})
  assert.equal(await page.getByLabel('章节正文').inputValue(),'','已删除章节的本地旧草稿被恢复')
  assert.equal(await page.evaluate(()=>localStorage.getItem(`dragon:editor:${window.__test.id}:volume-01:1`)),null)
  await page.evaluate(()=>{const snapshot=window.__test.snapshot({volume:'volume-01',kind:'prose'});snapshot.job={id:'deleted-task',kind:'prose',volume:'volume-01',state:'completed',proseDeleted:true,chapters:[{number:1,text:'已删除旧任务中的片段',version:'deleted-text',targetVersion:null}]};window.__test.emit(snapshot)})
  await page.waitForTimeout(150)
  assert.equal(await page.getByLabel('章节正文').inputValue(),'','旧任务中的删除片段重新进入编辑器')
  await page.evaluate(()=>{const snapshot=window.__test.snapshot({volume:'volume-01',kind:'prose'});snapshot.job={id:'fresh-failed-task',kind:'prose',volume:'volume-01',state:'failed',chapters:[{number:1,text:'删除后新任务保留的正文',version:'fresh-partial',targetVersion:null}]};window.__test.emit(snapshot)})
  await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]').value==='删除后新任务保留的正文')
  await page.getByRole('button',{name:'保存正文',exact:true}).click()
  await page.waitForFunction(()=>window.__test.records['volume-01:1'].text==='删除后新任务保留的正文')
  await page.getByLabel('章节正文').fill('删除之后的新稿')
  await page.getByRole('button',{name:'保存正文',exact:true}).click()
  await page.waitForFunction(()=>window.__test.records['volume-01:1'].text==='删除之后的新稿')
  await page.getByLabel('章节正文').fill('这一章的未保存编辑')
  await page.evaluate(()=>{window.__test.deletionVersion='other-chapter-deleted';window.__test.emit(window.__test.snapshot({volume:'volume-01',kind:'prose'}))})
  await page.waitForFunction(()=>!document.querySelector('[aria-label="章节正文"]').disabled)
  assert.equal(await page.getByLabel('章节正文').inputValue(),'这一章的未保存编辑','删除其他章节清除了当前未保存内容')
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({settingsOnly:true,holdInitialSettings:true})
  await page.getByRole('button',{name:/状态回归作品 奇幻/}).waitFor()
  await page.getByRole('button',{name:'设置',exact:true}).click()
  await page.getByRole('dialog',{name:'设置',exact:true}).waitFor()
  await page.getByRole('button',{name:'模型连接',exact:true}).click()
  await page.getByRole('button',{name:/已经保存的配置.*已配置密钥/}).click()
  const panel=page.locator('.settings-content')
  const positions=()=>page.getByRole('dialog',{name:'设置',exact:true}).evaluate(dialog=>
   ['header','.settings-tabs','.settings-storage'].map(selector=>dialog.querySelector(selector).getBoundingClientRect().top))
  for(const [width,height] of [[1000,600],[1200,760]]){
   await page.setViewportSize({width,height})
   const before=await positions()
   const scrolled=await panel.evaluate(node=>{
    node.scrollTop=node.scrollHeight
    const dialog=node.closest('[role=dialog]')
    return node.scrollTop>0 && node.scrollTop+node.clientHeight>=node.scrollHeight-1 &&
     node.scrollWidth===node.clientWidth && dialog.scrollHeight===dialog.clientHeight
   })
   assert.ok(scrolled,'设置仅右侧内容滚动，且能滚到底部')
   assert.deepEqual(await positions(),before)
  }
  await page.locator('.settings-tabs').getByText('通用规则').click()
  assert.equal(await panel.evaluate(node=>node.scrollTop),0)
  const comfyTab=page.locator('.settings-tabs').getByText('ComfyUI 立绘')
  await comfyTab.click()
  const address=page.getByLabel('ComfyUI 地址',{exact:true})
  await address.fill('http://localhost:8190')
  await page.locator('.settings-tabs').getByText('通用规则').click()
  await comfyTab.click()
  assert.equal(await address.inputValue(),'http://localhost:8190','切换标签后丢失了未保存的立绘配置')
  await page.locator('.settings-tabs').getByText('模型连接').click()
  assert.equal(await panel.evaluate(node=>node.scrollTop),0)
  assert.equal(await page.getByLabel('供应商名称',{exact:true}).inputValue(),'已经保存的配置','启动读取未完成时打开设置丢失了已有配置')
  await page.evaluate(()=>{window.__test.releaseInitialSettings();window.__test.holdSettingsSave=true})
  await page.locator('.provider-model-toggle').click()
  await page.getByLabel('模型 ID',{exact:true}).fill('modified-model')
  await page.getByRole('button',{name:'保存供应商',exact:true}).click()
  await page.waitForFunction(()=>typeof window.__test.releaseSettingsSave==='function')
  assert.equal(await page.getByLabel('模型 ID',{exact:true}).isDisabled(),true,'保存期间仍可编辑，将被迟到保存结果覆盖')
  assert.equal(await page.getByRole('button',{name:'保存供应商',exact:true}).isDisabled(),true)
  await page.evaluate(()=>{window.__test.releaseSettingsSave()})
  await page.waitForFunction(()=>document.querySelector('.settings-form input')&&!document.querySelector('.settings-form input').disabled)
  assert.equal(await page.getByLabel('模型 ID',{exact:true}).inputValue(),'modified-model')
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor({libraryOnly:true,unavailable:true})
  await page.getByRole('button',{name:/损坏作品/}).click()
  await page.getByRole('status').filter({hasText:'测试存储标记损坏'}).waitFor()
  assert.equal(await page.getByRole('heading',{name:/故事的下一页/}).count(),1)
  await page.getByRole('button',{name:/状态回归作品 奇幻/}).click()
  await page.getByRole('heading',{name:'让故事，有迹可循。',exact:true}).waitFor()
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor()
  await page.evaluate(()=>{window.__test.holdSave=true})
  await page.getByLabel('章节正文').fill('第一版修改')
  await page.getByRole('button',{name:'保存正文',exact:true}).click()
  await page.waitForFunction(()=>typeof window.__test.releaseSave==='function')
  await page.getByLabel('章节正文').fill('保存过程中继续写的新内容')
  await page.evaluate(()=>{window.__test.releaseSave()})
  await page.getByRole('status').filter({hasText:'正文已保存为本地草稿'}).waitFor()
  assert.equal(await page.getByLabel('章节正文').inputValue(),'保存过程中继续写的新内容')
  await page.getByText('有未保存的修改',{exact:true}).waitFor({state:'attached'})
  await page.getByRole('button',{name:'保存正文',exact:true}).click()
  await page.waitForFunction(()=>window.__test.records['volume-01:1'].text==='保存过程中继续写的新内容')
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor()
  page.on('dialog',dialog=>dialog.accept())
  await page.evaluate(()=>{window.__test.holdSave=true})
  await page.getByLabel('章节正文').fill('第一章保存')
  await page.getByRole('button',{name:'保存正文',exact:true}).click()
  await page.waitForFunction(()=>typeof window.__test.releaseSave==='function')
  await page.getByRole('button',{name:/第 02 章/}).click()
  await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]').value==='第二章原文')
  await page.evaluate(()=>{window.__test.releaseSave()})
  await page.getByRole('status').filter({hasText:'正文已保存为本地草稿'}).waitFor()
  assert.equal(await page.getByLabel('章节正文').inputValue(),'第二章原文')
  await page.getByLabel('章节正文').fill('第二章独立修改')
  await page.getByRole('button',{name:'保存正文',exact:true}).click()
  await page.waitForFunction(()=>window.__test.records['volume-01:2'].text==='第二章独立修改')
  assert.deepEqual(errors,[]);await page.close()
 }
 {
  const {page,errors}=await editor()
  await page.evaluate(()=>{const data=window.__test.snapshot({volume:'volume-01',kind:'prose'});data.job={id:'old-generation',kind:'prose',volume:'volume-01',state:'failed',chapters:[{number:1,text:'旧任务的错误片段',version:'partial',targetVersion:'before-manual-edit'}]};window.__test.emit(data)})
  assert.equal(await page.getByLabel('章节正文').inputValue(),'第一章原文')
  await page.getByLabel('章节正文').fill('删除前尚未保存的修改')
  await page.getByRole('button',{name:'创作设置',exact:true}).click()
  await page.getByRole('button',{name:'删除正文',exact:true}).click()
  await page.getByRole('button',{name:'预览删除范围',exact:true}).click()
  await page.getByRole('button',{name:'确认永久删除',exact:true}).click()
  await page.waitForFunction(()=>document.querySelector('[aria-label="章节正文"]').value==='')
  assert.equal(await page.evaluate(()=>localStorage.getItem(`dragon:editor:${window.__test.id}:volume-01:1`)),null)
  await page.getByLabel('当前卷').click();await page.getByRole('option',{name:'第二卷',exact:true}).click()
  await page.waitForFunction(()=>document.querySelectorAll('.chapter-list button').length===30)
  await page.evaluate(()=>{const old=window.__test.snapshot({volume:'volume-01',kind:'prose'});old.volumes=old.volumes.slice(0,1);window.__test.emit(old)})
  assert.equal(await page.locator('.chapter-list button').count(),30)
  await page.getByRole('button',{name:'导出',exact:true}).click()
  await page.getByRole('button',{name:'导出正文',exact:true}).click()
  assert.equal(await page.getByRole('dialog',{name:'把故事，带到更远的地方'}).count(),1)
  assert.equal(await page.getByRole('status').filter({hasText:'正文已导出'}).count(),0)
  await page.getByRole('button',{name:'关闭弹窗',exact:true}).click()
  await page.getByRole('button',{name:'世界与记忆',exact:true}).click()
  await page.getByRole('button',{name:/外部世界书/}).click()
  await page.getByRole('heading',{name:'世界书示例',exact:true}).waitFor()
  await page.getByRole('button',{name:'角色档案',exact:true}).click()
  await page.getByRole('heading',{name:'让故事中的人，拥有姓名',exact:true}).waitFor()
  assert.equal(await page.getByRole('heading',{name:'世界书示例',exact:true}).count(),0)
  assert.deepEqual(errors,[]);await page.close()
 }
 console.log('编辑状态通过：版本冲突自动读取且不留副本、过期草稿清除、删除版本隔离、旧任务防回填、新任务片段保存、无关章节编辑保留、跨章保存及迟到事件；无页面异常。')
}finally{await browser.close();await new Promise(r=>server.close(r))}
