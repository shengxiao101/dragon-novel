import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,mkdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {seedTwenty} from '../tests/helpers/seed-prose.mjs'
const home=mkdtempSync(join(tmpdir(),'dragon-world-ui-')),packaged=process.argv.includes('--packaged')
const env={...process.env,DRAGON_DATA_HOME:join(home,'library'),DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
const args=[`--user-data-dir=${join(home,'profile')}`]
let app
try{
  const fixture=await createDesktopService({home:env.DRAGON_DATA_HOME})
  let projectId
  try {
    const work=await fixture.call('library.create',{title:'世界书弹窗验收',chapterCount:30})
    projectId=work.id
    const {store}=seedTwenty({root:fixture.rootOf(work.id)})
    store.saveCard({id:'test-world',type:'world',title:'独立世界设定',content:'灯塔位于港口。'})
  } finally {await fixture.close()}
  app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
  const page=await app.firstWindow(),errors=[];page.setDefaultTimeout(10000);page.on('pageerror',error=>errors.push(error.message))
  await page.getByRole('heading',{name:/故事的下一页/}).waitFor()
  const ids=await page.evaluate(async projectId=>{
    const api=window.dragon,work={id:projectId}
    const entries=Object.fromEntries(Array.from({length:96},(_,uid)=>[uid,{uid,comment:uid===0?'城堡':`世界词条 ${uid}`,key:[`触发 ${uid}`],content:uid===0?'城堡旧正文 {{user}}':`保留原文 ${uid}`,disable:uid>0,constant:false,selective:true,probability:100,position:0,order:100,extensions:{keep:`扩展 ${uid}`}}]))
    const world=await api.call('worldbooks.import',{projectId:work.id,name:'外部世界书.json',text:JSON.stringify({name:'故事世界',custom:{keep:true},entries})})
    const character=await api.call('worldbooks.import',{projectId:work.id,name:'角色世界书.json',bind:false,text:JSON.stringify({name:'角色世界',description:'保留书级描述',scan_depth:3,token_budget:4096,recursive_scanning:false,entries:[{id:9,comment:'人物设定',keys:['旧词'],enabled:true,content:'人物原文',position:'before_char',extensions:{keep:'保留扩展'}}]})})
    return {projectId:work.id,bookId:world.id,characterId:character.id}
  },projectId)
  await page.reload()
  await page.locator('.book-card').filter({hasText:'世界书弹窗验收'}).click()
  await page.getByRole('button',{name:'世界与记忆',exact:true}).click()
  const settingsTab=page.getByRole('button',{name:/^设定\s+1$/})
  const memoryTab=page.getByRole('button',{name:/^记忆\s+1$/})
  const booksTab=page.getByRole('button',{name:/^外部世界书\s+2$/})
  await settingsTab.waitFor()
  const worldCard=page.locator('[data-card-id="test-world"]')
  const memoryCard=page.locator('[data-card-id="memory-1"]')
  const memoryToolbar=page.locator('.memory-toolbar')
  await worldCard.waitFor()
  assert.equal(await memoryCard.count(),0)
  assert.equal(await memoryToolbar.count(),0)
  await memoryTab.click()
  await memoryCard.waitFor()
  assert.equal(await worldCard.count(),0)
  assert.equal(await memoryToolbar.count(),1)
  await booksTab.click()
  assert.equal(await memoryCard.count(),0)
  assert.equal(await memoryToolbar.count(),0)
  const card=page.locator('.worldbook-card').filter({hasText:'外部世界书.json'}),dialog=page.getByRole('dialog',{name:'编辑世界书',exact:true})
  await card.getByRole('button',{name:'已绑定 · 取消',exact:true}).click();await card.getByRole('button',{name:'绑定作品',exact:true}).waitFor();assert.equal(await dialog.count(),0)
  await card.getByRole('button',{name:'绑定作品',exact:true}).click();await card.getByRole('button',{name:'已绑定 · 取消',exact:true}).waitFor()
  const open=()=>page.getByRole('button',{name:'编辑世界书 外部世界书.json',exact:true}).click()
  await page.getByRole('button',{name:'编辑世界书 外部世界书.json',exact:true}).focus();await page.keyboard.press('Enter');await dialog.waitFor()
  for(const [width,height] of [[1000,600],[1200,760]]){
    await app.evaluate(({BrowserWindow},size)=>BrowserWindow.getAllWindows()[0].setSize(...size),[width,height])
    await page.waitForFunction(([width,height])=>Math.abs(innerWidth-width)<8&&Math.abs(innerHeight-height)<8,[width,height])
    await page.waitForFunction(()=>['.worldbook-editor .preset-editor-fields','.worldbook-editor .preset-editor-body','.worldbook-entry-layout','.worldbook-entry-detail'].every(selector=>{const node=document.querySelector(selector);return node&&node.clientHeight>0&&node.scrollHeight<=node.clientHeight+1&&node.scrollWidth<=node.clientWidth+1}))
    assert.equal(await dialog.getByRole('button',{name:'保存世界书',exact:true}).evaluate(node=>node.getBoundingClientRect().bottom<=innerHeight),true)
    const geometry=await dialog.evaluate(root=>({height:innerHeight,content:root.querySelector('[aria-label="世界书词条正文"]').clientHeight,sections:Array.from(root.querySelectorAll('.worldbook-entry-detail>*')).map(node=>({class:node.className,height:node.getBoundingClientRect().height})),body:root.querySelector('.preset-editor-body').clientHeight,header:root.querySelector('header').getBoundingClientRect().height,summary:root.querySelector('.preset-editor-heading').getBoundingClientRect().height}))
    assert.ok(geometry.content>=50,JSON.stringify(geometry))
  }
  await dialog.getByLabel('世界书词条正文',{exact:true}).fill('长世界设定。'.repeat(3000)+'可以读取末尾')
  assert.equal(await dialog.getByLabel('世界书词条正文',{exact:true}).evaluate(node=>{node.scrollTop=node.scrollHeight;return node.scrollTop>0&&node.value.endsWith('可以读取末尾')}),true)
  await dialog.getByLabel('搜索世界书词条',{exact:true}).fill('城堡')
  await dialog.getByLabel('世界书词条名称',{exact:true}).fill('霜月塔')
  await dialog.getByLabel('世界书词条名称',{exact:true}).pressSequentially('主城')
  assert.equal(await dialog.getByLabel('世界书词条名称',{exact:true}).inputValue(),'霜月塔主城')
  await dialog.getByLabel('主要关键词',{exact:true}).fill('新关键词');await dialog.getByLabel('主要关键词',{exact:true}).press('End');await dialog.getByLabel('主要关键词',{exact:true}).press('Enter');await dialog.getByLabel('主要关键词',{exact:true}).pressSequentially('/Port, City/i')
  assert.equal(await dialog.getByLabel('主要关键词',{exact:true}).inputValue(),'新关键词\n/Port, City/i')
  await dialog.getByLabel('辅助关键词',{exact:true}).fill('第二触发')
  await dialog.getByLabel('世界书词条正文',{exact:true}).fill('更新后的城堡世界 {{user}}')
  await dialog.getByLabel('搜索世界书词条',{exact:true}).fill('')
  const choose=async(label,text)=>{await dialog.getByLabel(label,{exact:true}).click();await page.getByRole('option',{name:text,exact:true}).click()}
  await choose('世界书触发方式','常驻词条')
  await dialog.getByRole('button',{name:'激活设置',exact:true}).click();await choose('世界书插入位置','指定消息深度');await dialog.getByLabel('消息深度',{exact:true}).fill('6');await dialog.getByLabel('激活概率（%）',{exact:true}).fill('75');await choose('区分大小写','开启')
  await dialog.getByRole('button',{name:'词条内容',exact:true}).click()
  await page.waitForFunction(()=>Array.from(document.querySelectorAll('.worldbook-editor .tab-buttons button')).some(node=>node.textContent==='词条内容'&&node.classList.contains('active')))
  await page.evaluate(()=>Promise.all(document.getAnimations().filter(animation=>Number.isFinite(animation.effect?.getTiming().iterations)).map(animation=>animation.finished.catch(()=>{}))))
  if(!packaged){mkdirSync('test-results',{recursive:true});await page.screenshot({path:'test-results/worldbook-editor.png',timeout:8000})}
  await dialog.getByRole('button',{name:'保存世界书',exact:true}).click();await dialog.waitFor({state:'hidden'})
  const saved=await page.evaluate(ids=>window.dragon.call('worldbooks.read',ids),ids)
  assert.equal(saved.revision,2);assert.equal(saved.entries.length,96);assert.equal(saved.entries[0].comment,'霜月塔主城');assert.equal(saved.entries[0].content,'更新后的城堡世界 {{user}}');assert.deepEqual(saved.entries[0].key,['新关键词','/Port, City/i']);assert.deepEqual(saved.entries[0].keysecondary,['第二触发']);assert.equal(saved.entries[0].constant,true);assert.equal(saved.entries[0].depth,6);assert.equal(saved.entries[0].probability,75);assert.equal(saved.entries[0].caseSensitive,true);assert.equal(saved.entries[95].content,'保留原文 95');assert.equal(JSON.parse(saved.rawOriginal).custom.keep,true)
  await open();assert.equal(await dialog.getByLabel('世界书词条正文',{exact:true}).inputValue(),'更新后的城堡世界 {{user}}')
  await dialog.getByRole('button',{name:'完整 JSON',exact:true}).click();await dialog.getByLabel('世界书 JSON',{exact:true}).fill('{bad');await dialog.getByRole('button',{name:'保存世界书',exact:true}).click();await page.locator('.error-card').waitFor();assert.equal(await dialog.getByLabel('世界书 JSON',{exact:true}).inputValue(),'{bad');assert.equal((await page.evaluate(ids=>window.dragon.call('worldbooks.edit-read',ids),ids)).revision,2)
  await page.getByRole('button',{name:'关闭报错',exact:true}).click();await dialog.getByRole('button',{name:'取消',exact:true}).click()
  await page.getByRole('button',{name:'放弃修改',exact:true}).click()
  await page.getByRole('button',{name:'编辑世界书 角色世界书.json',exact:true}).click();await dialog.getByLabel('主要关键词',{exact:true}).fill('角色新词');await dialog.getByRole('button',{name:'激活设置',exact:true}).click();await choose('世界书插入位置','指定消息深度');await dialog.getByLabel('消息深度',{exact:true}).fill('5');await dialog.getByRole('button',{name:'保存世界书',exact:true}).click();await dialog.waitFor({state:'hidden'})
  const character=await page.evaluate(ids=>window.dragon.call('worldbooks.read',{projectId:ids.projectId,bookId:ids.characterId}),ids);assert.deepEqual(character.entries[0].key,['角色新词']);assert.equal(character.entries[0].position,4);assert.equal(character.entries[0].depth,5);assert.equal(JSON.parse(character.rawOriginal).entries[0].extensions.keep,'保留扩展')
  await page.getByRole('button',{name:'角色档案',exact:true}).click();assert.equal(await page.locator('.worldbook-card').count(),0)
  assert.deepEqual(errors,[])
  console.log(JSON.stringify({packaged,entries:96,cardClick:true,keyboard:true,binding:true,searchRename:true,multilineKeys:true,settings:true,saveReload:true,invalidPreserved:true,characterBook:true,layout:true}))
}finally{await app?.close();rmSync(home,{recursive:true,force:true})}
