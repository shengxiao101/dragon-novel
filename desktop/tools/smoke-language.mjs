import {chromium} from 'playwright'
import {preview} from 'vite'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'

const mobile=process.argv.includes('--android')
const server=await preview({configFile:false,root:resolve(mobile?(process.env.DRAGON_MOBILE_ROOT || '../android'):'.'),preview:{host:'127.0.0.1',port:0}})
let browser
try {
  browser=await chromium.launch({headless:true,...process.env.DRAGON_BROWSER?{executablePath:process.env.DRAGON_BROWSER}:{}})
  const page=await browser.newPage({locale:'zh-CN',viewport:mobile?{width:360,height:780}:{width:1100,height:690}})
  const errors=[]
  page.on('pageerror',error=>{errors.push(error.message); console.error(error.message)})
  page.setDefaultTimeout(6500)
  if(!mobile) await page.addInitScript(()=>{
    window.dragon={desktop:true,openRepo:repo=>{window.opened=repo},installUpdate:update=>{window.installed=update.version;return '已取消更新'},window:()=>{},onEvent:()=>()=>{},call:async method=>{
      if(method==='library.list') return {works:[]}
      if(method==='settings.read') return {providers:[],profiles:[],defaults:{},generalGenerationRuleEntries:['龙娘代写']}
      return {}
    }}
  })
  const shot=async name=>{if(process.env.DRAGON_SHOTS) await page.screenshot({path:resolve(process.env.DRAGON_SHOTS,(mobile?'android':'desktop')+'-'+name+'.png')})}
  let checks=0
  await page.route('https://api.github.com/**',route=>{checks++;return route.fulfill({json:{tag_name:'v9.0.0',assets:[{state:'uploaded',size:12345,digest:'sha256:'+'1'.repeat(64),name:mobile?'DragonNovel-Android-1.0.0.apk':'DragonNovel-Setup-1.0.0-x64.exe'}]}})})
  await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
  const brand=page.locator(mobile?'.top-title strong':'.brand > span')
  await brand.waitFor()
  assert.ok((await brand.textContent()).startsWith('龙娘代写'))
  await page.getByRole('button',{name:'设置',exact:true}).first().click()
  const choice=page.locator('.language-choice')
  const basic=page.getByRole('button',{name:'基础设置',exact:true})
  assert.equal(await basic.getAttribute(mobile?'aria-pressed':'class'),mobile?'true':'active')
  await choice.waitFor()
  await shot('basic')
  await page.getByRole('button',{name:'深色',exact:true}).click()
  assert.equal(await page.locator('#release-source').count(),0)
  if(!mobile){
    await page.locator('.repo-row button').click()
    assert.equal(await page.evaluate(()=>window.opened),'shengxiao101/dragon-novel')
    await page.evaluate(()=>{window.opened=''})
  }
  await page.getByRole('button',{name:'检查更新',exact:true}).click()
  const auto=page.getByRole('button',{name:'自动更新',exact:true})
  await auto.waitFor()
  await auto.scrollIntoViewIfNeeded()
  await shot('update')
  if(!mobile){
    await page.locator('.star-note div button').click()
    assert.ok(await page.evaluate(()=>window.opened))
  }
  await page.locator('.star-note>button').click()
  await page.locator('.star-note').waitFor({state:'detached'})
  if(!mobile){
    await auto.click()
    await page.waitForFunction(()=>window.installed==='1.0.0')
  }
  await page.getByRole('button',{name:'浅色',exact:true}).click()
  if(!mobile){
    await page.getByRole('button',{name:'通用规则',exact:true}).click()
    await page.locator('.settings-content textarea:visible').first().fill('龙娘代写 · 我的书架')
  }
  await basic.click()
  for(const [language,title] of [['zh-TW','龍娘代寫'],['en','Dragon Novel']]){
    const name=language==='en'?'English':'繁體中文'
    if(mobile)await choice.getByText(name,{exact:true}).click()
    else {
      await choice.locator('.dragon-select').click()
      await page.locator('.dragon-select-option').first().waitFor()
      if(language==='zh-TW') {
        await page.locator('.dragon-select-menu').evaluate(el=>Promise.all(el.getAnimations().map(a=>a.finished)))
        await shot('menu')
      }
      await page.locator('.dragon-select-option').getByText(name,{exact:true}).click()
    }
    await page.waitForFunction(expected=>document.title===expected,title)
    assert.equal(await page.locator('html').getAttribute('lang'),language)
    assert.ok((await brand.textContent()).startsWith(title))
    if(!mobile)assert.equal(await page.locator('#general-rule-content').inputValue(),'龙娘代写 · 我的书架')
  }
  if(process.env.DRAGON_SHOTS)await page.screenshot({path:resolve(process.env.DRAGON_SHOTS,(mobile?'android':'desktop')+'-settings.png')})
  checks=0
  await page.reload()
  await brand.waitFor()
  assert.equal(await page.title(),'Dragon Novel')
  const notification=page.locator('.dragon-update-notice')
  await notification.waitFor()
  assert.equal(checks,1)
  const rect=await notification.boundingBox(), size=page.viewportSize()
  assert.ok(size.width-rect.width-rect.x<30 && size.height-rect.y-rect.height<120)
  await shot('notice')
  await notification.getByText('View update',{exact:false}).click()
  await page.getByRole('button',{name:'Update now',exact:true}).waitFor()
  await page.getByRole('switch',{name:'Check at startup'}).click()
  await page.reload()
  await brand.waitFor()
  await page.getByRole('button',{name:'New story',exact:true}).first().waitFor()
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  if(process.env.DRAGON_SHOTS)await page.screenshot({path:resolve(process.env.DRAGON_SHOTS,(mobile?'android':'desktop')+'-home.png')})
  await page.getByRole('button',{name:'New story',exact:true}).first().click()
  await page.getByText('Book title',{exact:true}).first().waitFor()
  if(mobile)await page.getByRole('button',{name:'Urban',exact:true}).click()
  assert.equal(await page.locator(mobile?'.new-story':'.modal').first().innerText().then(s=>/[一-龥]/.test(s)),false)
  if(process.env.DRAGON_SHOTS)await page.screenshot({path:resolve(process.env.DRAGON_SHOTS,(mobile?'android':'desktop')+'-new.png')})
  assert.equal(checks,1)
  assert.deepEqual(errors,[])
  for(const [locale,language] of [['ja-JP','en'],['zh-HK','zh-TW']]){
    const fresh=await browser.newPage({locale})
    await fresh.route('https://api.github.com/**',r=>r.abort())
    if(!mobile) await fresh.addInitScript(()=>{window.dragon={desktop:true,window:()=>{},onEvent:()=>()=>{},call:async()=>({works:[]})}})
    await fresh.goto(page.url())
    await fresh.locator(mobile?'.top-title strong':'.brand > span').waitFor({timeout:6000})
    assert.equal(await fresh.locator('html').getAttribute('lang'),language)
    await fresh.close()
  }
  if (mobile) {
    const fresh=await browser.newPage({locale:'zh-CN',viewport:{width:360,height:780}})
    fresh.setDefaultTimeout(7000)
    await fresh.route('https://api.github.com/**',route=>route.fulfill({json:{tag_name:'v9.0.0',assets:[{state:'uploaded',size:12345,digest:'sha256:'+'1'.repeat(64),name:'DragonNovel-Android-9.0.0.apk'}]}}))
    await fresh.addInitScript(()=>{
      window.androidBridge={}
      window.Capacitor={
        PluginHeaders:[{name:'DragonBridge',methods:['execute','installUpdate','setAppLanguage','takeCreationLink','addListener','removeListener'].map(name=>({name,rtype:name==='addListener'?'callback':'promise'}))}],
        nativeCallback:()=>Promise.resolve('listener'),
        nativePromise:async(_p,method,args={})=>{
          if(method==='installUpdate')return new Promise(resolve=>{window.finishUpdate=()=>resolve({message:'已取消更新'})})
          if(method==='execute'){
            const command=args.envelope?.method
            if(command==='library.list')return {works:[]}
            if(command==='settings.read')return {profiles:[],defaults:{}}
            if(command==='diagnostics.read')return {activeTasks:0}
          }
          return {}
        }
      }
      localStorage.setItem('dragon.release.repo','owner/project')
    })
    await fresh.goto(page.url())
    await fresh.locator('.dragon-update-notice button').first().click()
    await fresh.getByRole('button',{name:'自动更新'}).click()
    await fresh.waitForFunction(()=>!!window.finishUpdate)
    const settingsDialog=fresh.getByRole('dialog',{name:'设置'})
    await fresh.evaluate(()=>window.dispatchEvent(new Event('dragonBack')))
    await fresh.waitForFunction(()=>!!document.querySelector('.sheet header button:disabled'))
    assert(await settingsDialog.isVisible())
    await fresh.evaluate(()=>window.finishUpdate())
    await fresh.waitForFunction(()=>!!document.querySelector('.sheet header button:enabled'))
    await fresh.evaluate(()=>window.dispatchEvent(new Event('dragonBack')))
    await settingsDialog.waitFor({state:'hidden'})
    await fresh.close()
    console.log('Android back during and after update OK')
  }
  console.log(mobile?'Android preview':'Desktop preview','language switching and persistence OK')
} finally {
  await browser?.close()
  await new Promise(done=>server.httpServer.close(done))
}
