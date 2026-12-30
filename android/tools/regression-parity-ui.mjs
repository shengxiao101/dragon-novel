import assert from 'node:assert/strict';
import {existsSync,mkdirSync} from 'node:fs';
import {chromium} from 'playwright';
import {goToPage,installUiFixture} from './ui-fixture.mjs';

const executablePath=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(executablePath)?{executablePath}:{})});
try{
 const page=await browser.newPage({viewport:{width:360,height:800},hasTouch:true,isMobile:true});
 const errors=[];
 page.setDefaultTimeout(4500);
 page.on('pageerror',e=>errors.push(e.message));
 await installUiFixture(page);
 await page.addInitScript(()=>{
  const bridge=window.Capacitor,invoke=bridge.nativePromise;
  bridge.PluginHeaders[0].methods.push({name:'saveFile',rtype:'promise'});
  const task={kind:'preparation',phase:'P3',volume:'volume-01'};
  const job={id:'draft',task,kind:task.kind,state:'completed',candidatesVersion:'v1',
   requestUsage:[{prompt_tokens:1562,completion_tokens:325,prompt_tokens_details:{cached_tokens:984}},{input_tokens:84,output_tokens:38},null],
   candidates:{cards:Array.from({length:120},(_,i)=>({id:String(i),type:'world',key:'key-'+i,parent:i===118?'key-1':null,title:'灯塔来信 · '+(i+1),version:'v1',content:'银龙从一封没有署名的来信中，读到了三天后才会发生的事。'.repeat(19)}))},
   report:{rows:Array.from({length:66},(_,i)=>({valid:i!==57,card:'灯塔来信',field:'动机',message:i===57?'补充守夜人的动机':'通过'}))}};
  window.parity={job,cards:[]};
  bridge.nativePromise=async(p,m,a)=>{
   if(m==='saveFile'){window.parity.file=a;return {saved:true}}
   const {method,input}=a.envelope;
   if(method==='sources.list')return {sources:[]};
   if(method==='worldbooks.list')return {items:[]};
   if(method==='job.read')return structuredClone(job);
   if(method==='candidates.preview.read')return {items:job.candidates.cards.slice(0,12),total:120};
   if(method==='candidates.edit'){
    window.parity.edit=input;Object.assign(job.candidates.cards[0],input.patch);job.candidatesVersion='v2';return {ok:true};
   }
   if(method==='candidates.discard'){window.parity.discard=input;job.candidatesDiscarded=true;job.discardedCount=120;return {discarded:120}}
   if(method==='card.create'){const card={...input.card,id:'new'+window.parity.cards.length};window.parity.cards.push(card);return {card}}
   if(method==='export.prose'){window.parity.range=input;return {name:'章节.md',token:'stage',temporary:true,type:'text/markdown'}}
   const result=await invoke(p,m,a);
   if(method!=='workspace.read')return result;
   const volume=result.workflowGate.volumes[0];
   for(const phase of Object.values(volume.phases))phase.navigationAllowed=true;
   return {...result,project:{...result.project,cards:[...result.project.cards,...window.parity.cards,{id:'port',type:'world',title:'北岸',volume:'volume-01'}]},jobs:[structuredClone(job)]};
  };
 });
 const button=name=>page.getByRole('button',{name,exact:true});
 const dir='test-results/parity';mkdirSync(dir,{recursive:true});
 const shot=async name=>{
  await page.waitForTimeout(120);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1&&[...document.querySelectorAll('.sheet-body,.review-card,.export-range,.new-material')].every(e=>e.scrollWidth<=e.clientWidth+1)),name+' 溢出');
  await page.screenshot({path:dir+'/'+name+'.png'});
 };
 await page.goto('http://127.0.0.1:5188');await page.getByRole('button',{name:/雾海来信/}).click();
 await goToPage(page,'创作记录');
 await page.locator('.journal-card:visible').first().click();
 const dialog=page.getByRole('dialog',{name:'创作记录'});
 await dialog.getByText('1,646').waitFor();
 assert.equal(await dialog.locator('.content-card').count(),8);
 await page.evaluate(()=>{window.parity.job.requestUsage=[{prompt_tokens:1562,completion_tokens:325,prompt_tokens_details:{cached_tokens:984}},{input_tokens:84,output_tokens:38,cache_read_input_tokens:322}]});
 await button('刷新状态').click();
 await dialog.getByText('66.4%').waitFor();
 await shot('usage');
 await button('候选编辑 / 合并 / 检查报告').click();
 await button('查看检查报告').click();
 await page.getByText('补充守夜人的动机').waitFor();
 assert.equal(await page.locator('.report-row').count(),1);
 assert.equal(await page.locator('.review-card').count(),12);
 await shot('report');
 await button('隐藏检查报告').click();
 await page.setViewportSize({width:320,height:740});await shot('narrow');await page.setViewportSize({width:360,height:800});
 await button('清空选择').click();
 const q=page.getByLabel('搜索候选',{exact:true});await q.fill('· 119');
 await button('仅选匹配项').click();await button('补选 1 个上级条目').click();await button('采纳所选 2 张候选').waitFor();
 await q.fill('');
 await button('查看 / 编辑完整候选').first().click();
 await page.getByLabel('候选标题').fill('致守夜人的信');
 await page.getByLabel('候选内容').fill('在下一次潮水之前，守夜人必须找到来信的主人。');
 await button('高级 JSON').click();
 assert.ok((await page.locator('.json-editor').inputValue()).includes('致守夜人的信'));
 await button('返回表单').click();await shot('form');
 await button('保存候选').click();
 await page.getByRole('heading',{name:'致守夜人的信'}).waitFor();
 assert.equal(await page.evaluate(()=>window.parity.edit.expectedCandidatesVersion),'v1');
 await button('放弃剩余').click();await button('取消').click();
 await button('放弃剩余').click();await button('确认放弃全部未采纳候选').click();
 await page.getByText(/已放弃 120 张/).waitFor();
 assert.equal(await page.evaluate(()=>window.parity.discard.expectedCandidatesVersion),'v2');
 await button('关闭工具').click();
 await goToPage(page,'世界与记忆');
 await button('新增世界条目').click();await page.getByLabel('条目名称',{exact:true}).fill('风暴灯塔');
 await page.getByLabel('上级世界条目').selectOption('port');
 await page.getByLabel('条目内容',{exact:true}).fill('灯塔每到潮汐时分，就会收到一封来自未来的信。');
 await page.locator('.new-material').evaluate(e=>e.scrollIntoView({block:'center'}));await shot('new-world');
 await button('保存到本卷').click();await button('查看 风暴灯塔').waitFor();
 assert.equal(await page.evaluate(()=>window.parity.cards[0].parentId),'port');
 await goToPage(page,'角色档案');await button('新增人物').click();
 await page.getByLabel('人物姓名').fill('璃音');await page.getByLabel('身份与背景').fill('守夜人');
 await button('保存到本卷').click();await button('查看 璃音').waitFor();
 assert.equal(await page.evaluate(()=>window.parity.cards[1].character.state.identity),'守夜人');
 await goToPage(page,'正文书房');await button('自选范围').click();
 await page.getByLabel('起始章',{exact:true}).fill('16');
 assert.ok(await button('导出所选章节').isDisabled());
 await button('仅本章').click();await page.locator('.export-range').evaluate(e=>e.scrollIntoView({block:'center'}));
 await shot('export');await button('导出所选章节').click();
 await page.waitForFunction(()=>window.parity.file?.token==='stage');
 const range=await page.evaluate(()=>window.parity.range);
 assert.ok(range.start===range.end&&range.stageFile&&!range.includeDrafts);
 assert.deepEqual(errors,[]);console.log('用量、分页、筛选、编辑、放弃、建卡与按范围导出通过');
}finally{await browser.close()}
