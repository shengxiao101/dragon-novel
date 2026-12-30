import {chromium} from 'playwright'
import {createServer} from 'node:http'
import {readFileSync,mkdtempSync,rmSync} from 'node:fs'
import {resolve,relative,isAbsolute,extname,join} from 'node:path'
import {tmpdir} from 'node:os'
import assert from 'node:assert/strict'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
import {BLUEPRINT_V2,nonWhitespaceUnicodeLength} from '../packages/novel-domain/legacy/src/lib/blueprint-contract.js'
import {normalizeError} from '../packages/app-errors/index.mjs'
const home=mkdtempSync(join(tmpdir(),'dragon-outcome-ui-')),root=resolve('dist');let page
const cards=PREPARATION_BLUEPRINTS.P0.slots.map(slot=>{const schema=BLUEPRINT_V2[slot.id];let content=schema.sections.map(section=>'## '+section+'\n'+(section==='结构化登记'?Object.entries(schema.minimums).map(([field,min])=>'### '+field+'\n'+'具体设定'.repeat(Math.ceil(min/4))).join('\n'):'明确的全书创作意图。')).join('\n');while(nonWhitespaceUnicodeLength(content)<schema.minChars/2)content+='完整具体的全书设定。';return {slot:slot.id,title:slot.title,status:'candidate',authority:'ai',content}})
const service=await createDesktopService({home,generate:async function*(){yield {text:JSON.stringify({cards,plots:[]}),finish_reason:'stop'}},onEvent:event=>page?.evaluate(event=>window.__outcomeEvent?.(event),event)})
const server=createServer((req,res)=>{const file=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://localhost').pathname)),rel=relative(root,file);if(rel.startsWith('..')||isAbsolute(rel)){res.writeHead(403).end();return}try{res.setHeader('content-type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.svg':'image/svg+xml'})[extname(file)]??'text/html');res.end(readFileSync(file===root?resolve(root,'index.html'):file))}catch{res.writeHead(404).end()}})
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true})
let repo
try{
 const work=await service.call('library.create',{title:'回执界面验收',chapterCount:15}),projectId=work.id
 repo=createWorkflowSqliteRepository(service.rootOf(projectId))
 const started=await service.call('workflow.write',{projectId,requestId:'start',input:{action:'start',kind:'preparation',phase:'P0',volume:'volume-01',blueprintSchemaVersion:2}})
 let job;for(let i=0;i<150;i++){job=repo.read().jobs.find(j=>j.id===started.job.id);if(job.state!=='running')break;await new Promise(r=>setTimeout(r,10))}assert.equal(job.state,'completed')
 const state=repo.read();state.jobs.find(j=>j.id===job.id).candidates.cards[1].availableFrom={volume:'invalid-volume',number:1};state.revision++;repo.write(state)
 page=await browser.newPage({viewport:{width:1200,height:760}});page.setDefaultTimeout(10000);const errors=[];page.on('pageerror',e=>errors.push(e.message))
 await page.exposeFunction('outcomeCall',async(method,input)=>{try{return await service.call(method,input)}catch(error){return {$error:normalizeError(error,{method})}}})
 await page.addInitScript(()=>{const callbacks=[];window.__outcomeEvent=event=>callbacks.forEach(fn=>fn(event));window.dragon={desktop:false,call:async(...args)=>{const result=await window.outcomeCall(...args);if(result?.$error)throw result.$error;return result},onEvent:fn=>{callbacks.push(fn);return()=>{const index=callbacks.indexOf(fn);if(index>=0)callbacks.splice(index,1)}},window(){}}})
 await page.goto(`http://127.0.0.1:${server.address().port}`)
 await page.getByRole('button',{name:/回执界面验收/}).click()
 await page.getByRole('button',{name:'采纳全部候选',exact:true}).click()
 await page.locator('.error-card').filter({hasText:'部分内容已保存'}).waitFor()
 assert.equal(await page.locator('.error-card').count(),1)
 assert.doesNotMatch(await page.locator('.toast').allTextContents().then(x=>x.join(' ')),/候选已采纳到正式设定/)
 assert.match(await page.locator('.candidate').first().innerText(),/已采纳/)
 await page.locator('.error-card').getByRole('button',{name:'详情',exact:true}).click()
 const details=page.getByRole('dialog',{name:'报错详情'});await details.waitFor();assert.match(await details.innerText(),/已保存数量/)
 await details.getByRole('button',{name:'关闭报错详情'}).click()
 const latest=repo.read(),candidate=latest.jobs.find(j=>j.id===job.id).candidates.cards[0],version=candidate.adoptedVersion
 delete latest.jobs.find(j=>j.id===job.id).candidates.cards[1].availableFrom;latest.revision++;repo.write(latest)
 await page.getByRole('button',{name:'采纳全部候选',exact:true}).click()
 await page.getByRole('status').filter({hasText:'候选已采纳到正式设定'}).waitFor()
 assert.equal(repo.read().jobs.find(j=>j.id===job.id).candidates.cards.filter(c=>c.adoptedId).length,4)
 assert.equal(repo.read().jobs.find(j=>j.id===job.id).candidates.cards[0].adoptedVersion,version)
 assert.deepEqual(errors,[])
 console.log('真实服务与界面通过：部分提交立即刷新、单次通知、无错误成功提示、详情保留进度、再次采纳跳过已完成项。')
}finally{page=null;await browser.close();await service.close();repo?.close();await new Promise(resolve=>server.close(resolve));rmSync(home,{recursive:true,force:true})}
