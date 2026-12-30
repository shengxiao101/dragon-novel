import {_electron as electron} from 'playwright'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve,dirname} from 'node:path'

const home=mkdtempSync(join(tmpdir(),'dragon-settings-drafts-'))
const env={...process.env,DRAGON_DATA_HOME:join(home,'library'),DRAGON_SMOKE:'1'}
delete env.ELECTRON_RUN_AS_NODE
delete env.DRAGON_DEV_URL
const packaged=process.argv.includes('--packaged'),args=[`--user-data-dir=${join(home,'profile')}`]
let app
try{
  app=await electron.launch({...packaged?{executablePath:resolve('artifacts/win-unpacked/龙娘代写.exe'),args}:{args:['.',...args]},env,timeout:45000})
  const page=await app.firstWindow(),errors=[]
  page.setDefaultTimeout(20000)
  page.on('pageerror',e=>errors.push(e.message))
  const dialog=page.getByRole('dialog',{name:'设置',exact:true})
  const confirm=page.getByRole('alertdialog',{name:'放弃未保存的修改？'})
  const open=()=>page.getByRole('button',{name:'设置',exact:true}).click()
  const click=name=>dialog.getByRole('button',{name,exact:true}).first().click()
  const discard=async()=>{
    await confirm.getByRole('button',{name:'放弃修改'}).click()
    await dialog.waitFor({state:'hidden'})
  }
  await page.getByRole('heading',{name:/故事的下一页/}).waitFor()
  await open()
  await click('通用规则')
  await dialog.locator('#general-rule-content').fill('测试规则')
  await click('模型连接')
  await page.keyboard.press('Escape')
  await confirm.getByRole('button',{name:'继续编辑'}).click()
  await click('通用规则')
  assert.equal(await dialog.locator('#general-rule-content').inputValue(),'测试规则')
  await click('保存通用规则')
  await page.waitForFunction(async()=>(await window.dragon.call('settings.read')).generalGenerationRules==='测试规则')
  await click('关闭弹窗')
  await dialog.waitFor({state:'hidden'})
  await open()
  await click('模型连接')
  await click('添加供应商')
  await click('关闭弹窗')
  await discard()
  await open()
  await click('ComfyUI 立绘')
  await dialog.getByPlaceholder('http://127.0.0.1:8188').fill('http://127.0.0.1:8888')
  await click('模型连接')
  await click('关闭弹窗')
  await discard()
  await open()
  await click('模型连接')
  await click('添加供应商')
  const name=dialog.getByLabel('供应商名称',{exact:true})
  await name.fill('临时供应商')
  await dialog.getByLabel('API 地址',{exact:true}).fill('http://127.0.0.1:12345/v1')
  await click('保存供应商')
  await page.waitForFunction(async()=>(await window.dragon.call('settings.read')).providers.some(p=>p.name==='临时供应商'))
  await name.fill('修改后的名称')
  await click('关闭弹窗')
  await confirm.getByRole('button',{name:'继续编辑'}).click()
  await name.fill('临时供应商')
  assert.equal(await dialog.getByRole('button',{name:'放弃修改',exact:true}).isDisabled(),true,'恢复原值后不应标成未保存')
  await click('关闭弹窗')
  await dialog.waitFor({state:'hidden'})
  assert.deepEqual(errors,[])
  console.log('设置弹窗通过：跨页签保护、继续编辑、保存后直接关闭、放弃供应商与 ComfyUI 草稿')
}finally{
  await app?.close()
  assert.equal(dirname(realpathSync(home)),realpathSync(tmpdir()))
  rmSync(home,{recursive:true,force:true,maxRetries:3})
}
