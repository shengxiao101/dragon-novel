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
  const project={id:'test-book',title:'雾海来信',idea:'银龙在灯塔收到一封来自未来的信。',version:'project-1',volumes:[{id:'volume-01',title:'第一卷 · 海岸来信',chapterCount:15}],cards:[{id:'origin',type:'setting',scope:'global',title:'创作起点',content:'# 海岸来信\n\n银龙与一封来自未来的信。',version:'card-1'}]};
  let chapter={id:'chapter-1',volume:'volume-01',number:1,text:'',version:null,adopted:false};const methods=[];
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
    case 'chapter.save':if(!window.__conflicted){window.__conflicted=true;chapter={...chapter,text:'外部已保存的正文',version:'external'};throw Object.assign(Error('正文版本已变化'),{code:'VERSION_CONFLICT'});}if(input.expectedVersion!==chapter.version)throw Object.assign(Error('正文版本已变化'),{code:'VERSION_CONFLICT'});chapter={...chapter,text:input.text,version:crypto.randomUUID()};return chapter;
    case 'settings.read':return {profiles:[],defaults:{}};
    default:throw Error(`测试未实现的操作 ${envelope.method}`);
   }
  }};
 });

 await page.goto('http://127.0.0.1:5188');await page.getByRole('button',{name:/雾海来信/}).click();await goToPage(page,'正文书房');const editor=page.getByRole('textbox',{name:'章节正文'});await editor.fill('这是不能丢失的作者新稿');await page.waitForFunction(()=>window.__conflicted===true);await page.waitForTimeout(250);assert.equal(await editor.inputValue(),'这是不能丢失的作者新稿','版本冲突不能丢弃作者输入');await page.getByRole('button',{name:'以我的稿件保存为新版本',exact:true}).click();await page.waitForFunction(()=>window.__testBridge.chapter.text==='这是不能丢失的作者新稿');await page.evaluate(()=>{window.__testBridge.chapter.text='第二份外部正文';window.__testBridge.chapter.version='external-2'});await editor.fill('第二份作者稿件');await page.getByRole('heading',{name:'保存版本冲突',exact:true}).waitFor();assert.equal(await editor.inputValue(),'第二份作者稿件');await page.getByRole('button',{name:'放弃我的修改，使用已保存版本',exact:true}).click();assert.equal(await editor.inputValue(),'第二份外部正文');console.log('版本冲突保留输入、显式保留我的稿件及采用已保存版本通过');
}finally{await browser.close()}
