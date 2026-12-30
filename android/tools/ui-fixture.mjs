export async function goToPage(page,name){
 await page.getByRole('button',{name:'打开导航',exact:true}).click();
 await page.getByRole('navigation',{name:'页面切换'}).getByRole('button',{name,exact:true}).click();
}

export async function installUiFixture(page,{failFirstShelf=false}={}){
await page.addInitScript(failShelf=>{
  const project={id:'test-book',title:'雾海来信',genre:'奇幻推理',idea:'银龙在灯塔收到一封来自未来的信。',version:'project-1',volumes:[{id:'volume-01',title:'第一卷 · 海岸来信',chapterCount:15}],cards:[{id:'origin',type:'setting',scope:'global',title:'创作起点',content:'# 海岸来信\n\n银龙与一封来自未来的信。',version:'card-1'}]};
  let chapter={id:'chapter-1',volume:'volume-01',number:1,text:'',version:null,adopted:false};const methods=[];
  window.__testBridge={methods,get chapter(){return chapter}};
  window.androidBridge={};window.Capacitor={PluginHeaders:[{name:'DragonBridge',methods:[{name:'execute',rtype:'promise'},{name:'addListener',rtype:'callback'},{name:'removeListener',rtype:'callback'}]}],nativeCallback:()=>Promise.resolve('test-listener'),nativePromise:async(_plugin,_method,{envelope})=>{
   methods.push(envelope.method);const input=envelope.input;
   switch(envelope.method){
    case 'library.list':if(failShelf){failShelf=false;throw Error('本地资料库暂时无法读取');}return {works:[project]};
    case 'library.read':return project;
    case 'presets.list':return {items:[],bindings:{}};
    case 'card.read':return project.cards.find(c=>c.id===input.cardId);
    case 'preferences.read':return {generalGenerationRules:''};
    case 'workspace.read':return {project,workflowGate:{volumes:[{id:'volume-01',preparationComplete:false,phases:Object.fromEntries(['P0','P1','P2','P3','P4','P5','P6'].map((p,i)=>[p,{allowed:i===0||p==='P2',navigationAllowed:i===0,complete:false}]))}]},jobs:[],chapters:[{...chapter,text:undefined}]};
    case 'chapter.read':return {...chapter,number:input.number};
    case 'chapter.save':if(input.expectedVersion!==chapter.version)throw Object.assign(Error('正文版本已变化'),{code:'VERSION_CONFLICT'});chapter={...chapter,text:input.text,version:crypto.randomUUID()};return chapter;
    case 'settings.read':return {profiles:[],defaults:{}};
    default:throw Error(`测试未实现的操作 ${envelope.method}`);
   }
  }};
 },failFirstShelf);
}
