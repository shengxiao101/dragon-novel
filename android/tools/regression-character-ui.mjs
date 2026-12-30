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
  project.sources=[];project.presets=[];project.worldbooks=[];project.presetBindings={};
  window.__importCalls=[];
  project.cards.push({id:'character',title:'璃音',type:'character',volume:'volume-01',version:'char-v1',characterId:'char-1',character:{state:{name:'璃音'},plan:'',authorNotes:{notes:'',secrets:''}}});window.__characterSaves=0;let chapter={id:'chapter-1',volume:'volume-01',number:1,text:'',version:null,adopted:false};const methods=[];
  window.__testBridge={methods,get chapter(){return chapter}};
  window.androidBridge={};window.Capacitor={PluginHeaders:[{name:'DragonBridge',methods:[{name:'chooseFile',rtype:'promise'},{name:'execute',rtype:'promise'},{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'callback'}]}],nativeCallback:()=>Promise.resolve('test-listener'),nativePromise:async(_plugin,method,{envelope,kind})=>{
   if(method==='chooseFile')return {name:kind==='character'?'灯塔守卫.png':'测试资料.json',token:'fixture-token'};
   methods.push(envelope.method);const input=envelope.input;
   switch(envelope.method){
    case 'library.list':return {works:[project]};
    case 'library.read':return project;
    case 'sources.list':return {sources:project.sources};
    case 'sources.import-preview':window.__importCalls.push(envelope.method);return {fileHash:'file-hash',name:input.name,characterName:'灯塔守卫',specVersion:3,sourcePreview:{description:'守灯人简介'},hasEmbeddedWorldbook:true,worldbookEntries:1,textPreview:'{}'};
    case 'sources.save':{
     window.__importCalls.push([envelope.method,input.expectedFileHash,input.saveEmbeddedWorldbook]);
     const source={id:'source-1',name:input.name,characterName:'灯塔守卫',hasEmbeddedWorldbook:true};project.sources=[source];return {source};
    }
    case 'presets.list':return {items:project.presets,bindings:project.presetBindings};
    case 'presets.read':return {item:project.presets[0],text:project.presets[0].rawText};
    case 'presets.import':{
     window.__importCalls.push([envelope.method,input.bind??null]);
     const item={id:'preset-1',sourceName:input.name,revision:1,rawText:'{"prompts":[]}',unknownFields:['扩展字段']};
     project.presets=[item];project.presetBindings={project:item.id};return {item};
    }
    case 'worldbooks.list':return {items:project.worldbooks.map(({rawText,entries,...item})=>item)};
    case 'worldbooks.read':{
     const {rawText,entries,...item}=project.worldbooks[0];
     return {item,text:input.part==='entries'?JSON.stringify(entries):rawText};
    }
    case 'worldbooks.import':{
     window.__importCalls.push([envelope.method,input.bind??null]);
     const item={bookId:'book-1',sourceName:input.name,revision:1,rawText:'{"kind":"memory","entries":[{"entry":"异格式原件"}]}',format:'fixture-normalized',sourceFormat:'agnai_memory_book',entries:[{uid:0,comment:'灯塔',content:'兼容后词条'}],entryCount:1,bound:true};
     project.worldbooks=[item];return {item};
    }
    case 'card.read':return structuredClone(project.cards.find(c=>c.id===input.cardId));
    case 'card.save':{const i=project.cards.findIndex(c=>c.id===input.cardId);if(input.expectedVersion!==project.cards[i].version)throw Object.assign(Error('资料已更新，请重新打开'),{code:'VERSION_CONFLICT'});window.__characterSaves++;project.cards[i]={...project.cards[i],...input.card,version:crypto.randomUUID()};return {card:structuredClone(project.cards[i])};}
    case 'preferences.read':return {generalGenerationRules:''};
    case 'workspace.read':return {project,workflowGate:{volumes:[{id:'volume-01',preparationComplete:false,phases:Object.fromEntries(['P0','P1','P2','P3','P4','P5','P6'].map((p,i)=>[p,{allowed:i===0,navigationAllowed:i===0,complete:false}]))}]},jobs:[],chapters:[{...chapter,text:undefined}]};
    case 'chapter.read':return {...chapter,number:input.number};
    case 'chapter.save':if(input.expectedVersion!==chapter.version)throw Object.assign(Error('正文版本已变化'),{code:'VERSION_CONFLICT'});chapter={...chapter,text:input.text,version:crypto.randomUUID()};return chapter;
    case 'settings.read':return {profiles:[],defaults:{}};
    default:throw Error(`测试未实现的操作 ${envelope.method}`);
   }
  }};
 });

 await page.goto('http://127.0.0.1:5188');await page.getByRole('button',{name:/雾海来信/}).click();await goToPage(page,'角色档案');await page.getByRole('button',{name:'查看 璃音',exact:true}).click();await page.getByRole('button',{name:'编辑人物资料',exact:true}).click();
 const field=page.getByRole('textbox',{name:'未来计划',exact:true});await field.fill('第一次修改');await page.getByRole('button',{name:'保存人物资料',exact:true}).click();await page.waitForFunction(()=>window.__characterSaves===1);await field.fill('第二次修改');await page.getByRole('button',{name:'保存人物资料',exact:true}).click();await page.waitForTimeout(600);console.log('成功保存次数',await page.evaluate(()=>window.__characterSaves));assert.equal(await page.evaluate(()=>window.__characterSaves),2,'连续编辑应使用第一次保存后的新版本');
 await page.getByRole('button',{name:'关闭工具'}).click();
 const sources=page.getByRole('region',{name:'角色来源',exact:true});
 const importRole=sources.getByRole('button',{name:'导入 JSON / PNG 角色卡',exact:true});
 await importRole.click();
 const review=sources.getByRole('region',{name:'角色卡导入预览'});
 await review.getByText('守灯人简介').waitFor();
 assert.deepEqual(await page.evaluate(()=>window.__importCalls),['sources.import-preview']);
 await review.getByRole('button',{name:'返回角色来源'}).click();
 await importRole.click();
 await review.getByRole('checkbox',{name:'同时导入内嵌世界书'}).check();
 await review.getByRole('button',{name:'确认保存角色来源'}).click();
 await sources.getByText('来源含内嵌世界书。', {exact:false}).waitFor();
 await goToPage(page,'预设工坊');
 const preset=page.getByRole('region',{name:'提示词预设'});
 await preset.getByRole('button',{name:'导入 JSON',exact:true}).click();
 const presetEditor=page.getByRole('dialog',{name:'编辑预设'});
 await presetEditor.getByRole('button',{name:'完整 JSON'}).click();
 await presetEditor.getByText('未识别字段（已保留）').waitFor();
 await presetEditor.getByRole('button',{name:'返回预设列表'}).click();
 await goToPage(page,'世界与记忆');
 const worlds=page.getByRole('region',{name:'世界书',exact:true});
 await worlds.getByRole('button',{name:'导入 JSON',exact:true}).click();
 await worlds.getByRole('button',{name:'取消绑定'}).waitFor();
 await worlds.getByRole('button',{name:/查看 测试资料/}).click();
 const worldEditor=page.getByRole('dialog',{name:'世界书详情'});
 await worldEditor.getByRole('button',{name:/灯塔/}).click();
 assert.equal(await worldEditor.getByLabel('词条内容').textContent(),'兼容后词条');
 assert.deepEqual(await page.evaluate(()=>window.__importCalls),[
  'sources.import-preview','sources.import-preview',['sources.save','file-hash',true],['presets.import',null],['worldbooks.import',null],
 ]);
 assert.deepEqual(errors,[]);
 console.log('安卓导入预览、取消、确认、默认绑定和转换词条预览通过。');
}finally{await browser.close()}
