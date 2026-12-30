// Exercise the packaged preload, renderer, SQLite worker and persistence, offline.
import { _electron as electron } from 'playwright'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import assert from 'node:assert/strict'

const linux = process.platform === 'linux'
const executablePath = resolve(process.argv[2] || (linux
  ? 'artifacts/linux-unpacked/dragon-novel'
  : 'artifacts/win-unpacked/龙娘代写.exe'))
const home = mkdtempSync(join(tmpdir(), 'dragon-smoke-'))
const env = {...process.env, DRAGON_DATA_HOME:join(home,'作品 库'), DRAGON_SMOKE:'1'}
delete env.DRAGON_DEV_URL
delete env.ELECTRON_RUN_AS_NODE

async function waitForNativeTitle(application, expected, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  let actual = ''
  while (Date.now() < deadline) {
    actual = await application.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].getTitle())
    if (actual === expected) return
    await new Promise(resolve => setTimeout(resolve, 50))
  }
  assert.equal(actual, expected)
}

async function launch(run) {
  const application = await electron.launch({
    executablePath, env, chromiumSandbox:true, timeout:45000,
    args:[`--user-data-dir=${join(home,'profile')}`]
  })
  try {
    const page = await application.firstWindow()
    await page.getByRole('heading',{name:/故事的下一页|故事的下一頁|The next page/}).waitFor()
    assert.equal(await application.evaluate(({app})=>app.isPackaged),true)
    assert.equal(await application.evaluate(()=>process.platform),process.platform)
    if (linux) assert.equal(await application.evaluate(({app})=>app.commandLine.hasSwitch('no-sandbox')),false)
    await page.waitForFunction(()=>['龙娘代写','龍娘代寫','Dragon Novel'].includes(document.title))
    await waitForNativeTitle(application, await page.title())
    await page.locator('.top-actions .icon-button').last().click()
    await page.locator('.settings-tabs button.active').filter({hasText:/^(基础设置|基礎設定|General)$/}).waitFor()
    const choice=page.locator('.language-choice .dragon-select')
    assert.equal(await page.evaluate(()=>window.dragon.updateKind),linux?'archive':'setup')
    assert.ok(await page.evaluate(()=>window.dragon.systemLocale))
    for (const [language,title] of [['zh-CN','龙娘代写'],['zh-TW','龍娘代寫'],['en','Dragon Novel']]) {
      await choice.click()
      await page.locator('.dragon-select-option').nth(['zh-CN','zh-TW','en'].indexOf(language)).click()
      await page.locator('.dragon-select-menu').waitFor({state:'detached'})
      await page.waitForFunction(expected=>document.title===expected,title)
      await waitForNativeTitle(application, title)
    }
    await page.keyboard.press('Escape')
    await choice.waitFor({state:'detached'})
    return await run(page)
  } finally {
    await application.close()
  }
}

try {
  const input = await launch(page=>page.evaluate(async()=>{
    const invoke = async (method, payload) => {
      try { return await window.dragon.call(method, payload) }
      catch (err) { throw new Error(`${method} failed: ${err instanceof Error ? err.message : JSON.stringify(err)}`) }
    }
    const work = await invoke('library.create',{title:'桌面验证 · 春雨',chapterCount:15})
    const input = {projectId:work.id,volume:'volume-01',number:1}
    await invoke('chapter.save',{...input,text:'第一章　雨后。',expectedVersion:null})
    return input
  }))
  const saved = await launch(page=>page.evaluate(async input=>{
    try { return await window.dragon.call('chapter.read',input) }
    catch (err) { throw new Error(`chapter.read failed: ${err instanceof Error ? err.message : JSON.stringify(err)}`) }
  },input))
  assert.equal(saved.text,'第一章　雨后。')
  console.log(process.platform,'packaged desktop startup and chapter persistence OK')
} catch (error) {
  const summary = String(error?.stack || error?.message || error).replace(/\r?\n/g, ' | ')
  console.error('::error::smoke-packaged failed: ' + summary.slice(0, 1000))
  throw error
} finally {
  rmSync(home,{recursive:true,force:true,maxRetries:5,retryDelay:250})
}
