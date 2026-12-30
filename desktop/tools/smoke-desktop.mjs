import {_electron as electron} from 'playwright'
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createServer} from 'node:http'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
import {BLUEPRINT_V2} from '../packages/novel-domain/legacy/src/lib/blueprint-contract.js'
const home=mkdtempSync(join(tmpdir(),'dragon-desktop-'))
let requests=0,failStatus=0
const model=createServer(async(req,res)=>{let raw='';for await(const part of req)raw+=part;requests++;if(failStatus){res.writeHead(failStatus,{'Content-Type':'application/json'});res.end('{}');return}if(JSON.parse(raw).messages?.[0]?.content?.includes('帮助作者生成或润色建书信息')){res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(`data: ${JSON.stringify({choices:[{delta:{content:JSON.stringify({title:'桌面构思书名',idea:'真实桌面模型调用生成的故事灵感。'})},finish_reason:'stop'}]})}\n\n`);res.end('data: [DONE]\n\n');return}const cards=PREPARATION_BLUEPRINTS.P0.slots.map(slot=>({slot:slot.id,title:slot.title,status:'candidate',authority:'ai',content:BLUEPRINT_V2[slot.id].sections.map(section=>`## ${section}\n`+(section==='结构化登记'?Object.entries(BLUEPRINT_V2[slot.id].minimums).map(([field,min])=>`### ${field}\n${'完整有效的全书设定。'.repeat(Math.ceil(min/8))}`).join('\n'):'完整明确的全书创作意图。'.repeat(30))).join('\n')}));res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(`data: ${JSON.stringify({choices:[{delta:{content:JSON.stringify({cards,plots:[]})}}]})}\n\n`);res.write(`data: ${JSON.stringify({choices:[{delta:{},finish_reason:'stop'}],usage:{prompt_tokens:100,completion_tokens:200,total_tokens:300}})}\n\n`);res.end('data: [DONE]\n\n')})
await new Promise(resolve=>model.listen(0,'127.0.0.1',resolve))
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
const packaged=process.argv.includes('--packaged')
const isolatedProfile=`--user-data-dir=${join(home,'electron-profile')}`
const application=await electron.launch({...packaged?{executablePath:resolve(process.env.DRAGON_SMOKE_EXECUTABLE??'artifacts/win-unpacked/龙娘代写.exe'),args:[isolatedProfile]}:{args:['.',isolatedProfile]},env,timeout:45000})
application.process().stderr.on('data',data=>process.stderr.write(data))
console.log('Electron 已启动')
try{
  const page=await application.firstWindow();console.log('桌面窗口已建立');await page.getByRole('heading',{name:/故事的下一页/}).waitFor()
  const sizing=await application.evaluate(({BrowserWindow,screen})=>{const win=BrowserWindow.getAllWindows()[0],bounds=win.getBounds(),area=screen.getDisplayMatching(bounds).workArea;return {bounds,area,maximized:win.isMaximized()}})
  if(sizing.maximized||sizing.bounds.width>1204||sizing.bounds.height>764||sizing.bounds.x<sizing.area.x||sizing.bounds.y<sizing.area.y||sizing.bounds.x+sizing.bounds.width>sizing.area.x+sizing.area.width||sizing.bounds.y+sizing.bounds.height>sizing.area.y+sizing.area.height||sizing.bounds.height>Math.floor(sizing.area.height*.88)+4)throw Error('启动窗口超出预期尺寸：'+JSON.stringify(sizing))
  console.log('启动窗口尺寸：'+JSON.stringify(sizing))
  const results=await page.evaluate(async(apiUrl)=>{const d=window.dragon;const work=await d.call('library.create',{title:'桌面端验收',idea:'一次真正的 Electron 创作旅程',chapterCount:15});const data=await d.call('workspace.read',{projectId:work.id});const runtime=await d.call('diagnostics.read');const settings=await d.call('settings.read');const saved=await d.call('settings.save',{revision:settings.revision,profile:{id:'credential-test',name:'密钥加密验收',baseUrl:apiUrl,model:'test',apiKey:'desktop-test-secret',contextLimit:131072,outputReserve:16384,timeout:30,maxRetries:0},defaults:{global:'credential-test'}});if(!saved.ok||!saved.profiles[0].keyConfigured||JSON.stringify(saved).includes('desktop-test-secret'))throw Error('凭据未安全保存');const input={kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2};const preview=await d.call('workflow.write',{projectId:work.id,requestId:'pack-preview',input:{...input,action:'preview-task'}});if(!preview.ok)throw Error(preview.reason);const task=await d.call('workflow.write',{projectId:work.id,requestId:'pack-start',input:{...input,action:'start',previewId:preview.preview.id}});if(!task.ok)throw Error(task.reason);let state;for(let i=0;i<100;i++){state=await d.call('workspace.read',{projectId:work.id,query:{jobId:task.job.id}});if(state.job.state!=='running')break;await new Promise(r=>setTimeout(r,100))}if(state.job.state!=='completed')throw Error(state.job.reason);return {bridge:!!d.desktop,title:work.title,phases:data.phases.length,sqlite:runtime.storage,node:runtime.runtime.node,electron:runtime.runtime.electron,credentialStorage:saved.credentialStorage,preview:true,generation:state.job.state,candidates:state.job.candidates.cards.length}},`http://127.0.0.1:${model.address().port}/v1`)
  if(!results.bridge||results.phases!==7||!results.electron)throw Error(JSON.stringify(results))
  mkdirSync('test-results',{recursive:true});if(!packaged)await page.screenshot({path:'test-results/07-desktop.png',timeout:10000})
  if(requests!==1)throw Error('预览或重复发送产生了多余请求')
  console.log(JSON.stringify({...results,packaged,modelRequests:requests},null,2))

  await page.getByRole('button',{name:'开启新故事',exact:true}).click()
  const creation=page.getByRole('dialog',{name:'种下一个新故事'})
  await creation.getByRole('button',{name:'让龙娘来构思',exact:true}).click()
  await page.waitForFunction(()=>document.querySelector('[aria-label="作品名称"]')?.value==='桌面构思书名')
  if(await creation.getByLabel('最初的灵感',{exact:true}).inputValue()!=='真实桌面模型调用生成的故事灵感。')throw Error('实际桌面构思没有填回表单')
  await creation.getByRole('button',{name:'关闭弹窗',exact:true}).click()
  if(requests!==2)throw Error('建书构思未通过真实桌面连接发出一次请求')
  await page.reload();await page.locator('.book-card').filter({hasText:'桌面端验收'}).click()
  await page.getByRole('button',{name:'采纳全部候选',exact:true}).click()
  await page.getByRole('button',{name:'故事大纲',exact:true}).click()
  const globalCards=page.getByRole('region',{name:'全书设定'})
  await globalCards.getByRole('heading',{name:'作品定位卡',exact:true}).waitFor()
  if(await globalCards.locator('button.saved-card').count()!==5||await globalCards.locator('.missing-card').count()!==5)throw Error('桌面全书设定卡或缺卡显示不正确')
  await globalCards.getByRole('button',{name:/创作起点（作者意图）/}).click()
  const origin=page.getByRole('dialog',{name:'创作起点（作者意图）'})
  if(!(await origin.locator('.markdown-content').textContent()).includes('一次真正的 Electron 创作旅程'))throw Error('创作起点卡未读出真实内容')
  await origin.getByRole('button',{name:'关闭弹窗',exact:true}).click()
  await page.getByRole('button',{name:'我的书架',exact:true}).click()
  console.log('实际桌面建书构思和全书卡入口验证通过。')

  const editorReload=await page.evaluate(async()=>{
    const api=window.dragon,work=await api.call('library.create',{title:'编辑冲突自动读取',chapterCount:15}),input={projectId:work.id,volume:'volume-01',number:1}
    await api.call('chapter.save',{...input,text:'旧编辑器草稿',expectedVersion:null})
    const old=await api.call('chapter.read',input)
    await api.call('chapter.save',{...input,text:'最新正文',expectedVersion:old.version})
    const result=await api.call('chapter.save',{...input,text:'不应保存的冲突旧稿',expectedVersion:old.version,reloadOnConflict:true})
    const latest=await api.call('chapter.read',input)
    return result.reloaded===true&&result.chapter.text==='最新正文'&&latest.text==='最新正文'
  })
  if(!editorReload)throw Error('打包后的编辑冲突没有自动返回最新版')
  console.log('编辑冲突自动返回最新正文，旧稿未覆盖或保留副本。')
  failStatus=401
  await page.getByTitle('设置',{exact:true}).click()
  await page.getByRole('dialog',{name:'设置',exact:true}).waitFor()
  await page.getByRole('button',{name:'模型连接',exact:true}).click()
  await page.locator('.provider-card-heading').first().click()
  await page.getByRole('button',{name:'测试模型',exact:true}).click()
  await page.locator('.error-card').filter({hasText:'API Key无效'}).waitFor()
  if(await page.locator('.error-card').count()!==1)throw Error('同一次接口失败重复弹出报错')
  await page.getByRole('button',{name:'关闭弹窗',exact:true}).click()
  await page.getByRole('button',{name:'关闭报错',exact:true}).click()
  const failedJob=await page.evaluate(async()=>{const api=window.dragon,work=await api.call('library.create',{title:'后台错误验收',chapterCount:15});return api.call('workflow.write',{projectId:work.id,requestId:'background-error',input:{action:'start',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2}})})
  await page.locator('.error-card').filter({hasText:'龙娘构思失败'}).waitFor()
  if(!failedJob.ok||await page.locator('.error-card').count()!==1)throw Error('后台任务没有统一投递报错')
  if(requests!==4)throw Error('认证错误被错误地自动重试')
  failStatus=0
  console.log('真实界面报错通过：连接测试单次通知、后台龙娘构思失败全局通知、认证错误不重试。')
  const invalidRead=await page.evaluate(async()=>{let rejected=false;try{await window.dragon.call('workspace.read',{projectId:'missing'})}catch{rejected=true}await new Promise(r=>setTimeout(r,1200));return {rejected,diagnostics:await window.dragon.call('diagnostics.read')}})
  if(!invalidRead.rejected||!invalidRead.diagnostics.runtime.electron)throw Error('无效作品读取后引擎不可用')
  console.log('无效作品读取被拒绝，后续定时器周期后引擎仍正常。')
  await application.evaluate(({app})=>{const engine=app.getAppMetrics().find(p=>p.name==='龙娘代写创作引擎');if(!engine)throw Error('找不到测试引擎进程');process.kill(engine.pid)})
  // Observe the actual exit notification before timing a new IPC request.
  await page.locator('.error-card').filter({hasText:'创作引擎已退出'}).waitFor({timeout:10000})
  const failure=await page.evaluate(async()=>{try{await Promise.race([window.dragon.call('settings.read'),new Promise((_,reject)=>setTimeout(()=>reject(Error('IPC 未返回')),1500))]);return '未报告退出'}catch(error){return error.message}})
  if(!failure.includes('创作引擎已退出'))throw Error('引擎退出后未及时返回错误：'+failure)
  console.log('引擎异常退出后，新请求及时返回错误。')
}finally{await application.close();model.close();rmSync(home,{recursive:true,force:true})}
