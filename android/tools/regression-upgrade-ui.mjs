import {goToPage} from './ui-fixture.mjs';
import {chromium} from 'playwright';
import {existsSync,mkdirSync} from 'node:fs';
import assert from 'node:assert/strict';

const executablePath=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(executablePath)?{executablePath}:{})});
mkdirSync('test-results',{recursive:true});
try{
 const page=await browser.newPage({viewport:{width:393,height:873},isMobile:true,hasTouch:true});
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.addInitScript(()=>{
  const volume='volume-01',id='upgrade-book',jobId='job-123';
  const preset={id:'preset-1',revision:1,sourceName:'测试预设',sourceFormat:'openai_api_preset',promptCount:2,rawText:JSON.stringify({prompts:[{name:'开篇',identifier:'a',content:'原指令',custom:123},{name:'动态块',identifier:'b',marker:true}],
   prompt_order:[{character_id:77,order:[{identifier:'b',enabled:true},{identifier:'a',enabled:false}]},
    {character_id:100001,order:[{identifier:'a',enabled:true},{identifier:'b',enabled:true}]}],
   temperature:0.5,unrecognized:{keep:true}})};
  const project={id,title:'升级验收作品',idea:'测试',volumes:[{id:volume,title:'第一卷',chapterCount:15}],cards:[],presets:[preset]};
  const task={kind:'prose',number:1,volume},job={id:jobId,state:'running',task,executionStage:'1:validation-2'};
  const memory={id:'memory-1',state:'completed',kind:'unit-memory',task:{kind:'unit-memory',volume,unit:1}};
  const review={id:'review-legacy',state:'failed',kind:'preparation',task:{kind:'preparation',phase:'P0',volume},
   code:'PREPARATION_REVIEW_REMAINING',preparationReview:{state:'needs-review',finishedRounds:2,remaining:1,limit:2}};
  let showReview=false;
  const listeners=new Set();
  let previewStatus={jobId,volume,number:1,stage:'generating',text:'第一章新稿',sequence:1};
  window.testUpgrade={emit(sequence,previousSequence,append,fullText){
   previewStatus={...previewStatus,sequence,text:fullText};
   const {text,...data}=previewStatus;
   for(const listener of listeners)listener({type:'prose-progress',projectId:id,data:{...data,previousSequence,append}});
  },saved:null,exported:null,copied:null,previewReads:[],starts:[],previewCount:0,textProtocol:false,endJob:()=>{job.state='completed'},
   notificationSettings:false,queueNotification:()=>sessionStorage.setItem('creation-link',JSON.stringify({projectId:id,jobId})),
   showLegacyReview:()=>{showReview=true;for(const listener of listeners)listener({type:'workspace',projectId:id});}
  };window.androidBridge={};
  window.Capacitor={PluginHeaders:[{name:'DragonBridge',methods:[{name:'execute',rtype:'promise'},{name:'saveFile',rtype:'promise'},{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'callback'},{name:'takeCreationLink',rtype:'promise'},{name:'openCreationNotificationSettings',rtype:'promise'}]}],nativeCallback:(_plugin,_method,_options,callback)=>{if(callback)listeners.add(callback);return Promise.resolve('listener')},nativePromise:async(_plugin,method,args={})=>{
   if(method==='removeListener')return {};
   if(method==='saveFile'){window.testUpgrade.exported=args;return {saved:true}}
   if(method==='takeCreationLink'){
    const saved=sessionStorage.getItem('creation-link');sessionStorage.removeItem('creation-link');return saved?JSON.parse(saved):{};
   }
   if(method==='openCreationNotificationSettings'){window.testUpgrade.notificationSettings=true;return {}}
   const {envelope}=args;
   const i=envelope.input;
   switch(envelope.method){
    case 'library.list':return {works:[project]};
    case 'library.read':return project;
    case 'workspace.read':return {project,workflowGate:{volumes:[{id:volume,preparationComplete:true,phases:{P0:{allowed:true,navigationAllowed:true}}}]},jobs:showReview?[job,memory,review]:[job,memory],chapters:[]};
    case 'job.read':return i.jobId===review.id?review:{...job,kind:'prose',output:job.state==='completed'?'生成已经完成':''};
    case 'workflow.resume':
     if(i.jobId!==review.id)throw Error('继续复核的任务标识有误');
     review.state='running';delete review.code;review.preparationReview={state:'repairing',round:3,remaining:1};
     return {job:review};
    case 'chapter.read':return {text:`第${i.number}章正式正文`,version:null};
    case 'prose-progress.read':return {progress:i.number===1?previewStatus:null};
    case 'prompt-audit.list':return {items:[{jobId,task}]};
    case 'prompt-audit.read':return {requests:[{id:'request-1',stage:'1:generate',state:'completed'}]};
    case 'prompt.preview':{
     const number=++window.testUpgrade.previewCount;
     const textProtocol=window.testUpgrade.textProtocol;
     return {mobilePreview:{id:'preview-'+number,input:i,expectedChapterVersion:'chapter-v1',expectedDeletionVersion:'deletion-v1'},
      model:'测试模型',budget:{inputActual:24038,outputReservation:8192},task:i.task,messageCount:textProtocol?0:2,textProtocol,wireAvailable:true,
      messages:textProtocol?[]:[{role:'system',characterCount:900,blockId:'rules'},{role:'user',characterCount:240,blockId:'task'}],
      blocks:textProtocol?[]:[{id:'rules',label:'① 通用规则和技能',characterCount:3000,sourceCount:1,estimatedTokens:570},
       ...['已绑定预设','全书设定卡','作品世界条目','固定外部世界书参考','当前卷资料','之前单元的有效记忆','前两个单元完整正文','当前单元已有正文','本次动态内容']
        .map((label,n)=>({id:'empty-'+n,label,applicable:n!==0,characterCount:0})),
       {id:'task',label:'⑪ 当前生成任务',characterCount:200,estimatedTokens:42}]};
    }
    case 'prompt-audit.page.read':{
     if(i.previewId)window.testUpgrade.previewReads.push(i);
     const single=text=>({text,offset:0,nextOffset:null,length:text.length});
     const paged=(first,second)=>i.offset===0?{text:first,offset:0,nextOffset:first.length,length:first.length+second.length}:{text:second,offset:first.length,nextOffset:null,length:first.length+second.length};
     switch(i.section){
      case 'block-text':return i.blockId==='rules'?paged('原文第一页\n'+'请保留叙事视角，注意章节之间的承接。\n'.repeat(85),'原文第二页'):single('区块原文');
      case 'block-sources':return single('素材-01\n版本 v2');
      case 'block-exclusions':return single('资料未到生效章节');
      case 'message':return i.previewId?single(i.message===0?'实际系统消息':'实际用户消息'):paged('第一页','第二页');
      case 'prompt':return single('文本协议的完整指令');
      case 'wire':return single('{"model":"测试模型","messages":[]}');
      case 'output':return single('模型返回的内容');
      default:return {messageCount:1,textProtocol:false,wireHash:'hash',blocks:[],usage:null};
     }
    }
    case 'prompt-audit.compare.read':if(i.previewId!=='preview-1'||i.previous?.jobId!==jobId||i.previous?.requestIndex!==0)throw Error('对照请求标识有误');return {reason:'本次任务变化',sameMessages:1,firstChangedIndex:1,role:'user',commonPrefixCharacters:2,parametersChanged:true,routeComparable:true};
    case 'prompt-audit.copy':window.testUpgrade.copied=i;return {copied:true};
    case 'prompt-audit.export':if(i.previewId!=='preview-1'||i.section!=='wire')throw Error('导出预览标识有误');return {token:'audit-token',name:'request.json',type:'application/json',temporary:true};
    case 'workflow.start':window.testUpgrade.starts.push(i);return window.testUpgrade.starts.length===1?{error:{code:'PREVIEW_STALE',message:'资料已变化，请重新预览'}}:{job};
    case 'presets.list':return {items:[preset],bindings:{project:preset.id}};
    case 'presets.read':return i.offset?{text:preset.rawText.slice(i.offset)}:{item:preset,readId:'preset-session',text:preset.rawText.slice(0,45),nextOffset:45};
    case 'presets.save':window.testUpgrade.saved=i;preset.revision++;return {item:preset};
    default:throw Error(`未实现 ${envelope.method}`);
   }
  }};
 });
 await page.goto('http://127.0.0.1:5188');await page.getByRole('button',{name:/升级验收作品/}).click();
 await goToPage(page,'正文书房');
 const draft=page.getByRole('region',{name:'新稿预览'}),editor=page.getByRole('textbox',{name:'章节正文'});
 await draft.getByText('第一章新稿').waitFor();await page.waitForFunction(()=>document.querySelector('.prose-editor').value==='第1章正式正文');
 await page.evaluate(()=>window.testUpgrade.emit(2,1,'第一段','第一章新稿第一段'));
 await draft.getByText('第一章新稿第一段').waitFor();
 await page.evaluate(()=>window.testUpgrade.emit(4,3,'新增尾句','第一章新稿第一段补回内容新增尾句'));
 await draft.getByText('第一章新稿第一段补回内容新增尾句').waitFor();
 await page.screenshot({path:'test-results/upgrade-live-prose.png'});
 await page.getByRole('combobox',{name:'当前章节'}).selectOption('2');await draft.waitFor({state:'hidden'});
 await page.waitForFunction(()=>document.querySelector('.prose-editor').value==='第2章正式正文');
 await goToPage(page,'创作记录');
 await page.getByRole('combobox',{name:'任务类型'}).selectOption('unit-memory');
 await page.getByRole('button',{name:/单元记忆/}).waitFor();
 assert.equal(await page.getByRole('region',{name:'任务列表'}).getByRole('button',{name:/正文/}).count(),0);
 await page.getByRole('combobox',{name:'任务类型'}).selectOption('all');
 await page.getByRole('button',{name:'提示词审计',exact:true}).click();
 await page.getByRole('button',{name:'第 1 条 · 消息'}).click();
 await page.getByText('第一页',{exact:true}).waitFor();await page.getByRole('button',{name:'下一段'}).click();await page.getByText('第二页',{exact:true}).waitFor();
 await page.getByRole('button',{name:'上一段'}).click();await page.getByText('第一页',{exact:true}).waitFor();
 await page.getByRole('button',{name:'模型返回',exact:true}).click();
 await page.getByText('模型返回的内容',{exact:true}).waitFor();
 await page.getByRole('button',{name:'关闭工具'}).click();await goToPage(page,'创作工坊');
 await page.getByRole('button',{name:'预览提示词',exact:true}).click();
 const preview=page.getByRole('dialog',{name:'提示词预览'});
 const send=preview.getByRole('button',{name:'按这份提示词开始创作'});
 const directory=preview.getByRole('region',{name:'区块目录'});
 await directory.getByRole('button',{name:/不适用/}).waitFor();
 assert.equal(await page.evaluate(()=>window.testUpgrade.previewReads.length),0,'打开目录按需读取原文');
 await preview.screenshot({path:'test-results/upgrade-audit-directory.png'});
 const rule=directory.getByRole('button',{name:/通用规则和技能/});
 await rule.click();
 const reading=preview.getByLabel('提示词阅读区');
 await reading.getByText(/原文第一页/).waitFor();
 const startBottom=(await send.boundingBox()).y;
 await reading.evaluate(el=>{el.scrollTop=el.scrollHeight;});
 assert.equal((await send.boundingBox()).y,startBottom,'滚动原文时发送按钮保持可见并固定');
 await preview.screenshot({path:'test-results/upgrade-frozen-audit.png'});
 await preview.getByRole('button',{name:'下一段'}).click();await preview.getByText('原文第二页',{exact:true}).waitFor();
 assert.equal(await reading.evaluate(el=>el.scrollTop),0,'换段后回到原文顶部');
 await preview.getByRole('button',{name:'复制全文'}).click();
 await preview.getByText('已复制全文',{exact:true}).waitFor();
 assert.deepEqual(await page.evaluate(()=>window.testUpgrade.copied),{projectId:'upgrade-book',previewId:'preview-1',section:'block-text',blockId:'rules'});
 await preview.getByRole('button',{name:'上一段'}).click();await reading.getByText(/原文第一页/).waitFor();
 const previewReads=await page.evaluate(()=>window.testUpgrade.previewReads);
 assert.equal(previewReads.length,2,'返回已读分页复用缓存');
 assert.ok(previewReads.every(i=>i.previewId==='preview-1'&&i.blockId==='rules'&&i.section==='block-text'));
 await preview.getByRole('button',{name:'引用来源'}).click();await reading.getByText(/版本 v2/).waitFor();
 await preview.getByRole('button',{name:'排除说明'}).click();await reading.getByText('资料未到生效章节').waitFor();
 await page.evaluate(()=>window.dispatchEvent(new Event('dragonBack')));
 await rule.waitFor();
 await preview.getByRole('button',{name:'高级诊断'}).click();
 await preview.getByRole('button',{name:/比较历史请求/}).click();await preview.getByRole('combobox',{name:'对照任务'}).selectOption('job-123');
 await preview.getByText('第 2 条出现变化 · 用户 · 共同开头 2 字符').waitFor();
 await preview.getByRole('button',{name:'最终请求',exact:true}).click();
 await preview.getByRole('button',{name:/第 2 条 · 用户/}).click();await reading.getByText('实际用户消息').waitFor();
 await preview.getByRole('button',{name:'返回请求目录'}).click();
 await preview.getByRole('button',{name:/完整请求 JSON/}).click();await reading.getByText(/"messages"/).waitFor();
 await preview.getByRole('button',{name:'导出最终请求 JSON'}).click();await page.waitForFunction(()=>window.testUpgrade.exported!==null);
 assert.deepEqual(await page.evaluate(()=>window.testUpgrade.exported),{token:'audit-token',name:'request.json',type:'application/json',temporary:true});
 await preview.getByRole('button',{name:/关闭/}).click();await goToPage(page,'预设工坊');
 await page.getByRole('button',{name:'查看 测试预设',exact:true}).click();
 const presetEditor=page.getByRole('dialog',{name:'编辑预设'});
 await presetEditor.screenshot({path:'test-results/preset-workshop-list.png'});
 await presetEditor.getByRole('searchbox',{name:'搜索提示词'}).fill('开篇');
 await presetEditor.getByRole('button',{name:/开篇/}).click();
 await presetEditor.screenshot({path:'test-results/preset-workshop-prompt.png'});
 await presetEditor.getByRole('textbox',{name:'提示词内容'}).fill('修改后的指令');
 await presetEditor.getByRole('button',{name:'下移',exact:true}).click();
 await presetEditor.getByRole('button',{name:'采样参数',exact:true}).click();
 await presetEditor.getByRole('spinbutton',{name:'温度'}).fill('0.75');
 await presetEditor.getByRole('button',{name:'保存预设'}).click();await page.waitForFunction(()=>window.testUpgrade.saved!==null);
 const saved=await page.evaluate(()=>window.testUpgrade.saved);const raw=JSON.parse(saved.text);
 assert.equal(saved.expectedRevision,1);assert.equal(raw.prompts[0].content,'修改后的指令');assert.equal(raw.prompts[0].custom,123);assert.deepEqual(raw.unrecognized,{keep:true});
 assert.equal(raw.temperature,0.75);
 assert.deepEqual(raw.prompt_order[0],{character_id:77,order:[{identifier:'b',enabled:true},{identifier:'a',enabled:false}]});
 assert.deepEqual(raw.prompt_order[1].order.map(entry=>entry.identifier),['b','a']);
 await presetEditor.getByRole('button',{name:'返回预设列表'}).click();
 assert.ok(await editor.count()===0);assert.deepEqual(errors,[]);
 await goToPage(page,'创作记录');
 await page.locator('.active-task').getByText('第 1 章 · 校验第 2 轮').waitFor();
 await page.screenshot({path:'test-results/studio/working.png'});
 await page.getByRole('button',{name:/龙娘正在创作/}).click();
 const detail=page.getByRole('dialog',{name:'创作记录',exact:true});
 await detail.getByText('正在创作',{exact:true}).waitFor();
 await page.evaluate(()=>window.testUpgrade.endJob());
 await detail.getByText('生成已经完成',{exact:true}).waitFor({timeout:6000});
 assert.equal(await page.getByRole('heading',{name:'第 1 单元记忆',exact:true}).count(),1,'单元记忆应显示任务类型和单元编号');
 await detail.getByRole('button',{name:'关闭'}).click();
 await goToPage(page,'创作工坊');
 await page.getByRole('button',{name:'预览提示词',exact:true}).click();
 await send.click();
 await preview.getByText('资料已变化，请重新预览').waitFor();
 await page.evaluate(()=>{window.testUpgrade.textProtocol=true;});
 await preview.getByRole('button',{name:'重新预览'}).click();
 await preview.getByRole('button',{name:/协议提示词/}).click();await reading.getByText('文本协议的完整指令').waitFor();
 await send.click();
 await preview.waitFor({state:'hidden'});
 const starts=await page.evaluate(()=>window.testUpgrade.starts);
 assert.deepEqual(starts.map(i=>[i.previewId,i.expectedChapterVersion,i.expectedDeletionVersion]),[['preview-2','chapter-v1','deletion-v1'],['preview-3','chapter-v1','deletion-v1']]);
 await page.evaluate(()=>{window.testUpgrade.textProtocol=false;document.documentElement.dataset.theme='dark';});
 await page.setViewportSize({width:320,height:640});
 await page.getByRole('button',{name:'预览提示词',exact:true}).click();
 await rule.click();await reading.getByText(/原文第一页/).waitFor();
 const sendBox=await send.boundingBox();
 assert.ok(sendBox&&sendBox.y>=0&&sendBox.y+sendBox.height<=640,'窄屏发送按钮应出现在可视区内');
 assert.ok(await reading.evaluate(el=>el.scrollWidth===el.clientWidth&&el.clientHeight>150),'窄屏正文不得溢出或挤成小条');
 await preview.screenshot({path:'test-results/upgrade-audit-dark-compact.png'});
 await page.setViewportSize({width:844,height:390});
 await directory.waitFor();
 await reading.getByText(/原文第一页/).waitFor();
 const listing=await directory.boundingBox(),reader=await reading.boundingBox();
 assert.ok(listing.x+listing.width<=reader.x,'横屏同时显示目录与原文');
 await preview.screenshot({path:'test-results/upgrade-audit-landscape.png'});
 assert.ok(reader.height>=95,'横屏的复制和导出不得挤占阅读高度，当前 '+reader.height);
 await preview.getByRole('button',{name:'关闭预览'}).click();
 await page.setViewportSize({width:393,height:873});
 await page.getByRole('button',{name:'设置',exact:true}).click();await page.getByRole('button',{name:'模型连接',exact:true}).click();
 await page.getByRole('button',{name:'后台进度通知'}).click();
 await page.waitForFunction(()=>window.testUpgrade.notificationSettings);
 await page.evaluate(()=>{window.testUpgrade.queueNotification();window.dispatchEvent(new Event('dragonCreationLink'));});
 await detail.getByText('生成已经完成',{exact:true}).waitFor();
 await page.evaluate(()=>window.testUpgrade.queueNotification());
 await page.reload();
 await detail.getByRole('strong').getByText('正在创作',{exact:true}).waitFor();
 await detail.getByRole('button',{name:'关闭'}).click();
 await page.evaluate(()=>window.testUpgrade.showLegacyReview());
 const reviewRecord=page.getByRole('region',{name:'任务列表'}).getByRole('button',{name:/P0.*创作方向/});
 await reviewRecord.click();
 await detail.getByRole('button',{name:'继续复核'}).click();
 await detail.waitFor({state:'hidden'});
 await reviewRecord.getByText('自动复核并改进 · 第 3 轮 · 剩余 1 项',{exact:true}).waitFor();
 assert.deepEqual(errors,[]);
 console.log('新稿与正式稿隔离、历史审计、长文分页、区块来源、实际消息、全文复制与导出、过期重新预览、通知直达、旧版复核继续和预设编辑回归通过。');
}finally{await browser.close()}
