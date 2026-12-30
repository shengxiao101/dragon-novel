import {stageUpdate,kind as updateKind} from './update.mjs'
import {app,shell,net,BrowserWindow,ipcMain,dialog,utilityProcess,safeStorage,Menu,Tray,nativeImage,screen} from 'electron'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {dirname,join,resolve} from 'node:path'
import {existsSync,readFileSync,mkdirSync,writeFileSync,statSync} from 'node:fs'
import {normalizeError} from '../../packages/app-errors/index.mjs'
import {nativeText} from './native-language.mjs'
import {createCredentialStore} from './credentials.mjs'
import {createShutdownController} from './shutdown.mjs'
const root=resolve(dirname(fileURLToPath(import.meta.url)),'../..')
const dataHome=process.env.DRAGON_DATA_HOME??join(app.getPath('userData'),'library')
let window,worker,tray,quitting=false,workerFailure=null,sequence=0,lastEngineResponse=Date.now();const pending=new Map()
const linux=process.platform==='linux'
if(linux&&app.commandLine.hasSwitch('no-sandbox')){
  dialog.showErrorBox('无法安全启动','请以普通用户运行，并确认系统允许 Chromium 使用用户命名空间。')
  app.exit(1)
} else if(!app.requestSingleInstanceLock())app.quit()
else {
app.on('second-instance',()=>{if(window?.isMinimized())window.restore();window?.show();window?.focus()})
app.whenReady().then(async()=>{
if(process.platform==='win32')app.setAppUserModelId('com.dragonnovel.desktop')
const systemLocale=(app.getSystemLocale()||'en-US').replaceAll('_','-')
let language=/^zh-Hans\b/i.test(systemLocale)?'zh-CN':/^zh-(Hant|TW|HK|MO)\b/i.test(systemLocale)?'zh-TW':/^zh\b/i.test(systemLocale)?'zh-CN':'en'
const tr=text=>nativeText(language,text)
function updateLanguage(code){
  if(!['zh-CN','zh-TW','en'].includes(code))return
  language=code
  const title=tr('龙娘代写')
  window.setTitle(title)
  if(!tray)return
  tray.setToolTip(title)
  tray.setContextMenu(Menu.buildFromTemplate([
    {label:tr('打开龙娘代写'),click:()=>{if(!window.isDestroyed())window.show()}},
    {label:tr('退出'),click:()=>{if(!window.isDestroyed()){window.show();window.close()}}}
  ]))
}
mkdirSync(dataHome,{recursive:true,mode:0o700})
// Only liveness metadata; never prompts, model output, keys or project text.
// Keep a single bounded log so an intermittent freeze can be investigated.
const processMetrics=()=>app.getAppMetrics().map(({pid,type,cpu,memory})=>({pid,type,cpu:cpu?.percentCPUUsage,workingSet:memory?.workingSetSize}))
let latestMetrics=processMetrics()
const recordLiveness=kind=>{try{
 const file=join(dataHome,'desktop-liveness.jsonl'),prior=existsSync(file)?readFileSync(file,'utf8'):''
 const row=JSON.stringify({at:new Date().toISOString(),kind,engineIdleMs:Date.now()-lastEngineResponse,pending:pending.size,metrics:latestMetrics})+'\n'
 const tail=prior.slice(-48000),start=tail.indexOf('\n');writeFileSync(file,(prior.length>48000?tail.slice(start+1):prior)+row,'utf8')
}catch{/* Diagnostics must not prevent recovery or shutdown. */}}
const credential=createCredentialStore(dataHome,safeStorage)
let readyResolve,readyReject;const ready=new Promise((a,b)=>{readyResolve=a;readyReject=b})
ready.catch(()=>{})
worker=utilityProcess.fork(join(root,'apps/desktop/worker.mjs'),[dataHome],{serviceName:'龙娘代写创作引擎',stdio:'pipe'})
worker.stdout?.resume()
worker.stderr?.on('data',data=>console.error('[engine]',data.toString()))
worker.on('message',async message=>{
  lastEngineResponse=Date.now()
  if(message.type==='heartbeat')return
  if(message.type==='ready'){readyResolve();return}
  if(message.type==='fatal'){workerFailure=Object.assign(Error(message.error),{code:'ENGINE_EXITED',errorId:`engine-fatal-${Date.now()}`});readyReject(workerFailure);return}
  if(message.type==='event'){if(window&&!window.isDestroyed())window.webContents.send('dragon:event',message.event);return}
  if(message.type==='credential'){
    const reply={type:'credential-result',id:message.id}
    try{reply.result=await credential(message.method,message.args)}catch(error){reply.error=error.message}
    if(!workerFailure)try{worker.postMessage(reply)}catch(error){if(!quitting)console.error('凭据回复发送失败',error.name)}
    return
  }
  const item=pending.get(message.id);if(item){pending.delete(message.id);message.error?item.reject(Object.assign(Error(message.error.message),message.error,{errorId:message.error.id})):item.resolve(message.result)}
})
worker.on('exit',()=>{if(!quitting)recordLiveness('engine-exited');workerFailure??=Object.assign(Error('创作引擎已退出，请重启应用；已保存数据保留'),{code:'ENGINE_EXITED',errorId:`engine-exit-${Date.now()}`});if(!quitting&&window&&!window.isDestroyed())window.webContents.send('dragon:event',{type:'app-error',data:normalizeError(workerFailure,{operation:'创作引擎'})});readyReject(workerFailure);for(const p of pending.values())p.reject(workerFailure);pending.clear()})
let stalled=false;const healthTimer=setInterval(()=>{if(quitting)return;try{latestMetrics=processMetrics()}catch{}const late=Date.now()-lastEngineResponse>15000;if(late&&!stalled)recordLiveness('engine-response-stalled');if(!late&&stalled)recordLiveness('engine-response-recovered');stalled=late},5000);healthTimer.unref?.()
const call=async(method,input={})=>{if(workerFailure)throw workerFailure;await ready;if(workerFailure)throw workerFailure;return new Promise((resolve,reject)=>{const id=++sequence;pending.set(id,{resolve,reject});try{worker.postMessage({id,method,input})}catch(error){pending.delete(id);reject(error)}})}
const trusted=event=>{if(event.sender!==window?.webContents||event.senderFrame!==window.webContents.mainFrame)throw Error('无效应用来源')}
const handle=(channel,fn)=>ipcMain.handle(channel,async(...args)=>{try{return await fn(...args)}catch(error){return {$dragonError:normalizeError(error)}}})
let updating=null,installing=false
handle('dragon:open-repo',async(event,repo)=>{
  trusted(event)
  if(typeof repo!=='string'||!/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/.test(repo)||/\/\.{1,2}$/.test(repo))throw Error('Invalid repository')
  await shell.openExternal('https://github.com/'+repo)
})
handle('dragon:install-update',async(event,input)=>{
  trusted(event)
  if(updating||quitting)return '请先保存修改并等待创作结束'
  updating=new AbortController()
  const {signal}=updating
  try{
    return await stageUpdate({app,root,input,request:(url,options)=>net.fetch(url,{...options,signal:AbortSignal.any([signal,options.signal])}),
      commit:()=>{signal.throwIfAborted();installing=true},
      isIdle:async()=>!signal.aborted && !quitting && !pending.size && (await call('system.active'))===0,
      confirm:async(repo,version)=>{
        const en=language==='en',tw=language==='zh-TW'
        const result=await dialog.showMessageBox(window,{type:'warning',title:tr('龙娘代写'),
          message:en?'Install this update and restart?':tw?'確認安裝更新並重新啟動？':'确认安装更新并重启？',
          detail:'https://github.com/'+repo+' · '+version+'\n'+(en?'Only proceed if you trust this repository.':tw?'請確認你信任此儲存庫。':'请确认你信任此仓库。'),
          buttons:en?['Cancel','Install']:tw?['取消','安裝']:['取消','安装'],cancelId:0,defaultId:0})
        return result.response===1
      },
      stop:async()=>{
        quitting=true
        try{await call('system.close')}finally{worker.kill();app.quit()}
      }
    })
  }finally{updating=null;installing=false}
})
handle('dragon:call',async(event,method,input)=>{trusted(event);if(typeof method!=='string'||method.startsWith('system.'))throw Error('无效接口');return call(method,input)})
handle('dragon:import-project',async event=>{trusted(event);const selection=await dialog.showOpenDialog(window,{title:tr('导入小说工坊作品（复制到资料库）'),properties:['openDirectory']});if(selection.canceled)return null;return call('system.import',{source:selection.filePaths[0]})})
handle('dragon:backup-project',async(event,projectId)=>{trusted(event);const selection=await dialog.showSaveDialog(window,{title:tr('备份作品与本地草稿'),defaultPath:tr('龙娘代写-作品备份.zip'),filters:[{name:tr('作品备份'),extensions:['zip']}]});if(selection.canceled)return null;return call('system.backup',{projectId,destination:selection.filePath})})
handle('dragon:open-file',async(event,kind)=>{trusted(event);const selection=await dialog.showOpenDialog(window,{properties:['openFile'],filters:[{name:tr(kind==='worldbook'?'世界书':kind==='character'?'角色卡':kind==='workflow'?'ComfyUI API 工作流':'预设'),extensions:kind==='character'?['json','png']:['json']}]});if(selection.canceled)return null;const file=selection.filePaths[0];if(statSync(file).size>20*1024*1024)throw Error('文件过大');const bytes=readFileSync(file);if(bytes.length>20*1024*1024)throw Error('文件过大');return {name:file.split(/[\\/]/).at(-1),text:file.toLowerCase().endsWith('.png')?'':bytes.toString('utf8'),...(file.toLowerCase().endsWith('.png')?{base64:bytes.toString('base64')}:{})}})
handle('dragon:save-file',async(event,payload)=>{trusted(event);if(typeof payload?.text!=='string'||payload.text.length>100_000_000)throw Error('导出内容无效');const selection=await dialog.showSaveDialog(window,{defaultPath:String(payload.name??'导出.txt').replace(/[<>:"/\\|?*]/g,'_')});if(selection.canceled)return false;writeFileSync(selection.filePath,payload.text,'utf8');return true})
ipcMain.on('dragon:window',(event,action)=>{try{if(window.isDestroyed())return;trusted(event);if(typeof action==='string'&&action.startsWith('language:'))return updateLanguage(action.slice(9));if(action==='minimize')window.minimize();if(action==='maximize')window.isMaximized()?window.unmaximize():window.maximize();if(action==='close')window.close()}catch(error){console.error('窗口操作失败',error.name)}})
// Work-area dimensions are logical pixels, so taskbars and desktop scaling are respected.
const area=screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
const width=Math.max(1,Math.min(1200,Math.floor(area.width*.9)))
const height=Math.max(1,Math.min(760,Math.floor(area.height*.88)))
window=new BrowserWindow({x:area.x+Math.floor((area.width-width)/2),y:area.y+Math.floor((area.height-height)/2),width,height,minWidth:Math.min(1000,width),minHeight:Math.min(600,height),show:false,title:tr('龙娘代写'),icon:join(root,'dist/dragon-mark.png'),backgroundColor:'#f6f3fb',frame:false,webPreferences:{additionalArguments:['--dragon-kind='+updateKind,'--dragon-locale='+systemLocale],preload:join(root,'apps/desktop/preload.cjs'),contextIsolation:true,nodeIntegration:false,sandbox:true}})
if(process.env.DRAGON_SMOKE==='1')window.webContents.session.webRequest.onBeforeRequest({urls:['https://api.github.com/*']},(_,respond)=>respond({cancel:true}))
window.webContents.setWindowOpenHandler(()=>({action:'deny'}))
const entryUrl=process.env.DRAGON_DEV_URL?new URL(process.env.DRAGON_DEV_URL+'/'):pathToFileURL(join(root,'dist/index.html'))
window.webContents.on('will-navigate',(event,url)=>{try{const target=new URL(url);target.hash='';target.search='';if(target.href!==entryUrl.href)event.preventDefault()}catch{event.preventDefault()}})
window.once('ready-to-show',()=>{if(process.env.DRAGON_SMOKE!=='1')window.show()})
const shutdown=createShutdownController({activity:()=>call('system.active'),close:()=>call('system.close'),choose:options=>{if(options.type==='warning')recordLiveness('shutdown-wait');return dialog.showMessageBox(window,{...options,title:tr(options.title),message:tr(options.message),detail:tr(options.detail),buttons:options.buttons.map(tr)})},hide:()=>linux?window.minimize():window.hide(),exit:forced=>{if(forced)recordLiveness('user-forced-exit');quitting=true;worker.kill();app.quit()}})
const shutdownError=error=>console.error('[shutdown]',normalizeError(error,{operation:'退出应用'}).message)
window.on('close',event=>{if(quitting)return;event.preventDefault();if(installing)return;updating?.abort();void shutdown.requestClose().catch(shutdownError)})
window.on('unresponsive',()=>{recordLiveness('renderer-unresponsive');void shutdown.rendererUnresponsive().catch(shutdownError)})
Menu.setApplicationMenu(null)
const portrait=join(root,'dist/dragon-mark.png')
// Linux desktops without a tray must keep background tasks reachable.
if(!linux&&existsSync(portrait)){tray=new Tray(nativeImage.createFromPath(portrait).resize({width:24,height:24}));updateLanguage(language);tray.on('double-click',()=>{if(!window.isDestroyed())window.show()})}
if(process.env.DRAGON_DEV_URL)await window.loadURL(process.env.DRAGON_DEV_URL)
else await window.loadFile(join(root,'dist/index.html'))
app.on('before-quit',()=>{if(!quitting){quitting=true;worker?.kill()}})
}).catch(error=>{const failure=normalizeError(error,{operation:'软件启动'});console.error(failure.message);dialog.showErrorBox(failure.title,failure.summary);app.quit()})
}
