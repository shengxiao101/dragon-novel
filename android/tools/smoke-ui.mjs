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
  let failedWorkspace=false;
  window.__testBridge={methods,get chapter(){return chapter}};
  window.androidBridge={};window.Capacitor={PluginHeaders:[{name:'DragonBridge',methods:[{name:'execute',rtype:'promise'},{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'callback'}]}],nativeCallback:()=>Promise.resolve('test-listener'),nativePromise:async(_plugin,_method,{envelope})=>{
   methods.push(envelope.method);const input=envelope.input;
   switch(envelope.method){
    case 'library.list':return {works:[project]};
    case 'library.read':return project;
    case 'card.read':return project.cards.find(c=>c.id===input.cardId);
    case 'preferences.read':return {generalGenerationRules:''};
    case 'workspace.read':{
     if(!failedWorkspace){failedWorkspace=true;throw Error('工作区暂时读取失败');}
     const sectionVersions={project:'project-1',chapters:chapter.version??'blank'};
     return {revision:3,sectionVersions,...(input.knownSections?.project===sectionVersions.project?{}:{project}),
      ...(input.knownSections?.chapters===sectionVersions.chapters?{}:{chapters:[{...chapter,text:undefined}]}),
      workflowGate:{volumes:[{id:'volume-01',preparationComplete:false,phases:Object.fromEntries(['P0','P1','P2','P3','P4','P5','P6'].map((p,i)=>[p,{allowed:i===0,navigationAllowed:i===0,complete:false}]))}]},jobs:[]};
    }
    case 'chapter.read':return {...chapter,number:input.number};
    case 'chapter.save':if(input.expectedVersion!==chapter.version)throw Object.assign(Error('正文版本已变化'),{code:'VERSION_CONFLICT'});chapter={...chapter,text:input.text,version:crypto.randomUUID()};return chapter;
    case 'settings.read':return {profiles:[],defaults:{}};
    default:throw Error(`测试未实现的操作 ${envelope.method}`);
   }
  }};
 });
 await page.goto('http://127.0.0.1:5188');await page.getByRole('button',{name:/雾海来信/}).click();
 await page.getByRole('alert').getByText('工作区暂时读取失败').waitFor();
 await page.getByRole('button',{name:'重新打开作品'}).click();
 await page.getByRole('button',{name:'生成候选',exact:true}).waitFor();
 await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
 await page.waitForFunction(()=>window.__testBridge.methods.filter(method=>method==='workspace.read').length===3);
 await page.getByRole('button',{name:'生成候选',exact:true}).waitFor();
 assert.equal(await page.locator('body').evaluate(el=>el.scrollWidth<=innerWidth),true);
 await page.screenshot({path:'test-results/mobile-creation.png',fullPage:true});
 await goToPage(page,'正文书房');const editor=page.getByRole('textbox',{name:'章节正文'});await editor.waitFor({state:'visible'});await editor.fill('晨雾贴着海面，银龙推开灯塔的门。');
 await page.waitForFunction(()=>window.__testBridge.chapter.text.includes('灯塔的门'));await page.screenshot({path:'test-results/mobile-editor.png',fullPage:true});
 await editor.dispatchEvent('compositionstart');await editor.fill('正在组合输入的中文');await page.waitForTimeout(1000);assert.equal(await page.evaluate(()=>window.__testBridge.chapter.text),'晨雾贴着海面，银龙推开灯塔的门。');await editor.dispatchEvent('compositionend');await page.waitForFunction(()=>window.__testBridge.chapter.text==='正在组合输入的中文');
 await editor.fill('点击切页前尚未完成去抖保存的内容');
 await goToPage(page,'故事大纲');await page.getByRole('button',{name:'查看 创作起点',exact:true}).click();await page.getByRole('button',{name:'编辑资料',exact:true}).click();await page.getByRole('textbox',{name:'资料正文'}).waitFor();
 assert.equal(await page.evaluate(()=>window.__testBridge.chapter.text),'点击切页前尚未完成去抖保存的内容');
 await goToPage(page,'世界与记忆');await page.getByRole('region',{name:'世界书',exact:true}).getByRole('button',{name:'导入 JSON',exact:true}).waitFor();await page.screenshot({path:'test-results/mobile-resources.png',fullPage:true});await page.getByRole('button',{name:'切换主题'}).click();await page.screenshot({path:'test-results/mobile-dark.png',fullPage:true});
 await page.getByRole('button',{name:'设置',exact:true}).click();await page.getByRole('button',{name:'模型连接',exact:true}).click();await page.getByRole('button',{name:'添加模型连接'}).click();await page.getByPlaceholder('https://example.com/v1').waitFor();
 await page.screenshot({path:'test-results/mobile-models.png',fullPage:true});assert.equal(await page.locator('body').evaluate(el=>el.scrollWidth<=innerWidth),true);assert.deepEqual(errors,[]);console.log('手机 UI：390px 布局、导航、自动保存、资料编辑、主题、模型表单通过（隔离桥接 fixture，不代表真机验收）。');
}finally{await browser.close()}
