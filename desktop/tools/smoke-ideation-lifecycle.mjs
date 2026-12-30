import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join,resolve,relative,isAbsolute} from 'node:path'

const home=mkdtempSync(join(tmpdir(),'dragon-ideation-close-')),packaged=process.argv.includes('--packaged')
let entered,disconnected,hits=0,app
const started=new Promise(r=>entered=r),aborted=new Promise(r=>disconnected=r)
const server=createServer(async(req,res)=>{for await(const chunk of req){}hits++;res.writeHead(200,{'content-type':'text/event-stream'});res.write(': local mock is waiting\n\n');res.on('close',disconnected);entered()})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
try{
 const args=[`--user-data-dir=${join(home,'profile')}`];app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
 const page=await app.firstWindow();page.setDefaultTimeout(15000);await page.getByRole('button',{name:'开启新故事',exact:true}).waitFor()
 const configured=await page.evaluate(async baseUrl=>window.dragon.call('settings.save',{revision:0,profile:{id:'local-model',name:'本地模拟模型',baseUrl,model:'test',apiKey:'isolated-test-key',contextLimit:32768,outputReserve:4096,timeout:30,maxRetries:0},defaults:{global:'local-model'}}),`http://127.0.0.1:${server.address().port}/v1`);assert.notEqual(configured.ok,false)
 await app.evaluate(({dialog})=>{globalThis.closePrompts=[];dialog.showMessageBox=async(_window,options)=>{globalThis.closePrompts.push({message:options.message,buttons:options.buttons});return {response:2}}})
 await page.getByRole('button',{name:'开启新故事',exact:true}).click();const modal=page.getByRole('dialog',{name:'种下一个新故事',exact:true});await modal.getByRole('button',{name:'让龙娘来构思',exact:true}).click();await started
 await page.evaluate(()=>window.dragon.window('close'))
 let prompts=[];for(let i=0;i<100;i++){prompts=await app.evaluate(()=>globalThis.closePrompts);if(prompts.length)break;await new Promise(r=>setTimeout(r,20))}
 assert.equal(prompts.length,1,'构思仍在运行时关闭窗口，没有显示活动任务提示');assert.ok(prompts[0].buttons.includes('返回'));assert.equal(await modal.getByRole('button',{name:'龙娘正在构思…',exact:true}).count(),1);assert.equal(hits,1)
 console.log('构思进行中关闭窗口会提示；选择返回保留当前请求')
 await modal.getByRole('button',{name:'关闭弹窗',exact:true}).click();await aborted;await modal.waitFor({state:'hidden'});await page.waitForTimeout(150)
 assert.deepEqual((await page.evaluate(()=>window.dragon.call('library.list'))).works,[])
 // The second close must quit without another activity prompt after cancellation.
 const closed=app.waitForEvent('close',{timeout:15000});await page.evaluate(()=>window.dragon.window('close')).catch(()=>{});await closed;app=null
 console.log(JSON.stringify({packaged,projectlessGenerationWarnsOnClose:true,returnKeepsRequest:true,cancelAbortsRequest:true,idleCloseExits:true,createdWorks:0,localModelRequests:hits}))
}catch(error){console.error(error);throw error}finally{await app?.close();server.closeAllConnections();await new Promise(r=>server.close(r));const rel=relative(realpathSync(tmpdir()),realpathSync(home));assert.ok(rel&&!rel.startsWith('..')&&!isAbsolute(rel));rmSync(home,{recursive:true,force:true})}
