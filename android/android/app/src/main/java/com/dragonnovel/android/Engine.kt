package com.dragonnovel.android

import android.content.Context
import kotlinx.coroutines.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/** Android coordinates tasks; all scope/gate/compiler/candidate rules are the locked desktop sources. */
class Engine private constructor(context:Context){
 internal val context=context.applicationContext
 internal val dispatcher=Executors.newSingleThreadExecutor{r->Thread(r,"dragon-engine")}.asCoroutineDispatcher()
 val scope=CoroutineScope(SupervisorJob()+dispatcher)
 internal val repo=ProjectRepository(this.context)
 internal val presets=SharedPresets(this)
 internal suspend fun preferences():JSONObject {
  val saved=repo.setting("preferences")
  if(!saved.has("generalGenerationRules"))saved.put("generalGenerationRules",compiler.invoke(obj("operation" to "default-rules")).getString("generalGenerationRules"))
  return saved
 }
 internal val presetTransfer=ResourceTransfer()
 internal val worldbookTransfer=ResourceTransfer(worldbook=true)
 internal val compiler=CompilerRuntime(this.context,dispatcher)
 internal val vault=CredentialVault(this.context)
 internal val network=NativeTransport{prefix->compiler.invoke(obj("operation" to "prose-refusal","text" to prefix)).nullString("code")}
 private val mutex=Mutex()
 private val active=mutableMapOf<String,Job>()
 private val pauses=mutableSetOf<String>()
 private val stopped=mutableMapOf<String,Pair<String,String>>()
 internal val creationProgress=CreationProgress()
 internal fun pauseBoundary(id:String){if(id in pauses)throw CancellationException("完成当前请求后暂停")}
 var onEvent:((JSONObject)->Unit)?=null
 internal val liveProse=LiveProse { event -> onEvent?.invoke(event) }
 private var recovered=false
 companion object { @Volatile private var instance:Engine?=null;fun get(context:Context):Engine=instance ?: synchronized(this){instance ?: Engine(context).also{instance=it}} }
 internal fun publish(project:String,type:String,data:JSONObject){val event=repo.event(project,type,data);try{onEvent?.invoke(event)}catch(_:Exception){}}
 internal fun assertIdle(project:String){requireApp(!repo.hasRunningJob(project),"PROJECT_BUSY","请先停止当前作品的任务")}
 internal fun candidateOptions(project:JSONObject,task:JSONObject):JSONObject =
  task.selectExcept().apply{
   when(optString("phase")){
    "P0","P1"->{remove("planningVersion");remove("planningSchemaVersion")}
    else->{remove("blueprintVersion");remove("blueprintSchemaVersion")}
   }
   put("characterIdentities",JSONArray(project.array("cards").objects().filter{it.optString("type")=="character"}.map{
    obj("id" to it.optString("characterId"),"name" to it.optJSONObject("character")?.optJSONObject("state")?.optString("name",it.optString("title")),
     "aliases" to it.optJSONObject("character")?.optJSONObject("state")?.array("aliases"))
   }))
  }
 internal fun formalProse(project:String)=repo.formalChapters(project)
 private data class ResumeKey(val projectId:String,val projectChanges:Long,val formalChanges:Long,val preferences:Any?,val models:Any?)
 private var cachedResume:Pair<ResumeKey,String>?=null
 internal fun resumeSources(project:String):String{
  val key=ResumeKey(project,repo.projectChanges,repo.formalChanges,repo.setting("preferences").opt("version"),repo.setting("models").opt("revision"))
  cachedResume?.takeIf{it.first==key}?.let{return it.second}
  val fingerprint=sha(obj("projectVersion" to repo.projectCore(project).getString("version"),
   "prose" to JSONArray(repo.formalViews(project).map{obj("id" to it.getString("id"),"version" to it.opt("version"))}),
   "preferences" to key.preferences,"models" to key.models).toString())
  if(!repo.inTransaction())cachedResume=key to fingerprint
  return fingerprint
 }
 internal suspend fun sourceRuntime(project:JSONObject,task:JSONObject):JSONObject{
  val kind=task.optString("kind")
  if(kind=="work-suggestion"||kind=="portrait-prompt"&&task.optJSONObject("characterReference")?.has("state")==true)return obj("prose" to JSONArray())
  val id=project.getString("id")
  val rows=workflowRuntime(id,emptyList()).array("prose").objects()
  val volume=task.getString("volume")
  val number=if(kind=="preparation")1 else task.optInt("number",task.optInt("chapter",1))
  val start=(number-1)/15*15+1
  // Two complete units plus preceding chapters in the current unit, across volumes.
  val window=mutableMapOf<Pair<String,Int>,JSONObject>()
  if(kind!="unit-memory"&&kind!="portrait-prompt"){
   var remaining=30+number-start
   val volumes=project.array("volumes").objects().sortedBy{it.getString("id").substringAfter('-').toIntOrNull() ?: 0}
   for(index in volumes.indexOfFirst{it.getString("id")==volume} downTo 0){
    if(remaining<=0)break
    val v=volumes[index];val key=v.getString("id")
    val last=if(key==volume)number-1 else v.getInt("chapterCount")
    val first=maxOf(1,last-remaining+1)
    if(last>=first)for(chapter in repo.formalRange(id,key,first,last))window[key to chapter.getInt("number")]=chapter
    remaining-=last-first+1
   }
  }
  val result=JSONArray()
  for(row in rows){
   val chapter=window[row.getString("volume") to row.getInt("number")]
   result.put(if(chapter==null)row else row.selectExcept().put("text",chapter.getString("text")))
  }
  return obj("prose" to result,"mobileIndex" to true)
 }
 private data class GateState(val projectId:String,val change:Long,val formalChange:Long,val formal:String,val running:String)
 private var cachedGate:Pair<GateState,JSONObject>?=null
 private var workspaceCore:Triple<String,Long,JSONObject>?=null
 private val workspaceEpoch=uuid()
 private val refusalRules by lazy{compiler.manifest().getString("refusalRulesHash")}
 private fun runningJobs(jobs:List<JSONObject>)=JSONArray(jobs.filter{it.optString("state")=="running"}.map{
  obj("kind" to it.opt("kind"),"phase" to it.opt("phase"),"volume" to it.opt("volume"),"state" to it.opt("state"))
 })
 private var formalIndex:Triple<String,Long,JSONArray>?=null
 internal suspend fun workflowRuntime(id:String,jobs:List<JSONObject> = repo.jobs(id)):JSONObject{
  val revision=repo.formalChanges
  fun state(prose:JSONArray)=obj("jobs" to runningJobs(jobs),"prose" to prose,"transactions" to JSONArray())
  if(!repo.inTransaction())formalIndex?.takeIf{it.first==id&&it.second==revision}?.let{return state(it.third)}
  val rows=repo.workflowChapters(id)
  val batch=mutableListOf<ProjectRepository.FormalRow>()
  var texts=JSONArray()
  var units=0
  suspend fun classify(){
   if(batch.isEmpty())return
   val result=compiler.invoke(obj("operation" to "workflow-classify","texts" to texts))
   for((index,row) in batch.withIndex())row.summary.put("refused",result.getJSONArray("refused").getBoolean(index)).put("hasText",result.getJSONArray("hasText").getBoolean(index)).put("refusalRules",refusalRules)
   repo.cacheChapterRefusals(id,batch)
   batch.clear();texts=JSONArray();units=0
  }
  for(row in rows){
   if(row.summary.optString("refusalRules")==refusalRules&&row.summary.has("refused")&&row.summary.has("hasText"))continue
   val current=repo.chapter(id,row.volume,row.number)
   val formal=if(current.optBoolean("adopted"))current else current.optJSONObject("formal")
   val text=formal?.optString("text").orEmpty()
   if(units+text.length>512*1024||batch.size>=80)classify()
   batch.add(row);texts.put(text);units+=text.length
  }
  classify()
  val prose=JSONArray(rows.map{it.summary.selectExcept("refusalRules")})
  if(!repo.inTransaction()&&repo.formalChanges==revision)formalIndex=Triple(id,revision,prose)
  return state(prose)
 }
 internal suspend fun gate(project:JSONObject,jobs:List<JSONObject> = repo.jobs(project.getString("id"))):JSONObject {
  val id=project.getString("id")
  val change=repo.projectChanges
  val chapterChange=repo.formalChanges
  val running=runningJobs(jobs).toString()
  val previous=cachedGate?.takeIf{it.first.projectId==id&&it.first.change==change&&it.first.running==running}
  if(previous!=null&&previous.first.formalChange==chapterChange)return previous.second
  val state=workflowRuntime(id,jobs)
  val key=GateState(id,change,chapterChange,state.getJSONArray("prose").toString(),running)
  if(previous!=null&&previous.first.formal==key.formal){
   cachedGate=key to previous.second
   return previous.second
  }
  val value=compiler.invoke(obj("operation" to "gate","project" to compilerProject(project),"runtime" to state,"workflowSummaries" to true))
  cachedGate=key to value
  return value
 }
 // Read-only. Routes, titles, workflow checks and autosaves share the current
 // workspace snapshot. Never expose a mutable repository object to a caller.
 private fun workspaceSnapshot(id:String):JSONObject {
  if(repo.inTransaction())return repo.projectCore(id)
  val revision=repo.projectChanges
  return workspaceCore?.takeIf{it.first==id&&it.second==revision}?.third
   ?: repo.projectCore(id).also{workspaceCore=Triple(id,revision,it)}
 }
 internal fun chapterTitles(input:JSONObject):JSONObject {
  val project=workspaceSnapshot(input.getString("projectId"))
  val volume=input.getString("volume")
  val count=project.array("volumes").objects().firstOrNull{it.optString("id")==volume}?.optInt("chapterCount")
   ?: throw AppFailure("CHAPTER_RANGE","分卷不存在")
  val titles=JSONObject()
  for(card in project.array("cards").objects()){
   if(card.optString("type")!="chapter-collection"||card.optString("volume")!=volume)continue
   for(entry in card.array("chapters").objects()){
    val number=entry.optInt("number")
    val title=entry.optString("title").trim()
    if(number in 1..count&&title.isNotEmpty()){
     val end=title.offsetByCodePoints(0,minOf(80,title.codePointCount(0,title.length)))
     titles.put(number.toString(),title.substring(0,end))
    }
   }
  }
  return obj("titles" to titles)
 }
 private fun checkChapter(project:JSONObject,input:JSONObject){requireApp(project.array("volumes").objects().any{it.getString("id")==input.optString("volume")&&input.optInt("number") in 1..it.getInt("chapterCount")},"CHAPTER_RANGE","章节范围无效")}
 suspend fun call(envelope:JSONObject):JSONObject=withContext(dispatcher){if(envelope.optString("method")=="settings.cancel"){network.cancel(envelope.getJSONObject("input").getString("requestId"));return@withContext obj("ok" to true)};mutex.withLock{
  requireApp(envelope.optInt("bridgeVersion")==1,"BRIDGE_VERSION","应用桥版本不兼容")
  val method=envelope.getString("method");val input=envelope.optJSONObject("input") ?: JSONObject();val id=envelope.getString("requestId")
  requireApp(id.matches(Regex("[a-f0-9-]{36}")),"REQUEST_ID","请求标识无效")
  if(!recovered){
   repo.recover()
   recovered=true
  }
  if(method.startsWith("presets.")||method.startsWith("archive.")||method=="library.read"||method=="prompt.preview"||method=="workflow.start")presets.ensure()
  val read=method.endsWith(".read")||method.endsWith(".list")||method.endsWith("-preview")||method in setOf("capabilities","library.list","workspace.read","chapter.read","settings.read","job.read","events.read","diagnostics.read","prompt.preview","settings.models","export.prose","prompt-audit.export","presets.export","worldbooks.export","presets.save-part","worldbooks.save-part")
  if(method=="settings.cancel"){network.cancel(input.getString("requestId"));return@withLock obj("ok" to true)}
  if(!read){val signature=sha(envelope.toString());val old=repo.command(id);if(old!=null){requireApp(old.getString("signature")==signature,"COMMAND_MISMATCH","相同请求标识对应了不同操作");requireApp(old.optString("status")=="completed","COMMAND_INTERRUPTED","上次操作状态未确定，请重新读取作品后操作");return@withLock old.getJSONObject("receipt")};repo.beginCommand(id,signature)}
  try{val result=dispatch(method,input);if(!read)repo.finishCommand(id,result);result}catch(e:Throwable){if(!read)repo.finishCommand(id,obj("error" to obj("code" to if(e is AppFailure)e.errorCode else "ENGINE_ERROR","message" to (e.message ?: "操作失败"))));throw e}
 }}
 private suspend fun dispatch(method:String,input:JSONObject):JSONObject=when(method){
  "capabilities"->obj("archives" to true,"bridgeVersion" to 1,"platform" to "android","nativeStorage" to true,"compiler" to true,"background" to "foreground-service-with-checkpoints","desktopArchive" to true,"version" to BuildConfig.VERSION_NAME)
  "diagnostics.read"->obj("compiler" to compiler.manifest(),"storage" to "SQLite WAL","activeTasks" to active.size)
  "events.read"->obj("events" to repo.events(input.optLong("after")))
  "prose-progress.read"->liveProse.read(input)
  "library.list"->obj("works" to JSONArray(repo.shelf()))
  "library.create"->{
   val title=input.optString("title").trim();val genre=input.optString("genre","未分类").trim().ifEmpty{"未分类"};val count=input.optInt("chapterCount",120);val volumes=input.optInt("volumeCount",1)
   requireApp(genre.length<=80,"INPUT","题材最多 80 字")
   requireApp(title.length in 1..80&&count in 15..1995&&count%15==0&&volumes in 1..100,"INPUT","请填写书名、卷数和15的倍数章节数")
   val projectId=uuid();val list=JSONArray((1..volumes).map{obj("id" to "volume-${it.toString().padStart(2,'0')}","title" to "第${it}卷","chapterCount" to count)})
   val origin=compiler.invoke(obj("operation" to "creation-origin","title" to title,"idea" to input.optString("idea"))).put("version",uuid())
   val project=obj("id" to projectId,"title" to title,"idea" to input.optString("idea"),"genre" to genre,"volumes" to list,"cards" to JSONArray().put(origin),"scale" to obj("locked" to true,"volumeCount" to volumes,"volumes" to list),"version" to uuid(),"updatedAt" to now())
   repo.transaction{repo.saveProject(project);publish(projectId,"workspace",JSONObject())};obj("work" to project)
  }
  "export.prose"->ResourceService(this).exportProse(input)
  "workspace.read"->{
   val id=input.getString("projectId")
   val revision=repo.workspaceRevision(id)
   if(input.optLong("knownRevision",-1)==revision)obj("unchanged" to true,"revision" to revision)
   else{
    val projectChanges=repo.projectChanges
    val chapterChanges=repo.chapterChanges
    val project=workspaceSnapshot(id)
    val known=input.optJSONObject("knownSections")
    val sections=obj("project" to "$workspaceEpoch:$id:$projectChanges","chapters" to "$workspaceEpoch:$id:$chapterChanges")
    val jobs=repo.jobs(id)
    val output=obj("revision" to revision,"sectionVersions" to sections,"jobs" to JSONArray(jobs))
    if(known?.opt("project")!=sections.opt("project"))output.put("project",workspaceProject(project))
    if(known?.opt("chapters")!=sections.opt("chapters"))output.put("chapters",JSONArray(repo.chapterSummaries(id)))
    output.put("workflowGate",gate(project,jobs))
   }
  }
  "chapter.titles.read"->chapterTitles(input)
  "chapter.read"->{
   val p=workspaceSnapshot(input.getString("projectId"))
   checkChapter(p,input)
   val volume=input.getString("volume")
   val number=input.getInt("number")
   val chapter=repo.chapter(p.getString("id"),volume,number)
   if(input.optBoolean("textOnly"))obj("text" to chapter.getString("text"))
   else {
    val result=if(input.optBoolean("editorOnly"))obj("text" to chapter.getString("text"),"version" to chapter.opt("version")) else chapter
    result.put("deletionVersion",p.optJSONObject("chapterDeletions")?.opt("$volume:$number"))
   }
  }
  "chapter.save"->{val projectId=input.getString("projectId");assertIdle(projectId);val p=workspaceSnapshot(projectId);checkChapter(p,input);val old=repo.chapter(projectId,input.getString("volume"),input.getInt("number"));requireApp((p.optJSONObject("chapterDeletions")?.nullString("${input.getString("volume")}:${input.getInt("number")}"))==input.nullString("expectedDeletionVersion"),"VERSION_CONFLICT","此章节曾被删除，请重新打开后编辑");requireApp(old.nullString("version")==input.nullString("expectedVersion"),"VERSION_CONFLICT","正文版本已变化，请读取最新版")
   val text=input.optString("text");requireApp(text.length<=1024*1024,"INPUT","单章正文超过限制")
   val prepared=gate(p).array("volumes").objects().first{it.getString("id")==input.getString("volume")}.optBoolean("preparationComplete")
   val value=old.selectExcept("text").put("text",text).put("version",sha(text)).put("adopted",prepared&&text.isNotBlank()).put("updatedAt",now())
   if(!value.optBoolean("adopted")&&old.optBoolean("adopted"))value.put("formal",old);if(value.optBoolean("adopted"))value.remove("formal")
   val summary=repo.chapterSummary(value)
   val workflowChanged=value.optBoolean("adopted")&&(!old.optBoolean("adopted")||old.optString("version")!=value.optString("version"))
   val update=obj("chapter" to summary,"workflowChanged" to workflowChanged)
   repo.transaction{repo.saveChapter(projectId,value,formalChanged=workflowChanged);publish(projectId,"chapter",update)}
   if(input.optBoolean("summaryOnly"))update.put("version",value.getString("version")) else value
  }
  "settings.read"->settingsView()
  "settings.save"->{requireApp(active.isEmpty(),"MODEL_BUSY","创作期间请先暂停任务再修改模型连接");val old=repo.setting("models");requireApp(input.nullString("revision")==old.nullString("revision"),"VERSION_CONFLICT","模型设置已更新，请重新打开")
   val profiles=input.array("profiles");requireApp(profiles.length()<=128,"INPUT","模型配置过多");val ids=mutableSetOf<String>()
   val changes=mutableMapOf<String,String>();val providers=mutableMapOf<String,String>()
   for(p in profiles.objects()){
    requireApp(p.optString("id").matches(Regex("[a-zA-Z0-9-]{1,80}"))&&ids.add(p.getString("id")),"INPUT","模型标识无效或重复")
    val provider=credentialId(p);requireApp(provider.matches(Regex("[a-zA-Z0-9-]{1,80}")),"INPUT","供应商标识无效")
    val uri=try{java.net.URI(p.optString("baseUrl"))}catch(_:Exception){null}
    requireApp(uri!=null&&uri.scheme in listOf("http","https")&&uri.host!=null&&uri.userInfo==null&&uri.query==null&&uri.fragment==null&&p.optString("baseUrl").length<2000,"INPUT","模型地址无效")
    requireApp(p.optString("model").isNotBlank()&&p.optString("protocol") in listOf("chat-completion","text-completion")&&p.optLong("timeout",120) in 15..3600&&p.optLong("contextLimit") in 512L..1000000000L&&p.optDouble("contextLimit")==p.optInt("contextLimit").toDouble()&&p.optDouble("outputReserve")==p.optInt("outputReserve").toDouble()&&p.optInt("outputReserve") in 1 until p.optInt("contextLimit"),"INPUT","模型、协议或预算无效")
    val signature=obj("baseUrl" to p.getString("baseUrl"),"protocol" to p.getString("protocol"),"allowInsecureHttp" to p.optBoolean("allowInsecureHttp")).toString()
    requireApp(!providers.containsKey(provider)||providers[provider]==signature,"INPUT","同一供应商的地址和协议必须一致");providers[provider]=signature
    val secret=if(p.optBoolean("clearKey"))"" else p.nullString("apiKey")?.takeIf{it.isNotEmpty()}
    if(secret!=null){requireApp(!changes.containsKey(provider)||changes[provider]==secret,"INPUT","同一供应商密钥不一致");changes[provider]=secret}
    for(k in listOf("apiKey","clearKey","configured"))p.remove(k)
   }
   val defaults=input.optJSONObject("defaults") ?: JSONObject();for(k in defaults.keys())requireApp(defaults.optString(k).isEmpty()||defaults.getString(k) in ids,"INPUT","默认用途引用了已删除模型")
   for((provider,key) in changes)vault.set(provider,key)
   repo.saveSetting("models",obj("profiles" to profiles,"defaults" to (input.optJSONObject("defaults") ?: JSONObject()),"revision" to uuid()));settingsView()
  }
  "settings.test"->{val p=input.getJSONObject("profile");val key=if(p.optBoolean("clearKey"))"" else p.nullString("apiKey")?.takeIf{it.isNotEmpty()} ?: vault.resolve(credentialId(p));val wire=obj("model" to p.getString("model"),"messages" to JSONArray().put(obj("role" to "user","content" to "Reply OK.")),"max_tokens" to 256);if(p.optString("protocol")=="text-completion")wire.put("prompt","Reply OK.") else if(p.optBoolean("requestStreamUsage",true))wire.put("stream_options",obj("include_usage" to true));val result=network.generate(input.optString("requestId",uuid()),p,key,wire,{},{});obj("ok" to true,"text" to result.optString("text"))}
  "settings.models"->{val p=input.getJSONObject("profile");val key=if(p.optBoolean("clearKey"))"" else p.nullString("apiKey")?.takeIf{it.isNotEmpty()} ?: vault.resolve(credentialId(p));network.models(p,key,input.optString("requestId",uuid()))}
  "prompt.preview"->{val previewInput=input.copy();val previewTask=input.getJSONObject("task").copy();if(previewTask.optString("kind")=="prose"&&repo.projectCore(input.getString("projectId")).optJSONObject("validationPolicy")?.optBoolean("chapterOutline")==true)previewInput.put("task",previewTask.put("kind","prose-outline"));val prepared=prepare(previewInput);val previewId=uuid();val value=obj("id" to previewId,"prepared" to prepared,"taskHash" to taskHash(input));repo.saveSetting("preview:${input.getString("projectId")}",value);PromptAuditPage.read(prepared,JSONObject()).put("mobilePreview",obj("id" to previewId,"input" to input,"expectedDeletionVersion" to repo.projectCore(input.getString("projectId")).optJSONObject("chapterDeletions")?.opt("${input.getJSONObject("task").optString("volume")}:${input.getJSONObject("task").optInt("number")}"),"expectedChapterVersion" to if(input.getJSONObject("task").optString("kind")=="prose")repo.chapter(input.getString("projectId"),input.getJSONObject("task").getString("volume"),input.getJSONObject("task").getInt("number")).opt("version")else null))}
  "workflow.start"->start(input)
  "job.read"->{val id=input.getString("jobId");val j=if(input.optBoolean("summaryOnly"))repo.jobDetails(id) else repo.job(id);requireApp(j.getString("projectId")==input.getString("projectId"),"NOT_FOUND","任务不属于本作品");j}
  "workflow.pause"->{val j=repo.job(input.getString("jobId"));requireApp(j.getString("projectId")==input.getString("projectId")&&j.optString("state")=="running","STATE","当前任务不可暂停");requestPause(j);obj("ok" to true)}
  "workflow.stop"->{val j=repo.job(input.getString("jobId"));requireApp(j.getString("projectId")==input.getString("projectId"),"NOT_FOUND","任务不属于本作品");stop(j.getString("id"),"paused","作者已暂停；恢复将重新发送未完成请求");obj("ok" to true)}
  "workflow.resume"->{val j=repo.job(input.getString("jobId"));requireApp(j.getString("projectId")==input.getString("projectId")&&j.optString("state") in listOf("paused","interrupted","failed"),"STATE","当前任务不可恢复");if(j.optString("kind")=="portrait")PortraitService(this).dispatch("portrait.start",j.getJSONObject("originalInput").copy().put("resumeJobId",j.getString("id")))else if(j.optString("kind")=="unit-memory")ResourceService(this).dispatch("memory.generate",j.getJSONObject("originalInput"))!! else start(j.getJSONObject("originalInput").copy().apply{put("resumeJobId",j.getString("id"));remove("previewId");if(j.getString("kind")=="prose"){val t=getJSONObject("task");put("expectedChapterVersion",repo.chapter(j.getString("projectId"),t.getString("volume"),t.getInt("number")).opt("version"))}})}
  "candidates.adopt"->ResourceService(this).adopt(input)
  "phase.skip"->{val p=repo.project(input.getString("projectId"));assertIdle(p.getString("id"));val phase=input.getString("phase");requireApp(phase in listOf("P2","P3"),"PHASE","只有人物与世界阶段可明确无需新增");compiler.invoke(obj("operation" to "check-allowed","project" to compilerProject(p),"runtime" to workflowRuntime(p.getString("id")),"workflowSummaries" to true,"task" to obj("kind" to "preparation","phase" to phase,"volume" to input.getString("volume"))))
   val completions=p.optJSONObject("phaseCompletions") ?: JSONObject();completions.put("${input.getString("volume")}:$phase",obj("skipped" to true));p.put("phaseCompletions",completions);saveProject(p);obj("ok" to true)}
  "card.save"->ResourceService(this).saveCard(input)
  else->ResourceService(this).dispatch(method,input) ?: throw AppFailure("METHOD_UNSUPPORTED","未知操作：$method")
 }
 internal suspend fun worldbookCommit(p:JSONObject,diff:JSONObject?){if(diff!=null)p.put("worldbookState",compiler.invoke(obj("operation" to "worldbook-commit","state" to p.optJSONObject("worldbookState"),"diff" to diff)).getJSONObject("state"))}
 internal suspend fun projectWithImports(id:String):JSONObject {
  val project=repo.project(id)
  val legacy=project.array("worldbooks").objects().any{!it.has("format")&&!it.has("importProjectionError")}||
   project.array("presets").objects().any{!it.has("rawBytes")&&!it.has("importProjectionError")}
  if(legacy&&!repo.hasRunningJob(id)&&ResourceService(this).restoreLegacyImports(project)){
   project.put("importProjectionVersion",1)
   repo.saveProject(project)
  }
  return project
 }
 internal fun saveProject(p:JSONObject){p.put("version",uuid()).put("updatedAt",now());repo.transaction{repo.saveProject(p);publish(p.getString("id"),"workspace",JSONObject())}}
 internal fun compilerProject(p:JSONObject):JSONObject=repo.withoutResources(p)
 internal fun workspaceProject(p:JSONObject):JSONObject=compilerProject(p).apply{put("cards",JSONArray(p.array("cards").objects().map{c->JSONObject().apply{for(k in listOf("id","title","type","volume","number","scope","version","blueprintSlot","parentId","status","characterId"))if(c.has(k))put(k,c.get(k));put("content",c.optString("content").take(160))}}))}
 private fun settingsView():JSONObject {val s=repo.setting("models");for(p in s.array("profiles").objects())p.put("configured",vault.configured(credentialId(p)));return s}
 private suspend fun assertGenerationAllowed(project:JSONObject,task:JSONObject){
  compiler.invoke(obj("operation" to "check-allowed","project" to compilerProject(project),"runtime" to workflowRuntime(project.getString("id")),"workflowSummaries" to true,"task" to task,"allowCharacterSource" to true))
 }
 private var presetRuntimeFields:List<String>?=null
 private suspend fun presetForCompilation(preset:JSONObject):JSONObject {
  val fields=presetRuntimeFields ?: compiler.invoke(obj("operation" to "preset-runtime-fields")).array("keys").let{keys->
   (0 until keys.length()).map{keys.getString(it)}.also{presetRuntimeFields=it}
  }
  fun select(source:JSONObject,keys:List<String>)=JSONObject().apply{
   for(key in keys)if(source.has(key))put(key,source.get(key))
  }
  val result=select(preset,listOf("id","revision","rawHash","sourceFormat"))
  val normalized=preset.optJSONObject("normalized") ?: return result
  val body=select(normalized,fields+listOf("version","type"))
  normalized.optJSONObject("data")?.let{body.put("data",select(it,fields))}
  return result.put("normalized",body)
 }
 internal suspend fun prepare(input:JSONObject,allowRewrite:Boolean=true):JSONObject {
  val project=projectWithImports(input.getString("projectId"));val task=input.getJSONObject("task").copy();val volume=task.optString("volume","volume-01");task.put("volume",volume)
  requireApp(task.optString("kind") in listOf("preparation","prose","prose-outline","prose-validation","unit-memory","portrait-prompt","work-suggestion"),"TASK_UNSUPPORTED","当前移动引擎尚未接入此任务类型")
  if(task.optString("phase")=="P2"&&task.has("count")){
   if(task.optString("mode")=="extract")task.remove("count")
   else requireApp(task.optInt("count") in 1..150&&task.optDouble("count")==task.optInt("count").toDouble(),"INPUT","参考人数须为 1–150 的整数")
  }
  if(task.optString("kind")=="portrait-prompt")PortraitService(this).prepareTask(project,task)
  val state=sourceRuntime(project,task)
  if(task.optString("kind") in listOf("prose","prose-outline")){
   checkChapter(project,task)
   task.put("count",1);task.remove("rewriteSource");if(task.optString("mode")=="revise")task.remove("mode");val old=repo.chapter(project.getString("id"),volume,task.getInt("number"));val formal=if(old.optBoolean("adopted"))old else old.optJSONObject("formal");if(allowRewrite&&formal!=null){val source=compiler.invoke(obj("operation" to "rewrite-source","text" to formal.getString("text"),"targetLength" to task.optInt("targetLength",2500)));if(source.has("source"))task.put("rewriteSource",source.getString("source")).put("mode","revise")}
   val number=task.getInt("number")
   val formalNumbers=state.array("prose").objects().filter{it.optString("volume")==volume}.mapTo(hashSetOf()){it.optInt("number")}
   requireApp((1 until number).all(formalNumbers::contains),"HISTORY_REQUIRED","请先完成前面章节的正式正文")

  }
  if(task.optString("kind") in listOf("preparation","prose","prose-outline","prose-validation"))assertGenerationAllowed(project,task)
  task.put("workStructure",obj("volumeCount" to project.array("volumes").length(),"chapterCount" to project.array("volumes").objects().first{it.getString("id")==volume}.getInt("chapterCount")))
  if(task.has("sourceId")){val source=SourceService(this).prompt(project,task.getString("sourceId"));task.put("source",source).put("sourceText",source.getString("text")).put("characterImportVersion",1)}
  if(task.optString("kind")=="preparation"){task.put("blueprintVersion",1).put("blueprintSchemaVersion",2).put("planningVersion",1).put("planningSchemaVersion",1).put("characterGenerationVersion",1).put("incrementalVersion",1);if(task.optString("phase") in listOf("P5","P6")){val max=project.array("volumes").objects().first{it.getString("id")==volume}.getInt("chapterCount")/15;val units=task.optJSONArray("unitNumbers");if(units!=null){val values=(0 until units.length()).map{units.getInt(it)};requireApp(values.isNotEmpty()&&values.size==values.toSet().size&&values.all{it in 1..max},"INPUT","补齐单元范围无效");task.put("count",values.size)}else task.put("count",max)}}
  val settings=repo.setting("models");val profileId=input.optString("profileId").ifEmpty{settings.optJSONObject("defaults")?.let{it.optString(if(task.optString("kind")=="prose-validation")"review" else if(task.optString("kind") in listOf("prose","prose-outline"))"prose" else "setting").ifEmpty{it.optString("global")}} ?: ""};val profile=settings.array("profiles").objects().firstOrNull{it.getString("id")==profileId} ?: throw AppFailure("MODEL_REQUIRED","请先配置并选择默认模型")
  requireApp(profile.optString("model").isNotBlank(),"MODEL_REQUIRED","请填写准确的模型 ID")
  val publicProfile=profile.copy().apply{remove("baseUrl");remove("id");remove("name");remove("timeout");remove("configured");put("promptLayoutVersion",3);put("contextStrategyVersion",4);put("dynamicSystemPlacement","tail")}
  val sources=compiler.invoke(obj("operation" to "sources","project" to compilerProject(project),"runtime" to state,"task" to task))
  val role=if(task.optString("kind")=="prose-validation")"review" else if(task.optString("kind") in listOf("prose","prose-outline"))"prose" else "setting"
  val preset=PresetBindings.effective(if(project.array("presets").length()>0)project else presets.attach(project),role,task.getString("kind")) ?: compiler.invoke(obj("operation" to "builtin-preset"))
  val frozen=obj("contractVersion" to "prompt-compile-v1","task" to task,"sources" to sources,"preset" to presetForCompilation(preset),"profile" to publicProfile,"environment" to obj("time" to now(),"randomSeed" to java.security.SecureRandom().nextInt(Int.MAX_VALUE)),"outputLimit" to profile.getInt("outputReserve"))
  val books=project.array("worldbooks").objects().filter{it.optBoolean("bound")&&it.optBoolean("activationSupported")}
  if(books.isNotEmpty())frozen.put("worldbook",obj("books" to JSONArray(books.map{it.selectExcept("rawText","rawOriginal","entryIndex","history","rawEntries")}),"settings" to (project.optJSONObject("worldbookSettings") ?: JSONObject()),"state" to (project.optJSONObject("worldbookState")?.copy() ?: obj("unit" to "chapter","position" to 0,"sticky" to JSONObject(),"cooldown" to JSONObject())).apply{if(task.optString("kind") in listOf("prose","prose-outline","prose-validation"))put("position",task.optInt("number"))}))
  val preferences=preferences()
  frozen.put("generalGenerationRules",preferences.optString("generalGenerationRules"))
  val compiled=compiler.invoke(frozen)
  requireApp(compiled.has("wire")&&compiled.optBoolean("ok",true),compiled.optString("code","PROMPT_INVALID"),compiled.optString("reason","请检查预设格式及模型参数，未生成可发送的提示词"))
  requireApp(!compiled.optBoolean("blocked"),"CONTEXT_BUDGET","提示词超过模型上下文预算，请调整模型预算")
  if(task.optString("kind")=="prose-validation"){
   val wire=compiled.getJSONObject("wire")
   val available=wire.optInt("max_completion_tokens",wire.optInt("max_tokens",profile.getInt("outputReserve")))
   val length=maxOf(task.optJSONObject("validationInput")?.optJSONObject("length")?.optInt("actual") ?: 0,if(task.has("selection"))0 else task.optInt("targetLength",2500))
   requireApp(available>=(length+1)/2+512,"CONTEXT_BUDGET","校验输出预算不足，本次未发送，请调高输出预算")
  }
  if(profile.optString("protocol")=="chat-completion"&&profile.optBoolean("requestStreamUsage",true))
   compiled.getJSONObject("wire").put("stream_options",obj("include_usage" to true))
  compiled.put("routeKey",sha(obj("profileId" to profileId,"revision" to settings.opt("revision"),"model" to profile.optString("model"),"protocol" to profile.optString("protocol")).toString()))
  return obj("frozen" to frozen,"compiled" to compiled,"profileId" to profileId,"projectVersion" to project.getString("version"),"settingsRevision" to settings.opt("revision"),"importProjectionVersion" to project.optInt("importProjectionVersion"))
 }
 private suspend fun taskHash(input:JSONObject):String=compiler.invoke(obj("operation" to "hash","value" to obj("task" to input.getJSONObject("task"),"profileId" to input.optString("profileId")))).getString("hash")
 internal suspend fun start(input:JSONObject):JSONObject {
  val projectId=input.getString("projectId");assertIdle(projectId)
  val previous=input.nullString("resumeJobId")?.let{repo.job(it)}
  val preparationCheckpoint=previous?.takeIf{it.optString("kind")=="preparation"&&
   it.optJSONObject("report")!=null&&it.optJSONObject("preparationReview")!=null}
  if(previous!=null){
   requireApp(previous.getString("projectId")==projectId,"NOT_FOUND","任务不属于当前作品")
   if((previous.optJSONObject("chapterRuns")?.length() ?: 0)>0||preparationCheckpoint!=null)
    requireApp(previous.nullString("resumeSources")==resumeSources(projectId),"SOURCE_CHANGED","检查点来源已变化或无法验证，请新建创作任务；旧结果已保留")
  }
  val requested=input.getJSONObject("task");if(requested.optString("kind")=="prose"){val n=requested.getInt("number");val count=requested.optInt("count",1);val max=repo.projectCore(projectId).array("volumes").objects().first{it.getString("id")==requested.getString("volume")}.getInt("chapterCount");requireApp(count in 1..1995&&n in 1..max&&n+count-1<=max,"CHAPTER_RANGE","连续章节范围无效")}
  val checkOnly=input.optBoolean("checkOnly")
  val reviewInput=if(checkOnly){
   requireApp(requested.optString("kind")=="prose"&&requested.optInt("count",1)==1&&!input.has("previewId"),"INPUT","仅可校验单章已保存正文")
   val volume=requested.getString("volume")
   val chapter=repo.chapter(projectId,volume,requested.getInt("number"))
   val text=chapter.optString("text")
   requireApp(text.isNotBlank(),"EMPTY_CHAPTER","本章尚无可校验正文")
   val policy=(input.optJSONObject("validationPolicy") ?: repo.projectCore(projectId).optJSONObject("validationPolicy") ?: JSONObject()).copy()
   if(policy.optInt("rounds")==0)policy.put("rounds",1)
   input.copy().put("task",validationTask(requested,text,policy,1,JSONArray()))
  } else input
  val prepared=if(preparationCheckpoint!=null)preparationCheckpoint
   else if(input.has("previewId")){
   val preview=repo.setting("preview:$projectId");requireApp(preview.optString("id")==input.getString("previewId")&&preview.optString("taskHash")==taskHash(input),"PREVIEW_STALE","预览与当前表单不一致，请重新预览")
   val stored=preview.getJSONObject("prepared");val project=projectWithImports(projectId);requireApp(project.optInt("importProjectionVersion")==stored.optInt("importProjectionVersion")&&project.getString("version")==stored.getString("projectVersion")&&repo.setting("models").nullString("revision")==stored.nullString("settingsRevision"),"PREVIEW_STALE","作品或模型已变化，请重新预览")
   requireApp(stored.getJSONObject("frozen").optString("generalGenerationRules")==preferences().optString("generalGenerationRules"),"PREVIEW_STALE","通用创作规则已变化，请重新预览")
   val task=stored.getJSONObject("frozen").getJSONObject("task")
   val state=sourceRuntime(project,task)
   if(task.optString("kind")=="preparation")assertGenerationAllowed(project,task)
   val sources=compiler.invoke(obj("operation" to "sources","task" to task,"project" to compilerProject(project),"runtime" to state))
   val hashes=compiler.invoke(obj("operation" to "hash","value" to sources)).getString("hash");requireApp(hashes==compiler.invoke(obj("operation" to "hash","value" to stored.getJSONObject("frozen").getJSONObject("sources"))).getString("hash"),"PREVIEW_STALE","来源正文已变化，请重新预览");stored
  }else prepare(reviewInput)
  val requestedTask=input.getJSONObject("task");if(requestedTask.optString("kind")=="prose"){requireApp(repo.projectCore(projectId).optJSONObject("chapterDeletions")?.nullString("${requestedTask.getString("volume")}:${requestedTask.getInt("number")}")==input.nullString("expectedDeletionVersion"),"VERSION_CONFLICT","此章节曾被删除，请重新打开");requireApp(repo.chapter(projectId,requestedTask.getString("volume"),requestedTask.getInt("number")).nullString("version")==input.nullString("expectedChapterVersion"),"VERSION_CONFLICT","正文版本已变化，请读取最新版后生成")}
  val job=obj("id" to uuid(),"projectId" to projectId,"state" to "running","kind" to input.getJSONObject("task").getString("kind"),"task" to prepared.getJSONObject("frozen").getJSONObject("task").copy().put("kind",requestedTask.getString("kind")).apply{if(requestedTask.optString("kind")=="prose")put("count",requestedTask.optInt("count",1));if(checkOnly)remove("validationInput")},"originalInput" to input,"frozen" to prepared.getJSONObject("frozen"),"compiled" to prepared.getJSONObject("compiled"),"profileId" to prepared.getString("profileId"),"projectVersion" to prepared.getString("projectVersion"),"createdAt" to now(),"output" to "")
  if(checkOnly)job.put("checkOnly",true)
  job.put("compilationProjectVersion",prepared.getString("projectVersion")).put("resumeSources",resumeSources(projectId))
  previous?.optJSONObject("chapterRuns")?.let{job.put("chapterRuns",it)}
  if(preparationCheckpoint!=null){
   for(key in listOf("report","output","responseText","preparationReview","protectedFields"))if(preparationCheckpoint.has(key))job.put(key,preparationCheckpoint.get(key))
  }
  job.put("phase",job.getJSONObject("task").optString("phase")).put("volume",job.getJSONObject("task").getString("volume"))
  beginTracked(job)
  active[job.getString("id")]=scope.launch{generate(job)};return obj("job" to obj("id" to job.getString("id"),"state" to "running"))
 }
 private suspend fun generate(job:JSONObject){
  val id=job.getString("id");val projectId=job.getString("projectId");val task=job.getJSONObject("task")
  try{
   if(task.getString("kind")=="prose"){ProseCoordinator(this).run(job);return}
   if(task.getString("kind")=="preparation"){PreparationCoordinator(this).run(job);return}
   val profile=repo.setting("models").array("profiles").objects().first{it.getString("id")==job.getString("profileId")}
   creationProgress.stage(id,"等待模型响应")
   job.put("dispatched",true);repo.saveJob(job)
   val progress=StreamCheckpoint()
   val result=network.generate(id,profile,vault.resolve(credentialId(profile)),job.getJSONObject("compiled").getJSONObject("wire"),{text->withContext(dispatcher){
    job.put("output",text)
    creationProgress.receiving(id,text.length,"正在接收回复")
    if(progress.shouldSave(text)){repo.saveStreamOutput(id,text);publish(projectId,"generation",obj("jobId" to id,"characters" to text.length))}
   }},{attempt->withContext(dispatcher){
    progress.reset();job.put("output","").put("attempt",attempt);repo.saveJob(job)
    creationProgress.stage(id,"正在重新连接")
    publish(projectId,"reconnect",obj("jobId" to id,"attempt" to attempt))
   }})
   currentCoroutineContext().ensureActive()
   job.put("output",result.getString("text")).put("responseText",result.getString("text")).put("usage",result.opt("usage")).put("attemptUsages",result.opt("attemptUsages"))
   requireApp(repo.projectCore(projectId).getString("version")==job.getString("projectVersion"),"SOURCE_CHANGED","生成期间资料已变化，结果保留但未采纳")
   if(result.optBoolean("streamUsageFallback"))job.put("streamUsageFallback",true)
   if(task.optString("kind")=="portrait-prompt"){
    val draft=compiler.invoke(obj("operation" to "portrait-result","text" to result.getString("text"),"task" to task))
    requireApp(!draft.has("error"),"PORTRAIT_PROMPT",draft.optString("error"))
    job.put("portraitDraft",draft)
   }
   job.put("result",result.getString("text"))
   job.put("state","completed").put("completedAt",now());repo.transaction{repo.saveJob(job);publish(projectId,"workspace",JSONObject())}
   }catch(e:Throwable){if(e is TransportFailure)job.put("attemptUsages",e.attemptUsages)
   job.optJSONObject("preparationReview")?.takeIf{it.optString("state")!="needs-review"}?.put("state","interrupted")
   recordFailure(job,e);job.put("code",if(e is AppFailure)e.errorCode else "GENERATION_FAILED");repo.saveJob(job);publish(projectId,"workspace",JSONObject())}
  finally{finishTracked(job)}
 }
 private fun beginTracked(job:JSONObject){
  val id=job.getString("id");val projectId=job.getString("projectId")
  val title=repo.projectCore(projectId).optString("title")
  creationProgress.start(job,title)
  try{
   EngineService.begin(context)
   repo.transaction{repo.saveJob(job);publish(projectId,"workspace",JSONObject())}
  }catch(error:Throwable){
   creationProgress.finish(id)
   throw error
  }
 }
 private fun finishTracked(job:JSONObject){
  val id=job.getString("id")
  pauses.remove(id);stopped.remove(id);active.remove(id)
  val status=creationProgress.finish(id)
  try{
   status?.let{CreationNotifications.publishResult(context,it,job.optString("state"))}
  }catch(_:RuntimeException){}
 }
 private fun recordFailure(job:JSONObject,error:Throwable){
  val explicit=stopped[job.getString("id")]
  val outcome=explicit?:if(error is CancellationException)"paused" to "已暂停，未完成请求不会自动重发"
   else "failed" to (error.message ?: "生成失败")
  job.put("state",outcome.first).put("reason",outcome.second)
 }
 private fun requestPause(job:JSONObject){
  val id=job.getString("id")
  creationProgress.pausing(id)
  if(job.optString("kind")=="prose"){
   pauses.add(id);job.put("pauseRequested",true);repo.saveJob(job)
  }else stop(id,"paused","已暂停，结果片段已保留")
 }
 internal fun pauseFromNotification(id:String){scope.launch{
  if(id !in active)return@launch
  val job=repo.job(id)
  if(job.optString("state")=="running")requestPause(job)
 }}
 fun pauseAll(reason:String){scope.launch{for((id,_) in active.toMap())stop(id,"interrupted",reason)}}
 private fun stop(id:String,state:String,reason:String){
  active[id]?.let{stopped[id]=state to reason;it.cancel()}
  network.cancel(id)
  val job=repo.job(id)
  if(job.optString("state")=="running"){
   job.put("state",state).put("reason",reason);repo.saveJob(job);publish(job.getString("projectId"),"workspace",JSONObject())
  }
 }
 internal fun launchMaintenance(job:JSONObject,operation:suspend()->Unit){
  val id=job.getString("id");beginTracked(job)
  active[id]=scope.launch{
   try{operation();job.put("state","completed").put("completedAt",now())}
   catch(error:Throwable){recordFailure(job,error);if(error is TransportFailure)job.put("attemptUsages",error.attemptUsages)}
   finally{
    try{repo.saveJob(job);publish(job.getString("projectId"),"workspace",JSONObject())}
    finally{finishTracked(job)}
   }
  }
 }
 internal fun pauseTask(id:String,project:String){requireApp(repo.job(id).getString("projectId")==project,"NOT_FOUND","任务不属于当前作品");stop(id,"paused","已暂停，远端请求不会自动重发")}
 internal suspend fun closeForTest(){withContext(dispatcher){for(id in active.keys.toList()){network.cancel(id);active[id]?.cancel()};compiler.close();repo.close()};scope.cancel();dispatcher.close();synchronized(Companion){if(instance===this)instance=null}}
}
