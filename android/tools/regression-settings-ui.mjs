import assert from 'node:assert/strict';
import {existsSync} from 'node:fs';
import {chromium} from 'playwright';

const chrome=process.env.CHROME_PATH??'C:/Program Files/Google/Chrome/Application/chrome.exe';
const browser=await chromium.launch({headless:true,...(existsSync(chrome)?{executablePath:chrome}:{})});
try {
 const page=await browser.newPage({viewport:{width:393,height:873},isMobile:true,hasTouch:true});
 await page.addInitScript(()=>{
 const bridgeState=window.testSettings={reads:0,writes:0,saved:null};
  window.androidBridge={};
  window.Capacitor={
   PluginHeaders:[{name:'DragonBridge',methods:[{name:'execute',rtype:'promise'},{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'callback'}]}],
   nativeCallback:()=>Promise.resolve('listener'),
   nativePromise:async(_plugin,method,args={})=>{
    if(method==='removeListener')return {};
    const {method:operation,input}=args.envelope;
    if(operation==='library.list')return {works:[]};
    if(operation==='settings.read'){
     bridgeState.reads++;
     if(bridgeState.reads===1)return new Promise(resolve=>{bridgeState.finishRead=resolve});
     return {profiles:[],defaults:{},revision:'empty'};
    }
    if(operation==='settings.models')return {data:Array.from({length:500},(_,i)=>({id:'model-'+i,context_length:8192,max_output_tokens:4096}))};
    if(operation==='settings.save'){
     bridgeState.writes++;
     bridgeState.saved=input;
     return new Promise(resolve=>{bridgeState.finishSave=resolve});
    }
    throw Error(`未实现 ${operation}`);
   }
  };
 });
 await page.goto('http://127.0.0.1:5188');
 const open=page.getByRole('button',{name:'设置',exact:true});
 const dialog=page.getByRole('dialog',{name:'设置',exact:true});
 const add=dialog.getByRole('button',{name:'添加模型连接'});
 const save=dialog.getByRole('button',{name:'保存模型设置'});
 await open.click();await page.getByRole('button',{name:'模型连接',exact:true}).click();
 await page.waitForFunction(()=>window.testSettings.reads===1);
 assert.equal((await add.count())>0&&await add.isEnabled(),false,'设置仍在读取时不应接受稍后会被覆盖的修改');
 await page.evaluate(()=>window.testSettings.finishRead({profiles:[{id:'model-saved',providerId:'provider-1',name:'gemini-3-flash',model:'gemini-3-flash',baseUrl:'https://relay.example/v1',protocol:'chat-completion',contextLimit:131072,outputReserve:16384,timeout:120}],defaults:{global:'model-saved'},revision:'old'}));
 await dialog.getByRole('button',{name:'手动添加模型'}).click();
 await add.click();
 const provider=dialog.getByRole('textbox',{name:'供应商名称'}).first();
 await save.click();
 await page.waitForFunction(()=>window.testSettings.writes===1);
 const payload=await page.evaluate(()=>window.testSettings.saved);
 assert.equal(payload.profiles.length,1,'未填写 ID 的新模型草稿不应阻止已有模型保存');
 assert.equal(payload.profiles[0].model,'gemini-3-flash');
 assert.equal(payload.defaults.global,'model-saved');
 assert.equal(await provider.isEnabled(),false,'保存进行中表单不应接受稍后会被覆盖的修改');
 assert.equal(await page.evaluate(()=>window.testSettings.saved.revision),'old');
 await page.evaluate(()=>window.testSettings.finishSave({...window.testSettings.saved,revision:'new'}));
 await dialog.getByText(/模型设置已保存；未填写模型 ID 的新模型未保存/).waitFor();
 assert.ok(await provider.isEnabled());
 assert.equal(await provider.inputValue(),'gemini-3-flash');
 await dialog.getByRole('button',{name:'关闭',exact:true}).click();await open.click();await page.getByRole('button',{name:'模型连接',exact:true}).click();await page.waitForFunction(()=>window.testSettings.reads===2);
 await add.click();
 await dialog.getByRole('button',{name:'获取模型目录'}).click();
 await dialog.getByRole('button',{name:'清空选择'}).click();
 assert.equal(await dialog.locator('.catalog input').count(),30);
 await dialog.getByLabel('搜索模型').fill('MODEL-499');
 await dialog.getByRole('button',{name:'选中搜索结果'}).click();
 await dialog.getByRole('button',{name:'加入所选模型'}).click();
 assert.equal(await dialog.getByLabel('模型 ID',{exact:true}).inputValue(),'model-499');
 assert.equal(await dialog.getByLabel(/上下文上限/).inputValue(),'8192');
 await page.screenshot({path:'test-results/beta31-models.png'});
 await dialog.getByLabel('请求返回流式用量').uncheck();
 await dialog.getByLabel('模型 ID',{exact:true}).fill('');await save.click();
 await page.getByText('请至少填写一个模型 ID 后再保存。',{exact:true}).waitFor({state:'visible',timeout:2000});
 assert.equal(await page.evaluate(()=>window.testSettings.writes),1,'空配置只能含新空白草稿时不能发起写入');
 console.log('模型设置等待初始读取，保存期间保护当前修改，并使用已读取的版本号。');
} finally {await browser.close()}
