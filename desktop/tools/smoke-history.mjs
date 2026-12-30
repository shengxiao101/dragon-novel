import {chromium} from 'playwright'
import {preview} from 'vite'
import {resolve} from 'node:path'
import assert from 'node:assert/strict'

const server=await preview({configFile:false,preview:{host:'127.0.0.1',port:0}})
let browser
try {
  browser=await chromium.launch({headless:true,...process.env.DRAGON_BROWSER?{executablePath:process.env.DRAGON_BROWSER}:{}})
  const page=await browser.newPage({locale:'zh-CN',viewport:{width:1180,height:720}})
  const errors=[]
  page.on('pageerror',error=>{errors.push(error.message);console.error(error.message)})
  page.setDefaultTimeout(5500)
  await page.route('https://api.github.com/**',r=>r.abort())
  await page.addInitScript(()=>{
    localStorage.setItem('dragon:last-project','book')
    const volume='volume-01'
    const jobs=Array.from({length:30},(_,i)=>({id:'record-'+(i+1),volume,firstChapter:i+1,kind:'prose',state:'completed'}))
    window.dragon={desktop:true,window(){},onEvent:()=>()=>{},call:async(method,input)=>{
      if(method==='library.list')return {works:[{id:'book',title:'测试作品',volumeCount:1,chapterCount:30}]}
      if(method==='workspace.read'){
        const id=input.query.jobId
        const selected=jobs.find(j=>j.id===id)??jobs.at(-1)
        if(id)await new Promise(resolve=>setTimeout(resolve,250))
        return {volumes:[{id:volume,title:'第一卷'}],jobs,viewScope:input.query,workflowGate:{id:volume},
          job:{...selected,usageNormalized:{promptTokens:1234,completionTokens:987,cache:{hitRate:.75}},chapters:[{text:'第'+selected.firstChapter+'章\n\n山间下了一夜的雨。'}]}}
      }
      if(method==='prompt-audit.list'){window.auditJob=input.jobId;return {items:[]}}
      return {}
    }}
  })
  await page.goto('http://127.0.0.1:'+server.httpServer.address().port)
  await page.locator('.book-card').first().waitFor()
  await page.getByRole('button',{name:'创作记录',exact:true}).click()
  const rows=page.locator('.history-list > button'),dialog=page.getByRole('dialog',{name:'创作记录'})
  await rows.last().waitFor()
  assert.equal(await dialog.count(),0)
  assert.equal(await page.locator('.history-detail').count(),0)
  await rows.last().click()
  await dialog.waitFor()
  assert.ok(!(await dialog.innerText()).includes('第30章'))
  await dialog.getByText('第1章',{exact:false}).waitFor()
  if(process.env.DRAGON_SHOTS)await page.screenshot({path:resolve(process.env.DRAGON_SHOTS,'history-entry.png')})
  await dialog.getByRole('button',{name:'查看提示词拼接'}).click()
  await page.waitForFunction(()=>window.auditJob==='record-1')
  assert.equal(await page.getByRole('dialog').count(),1)
  await page.keyboard.press('Escape')
  await dialog.waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({state:'detached'})
  await page.locator('.history-panel .quick-find input').fill('17')
  assert.equal(await rows.count(),1)
  await rows.first().click()
  await dialog.getByText('第17章',{exact:false}).waitFor()
  await dialog.getByRole('button',{name:'关闭弹窗'}).click()
  await dialog.waitFor({state:'detached'})
  assert.equal(await rows.count(),1)
  assert.deepEqual(errors,[])
  console.log('History dialog, task isolation, audit return and filters OK')
} finally {await browser?.close();await server.close()}
