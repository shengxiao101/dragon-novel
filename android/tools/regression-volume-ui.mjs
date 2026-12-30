import {goToPage} from './ui-fixture.mjs';
import {chromium} from 'playwright';
import {mkdirSync,existsSync} from 'node:fs';
import assert from 'node:assert/strict';
const executablePath=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(executablePath)?{executablePath}:{})});
mkdirSync('test-results',{recursive:true});
try{
 const page=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:1,isMobile:true,hasTouch:true});const errors=[];page.on('pageerror',e=>errors.push(e.message));
 await page.addInitScript(()=>{
  const project={id:'test-book',title:'雾海来信',idea:'银龙在灯塔收到一封来自未来的信。',version:'project-1',volumes:[{id:'volume-01',title:'第一卷 · 海岸来信',chapterCount:75}],cards:[{id:'origin',type:'setting',scope:'global',title:'创作起点',content:'# 海岸来信\n\n银龙与一封来自未来的信。',version:'card-1'}]};
  project.volumes.push({id:'volume-02',title:'第二卷',chapterCount:15});let chapter={id:'chapter-1',volume:'volume-01',number:1,text:'',version:null,adopted:false};const methods=[];
  window.__testBridge={methods,get chapter(){return chapter}};
  window.androidBridge={};window.Capacitor={PluginHeaders:[{name:'DragonBridge',methods:[{name:'execute',rtype:'promise'},{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'callback'}]}],nativeCallback:()=>Promise.resolve('test-listener'),nativePromise:async(_plugin,_method,{envelope})=>{
   methods.push(envelope.method);const input=envelope.input;
   switch(envelope.method){
    case 'library.list':return {works:[project]};
    case 'library.read':return project;
    case 'card.read':return project.cards.find(c=>c.id===input.cardId);
    case 'preferences.read':return {generalGenerationRules:''};
    case 'workspace.read':return {project,workflowGate:{volumes:[{id:'volume-01',preparationComplete:false,phases:Object.fromEntries(['P0','P1','P2','P3','P4','P5','P6'].map((p,i)=>[p,{allowed:i===0,navigationAllowed:i===0,complete:false}]))}]},jobs:[],chapters:[{...chapter,text:undefined}]};
    case 'chapter.read':return {...chapter,number:input.number};
    case 'chapter.save':if(input.expectedVersion!==chapter.version)throw Object.assign(Error('正文版本已变化'),{code:'VERSION_CONFLICT'});chapter={...chapter,text:input.text,version:crypto.randomUUID()};return chapter;
    case 'settings.read':return {profiles:[],defaults:{}};
    default:throw Error(`测试未实现的操作 ${envelope.method}`);
   }
  }};
 });

 await page.goto('http://127.0.0.1:5188');
 await page.getByRole('button',{name:/雾海来信/}).click();
 await goToPage(page,'正文书房');
 const editor=page.getByRole('textbox',{name:'章节正文'});
 await editor.waitFor();
 const calls=method=>page.evaluate(name=>window.__testBridge.methods.filter(value=>value===name).length,method);
 const saved=await calls('chapter.save'),snapshots=await calls('workspace.read');
 for(const text of ['切卷时','切卷时不能','切卷时不能丢失']){
  await editor.dispatchEvent('compositionstart');
  await editor.fill(text);
  await editor.dispatchEvent('compositionend');
 }
 await editor.dispatchEvent('compositionstart');
 await editor.fill('切卷时不能丢失的组合输入');
 await page.getByRole('combobox',{name:'当前卷',exact:true}).selectOption('volume-02');
 await page.waitForTimeout(100);
 assert.equal(await calls('chapter.save'),saved,'每次确认输入法候选不应发送保存命令');
 assert.equal(await page.getByRole('combobox',{name:'当前卷',exact:true}).inputValue(),'volume-01');
 assert.equal(await editor.inputValue(),'切卷时不能丢失的组合输入');
 await editor.dispatchEvent('compositionend');
 await page.waitForFunction(()=>window.__testBridge.chapter.text==='切卷时不能丢失的组合输入');
 assert.equal(await calls('chapter.save'),saved+1);
 assert.equal(await calls('workspace.read'),snapshots,'草稿自动保存不应重读工作区');
 await page.getByRole('button',{name:'打开章节目录'}).click();
 const directory=page.getByRole('dialog',{name:'章节目录'});
 await directory.getByRole('button',{name:'下一批'}).click();
 await directory.getByRole('button',{name:/第 75 章/}).waitFor();
 assert.equal(await directory.getByRole('button',{name:/第 1 章/}).count(),0);
 await directory.getByRole('button',{name:'关闭章节目录'}).click();
 await page.getByRole('combobox',{name:'当前卷',exact:true}).selectOption('volume-02');
 await page.waitForFunction(()=>document.querySelector('[aria-label="当前卷"]').value==='volume-02');
 assert.deepEqual(errors,[]);
 console.log('输入法候选合并保存，草稿免刷新工作区，目录分页和安全切卷通过。');
}finally{await browser.close()}
