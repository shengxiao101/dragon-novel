import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,writeFileSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,relative,isAbsolute} from 'node:path'
import {createServer} from 'node:http'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore} from '../packages/project-store/index.mjs'
const home=mkdtempSync(join(tmpdir(),'dragon-import-ui-')),packaged=process.argv.includes('--packaged'),service=await createDesktopService({home}),work=await service.call('library.create',{title:'酒馆角色转换验收',chapterCount:30}),projectId=work.id
const existing=createWorkflowStore(service.rootOf(projectId)).saveCard({title:'银璃',type:'character',volume:'volume-01',character:{state:{name:'银璃',appearance:'旧外貌',personality:'作者完善的性格'},authorNotes:{notes:'旧说明',secrets:'作者原本秘密'}}});await service.close()
const source={name:'银璃',description:'银璃是灯塔守望者，银发。',personality:'谨慎',scenario:'可选开场，尚未发生',first_mes:'你来了',mes_example:'',creator_notes:'原卡作者说明',character_book:{extensions:{},entries:[{id:1,keys:['灯塔'],content:'灯塔背景',enabled:true,insertion_order:100,extensions:{}}]}}
const file=join(home,'银璃.json');writeFileSync(file,JSON.stringify(source))
const result={discussion:'仅整理来源人物',cards:[{title:'银璃',content:'守望者银璃的资料',origin:'extracted',evidence:['银璃是灯塔守望者，银发。'],state:{name:'银璃',identity:'灯塔守望者',appearance:'银发',personality:'谨慎',motivation:'',currentCondition:'',pastEvents:''},plan:'未来寻找来信',authorNotes:{notes:'模型整理的说明',secrets:'候选秘密'}}],plots:[]}
const requests=[];let release;const gate=new Promise(r=>{release=r})
const server=createServer(async(req,res)=>{let text='';for await(const part of req)text+=part;requests.push(JSON.parse(text));await gate;res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{delta:{content:JSON.stringify(result)},finish_reason:'stop'}]})+'\n\ndata: [DONE]\n\n')});await new Promise(r=>server.listen(0,'127.0.0.1',r))
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
let app
try{
 const args=[`--user-data-dir=${join(home,'profile')}`];app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
 await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]})},file)
 const page=await app.firstWindow(),errors=[];page.on('pageerror',error=>errors.push(error.message));page.setDefaultTimeout(15000)
 await page.locator('.book-card').filter({hasText:work.title}).click();await page.getByRole('button',{name:'角色档案',exact:true}).click()
 await page.evaluate(async({projectId,url})=>{const api=window.dragon,settings=await api.call('settings.read');await api.call('settings.save',{revision:settings.revision,profile:{id:'import-model',name:'导入模型',model:'local-test',baseUrl:url,protocol:'chat-completion',contextLimit:131072,outputReserve:8192,timeout:60,apiKey:'isolated-test'},defaults:{setting:'import-model'}});const preset=await api.call('presets.import',{projectId,name:'导入测试预设.json',text:JSON.stringify({prompts:[{identifier:'style',role:'system',content:'IMPORT_PRESET_SENTINEL'},{identifier:'chatHistory',marker:true}],prompt_order:[{character_id:100001,order:[{identifier:'style',enabled:true},{identifier:'chatHistory',enabled:true}]}]})});await api.call('presets.bind',{projectId,presetId:preset.id,scope:'task',taskType:'setting'})},{projectId,url:`http://127.0.0.1:${server.address().port}/v1`})
 const screenshot=async name=>{if(!packaged)await page.screenshot({path:'test-results/import-'+name+'.png',animations:'disabled'})}
 const open=()=>page.getByRole('button',{name:'导入角色卡',exact:true}).click(),dialog=page.getByRole('dialog',{name:'导入角色卡',exact:true})
 console.log('import: source');await open();await dialog.locator('.ci-upload').waitFor();await screenshot('empty');await dialog.getByRole('button',{name:'选择 JSON / PNG 角色卡',exact:true}).click();await dialog.getByRole('checkbox',{name:'同时导入内嵌世界书',exact:true}).check();await screenshot('preview');await dialog.getByRole('button',{name:'保存来源并继续',exact:true}).click();await dialog.getByRole('button',{name:'让龙娘提取',exact:true}).waitFor()
 await screenshot('conversion');const readCards=()=>page.evaluate(projectId=>window.dragon.call('workspace.read',{projectId}),projectId);assert.equal((await readCards()).cards.filter(c=>c.type==='character').length,1)
 const books=await page.evaluate(projectId=>window.dragon.call('worldbooks.list',{projectId}),projectId);assert.equal(books.books.length,1);assert.deepEqual(books.bindings,[])
 await dialog.getByLabel('用户人物映射',{exact:true}).fill('船长');await dialog.getByLabel('角色转换要求',{exact:true}).fill('保留原卡留白');await dialog.getByRole('button',{name:'让龙娘提取',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.character-import-body')?.textContent?.includes('已收到'))
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();await open();await dialog.getByRole('button',{name:'停止转换',exact:true}).waitFor();assert.equal(requests.length,1);release()
 await dialog.getByLabel('候选外貌',{exact:true}).waitFor();assert.equal((await readCards()).cards.filter(c=>c.type==='character').length,1);assert.ok(JSON.stringify(requests[0]).includes('IMPORT_PRESET_SENTINEL'));assert.ok(JSON.stringify(requests[0]).includes('船长'));assert.ok(!JSON.stringify(requests[0]).includes('originalBase64'))
 await screenshot('candidate');const entry=dialog.getByLabel('角色生效章',{exact:true}),original=await entry.inputValue()
 await entry.fill('');assert.equal(await entry.inputValue(),'')
 assert.equal(await dialog.getByRole('button',{name:'采纳当前',exact:true}).isDisabled(),true)
 await entry.fill(original)
 console.log('import: draft restore');await dialog.getByLabel('候选外貌',{exact:true}).fill('银发紫眸');await dialog.getByRole('button',{name:'查看报告',exact:true}).click();await dialog.getByRole('button',{name:'全部检查项',exact:true}).click();assert.equal(await page.getByRole('dialog').count(),1);await dialog.getByRole('button',{name:'返回候选',exact:true}).click();assert.equal(await dialog.getByLabel('候选外貌',{exact:true}).inputValue(),'银发紫眸');await dialog.getByRole('button',{name:'关闭',exact:true}).click();await open();await dialog.getByLabel('候选外貌',{exact:true}).waitFor();assert.equal(await dialog.getByLabel('候选外貌',{exact:true}).inputValue(),'银发紫眸');await dialog.getByRole('button',{name:'保存候选',exact:true}).click();await page.waitForFunction(()=>Array.from(document.querySelectorAll('.character-import-dialog button')).some(n=>n.textContent==='保存候选'&&n.disabled))
 console.log('import: merge');await dialog.getByLabel('关联已有角色',{exact:true}).click();await page.getByRole('option',{name:'银璃 · 第1卷',exact:true}).click();await dialog.getByLabel('合并外貌',{exact:true}).check();await dialog.getByLabel('合并作者说明',{exact:true}).check();await screenshot('merge');await dialog.getByRole('button',{name:'关闭',exact:true}).click();await open();await dialog.getByLabel('合并作者说明',{exact:true}).waitFor();assert.equal(await dialog.getByLabel('合并作者说明',{exact:true}).isChecked(),true);assert.equal(await dialog.getByLabel('合并外貌',{exact:true}).isChecked(),true);await dialog.getByRole('button',{name:'采纳当前',exact:true}).click();await dialog.getByText('已采纳 1 张角色卡，正文事实未改变。',{exact:true}).waitFor()
 const saved=await page.evaluate(({projectId,id})=>window.dragon.call('card.read',{projectId,cardId:id}),{projectId,id:existing.id});assert.equal(saved.characterId,existing.characterId);assert.equal(saved.character.state.appearance,'银发紫眸');assert.equal(saved.character.state.personality,'作者完善的性格');assert.equal(saved.character.authorNotes.notes,'模型整理的说明');assert.equal(saved.character.authorNotes.secrets,'作者原本秘密');assert.equal((await readCards()).prose.length,0)
 for(const [width,height]of[[1000,600],[1200,760]]){await app.evaluate(({BrowserWindow},{width,height})=>{const window=BrowserWindow.getAllWindows()[0];window.setMinimumSize(800,500);window.setSize(width,height)},{width,height});assert.equal(await dialog.locator('.modal-actions').evaluate(node=>{const b=node.getBoundingClientRect();return b.bottom<=innerHeight&&b.top>=0}),true);assert.equal(await dialog.evaluate(node=>node.scrollHeight<=node.clientHeight+1&&node.scrollWidth<=node.clientWidth+1),true)}
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();await open();await dialog.getByText('已采纳',{exact:true}).waitFor();assert.equal(requests.length,1)
 console.log('import: source isolation')
 await dialog.getByRole('button',{name:'继续导入',exact:true}).click()
 await dialog.getByRole('button',{name:'选择 JSON / PNG 角色卡',exact:true}).click()
 await dialog.getByText('已收录 · 复用来源',{exact:true}).waitFor()
 assert.equal(await dialog.getByRole('button',{name:/提取与改编/}).isDisabled(),true)
 await dialog.getByRole('button',{name:'取消选择'}).click()
 const png=resolve('../release/dsh-novel-workshop/skills/novel-setting/assets/character-cards/examples/tavern-v2-衡九.png')
 await app.evaluate(({dialog},file)=>{dialog.showOpenDialog=async()=>({canceled:false,filePaths:[file]})},png)
 await dialog.getByRole('button',{name:'选择 JSON / PNG 角色卡',exact:true}).click()
 await dialog.locator('.ci-profile img').waitFor()
 await page.waitForFunction(()=>document.querySelector('.ci-profile img')?.naturalWidth>0)
 assert.equal(await dialog.getByRole('checkbox',{name:'同时导入内嵌世界书'}).count(),0)
 await screenshot('png')
 await dialog.getByRole('button',{name:'保存来源并继续'}).click()
 await dialog.getByLabel('角色转换要求',{exact:true}).waitFor()
 assert.equal(await dialog.getByLabel('角色转换要求',{exact:true}).inputValue(),'')
 assert.equal(await dialog.getByRole('button',{name:/审阅与采纳/}).isDisabled(),true)
 await dialog.getByLabel('已有角色转换任务',{exact:true}).click()
 await page.getByRole('option',{name:/银璃.*提取/}).click()
 await dialog.getByText('已采纳',{exact:true}).waitFor()
 await dialog.getByRole('button',{name:/提取与改编/}).click()
 assert.equal(await dialog.getByLabel('角色转换要求',{exact:true}).inputValue(),'保留原卡留白')
 assert.equal(await dialog.getByLabel('用户人物映射',{exact:true}).inputValue(),'船长')
 assert.equal(requests.length,1);assert.deepEqual(errors,[])
 console.log(JSON.stringify({packaged,sourceOnly:true,optionalWorldbook:true,backgroundResume:true,settingPreset:true,userMap:true,editableDraft:true,draftRestore:true,selectedFieldsOnly:true,authorSecretsPreserved:true,smallWindow:true}))
}catch(error){console.error(error);throw error}finally{release();await app?.close();server.closeAllConnections();await new Promise(r=>server.close(r));const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})}
