import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {createWorkflowStore,createWorkflowSqliteRepository} from '../packages/project-store/index.mjs'
const home=mkdtempSync(join(tmpdir(),'dragon-card-menu-ui-')),service=await createDesktopService({home})
const work=await service.call('library.create',{title:'右键菜单验收',chapterCount:30}),projectId=work.id,root=service.rootOf(work.id),store=createWorkflowStore(root)
const world=store.saveCard({type:'world',title:'霜月大陆',content:'大陆设定。'}),character=store.saveCard({type:'character',volume:'volume-01',title:'旅人',content:'人物经历。'})
await service.call('presets.import',{projectId,name:'风格预设.json',text:'{"prompts":[]}'})
await service.call('worldbooks.import',{projectId,name:'外部世界.json',text:'{"entries":{"0":{"uid":0,"content":"世界词条","key":["世界"]}}}'})
const repository=createWorkflowSqliteRepository(root),state=repository.read();state.jobs.push({id:'ui-candidate',kind:'preparation',phase:'P0',volume:'volume-01',state:'completed',chapters:[{number:1,text:'保留原回复',version:'original'}],candidates:{cards:[{type:'direction',scope:'global',title:'未采纳想法',content:'这个想法尚未采纳。'},{type:'direction',scope:'global',title:'第二个想法',content:'不要改动。'}],plots:[]}});repository.write({...state,revision:state.revision+1});repository.close();await service.close()
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
const packaged=process.argv.includes('--packaged'),args=[`--user-data-dir=${join(home,'profile')}`]
let app
try{
 app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
 const page=await app.firstWindow(),errors=[];page.setDefaultTimeout(12000);page.on('pageerror',error=>errors.push(error.message))
 const menu=page.getByRole('menu'),confirm=page.getByRole('dialog',{name:'确认删除',exact:true})
 const openMenu=async(card)=>{await card.click({button:'right'});await menu.waitFor();assert.deepEqual(await menu.getByRole('menuitem').allTextContents(),await card.locator('[data-card-copy]').count()?['编辑','复制','删除']:['编辑','删除']);assert.equal(await menu.evaluate(node=>{const b=node.getBoundingClientRect();return b.left>=0&&b.right<=innerWidth&&b.top>=0&&b.bottom<=innerHeight}),true)}
 const remove=async(card)=>{await openMenu(card);await menu.getByRole('menuitem',{name:'删除',exact:true}).click();await confirm.waitFor();await confirm.getByRole('button',{name:'确认删除',exact:true}).click();await confirm.waitFor({state:'hidden'})}
 console.log('menu: bookshelf');const book=page.locator('.book-card').filter({hasText:'右键菜单验收'});await openMenu(book);await page.keyboard.press('Escape');await menu.waitFor({state:'hidden'})
 await book.evaluate(node=>node.dispatchEvent(new MouseEvent('contextmenu',{bubbles:true,clientX:innerWidth-2,clientY:innerHeight-2})));await menu.waitFor();assert.equal(await menu.evaluate(node=>{const b=node.getBoundingClientRect();return b.right<=innerWidth-7&&b.bottom<=innerHeight-7}),true);await page.getByRole('heading',{name:/故事的下一页/}).click();await menu.waitFor({state:'hidden'});
 await book.getByRole('button',{name:/打开 右键菜单验收/}).focus();await page.keyboard.press('Shift+F10');await menu.waitFor();await page.keyboard.press('ArrowDown');assert.equal(await menu.getByRole('menuitem',{name:'删除',exact:true}).evaluate(node=>node===document.activeElement),true);await page.keyboard.press('Escape')
 await openMenu(book);await menu.getByRole('menuitem',{name:'编辑',exact:true}).click();const editWork=page.getByRole('dialog',{name:'编辑作品信息',exact:true});await editWork.waitFor();await editWork.getByRole('button',{name:'取消',exact:true}).click()
 console.log('menu: candidates');await book.click();await page.locator('.candidate').first().waitFor()
 await openMenu(page.locator('.candidate').first());await menu.getByRole('menuitem',{name:'编辑',exact:true}).click();const editCandidate=page.getByRole('dialog',{name:'未采纳想法',exact:true});await editCandidate.waitFor();await editCandidate.getByRole('button',{name:'取消',exact:true}).click()
 await remove(page.locator('.candidate').first());assert.equal(await page.locator('.candidate').count(),1)
 console.log('menu: presets');await page.getByRole('button',{name:'预设工坊',exact:true}).click();const preset=page.locator('.preset-card');await openMenu(preset);await menu.getByRole('menuitem',{name:'编辑',exact:true}).click();const editPreset=page.getByRole('dialog',{name:'编辑预设',exact:true});await editPreset.waitFor();await editPreset.getByRole('button',{name:'取消',exact:true}).click()
 await openMenu(preset);await menu.getByRole('menuitem',{name:'删除',exact:true}).click();await confirm.getByRole('button',{name:'取消',exact:true}).click();assert.equal(await preset.count(),1)
 await remove(preset);assert.equal(await preset.count(),0);assert.equal((await page.evaluate(projectId=>window.dragon.call('presets.list',{projectId}),projectId)).bindings.project,'')
 console.log('menu: worldbooks');await page.getByRole('button',{name:'世界与记忆',exact:true}).click();await page.getByRole('button',{name:/^外部世界书/}).click();const external=page.locator('.worldbook-card');await openMenu(external);await menu.getByRole('menuitem',{name:'编辑',exact:true}).click();const editWorld=page.getByRole('dialog',{name:'编辑世界书',exact:true});await editWorld.waitFor();await editWorld.getByRole('button',{name:'取消',exact:true}).click();await remove(external);assert.equal(await external.count(),0)
 await page.getByRole('button',{name:/^设定/}).click();await remove(page.locator(`[data-card-id="${world.id}"]`));assert.equal(await page.locator(`[data-card-id="${world.id}"]`).count(),0)
 console.log('menu: characters');await page.getByRole('button',{name:'角色档案',exact:true}).click();await remove(page.locator(`[data-card-id="${character.id}"]`));assert.equal(await page.locator('.character-portrait-card').count(),0)
 console.log('menu: outline');await page.getByRole('button',{name:'故事大纲',exact:true}).click();const origin=page.locator('[data-card-kind="formal"]').filter({hasText:'创作起点'});await openMenu(origin);await menu.getByRole('menuitem',{name:'编辑',exact:true}).click();const editOrigin=page.getByRole('dialog',{name:/创作起点/});await editOrigin.waitFor();await editOrigin.getByRole('button',{name:'取消',exact:true}).click();await remove(origin)
 console.log('menu: delete work');await page.getByRole('button',{name:'我的书架',exact:true}).click();await remove(book);assert.equal(await page.locator('.book-card').count(),0);assert.equal((await page.evaluate(()=>window.dragon.call('library.list',{}))).works.length,0)
 assert.deepEqual(errors,[]);console.log(JSON.stringify({packaged,contextMenu:true,keyboard:true,cancel:true,candidate:true,preset:true,worldbook:true,formal:true,character:true,origin:true,book:true}))
}catch(error){console.error(error);throw error}finally{console.log('menu: closing');await app?.close();console.log('menu: closed');rmSync(home,{recursive:true,force:true})}
