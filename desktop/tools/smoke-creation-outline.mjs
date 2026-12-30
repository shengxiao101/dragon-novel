import {chromium} from 'playwright'
import {createServer} from 'node:http'
import {readFileSync,mkdirSync} from 'node:fs'
import {resolve,relative,isAbsolute,extname} from 'node:path'
import assert from 'node:assert/strict'
import {PREPARATION_BLUEPRINTS} from '../packages/novel-domain/legacy/src/lib/preparation-blueprints.js'
import {creationOriginCard} from '../packages/novel-domain/legacy/src/lib/creation-origin.js'
const root=resolve('dist'),server=createServer((req,res)=>{
 const file=resolve(root,'.'+decodeURIComponent(new URL(req.url,'http://localhost').pathname)),rel=relative(root,file)
 if(rel.startsWith('..')||isAbsolute(rel)){res.writeHead(403).end();return}
 try{res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.svg':'image/svg+xml'})[extname(file)]??'text/html');res.end(readFileSync(file===root?resolve(root,'index.html'):file))}catch{res.writeHead(404).end()}
})
await new Promise(r=>server.listen(0,'127.0.0.1',r))
const browser=await chromium.launch({executablePath:'C:/Program Files/Google/Chrome/Application/chrome.exe',headless:true})
const page=await browser.newPage({viewport:{width:1200,height:760}}),errors=[]
page.on('pageerror',e=>errors.push(e.message))
const cards=[creationOriginCard({title:'全书卡测试',idea:'不变的作者意图'}),...Object.values(PREPARATION_BLUEPRINTS).flatMap(plan=>plan.slots.map(slot=>({id:slot.id,type:plan.type,scope:'global',blueprintSlot:slot.id,title:slot.title,content:'完整全书设定正文：'+slot.title}))),...['volume-01','volume-02'].map((volume,i)=>({id:volume,type:'volume-outline',volume,title:`第${i+1}卷专属卷纲`,content:'## 本卷定位与边界\n\n本卷为全书9卷270章长篇架构的奠基卷与入局卷（涵盖第1至第30章，内部严格划分为第1至15章、第16至30章两个15章推进与情绪结算单元）。'+ '核心推进剧情与人物关系。'.repeat(8)}))]
const richMarkdown='# 全书创作起点\n\n## 故事方向\n一个关于**守护与选择**的故事。\n\n- 双主角共同调查失踪事件\n- 保留人物之间的信任\n\n> 真相需要代价。\n\n| 角色 | 目标 |\n| --- | --- |\n| 巡夜人 | 找回记忆 |\n\n```json\n{"stage":"准备"}\n```\n\n<script>window.__markdownExecuted=true</script>\n\n![外部图片](https://example.invalid/should-not-fetch.png)\n\n[危险链接](javascript:alert(1))'
cards[0].content=richMarkdown
cards.push({id:'chapter-cards',type:'chapter-collection',title:'第一单元章节设定',volume:'volume-02',number:1,unitSummary:'## 单元目标\n共同调查',chapters:[{number:1,title:'初见',content:'## 第一章目标\n**主角相遇**'},{number:2,title:'线索',content:'## 第二章目标\n- 找到线索'}]})
cards.push({id:'character-preview',type:'character',title:'守夜人',volume:'volume-01',character:{state:{name:'守夜人',identity:'**巡夜人**',aliases:['阿夜'],customFields:{补充:'## 旧案背景\n尚未查明'}}}})
try{await smoke()}finally{await browser.close();server.close()}

async function smoke(){
 await page.addInitScript(({cards})=>{
  const work={id:'00000000-0000-0000-0000-000000000001',title:'全书卡测试',genre:'奇幻',volumeCount:2,chapterCount:120},calls=[],state={cards,calls,mode:'success',release:null,cancelled:[],created:[],event:()=>{}}
  window.__creationTest=state
  window.dragon={desktop:false,window(){},onEvent(fn){state.event=fn;return()=>{}},call:async(method,input={})=>{
   calls.push({method,input:structuredClone(input)})
   if(method==='library.list')return {works:[work]}
   if(method==='settings.read')return {profiles:[],defaults:{}}
   if(method==='library.ideate'){
    if(state.mode==='failure')throw Object.assign(Error('网络连接失败'),{code:'TRANSPORT',reconnects:4,errorId:'ideation-failure'})
    if(state.mode==='hold')await new Promise(r=>state.release=r)
    return state.cancelled.includes(input.requestId)?{ok:true,cancelled:true}:{ok:true,title:'模型建议书名',idea:'模型生成或润色后的灵感。保留双主角共同破案的核心设定。'}
   }
   if(method==='library.cancel-ideation'){state.cancelled.push(input.requestId);state.release?.();return {ok:true}}
   if(method==='library.create'){state.created.push(input);return {...work,...input}}
   if(method==='workspace.read')return {metadata:work,volumes:[{id:'volume-01',title:'第一卷',chapterCount:1995},{id:'volume-02',title:'第二卷',chapterCount:120}],cards:state.cards.map(card=>({...card,excerpt:card.content})),jobs:[],job:null,prose:[],viewScope:input.query,workflowGate:{phases:{},preparationComplete:false}}
   if(method==='worldbooks.list')return {books:[]}
   if(method==='card.read')return state.cards.find(card=>card.id===input.cardId)
   if(method==='workflow.write'&&input.input.action==='save-card'){state.cards=state.cards.map(card=>card.id===input.input.card.id?input.input.card:card);return {ok:true}}
   throw Error('测试未实现：'+method)
  }}
 },{cards})
 await page.goto(`http://127.0.0.1:${server.address().port}/`)
 const modal=()=>page.getByRole('dialog',{name:'种下一个新故事'}),field=name=>modal().getByLabel(name,{exact:true})
 await page.getByRole('button',{name:'开启新故事',exact:true}).click()
 await modal().getByRole('button',{name:'让龙娘来构思',exact:true}).click()
 await page.waitForFunction(()=>document.querySelector('input[placeholder="故事叫什么名字？"]').value==='模型建议书名')
 assert.match(await field('最初的灵感').inputValue(),/模型生成/)
 assert.equal(await page.evaluate(()=>window.__creationTest.created.length),0)
 await field('作品名称').fill('作者自己的书名');await field('最初的灵感').fill('双主角共同破案')
 await field('故事类型').click();await page.getByRole('option',{name:'悬疑',exact:true}).click()
 for(const name of ['计划卷数','每卷章节']){
  await field(name).press('Control+a');await field(name).press('Backspace');assert.equal(await field(name).inputValue(),'')
  assert.equal(await modal().getByRole('button',{name:'开始这个故事',exact:true}).isDisabled(),true)
  await field(name).press('Tab');assert.equal(await field(name).inputValue(),'')
  await field(name).fill(name==='计划卷数'?'3':'1')
 }
 await field('每卷章节').press('Tab');assert.equal(await field('每卷章节').inputValue(),'15')
 await field('每卷章节').fill('89');assert.equal(await field('每卷章节').inputValue(),'89')
 await modal().getByRole('button',{name:'让龙娘来构思',exact:true}).click()
 await page.waitForFunction(()=>window.__creationTest.calls.filter(c=>c.method==='library.ideate').length===2)
 await modal().getByRole('button',{name:'让龙娘来构思',exact:true}).waitFor()
 assert.equal(await field('作品名称').inputValue(),'作者自己的书名');assert.equal(await field('计划卷数').inputValue(),'3');assert.equal(await field('每卷章节').inputValue(),'90')
 assert.equal(await page.evaluate(()=>window.__creationTest.calls.filter(c=>c.method==='library.ideate').at(-1).input.chapterCount),90)
 await page.evaluate(()=>window.__creationTest.mode='failure');const before=await field('最初的灵感').inputValue()
 await modal().getByRole('button',{name:'让龙娘来构思',exact:true}).click()
 await page.locator('.error-card').filter({hasText:'建书构思失败'}).waitFor();assert.equal(await field('最初的灵感').inputValue(),before)
 assert.match(await page.locator('.error-card').textContent(),/重连4次/)
 await page.evaluate(()=>window.__creationTest.mode='hold')
 await modal().getByRole('button',{name:'让龙娘来构思',exact:true}).click()
 await modal().getByRole('button',{name:'龙娘正在构思…',exact:true}).waitFor()
 assert.ok(await modal().getByRole('button',{name:'开始这个故事',exact:true}).isDisabled());assert.ok(await field('故事类型').isDisabled())
 await modal().getByRole('button',{name:'关闭弹窗',exact:true}).click();await modal().waitFor({state:'detached'})
 assert.equal(await page.evaluate(()=>window.__creationTest.cancelled.length),1)
 await page.getByRole('button',{name:'开启新故事',exact:true}).click();assert.equal(await field('最初的灵感').inputValue(),'')
 await page.evaluate(()=>window.__creationTest.mode='success')
 await modal().getByRole('button',{name:'让龙娘来构思',exact:true}).click()
 await page.waitForFunction(()=>document.querySelector('input[placeholder="故事叫什么名字？"]').value==='模型建议书名')
 mkdirSync('test-results',{recursive:true});await modal().screenshot({path:'test-results/10-book-ideation.png',animations:'disabled'})
 await field('每卷章节').fill('121');await field('每卷章节').press('Enter');await modal().waitFor({state:'detached'})
 assert.equal(await page.evaluate(()=>window.__creationTest.created[0].chapterCount),135)
 assert.equal(await page.evaluate(()=>window.__creationTest.created.length),1)
 if(process.argv.includes('--book-only')){
  assert.deepEqual(errors,[])
  console.log('建书弹窗通过：卷数与章节数可清空，章节数在失焦及 Enter 提交时向上补齐，构思使用补齐后的章节数。')
  return
 }
 await page.getByRole('button',{name:'故事大纲',exact:true}).click()
 const globals=page.getByRole('region',{name:'全书设定'}),plans=page.getByRole('region',{name:'当前卷规划'})
 await plans.getByRole('heading',{name:'第1卷专属卷纲'}).waitFor()
 const excerpt=plans.locator('.saved-card .card-excerpt').first()
 await excerpt.locator('h2').waitFor()
 for(const width of [1000,1200,1580]){
  await page.setViewportSize({width,height:760})
  const geometry=await excerpt.evaluate(el=>({height:el.getBoundingClientRect().height,line:parseFloat(getComputedStyle(el).lineHeight),paragraph:el.querySelector('p').offsetTop,top:el.offsetTop}))
  assert.equal(geometry.height,4*geometry.line)
  assert.equal(geometry.paragraph-geometry.top,geometry.line)
  if(width===1200)await plans.locator('.saved-card').first().screenshot({path:'test-results/outline-card.png',animations:'disabled'})
 }
 await page.setViewportSize({width:1200,height:760})
 assert.equal(await globals.locator('button.saved-card').count(),10)
 assert.ok((await plans.boundingBox()).y<(await globals.boundingBox()).y)
 await page.getByLabel('当前卷',{exact:true}).click();await page.getByRole('option',{name:'第二卷',exact:true}).click()
 await plans.getByRole('heading',{name:'第2卷专属卷纲'}).waitFor();assert.equal(await plans.getByRole('heading',{name:'第1卷专属卷纲'}).count(),0)
 assert.equal(await globals.locator('button.saved-card').count(),10)
 await globals.getByRole('button',{name:/创作起点（作者意图）/}).click()
 const cardModal=page.getByRole('dialog',{name:'创作起点（作者意图）'})
 await cardModal.getByRole('heading',{name:'全书创作起点',exact:true}).waitFor()
 assert.equal(await cardModal.locator('.markdown-content strong').first().textContent(),'守护与选择')
 assert.equal(await cardModal.locator('.markdown-content li').count(),2);assert.equal(await cardModal.locator('.markdown-content table').count(),1)
 assert.equal(await cardModal.locator('.markdown-content blockquote').count(),1);assert.equal(await cardModal.locator('.markdown-content pre code').count(),1)
 assert.equal(await cardModal.locator('.markdown-content img, .markdown-content script').count(),0)
 assert.equal(await page.evaluate(()=>window.__markdownExecuted),undefined)
 for(const notice of await page.getByRole('button',{name:'关闭报错',exact:true}).all())await notice.click()
 mkdirSync('test-results',{recursive:true});await cardModal.screenshot({path:'test-results/12-markdown-preview.png',animations:'disabled'})
 await cardModal.getByRole('button',{name:'编辑',exact:true}).click()
 assert.equal(await cardModal.locator('textarea').inputValue(),richMarkdown)
 await cardModal.locator('textarea').fill('## 改进后的方向\n\n**保存作者修改**')
 await cardModal.getByRole('button',{name:'预览',exact:true}).click()
 await cardModal.getByRole('heading',{name:'改进后的方向',exact:true}).waitFor()
 await cardModal.getByRole('button',{name:'编辑',exact:true}).click()
 assert.equal(await cardModal.locator('textarea').inputValue(),'## 改进后的方向\n\n**保存作者修改**')
 await cardModal.locator('textarea').fill('修改后的创作起点')
 await cardModal.getByRole('button',{name:'保存设定',exact:true}).click();await cardModal.waitFor({state:'detached'})
 await globals.getByRole('button',{name:/创作起点（作者意图）/}).click()
 assert.equal(await page.getByRole('dialog').locator('.markdown-content').textContent(),'修改后的创作起点')
 await page.getByRole('button',{name:'关闭弹窗',exact:true}).click()
 await plans.getByRole('button',{name:/第一单元章节设定/}).click()
 const chapterDialog=page.getByRole('dialog',{name:'第一单元章节设定'})
 await chapterDialog.getByRole('heading',{name:'第一章目标',exact:true}).waitFor()
 const chapterList=chapterDialog.getByRole('navigation',{name:'选择章节设定',exact:true})
 const chapterField=chapterDialog.getByRole('region',{name:'第1章 · 章节设定',exact:true})
 await chapterField.getByRole('button',{name:'编辑',exact:true}).click();await chapterField.locator('textarea').fill('## 修改后第一章目标\n保留作者改稿')
 await chapterList.getByRole('button',{name:'第2章 线索',exact:true}).click()
 await chapterDialog.getByRole('heading',{name:'第二章目标',exact:true}).waitFor()
 await chapterList.getByRole('button',{name:'第1章 初见',exact:true}).click();await chapterDialog.getByRole('heading',{name:'修改后第一章目标',exact:true}).waitFor()
 await page.keyboard.press('Escape');await chapterDialog.waitFor({state:'detached'})
 await page.getByLabel('当前卷',{exact:true}).click()
 await page.getByRole('option',{name:'第二卷',exact:true}).waitFor()
 const menu=page.locator('.dragon-select-menu'),box=await menu.boundingBox()
 assert.ok(box.x>=0&&box.y>=0&&box.y+box.height<=760)
 await page.screenshot({path:'test-results/13-themed-dropdown.png',animations:'disabled'})
 await page.keyboard.press('Escape')
 await page.getByTitle('切换亮暗主题').click()
 await page.getByLabel('当前卷',{exact:true}).click()
 const darkColors=await menu.evaluate(el=>({bg:getComputedStyle(el).backgroundColor,color:getComputedStyle(el).color}))
 assert.equal(darkColors.bg,'rgb(38, 34, 46)')
 await page.screenshot({path:'test-results/14-themed-dropdown-dark.png',animations:'disabled'})
 await page.keyboard.press('Home');await page.waitForFunction(()=>document.activeElement?.textContent==='第一卷');await page.keyboard.press('Enter')
 await plans.getByRole('heading',{name:'第1卷专属卷纲'}).waitFor()
 await page.getByRole('button',{name:'世界与记忆',exact:true}).click()
 await page.getByRole('button',{name:/^记忆 /}).click()
 await page.getByLabel('记忆单元',{exact:true}).click()
 await page.getByRole('option',{name:'第 133 单元',exact:true}).waitFor({state:'attached'});await page.keyboard.press('End');await page.waitForFunction(()=>document.activeElement?.textContent==='第 133 单元');await page.keyboard.press('Enter')
 await page.waitForFunction(()=>document.querySelector('[aria-label="记忆单元"]')?.getAttribute('data-value')==='133')
 await page.getByRole('button',{name:'角色档案',exact:true}).click()
 await page.locator('.character-card-main').filter({hasText:'守夜人'}).click()
 const characterDialog=page.getByRole('dialog',{name:'守夜人'})
 assert.equal(await characterDialog.getByRole('region',{name:'身份与职责',exact:true}).locator('strong').textContent(),'巡夜人')
 const aliases=characterDialog.getByRole('region',{name:'别名',exact:true})
 assert.equal(await aliases.locator('li').textContent(),'阿夜')
 await characterDialog.getByRole('button',{name:'编辑',exact:true}).click();assert.equal(await aliases.locator('textarea').inputValue(),'阿夜')
 await aliases.locator('textarea').fill('阿夜\n夜巡者');await characterDialog.getByRole('button',{name:'预览',exact:true}).click();assert.equal(await aliases.locator('li').count(),2)
 await characterDialog.getByRole('button',{name:'补充资料',exact:true}).click()
 await characterDialog.getByRole('heading',{name:'旧案背景',exact:true}).waitFor()
 await characterDialog.getByRole('button',{name:'关闭弹窗',exact:true}).click()
 await page.getByRole('button',{name:'放弃修改',exact:true}).click()
 await page.getByRole('button',{name:'故事大纲',exact:true}).click()
 await page.getByTitle('切换亮暗主题').click()
 await globals.scrollIntoViewIfNeeded();await page.screenshot({path:'test-results/11-outline-global-cards.png',animations:'disabled'})
 await page.evaluate(()=>{window.__creationTest.cards=window.__creationTest.cards.filter(c=>c.id!=='positioning')})
 await page.getByRole('button',{name:'角色档案',exact:true}).click();await page.getByRole('button',{name:'故事大纲',exact:true}).click()
 await globals.getByRole('button',{name:'前往 P0'}).click()
 await page.getByRole('heading',{name:'已保存的创作方向',exact:true}).waitFor()
 assert.deepEqual(errors,[])
 console.log('Markdown标题/列表/表格/引用/代码渲染、原文编辑不丢失、HTML不执行、全局菜单亮暗主题/键盘/长列表/弹窗内Escape，以及建书生成/润色、保留书名与篇幅、失败保留输入、关闭取消、正式建书、10卡分组、切卷、编辑和缺卡导航通过。')
}
