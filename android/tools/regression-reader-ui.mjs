import assert from 'node:assert/strict';
import {existsSync, mkdirSync} from 'node:fs';
import {chromium} from 'playwright';
import {goToPage} from './ui-fixture.mjs';

const chrome=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(chrome)?{executablePath:chrome}:{})});
mkdirSync('test-results/reader',{recursive:true});

try {
 const page=await browser.newPage({viewport:{width:393,height:853},deviceScaleFactor:1,isMobile:true,hasTouch:true});
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.addInitScript(()=>{
  const volumes=[{id:'volume-01',title:'第一卷 · 潮汐手记',chapterCount:15},{id:'volume-02',title:'第二卷 · 越过海峡',chapterCount:15}];
  const project={id:'reader-book',title:'海雾手记',idea:'银龙与灯塔。',volumes,cards:[]};
  const lines=[
   '退潮的钟声响了三次。银龙推开灯塔的窗，看见一排黑色的礁石浮出海面。',
   '昨天夜里，有人在灯室留下了一张空白的海图。她把纸举向窗边，潮水的纹路便逐渐显了出来。',
   '「我在海的另一边等你。」信封背面只写了这一行字，墨迹却是温热的。',
   '风停时，海上的船灯一盏接一盏地亮起来。她从抽屉里找出旧钥匙，披上了还没晾干的外套。',
   '石阶尽头，守夜人朝她点了点头。他拨开缆绳，让出一条窄窄的路。'
  ];
  const chapters=[];
  for(const [volume,title,numbers] of [['volume-01','潮汐手记',[1,2,3,4,5,6,8]],['volume-02','越过海峡',[1,2]]]){
   for(const number of numbers){
    const text=(number===2&&volume==='volume-01'?'# 海图上的来信':`# ${title} · 第 ${number} 章`)+
     '\n\n'+Array.from({length:8},()=>lines.join('\n\n')).join('\n\n');
    chapters.push({volume,number,text,version:`${volume}-${number}`,characters:text.length,adopted:number===2});
   }
  }
  const methods=[];
  window.readerFixture={methods};
  window.androidBridge={};
  window.Capacitor={
   PluginHeaders:[{name:'DragonBridge',methods:[{name:'execute',rtype:'promise'},{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'promise'}]}],
   nativeCallback:()=>Promise.resolve('reader-listener'),
   nativePromise:async(_plugin,method,args={})=>{
    if(method==='removeListener')return {};
    const {method:operation,input}=args.envelope;
    methods.push({operation,input});
    if(operation==='library.list')return {works:[project]};
    if(operation==='workspace.read')return {project,chapters:chapters.map(({text,...summary})=>summary),jobs:[]};
    if(operation==='chapter.read'){
     const chapter=chapters.find(item=>item.volume===input.volume&&item.number===input.number);
     if(input.volume==='volume-01'&&input.number===1)await new Promise(resolve=>setTimeout(resolve,300));
     return chapter??{text:'',version:null};
    }
    throw Error(`未实现 ${operation}`);
   }
  };
 });
 await page.goto('http://127.0.0.1:5188');
 await page.getByRole('button',{name:/海雾手记/}).click();
 await goToPage(page,'正文书房');
 const selector=page.getByRole('combobox',{name:'当前章节'});
 const entryDirectory=page.getByRole('button',{name:'打开章节目录',exact:true});
 const directory=page.getByRole('dialog',{name:'章节目录',exact:true});
 await entryDirectory.click();
 await directory.getByRole('button',{name:/第 2 章.*正式/}).waitFor();
 await directory.getByRole('button',{name:/第 3 章.*草稿/}).waitFor();
 await directory.getByRole('button',{name:'仅看草稿'}).click();
 assert.equal(await directory.locator('.directory-list button').count(),6);
 await directory.getByRole('button',{name:'仅看正式'}).click();
 assert.equal(await directory.locator('.directory-list button').count(),1);
 await directory.getByRole('button',{name:'仅看已写'}).click();
 assert.equal(await directory.getByRole('button',{name:/第 7 章/}).count(),0);
 await page.screenshot({path:'test-results/reader/chapter-directory.png'});
 await directory.getByRole('textbox',{name:'搜索章节号'}).fill('第 2 章');
 assert.equal(await directory.getByRole('button',{name:/第 3 章/}).count(),0);
 await directory.getByRole('button',{name:/第 2 章.*正式/}).click();
 await directory.waitFor({state:'hidden'});
 assert.equal(await selector.inputValue(),'2');
 const editor=page.getByRole('textbox',{name:'章节正文'});
 await page.waitForFunction(()=>document.querySelector('.prose-editor')?.value.startsWith('# 海图上的来信'));
 const entry=page.getByRole('button',{name:'阅读模式',exact:true});
 await entry.click();
 const dialog=page.getByRole('dialog',{name:'阅读模式',exact:true});
 const stream=dialog.getByLabel('章节阅读区');
 const header=dialog.locator('.reader-header span');
 await header.getByText(/第 2 章/).waitFor();
 await dialog.getByRole('heading',{name:'潮汐手记 · 第 1 章',exact:true}).waitFor();
 await dialog.getByRole('heading',{name:'潮汐手记 · 第 3 章',exact:true}).waitFor();
 assert.equal(await stream.evaluate(node=>Math.abs(node.scrollTop-node.querySelector('[data-chapter-index="1"]').offsetTop)<=1),true,'前一章延迟加载时保留当前章开头');
 await page.screenshot({path:'test-results/reader/reading.png'});

 const touch=await page.context().newCDPSession(page);
 const swipe=async(startY,endY)=>{
  const send=(type,y)=>touch.send('Input.dispatchTouchEvent',{type,touchPoints:type==='touchEnd'?[]:[{x:170,y}]});
  await send('touchStart',startY);
  for(let step=1;step<=12;step++){
   await send('touchMove',startY+(endY-startY)*step/12);
   await new Promise(resolve=>setTimeout(resolve,18));
  }
  await send('touchEnd',endY);
 };
 await stream.evaluate(node=>{node.scrollTop=node.querySelector('[data-chapter-index="2"]').offsetTop-125});
 await swipe(410,210);
 await header.getByText(/第 3 章/).waitFor();
 assert.equal(await dialog.locator('.reader-overlay').count(),0,'上滑不会误打开菜单');
 await stream.evaluate(node=>{node.scrollTop=node.querySelector('[data-chapter-index="2"]').offsetTop+65});
 await swipe(230,430);
 await header.getByText(/第 2 章/).waitFor();
 assert.equal(await dialog.locator('.reader-overlay').count(),0,'下滑不会误打开菜单');

 const scrollToRenderedChapter=index=>stream.evaluate((node,index)=>{
  node.scrollTop=node.querySelector(`[data-chapter-index="${index}"]`).offsetTop;
 },index);
 await scrollToRenderedChapter(3);
 await header.getByText(/第 4 章/).waitFor();
 await dialog.getByRole('heading',{name:'潮汐手记 · 第 6 章',exact:true}).waitFor();
 assert.ok(await dialog.locator('.reader-chapter').count()<=5);
 await scrollToRenderedChapter(1);
 await header.getByText(/第 2 章/).waitFor();
 await dialog.getByRole('heading',{name:'潮汐手记 · 第 1 章',exact:true}).waitFor();
 await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
 await page.touchscreen.tap(170,250);
 const menu=dialog.getByRole('navigation',{name:'阅读操作'});
 await menu.getByRole('button',{name:'目录',exact:true}).waitFor();
 const seek=dialog.getByRole('slider',{name:'调整本章阅读进度'});
 await seek.press('End');
 assert.equal(await seek.inputValue(),'100');
 await seek.press('Home');
 await seek.press('PageUp');
 assert.ok(Number(await seek.inputValue())>0);
 assert.match(await header.innerText(),/第 2 章/);
 await seek.blur();
 await page.screenshot({path:'test-results/reader/menu.png'});
 await page.touchscreen.tap(170,250);
 await menu.waitFor({state:'hidden'});
 await dialog.getByRole('button',{name:'阅读菜单',exact:true}).click();
 await menu.getByRole('button',{name:'夜间',exact:true}).click();
 assert.equal(await dialog.getAttribute('data-paper'),'dark');
 await menu.getByRole('button',{name:'设置',exact:true}).click();
 const font=dialog.getByLabel('当前字号');
 await dialog.getByRole('button',{name:'增大字号'}).click();
 assert.equal(await font.textContent(),'22');
 await dialog.getByRole('button',{name:'青瓷',exact:true}).click();
 await dialog.getByRole('button',{name:'宽松',exact:true}).click();
 await dialog.getByRole('button',{name:'宽',exact:true}).click();
 assert.equal(await dialog.getAttribute('data-paper'),'mint');
 await page.screenshot({path:'test-results/reader/appearance.png'});
 await dialog.getByRole('button',{name:'浅色',exact:true}).click();
 await page.keyboard.press('Escape');
 await dialog.getByRole('button',{name:'阅读菜单',exact:true}).click();
 await menu.getByRole('button',{name:'目录',exact:true}).click();
 await dialog.getByRole('heading',{name:'第二卷 · 越过海峡',exact:true}).waitFor();
 assert.equal(await dialog.getByRole('button',{name:'第 7 章',exact:true}).count(),0);
 await dialog.getByRole('button',{name:'第 8 章',exact:true}).click();
 await header.getByText(/第 8 章/).waitFor();
 assert.ok(await dialog.locator('.reader-chapter').count()<=5);
 await dialog.getByRole('button',{name:'阅读菜单',exact:true}).click();
 await dialog.getByRole('button',{name:'下一章',exact:true}).click();
 await header.getByText(/第二卷.*第 1 章/).waitFor();

 await page.evaluate(()=>window.dispatchEvent(new Event('dragonBack')));
 await dialog.waitFor({state:'hidden'});
 assert.equal(await selector.inputValue(),'2');
 assert.match(await editor.inputValue(),/^# 海图上的来信/);
 await entryDirectory.click();
 await page.evaluate(()=>window.dispatchEvent(new Event('dragonBack')));
 await directory.waitFor({state:'hidden'});
 assert.equal(await selector.inputValue(),'2');
 assert.equal(await page.evaluate(()=>window.readerFixture.methods.some(({operation})=>operation==='chapter.save')),false);
 await selector.selectOption('7');
 await page.waitForFunction(()=>document.querySelector('.prose-editor')?.value==='');
 await entry.click();
 await header.getByText(/第 7 章/).waitFor();
 await dialog.getByText('本章暂无正文。').waitFor();
 assert.equal(await dialog.getAttribute('data-paper'),'light','阅读设置重新打开后保留');
 assert.equal(await stream.locator('.reader-chapter').first().evaluate(node=>getComputedStyle(node).fontSize),'22px');
 assert.ok(await stream.locator('.reader-chapter').first().evaluate(node=>parseFloat(getComputedStyle(node).lineHeight)>47&&parseFloat(getComputedStyle(node).paddingLeft)>34));
 await page.setViewportSize({width:320,height:480});
 await page.evaluate(()=>{document.documentElement.style.fontSize='32px'});
 await dialog.getByRole('button',{name:'阅读菜单',exact:true}).click();
 const dimensions=await dialog.evaluate(el=>({
  viewport:el.clientWidth,
  panel:el.querySelector('.reader-menu').scrollWidth,
  panelWidth:el.querySelector('.reader-menu').clientWidth
 }));
 assert.equal(dimensions.viewport,320);
 assert.ok(dimensions.panel<=dimensions.panelWidth+1,'320px / 200% 字体时菜单不得横向溢出');
 assert.deepEqual(errors,[]);
 console.log('阅读当前章、延迟加载时保持阅读位置、双向触屏滚动、贴底菜单、主题字号、跨卷目录、空章和返回编辑通过。');
} finally {
 await browser.close();
}
