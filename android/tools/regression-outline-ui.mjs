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
  const collection={id:'collection',title:'第一单元章设',type:'chapter-collection',volume:'volume-01',version:'collection-1',unitSummary:'原单元摘要',
   chapters:Array.from({length:15},(_,index)=>({number:index+1,title:'章 '+(index+1),content:'原定行动 '+(index+1)}))};
  project.cards.push(collection);
  let chapter={id:'chapter-1',volume:'volume-01',number:1,text:'',version:null,adopted:false};const methods=[];
  window.__testBridge={methods,get chapter(){return chapter}};
  window.androidBridge={};window.Capacitor={PluginHeaders:[{name:'DragonBridge',methods:[{name:'execute',rtype:'promise'},{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'callback'}]}],nativeCallback:()=>Promise.resolve('test-listener'),nativePromise:async(_plugin,_method,{envelope})=>{
   methods.push(envelope.method);const input=envelope.input;
   switch(envelope.method){
    case 'library.list':return {works:[project]};
    case 'library.read':await new Promise(r=>setTimeout(r,1800));return {...project,cards:[...project.cards,{id:'outline',title:'审查卷纲',type:'volume-outline',volume:'volume-01',version:'outline-v1',content:'完整设定。'.repeat(120)}]};
    case 'card.save':if(input.cardId===collection.id)window.__collectionSaved=input;else window.__reviewSaved=input.content;return {card:{...input,version:'next'}};
    case 'card.read':return input.cardId==='outline'?{id:'outline',title:'审查卷纲',type:'volume-outline',volume:'volume-01',version:'outline-v1',content:'完整设定。'.repeat(120)}:project.cards.find(c=>c.id===input.cardId);
    case 'preferences.read':return {generalGenerationRules:''};
    case 'workspace.read':return {project:{...project,cards:[...project.cards,{id:'outline',title:'审查卷纲',type:'volume-outline',volume:'volume-01',version:'outline-v1',content:'完整设定。'.repeat(32)}]},workflowGate:{volumes:[{id:'volume-01',preparationComplete:false,phases:Object.fromEntries(['P0','P1','P2','P3','P4','P5','P6'].map((p,i)=>[p,{allowed:i===0,navigationAllowed:i===0,complete:false}]))}]},jobs:[],chapters:[{...chapter,text:undefined}]};
    case 'chapter.read':return {...chapter,number:input.number};
    case 'chapter.save':if(input.expectedVersion!==chapter.version)throw Object.assign(Error('正文版本已变化'),{code:'VERSION_CONFLICT'});chapter={...chapter,text:input.text,version:crypto.randomUUID()};return chapter;
    case 'settings.read':return {profiles:[],defaults:{}};
    default:throw Error(`测试未实现的操作 ${envelope.method}`);
   }
  }};
 });

 await page.goto('http://127.0.0.1:5188');await page.getByRole('button',{name:/雾海来信/}).click();await goToPage(page,'故事大纲');await page.getByRole('button',{name:'查看 审查卷纲',exact:true}).click();await page.getByRole('button',{name:'编辑资料',exact:true}).click();
 await page.waitForTimeout(2200);await page.getByRole('button',{name:'保存原卡',exact:true}).click();await page.waitForFunction(()=>window.__reviewSaved!==undefined);
 const text=await page.evaluate(()=>window.__reviewSaved);console.log('完整原文长度 600，实际保存长度',text.length);assert.equal(text.length,600,'打开工具前的摘要不应覆盖全文');
 await page.getByRole('button',{name:'查看 第一单元章设',exact:true}).click();
 await page.getByRole('button',{name:'编辑资料',exact:true}).click();
 await page.getByRole('combobox',{name:'选择章节设定'}).selectOption('1');
 await page.getByRole('textbox',{name:'章节设定正文'}).fill('修改第二章设定');
 await page.getByRole('button',{name:'单元摘要',exact:true}).click();
 await page.getByRole('textbox',{name:'单元摘要'}).fill('更新摘要');
 await page.getByRole('button',{name:'保存原卡'}).click();
 await page.waitForFunction(()=>window.__collectionSaved!==undefined);
 const edited=await page.evaluate(()=>window.__collectionSaved);
 assert.equal(edited.chapters.length,15);assert.equal(edited.chapters[1].content,'修改第二章设定');
 assert.equal(edited.chapters[0].content,'原定行动 1');assert.equal(edited.unitSummary,'更新摘要');

}finally{await browser.close()}
