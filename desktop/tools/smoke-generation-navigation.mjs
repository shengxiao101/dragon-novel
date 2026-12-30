import {chromium} from 'playwright'
import {createServer} from 'node:http'
import {readFileSync} from 'node:fs'
import {resolve,relative,isAbsolute,extname} from 'node:path'
import assert from 'node:assert/strict'

const root=resolve('dist'),server=createServer((req,res)=>{
 const file=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://localhost').pathname)),rel=relative(root,file)
 if(rel.startsWith('..')||isAbsolute(rel)){res.writeHead(403).end();return}
 try{res.setHeader('Content-Type',({'.js':'text/javascript','.css':'text/css','.png':'image/png','.svg':'image/svg+xml'})[extname(file)]??'text/html');res.end(readFileSync(file===root?resolve(root,'index.html'):file))}catch{res.writeHead(404).end()}
})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true})
const page=await browser.newPage({viewport:{width:1200,height:760}}),errors=[]
page.setDefaultTimeout(5000);page.on('pageerror',e=>errors.push(e.message))
try{
 await page.addInitScript(()=>{
  const id='00000000-0000-0000-0000-000000000001',callbacks=[],records=Object.fromEntries([1,13,14].map(number=>[number,{text:`第${number}章正式正文`,version:`v${number}`}]))
  const work={id,title:'连续生成切章验收',genre:'奇幻',chapterCount:120,volumeCount:1}
  const state=window.__navigation={id,records,job:null,held:[],hold:false,reads:0,actions:[],query:{volume:'volume-01',kind:'prose'},emit(){callbacks.forEach(fn=>fn({projectId:id,type:'workspace',data:state.snapshot(state.query)}))},snapshot(query={}){return {metadata:work,viewScope:query,volumes:[{id:'volume-01',title:'第1卷',chapterCount:120}],cards:[],jobs:state.job?[{id:state.job.id,state:state.job.state}]:[],job:state.job,prose:Object.entries(records).map(([n,p])=>({volume:'volume-01',number:Number(n),version:p.version,characters:p.text.length})),workflowGate:{id:'volume-01',preparationComplete:true,phases:{}},validationPolicy:{rounds:1}}}}
  window.dragon={desktop:false,onEvent(fn){callbacks.push(fn);return()=>{}},window(){},call:async(method,input={})=>{
   if(method==='library.list')return {works:[work]}
   if(method==='prose-progress.read')return null
   if(method==='settings.read')return {profiles:[],defaults:{},revision:0}
   if(method==='workspace.read'){state.query=input.query;return state.snapshot(input.query)}
   if(method==='workflow.write'){state.actions.push(input.input);if(input.input.action==='start'){state.job={id:'twenty-chapters',kind:'prose',volume:'volume-01',state:'running',chapters:Array.from({length:20},(_,i)=>({number:14+i,state:'running',text:'',targetVersion:records[14+i]?.version??null,version:'empty'}))}}else state.job={...state.job,state:input.input.action==='pause'?'paused':'interrupted'};state.emit();return {ok:true}}
   if(method==='chapter.read'){state.reads++;const value={number:input.number,volume:input.volume,...(records[input.number]??{text:'',version:null})};if(state.hold)await new Promise((resolve,reject)=>state.held.push({number:input.number,resolve,reject}));return value}
   if(method==='chapter.save'){records[input.number]={text:input.text,version:'saved'};return {ok:true}}
   throw Error('Unexpected fixture method: '+method)
  }}
 })
 await page.goto(`http://127.0.0.1:${server.address().port}/`)
 await page.getByRole('button',{name:/连续生成切章验收 奇幻/}).click()
 await page.getByRole('button',{name:'正文书房',exact:true}).click()
 const chapter=page.getByLabel('章节正文'),select=number=>page.locator('.chapter-list button').filter({hasText:`第 ${String(number).padStart(2,'0')} 章`}).click()
 const ready=text=>page.waitForFunction(text=>{const node=document.querySelector('[aria-label="章节正文"]');return node&&!node.disabled&&node.value===text},text,{timeout:5000})
 await ready('第1章正式正文');await select(14);await ready('第14章正式正文')
 await page.evaluate(()=>{const s=window.__navigation;s.job={id:'old-rewrite',kind:'prose',volume:'volume-01',state:'completed',chapters:[{number:13,text:'第13章正式正文',version:'v13',adopted:true}]};s.emit();s.hold=true})
 await select(13);await page.waitForFunction(()=>window.__navigation.held.length>0)
 // A new batch becomes visible while both old editor read paths are pending.
 await page.evaluate(()=>{const s=window.__navigation;s.job={id:'twenty-chapters',kind:'prose',volume:'volume-01',state:'running',chapters:Array.from({length:20},(_,i)=>({number:14+i,text:'',state:'running',version:'empty',targetVersion:null}))};s.emit()})
 await page.waitForFunction(()=>document.querySelector('.writing-dock')?.dataset.jobState==='running')
 await page.evaluate(()=>{const s=window.__navigation;s.hold=false;s.held.splice(0).forEach(x=>x.resolve())})
 await ready('第13章正式正文');assert.equal(await page.getByRole('button',{name:'暂停',exact:true}).isEnabled(),true)
 console.log('PASS pending read survives replacement of the active twenty-chapter batch')
 await page.evaluate(()=>window.dispatchEvent(new ErrorEvent('error',{message:'验证通知不挡住任务操作'})))
 await page.locator('.error-card').waitFor()
 for(const [width,height] of [[1000,600],[1200,760],[1440,900],[1920,1080]]){
  await page.setViewportSize({width,height})
  const visible=await page.evaluate(()=>[...document.querySelectorAll('.writing-actions button')].every(button=>{
    const rect=button.getBoundingClientRect()
    return rect.bottom<=innerHeight&&button.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2))
  }))
  assert.equal(visible,true,'task actions remain visible at '+width+'×'+height)
 }
 await page.getByLabel('关闭报错',{exact:true}).click()
 await page.setViewportSize({width:1200,height:760})

 await select(14);await ready('第14章正式正文')
 const amount=page.locator('.writing-controls input[type=number]').nth(1);assert.ok(await amount.isDisabled());assert.equal(await amount.inputValue(),'20')
 await page.getByRole('button',{name:'暂停',exact:true}).click();await amount.fill('20');await page.getByRole('button',{name:'开始创作 20 章',exact:true}).click()
 await page.getByRole('button',{name:'暂停',exact:true}).waitFor()
 await select(13);await ready('第13章正式正文')
 assert.equal(await page.evaluate(()=>window.__navigation.actions.find(x=>x.action==='start')?.count),20)
 const reads=await page.evaluate(()=>window.__navigation.reads)
 await page.evaluate(()=>{const s=window.__navigation;for(let i=0;i<15;i++){s.job.chapters[0]={...s.job.chapters[0],text:'后台生成片段'+i,version:'stream-'+i};s.emit()}})
 await ready('第13章正式正文');assert.equal(await page.evaluate(()=>window.__navigation.reads),reads)
 console.log('PASS switching to chapter 13 does not change batch start/count or reload on chapter 14 streaming')

 await page.evaluate(()=>{window.__navigation.hold=true});await select(14)
 await page.waitForFunction(()=>window.__navigation.held.some(x=>x.number===14));await select(13)
 await page.waitForFunction(()=>window.__navigation.held.some(x=>x.number===13))
 await page.evaluate(()=>{const s=window.__navigation;s.hold=false;s.held.filter(x=>x.number===13).forEach(x=>x.resolve());s.held=s.held.filter(x=>x.number!==13)})
 await ready('第13章正式正文');await page.evaluate(()=>window.__navigation.held.splice(0).forEach(x=>x.resolve()))
 await page.waitForTimeout(100);await ready('第13章正式正文')
 console.log('PASS out-of-order responses cannot replace the selected chapter')

 await page.evaluate(()=>{const s=window.__navigation;s.hold=true;s.job={...s.job,chapters:[{number:13,text:'待采纳片段',version:'partial',targetVersion:'v13'}]};s.emit()})
 await page.waitForFunction(()=>window.__navigation.held.length>0)
 await page.evaluate(()=>{const s=window.__navigation;s.job={...s.job,chapters:[]};s.emit()})
 await page.evaluate(()=>{const s=window.__navigation;s.hold=false;s.held.splice(0).forEach(x=>x.resolve())})
 await ready('第13章正式正文')
 console.log('PASS disappearing candidate during a pending read restores canonical prose')

 await select(14);await ready('第14章正式正文')
 await page.evaluate(()=>{const s=window.__navigation;s.hold=true;localStorage.setItem(`dragon:editor:${s.id}:volume-01:13`,JSON.stringify({text:'第13章尚未保存的本地草稿',version:'v13'}))})
 await select(13);await page.waitForFunction(()=>window.__navigation.held.length>0)
 await page.evaluate(()=>{const s=window.__navigation;s.job={...s.job,id:'replacement-while-draft-loading'};s.emit()})
 await page.waitForFunction(()=>window.__navigation.held.length>=2)
 await page.evaluate(()=>{const s=window.__navigation;s.hold=false;s.held.splice(0).forEach(x=>x.resolve())})
 await ready('第13章尚未保存的本地草稿')
 console.log('PASS a retained local draft survives task replacement before its initial read finishes')
 await page.evaluate(()=>localStorage.removeItem(`dragon:editor:${window.__navigation.id}:volume-01:13`))
 page.once('dialog',dialog=>dialog.accept());await select(14);await ready('第14章正式正文');await select(13);await ready('第13章正式正文')

 await page.evaluate(()=>{const s=window.__navigation;s.records[13]={text:'第13章刚采纳的新正文',version:'new-13'};s.job={...s.job,chapters:[{number:13,text:'第13章刚采纳的新正文',version:'new-13',adopted:true}]};s.emit()})
 await ready('第13章刚采纳的新正文')
 await page.evaluate(()=>{const s=window.__navigation;s.job={...s.job,state:'paused'};s.emit()})
 await chapter.fill('作者仍在编辑的内容')
 await page.evaluate(()=>{const s=window.__navigation;s.job={...s.job,chapters:[...s.job.chapters,{number:14,text:'后台新文字',version:'new-14'}]};s.emit()})
 assert.equal(await chapter.inputValue(),'作者仍在编辑的内容')
 assert.deepEqual(errors,[])
 console.log(JSON.stringify({cases:6,pageErrors:0,realModelRequests:0,activeBatch:20,oldChapterReadable:true,dirtyTextPreserved:true}))
}finally{await browser.close();server.closeAllConnections();await new Promise(r=>server.close(r))}
