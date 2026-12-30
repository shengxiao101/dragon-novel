import assert from 'node:assert/strict';
import {existsSync,mkdirSync} from 'node:fs';
import {chromium} from 'playwright';
import {installUiFixture} from './ui-fixture.mjs';

const executablePath=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(executablePath)?{executablePath}:{})});
try{
 const page=await browser.newPage({viewport:{width:393,height:852},hasTouch:true,isMobile:true});
 page.setDefaultTimeout(5500);
 const errors=[];
 page.on('pageerror',e=>errors.push(e.message));
 await installUiFixture(page);
 await page.addInitScript(()=>{
  const bridge=window.Capacitor,invoke=bridge.nativePromise;
  bridge.nativePromise=async(plugin,method,args)=>{
   const result=await invoke(plugin,method,args);
   if(args.envelope.method==='library.list'){
    const titles=['雾海来信','北方有座会移动的塔','长夜行舟','玲珑局','终末列车','镜中月'];
    result.works=titles.map((title,i)=>({...result.works[0],id:i?'series-'+i:'test-book',title,genre:['奇幻推理','西方奇幻','玄幻','悬疑','科幻','古代言情'][i]}));
   }
   if(args.envelope.method==='workspace.read'){
    result.project.volumes[0].chapterCount=1995;
    result.chapters=Array.from({length:35},(_,i)=>({volume:'volume-01',number:i+1,characters:2347+i*7,adopted:i%3!==0}));
    result.project.cards=[...result.project.cards.slice(0,1),
     {id:'hero',type:'character',title:'林照晚',content:'守塔人的女儿，能听见海上的钟声。'},
     {id:'city',type:'world',title:'灯塔城',content:'海湾北侧，终年被雾气笼罩。'},
     {id:'moon',type:'world',title:'月港',content:'灯塔城唯一的出海口。',parentId:'city'},
     {id:'memory',type:'unit-memory',title:'第一次来信',content:'港口出现了一只没有署名的邮包。',volume:'volume-01',number:1},
     {id:'other',type:'unit',title:'下一卷密信',volume:'volume-02'}];
   }
   return result;
  };
 });
 const button=name=>page.getByRole('button',{name,exact:true});
 const shot=async name=>{
  await page.waitForTimeout(100);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),name);
  const overflow=await page.locator('dialog[open]').evaluateAll(list=>list.some(d=>d.scrollWidth>d.clientWidth+1));
  assert.ok(!overflow,name+' dialog overflow');
  await page.screenshot({path:'test-results/mobile/'+name+'.png'});
 };
 mkdirSync('test-results/mobile',{recursive:true});
 await page.goto('http://127.0.0.1:5188');
 await button('封面书架').click();
 const genres=page.getByRole('group',{name:'按题材筛选'});
 await genres.getByRole('button',{name:'科幻'}).click();
 assert.equal(await page.locator('.book-card').count(),1);
 await page.locator('.book-card').getByText('终末列车').last().waitFor();
 await genres.getByRole('button',{name:'全部'}).click();
 await page.waitForLoadState('networkidle');
 await shot('covers');
 await page.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
 await page.screenshot({path:'test-results/mobile/jackets.png',fullPage:true});
 assert.equal(await page.locator('.book-card .cover').evaluateAll(items=>new Set(items.map(item=>getComputedStyle(item,'::after').backgroundImage)).size),6);
 await page.reload();await button('列表书架').waitFor();
 await page.locator('.book-card').first().click();
 await button('正文书房').click();
 const editor=page.getByRole('textbox',{name:'章节正文'});
 const draft='灯塔的钟声落下时，最后一艘渔船也靠岸了。林照晚把那封没有署名的信藏进了外套。';
 await editor.fill(draft);
 await button('作品资料').click();
 const dialog=page.getByRole('dialog',{name:'作品资料'});
 await dialog.waitFor();
 assert.equal(await dialog.getByText('下一卷密信').count(),0);
 await button('置顶 月港').click();
 assert.match(await dialog.locator('.reference-result').first().innerText(),/月港/);
 await shot('lookup');
 await button('关闭作品资料').click();
 await button('作品资料').click();
 assert.equal(await button('置顶 月港').getAttribute('aria-pressed'),'true');
 await button('置顶 月港').click();
 await dialog.getByRole('button',{name:'角色',exact:true}).click();
 assert.equal(await dialog.locator('.reference-result').count(),1);
 await dialog.getByRole('button',{name:'全部',exact:true}).click();
 const search=dialog.getByRole('searchbox');
 await search.fill('银龙');
 await dialog.getByText('创作起点').waitFor();
 assert.equal(await dialog.locator('.reference-result mark').first().innerText(),'银龙');
 await shot('search-match');
 await dialog.locator('.reference-result').first().click();
 await page.getByRole('dialog',{name:'创作起点'}).waitFor();
 await button('关闭').click();
 assert.equal(await editor.inputValue(),draft);
 assert.equal(await page.evaluate(()=>window.__testBridge.chapter.text),draft);
 await button('打开章节目录').click();
 await shot('directory');
 await page.getByRole('combobox',{name:'跳到章节范围'}).selectOption('49');
 await page.getByRole('button',{name:/第 1995 章/}).waitFor();
 await button('定位当前章节').click();
 await page.locator('.directory-list [aria-current]').waitFor();
 await page.getByRole('textbox',{name:'搜索章节号'}).fill('1881');
 await page.keyboard.press('Enter');
 await page.waitForFunction(()=>document.querySelector('[aria-label="当前章节"]').value==='1881');
 await button('作品资料').click();
 await dialog.getByRole('button',{name:'世界与记忆'}).click();
 await button('查看 月港').waitFor();await shot('world');
 await button('切换主题').click();
 await button('作品资料').click();
 await shot('dark');
 await page.setViewportSize({width:320,height:550});
 await page.evaluate(()=>document.documentElement.style.fontSize='26px');
 await shot('narrow');
 assert.ok(await dialog.locator('.reference-results').evaluate(el=>el.clientHeight>110));
 await page.evaluate(()=>window.dispatchEvent(new CustomEvent('dragonViewport',{detail:{keyboard:true}})));
 await page.setViewportSize({width:320,height:270});
 await shot('keyboard');
 assert.ok(await dialog.locator('.reference-results').evaluate(el=>el.clientHeight>70));
 await page.evaluate(()=>window.dispatchEvent(new Event('dragonBack')));
 await dialog.waitFor({state:'hidden'});
 assert.deepEqual(errors,[]);
 console.log('PASS reference: layout, volume scope, search, inline read, saved draft, directory jump, back');
}finally{await browser.close()}
