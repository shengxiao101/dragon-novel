import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {chromium} from 'playwright';
import {goToPage,installUiFixture} from './ui-fixture.mjs';

const executablePath=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(executablePath)?{executablePath}:{})});
try {
 const page=await browser.newPage({viewport:{width:412,height:915},hasTouch:true,isMobile:true});
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await installUiFixture(page,{failFirstShelf:true});
 await page.goto('http://127.0.0.1:5188');
 await page.getByRole('alert').getByText('本地资料库暂时无法读取').waitFor();
 await page.getByRole('button',{name:'重新读取书架'}).click();
 await page.getByRole('button',{name:/雾海来信/}).waitFor();
 const toggle=page.getByRole('button',{name:'打开导航',exact:true});
 const drawer=page.getByRole('dialog',{name:'我的创作空间'});
 const items=drawer.getByRole('navigation',{name:'页面切换'}).getByRole('button');
 const names=['我的书架','创作工坊','故事大纲','正文书房','角色档案','世界与记忆','预设工坊','创作记录'];
 await toggle.click();
 assert.deepEqual(await items.allTextContents(),names);
 assert.equal(await drawer.locator('[aria-current="page"]').textContent(),'我的书架');
 await page.keyboard.press('Escape');await drawer.waitFor({state:'hidden'});
 await page.waitForFunction(()=>document.activeElement?.classList.contains('menu-toggle'));
 await goToPage(page,'故事大纲');
 await page.getByText('选择一本作品，进入故事大纲。').waitFor();
 const search=page.getByRole('textbox',{name:'搜索作品'});
 await search.fill('找不到的作品名称');
 await page.getByRole('heading',{name:'没有找到符合条件的作品'}).waitFor();
 await search.fill('奇幻推理');
 await page.getByRole('button',{name:/雾海来信/}).waitFor();
 await page.getByRole('button',{name:'清空搜索'}).click();
 await page.getByRole('button',{name:/雾海来信/}).click();
 await page.getByRole('heading',{name:'故事大纲',exact:true}).waitFor();
 await page.getByRole('button',{name:'查看 创作起点',exact:true}).waitFor();
 const markers=[
  ['创作工坊',page.getByRole('button',{name:'生成候选',exact:true})],
  ['正文书房',page.getByRole('textbox',{name:'章节正文'})],
  ['角色档案',page.getByRole('region',{name:'角色来源',exact:true})],
  ['世界与记忆',page.getByRole('button',{name:'生成 / 重试记忆',exact:true})],
  ['预设工坊',page.getByRole('heading',{name:'预设绑定',exact:true})],
  ['创作记录',page.getByRole('button',{name:'提示词审计',exact:true})],
 ];
 for(const [name,marker] of markers){
  await goToPage(page,name);await marker.waitFor();
  await toggle.click();assert.equal(await drawer.locator('[aria-current="page"]').textContent(),name);
  await page.evaluate(()=>window.dispatchEvent(new Event('dragonBack')));
  await drawer.waitFor({state:'hidden'});assert.ok(await marker.isVisible());
 }
 await toggle.click();await page.mouse.click(400,110);await drawer.waitFor({state:'hidden'});
 const shortcuts=page.getByRole('navigation',{name:'作品快捷导航'});
 await shortcuts.getByRole('button',{name:'创作工坊'}).click();
 const stages=page.getByRole('navigation',{name:'创作准备阶段'});
 assert.equal(await stages.getByRole('button').count(),7);
 assert.ok(await stages.getByRole('button',{name:'P2 角色与关系，等待前置准备',exact:true}).isDisabled());
 assert.ok(await stages.getByRole('button',{name:/P6 章节设定/}).isDisabled());
 assert.match(await stages.locator('[aria-current="step"]').getAttribute('aria-label'),/P0/);
 assert.ok(await page.getByRole('button',{name:'生成候选',exact:true}).isEnabled());
 await shortcuts.getByRole('button',{name:'正文书房'}).click();
 const editor=page.getByRole('textbox',{name:'章节正文'});
 await editor.fill('切章前先保存正文');
 await page.getByRole('button',{name:'下一章',exact:true}).click();
 assert.equal(await page.getByRole('combobox',{name:'当前章节'}).inputValue(),'2');
 assert.equal(await page.evaluate(()=>window.__testBridge.chapter.text),'切章前先保存正文');
 await goToPage(page,'故事大纲');
 await goToPage(page,'正文书房');
 assert.equal(await page.getByRole('combobox',{name:'当前章节'}).inputValue(),'2');

 await page.getByRole('button',{name:'上一章',exact:true}).click();
 await page.getByRole('button',{name:'创作助手',exact:true}).click();
 assert.equal(await page.evaluate(()=>document.activeElement?.id),'assistant-heading');
 await page.getByRole('button',{name:'专注写作',exact:true}).click();
 assert.equal(await shortcuts.count(),0);
 await page.evaluate(()=>window.dispatchEvent(new Event('dragonBack')));
 await shortcuts.getByRole('button',{name:'正文书房'}).waitFor();
 await editor.dispatchEvent('compositionstart');await editor.fill('切页时要保留的组合输入');
 await goToPage(page,'我的书架');
 await page.getByRole('alert').filter({hasText:'当前草稿尚未保存'}).waitFor();
 assert.equal(await editor.inputValue(),'切页时要保留的组合输入');
 await editor.dispatchEvent('compositionend');
 await goToPage(page,'我的书架');await page.getByRole('heading',{name:'我的书架',exact:true}).waitFor();
 assert.equal(await page.evaluate(()=>window.__testBridge.chapter.text),'切页时要保留的组合输入');
 assert.deepEqual(errors,[]);
 console.log('八项导航、选书后续跳转、选中态、遮罩与返回、正文草稿保护通过。');
} finally {await browser.close();}
