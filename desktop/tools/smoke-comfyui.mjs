import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {mkdtempSync,rmSync,readFileSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore} from '../packages/project-store/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
const home=mkdtempSync(join(tmpdir(),'dragon-comfy-ui-')),service=await createDesktopService({home})
const work=await service.call('library.create',{title:'立绘界面验收',idea:'银发少女的旅程',chapterCount:15}),store=createWorkflowStore(service.rootOf(work.id))
for(const plan of Object.values(PREPARATION_BLUEPRINTS))for(const slot of plan.slots)store.saveCard({id:slot.id,type:plan.type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'明确完整的全书方向。'})
store.saveCard({id:'portrait-hero',type:'character',volume:'volume-01',title:'银发少女',character:{status:'confirmed',state:{name:'银发少女',appearance:'银白长发、紫色眼睛、白色衣裙'},effectiveFrom:{volume:'volume-01',number:1},asOf:{volume:'volume-01',number:0}}})
for(const [id,name] of [['friend','青羽'],['mentor','朝雾山的流浪旅人']]){
 store.saveCard({id,type:'character',volume:'volume-01',title:name,character:{status:'confirmed',state:{name,identity:'旅途中的引路人',appearance:'深蓝色长发，常穿素色外衣。',personality:'安静敏锐，习惯独自行动。'},effectiveFrom:{volume:'volume-01',number:1},asOf:{volume:'volume-01',number:0}}})
}
await service.close()
let mode='success',renderCount=0,modelCount=0;const jobs=new Map(),requests=[],modelRequests=[],renderGraphs=[]
const artwork={
  framing:'anime illustration, game splash art, 1girl, full body, centered composition, low angle',
  subject:'silver hair, long flowing hair, violet eyes, silver hair, catchlights, calm expression',
  attire:'white dress, layered linen, sheer sleeves, embroidered cuffs, scalloped hem',
  pose:'standing on a pier, looking over shoulder, one hand on railing, windblown skirt',
  setting:'wet timber, tide pools, harbor at dusk, sea spray, distant cliffs, receding silhouettes, low horizon',
  lighting:'warm lantern light, cool rim light, reflected highlights, indigo shadows, amber accents, silver palette, quiet atmosphere'
}
let png=readFileSync('public/dragon-muse.png')
const server=createServer(async(req,res)=>{
 const url=new URL(req.url,'http://localhost');let raw='';for await(const chunk of req)raw+=chunk;requests.push(url.pathname)
 if(url.pathname==='/object_info/CheckpointLoaderSimple'){res.setHeader('Content-Type','application/json');res.end(JSON.stringify({CheckpointLoaderSimple:{input:{required:{ckpt_name:[['test.safetensors','second.safetensors']]}}}}));return}
 if(url.pathname==='/v1/chat/completions'){modelCount++;modelRequests.push(JSON.parse(raw));res.setHeader('Content-Type','text/event-stream');res.end(`data: ${JSON.stringify({choices:[{delta:{content:JSON.stringify({positive:modelCount===1?'1girl, silver hair, violet eyes, white dress':artwork,negative:'white dress',explanation:'保留角色卡中的外貌特征。',warnings:[]})},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`);return}
 if(url.pathname==='/prompt'){renderGraphs.push(JSON.parse(raw).prompt);const id=String(++renderCount);jobs.set(id,mode);res.setHeader('Content-Type','application/json');res.end(JSON.stringify({prompt_id:id}));return}
 if(url.pathname.startsWith('/history/')){const id=url.pathname.split('/').at(-1),state=jobs.get(id);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(state==='wait'?{}:{[id]:state==='failure'?{status:{messages:[['execution_error',{exception_message:'测试工作流失败'}]]}}:{outputs:{image:{images:[{filename:'portrait.png',subfolder:'',type:'output'}]}}}}));return}
 if(url.pathname==='/view'){res.setHeader('Content-Type','image/png');res.end(png);return}
 res.writeHead(404).end('{}')
})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
const packaged=process.argv.includes('--packaged'),args=[`--user-data-dir=${join(home,'profile')}`]
const app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
try{
 const page=await app.firstWindow(),errors=[];page.on('pageerror',error=>errors.push(error.message))
 await page.getByRole('heading',{name:/故事的下一页/}).waitFor()
 const url=`http://127.0.0.1:${server.address().port}`
 await page.evaluate(async url=>{const settings=await window.dragon.call('settings.read');await window.dragon.call('settings.save',{revision:settings.revision,profile:{id:'portrait-prompt',name:'立绘提示词模型',baseUrl:url+'/v1',model:'test',apiKey:'local-test',contextLimit:131072,outputReserve:8192,timeout:15,maxRetries:0},defaults:{global:'portrait-prompt'}})},url)
 await page.getByRole('button',{name:'设置',exact:true}).click()
 const settings=page.getByRole('dialog',{name:'设置',exact:true})
 await settings.getByRole('button',{name:'ComfyUI 立绘',exact:true}).click()
 await settings.getByLabel('ComfyUI 地址',{exact:true}).fill(url)
 await settings.getByRole('button',{name:'测试连接并获取模型',exact:true}).click()
 await settings.getByText('已连接 · 2 个 Checkpoint',{exact:true}).waitFor()
 assert.equal(modelCount,0)
 await settings.getByLabel('Checkpoint 模型',{exact:true}).click();await page.getByRole('option',{name:'second.safetensors',exact:true}).click()
 for(const name of ['图片宽度','图片高度','采样步数','CFG']){
  const field=settings.getByLabel(name,{exact:true}),original=await field.inputValue()
  await field.fill('');assert.equal(await field.inputValue(),'')
  assert.equal(await settings.getByRole('button',{name:'保存 ComfyUI 设置',exact:true}).isDisabled(),true)
  await field.fill(original)
 }
 await settings.getByRole('button',{name:'保存 ComfyUI 设置',exact:true}).click()
 await page.waitForFunction(async()=>((await window.dragon.call('comfy.read')).config.checkpoint)==='second.safetensors')
 mkdirSync('test-results',{recursive:true});if(!packaged){await settings.evaluate(el=>el.scrollTop=0);await page.screenshot({path:'test-results/15-comfyui-settings.png',animations:'disabled'})}
 console.log('ComfyUI 设置保存与模型列表已验证。')
 await settings.getByRole('button',{name:'关闭弹窗',exact:true}).click()
 await page.getByRole('button',{name:'设置',exact:true}).click();await settings.getByRole('button',{name:'ComfyUI 立绘',exact:true}).click()
 await page.waitForFunction(()=>document.querySelector('[aria-label="Checkpoint 模型"]')?.getAttribute('data-value')==='second.safetensors')
 await settings.getByText('自定义 API 工作流',{exact:false}).first().click()
 const custom=JSON.stringify({positive:{class_type:'CLIPTextEncode',inputs:{text:'{{prompt}}'}},output:{class_type:'SaveImage',inputs:{images:['positive',0]}}})
 await settings.getByLabel('API 工作流 JSON',{exact:true}).fill(custom);await settings.getByRole('button',{name:'保存 ComfyUI 设置',exact:true}).click()
 await page.waitForFunction(async()=>!!((await window.dragon.call('comfy.read')).config.workflow))
 await settings.getByLabel('API 工作流 JSON',{exact:true}).fill('');await settings.getByRole('button',{name:'保存 ComfyUI 设置',exact:true}).click()
 await page.waitForFunction(async()=>!((await window.dragon.call('comfy.read')).config.workflow))
 await settings.getByRole('button',{name:'关闭弹窗',exact:true}).click()
 await page.locator('.book-card').filter({hasText:'立绘界面验收'}).click()
 await page.getByRole('button',{name:'角色档案',exact:true}).click()
 const hero=page.locator('[data-card-id="portrait-hero"]')
 await hero.getByRole('button',{name:'角色立绘',exact:true}).click()
 const portrait=page.getByRole('dialog',{name:'银发少女 · 角色立绘'})
 await portrait.getByRole('button',{name:'让龙娘生成提示词',exact:true}).click()
 const finalPrompt=Object.values(artwork).join(', ').replace('violet eyes, silver hair,','violet eyes,')
 await page.waitForFunction(prompt=>document.querySelector('[aria-label="正向提示词"]')?.value===prompt,finalPrompt)
 const actualMessages=modelRequests[0].messages.map(m=>m.content).join('\n')
 assert.ok(actualMessages.includes('单幅角色立绘的美术指导'),'缺少立绘专用任务合同')
 assert.ok(actualMessages.includes('标签模式') && actualMessages.includes('36–55'),'未传递选定格式')
 assert.ok(actualMessages.includes('银白长发、紫色眼睛、白色衣裙'),'缺少真实外貌')
 assert.ok(!actualMessages.includes('目标2500字'),'错误套用了正文字数要求')
 assert.ok(!actualMessages.includes('明确完整的全书方向。'),'混入了无关全书设定')
 assert.equal(modelCount,2)
 assert.ok(modelRequests[1].messages.some(m=>m.content.includes('上一次草稿明显过于简略')),'补全请求未经过同一提示词编译链')
 assert.equal(renderCount,0)
 await portrait.getByRole('button',{name:'生成角色立绘',exact:true}).click()
 await portrait.getByRole('img',{name:'银发少女的角色立绘'}).waitFor()
 await page.waitForFunction(()=>{const img=document.querySelector('.portrait-art img');return img?.complete&&img.naturalWidth>0})
 if(!packaged){await portrait.evaluate(el=>el.scrollTop=0);await page.screenshot({path:'test-results/16-character-portrait.png',animations:'disabled'})}
 assert.equal(renderGraphs[0]['2'].inputs.text,finalPrompt)
 assert.equal(renderGraphs[0]['3'].inputs.text,'')
 console.log('已核对发往模型的立绘要求、ComfyUI 正负节点和图片解码。')
 await portrait.getByRole('button',{name:'关闭弹窗',exact:true}).click()
 await page.waitForFunction(()=>{const img=document.querySelector('.portrait-subject');return img?.complete&&img.naturalHeight>img.naturalWidth})
 assert.equal(await page.locator('.portrait-initial').count(),2)
 if(!packaged)await page.screenshot({path:'test-results/16-portrait-gallery.png',animations:'disabled'})
 await page.getByTitle('切换亮暗主题').click()
 if(!packaged)await page.screenshot({path:'test-results/16-portrait-dark.png',animations:'disabled'})
 await page.getByTitle('切换亮暗主题').click()
 await page.getByRole('button',{name:'创作工坊',exact:true}).click()
 await page.locator('.phase-stepper button').filter({hasText:'P2'}).click()
 await page.locator('.saved-section .portrait-subject').waitFor()
 await page.getByRole('button',{name:'角色档案',exact:true}).click()
 await hero.locator('.portrait-subject').click();await portrait.getByRole('img',{name:'银发少女的角色立绘'}).waitFor()
 assert.equal(await portrait.getByLabel('负向提示词',{exact:true}).inputValue(),'','空负向词不能被全局默认值回填覆盖')
 await portrait.getByRole('button',{name:'放大立绘'}).click()
 await page.waitForFunction(()=>{const node=document.querySelector('.is-zoomed .portrait-enlarge');return node?.scrollHeight>node?.clientHeight})
 await portrait.getByRole('button',{name:'还原预览'}).click()
 await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].setSize(1000,600))
 await page.waitForFunction(()=>innerHeight<=602)
 assert.ok(await portrait.evaluate(el=>el.scrollHeight<=el.clientHeight&&el.querySelector('.portrait-footer').getBoundingClientRect().bottom<innerHeight))
 if(!packaged)await page.screenshot({path:'test-results/16-portrait-small.png',animations:'disabled'})
 await portrait.getByRole('button',{name:'沿用上次'}).click()
 assert.match(await portrait.getByLabel('种子',{exact:true}).inputValue(),/^\d+$/)
 mode='wait';await portrait.getByRole('button',{name:'生成角色立绘',exact:true}).click()
 for(let i=0;i<100&&renderCount<2;i++)await new Promise(r=>setTimeout(r,10))
 await portrait.getByRole('button',{name:'停止等待',exact:true}).click()
 await page.waitForFunction(()=>!document.querySelector('.portrait-progress'))
 assert.equal(requests.includes('/interrupt'),false)
 // Finish a landscape render with the panel closed, and check the updated card.
 png=Buffer.from(await page.evaluate(()=>{const c=document.createElement('canvas');c.width=960;c.height=480;c.getContext('2d').fillRect(0,0,960,480);return c.toDataURL().split(',')[1]}),'base64')
 await portrait.getByRole('button',{name:'生成角色立绘',exact:true}).click()
 await portrait.getByRole('button',{name:'关闭弹窗',exact:true}).click()
 await hero.locator('.portrait-busy').waitFor()
 jobs.set('3','success')
 await page.waitForFunction(()=>{const img=document.querySelector('.portrait-subject');return img?.complete&&img.naturalWidth===img.naturalHeight*2&&img.naturalHeight>0&&getComputedStyle(img).objectFit==='contain'})
 await hero.locator('.portrait-subject').click()
 mode='failure';await portrait.getByRole('button',{name:'生成角色立绘',exact:true}).click()
 await portrait.getByRole('button',{name:'关闭弹窗',exact:true}).click()
 await page.getByRole('button',{name:'我的书架',exact:true}).click()
 await page.locator('.error-card').filter({hasText:'角色立绘失败'}).waitFor()
 assert.equal(await page.locator('.error-card').count(),1)
 assert.equal(renderCount,4);assert.deepEqual(errors,[])
 console.log(`ComfyUI ${packaged?'打包程序':'源码桌面'}通过：全局配置、测试取模型、自定义工作流、AI提示词、生成/重开立绘、空负向词、卡面自动更新、P2 展示、缩放、横竖图、种子、停止等待、后台统一报错。`)
}finally{await app.close();server.closeAllConnections();server.close();rmSync(home,{recursive:true,force:true})}
