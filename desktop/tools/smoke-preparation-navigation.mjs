import {chromium} from 'playwright'
import {createServer} from 'node:http'
import {readFileSync,mkdirSync} from 'node:fs'
import {resolve,relative,isAbsolute,extname} from 'node:path'
import assert from 'node:assert/strict'
const root=resolve('dist'),server=createServer((req,res)=>{
 const file=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://localhost').pathname)),rel=relative(root,file)
 if(rel.startsWith('..')||isAbsolute(rel)){res.writeHead(403).end();return}
 try{res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.svg':'image/svg+xml'})[extname(file)]??'text/html');res.end(readFileSync(file===root?resolve(root,'index.html'):file))}catch{res.writeHead(404).end()}
})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true}),page=await browser.newPage({viewport:{width:1200,height:760}}),errors=[]
page.on('pageerror',error=>errors.push(error.message))
try{
 await page.addInitScript(()=>{
  const id='00000000-0000-0000-0000-000000000001',work={id,title:'多卷准备验收',genre:'奇幻',volumeCount:3,chapterCount:30}
  const state=window.__nav={calls:[],unlocked:false,allowFuture:false,holdSecond:true,release:null,callback:()=>{},snapshot(query={}){
   const volume=query.volume??'volume-01',first=volume==='volume-01',unlocked=first||state.unlocked,phases=Object.fromEntries((first?['P0','P1','P2','P3','P4','P5','P6']:['P2','P3','P4','P5','P6']).map(phase=>[phase,{allowed:unlocked,navigationAllowed:unlocked&&(first||phase==='P2'||state.allowFuture),complete:false}]))
   return {metadata:work,viewScope:query,volumes:[{id:'volume-01',title:'第一卷',chapterCount:30},{id:'volume-02',title:'第二卷',chapterCount:30},{id:'volume-03',title:'第三卷',chapterCount:30}],cards:[],jobs:[],prose:[],job:{id:'old-volume-job',kind:'preparation',phase:'P2',volume:'volume-01',state:'failed',reason:'上一卷任务不应串入',chapters:[{number:1,version:'v1',text:''}]},workflowGate:{id:volume,unlocked,preparationComplete:false,phases}}
  }}
  window.dragon={desktop:false,window(){},onEvent(fn){state.callback=fn;return()=>{}},call:async(method,input={})=>{
   state.calls.push({method,input:structuredClone(input)})
   if(method==='library.list')return {works:[work]}
   if(method==='settings.read')return {profiles:[],defaults:{}}
   if(method==='workspace.read'){const result=state.snapshot(input.query);if(input.query?.volume==='volume-02'&&state.holdSecond){state.holdSecond=false;await new Promise(r=>state.release=r)}return result}
   if(method==='workflow.write')return {ok:true}
   throw Error('测试未实现：'+method)
  }}
 })
 await page.goto(`http://127.0.0.1:${server.address().port}/`)
 await page.locator('.book-card').click()
 const stepper=page.locator('.phase-stepper'),ids=()=>stepper.locator('small').allTextContents(),selected=()=>stepper.locator('[aria-current=step] small').textContent(),generate=page.getByRole('button',{name:'让龙娘构思',exact:true})
 const chooseVolume=async label=>{await page.getByLabel('当前卷',{exact:true}).click();await page.getByRole('option',{name:label,exact:true}).click()}
 assert.deepEqual(await ids(),['P0','P1','P2','P3','P4','P5','P6']);assert.equal(await selected(),'P0')
 await chooseVolume('第二卷')
 assert.deepEqual(await ids(),['P2','P3','P4','P5','P6']);assert.equal(await selected(),'P2');assert.ok(await generate.isDisabled())
 assert.equal(await page.getByText('上一卷任务不应串入',{exact:true}).count(),0)
 assert.equal(await stepper.locator('button').first().locator('span').textContent(),'01')
 assert.equal(await stepper.locator('button').last().locator('span').textContent(),'05')
 await page.waitForFunction(()=>!!window.__nav.release);await page.evaluate(()=>window.__nav.release())
 await page.getByText('前一卷尚未完成，本卷尚未解锁。',{exact:true}).waitFor()
 for(const button of await stepper.locator('button').all())assert.ok(await button.isDisabled())
 await page.evaluate(()=>{const state=window.__nav;state.unlocked=true;state.callback({projectId:'00000000-0000-0000-0000-000000000001',type:'workspace',data:state.snapshot({volume:'volume-02',phase:'P2',kind:'preparation'})})})
 await page.waitForFunction(()=>!document.querySelector('.generation-controls .button.primary')?.disabled)
 assert.ok(await stepper.getByRole('button',{name:/P4$/}).isDisabled())
 await generate.click()
 const start=await page.evaluate(()=>window.__nav.calls.filter(call=>call.method==='workflow.write'&&call.input.input.action==='start'))
 assert.equal(start.length,1);assert.equal(start[0].input.input.phase,'P2');assert.equal(start[0].input.input.volume,'volume-02')
 await page.evaluate(()=>{const state=window.__nav;const data=state.snapshot({volume:'volume-02',phase:'P2',kind:'preparation'});delete data.workflowGate.phases.P2;state.callback({projectId:'00000000-0000-0000-0000-000000000001',type:'workspace',data})})
 assert.ok(await generate.isDisabled());await page.getByText('阶段状态暂不可用，请重新打开页面。',{exact:true}).waitFor()
 await page.evaluate(()=>{const state=window.__nav;state.allowFuture=true;state.callback({projectId:'00000000-0000-0000-0000-000000000001',type:'workspace',data:state.snapshot({volume:'volume-02',phase:'P2',kind:'preparation'})})})
 await stepper.getByRole('button',{name:/P6$/}).click();assert.equal(await selected(),'P6')
 await chooseVolume('第三卷');assert.equal(await selected(),'P2');assert.deepEqual(await ids(),['P2','P3','P4','P5','P6'])
 // A late first-volume event must not reintroduce its stages or selected phase.
 await page.evaluate(()=>window.__nav.callback({projectId:'00000000-0000-0000-0000-000000000001',type:'workspace',data:window.__nav.snapshot({volume:'volume-01',phase:'P0',kind:'preparation'})}))
 assert.equal(await selected(),'P2');assert.deepEqual(await ids(),['P2','P3','P4','P5','P6'])
 await page.getByRole('button',{name:'故事大纲',exact:true}).click()
 await page.getByRole('button',{name:'前往 第一卷 P1',exact:true}).first().click()
 assert.equal(await page.getByLabel('当前卷',{exact:true}).getAttribute('data-value'),'volume-01');assert.equal(await selected(),'P1');assert.equal((await ids()).length,7)
 await chooseVolume('第二卷');assert.equal(await selected(),'P2')
 mkdirSync('test-results',{recursive:true});await stepper.screenshot({path:'test-results/17-later-volume-stages.png',animations:'disabled'})
 await chooseVolume('第一卷');assert.equal(await selected(),'P0')
 const invalid=await page.evaluate(()=>window.__nav.calls.filter(call=>call.method==='workspace.read'&&call.input.query.volume!=='volume-01'&&['P0','P1'].includes(call.input.query.phase)))
 assert.deepEqual(invalid,[]);assert.deepEqual(errors,[])
 console.log('多卷阶段导航通过：首卷七阶段、后续卷五阶段、切卷重置、连续编号、加载与缺失状态禁用、前卷锁定、旧事件隔离、实际请求指向P2、全书缺卡跳到首卷。')
}finally{await browser.close();server.close()}
