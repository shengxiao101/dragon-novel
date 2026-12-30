import assert from 'node:assert/strict';
import {existsSync,mkdirSync} from 'node:fs';
import {chromium} from 'playwright';
import {goToPage} from './ui-fixture.mjs';

const chrome=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(chrome)?{executablePath:chrome}:{})});
mkdirSync('test-results/card-actions',{recursive:true});
mkdirSync('test-results/gallery',{recursive:true});

try{
 const page=await browser.newPage({viewport:{width:393,height:853},deviceScaleFactor:1,isMobile:true,hasTouch:true});
 page.setDefaultTimeout(8000);
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.addInitScript(()=>{
  const volume='volume-01';
  const project={id:'book',title:'潮汐手记',idea:'灯塔旧信',version:'book-v1',volumes:[{id:volume,title:'第一卷',chapterCount:30},{id:'volume-02',title:'第二卷',chapterCount:15}],cards:[
   {id:'outline',title:'海峡卷纲',scope:'volume',type:'volume-outline',volume,content:'完整卷纲',version:'outline-v1'},
   {id:'world',title:'灯塔城',scope:'volume',type:'world',volume,content:'城门在海风里作响。',version:'world-v1'},
   {id:'child',title:'港口',scope:'volume',type:'world',volume,parentId:'world',content:'潮汐港口',version:'child-v1'},
   {id:'character',title:'银龙守夜人',scope:'volume',type:'character',volume,content:'角色全文',version:'person-v1',character:{state:{name:'银龙守夜人'}}},
   {id:'memory1',title:'潮汐记忆',scope:'volume',type:'unit-memory',volume,number:1,content:'前十五章完整记忆。',version:'memory-v1'}
  ],presets:[{id:'preset-1',sourceName:'叙事预设',rawText:'{"prompts":[{"identifier":"narration","name":"叙事要求","content":"让叙事贴近主角的观察。"}]}',normalized:{prompts:[{name:'叙事要求'}]},revision:4}],worldbooks:[{bookId:'wb-1',sourceName:'灯塔世界书',rawText:'{"entries":{"1":{"comment":"港口词条","content":"每日两次潮汐。"}}}',entryCount:1,format:'world_info',activationSupported:true,revision:5}]};
  const spare={id:'spare',title:'测试作品',idea:'可删除副本',version:'spare-v1',volumes:project.volumes,cards:[]};
  const candidate={id:'candidate',title:'灯塔候选',type:'world',content:'灯塔守夜人的完整设定。',version:'candidate-v1'};
  const candidateToAdopt={id:'second-candidate',title:'灯塔通行条目',type:'world',content:'黎明时可以自由通行。',version:'candidate-v2'};
  const task={kind:'preparation',phase:'P3',volume};
  const job={id:'job1',kind:'preparation',state:'completed',task,candidates:{cards:[candidate,candidateToAdopt]},createdAt:'2026-11-25T07:06:00Z'};
  const batch={id:'job2',kind:'preparation',state:'completed',task,
   adoptedIds:{'second-candidate':'saved-second-candidate'},
   candidates:{cards:[candidateToAdopt,...Array.from({length:25},(_,i)=>({id:'batch-'+(i+1),title:'海图候选 '+(i+1),content:'港口海图',type:'world'}))]}};
  let showBatch=false;
  let works=[project,spare];
  const calls=[];window.cardActionsFixture={calls,showBatch:()=>{showBatch=true;document.dispatchEvent(new Event('visibilitychange'));}};
  const boot=new Promise(resolve=>{window.cardActionsFixture.finishStartup=resolve});
  window.androidBridge={};
  window.Capacitor={
   PluginHeaders:[{name:'DragonBridge',methods:[{name:'execute',rtype:'promise'},{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'promise'}]}],
   nativeCallback:()=>Promise.resolve('card-actions-listener'),
   nativePromise:async(_plugin,method,args={})=>{
    if(method==='removeListener')return {};
    const {method:operation,input}=args.envelope;
    calls.push({operation,input});
    const work=works.find(item=>item.id===input.projectId);
    switch(operation){
     case 'library.list':await boot;return {works:works.map(({id,title,idea})=>({id,title,idea,volumeCount:1}))};
     case 'presets.list':return {items:project.presets,bindings:project.bindings??{project:'preset-1'}};
     case 'presets.bind':project.bindings={project:input.presetId,pins:{project:input.revision}};return {ok:true};
     case 'presets.copy':{
      const item={...project.presets[0],sourceName:'叙事预设 · 副本',id:'preset-copy',revision:1};
      project.presets.push(item);return {item};
     }
     case 'presets.read':return {item:project.presets[0],text:project.presets[0].rawText};
     case 'library.read':return work?{...work,worldbooks:work.worldbooks?.map(({rawText,...item})=>item)}:{error:{code:'NOT_FOUND',message:'作品不存在'}};
     case 'worldbooks.list':return {items:project.worldbooks.map(({rawText,...item})=>item)};
     case 'worldbooks.read':{
      const {rawText,...item}=project.worldbooks[0];
      const text=input.part==='entries'?JSON.stringify(Object.values(JSON.parse(rawText).entries)):rawText;
      const offset=input.offset??0,end=Math.min(offset+32,text.length);
      return {item:offset===0?item:undefined,text:text.slice(offset,end),nextOffset:end<text.length?end:null,readId:'worldbook-read-id'};
     }
     case 'library.update':Object.assign(work,{title:input.title,idea:input.idea});return {work};
     case 'library.delete':works=works.filter(item=>item!==work);return {ok:true};
     case 'workspace.read':return {project:structuredClone(project),chapters:[],jobs:[...(showBatch?[batch,job]:[job]),{id:"portrait-1",kind:"portrait-prompt",state:"completed",task:{cardId:"character"}}],workflowGate:{volumes:project.volumes.map(v=>({id:v.id,phases:{P0:{allowed:true,navigationAllowed:true},P2:{allowed:true,navigationAllowed:true},P3:{allowed:true,navigationAllowed:true}}}))}};
     case 'card.read':return project.cards.find(item=>item.id===input.cardId);
     case 'card.delete-preview':return {version:project.version,names:['灯塔城','港口']};
     case 'card.delete':project.cards=project.cards.filter(item=>item.id!==input.cardId&&item.parentId!==input.cardId);return {ok:true};
     case 'sources.list':return {sources:[]};
     case 'portrait.read':return {defaultNegative:'watermark',supportsNegative:true};
     case 'job.read':return input.jobId==='portrait-1'?{task:{cardId:'character',cardVersion:'person-v1'},portraitDraft:{positive:'silver dragon, moonlight',negative:'blur',explanation:'银发与月光',warnings:[]}}:input.jobId===batch.id?batch:job;
     case 'candidates.preview.read':{
      const target=input.jobId===batch.id?batch:job;
      const pending=target.candidates.cards.filter(card=>!target.adoptedIds?.[card.id]);
      if(input.candidateId)return {card:pending.find(card=>card.id===input.candidateId)};
      const start=input.offset??0,end=Math.min(start+24,pending.length);
      return {items:pending.slice(start,end).map(({id,title})=>({id,title,excerpt:'候选摘要'})),total:pending.length,nextOffset:end<pending.length?end:null};
     }
     case 'candidates.adopt':{
      const target=input.jobId===batch.id?batch:job;
      target.adoptedIds??={};
      for(const card of target.candidates.cards){
       if(target.adoptedIds[card.id]||input.candidateIds&&!input.candidateIds.includes(card.id))continue;
       const id='saved-'+card.id;
       project.cards.push({...card,id,volume,scope:'volume'});
       target.adoptedIds[card.id]=id;
      }
      const remaining=target.candidates.cards.filter(card=>!target.adoptedIds[card.id]).length;
      target.adopted=remaining===0;target.candidatesVersion='after-adopt-'+remaining;
      return {ok:true,remaining};
     }
     case 'candidates.delete':job.candidates.cards=job.candidates.cards.filter(item=>item.id!==input.candidateId);job.candidatesVersion='after-delete';return job;
     case 'worldbooks.save':{const first=project.worldbooks[0];first.rawText=input.text;first.sourceName=input.name;first.revision++;return {item:first};}
     case 'worldbooks.delete':project.worldbooks=[];return {ok:true};
     case 'settings.read':return {profiles:[{id:'primary',providerId:'local',name:'本地供应商',model:'sample-model',protocol:'chat-completion',baseUrl:'http://localhost:54321'},
      {id:'secondary',name:'备用供应商',model:'backup-model',protocol:'chat-completion',baseUrl:'http://localhost:54322'}],defaults:{global:'primary'}};
     default:throw Error(`未实现 ${operation}`);
    }
   }
  };
 });
 await page.goto('http://127.0.0.1:5188',{waitUntil:'domcontentloaded'});
 const startup=page.locator('#startup-screen');
 await startup.getByText('正在打开书架…').waitFor();
 await startup.locator('img').evaluate(image=>image.decode());
 await page.screenshot({path:'test-results/gallery/startup.png'});
 await page.evaluate(()=>window.cardActionsFixture.finishStartup());
 await startup.waitFor({state:'detached'});
 const cdp=await page.context().newCDPSession(page);
 const pointFor=async locator=>{
  await locator.scrollIntoViewIfNeeded();
  const box=await locator.boundingBox();
  return {x:box.x+box.width/2,y:box.y+box.height/2};
 };
 const touch=(type,point)=>cdp.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'?[]:[point]});
 const hold=async(locator,move=false)=>{
  const point=await pointFor(locator);
  await touch('touchStart',point);
  if(move)await touch('touchMove',{...point,y:point.y-25});
  await new Promise(resolve=>setTimeout(resolve,650));
  await touch('touchEnd',point);
 };
 const actions=title=>page.getByRole('dialog',{name:title,exact:true});
 const menu=async(locator,title)=>{
  await hold(locator);
  const panel=actions(title);
  await panel.waitFor();
  assert.equal(await panel.getByRole('button',{name:'编辑',exact:true}).count(),1);
  assert.equal(await panel.getByRole('button',{name:'删除',exact:true}).count(),1);
  return panel;
 };
 const callInputs=operation=>page.evaluate(operation=>window.cardActionsFixture.calls.filter(call=>call.operation===operation).map(call=>call.input),operation);
 const book=page.getByRole('button',{name:/潮汐手记/});
 await book.waitFor();
 await hold(book,true);
 assert.equal(await actions('潮汐手记').count(),0,'滑动不能打开长按菜单');
 let panel=await menu(book,'潮汐手记');
 await page.screenshot({path:'test-results/card-actions/long-press.png'});
 assert.equal((await callInputs('workspace.read')).length,0,'长按松手不能同时进入作品');
 await page.evaluate(()=>window.dispatchEvent(new Event('dragonBack')));
 await panel.waitFor({state:'hidden'});
 await page.waitForFunction(()=>document.activeElement?.classList.contains('book-card'));
 await book.press('Shift+F10');
 panel=actions('潮汐手记');await panel.waitFor();
 await panel.getByRole('button',{name:'编辑',exact:true}).click();
 let sheet=page.getByRole('dialog',{name:'编辑作品',exact:true});
 await sheet.getByRole('textbox',{name:'作品名称'}).fill('灯塔手记');
 await sheet.getByRole('button',{name:'保存作品信息'}).click();
 await sheet.waitFor({state:'hidden'});
 assert.equal((await callInputs('library.update'))[0].expectedVersion,'book-v1');

 const spare=page.getByRole('button',{name:/测试作品/});
 panel=await menu(spare,'测试作品');
 await panel.getByRole('button',{name:'删除',exact:true}).click();
 sheet=page.getByRole('dialog',{name:'删除作品',exact:true});
 const confirmBook=sheet.getByRole('button',{name:'永久删除作品'});
 await confirmBook.waitFor();
 assert.ok(await confirmBook.isDisabled());
 assert.equal((await callInputs('library.delete')).length,0);
 await sheet.getByRole('textbox',{name:'确认删除作品名称'}).fill('测试作品');
 await confirmBook.click();
 await spare.waitFor({state:'hidden'});
 assert.deepEqual(await callInputs('library.delete'),[{projectId:'spare',expectedVersion:'spare-v1'}]);

 await page.getByRole('button',{name:/灯塔手记/}).tap();
 const pending=page.getByRole('region',{name:'本阶段待采纳候选'});
 const saved=page.getByRole('region',{name:'本阶段已保存资料'});
 const worldPhase=()=>page.getByRole('button',{name:/P3 世界设定/});
 await page.getByRole('button',{name:/^P2 /}).click();
 const amount=page.getByRole('spinbutton',{name:/参考人数/});
 await amount.fill('151');
 assert.ok(await page.getByRole('button',{name:'生成候选',exact:true}).isDisabled());
 await amount.fill('4');
 assert.ok(await page.getByRole('button',{name:'生成候选',exact:true}).isEnabled());
 await worldPhase().click();
 const draft=pending.getByRole('button',{name:'查看 灯塔候选',exact:true});
 await draft.waitFor();
 await saved.getByRole('button',{name:'查看 灯塔城',exact:true}).waitFor();
 assert.ok(await page.evaluate(()=>!!(document.querySelector('.workshop-candidates').compareDocumentPosition(document.querySelector('[aria-label="本阶段已保存资料"]'))&Node.DOCUMENT_POSITION_FOLLOWING)));
 await pending.evaluate(section=>section.scrollIntoView({block:'start',behavior:'instant'}));
 await page.screenshot({path:'test-results/gallery/workshop-candidates.png'});
 await draft.tap();
 const candidateView=page.getByRole('dialog',{name:'候选详情'});
 await candidateView.getByText('灯塔守夜人的完整设定。',{exact:true}).waitFor();
 assert.equal((await callInputs('job.read')).length,0,'打开单张候选无需读取全部候选原文');
 await candidateView.getByRole('button',{name:'关闭工具'}).click();
 await page.getByRole('combobox',{name:'当前卷'}).selectOption('volume-02');
 await pending.waitFor({state:'hidden'});
 await page.getByRole('combobox',{name:'当前卷'}).selectOption('volume-01');
 await worldPhase().click();
 await draft.waitFor();
 await pending.getByRole('button',{name:'管理候选'}).click();
 sheet=page.getByRole('dialog',{name:'候选与检查报告'});
 await sheet.getByRole('checkbox',{name:'选中采纳'}).first().uncheck();
 await sheet.getByRole('button',{name:'采纳所选 1 张候选'}).click();
 await saved.getByRole('button',{name:'查看 灯塔通行条目',exact:true}).waitFor({state:'attached'});
 await pending.getByRole('button',{name:'查看 灯塔通行条目',exact:true}).waitFor({state:'hidden'});
 await sheet.getByRole('button',{name:'关闭工具'}).click();
 await goToPage(page,'故事大纲');
 const outline=page.getByRole('button',{name:'查看 海峡卷纲',exact:true});
 await outline.waitFor();
 await page.screenshot({path:'test-results/gallery/outline.png'});
 await outline.tap();
 await page.getByText('完整卷纲',{exact:true}).waitFor();
 assert.equal(await page.getByRole('textbox',{name:'资料正文'}).count(),0);
 await page.evaluate(()=>window.dispatchEvent(new Event('dragonBack')));
 await outline.waitFor();
 panel=await menu(outline,'海峡卷纲');
 await panel.getByRole('button',{name:'编辑',exact:true}).click();
 assert.match(await page.getByRole('textbox',{name:'资料正文'}).inputValue(),/完整卷纲/);
 await page.getByRole('button',{name:'返回大纲列表'}).click();

 await goToPage(page,'角色档案');
 const character=page.getByRole('button',{name:'查看 银龙守夜人',exact:true});
 await character.waitFor();
 await page.screenshot({path:'test-results/gallery/characters.png'});
 await page.getByRole('button',{name:'银龙守夜人 · 角色立绘'}).click();
 const illustration=page.getByRole('dialog',{name:'角色立绘'});
 await illustration.getByRole('button',{name:'自然语言'}).click();
 await illustration.getByRole('button',{name:'填入绘图词'}).click();
 assert.equal(await illustration.getByLabel('正向提示词').inputValue(),'silver dragon, moonlight');
 assert.equal(await illustration.getByLabel('负向提示词').inputValue(),'blur');
 await page.screenshot({path:'test-results/gallery/portrait.png'});
 await illustration.getByRole('button',{name:'关闭工具'}).click();
 await character.tap();
 await page.getByRole('dialog',{name:'完整人物资料'}).getByText('角色全文').waitFor();
 await page.getByRole('button',{name:'关闭工具'}).click();
 panel=await menu(character,'银龙守夜人');
 await panel.getByRole('button',{name:'编辑',exact:true}).click();
 await page.getByRole('dialog',{name:'完整人物资料'}).getByRole('textbox',{name:'姓名'}).waitFor();
 await page.getByRole('button',{name:'关闭工具'}).click();

 await goToPage(page,'世界与记忆');
 const world=page.getByRole('button',{name:'查看 灯塔城',exact:true});
 await world.waitFor();
 await page.screenshot({path:'test-results/gallery/world.png'});
 await page.getByRole('button',{name:'查看 潮汐记忆',exact:true}).click();
 await page.getByRole('dialog',{name:'潮汐记忆'}).getByText('前十五章完整记忆。').waitFor();
 await page.getByRole('button',{name:'关闭',exact:true}).click();
 panel=await menu(world,'灯塔城');
 await panel.getByRole('button',{name:'删除',exact:true}).click();
 sheet=page.getByRole('dialog',{name:'确认删除资料'});
 await sheet.getByText(/灯塔城、港口/).waitFor();
 assert.equal((await callInputs('card.delete')).length,0);
 await sheet.getByRole('button',{name:'确认删除资料及子条目'}).click();
 await sheet.waitFor({state:'hidden'});
 assert.deepEqual(await callInputs('card.delete'),[{projectId:'book',cardId:'world',expectedVersion:'book-v1'}]);
 const worldbook=page.getByRole('button',{name:'查看 灯塔世界书',exact:true});
 await worldbook.tap();
 const worldEditor=page.getByRole('dialog',{name:'世界书详情'});
 await worldEditor.locator('.resource-snippet').filter({hasText:'每日两次潮汐。'}).first().waitFor();
 await worldEditor.screenshot({path:'test-results/gallery/worldbook-workshop.png'});
 await page.setViewportSize({width:320,height:620});
 assert.ok(await worldEditor.evaluate(dialog=>dialog.scrollWidth<=dialog.clientWidth+1),'世界书详情在窄屏应完整显示');
 await page.setViewportSize({width:393,height:853});
 await worldEditor.getByRole('searchbox',{name:'搜索世界书词条'}).fill('港口');
 await worldEditor.getByRole('button',{name:/港口词条/}).click();
 await page.getByLabel('词条内容',{exact:true}).getByText('每日两次潮汐。',{exact:true}).waitFor();
 assert.ok((await callInputs('worldbooks.read')).some(input=>!input.part&&input.readId==='worldbook-read-id'));
 await page.getByRole('button',{name:'编辑世界书',exact:true}).click();
 await page.getByRole('textbox',{name:'辅助关键词（每行一个）'}).fill('月色\n海风');
 await page.getByRole('button',{name:'激活设置',exact:true}).click();
 await page.getByRole('spinbutton',{name:'持续步数'}).fill('3');
 await page.getByRole('button',{name:'保存世界书'}).click();
 await worldEditor.getByText(/版本 6/).waitFor();
 await worldEditor.getByRole('button',{name:'返回世界书列表'}).click();
 await worldbook.waitFor();
 const updatedBook=JSON.parse((await callInputs('worldbooks.save'))[0].text);
 assert.deepEqual(updatedBook.entries[1].keysecondary,['月色','海风']);
 assert.equal(updatedBook.entries[1].sticky,3);
 await worldbook.tap();

 await worldEditor.getByRole('button',{name:'返回世界书列表'}).click();
 panel=await menu(worldbook,'灯塔世界书');
 page.once('dialog',native=>native.accept());
 await panel.getByRole('button',{name:'删除',exact:true}).click();
 await worldbook.waitFor({state:'hidden'});
 assert.deepEqual(await callInputs('worldbooks.delete'),[{projectId:'book',bookId:'wb-1',expectedRevision:6}]);

 await goToPage(page,'预设工坊');
 const preset=page.getByRole('button',{name:'查看 叙事预设',exact:true});
 await preset.waitFor();
 assert.doesNotMatch(await preset.innerText(),/undefined/);
 await page.getByLabel('使用版本',{exact:true}).selectOption('4');
 await page.getByText(/当前用途锁定在 v4/).waitFor();
 assert.ok((await page.getByLabel('使用版本',{exact:true}).boundingBox()).height<70,'版本选择框不能被列布局拉伸');
 assert.equal((await callInputs('presets.bind')).at(-1).revision,4);
 await page.screenshot({path:'test-results/gallery/presets.png'});
 await preset.tap();
 const presetEditor=page.getByRole('dialog',{name:'编辑预设'});
 await presetEditor.locator('.resource-snippet').filter({hasText:'让叙事贴近主角的观察。'}).waitFor();
 await presetEditor.getByRole('button',{name:/叙事要求/}).click();
 assert.equal(await presetEditor.getByRole('textbox',{name:'提示词内容'}).inputValue(),'让叙事贴近主角的观察。');
 await presetEditor.getByRole('button',{name:'返回预设列表'}).click();
 panel=await menu(preset,'叙事预设');
 await panel.getByRole('button',{name:'编辑',exact:true}).click();
 await presetEditor.getByRole('button',{name:'完整 JSON'}).click();
 await presetEditor.getByRole('textbox',{name:'预设 JSON'}).waitFor();
 await presetEditor.getByRole('button',{name:'返回预设列表'}).click();

 panel=await menu(preset,'叙事预设');
 await panel.getByRole('button',{name:'复制预设',exact:true}).click();
 await presetEditor.getByRole('button',{name:'返回预设列表'}).click();
 await page.getByRole('button',{name:'查看 叙事预设 · 副本'}).waitFor();
 assert.equal((await callInputs('presets.copy')).at(-1).expectedRevision,4);
 await goToPage(page,'创作记录');
 await page.getByRole('button',{name:/P3 · 世界设定/}).click();
 panel=await menu(page.getByRole('heading',{name:'灯塔候选'}),'灯塔候选');
 await panel.getByRole('button',{name:'删除',exact:true}).click();
 sheet=page.getByRole('dialog',{name:'候选与检查报告'});
 await sheet.getByRole('heading',{name:'移除「灯塔候选」？'}).waitFor();
 assert.equal((await callInputs('candidates.delete')).length,0);
 await sheet.getByRole('button',{name:'确认移除候选'}).click();
 await sheet.getByRole('heading',{name:'移除「灯塔候选」？'}).waitFor({state:'hidden'});
 assert.deepEqual(await callInputs('candidates.delete'),[{projectId:'book',jobId:'job1',candidateId:'candidate',expectedVersion:'candidate-v1',expectedCandidatesVersion:'after-adopt-1',summaryOnly:true}]);
 await page.getByRole('button',{name:'关闭工具'}).click();
 await goToPage(page,'创作工坊');
 await worldPhase().click();
 await saved.getByRole('button',{name:'查看 灯塔通行条目',exact:true}).waitFor();
 await pending.waitFor({state:'hidden'});
 await page.evaluate(()=>window.cardActionsFixture.showBatch());
 await pending.getByRole('button',{name:'显示更多候选'}).waitFor();
 assert.equal(await pending.getByRole('button',{name:'查看 海图候选 25',exact:true}).count(),0);
 await pending.getByRole('button',{name:'采纳全部候选',exact:true}).click();
 await pending.waitFor({state:'hidden'});
 await saved.getByRole('button',{name:/再显示 .* 张资料/}).click();
 await saved.getByRole('button',{name:'查看 海图候选 25',exact:true}).waitFor();
 assert.equal(await saved.getByRole('button',{name:'查看 灯塔通行条目',exact:true}).count(),1);
 assert.deepEqual((await callInputs('candidates.adopt')).at(-1),{projectId:'book',jobId:'job2',expectedCandidatesVersion:''});

 await page.getByRole('button',{name:'设置',exact:true}).click();await page.getByRole('button',{name:'模型连接',exact:true}).click();
 const provider=page.getByRole('button',{name:/本地供应商.*1 个模型/});
 await provider.waitFor();
 assert.equal(await provider.getAttribute('aria-expanded'),'false');
 await page.screenshot({path:'test-results/gallery/model-connections.png'});
 panel=await menu(provider,'本地供应商');
 await panel.getByRole('button',{name:'编辑',exact:true}).click();
 await page.waitForFunction(()=>document.activeElement?.id==='provider-name-local');
 assert.equal(await provider.getAttribute('aria-expanded'),'true');
 panel=await menu(page.getByRole('button',{name:'sample-model',exact:true}),'sample-model');
 await panel.getByRole('button',{name:'编辑',exact:true}).click();
 await page.waitForFunction(()=>document.activeElement?.id==='model-id-primary');
 assert.deepEqual(errors,[]); assert.equal(await page.getByRole('alert').count(),0);
 console.log('资料卡片查看、长按、编辑与删除，以及跨页一键采纳全部候选通过。');
}finally{await browser.close()}
