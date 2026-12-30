import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync,writeFileSync,mkdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,relative,isAbsolute} from 'node:path'
import {createServer} from 'node:http'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {BLUEPRINT_V2} from '../packages/novel-contracts/blueprint-contract.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'

const home=mkdtempSync(join(tmpdir(),'dragon-audit-ui-')),packaged=process.argv.includes('--packaged'),requests=[]
const cards=PREPARATION_BLUEPRINTS.P0.slots.map(slot=>({slot:slot.id,title:slot.title,content:BLUEPRINT_V2[slot.id].sections.map(section=>`## ${section}\n${section==='结构化登记'?Object.entries(BLUEPRINT_V2[slot.id].minimums).map(([name,min])=>`### ${name}\n${'设'.repeat(min)}`).join('\n'):'全书设定说明。'}`).join('\n\n')}))
const service=await createDesktopService({home}),work=await service.call('library.create',{title:'提示词分区验收',idea:'海港灯塔与失踪的船队。',chapterCount:15});await service.call('presets.import',{projectId:work.id,name:'分页验收.json',text:JSON.stringify({openai_max_tokens:-2,prompts:[{identifier:'main',role:'user',content:'AUDIT_PAGE_HEAD_'+('分页内容'.repeat(7000))+'_AUDIT_PAGE_TAIL'},{identifier:'chatHistory',marker:true}],prompt_order:[{character_id:100001,order:[{identifier:'main',enabled:true},{identifier:'chatHistory',enabled:true}]}]})});await service.close()
const server=createServer(async(req,res)=>{
 const chunks=[]
 for await(const chunk of req)chunks.push(Buffer.from(chunk))
 const request=JSON.parse(Buffer.concat(chunks).toString('utf8'))
 requests.push(request)
 if(request.stream_options){res.writeHead(400).end(JSON.stringify({error:{code:'unsupported_parameter',param:'stream_options'}}));return}
 res.writeHead(200,{'content-type':'text/event-stream'})
 res.end('data: '+JSON.stringify({choices:[{delta:{content:JSON.stringify({cards,plots:[]})},finish_reason:'stop'}],usage:{prompt_tokens:1000,completion_tokens:2000,prompt_tokens_details:{cached_tokens:400},relayCachedTokens:123}})+'\n\ndata: [DONE]\n\n')
});await new Promise(r=>server.listen(0,'127.0.0.1',r))
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
let app
try{
 const args=[`--user-data-dir=${join(home,'profile')}`];app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
 const page=await app.firstWindow(),errors=[];page.setDefaultTimeout(20000);page.on('pageerror',e=>errors.push(e.message))
 await page.locator('.book-card').filter({hasText:work.title}).click();await page.getByRole('button',{name:'创作工坊',exact:true}).click()
 await page.evaluate(async url=>{const settings=await window.dragon.call('settings.read');await window.dragon.call('settings.save',{revision:settings.revision,profile:{id:'audit-model',name:'验收模型',model:'local-test',baseUrl:url,protocol:'chat-completion',contextLimit:262144,outputReserve:16384,timeout:60,apiKey:'isolated-private-credential'},defaults:{setting:'audit-model'}})},`http://127.0.0.1:${server.address().port}/v1`)
 const dialog=page.getByRole('dialog',{name:'提示词与请求审计',exact:true}),preview=page.getByRole('button',{name:'预览提示词',exact:true})
 console.log('audit: preview, eleven blocks and lazy tabs');await preview.click();await page.waitForFunction(()=>document.querySelectorAll('.audit-block-list>button').length===11);await dialog.locator('.audit-original').waitFor();assert.equal(requests.length,0)
 await dialog.locator('.audit-page-hint').filter({hasText:'当前仅显示所选消息的一段'}).waitFor();await dialog.getByRole('button',{name:'下一段',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.audit-original')?.textContent?.includes('AUDIT_PAGE_TAIL'));await dialog.getByRole('button',{name:'上一段',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.audit-original')?.textContent?.startsWith('AUDIT_PAGE_HEAD_'))
 const selected=await page.evaluate(async projectId=>{const list=await window.dragon.call('prompt-audit.list',{projectId});const row=list.items[0];const summary=await window.dragon.call('prompt-audit.read',{projectId,compilationId:row.compilationId,view:'summary'});return {row,summary}},work.id)
 assert.equal(selected.row.preview,true);assert.equal(selected.summary.blocks.length,11);assert.ok(!JSON.stringify(selected.summary).includes('isolated-private-credential'));assert.ok(selected.summary.blocks.every(b=>!('messages'in b)&&!('content'in b)))
 await dialog.getByRole('button',{name:'引用来源',exact:true}).click();await dialog.locator('.audit-source-list').waitFor();await dialog.getByRole('button',{name:'排除与变化',exact:true}).click();await dialog.getByText('内容相同不代表上游缓存命中。',{exact:true}).waitFor()
 for(const b of selected.summary.blocks.filter(b=>b.applicable===false||!b.characterCount)){await dialog.locator('.audit-block-list>button').filter({hasText:b.label}).click();await dialog.locator('.audit-original').waitFor()}
 await dialog.getByRole('button',{name:'提示词原文',exact:true}).click();await dialog.getByRole('button',{name:'最终请求',exact:true}).click();await dialog.locator('.audit-original').waitFor();await dialog.getByRole('button',{name:'高级诊断',exact:true}).click();await page.waitForFunction(()=>document.querySelector('.audit-original')?.textContent?.includes('compilationId'))
 console.log('audit: small windows keep footer and content in bounds');for(const [width,height] of [[1000,600],[1200,760]]){await app.evaluate(({BrowserWindow},{width,height})=>{const win=BrowserWindow.getAllWindows()[0];win.setMinimumSize(800,500);win.setSize(width,height)},{width,height});assert.equal(await dialog.locator('.modal-actions').evaluate(n=>{const r=n.getBoundingClientRect();return r.bottom<=innerHeight&&r.top>=0}),true);assert.equal(await dialog.evaluate(n=>n.scrollHeight<=n.clientHeight+1&&n.scrollWidth<=n.clientWidth+1),true)}
 console.log('audit: changed form invalidates preview');await dialog.getByRole('button',{name:'关闭',exact:true}).click();await page.locator('.creation-intro textarea').fill('保持海港与灯塔的核心设定');await page.getByRole('button',{name:'查看提示词拼接',exact:true}).click();await dialog.getByText('表单内容已变化，请重新预览。',{exact:true}).waitFor();assert.equal(await dialog.getByRole('button',{name:'发送当前预览',exact:true}).isDisabled(),true);await dialog.getByRole('button',{name:'关闭',exact:true}).click()
 console.log('audit: send uses saved preview and retries an unsupported usage flag');await preview.click();await dialog.getByRole('button',{name:'发送当前预览',exact:true}).waitFor();await page.waitForFunction(()=>!document.querySelector('.prompt-audit-dialog button:disabled svg.lucide-send'));await dialog.getByRole('button',{name:'发送当前预览',exact:true}).click();await page.waitForFunction(()=>document.querySelectorAll('.candidate-grid .candidate').length===4);assert.equal(requests.length,2)
 await page.getByRole('button',{name:'查看提示词拼接',exact:true}).click();await dialog.getByText(/任务编译记录/).waitFor();await dialog.locator('.audit-overview').getByText('已完成',{exact:true}).waitFor();await dialog.getByRole('button',{name:'最终请求',exact:true}).click();await dialog.locator('.audit-original').waitFor()
 assert.equal(requests[0].max_tokens,16384);const content=requests[0].messages[0].content;await page.waitForFunction(expected=>document.querySelector('.audit-original')?.textContent===expected,content.slice(0,24000));await page.evaluate(()=>Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>{window.__auditClipboard=value}}}));await dialog.getByRole('button',{name:'复制当前消息全文',exact:true}).click();await dialog.getByRole('button',{name:'已复制',exact:true}).waitFor();assert.equal(await page.evaluate(()=>window.__auditClipboard),content)
 await dialog.getByText('上游拒绝了流式用量参数。兼容请求省略了该参数。',{exact:true}).waitFor()
 await dialog.getByText('上游响应标识与用量字段',{exact:true}).click()
 await dialog.getByText(/"relayCachedTokens": 123/).waitFor()
 await dialog.getByText(/缓存读取 400/).waitFor()
 const {stream_options,...compatibleRequest}=requests[0]
 assert.deepEqual(stream_options,{include_usage:true})
 assert.deepEqual(requests[1],compatibleRequest)
 const rows=await page.evaluate(projectId=>window.dragon.call('prompt-audit.list',{projectId}),work.id);assert.equal(rows.items.filter(r=>!r.preview).length,1);assert.equal(rows.items.filter(r=>r.preview).length,2);assert.equal(requests.length,2);assert.deepEqual(errors,[])
 // DRAGON_SMOKE keeps the window hidden. Ask Electron for a frame even when occluded.
 const png=await app.evaluate(async ({BrowserWindow})=>{
   const win=BrowserWindow.getAllWindows()[0]
   const frame=await win.webContents.capturePage(undefined,{stayHidden:true,stayAwake:true})
   if(frame.isEmpty())throw Error('提示词审计截图为空')
   return frame.toPNG().toString('base64')
 })
 mkdirSync('test-results',{recursive:true})
 writeFileSync(packaged?'test-results/prompt-audit-packaged.png':'test-results/prompt-audit.png',Buffer.from(png,'base64'))
 console.log(JSON.stringify({packaged,elevenBlocks:true,lazyRead:true,sourceAndChanges:true,stalePreview:true,wireMatchesSent:true,copyExact:true,smallWindow:true,compatibleUsage:true,modelRequests:requests.length}))
}finally{await app?.close();server.closeAllConnections();await new Promise(r=>server.close(r));const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})}
