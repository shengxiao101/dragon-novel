import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {createDesktopService} from '../packages/workflow-runtime/service.mjs'
import {seedTwenty} from '../tests/helpers/seed-prose.mjs'
const home=mkdtempSync(join(tmpdir(),'dragon-preparation-ui-')),service=await createDesktopService({home})
const work=await service.call('library.create',{title:'第二卷准备验收',volumeCount:2,chapterCount:30})
seedTwenty({root:service.rootOf(work.id)},{through:30})
const overview=await service.call('workspace.read',{projectId:work.id,query:{volume:'volume-02'}})
assert.equal(overview.workflowGate.unlocked,true);await service.close()
const env={...process.env,DRAGON_DATA_HOME:home,DRAGON_SMOKE:'1'};delete env.ELECTRON_RUN_AS_NODE;delete env.DRAGON_DEV_URL
const packaged=process.argv.includes('--packaged'),args=[`--user-data-dir=${join(home,'profile')}`]
const app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
try{
 const page=await app.firstWindow(),errors=[];page.on('pageerror',error=>errors.push(error.message))
 await page.locator('.book-card').filter({hasText:'第二卷准备验收'}).click()
 const stepper=page.locator('.phase-stepper'),ids=()=>stepper.locator('small').allTextContents()
 await stepper.waitFor()
 assert.deepEqual(await ids(),['P0','P1','P2','P3','P4','P5','P6'])
 await page.getByLabel('当前卷',{exact:true}).click();await page.getByRole('option',{name:'第2卷',exact:true}).click()
 await page.waitForFunction(()=>!document.querySelector('.generation-controls .button.primary')?.disabled)
 assert.deepEqual(await ids(),['P2','P3','P4','P5','P6'])
 assert.equal(await stepper.locator('[aria-current=step] small').textContent(),'P2')
 assert.ok(await stepper.getByRole('button',{name:/P4$/}).isDisabled())
 assert.equal(await stepper.locator('button').first().locator('span').textContent(),'01')
 await page.getByLabel('当前卷',{exact:true}).click();await page.getByRole('option',{name:'第1卷',exact:true}).click()
 assert.equal(await stepper.locator('[aria-current=step] small').textContent(),'P0');assert.equal((await ids()).length,7)
 assert.deepEqual(errors,[])
 console.log(`第二卷${packaged?'打包程序':'源码桌面'}通过：真实作品首卷已完成，第二卷解锁后只显示P2—P6并默认P2，后续阶段遵守门禁，切回首卷恢复P0。`)
}finally{await app.close();rmSync(home,{recursive:true,force:true})}
