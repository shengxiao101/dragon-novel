import {chromium} from 'playwright';
import {existsSync} from 'node:fs';
import assert from 'node:assert/strict';
import {goToPage,installUiFixture} from './ui-fixture.mjs';

const executablePath=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(executablePath)?{executablePath}:{})});
const failed=[];
async function check(scenario,verify){
 const page=await browser.newPage({viewport:{width:393,height:852},hasTouch:true,isMobile:true});
 const errors=[];
 page.setDefaultTimeout(3200);
 page.on('pageerror',e=>errors.push(e.message));
 try{
  await installUiFixture(page);
  await page.addInitScript(mode=>{
   if(mode==='quota')Storage.prototype.setItem=()=>{throw new DOMException('full','QuotaExceededError')};
   if(mode==='denied')Storage.prototype.getItem=()=>{throw new DOMException('denied','SecurityError')};
   const bridge=window.Capacitor,invoke=bridge.nativePromise;
   bridge.PluginHeaders[0].methods.push({name:'takeCreationLink',rtype:'promise'});
   window.revision=1;
   window.replies={};
   window.workspaceReads=[];
   bridge.nativePromise=async(p,m,a)=>{
    if(m==='takeCreationLink')return window.link??{};
    const {method,input}=a.envelope;
    if(method==='prompt.preview')return new Promise(resolve=>window.release=()=>resolve({mobilePreview:{id:'preview-1',input}}));
    if(method==='job.read')return {id:'job-x',state:'completed',task:{kind:'prose',volume:'volume-01',number:1},output:'已完成测试'};
    if(method==='workspace.read'){
     window.workspaceReads.push(input.knownRevision??null);
     const value=await invoke(p,m,a);
     value.workflowGate.volumes[0].preparationComplete=true;
     if(mode==='reopen'){
      if(window.workspaceReads.length===2)return new Promise(resolve=>window.release=()=>resolve({revision:2,jobs:[],sectionVersions:{project:'p',chapters:'c'}}));
      if(window.workspaceReads.length>2)await new Promise(r=>setTimeout(r,150));
      return {...value,revision:1,sectionVersions:{project:'p',chapters:'c'}};
     }
     value.chapters[0].version='v'+window.revision;
     return value;
    }
    if(method==='chapter.read'){
     const v=window.revision;
     if(mode==='read'&&input.number===1)throw Error('模拟读取失败');
     if(mode==='sync'&&v>1&&!window.retry)throw Error('模拟同步失败');
     const chapter={...await invoke(p,m,a),version:'v'+v,text:'正文版本'+v};
     if(mode==='order'&&v>1)return new Promise(resolve=>window.replies[v]=()=>resolve(chapter));
     return chapter;
    }
    if(method==='chapter.save'&&mode==='save')throw Error('模拟保存失败');
    return invoke(p,m,a);
   };
  },scenario);
  await page.goto('http://127.0.0.1:5188');
  const button=name=>page.getByRole('button',{name,exact:true});
  const book=page.locator('.book-card').first();
  await book.waitFor();
  if(verify){
   await book.click();
   await button('生成候选').waitFor();
   const editor=page.getByRole('textbox',{name:'章节正文'});
   if(scenario!=='reopen'){
    await button('正文书房').click();
    if(scenario==='read')await page.getByText('模拟读取失败').waitFor();
    else await page.waitForFunction(()=>document.querySelector('textarea[aria-label="章节正文"]')?.value==='正文版本1');
   }
   const refresh=v=>page.evaluate(n=>{window.revision=n;document.dispatchEvent(new Event('visibilitychange'))},v);
   await verify({page,button,book,editor,refresh});
  }
  assert.deepEqual(errors,[]);
  console.log('PASS',scenario);
 }catch(e){
  console.error('FAIL',scenario,errors,e.message.slice(0,240));
  failed.push(scenario);
 }finally{await page.close()}
}
try{
 await check('quota');
 await check('denied');
 await check('reopen',async({page,button,book,refresh})=>{
  await refresh(2);
  await page.waitForFunction(()=>!!window.release);
  await goToPage(page,'我的书架');
  await book.click();
  await page.waitForSelector('.workspace-app');
  await page.evaluate(()=>window.release());
  await page.waitForFunction(()=>window.workspaceReads.length>=3);
  assert.deepEqual(await page.evaluate(()=>window.workspaceReads),[null,1,null]);
  await button('生成候选').waitFor();
 });
 await check('read',async({page,button,editor})=>{
  assert.ok(await button('下一章').isEnabled(),'读取失败后下一章不可用');
  assert.ok(await button('打开章节目录').isEnabled());
  assert.ok(await button('预览').isDisabled());
  await button('下一章').click();
  await page.waitForFunction(()=>document.querySelector('textarea[aria-label="章节正文"]')?.value==='正文版本1');
  assert.equal(await page.getByLabel('当前章节',{exact:true}).inputValue(),'2');
  assert.ok(await editor.isEditable());
 });
 await check('save',async({page,button,editor})=>{
  assert.ok(await button('预览').isEnabled());
  await editor.fill('未保存的最新稿件');
  await button('保存正文').click();
  await page.getByText('模拟保存失败').first().waitFor();
  assert.ok(await button('预览').isDisabled(),'未保存时可以通过预览发送旧稿');
  assert.equal(await editor.inputValue(),'未保存的最新稿件');
 });
 await check('order',async({page,refresh})=>{
  for(const n of [2,3]){
   await refresh(n);
   await page.waitForFunction(v=>!!window.replies[v],n);
  }
  await page.evaluate(()=>{window.replies[2]();window.replies[3]()});
  await page.waitForFunction(()=>document.querySelector('textarea[aria-label="章节正文"]')?.value==='正文版本3');
 });
 await check('sync',async({page,refresh,button,editor})=>{
  await refresh(2);
  await page.getByText('模拟同步失败').first().waitFor();
  assert.equal(await editor.inputValue(),'正文版本1');
  assert.ok(await button('生成本章正文').isDisabled());
  await page.evaluate(()=>window.retry=true);
  await button('重新同步正文').click();
  await page.waitForFunction(()=>document.querySelector('textarea[aria-label="章节正文"]')?.value==='正文版本2');
  assert.ok(await button('生成本章正文').isEnabled());
 });
 await check('switchPreview',async({page,button})=>{
  await button('预览').click();
  await page.waitForFunction(()=>!!window.release);
  await button('下一章').click();
  await page.waitForFunction(()=>document.querySelector('select[aria-label="当前章节"]').value==='2');
  await page.evaluate(async()=>{
   window.release();
   await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
  });
  await button('上一章').click();
  assert.equal(await page.getByLabel('当前章节',{exact:true}).inputValue(),'1');
 });
 await check('leavePreview',async({page,button,book})=>{
  await button('预览').click();
  await page.waitForFunction(()=>!!window.release);
  await page.evaluate(()=>window.dispatchEvent(new Event('dragonBack')));
  await book.waitFor();
  await page.evaluate(async()=>{
   window.release();
   await new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done)));
  });
  assert.ok(await book.isVisible(),'离开作品后旧预览导致书架白屏');
 });
 await check('notify',async({page,button})=>{
  await button('打开章节目录').click();
  await page.waitForSelector('.chapter-directory[open]');
  await page.evaluate(()=>{window.link={projectId:'test-book',jobId:'job-x'};window.dispatchEvent(new Event('dragonCreationLink'))});
  await page.waitForSelector('.app[data-route="history"]');
  assert.equal(await page.locator('dialog[open]').count(),0,'跳转后仍有原生模态框');
 });
}finally{await browser.close()}
assert.deepEqual(failed,[]);
