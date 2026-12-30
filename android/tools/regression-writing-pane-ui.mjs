import {chromium} from 'playwright';
import {existsSync,mkdirSync} from 'node:fs';
import assert from 'node:assert/strict';
import {installUiFixture} from './ui-fixture.mjs';
const executablePath=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(executablePath)?{executablePath}:{})});
try{
 const page=await browser.newPage({viewport:{width:393,height:852},hasTouch:true,isMobile:true});
 page.setDefaultTimeout(6000);
 const errors=[];
 page.on('pageerror',error=>errors.push(error.message));
 await installUiFixture(page);
 await page.addInitScript(()=>{
  const bridge=window.Capacitor,invoke=bridge.nativePromise;
  const titles={1:'灯塔最后的守夜人',2:'没有署名的信',3:'银色潮汐'};
  const cards=[{id:'plan',volume:'volume-01',type:'volume-outline',title:'潮汐与来信',content:'第一卷的故事始于一场反常的退潮。'},
   ...[1,2].flatMap(n=>[
    {id:'unit'+n,type:'unit',number:n,title:n===1?'海风捎来的信':'北岸钟声',content:'在离岛寻找来信人。',volume:'volume-01'},
    {id:'set'+n,type:'chapter-collection',number:n,title:'第 '+n+' 单元章设',volume:'volume-01',version:'plan-1',content:'林照晚在守塔人留下的信上发现了暗号。'}])];
  cards.push({id:'root',type:'world',title:'北方灯塔',content:'北岸尽头'},{id:'child',type:'world',title:'地窖',parentId:'root',content:'潮汐之下'});
  window.stats={reads:0,cardReads:0,fail:true,revision:1};
  const stats=window.stats;
  bridge.nativePromise=async(p,m,a)=>{
   const {method,input}=a.envelope;
   if(method==='chapter.titles.read')return {titles};
   if(method==='chapter.read'){
    stats.reads++;
    if(input.number===2&&stats.fail){stats.fail=false;throw Error('模拟短暂读取失败')}
    return {number:input.number,text:input.volume==='volume-01'?'海风吹过灯塔，银色的浪花沿着礁石散开。\n'.repeat(40)+stats.revision:'第二卷原稿',version:'v'+stats.revision};
   }
   if(method==='card.read'){
    stats.cardReads++;
    return {chapters:[{number:1,content:'在钟声响起前，林照晚登上灯塔。'},{number:2,content:'海港迎来一位故人。'}]};
   }
   const result=await invoke(p,m,a);
   if(method!=='workspace.read')return result;
   const project={...result.project,cards:stats.shrink?cards.filter(c=>c.id!=='child'):cards,volumes:[{id:'volume-01',title:'第一卷 · 海岸来信',chapterCount:30},{id:'volume-02',title:'第二卷',chapterCount:15}]};
   return {...result,project,chapters:[1,2,3].map(number=>({number,volume:'volume-01',version:'v'+stats.revision,characters:900,adopted:true}))};
  };
 });
 const button=name=>page.getByRole('button',{name,exact:true});
 const shot=async name=>{
  await page.waitForTimeout(120);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name);
  await page.screenshot({path:'test-results/writing/'+name+'.png'});
 };
 mkdirSync('test-results/writing',{recursive:true});
 await page.goto('http://127.0.0.1:5188');
 await page.locator('.book-card').first().click();
 const request=page.getByRole('textbox',{name:'补充给龙娘的要求'});
 await request.fill('保留银龙的设定');
 await button('正文书房').click();
 const editor=page.getByRole('textbox',{name:'章节正文'});
 const plan=page.getByRole('button',{name:/章设.*灯塔最后的守夜人/});
 await plan.waitFor();
 assert.equal(await page.evaluate(()=>window.stats.cardReads),0);
 await plan.click();
 await page.getByText('在钟声响起前，林照晚登上灯塔。').waitFor();
 await shot('plan');
 await plan.click();
 await editor.evaluate(el=>{el.setSelectionRange(128,132);el.scrollTop=220});
 await button('故事大纲').click();await shot('outline');
 await page.getByRole('combobox',{name:'定位单元'}).selectOption('2');
 assert.equal(await button('查看 海风捎来的信').count(),0);
 await button('查看 北岸钟声').waitFor();
 await button('创作工坊').click();
 assert.equal(await request.inputValue(),'保留银龙的设定');
 await button('正文书房').click();
 assert.equal(await page.evaluate(()=>window.stats.reads),1);
 assert.deepEqual(await editor.evaluate(el=>[el.selectionStart,el.selectionEnd,el.scrollTop]),[128,132,220]);
 await button('下一章').click();await button('重新读取正文').waitFor();
 assert.equal(await editor.inputValue(),'');
 await button('重新读取正文').click();
 await button('上一章').click();
 await page.waitForFunction(()=>document.querySelector('.prose-editor').value.length>100);
 assert.deepEqual(await editor.evaluate(el=>[el.selectionStart,el.selectionEnd,el.scrollTop]),[128,132,220]);
 await button('打开章节目录').click();await shot('directory');
 const search=page.getByRole('textbox',{name:'搜索章节号'});
 await search.fill('银色');await page.keyboard.press('Enter');
 await page.waitForFunction(()=>document.querySelector('[aria-label="当前章节"]').value==='3');
 await button('故事大纲').click();
 await page.evaluate(()=>{window.stats.revision=2;document.dispatchEvent(new Event('visibilitychange'))});
 await page.waitForTimeout(180);
 await button('正文书房').click();
 await page.waitForFunction(()=>document.querySelector('.prose-editor').value.endsWith('2'));
 await button('作品资料').click();
 await button('世界与记忆').click();
 await button('子条目').click();
 await page.getByRole('searchbox',{name:'查找世界条目'}).fill('地窖');
 await button('查看 地窖').waitFor();
 await page.evaluate(()=>{window.stats.shrink=true;document.dispatchEvent(new Event('visibilitychange'))});
 await button('子条目').waitFor({state:'hidden'});
 await page.getByRole('searchbox',{name:'查找世界条目'}).fill('');
 await button('查看 北方灯塔').waitFor();
 await page.getByRole('combobox',{name:'当前卷'}).selectOption('volume-02');
 await button('正文书房').click();
 await page.waitForFunction(()=>document.querySelector('.prose-editor')?.value==='第二卷原稿');
 await button('创作工坊').click();
 assert.equal(await request.inputValue(),'');
 assert.deepEqual(errors,[]);
 console.log('PASS writing lifecycle, drafts, scroll, chapter titles, unit filter, read error, hidden changes, isolation');
}finally{await browser.close()}
