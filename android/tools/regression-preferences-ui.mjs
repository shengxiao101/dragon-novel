import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {chromium} from 'playwright';
import {installUiFixture} from './ui-fixture.mjs';
const executablePath=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(executablePath)?{executablePath}:{})});
try{
 for(const [method,name,submit] of [['preferences','通用创作规则','保存通用规则'],['comfy','ComfyUI 立绘','保存 ComfyUI 设置']]){
  const page=await browser.newPage({viewport:{width:360,height:800},hasTouch:true,isMobile:true});
  page.setDefaultTimeout(4000);await installUiFixture(page);
  await page.addInitScript(which=>{
   const invoke=window.Capacitor.nativePromise;
   window.writes=0;let reads=0;
   window.Capacitor.nativePromise=async(p,m,a)=>{
    if(a.envelope.method===which+'.read'){
     if(++reads===1)return new Promise((resolve,reject)=>{window.failRead=()=>reject(Error('读取失败'))});
     return {generalGenerationRules:'保留既有设定',url:'http://localhost:8188'}
    }
    if(a.envelope.method===which+'.save'){window.writes++;window.savedRules=a.envelope.input;return a.envelope.input}
    return invoke(p,m,a);
   }
  },method);
  const button=name=>page.getByRole('button',{name,exact:true});
  await page.goto('http://127.0.0.1:5188');await button('设置').click();await page.getByRole('button',{name:'模型连接',exact:true}).click();
  await button(name).click();await page.waitForFunction(()=>!!window.failRead);
  const exposed=await button(submit).isVisible()&&await button(submit).isEnabled();
  await page.evaluate(()=>window.failRead());await page.waitForTimeout(120);
  if(await button(submit).isVisible()&&await button(submit).isEnabled())await button(submit).press('Enter');
  console.log(method,{editableBeforeRead:exposed,writesAfterFailure:await page.evaluate(()=>window.writes)});
  assert.equal(await page.evaluate(()=>window.writes),0);assert.ok(!exposed);
  await button('重新读取').click();await button(submit).waitFor();
  if(method==='preferences'){
   await button('新增规则').click()
   await page.getByLabel('所有任务共用的创作规则').fill('保留主线')
   await button('第 1 条').click()
   assert.equal(await page.getByLabel('所有任务共用的创作规则').inputValue(),'保留既有设定')
  }
  await button(submit).click();await page.waitForFunction(()=>window.writes===1)
  if(method==='preferences')assert.equal(await page.evaluate(()=>window.savedRules.generalGenerationRules),'保留既有设定\n\n保留主线')
  await page.close();
 }
}finally{await browser.close()}
