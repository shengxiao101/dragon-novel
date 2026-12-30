import {chapterName} from '../novel-contracts/chapter-title.mjs'
import {createWorkspaceIndex,workspaceChapter} from './workspace-index.mjs'
import {existsSync,mkdirSync,readFileSync,writeFileSync,renameSync,cpSync,readdirSync,lstatSync,rmSync,openSync,closeSync,createReadStream,createWriteStream,realpathSync} from 'node:fs'
import {join,resolve,relative,sep,basename,dirname,isAbsolute} from 'node:path'
import {randomUUID,createHash} from 'node:crypto'
import {DatabaseSync,backup} from 'node:sqlite'
import {once} from 'node:events'
import {finished} from 'node:stream/promises'
import {Zip,ZipDeflate,strToU8} from 'fflate'
import {createWorkflowStore,migrateRuntimeToSqlite,createWorkflowSqliteRepository} from '../project-store/index.mjs'
import {createWorkflowService,PREPARATION_PHASES,createWorkflowGenerator,responseRefusalCode} from '../novel-domain/index.mjs'
import {createConnectionService} from '../provider-gateway/index.mjs'
import {createDesktopProseDeletion} from './prose-deletion.mjs'
import {projectRefusedProse} from '../novel-domain/legacy/src/host/prose-refusal-projection.js'
import {importWorldbook,saveWorldbook,listWorldbooks,loadWorldbook} from '../novel-domain/legacy/src/compat/worldbook-import.js'
import {bindWorldbook,unbindWorldbook,listBindings} from '../novel-domain/legacy/src/host/worldbook-binding.js'
import {creationOriginCard} from '../novel-domain/legacy/src/lib/creation-origin.js'
import {createFileImportService} from '../novel-domain/legacy/src/host/workshop-file-import.js'
import {errorFromRecord,normalizeError,isNormalOutcome} from '../app-errors/index.mjs'
import {createPromptAudit} from './prompt-audit.mjs'
import {cardExcerpt} from '../card-presentation/index.mjs'
import {createBookIdeation} from './book-ideation.mjs'
import {commandOutcome,commandReceipt} from './command-outcome.mjs'
import {createPresetLibrary,MAX_PRESET_ARCHIVE_BYTES} from './preset-library.mjs'
import {readWorldbookEdit,saveWorldbookEdit} from './worldbook-editing.mjs'
import {createCharacterImportService} from './character-import.mjs'
import {createProseProgress} from './prose-progress.mjs'
import {deleteResource,assertOwnedDirectory} from './resource-deletion.mjs'
const json=(file,fallback)=>existsSync(file)?JSON.parse(readFileSync(file,'utf8')):fallback
const atomic=(file,value)=>{const tmp=`${file}.${randomUUID()}.tmp`;writeFileSync(tmp,JSON.stringify(value,null,2));renameSync(tmp,file)}
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex')
const allowedActions=new Set(['start','preview-task','resume','pause','stop','improve-candidates','adopt-cards','reparse-candidates','edit-draft','save-prose','check-prose','save-card','delete-card','edit-candidate','delete-candidate','complete-phase','review-phase','review-impact-phase','confirm-preparation','confirm-scale','save-prose-validation','generate-unit-memory','save-unit-memory','character-save','character-cast','character-roster','character-prepare','character-apply','character-portrait-prompt','character-stop','portrait-start','portrait-stop','discard-candidates','supplement','recover','preview-delete-prose','delete-prose','units','recheck','continue-draft'])
export async function createDesktopService({home,credentials,onEvent=()=>{},generate:injectedGenerate,networkFetch}={}){
  mkdirSync(home,{recursive:true});mkdirSync(join(home,'works'),{recursive:true})
  const lockFile=join(home,'.instance.lock');let lock
  const acquireLock=()=>{
    const fd=openSync(lockFile,'wx')
    try{writeFileSync(fd,JSON.stringify({pid:process.pid}));return fd}
    catch(error){closeSync(fd);rmSync(lockFile,{force:true});throw error}
  }
  try{lock=acquireLock()}catch(error){
    if(error.code!=='EEXIST')throw error
    const readOwner=()=>{try{return json(lockFile,null)?.pid}catch(error){if(!(error instanceof SyntaxError))throw error}}
    let pid=readOwner()
    if(!Number.isSafeInteger(pid)||pid<=0){
      // Allow the process that just won wx to finish writing its PID.
      await new Promise(resolve=>setTimeout(resolve,150))
      pid=readOwner()
    }
    if(Number.isSafeInteger(pid)&&pid>0){
      try{process.kill(pid,0);throw Error('此资料库已由另一个龙娘代写实例打开')}catch(e){if(e.code!=='ESRCH')throw e}
    }
    rmSync(lockFile,{force:true});lock=acquireLock()
  }
  const libraryFile=join(home,'library.json'),library=()=>json(libraryFile,{version:1,works:[]})
  const journal=new DatabaseSync(join(home,'desktop.sqlite'))
  journal.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, signature TEXT NOT NULL, status TEXT NOT NULL, receipt TEXT, created_at TEXT NOT NULL); CREATE TABLE IF NOT EXISTS events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, type TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL);')
  journal.exec('CREATE TABLE IF NOT EXISTS editor_buffers (project_id TEXT NOT NULL, volume TEXT NOT NULL, number INTEGER NOT NULL, text TEXT NOT NULL, version TEXT NOT NULL, base_version TEXT, PRIMARY KEY(project_id,volume,number));')
  journal.prepare("UPDATE commands SET status='interrupted' WHERE status='pending'").run()
  const projectForRoot=root=>{
    if(!root)return null
    const id=basename(root)
    return !unavailableProjects.has(id)&&join(home,'works',id)===root&&library().works.some(w=>w.id===id)?id:null
  }
  const connections=createConnectionService({home,credentials,networkFetch,onProgress:value=>{if(closed||closing)return;const {root,...data}=value;publish(projectForRoot(root)??'', 'reconnect',data)}})
  const bookIdeation=createBookIdeation({connections})
  const activity=new Map(),requestCache=new Map(),subscriptions=new Map(),maintenance=new Set(),pendingCalls=new Map(),unavailableProjects=new Map()
  let closed=false,closing=false,closePromise,inflightCalls=0,pendingSettings=0,criticalSettingsWrites=0
  const publish=(projectId,type,data,requestId)=>{if(closed)return;const receipt=journal.prepare('INSERT INTO events (project_id,type,payload,created_at) VALUES (?,?,?,?)').run(projectId,type,JSON.stringify(type==='app-error'?data:type==='reconnect'?{requestId:data.requestId,state:data.state,attempt:data.attempt,max:data.max,delayMs:data.delayMs}:{jobId:data?.job?.id,state:data?.job?.state,number:data?.number}),new Date().toISOString());try{const delivery=onEvent({projectId,type,sequence:Number(receipt.lastInsertRowid),data,...(requestId?{requestId}:{})});if(delivery&&typeof delivery.catch==='function')delivery.catch(()=>{})}catch{/* A disconnected view must not roll back a durable command. */}}
  const report=(root,error,context={})=>{if(closed||closing||isNormalOutcome(error))return;const projectId=projectForRoot(root)??context.projectId??'';publish(projectId,'app-error',normalizeError(error,{...context,projectId}))}
  async function projectlessModelCall(method,input,execute){
    try{return await execute(input)}catch(error){
      if(closing||closed||isNormalOutcome(error))throw error
      const record=normalizeError(error,{method,stage:method,requestId:input.requestId})
      // Keep the same ID on the event and the IPC reply so the UI shows one card.
      try{publish('','app-error',record)}catch{/* A journal error does not replace the model failure. */}
      throw errorFromRecord(record)
    }
  }
  const publishWorkspace=(projectId,requestId)=>{
    const subscription=subscriptions.get(projectId)
    const data=view(projectId,subscription?.query??{})
    if(subscription){
      subscription.previous=hash(data)
      subscription.dirty=false
    }
    publish(projectId,'workspace',data,requestId)
  }
  const proseProgress=createProseProgress({emit:event=>{if(!closed&&!closing)return onEvent(event)}})
  const presets=createPresetLibrary({db:journal,works:()=>library().works,checkProject:rootOf,
    canDelete:id=>{
      const root=join(home,'works',id)
      if(maintenance.has(id)||activity.has(root)||workflow.isBusy(root))throw Error('使用此预设的作品正在运行任务或备份，请稍后再删除')
    }})
  const presetLibrary={
    resolve:({root,taskType,override})=>{
      const projectId=projectForRoot(root)
      if(!projectId)throw Error('找不到预设所属作品')
      return presets.resolve(projectId,taskType,override)
    },
    read:presets.read,
  }
  const baseGenerate=injectedGenerate??createWorkflowGenerator({connections,presetLibrary})
  const generate=async function*(input,token){
    if(closed||closing)throw Object.assign(Error('应用服务正在关闭'),{code:'CANCELLED'})
    const projectId=projectForRoot(input.root)
    const record=projectId?promptAudit.begin(projectId,input):null
    const progress=proseProgress.begin(projectId,input)
    const subscription=progress&&subscriptions.get(projectId)
    if(subscription)subscription.dirty=true
    let failure
    try{for await(const chunk of baseGenerate(input,token)){if(closed)return;record?.chunk(chunk);progress?.chunk(chunk);if(projectId&&chunk.requestDispatched)publish(projectId,'generation',{number:input.number,kind:input.kind,phase:input.phase,dispatched:true});yield chunk}}
    catch(error){failure=error;throw error}
    finally{progress?.end(failure,token?.cancelled);if(!closed)record?.end(failure??(token?.cancelled?Object.assign(Error('已取消'),{code:'CANCELLED'}):null))}
  }
  if(baseGenerate.freeze)generate.freeze=baseGenerate.freeze
  generate.tracksDispatch=baseGenerate.tracksDispatch
  const files=createFileImportService(),characterImports=createCharacterImportService({files})
  files.readPromptSource=(root,id,expectedHash)=>characterImports.materialize(root,id,expectedHash)
  const workflow=createWorkflowService({generate,home,files,assertEditorTargets,onError:report,acquireActivity:(root,kind,id)=>{if(activity.has(root))throw Error('此作品已有运行任务');activity.set(root,id);return()=>{
    activity.delete(root)
    const subscription=subscriptions.get(basename(root))
    if(subscription)subscription.dirty=true
  }}})
  const proseDeletion=createDesktopProseDeletion({journal,workflow,rootOf})
  // Character files are sources only. Formal characters are created by explicit candidate adoption.
  function workRoot(id){
    if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id))throw Error('作品不存在')
    if(unavailableProjects.has(id))throw Error('作品暂时无法打开：'+unavailableProjects.get(id))
    return join(home,'works',id)
  }
  function rootOf(id){
    if(!library().works.some(w=>w.id===id))throw Error('作品不存在')
    return workRoot(id)
  }
  const promptAudit=createPromptAudit({journal,rootOf})
  const index=createWorkspaceIndex()
  function recover(root,id,{startup=false}={}){
    const repository=createWorkflowSqliteRepository(root)
    try{
      if(startup){
        const progress=repository.readShelfProgress(p=>!responseRefusalCode(p.text))
        if(progress){index.update(id,progress,progress[0]);return}
      }
      const state=repository.read()
      const latest=repository.db.prepare('SELECT volume,chapter_number AS number FROM prose WHERE adopted=1 ORDER BY updated_at DESC,volume DESC,chapter_number DESC LIMIT 1').get()
      index.update(id,(state.prose??[]).filter(p=>p.adopted&&!responseRefusalCode(p.text)),latest)
      let changed=false
      for(const task of state.jobs??[])if(task.state==='running'){
        task.state=task.validationPolicy?'paused':'interrupted'
        task.reason='应用上次意外退出，已保留片段；请确认后恢复'
        changed=true
      }
      if(changed)repository.write({...state,revision:(state.revision??0)+1})
    }finally{repository.close()}
  }
  for(const work of library().works){try{const root=workRoot(work.id);if(!existsSync(root))throw Error('作品目录已不存在');migrateRuntimeToSqlite(root);proseDeletion.recover(work.id);recover(root,work.id,{startup:true})}catch(error){unavailableProjects.set(work.id,error.message)}}
  function currentBuffer(projectId,buffer,currentVersion){
    if(!buffer||(buffer.base_version??null)===(currentVersion??null))return buffer
    // Superseded editor text is discarded, never archived or restored.
    journal.prepare('DELETE FROM editor_buffers WHERE project_id=? AND volume=? AND number=? AND version=?').run(projectId,buffer.volume,buffer.number,buffer.version)
    return null
  }
  function assertEditorTargets(root,volume,numbers){
    if(!numbers.length)return
    const projectId=basename(root)
    const buffers=journal.prepare('SELECT number FROM editor_buffers WHERE project_id=? AND volume=? AND number BETWEEN ? AND ? ORDER BY number')
      .all(projectId,volume,Math.min(...numbers),Math.max(...numbers))
    for(const {number} of buffers){
      if(numbers.includes(number)&&readChapter({projectId,volume,number}).buffer)throw Error(`第 ${number} 章有本地草稿，请先保存正文`)
    }
  }
  function readChapter(input){
    const root=rootOf(input.projectId),volume=workflow.volumeInfo(root,input.volume)
    if(!volume||!Number.isInteger(input.number)||input.number<1||input.number>volume.chapterCount)throw Error('章节范围无效')
    // Read one indexed chapter, rather than loading every task and snapshot.
    const item=projectRefusedProse(workflow.readProseRange(root,{volume:input.volume,start:input.number,end:input.number,includeDrafts:true})[0]??{number:input.number,volume:input.volume,text:'',version:null})
    const buffer=currentBuffer(input.projectId,journal.prepare('SELECT * FROM editor_buffers WHERE project_id=? AND volume=? AND number=?').get(input.projectId,input.volume,input.number),item.version)
    const {history,...current}=item
    return {...(buffer?{number:buffer.number,volume:buffer.volume,text:buffer.text,version:buffer.version,baseVersion:buffer.base_version,buffer:true}:current),deletionVersion:proseDeletion.chapterVersion(input.projectId,input.volume,input.number)}
  }
  function exportProse(input){
    const root=rootOf(input.projectId),start=Number(input.start??1),end=Number(input.end??1995)
    if(!Number.isInteger(start)||!Number.isInteger(end)||start<1||end<start||end>1995)throw Error('导出章节范围无效')
    const includeDrafts=input.includeDrafts===true,prose=workflow.readProseRange(root,{volume:input.volume,start,end,includeDrafts})
    // Match chapter.read and workspace.read: a saved domain draft can be the
    // editor's current source. Adopted-only exports omit every kind of draft.
    const versions=new Map(prose.map(p=>[`${p.volume}:${p.number}`,p.version??null]))
    const buffers=includeDrafts?journal.prepare('SELECT volume,number,text,version,base_version FROM editor_buffers WHERE project_id=?').all(input.projectId)
      .filter(b=>(!input.volume||b.volume===input.volume)&&b.number>=start&&b.number<=end)
      .filter(b=>currentBuffer(input.projectId,b,versions.get(`${b.volume}:${b.number}`))):[]
    const edits=new Set(buffers.map(b=>`${b.volume}:${b.number}`))
    const items=[...prose.filter(p=>!responseRefusalCode(p.text)&&!edits.has(`${p.volume}:${p.number}`)),...buffers].sort((a,b)=>a.volume.localeCompare(b.volume)||a.number-b.number)
    if(!items.length)throw Error('所选范围没有正文')
    const store=createWorkflowStore(root),work=library().works.find(w=>w.id===input.projectId)
    const sections=[`# ${work.title}`]
    let volumeSuffix=''
    store.withReadSnapshot(()=>{
      const volumes=store.read().volumes
      if(input.volume&&volumes.length>1)volumeSuffix=`-第${volumes.findIndex(v=>v.id===input.volume)+1}卷`
      let currentVolume,chapters=[]
      for(const p of items){
        if(p.volume!==currentVolume){
          currentVolume=p.volume
          const index=volumes.findIndex(v=>v.id===currentVolume),volume=volumes[index]
          sections.push(`## ${volume?.title??volume?.name??`第${index+1}卷`}`)
          chapters=volume?store.catalogue(currentVolume).chapters:[]
        }
        const chapterNumber=`第${p.number}章`
        const savedTitle=chapters[p.number-1]?.title
        const title=chapterName(savedTitle,p.number)
        sections.push(title?`### ${chapterNumber} · ${title}`:`### ${chapterNumber}`,p.text)
      }
    })
    return {name:`${work.title}${volumeSuffix}-${start}-${end}.md`,text:sections.join('\n\n')}
  }
  function view(projectId,params={}){
    const root=rootOf(projectId),snapshot=workflow.read(root,{volume:params.volume??'volume-01',skipPointContext:true,overview:true,...params})
    const {prose=[],job,cards=[],memoryStatus,compiledContext,facts,bufferHistory,catalogue,transactions,adoptedProse=[],...rest}=snapshot
    const metadata=library().works.find(w=>w.id===projectId)
    const memoryValidity=new Map((memoryStatus?.cards??[]).map(card=>[card.id,card.valid]))
    const buffers=journal.prepare('SELECT volume,number,text,version,base_version FROM editor_buffers WHERE project_id=?').all(projectId)
    const proseIndex=index.chapters(prose,buffers,(buffer,version)=>currentBuffer(projectId,buffer,version))
    const progress=index.update(projectId,adoptedProse)
    const chapterTitles=params.kind==='prose'?catalogue?.chapters.map(c=>c.title??''):undefined
    return {...rest,metadata,progress,chapterTitles,adoptedProse:adoptedProse.map(({volume,number,adopted})=>({volume,number,adopted})),proseDeletionVersion:proseDeletion.projectVersion(projectId),viewScope:{volume:params.volume??'volume-01',...(params.phase?{phase:params.phase}:{}),...(params.kind?{kind:params.kind}:{}),...(params.jobId?{jobId:params.jobId}:{})},cards:cards.map(card=>{const {id,type,title,scope,volume,number,status,version,blueprintSlot,characterId}=card;return {id,type,title,scope,volume,number,status,version,blueprintSlot,characterId,...(type==='character'&&card.sourceId?{sourceId:card.sourceId,sourceTitle:card.sourceTitle}:{}),excerpt:cardExcerpt(card),...(type==='unit-memory'?{memoryValid:memoryValidity.get(id)===true}:{})}}),memoryStatus:memoryStatus?{jobs:memoryStatus.jobs?.map(({id,volume,number,state,reason,code,attempt})=>({id,volume,number,state,reason,code,attempt}))}:undefined,prose:proseIndex,job:job?{...job,...(job.source?{source:{id:job.source.id,name:job.source.name,kind:job.source.kind,hash:job.source.hash}}:{}),chapters:job.chapters?.map(workspaceChapter)}:null}
  }
  function watch(projectId,query={}){
    const root=rootOf(projectId)
    const busy=()=>activity.has(root)||workflow.isBusy(root)
    const current=subscriptions.get(projectId)
    // An explicit workspace.read already returned this snapshot. Only poll
    // while work is in flight or once after it finished between ticks.
    if(current){
      current.query=query
      current.wasBusy=busy()
      current.dirty=false
      current.previous=null
      return
    }
    const subscription={query,timer:null,dirty:false,wasBusy:busy(),previous:null}
    const timer=setInterval(()=>{
      if(closed||closing||maintenance.has(projectId))return
      try{
        const running=busy()
        if(!running&&!subscription.wasBusy&&!subscription.dirty)return
        // Streaming text has a dedicated event. Read once per new stage, not
        // once a second while waiting for the next part of the same response.
        if(running&&!subscription.dirty&&proseProgress.isStreaming(projectId))return
        // Desktop events contain full UI summaries. The legacy patch protocol
        // hashes the complete runtime (including history) and isn't consumed here.
        const data=view(projectId,subscription.query),signature=hash(data)
        subscription.wasBusy=running
        subscription.dirty=false
        if(signature!==subscription.previous){
          subscription.previous=signature
          publish(projectId,'workspace',data)
        }
      }catch(error){report(null,error,{projectId,operation:'读取作品',id:`watch:${projectId}:${hash(error.message)}`})}
    },1000)
    timer.unref?.()
    subscription.timer=timer
    subscriptions.set(projectId,subscription)
  }
  const methods={
    'prose-progress.read':input=>{rootOf(input.projectId);return proseProgress.read(input)},
    'library.ideate':input=>projectlessModelCall('library.ideate',input,bookIdeation.generate),
    'library.cancel-ideation':input=>bookIdeation.cancel(input),
    'library.list':()=>({works:library().works.map(work=>unavailableProjects.has(work.id)?{...work,unavailable:true,issue:unavailableProjects.get(work.id)}:{...work,progress:index.progress(work.id)}),phases:PREPARATION_PHASES,version:'0.1.0'}),
    'library.read':input=>{const work=library().works.find(w=>w.id===input.projectId);if(!work)throw Error('作品不存在');return {...work,version:hash(work)}},
    'library.update':input=>{
      const doc=library(),work=doc.works.find(w=>w.id===input.projectId)
      if(!work||hash(work)!==input.expectedVersion)throw Error('作品信息已变化，请重新打开后修改')
      const title=String(input.title??'').trim(),idea=String(input.idea??''),genre=String(input.genre??'未分类').trim()
      if(!title||title.length>80||idea.length>20000||genre.length>80)throw Error('请填写有效的作品名称、简介和题材')
      Object.assign(work,{title,idea,genre,updatedAt:new Date().toISOString()});const root=rootOf(work.id);atomic(join(root,'.novel-workshop/creation.json'),{...json(join(root,'.novel-workshop/creation.json'),{}),title,idea});atomic(libraryFile,doc);return {ok:true,work}
    },
    'library.delete':input=>{
      const doc=library(),work=doc.works.find(w=>w.id===input.projectId)
      if(!work||hash(work)!==input.expectedVersion)throw Error('作品信息已变化，请重新确认删除')
      if(!/^[a-f0-9-]{36}$/.test(work.id))throw Error('作品标识无效')
      const root=join(home,'works',work.id)
      if(activity.has(root)||workflow.isBusy(root)||(pendingCalls.get(work.id)??0)>1||maintenance.has(work.id))throw Error('作品仍有任务或操作在运行，请结束后再删除')
      if(existsSync(root))assertOwnedDirectory(join(home,'works'),root)
      workflow.releaseProject(root)
      try{if(existsSync(root))rmSync(root,{recursive:true,force:true})}catch(error){workflow.restoreProject(root);throw error}
      clearInterval(subscriptions.get(work.id)?.timer);subscriptions.delete(work.id);index.remove(work.id)
      presets.forget(work.id)
      proseDeletion.forget(work.id)
      proseProgress.clear(work.id)
      doc.works=doc.works.filter(w=>w.id!==work.id);atomic(libraryFile,doc);unavailableProjects.delete(work.id)
      journal.prepare('DELETE FROM prompt_audit WHERE project_id=?').run(work.id);promptAudit.clear();journal.prepare('DELETE FROM editor_buffers WHERE project_id=?').run(work.id);journal.prepare('DELETE FROM events WHERE project_id=?').run(work.id)
      journal.prepare('DELETE FROM commands WHERE id LIKE ?').run(work.id+':%')
      for(const key of requestCache.keys())if(key.startsWith(work.id+':'))requestCache.delete(key)
      return {ok:true,deleted:true}
    },
    'library.create':async input=>{
      const title=String(input.title??'').trim(),idea=String(input.idea??'').trim()
      if(!title||title.length>80||idea.length>20000)throw Error('请填写作品名称（最多80字）与有效的创作想法')
      const volumeCount=Number(input.volumeCount??1),chapterCount=Number(input.chapterCount??120)
      if(!Number.isInteger(volumeCount)||volumeCount<1||volumeCount>99||!Number.isInteger(chapterCount)||chapterCount<15||chapterCount>1995||chapterCount%15)throw Error('卷数为1–99，每卷章节为15–1995且为15的倍数')
      const work={id:randomUUID(),title,idea,genre:String(input.genre??'未分类'),createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),volumeCount,chapterCount}
      const root=join(home,'works',work.id);for(const dir of ['story-bible','main','memory'])mkdirSync(join(root,dir),{recursive:true})
      try{const store=createWorkflowStore(root);store.initialize({volumeCount,chapterCount});store.confirmScale();store.saveCard(creationOriginCard(work));mkdirSync(join(root,'.novel-workshop'),{recursive:true});atomic(join(root,'.novel-workshop/creation.json'),{title,idea});migrateRuntimeToSqlite(root);const doc=library();doc.works.push(work);atomic(libraryFile,doc);watch(work.id);return work}catch(error){rmSync(root,{recursive:true,force:true});throw error}
    },
    'workspace.read':input=>{const data=view(input.projectId,input.query??{});watch(input.projectId,input.query??{});return data},
    'workflow.write':async input=>{
      if(!allowedActions.has(input.input?.action))throw Error('不支持此工作流操作')
      if(input.input.action==='save-prose'&&(input.input.deletionVersion??null)!==proseDeletion.chapterVersion(input.projectId,input.input.volume,input.input.number))throw Error('本章曾被删除，请重新读取后再保存')
      const requestId=input.requestId;if(!requestId||typeof requestId!=='string'||requestId.length>150)throw Error('操作缺少有效请求标识')
      const key=`${input.projectId}:${requestId}`,signature=hash(input.input)
      if(requestCache.has(key)){const cached=requestCache.get(key);if(cached.signature!==signature)throw Error('同一请求标识不能重复用于不同操作');return cached.promise}
      const previous=journal.prepare('SELECT * FROM commands WHERE id=?').get(key)
      if(previous){if(previous.signature!==signature)throw Error('请求标识与原操作不一致');if(previous.status==='completed')return JSON.parse(previous.receipt);if(previous.status!=='interrupted'||input.input.action!=='adopt-cards')throw Error('上次操作已中断或失败，请先查看任务记录，再使用新的操作标识重试')}
      rootOf(input.projectId)
      journal.prepare("INSERT INTO commands (id,signature,status,created_at) VALUES (?,?,?,?) ON CONFLICT(id) DO UPDATE SET status='pending'").run(key,signature,'pending',new Date().toISOString())
      const synchronize=()=>{const subscription=subscriptions.get(input.projectId);if(subscription)subscription.dirty=true;try{publishWorkspace(input.projectId,requestId)}catch(error){try{report(null,error,{projectId:input.projectId,operation:'刷新作品'})}catch{}}}
      const promise=Promise.resolve().then(()=>input.input.action==='preview-delete-prose'?proseDeletion.preview(input.projectId,input.input):input.input.action==='delete-prose'?proseDeletion.remove(input.projectId,input.input):workflow.write(rootOf(input.projectId),input.input,'dragon-desktop')).then(raw=>{
        const result=commandOutcome(raw,{projectId:input.projectId,method:'workflow.write',...input.input,requestId,errorId:requestId,id:`command:${key}`})
        if(closed)return result
        const receipt=JSON.stringify(commandReceipt(result))
        journal.prepare("UPDATE commands SET status='completed',receipt=? WHERE id=?").run(receipt,key)
        synchronize()
        // Partial commits must expose identical progress and error fields on replay.
        return result.outcome==='partial'?JSON.parse(receipt):result
      }).catch(error=>{if(!closed){journal.prepare("UPDATE commands SET status='failed' WHERE id=?").run(key);synchronize()}throw error})
        .finally(()=>requestCache.delete(key))
      // Only in-flight callers share the promise. Finished commands replay the
      // journal receipt and release the full result, including prompt snapshots.
      requestCache.set(key,{signature,promise})
      return promise
    },
    'prompt-audit.list':input=>promptAudit.list(input),
    'prompt-audit.read':input=>input.view==='compare'?promptAudit.compare(input):input.view==='summary'?promptAudit.summary(input):input.view==='result'?promptAudit.result(input):promptAudit.page(input),
    'prompt-audit.preview':input=>workflow.read(rootOf(input.projectId),{auditPreviewId:input.previewId}),
    'workflow.inspect':input=>workflow.read(rootOf(input.projectId),input.query),
    'events.read':input=>journal.prepare('SELECT sequence,type,payload,created_at AS createdAt FROM events WHERE project_id=? AND sequence>? ORDER BY sequence LIMIT 100').all((rootOf(input.projectId),input.projectId),Math.max(0,Number(input.afterSequence)||0)),
    'chapter.read':readChapter,
    'chapter.save':async input=>{
      const conflict=message=>{if(input.reloadOnConflict===true)return {ok:true,reloaded:true,chapter:readChapter(input)};throw Error(message)}
      if((input.deletionVersion??null)!==proseDeletion.chapterVersion(input.projectId,input.volume,input.number))return conflict('本章曾被删除，请重新读取后再保存')
      const root=rootOf(input.projectId),snapshot=workflow.read(root,{volume:input.volume,skipPointContext:true,overview:true})
      if(!snapshot.volumes.find(v=>v.id===input.volume)||!Number.isInteger(input.number)||input.number<1||input.number>snapshot.volumes.find(v=>v.id===input.volume).chapterCount)throw Error('章节范围无效')
      if(typeof input.text!=='string'||!input.text.trim()||Buffer.byteLength(input.text)>4*1024*1024)throw Error('正文不能为空或超过4 MiB')
      const buffer=journal.prepare('SELECT * FROM editor_buffers WHERE project_id=? AND volume=? AND number=?').get(input.projectId,input.volume,input.number)
      if(buffer&&buffer.version!==input.expectedVersion)return conflict('编辑缓冲版本已变化，请重新读取')
      const formal=snapshot.prose.find(p=>p.volume===input.volume&&p.number===input.number),base=buffer?buffer.base_version:input.expectedVersion??null
      if((formal?.version??null)!==base)return conflict('正文版本已变化，请重新读取')
      if(snapshot.workflowGate?.preparationComplete){
        const result=await workflow.write(root,{action:'save-prose',volume:input.volume,number:input.number,text:input.text,expectedVersion:base,adopt:true},'dragon-desktop')
        if(result?.ok===false)throw Error(result.reason??'正文保存失败')
        const adopted=snapshot.adoptedProse.filter(p=>p.volume!==input.volume||p.number!==input.number)
        index.update(input.projectId,[...adopted,result.prose],result.prose)
        if(!closed)journal.prepare('DELETE FROM editor_buffers WHERE project_id=? AND volume=? AND number=?').run(input.projectId,input.volume,input.number)
        return {...result,buffer:false}
      }
      const version=hash(input.text);journal.prepare('INSERT INTO editor_buffers (project_id,volume,number,text,version,base_version) VALUES (?,?,?,?,?,?) ON CONFLICT(project_id,volume,number) DO UPDATE SET text=excluded.text,version=excluded.version').run(input.projectId,input.volume,input.number,input.text,version,base)
      return {ok:true,buffer:true,version}
    },
    'card.read':input=>{const root=rootOf(input.projectId),card=createWorkflowStore(root).getCard(input.cardId);return card?.type==='unit-memory'?{...card,expectedSourceVersions:workflow.read(root,{memorySources:true,volume:card.volume,number:card.number}).sourceVersions}:card},
    'card.delete-preview':input=>workflow.read(rootOf(input.projectId),{deleteCardPreview:input.cardId}),
    'characters.import-preview':input=>characterImports.preview(rootOf(input.projectId),input),
    'characters.import-confirm':input=>characterImports.commit(rootOf(input.projectId),input),
    'characters.import-state':input=>workflow.read(rootOf(input.projectId),{characterImportState:true,volume:input.volume,jobId:input.jobId}),
    'characters.sources':input=>characterImports.list(rootOf(input.projectId)),
    'characters.source':input=>characterImports.read(rootOf(input.projectId),input.sourceId),
    ...presets.methods,
    'worldbooks.list':input=>({books:listWorldbooks(rootOf(input.projectId)),bindings:listBindings(rootOf(input.projectId))}),
    'worldbooks.import':input=>{if(Buffer.byteLength(input.text??'')>20*1024*1024)throw Error('世界书文件不能超过20 MiB');const root=rootOf(input.projectId),book=importWorldbook(JSON.parse(input.text.replace(/^\uFEFF/,'')),{sourceName:input.name,rawText:input.text.replace(/^\uFEFF/,'')});const saved=saveWorldbook(root,book);if(input.bind!==false)bindWorldbook(root,{scope:'project',bookId:saved.bookId});return {id:saved.bookId}},
    'worldbooks.read':input=>loadWorldbook(rootOf(input.projectId),input.bookId),
    'worldbooks.edit-read':input=>readWorldbookEdit(rootOf(input.projectId),input.bookId),
    'worldbooks.save':input=>saveWorldbookEdit(rootOf(input.projectId),input),
    'worldbooks.delete':input=>{const root=rootOf(input.projectId);if(activity.has(root)||workflow.isBusy(root))throw Error('作品任务仍在运行，请结束后再删除世界书');return deleteResource(root,{kind:'worldbook',id:input.bookId,expectedRevision:input.expectedRevision})},
    'worldbooks.bind':input=>(input.enabled===false?unbindWorldbook:bindWorldbook)(rootOf(input.projectId),{scope:'project',bookId:input.bookId}),
    'comfy.read':()=>workflow.read(null,{comfy:true}),
    'comfy.save':input=>workflow.write(null,{action:'comfy-save',config:input.config,expectedRevision:input.expectedRevision}),
    'comfy.test':input=>workflow.write(null,{action:'comfy-test',url:input.url}),
    'portrait.image':input=>{
      if(typeof input.cardId!=='string'||!input.cardId||typeof input.imageId!=='string'||!input.imageId)throw Error('请选择角色立绘')
      return workflow.read(rootOf(input.projectId),{portraitCardId:input.cardId,imageOnly:true,imageId:input.imageId})
    },
    'portrait.read':input=>{if(typeof input.cardId!=='string'||!input.cardId)throw Error('请选择角色卡');const root=rootOf(input.projectId);return {...workflow.read(root,{portraitCardId:input.cardId,portraitVersion:input.portraitVersion}),...workflow.read(root,{charactersOnly:true,portraitPromptCardId:input.cardId})}},
    'settings.read':()=>connections.read(),
    'settings.save':input=>connections.save(input),
    'settings.test':input=>connections.test(input,'dragon-desktop'),
    'settings.models':input=>connections.models(input),
    'settings.model-limits':input=>connections.modelLimits(input),
    'settings.probe':input=>projectlessModelCall('settings.probe',input,connections.probe),
    'settings.cancel':input=>connections.cancelRequest(input),
    'export.prose':exportProse,
    'prose.delete-preview':input=>proseDeletion.preview(input.projectId,input),
    'prose.delete':input=>{const result=proseDeletion.remove(input.projectId,input);publishWorkspace(input.projectId);return result},
    'diagnostics.read':()=>({compiler:json(new URL('../prompt-compiler/dist/manifest.json',import.meta.url)),storage:'SQLite WAL',runtime:process.versions,activeTasks:activity.size}),
  }
  async function importProject(source){
    if(closing||closed)throw Error('应用服务正在关闭')
    if(lstatSync(resolve(source)).isSymbolicLink())throw Error('请选择实际作品目录，不能导入链接')
    const sourceRoot=realpathSync(source),worksRoot=realpathSync(join(home,'works'))
    const inside=(parent,child)=>{const path=relative(parent,child);return !isAbsolute(path)&&path!=='..'&&!path.startsWith('..'+sep)}
    if(inside(worksRoot,sourceRoot)||inside(sourceRoot,worksRoot))throw Error('请选择应用资料库以外的旧作品目录')
    if(!existsSync(join(sourceRoot,'.novel-workshop/workflow-v2/project.json')))throw Error('未找到小说工坊作品索引，请选择作品根目录')
    const files=[];const scan=(dir,prefix='')=>{for(const entry of readdirSync(dir,{withFileTypes:true})){if(['node_modules','.git'].includes(entry.name))continue;const full=join(dir,entry.name),rel=join(prefix,entry.name),stat=lstatSync(full);if(stat.isSymbolicLink())throw Error('导入目录含链接，请先整理为普通文件');if(entry.name.endsWith('.lock'))throw Error('作品存在运行锁，请关闭旧插件任务后导入');if(stat.isDirectory())scan(full,rel);else files.push({rel,size:stat.size,mtime:stat.mtimeMs})}};scan(sourceRoot)
    const id=randomUUID(),root=join(worksRoot,id);mkdirSync(root,{recursive:true})
    try{for(const file of files)cpSync(join(sourceRoot,file.rel),join(root,file.rel),{recursive:true});for(const file of files){const stat=lstatSync(join(sourceRoot,file.rel));if(stat.size!==file.size||stat.mtimeMs!==file.mtime)throw Error('源作品在复制期间发生变化，请停止旧插件任务后重试')}
      const archive=json(join(root,'.dragon-archive.json'),null)
      const presetFile=join(root,'.dragon-presets.json')
      if(existsSync(presetFile)&&lstatSync(presetFile).size>MAX_PRESET_ARCHIVE_BYTES)throw Error('预设备份过大')
      const presetSnapshot=json(presetFile,null)
      if(archive)for(const entry of archive.files??[]){if(typeof entry.path!=='string'||entry.path.startsWith('/')||entry.path.split(/[\\/]/).some(p=>!p||p==='..'||p==='.')||!existsSync(join(root,entry.path)))throw Error('备份清单无效');const digest=createHash('sha256').update(readFileSync(join(root,entry.path))).digest('hex');if(digest!==entry.sha256)throw Error('备份内容校验失败，未导入')}
      const store=createWorkflowStore(root),project=store.read();migrateRuntimeToSqlite(root);recover(root,id);const creation=json(join(root,'.novel-workshop/creation.json'),{}),work={id,title:creation.title??basename(sourceRoot),idea:creation.idea??'',genre:typeof archive?.workGenre==='string'?archive.workGenre:'导入作品',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString(),volumeCount:project.volumes.length,chapterCount:project.volumes[0]?.chapterCount??120};const doc=library();doc.works.push(work)
      const auditRows=json(join(root,'.dragon-prompt-audit.json'),[])
      if(!Array.isArray(auditRows)||auditRows.length>100000)throw Error('备份请求目录格式无效')
      for(const old of auditRows){if(!old||typeof old.id!=='string'||typeof old.startedAt!=='string')throw Error('备份请求目录无效');const row={...old,id:randomUUID(),projectId:id};journal.prepare('INSERT INTO prompt_audit(id,project_id,job_id,started_at,payload) VALUES(?,?,?,?,?)').run(row.id,id,row.jobId??null,row.startedAt,JSON.stringify(row))}
      for(const buffer of json(join(root,'.dragon-editor-buffers.json'),[])){if(!project.volumes.some(v=>v.id===buffer.volume&&Number.isInteger(buffer.number)&&buffer.number>0&&buffer.number<=v.chapterCount)||typeof buffer.text!=='string'||hash(buffer.text)!==buffer.version)throw Error('备份草稿校验失败');journal.prepare('INSERT INTO editor_buffers (project_id,volume,number,text,version,base_version) VALUES (?,?,?,?,?,?)').run(id,buffer.volume,buffer.number,buffer.text,buffer.version,buffer.base_version??null)}
      promptAudit.restoreProject(id,root)
      // These files describe the immutable import archive, not the live work.
      // Consuming them once prevents stale checksums/buffers/indexes from being
      // replayed if the edited work is later moved as an ordinary directory.
      for(const name of ['.dragon-archive.json','.dragon-presets.json','.dragon-editor-buffers.json','.dragon-prompt-audit.json'])rmSync(join(root,name),{force:true})
      presets.restore(id,presetSnapshot,()=>atomic(libraryFile,doc));watch(id);return work
    }catch(error){journal.prepare('DELETE FROM prompt_audit WHERE project_id=?').run(id);journal.prepare('DELETE FROM editor_buffers WHERE project_id=?').run(id);rmSync(root,{recursive:true,force:true});throw error}
  }
  async function exportProject(projectId,destination){
    if(closing||closed)throw Error('应用服务正在关闭')
    const root=rootOf(projectId),destinationPath=join(realpathSync(dirname(resolve(destination))),basename(destination)),inside=relative(realpathSync(root),destinationPath)
    if(!inside||(!inside.startsWith('..'+sep)&&inside!=='..'&&!isAbsolute(inside)))throw Error('备份文件不能保存在当前作品目录中')
    if(activity.has(root)||workflow.isBusy(root)||pendingCalls.has(projectId)||maintenance.has(projectId))throw Error('请先等待当前作品的任务或操作完成再备份')
    proseDeletion.recover(projectId)
    maintenance.add(projectId);const temporary=`${destination}.${randomUUID()}.tmp`
    let output,completion,zip,sqliteSnapshot
    try{
      const repository=createWorkflowSqliteRepository(root)
      try{
        // The archive excludes WAL sidecars. A pinned reader can leave committed
        // chapters in the WAL even though the checkpoint returned without throwing.
        const checkpoint=repository.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
        if(checkpoint.busy || checkpoint.log!==checkpoint.checkpointed){
          sqliteSnapshot=join(home,`.dragon-backup-${randomUUID()}.sqlite`)
          await backup(repository.db,sqliteSnapshot)
        }
      }finally{repository.close()}
      output=createWriteStream(temporary,{flags:'wx'});completion=finished(output);completion.catch(()=>{});const files=[];let failure=null
      output.on('error',error=>{failure=error;zip?.terminate()})
      zip=new Zip((error,data,final)=>{if(error){failure=error;output.destroy(error);return}output.write(data);if(final)output.end()})
      const drain=async()=>{
        if(failure)throw failure
        if(output.writableNeedDrain)await once(output,'drain')
        if(failure)throw failure
      }
      const append=async(name,chunks)=>{
        const item=new ZipDeflate(name,{level:1}),digest=createHash('sha256')
        let size=0
        zip.add(item);await drain()
        for await(const chunk of chunks){
          digest.update(chunk);size+=chunk.length;item.push(chunk,false)
          await drain()
        }
        item.push(new Uint8Array(),true);await drain()
        files.push({path:name,size,sha256:digest.digest('hex')})
      }
      const visit=async(dir,prefix='')=>{for(const entry of readdirSync(dir,{withFileTypes:true})){const full=join(dir,entry.name),name=prefix+entry.name;if(lstatSync(full).isSymbolicLink())throw Error('作品目录含链接，无法安全备份');if(entry.name.endsWith('.lock')||entry.name.endsWith('-wal')||entry.name.endsWith('-shm')||entry.name.startsWith('.dragon-'))continue;if(entry.isDirectory())await visit(full,name+'/');else {
        const file=sqliteSnapshot&&name==='.novel-workshop/workflow-v2/state.sqlite'?sqliteSnapshot:full
        await append(name,createReadStream(file))
      }}}
      const presetSnapshot=presets.archive(projectId)
      if(presetSnapshot.slots.length)await append('.dragon-presets.json',[strToU8(JSON.stringify(presetSnapshot))])
      await visit(root);await append('.dragon-prompt-audit.json',[strToU8(JSON.stringify(journal.prepare('SELECT payload FROM prompt_audit WHERE project_id=? ORDER BY started_at').all(projectId).map(r=>JSON.parse(r.payload))))]);await append('.dragon-editor-buffers.json',[strToU8(JSON.stringify(journal.prepare('SELECT volume,number,text,version,base_version FROM editor_buffers WHERE project_id=?').all(projectId)))])
      const workGenre=library().works.find(work=>work.id===projectId)?.genre
      const manifest=new ZipDeflate('.dragon-archive.json',{level:1});zip.add(manifest);await drain();manifest.push(strToU8(JSON.stringify({version:1,application:'龙娘代写',createdAt:new Date().toISOString(),workGenre,files})),true);await drain();zip.end();await completion;renameSync(temporary,destination);return {ok:true,files:files.length}
    }catch(error){zip?.terminate();output?.destroy();await completion?.catch(()=>{});rmSync(temporary,{force:true});throw error}finally{
      maintenance.delete(projectId)
      if(sqliteSnapshot)rmSync(sqliteSnapshot,{force:true})
    }
  }
  async function call(method,input={}){
    if(closing||closed)throw Error('应用服务正在关闭')
    if(!Object.hasOwn(methods,method))throw Error('未知应用接口')
    if(input.projectId&&maintenance.has(input.projectId))throw Error('作品正在备份，请稍后再操作')
    const id=input.projectId,settingsWrite=['settings.save','settings.test','settings.models','settings.model-limits','settings.probe','comfy.save','comfy.test'].includes(method),criticalWrite=['settings.save','comfy.save'].includes(method)
    inflightCalls++;if(settingsWrite)pendingSettings++;if(criticalWrite)criticalSettingsWrites++;if(id)pendingCalls.set(id,(pendingCalls.get(id)??0)+1)
    try{if(id&&!method.startsWith('prompt-audit.')&&!['library.delete','library.read','prose-progress.read'].includes(method))proseDeletion.recover(id);const result=await methods[method](input);return method==='chapter.read'?{...result,deletionVersion:proseDeletion.chapterVersion(id,input.volume,input.number)}:result}finally{inflightCalls--;if(settingsWrite)pendingSettings--;if(criticalWrite)criticalSettingsWrites--;if(id){const count=pendingCalls.get(id)-1;if(count)pendingCalls.set(id,count);else pendingCalls.delete(id)}}
  }
  async function close(){
    if(closePromise)return closePromise;closing=true;workflow.beginClose();bookIdeation.dispose();connections.dispose();proseProgress.dispose()
    closePromise=(async()=>{
    for(const subscription of subscriptions.values())clearInterval(subscription.timer)
    while(maintenance.size||criticalSettingsWrites)await new Promise(resolve=>setTimeout(resolve,25))
    const deadline=Date.now()+4000;while((activity.size||inflightCalls)&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,25))
    workflow.dispose();characterImports.dispose();files.dispose();closed=true;journal.close();if(lock!==undefined){closeSync(lock);rmSync(lockFile,{force:true});lock=undefined}
    })()
    return closePromise
  }
  return {call,importProject,exportProject,close,rootOf,presetLibrary,activeCount:()=>activity.size+pendingCalls.size+maintenance.size+pendingSettings+bookIdeation.activeCount()}
}
