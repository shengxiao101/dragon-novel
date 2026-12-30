// Compare runs on the same machine and Vite server. No real projects or API calls.
import {chromium} from 'playwright';
import {unzipSync} from 'fflate';
import {existsSync,readFileSync} from 'node:fs';
import {goToPage,installUiFixture} from './ui-fixture.mjs';
const executablePath=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(executablePath)?{executablePath}:{})});
try{
 const page=await browser.newPage({viewport:{width:393,height:852},isMobile:true,hasTouch:true});
 page.setDefaultTimeout(6000);
 const devtools=await page.context().newCDPSession(page);
 await devtools.send('Performance.enable');
 const total=async()=>Object.fromEntries((await devtools.send('Performance.getMetrics')).metrics.map(m=>[m.name,m.value]));
 if(process.argv[2]){
  const files=unzipSync(readFileSync(process.argv[2]),{filter:item=>item.name.startsWith('assets/public/')});
  const types={html:'text/html; charset=utf-8',css:'text/css',js:'application/javascript',svg:'image/svg+xml',webp:'image/webp'};
  await page.route('http://127.0.0.1:5188/**',route=>{
   const path=new URL(route.request().url()).pathname;
   const file='assets/public'+(path==='/'?'/index.html':path);
   const data=files[file];
   return data?route.fulfill({body:Buffer.from(data),contentType:types[file.split('.').at(-1)]??'application/octet-stream'}):route.fulfill({status:404});
  });
 }
 await installUiFixture(page);
 await page.addInitScript(()=>{
  const invoke=window.Capacitor.nativePromise;
  window.chapterReads=0;
  const job={id:'large',kind:'preparation',state:'completed',task:{kind:'preparation',phase:'P3',volume:'volume-01'}};
  const candidates={cards:Array.from({length:120},(_,i)=>({id:String(i),title:'北岸来信 '+i,content:('## 灯塔与港口\n\n第一封信来自北岸。'.repeat(14)+'\n\n').repeat(4)}))};
  const chapters=Array.from({length:1995},(_,i)=>({number:i+1,volume:'volume-01',characters:3000,adopted:i%3!==0,version:'v1'}));
  const cards=Array.from({length:2600},(_,i)=>({id:'card-'+i,title:'灯塔城 · '+i,type:'world',content:'海上书信和潮声街灯火。'.repeat(17)+i}));
  window.Capacitor.nativePromise=async(p,m,a)=>{
   if(a.envelope.method==='job.read')return {...job,candidates:structuredClone(candidates)};
   if(a.envelope.method==='chapter.read')window.chapterReads++;
   if(a.envelope.method==='chapter.read')return {...chapters[a.envelope.input.number-1],text:'北岸的灯火渐渐变亮。'.repeat(300)};
   const result=await invoke(p,m,a);
   if(a.envelope.method!=='workspace.read')return result;
   result.project.volumes[0].chapterCount=1995;
   result.project.cards=cards;
   return {...result,chapters,jobs:[job]};
  };
 });
 const button=name=>page.getByRole('button',{name,exact:true});
 const settle=()=>page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve()))));
 const measure=async(name,fn)=>{
  await settle();
  const from=await total();
  await fn();await settle();
  const to=await total();
  console.log(name,JSON.stringify(Object.fromEntries(['TaskDuration','ScriptDuration','LayoutDuration','RecalcStyleDuration'].map(k=>[k,Math.round((to[k]-from[k])*1000)]))));
 };
 await page.goto('http://127.0.0.1:5188');
 await page.locator('.book-card').first().click();
 await page.getByRole('button',{name:'生成候选',exact:true}).waitFor();
 await goToPage(page,'世界与记忆');
 const q=page.getByRole('searchbox',{name:'查找世界条目'});
 await q.waitFor();await page.waitForTimeout(400);
 for(let run=0;run<Number(process.argv[3]??1);run++){
 if(run)await goToPage(page,'世界与记忆');
 await q.waitFor();await page.waitForTimeout(150);
 await measure('world-search',async()=>{
  for(const word of ['灯','灯塔','灯塔城','潮','潮声','潮声街','街灯','街灯火','260','灯塔城 · 2599','无结果','']){
   await q.fill(word);await settle();
  }
 });
 await goToPage(page,'正文书房');
 await page.locator('.editor-state[data-saved=true]').waitFor();
 const chapter=page.getByRole('combobox',{name:'当前章节'});
 if(run)await chapter.selectOption('1');
 await page.locator('.editor-state[data-saved=true]').waitFor();
 await measure('chapters',async()=>{
  for(let n=2;n<=12;n++){
   await button('下一章').click();
   await page.locator('.editor-state[data-saved=true]').waitFor();
  }
 });
 await measure('directory',async()=>{
  for(let i=0;i<3;i++){
   await button('打开章节目录').click();
   const search=page.getByRole('textbox',{name:'搜索章节号'});
   for(const word of ['1','19','199','1995',''])await search.fill(word);
   await button('关闭章节目录').click();
  }
 });
 const beforeTabs=await page.evaluate(()=>window.chapterReads);
 await measure('tabs',async()=>{
  for(let i=0;i<4;i++)for(const title of ['创作工坊','故事大纲','正文书房'])await button(title).click();
 });
 console.log('reads',JSON.stringify({chapters:await page.evaluate(()=>window.chapterReads)-beforeTabs}));
 await goToPage(page,'创作记录');
 await measure('record',async()=>{
  await page.locator('.journal-card:visible').first().click();
  await page.getByRole('dialog',{name:'创作记录'}).locator('.content-card .candidate-excerpt, .content-card .markdown h2').first().waitFor({timeout:20000});
 });
 const record=page.getByRole('dialog',{name:'创作记录'});
 console.log('record-dom',await record.locator('*').count());
 await record.getByRole('button',{name:'关闭',exact:true}).click();
 }
}finally{await browser.close()}
