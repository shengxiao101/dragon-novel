package com.dragonnovel.android

import android.content.Context
import org.robolectric.RuntimeEnvironment
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.first
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.*
import org.junit.Assert.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk=[34])
class EngineIntegrationTest {
 private lateinit var engine:Engine
 private lateinit var context:Context
 @Before fun setup(){context=RuntimeEnvironment.getApplication();context.deleteDatabase("dragon-mobile.sqlite");engine=Engine.get(context)}
 @After fun cleanup()=runBlocking{engine.closeForTest()}
 private suspend fun call(method:String,input:JSONObject=JSONObject(),id:String=uuid()):JSONObject=engine.call(obj("bridgeVersion" to 1,"requestId" to id,"method" to method,"input" to input))
 private suspend fun settle(project:String,id:String):JSONObject=withTimeout(30000){while(true){val job=call("job.read",obj("projectId" to project,"jobId" to id));if(job.getString("state")!="running")return@withTimeout job;delay(30)};error("unreachable")}
 @Test fun defaultsAndOrderedRulesAreAvailableBeforeCreatingABook()=runBlocking<Unit>{
  assertTrue(call("preferences.read").getString("generalGenerationRules").contains("作者"))
  call("preferences.save",obj("generalGenerationRuleEntries" to JSONArray(listOf("第一条","第二条"))))
  assertEquals("第一条\n\n第二条",call("preferences.read").getString("generalGenerationRules"))
  assertTrue(obj("derived" to obj("objectPath" to "card.md")).isDerivedEntry())
  assertFalse(obj("derived" to false).isDerivedEntry())
 }
 @Test fun globalPresetsKeepLocalBindingsAndArchiveScope()=runBlocking<Unit>{
  suspend fun book(name:String)=obj("projectId" to call("library.create",obj("title" to name,"chapterCount" to 15)).getJSONObject("work").getString("id"))
  val a=book("北海");val b=book("南海")
  fun text(n:Int)=obj("temperature" to n,"prompts" to JSONArray()).toString()
  val item=call("presets.import",a.copy().put("name","同名.json").put("text",text(1))).getJSONObject("item")
  val id=item.getString("id")
  val list=call("presets.list",b)
  assertEquals(id,list.array("items").getJSONObject(0).getString("id"))
  assertFalse(list.getJSONObject("bindings").has("project"))
  call("presets.bind",b.copy().put("presetId",id).put("scope","project").put("revision",1))
  call("presets.save",a.copy().put("presetId",id).put("expectedRevision",1).put("text",text(0)))
  assertEquals(1,PresetBindings.effective(call("library.read",b),"prose","prose")!!.getInt("revision"))
  assertEquals(2,PresetBindings.effective(call("library.read",a),"prose","prose")!!.getInt("revision"))
  val other=call("presets.import",b.copy().put("name","同名.json").put("text",text(2))).getJSONObject("item")
  assertNotEquals(id,other.getString("id"))
  assertEquals(1,call("library.read",a).array("presets").length())
  try{call("presets.delete",a.copy().put("id",id).put("expectedRevision",2));fail()}catch(e:AppFailure){assertEquals("PRESET_IN_USE",e.errorCode)}
  val archive=call("archive.export",b)
  val restored=call("archive.import",obj("token" to archive.getString("token"))).getJSONObject("work")
  assertEquals(1,restored.array("presets").length())
  assertEquals(text(1),PresetBindings.effective(restored,"prose","prose")!!.getString("rawText"))
  assertEquals(2,PresetBindings.effective(call("library.read",a),"prose","prose")!!.getInt("revision"))
 }

 @Test fun indexedSourcesMatchFullProseAcrossVolumesAndRetainMemory()=runBlocking<Unit>{
  val id=call("library.create",obj("title" to "长篇","chapterCount" to 60)).getJSONObject("work").getString("id")
  withContext(engine.dispatcher){
   val repo=engine.repo
   val vols=JSONArray().put(obj("id" to "volume-01","chapterCount" to 60)).put(obj("id" to "volume-02","chapterCount" to 60))
   val ids=JSONArray();val versions=JSONObject()
   repo.transaction{for(volume in listOf("volume-01","volume-02"))for(n in 1..60){
    val key="$volume-$n"
    if(volume=="volume-01"&&n<=15){ids.put(key);versions.put(key,"v$n")}
    repo.saveChapter(id,obj("id" to key,"volume" to volume,"number" to n,"adopted" to true,"version" to "v$n","text" to "海风吹拂。$key"))
   }}
   val memory=obj("id" to "m","type" to "unit-memory","volume" to "volume-01","number" to 1,"status" to "formal","version" to "1","content" to "灯塔","sourceChapterIds" to ids,"sourceVersions" to versions)
   val project=obj("id" to id,"volumes" to vols,"cards" to JSONArray().put(memory))
   val full=obj("prose" to JSONArray(repo.formalChapters(id)))
   for(task in listOf(obj("kind" to "prose","number" to 15),obj("kind" to "prose-validation","number" to 32),obj("kind" to "preparation","phase" to "P2"),obj("kind" to "unit-memory","unit" to 2))){
    task.put("volume","volume-02")
    val indexed=engine.sourceRuntime(project,task)
    val texts=indexed.array("prose").objects().count{it.has("text")}
    assertTrue(texts<=44)
    if(task.optString("kind")=="prose")assertEquals(44,texts)
    suspend fun collect(state:JSONObject)=engine.compiler.invoke(obj("operation" to "sources","task" to task,"project" to project,"runtime" to state))
    val sources=collect(indexed)
    assertEquals(collect(full).toString(),sources.toString())
    assertEquals("m",sources.array("memories").getJSONObject(0).getString("id"))
   }
   val large="银龙🐉。".repeat(5000)
   val digest=engine.compiler.invoke(obj("operation" to "hash","value" to large))
   assertEquals(sha(digest.getString("canonical")),digest.getString("hash"))
   val jobId=uuid()
   repo.saveJob(obj("projectId" to id,"id" to jobId,"task" to obj("kind" to "preparation","phase" to "P2","sourceText" to large)))
   assertFalse(repo.jobs(id).single().getJSONObject("task").has("sourceText"))
   assertEquals(large,repo.job(jobId).getJSONObject("task").getString("sourceText"))
  }
 }
 @Test fun portraitKeepsOnlyVisualReferenceAndReturnsEditableWords()=runBlocking<Unit>{
  val server=MockWebServer()
  val positive=obj("framing" to "close portrait","subject" to "silver hair","attire" to "dark coat","pose" to "leaning forward","setting" to "moonlit shore","lighting" to "warm lantern light")
  val answer=obj("positive" to positive,"negative" to "silver hair, watermark","explanation" to "保留银发","warnings" to JSONArray())
  server.enqueue(MockResponse().setBody("data: "+obj("choices" to JSONArray().put(obj("delta" to obj("content" to answer.toString()),"finish_reason" to "stop")))+"\n\ndata: [DONE]\n\n"))
  server.start()
  try{
   call("settings.save",obj("profiles" to JSONArray().put(obj("id" to "test","name" to "绘图","baseUrl" to server.url("v1").toString(),
    "model" to "mock","protocol" to "chat-completion","contextLimit" to 131072,"outputReserve" to 16384,"timeout" to 30)),
    "defaults" to obj("global" to "test")))
   val id=call("library.create",obj("title" to "灯塔","chapterCount" to 15)).getJSONObject("work").getString("id")
   withContext(engine.dispatcher){
    val p=engine.repo.project(id)
    p.getJSONArray("cards").put(obj("id" to "character-1","volume" to "volume-01","version" to "v1","type" to "character","title" to "璃音",
     "content" to "无关剧情","character" to obj("state" to obj("appearance" to "银色长发","name" to "璃音"),"authorNotes" to obj("secrets" to "秘密笔记"))))
    engine.saveProject(p)
   }
   val task=obj("kind" to "portrait-prompt","promptStyle" to "tags","volume" to "volume-01","cardId" to "character-1")
   val job=settle(id,call("workflow.start",obj("projectId" to id,"task" to task)).getJSONObject("job").getString("id"))
   assertEquals(job.optString("reason"),"completed",job.getString("state"))
   val wire=server.takeRequest().body.readUtf8()
   assertTrue(wire.contains("银色长发")&&wire.contains("include_usage"))
   assertFalse(wire.contains("秘密笔记")||wire.contains("无关剧情"))
   val draft=job.getJSONObject("portraitDraft")
   assertEquals("watermark",draft.getString("negative"))
   assertTrue(draft.getString("positive").startsWith("close portrait, silver hair"))
  }finally{server.shutdown()}
 }
 @Test fun notificationPausesOnlySelectedTaskAndClearsItsProgress()=runBlocking<Unit>{
  val first=call("library.create",obj("title" to "第一部","chapterCount" to 15)).getJSONObject("work").getString("id")
  val second=call("library.create",obj("title" to "第二部","chapterCount" to 15)).getJSONObject("work").getString("id")
  val target=uuid();val other=uuid()
  fun job(id:String,project:String)=obj("id" to id,"projectId" to project,"kind" to "unit-memory",
   "state" to "running","task" to obj("kind" to "unit-memory","unit" to 1))
  val started=List(2){CompletableDeferred<Unit>()}
  withContext(engine.dispatcher){
   engine.launchMaintenance(job(target,first)){started[0].complete(Unit);awaitCancellation()}
   engine.launchMaintenance(job(other,second)){started[1].complete(Unit);awaitCancellation()}
  }
  withTimeout(5000){started.forEach{it.await()}}
  engine.pauseFromNotification(target)
  val running=withTimeout(5000){engine.creationProgress.active.first{it.size==1}}
  assertEquals(other,running.single().jobId)
  assertEquals("已暂停，结果片段已保留",settle(first,target).getString("reason"))
  assertEquals("running",call("job.read",obj("projectId" to second,"jobId" to other)).getString("state"))
  engine.pauseAll("系统后台运行时限已到")
  withTimeout(5000){engine.creationProgress.active.first{it.isEmpty()}}
  assertEquals("interrupted",settle(second,other).getString("state"))
 }
 @Test fun `commands and chapter versions survive a repository reopen`()=runBlocking{
  val id=uuid();val input=obj("title" to "手机上的故事","idea" to "龙与来信","chapterCount" to 15)
  val first=call("library.create",input,id);assertEquals(first.toString(),call("library.create",input,id).toString());val project=first.getJSONObject("work").getString("id")
  val saved=call("chapter.save",obj("projectId" to project,"volume" to "volume-01","number" to 1,"text" to "清晨，银龙推开窗。","expectedVersion" to null));assertFalse(saved.getBoolean("adopted"))
  try{call("chapter.save",obj("projectId" to project,"volume" to "volume-01","number" to 1,"text" to "过期覆盖","expectedVersion" to null));fail("must reject stale edit")}catch(e:AppFailure){assertEquals("VERSION_CONFLICT",e.errorCode)}
  engine.closeForTest();engine=Engine.get(context)
  val read=call("chapter.read",obj("projectId" to project,"volume" to "volume-01","number" to 1));assertEquals("清晨，银龙推开窗。",read.getString("text"));assertEquals(saved.getString("version"),read.getString("version"))
  try{call("workflow.start",obj("projectId" to project,"task" to obj("kind" to "prose","volume" to "volume-01","number" to 1)));fail("must reject incomplete preparation")}catch(e:Exception){assertTrue(e.message?.contains("准备")==true)}
 }
 @Test fun autosaveReturnsSmallChapterUpdateAndInvalidatesWorkspaceRevision()=runBlocking<Unit>{
  val project=call("library.create",obj("title" to "草稿性能","chapterCount" to 15)).getJSONObject("work").getString("id")
  val scope=obj("projectId" to project)
  val original=call("workspace.read",scope)
  val revision=original.getLong("revision")
  val formalRevision=withContext(engine.dispatcher){engine.repo.formalChanges}
  assertTrue(call("workspace.read",scope.copy().put("knownRevision",revision)).getBoolean("unchanged"))
  val saved=call("chapter.save",scope.copy().put("volume","volume-01").put("number",1)
   .put("text","写 🐉").put("summaryOnly",true))
  assertEquals(formalRevision,withContext(engine.dispatcher){engine.repo.formalChanges})
  assertFalse(saved.has("text"))
  assertFalse(saved.getBoolean("workflowChanged"))
  assertEquals(3,saved.getJSONObject("chapter").getInt("characters"))
  val next=call("workspace.read",scope.copy().put("knownRevision",revision))
  assertFalse(next.optBoolean("unchanged"))
  assertEquals(saved.getString("version"),next.array("chapters").getJSONObject(0).getString("version"))
  val changed=call("workspace.read",scope.copy().put("knownRevision",revision).put("knownSections",original.getJSONObject("sectionVersions")))
  assertFalse(changed.has("project"))
  assertEquals(saved.getString("version"),changed.array("chapters").getJSONObject(0).getString("version"))
  withContext(engine.dispatcher){engine.publish(project,"workspace",JSONObject())}
  val jobsOnly=call("workspace.read",scope.copy().put("knownRevision",changed.getLong("revision")).put("knownSections",changed.getJSONObject("sectionVersions")))
  assertFalse(jobsOnly.has("project"));assertFalse(jobsOnly.has("chapters"))
  assertTrue(jobsOnly.has("workflowGate"));assertTrue(jobsOnly.has("jobs"))
  assertEquals("写 🐉",call("chapter.read",scope.copy().put("volume","volume-01").put("number",1)).getString("text"))
 }

 @Test fun rejectedCheckpointPersistsFailedRequestBeforeItCanBeDispatched()=runBlocking<Unit>{
  val project=call("library.create",obj("title" to "请求状态检查","chapterCount" to 15)).getJSONObject("work").getString("id")
  val id=uuid()
  val task=obj("kind" to "unit-memory","volume" to "volume-01","unit" to 1)
  val job=obj("id" to id,"projectId" to project,"state" to "running","kind" to "unit-memory",
   "task" to task,"originalInput" to obj("projectId" to project,"task" to task),"resumeSources" to "stale")
  val prepared=obj("compiled" to JSONObject(),"frozen" to JSONObject())
  withContext(engine.dispatcher){engine.launchMaintenance(job){ProseCoordinator(engine).request(job,task,"memory",prepared)}}
  assertEquals("failed",settle(project,id).getString("state"))
  val audit=call("prompt-audit.read",obj("projectId" to project,"jobId" to id)).array("requests").getJSONObject(0)
  assertEquals("failed",audit.getString("state"))
  val request=withContext(engine.dispatcher){engine.repo.request(audit.getString("id"),id)}
  assertFalse(request.optBoolean("dispatched"))
  assertTrue(request.getString("reason").contains("来源已变化"))
 }

 @Test fun workflowIndexesRefusalWithoutChangingTheSavedChapter()=runBlocking<Unit>{
  val project=call("library.create",obj("title" to "正文检查","chapterCount" to 15)).getJSONObject("work").getString("id")
  val scope=obj("projectId" to project)
  val chapter=obj("id" to "volume-01-chapter-0001","volume" to "volume-01","number" to 1,"adopted" to true,
   "version" to "initial","text" to "灯塔亮了。")
  suspend fun save(){withContext(engine.dispatcher){engine.repo.saveChapter(project,chapter)}}
  suspend fun missingFirst()=call("workspace.read",scope).getJSONObject("workflowGate").array("volumes")
   .getJSONObject(0).array("missingChapters").let{numbers->(0 until numbers.length()).any{numbers.getInt(it)==1}}
  save()
  assertFalse(missingFirst())
  assertFalse(withContext(engine.dispatcher){engine.repo.workflowChapters(project).single().summary.getBoolean("refused")})
  val refused="<think>"+"考虑中".repeat(9000)+"</think>\n我无法完成这个任务。涉及内容安全。"
  chapter.put("version","changed").put("text",refused)
  save()
  assertTrue(missingFirst())
  assertTrue(withContext(engine.dispatcher){engine.repo.workflowChapters(project).single().summary.getBoolean("refused")})
  val result=call("chapter.read",scope.copy().put("volume","volume-01").put("number",1).put("textOnly",true))
  assertEquals(setOf("text"),result.keys().asSequence().toSet())
  assertEquals(refused,result.getString("text"))
 }

 @Test fun largePresetImportAndEditAvoidLargeBridgeReplies()=runBlocking<Unit>{
  val id=call("library.create",obj("title" to "预设传输","chapterCount" to 15)).getJSONObject("work").getString("id")
  val synthetic=obj("temperature" to 0.7,"prompts" to JSONArray().put(obj("identifier" to "main","content" to "风格")),
   "extensionData" to "写🐉".repeat(180000)).toString()
  val sample=System.getenv("DRAGON_PRESET_TEST_SAMPLE")?.let{java.io.File(it)}
  val original=sample?.readText(Charsets.UTF_8) ?: synthetic
  val name=sample?.name ?: "大型预设.json"
  val token=uuid()
  java.io.File(SourceService.staging(context),token).writeText(original,Charsets.UTF_8)
  val item=call("presets.import",obj("projectId" to id,"name" to name,"token" to token,"summaryOnly" to true)).getJSONObject("item")
  assertFalse(item.has("rawText"))
  assertFalse(item.has("normalized"))
  assertEquals(JSONObject(original.removePrefix("\uFEFF")).array("prompts").length(),item.getInt("promptCount"))
  println("Preset verified: "+original.toByteArray(Charsets.UTF_8).size+" bytes, "+item.getInt("promptCount")+" prompts")

  val presetId=item.getString("id")
  val list=call("presets.list",obj("projectId" to id))
  assertEquals(presetId,list.getJSONObject("bindings").getString("project"))
  assertEquals(item.getInt("promptCount"),list.array("items").getJSONObject(0).getInt("promptCount"))
  val key=obj("projectId" to id,"presetId" to presetId)
  suspend fun readAll():String {
   var page=call("presets.read",key)
   val output=StringBuilder(page.getString("text"))
   while(!page.isNull("nextOffset")){
    page=call("presets.read",key.copy().put("offset",page.getInt("nextOffset")).put("readId",page.getString("readId")))
    val text=page.getString("text")
    assertTrue(text.length<=ResourceTransfer.PAGE_SIZE)
    assertFalse(text.first().isLowSurrogate())
    output.append(text)
   }
   return output.toString()
  }
  assertTrue("Imported text differs from source",original==readAll())
  val edited=original.replaceFirst(Regex("""(?<="temperature")\s*:\s*[-.0-9]+"""),":0.45")
  assertNotEquals(original,edited)
  val save=key.copy().put("expectedRevision",1).put("summaryOnly",true)
  var uploadId:String?=null
  var offset=0
  while(offset<edited.length){
   var end=minOf(offset+ResourceTransfer.PAGE_SIZE,edited.length)
   if(end<edited.length&&edited[end-1].isHighSurrogate())end--
   uploadId=call("presets.save-part",save.copy().put("offset",offset).put("text",edited.substring(offset,end)).put("uploadId",uploadId)).getString("uploadId")
   offset=end
  }
  val saved=call("presets.save",save.copy().put("uploadId",uploadId)).getJSONObject("item")
  assertEquals(2,saved.getInt("revision"))
  assertFalse(saved.has("history"))
  assertTrue("Saved raw text differs from edited source",edited==readAll())
 }
 @Test fun largeWorldbookImportPreservesContentAndDoesNotSendItOnWorkspaceRefresh()=runBlocking<Unit>{
  val id=call("library.create",obj("title" to "世界书传输","chapterCount" to 15)).getJSONObject("work").getString("id")
  val content="a".repeat(12*1024*1024)+"龙🐉"
  val original="\uFEFF"+obj("entries" to obj("0" to obj("uid" to 0,"key" to JSONArray().put("港口"),
   "comment" to "灯塔","content" to content))).toString()
  val token=uuid()
  java.io.File(SourceService.staging(context),token).writeText(original,Charsets.UTF_8)
  val project=obj("projectId" to id)
  val item=call("worldbooks.import",project.copy().put("name","大型世界书.json").put("token",token)
   .put("summaryOnly",true)).getJSONObject("item")
  assertTrue(item.getBoolean("bound"))
  assertEquals(1,item.getInt("entryCount"))
  assertFalse(item.has("entries"))
  assertFalse(item.has("rawText"))

  val workspace=call("workspace.read",project)
  assertTrue(workspace.has("workflowGate"))
  assertFalse(workspace.getJSONObject("project").has("worldbooks"))
  val list=call("library.read",project.copy().put("summarizeWorldbooks",true)).array("worldbooks")
  val bookId=item.getString("bookId")
  assertEquals(bookId,list.getJSONObject(0).getString("bookId"))
  assertFalse(list.getJSONObject(0).has("rawText"))
  val key=project.copy().put("bookId",bookId)
  var page=call("worldbooks.read",key)
  val raw=StringBuilder()
  while(true){
   val part=page.getString("text")
   assertTrue(part.length<=ResourceTransfer.PAGE_SIZE)
   raw.append(part)
   if(page.isNull("nextOffset"))break
   page=call("worldbooks.read",key.copy().put("readId",page.getString("readId")).put("offset",page.getInt("nextOffset")))
  }
  assertTrue("Paged raw text differs from the original",original.contentEquals(raw))
  val exported=call("worldbooks.export",key)
  assertTrue("Exported raw text differs from the original",original==SourceService.file(context,exported.getString("token")).readText())
  val archive=call("archive.export",project)
  java.util.zip.ZipFile(SourceService.file(context,archive.getString("token"))).use{zip->
   val path=".novel-workshop/worldbooks/"+bookId+"/r001"
   assertTrue(original==zip.getInputStream(zip.getEntry(path+".raw.txt")).bufferedReader().use{it.readText()})
   val normalized=JSONObject(zip.getInputStream(zip.getEntry(path+".json")).bufferedReader().use{it.readText()})
   val entry=normalized.array("entries").getJSONObject(0)
   assertTrue(content==entry.getString("content"))
   val entryKey=entry.getJSONObject("_plugin").getString("key")
   assertTrue(content==normalized.getJSONObject("entryIndex").getJSONObject(entryKey).getString("content"))
  }
  call("worldbooks.bind",key.copy().put("enabled",false))
  assertFalse(call("worldbooks.list",project.copy().put("summaryOnly",true)).array("items").getJSONObject(0).getBoolean("bound"))
 }
 @Test fun importsBindAndRepairLegacyWorldbookRecords()=runBlocking<Unit>{
  val id=call("library.create",obj("title" to "导入兼容","chapterCount" to 15)).getJSONObject("work").getString("id")
  val project=obj("projectId" to id)
  val preset=obj("temperature" to 0.7,"prompts" to JSONArray(),"extensionExtra" to obj("keep" to 1))
  suspend fun asset(method:String,name:String,text:String)=call(method,project.copy().put("name",name).put("text",text)).getJSONObject("item")
  val first=asset("presets.import","预设.json",preset.toString())
  assertEquals("extensionExtra",first.array("unknownFields").getString(0))
  assertEquals(first.getString("id"),call("presets.list",project).getJSONObject("bindings").getString("project"))
  val second=asset("presets.import","预设.json",preset.put("temperature",0.6).toString())
  assertEquals(first.getString("id"),second.getString("id"))
  assertEquals(2,second.getInt("revision"))
  val bind=project.copy().put("scope","task").put("taskType","prose").put("presetId",second.getString("id"))
  call("presets.bind",bind.copy().put("revision",1))
  val copy=call("presets.copy",project.copy().put("presetId",second.getString("id")).put("expectedRevision",2)).getJSONObject("item")
  assertNotEquals(second.getString("id"),copy.getString("id"))
  assertEquals(1,copy.getInt("revision"))
  val bound=call("library.read",project)
  assertEquals(1,PresetBindings.effective(bound,"prose","prose-outline")!!.getInt("revision"))
  assertEquals(2,PresetBindings.effective(bound,"setting","preparation")!!.getInt("revision"))
  call("presets.bind",bind)
  assertEquals(2,PresetBindings.effective(call("library.read",project),"prose","prose")!!.getInt("revision"))
  call("presets.delete",project.copy().put("id",copy.getString("id")).put("expectedRevision",1))

  val raw=obj("lorebookVersion" to 5,"entries" to JSONArray().put(obj("displayName" to "灯塔","keys" to JSONArray().put("灯塔"),"text" to "灯塔守望者","enabled" to true))).toString()
  val world=asset("worldbooks.import","NovelAI.json",raw)
  assertTrue(world.getBoolean("bound"))
  assertEquals("灯塔守望者",world.array("entries").getJSONObject(0).getString("content"))
  val exportedBook=call("worldbooks.export",project.copy().put("bookId",world.getString("bookId")))
  assertEquals(raw,SourceService.file(context,exportedBook.getString("token")).readText())
  val exportedPreset=call("presets.export",project.copy().put("presetId",second.getString("id")))
  assertEquals(preset.toString(),SourceService.file(context,exportedPreset.getString("token")).readText())

  val rawOnly=asset("worldbooks.import","原件.json",obj("entries" to JSONArray().put(obj("unsupported" to true))).toString())
  assertTrue(rawOnly.getBoolean("rawOnly"))
  assertFalse(rawOnly.getBoolean("activationSupported"))

  val old=withContext(engine.dispatcher){
   val p=engine.repo.project(id)
   val legacy=obj("bookId" to "wb-legacy","sourceName" to "旧世界书.json","sourceFormat" to "world_info",
    "rawText" to raw,"bound" to true,"revision" to 3,"entries" to JSONArray())
   p.array("worldbooks").put(legacy)
   engine.repo.saveProject(p)
   p.getString("version")
  }
  val reopened=call("library.read",project)
  val repaired=reopened.array("worldbooks").objects().single{it.getString("bookId")=="wb-legacy"}
  assertEquals(old,reopened.getString("version"))
  assertEquals(3,repaired.getInt("revision"))
  assertTrue(repaired.getBoolean("bound"))
  assertEquals(raw,repaired.getString("rawText"))
  assertEquals("灯塔守望者",repaired.array("entries").getJSONObject(0).getString("content"))
 }

 @Test fun newBookKeepsWorkshopP2Locked()=runBlocking<Unit>{
  val projectId=call("library.create",obj("title" to "新作品门禁","idea" to "银龙调查来信","chapterCount" to 15)).getJSONObject("work").getString("id")
  val volume="volume-01"
  val task=obj("kind" to "preparation","phase" to "P2","volume" to volume)
  val input=obj("projectId" to projectId,"task" to task)
  val steps=call("workspace.read",obj("projectId" to projectId)).getJSONObject("workflowGate").array("volumes").getJSONObject(0).getJSONObject("phases")
  assertTrue(steps.getJSONObject("P0").getBoolean("navigationAllowed"))
  assertFalse(steps.getJSONObject("P2").getBoolean("navigationAllowed"))
  suspend fun assertLocked(method:String,payload:JSONObject){
   try{call(method,payload);fail("$method must reject locked P2")}
   catch(e:Exception){assertTrue("$method: ${e.message}",e.message?.contains("请先保存并完成前一准备阶段")==true)}
  }
  assertLocked("prompt.preview",input)
  assertLocked("workflow.start",input)
  assertLocked("preparation.manual",input.copy().put("text","{}"))
  assertLocked("phase.skip",obj("projectId" to projectId,"phase" to "P2","volume" to volume))

  val previewId=uuid()
  withContext(engine.dispatcher){
   val hash=engine.compiler.invoke(obj("operation" to "hash","value" to obj("task" to task,"profileId" to ""))).getString("hash")
   val cached=obj("projectVersion" to engine.repo.project(projectId).getString("version"),"settingsRevision" to engine.repo.setting("models").opt("revision"),
    "frozen" to obj("task" to task,"generalGenerationRules" to engine.repo.setting("preferences").optString("generalGenerationRules")))
   engine.repo.saveSetting("preview:$projectId",obj("id" to previewId,"taskHash" to hash,"prepared" to cached))
  }
  assertLocked("workflow.start",input.copy().put("previewId",previewId))

  val card=obj("name" to "璃音","description" to "银龙灯塔守望者","personality" to "谨慎","scenario" to "海岸灯塔","first_mes" to "来信到了","mes_example" to "你好")
  val source=call("sources.save",obj("projectId" to projectId,"name" to "璃音.json","text" to card.toString())).getJSONObject("source")
  call("settings.save",obj("profiles" to JSONArray().put(obj("id" to "test","name" to "测试模型","baseUrl" to "http://127.0.0.1:8080/v1","model" to "mock","protocol" to "chat-completion","contextLimit" to 131072,"outputReserve" to 16384,"timeout" to 30)),"defaults" to obj("global" to "test")))
  val sourcePreview=call("prompt.preview",input.copy().put("task",task.copy().put("sourceId",source.getString("id")).put("mode","extract")))
  assertTrue(sourcePreview.has("mobilePreview"))
 }
 @Test fun preparationAutomaticallyPatchesDefectsAndPreservesCheckedCards()=runBlocking<Unit>{
  val fixture=JSONObject(javaClass.classLoader!!.getResourceAsStream("generation-fixtures.json")!!.bufferedReader().readText()).getJSONObject("P0")
  val partial=fixture.copy()
  val missing=partial.array("cards").remove(1) as JSONObject
  val locked=partial.array("cards").getJSONObject(0)
  val patch=obj("cards" to JSONArray().put(missing).put(locked.copy().put("title","模型尝试重写合格条目")))
  val server=MockWebServer()
  fun result(text:String)=MockResponse().setHeader("Content-Type","text/event-stream").setBody(
   "data: "+obj("choices" to JSONArray().put(obj("delta" to obj("content" to text),"finish_reason" to "stop")))+"\n\ndata: [DONE]\n\n")
  server.enqueue(result(partial.toString()))
  server.enqueue(result(patch.toString()))
  server.enqueue(result(fixture.toString()))
  server.enqueue(result("候选结果缺少 JSON"))
  server.enqueue(result(fixture.toString()))
  server.start()
  try{
   call("settings.save",obj("profiles" to JSONArray().put(obj("id" to "test","name" to "测试模型","baseUrl" to server.url("v1").toString(),
    "model" to "mock","protocol" to "chat-completion","contextLimit" to 131072,"outputReserve" to 16384,"timeout" to 30)),
    "defaults" to obj("global" to "test")))
   val project=call("library.create",obj("title" to "自动复核","chapterCount" to 15)).getJSONObject("work").getString("id")
   val input=obj("projectId" to project,"task" to obj("kind" to "preparation","phase" to "P0","volume" to "volume-01"))
   val id=call("workflow.start",input).getJSONObject("job").getString("id")
   val job=settle(project,id)
   assertEquals(job.optString("reason"),"completed",job.getString("state"))
   assertEquals(1,job.getJSONObject("preparationReview").getInt("finishedRounds"))
   assertEquals(0,job.getJSONObject("preparationReview").getInt("remaining"))
   assertFalse(job.optBoolean("adopted"))
   assertEquals(locked.getString("title"),JSONObject(job.getString("output")).array("cards").getJSONObject(0).getString("title"))
   assertEquals(fixture.array("cards").length(),job.getJSONObject("candidates").array("cards").length())
   val audit=call("prompt-audit.read",obj("projectId" to project,"jobId" to id)).array("requests")
   assertEquals(listOf("preparation","preparation-repair:1"),audit.objects().map{it.getString("stage")})
   server.takeRequest()
   val repairWire=server.takeRequest().body.readUtf8()
   assertTrue(repairWire.contains("本次操作为")&&repairWire.contains("repairSource"))
   val valid=settle(project,call("workflow.start",input).getJSONObject("job").getString("id"))
   assertEquals(valid.optString("reason"),"completed",valid.getString("state"))
   assertEquals(0,valid.getJSONObject("preparationReview").getInt("finishedRounds"))
   assertEquals(3,server.requestCount)
   val malformedId=call("workflow.start",input).getJSONObject("job").getString("id")
   val recovered=settle(project,malformedId)
   assertEquals(recovered.optString("reason"),"completed",recovered.getString("state"))
   assertEquals("recover",recovered.getJSONObject("preparationReview").getString("mode"))
   server.takeRequest();server.takeRequest()
   val recoveryWire=server.takeRequest().body.readUtf8()
   assertTrue(recoveryWire.contains("候选结果缺少 JSON")&&recoveryWire.contains("恢复该阶段的候选结构"))
   assertEquals(5,server.requestCount)
  }finally{server.shutdown()}
 }
 @Test fun preparationContinuesPastTwoRoundsAndRecoversTruncatedPatch()=runBlocking<Unit>{
  val server=MockWebServer()
  val fixture=JSONObject(javaClass.classLoader!!.getResourceAsStream("generation-fixtures.json")!!.bufferedReader().readText()).getJSONObject("P0")
  val partial=fixture.copy().also{it.array("cards").remove(0)}
  fun reply(text:String,finish:String="stop")=MockResponse().setHeader("Content-Type","text/event-stream").setBody(
   "data: "+obj("choices" to JSONArray().put(obj("delta" to obj("content" to text),"finish_reason" to finish)))+"\n\ndata: [DONE]\n\n")
  server.enqueue(reply(partial.toString()))
  server.enqueue(reply(partial.toString()))
  server.enqueue(reply("{\"cards\":[",finish="length"))
  server.enqueue(reply("缺少完整候选 JSON"))
  server.enqueue(reply(fixture.toString()))
  server.start()
  try{
   call("settings.save",obj("profiles" to JSONArray().put(obj("id" to "test","name" to "测试模型","baseUrl" to server.url("v1").toString(),
    "model" to "mock","protocol" to "chat-completion","contextLimit" to 131072,"outputReserve" to 16384,"timeout" to 30)),
    "defaults" to obj("global" to "test")))
   val project=call("library.create",obj("title" to "持续复核","chapterCount" to 15)).getJSONObject("work").getString("id")
   val input=obj("projectId" to project,"task" to obj("kind" to "preparation","phase" to "P0","volume" to "volume-01"))
   val id=call("workflow.start",input).getJSONObject("job").getString("id")
   val job=settle(project,id)
   assertEquals(job.optString("reason"),"completed",job.getString("state"))
   val review=job.getJSONObject("preparationReview")
   assertEquals("passed",review.getString("state"))
   assertEquals(4,review.getInt("finishedRounds"))
   assertFalse(review.has("limit"))
   assertTrue(job.getJSONObject("report").array("rows").objects().all{it.getBoolean("valid")})
   assertFalse(job.optBoolean("adopted"))
   assertEquals(5,server.requestCount)
   val audit=call("prompt-audit.read",obj("projectId" to project,"jobId" to id)).array("requests").objects()
   assertEquals(listOf("preparation","preparation-repair:1","preparation-repair:2","preparation-repair:3","preparation-repair:4"),audit.map{it.getString("stage")})
   assertEquals("failed",audit[2].getString("state"))
   repeat(3){server.takeRequest()}
   assertTrue(server.takeRequest().body.readUtf8().contains("上一轮输出未完整结束"))
  }finally{server.shutdown()}
 }

 @Test fun preparationCanPauseDuringRetryAndResumeAnOldExhaustedCheckpoint()=runBlocking<Unit>{
  val fixture=JSONObject(javaClass.classLoader!!.getResourceAsStream("generation-fixtures.json")!!.bufferedReader().readText()).getJSONObject("P0")
  val partial=fixture.copy().also{it.array("cards").remove(0)}
  val server=MockWebServer()
  fun reply(text:String)=MockResponse().setHeader("Content-Type","text/event-stream").setBody(
   "data: "+obj("choices" to JSONArray().put(obj("delta" to obj("content" to text),"finish_reason" to "stop")))+"\n\ndata: [DONE]\n\n")
  repeat(3){server.enqueue(reply(partial.toString()))}
  server.enqueue(reply(fixture.toString()))
  server.start()
  try{
   call("settings.save",obj("profiles" to JSONArray().put(obj("id" to "test","name" to "测试模型","baseUrl" to server.url("v1").toString(),
    "model" to "mock","protocol" to "chat-completion","contextLimit" to 131072,"outputReserve" to 16384,"timeout" to 30)),
    "defaults" to obj("global" to "test")))
   val project=call("library.create",obj("title" to "复核暂停与升级","chapterCount" to 15)).getJSONObject("work").getString("id")
   val input=obj("projectId" to project,"task" to obj("kind" to "preparation","phase" to "P0","volume" to "volume-01"))
   val id=call("workflow.start",input).getJSONObject("job").getString("id")
   val query=obj("projectId" to project,"jobId" to id)
   withTimeout(15000){
    while(true){
     val review=call("job.read",query).optJSONObject("preparationReview")
     if(review?.optInt("finishedRounds")==2&&review.optString("state")=="retrying")break
     delay(30)
    }
   }
   call("workflow.pause",query)
   withTimeout(5000){engine.creationProgress.active.first{it.isEmpty()}}
   val paused=settle(project,id)
   assertEquals("paused",paused.getString("state"))
   assertEquals(2,paused.getJSONObject("preparationReview").getInt("finishedRounds"))
   assertTrue(paused.getJSONObject("report").array("rows").objects().any{!it.getBoolean("valid")})
   assertEquals(3,server.requestCount)
   withContext(engine.dispatcher){
    val old=engine.repo.job(id).put("state","failed").put("code","PREPARATION_REVIEW_REMAINING")
    old.getJSONObject("preparationReview").put("state","needs-review").put("limit",2)
    engine.repo.saveJob(old)
   }
   val next=call("workflow.resume",query).getJSONObject("job").getString("id")
   val resumed=settle(project,next)
   assertEquals(resumed.optString("reason"),"completed",resumed.getString("state"))
   assertEquals(3,resumed.getJSONObject("preparationReview").getInt("finishedRounds"))
   assertEquals(4,server.requestCount)
   assertEquals("preparation-repair:3",call("prompt-audit.read",obj("projectId" to project,"jobId" to next))
    .array("requests").getJSONObject(0).getString("stage"))
  }finally{server.shutdown()}
 }

 @Test fun preparationResumesFromItsCheckedCandidateAfterTransportFailure()=runBlocking<Unit>{
  val fixture=JSONObject(javaClass.classLoader!!.getResourceAsStream("generation-fixtures.json")!!.bufferedReader().readText()).getJSONObject("P0")
  val partial=fixture.copy()
  partial.array("cards").remove(0)
  val server=MockWebServer()
  fun reply(text:String)=MockResponse().setHeader("Content-Type","text/event-stream").setBody(
   "data: "+obj("choices" to JSONArray().put(obj("delta" to obj("content" to text),"finish_reason" to "stop")))+"\n\ndata: [DONE]\n\n")
  server.enqueue(reply(partial.toString()))
  server.enqueue(MockResponse().setResponseCode(400).setBody("{}"))
  server.enqueue(reply(fixture.toString()))
  server.start()
  try{
   call("settings.save",obj("profiles" to JSONArray().put(obj("id" to "test","name" to "测试模型","baseUrl" to server.url("v1").toString(),
    "model" to "mock","protocol" to "chat-completion","contextLimit" to 131072,"outputReserve" to 16384,"timeout" to 30)),
    "defaults" to obj("global" to "test")))
   val project=call("library.create",obj("title" to "恢复复核","chapterCount" to 15)).getJSONObject("work").getString("id")
   val input=obj("projectId" to project,"task" to obj("kind" to "preparation","phase" to "P0","volume" to "volume-01"))
   val first=settle(project,call("workflow.start",input).getJSONObject("job").getString("id"))
   assertEquals("failed",first.getString("state"))
   assertEquals(partial.toString(),first.getString("output"))
   assertEquals("interrupted",first.getJSONObject("preparationReview").getString("state"))
   val next=call("workflow.resume",obj("projectId" to project,"jobId" to first.getString("id"))).getJSONObject("job").getString("id")
   val resumed=settle(project,next)
   assertEquals(resumed.optString("reason"),"completed",resumed.getString("state"))
   assertEquals(1,resumed.getJSONObject("preparationReview").getInt("finishedRounds"))
   assertEquals(3,server.requestCount)
   assertEquals("preparation-repair:1",call("prompt-audit.read",obj("projectId" to project,"jobId" to next))
    .array("requests").getJSONObject(0).getString("stage"))
  }finally{server.shutdown()}
 }

 @Test fun `actual QuickJS SQLite and HTTP complete preparation and publish one chapter`()=runBlocking{
  val fixtures=JSONObject(javaClass.classLoader!!.getResourceAsStream("generation-fixtures.json")!!.bufferedReader().readText())
  fixtures.put("P2",obj("cards" to JSONArray().put(obj("type" to "character","title" to "沈岚","content" to "沿海灯塔巡守人。",
   "state" to obj("name" to "沈岚","identity" to "灯塔巡守人","appearance" to "穿蓝布长衫","personality" to "谨慎而守信",
    "motivation" to "找回海图","currentCondition" to "正在查访港口"))),"plots" to JSONArray()))
  fixtures.put("P3",obj("cards" to JSONArray().put(obj("type" to "world","title" to "雾潮港","content" to "每月初海雾封锁外港。",
   "key" to "harbor","parent" to null)),"plots" to JSONArray()))
  val server=MockWebServer()
  val wires=java.util.concurrent.CopyOnWriteArrayList<JSONObject>()
  server.dispatcher=object:okhttp3.mockwebserver.Dispatcher(){override fun dispatch(request:RecordedRequest):MockResponse{
   val wire=JSONObject(request.body.readUtf8());wires.add(wire);val prompt=wire.array("messages").objects().joinToString("\n"){it.optString("content")}
   val phase=Regex("任务类型：preparation / (P\\d)").find(prompt)?.groupValues?.get(1)
   val text=if(phase==null)fixtures.getString("prose")else fixtures.getJSONObject(phase).toString()
   val body="data: ${obj("choices" to JSONArray().put(obj("delta" to obj("content" to text))))}\n\ndata: ${obj("choices" to JSONArray().put(obj("delta" to JSONObject(),"finish_reason" to "stop")),"usage" to obj("prompt_tokens" to 100,"completion_tokens" to 200))}\n\ndata: [DONE]\n\n"
   return MockResponse().setHeader("Content-Type","text/event-stream").setBody(body)
  }};server.start()
  try{
   val project=call("library.create",obj("title" to "原生完整闭环","idea" to "银龙调查来信","chapterCount" to 15)).getJSONObject("work").getString("id")
   call("settings.save",obj("profiles" to JSONArray().put(obj("id" to "test","name" to "测试模型","baseUrl" to server.url("v1").toString(),"model" to "mock","protocol" to "chat-completion","contextLimit" to 131072,"outputReserve" to 16384,"timeout" to 30)),"defaults" to obj("global" to "test")))
   for(phase in listOf("P0","P1","P2","P3","P4","P5","P6")){
    val input=obj("projectId" to project,"task" to obj("kind" to "preparation","phase" to phase,"volume" to "volume-01"))
    val preview=if(phase=="P0")call("prompt.preview",input)else null
    val previewBody=if(preview==null)null else {
     assertEquals(0,server.requestCount)
     input.put("previewId",preview.getJSONObject("mobilePreview").getString("id"))
     val query=obj("projectId" to project,"previewId" to input.getString("previewId"))
     assertFalse(preview.has("wire"))
     val exported=call("prompt-audit.export",query)
     val text=SourceService.file(context,exported.getString("token")).readText()
     val finalMessages=JSONObject(text).array("messages").objects()
     assertEquals(finalMessages.map{it.getString("role")},preview.array("messages").objects().map{it.getString("role")})
     assertTrue(preview.array("blocks").objects().any{it.getString("id")=="task"})
     val taskSection=query.copy().put("section","block-text").put("blockId","task")
     val taskPage=call("prompt-audit.page.read",taskSection)
     assertTrue(taskPage.getString("text").contains("任务类型：preparation / P0"))
     val sectionExport=call("prompt-audit.export",taskSection)
     assertEquals("text/plain",sectionExport.getString("type"))
     assertTrue(SourceService.file(context,sectionExport.getString("token")).readText().startsWith(taskPage.getString("text")))
     call("preferences.save",obj("generalGenerationRules" to "Changed rules"))
     try{call("workflow.start",input);fail("stale preview was accepted")}catch(e:AppFailure){assertEquals("PREVIEW_STALE",e.errorCode)}
     assertEquals(0,server.requestCount)
     call("preferences.save",obj("generalGenerationRules" to ""))
     text
    }
    val commandId=uuid();val started=call("workflow.start",input,commandId)
    assertEquals(started.toString(),call("workflow.start",input,commandId).toString())
    val job=settle(project,started.getJSONObject("job").getString("id"));assertEquals("$phase: ${job.optString("reason")}","completed",job.getString("state"))
    if(preview!=null){
     val expected=jsonValue(JSONObject(previewBody!!))
     assertTrue("frozen preview differs from HTTP body",expected==jsonValue(wires[0]))
     val id=job.getString("id")
     val detail=call("job.read",obj("projectId" to project,"jobId" to id,"summaryOnly" to true))
     assertFalse(detail.has("compiled"));assertTrue(detail.has("candidates"))
     assertTrue("history differs from HTTP body",expected==jsonValue(JSONObject(auditWire(project,id))))
     val exported=call("archive.export",obj("projectId" to project))
     val restored=call("archive.import",obj("token" to exported.getString("token"))).getJSONObject("work").getString("id")
     val restoredJob=call("prompt-audit.list",obj("projectId" to restored)).array("items").getJSONObject(0).getString("jobId")
     assertTrue("ZIP round trip changed the final request",expected==jsonValue(JSONObject(auditWire(restored,restoredJob))))
     val candidates=detail.getJSONObject("candidates").array("cards")
     val query=obj("projectId" to project,"jobId" to id)
     val overview=call("candidates.preview.read",query)
     assertEquals(candidates.length(),overview.getInt("total"))
     assertEquals(candidates.length(),call("candidates.preview.read",obj("projectId" to restored,"jobId" to restoredJob)).getInt("total"))
     val first=overview.array("items").getJSONObject(0)
     assertFalse(first.has("content"));assertTrue(first.getString("excerpt").length<=480)
     val firstId=first.getString("id")
     val cardQuery=query.copy().put("candidateId",firstId)
     assertEquals(candidates.getJSONObject(0).getString("content"),call("candidates.preview.read",cardQuery).getJSONObject("card").getString("content"))
     val partial=call("candidates.adopt",query.copy().put("candidateIds",JSONArray().put(firstId)))
     assertEquals(candidates.length()-1,partial.getInt("remaining"))
     val remaining=call("candidates.preview.read",query).array("items")
     assertFalse(remaining.objects().any{it.getString("id")==firstId})
     try{call("candidates.preview.read",cardQuery);fail("adopted candidate remained in the pending list")}catch(e:AppFailure){assertEquals("NOT_FOUND",e.errorCode)}
    }
    call("candidates.adopt",obj("projectId" to project,"jobId" to job.getString("id")))
    assertEquals(0,call("candidates.preview.read",obj("projectId" to project,"jobId" to job.getString("id"))).getInt("total"))
   }
   val workspace=call("workspace.read",obj("projectId" to project));assertTrue(workspace.getJSONObject("workflowGate").array("volumes").getJSONObject(0).getBoolean("preparationComplete"))
   val input=obj("projectId" to project,"expectedChapterVersion" to null,"task" to obj("kind" to "prose","volume" to "volume-01","number" to 1,"targetLength" to 2500))
   val started=call("workflow.start",input);val job=settle(project,started.getJSONObject("job").getString("id"));assertEquals(job.optString("reason"),"completed",job.getString("state"))
   val chapter=call("chapter.read",obj("projectId" to project,"volume" to "volume-01","number" to 1));assertEquals(fixtures.getString("prose"),chapter.getString("text"));assertTrue(chapter.getBoolean("adopted"));assertEquals(8,server.requestCount)
   engine.closeForTest();engine=Engine.get(context);assertEquals(chapter.toString(),call("chapter.read",obj("projectId" to project,"volume" to "volume-01","number" to 1)).toString())
   val repeated=call("workflow.start",obj("projectId" to project,"task" to obj("kind" to "preparation","phase" to "P0","volume" to "volume-01")))
   val repeatedJob=settle(project,repeated.getJSONObject("job").getString("id"));assertEquals("completed",repeatedJob.getString("state"));call("candidates.adopt",obj("projectId" to project,"jobId" to repeatedJob.getString("id")))
   val updated=call("workspace.read",obj("projectId" to project));assertEquals(4,updated.getJSONObject("project").array("cards").objects().count{it.optString("type")=="direction"});assertFalse(updated.getJSONObject("workflowGate").array("volumes").getJSONObject(0).getJSONObject("phases").getJSONObject("P1").getBoolean("complete"))
  }finally{server.shutdown()}
 }
 @Test fun `interrupted checkpoints retain output and never dispatch automatically`()=runBlocking{
  val project=call("library.create",obj("title" to "中断恢复","chapterCount" to 15)).getJSONObject("work").getString("id")
  engine.closeForTest()
  val repo=ProjectRepository(context);val jobId=uuid();val commandId=uuid();val input=obj("title" to "不能自动重建","chapterCount" to 15)
  val envelope=obj("bridgeVersion" to 1,"requestId" to commandId,"method" to "library.create","input" to input)
  repo.saveJob(obj("id" to jobId,"projectId" to project,"state" to "running","kind" to "prose","output" to "已接收的银龙片段","task" to obj("volume" to "volume-01","number" to 1)))
  repo.beginCommand(commandId,sha(envelope.toString()));repo.close();engine=Engine.get(context)
  val job=call("job.read",obj("projectId" to project,"jobId" to jobId));assertEquals("interrupted",job.getString("state"));assertEquals("已接收的银龙片段",job.getString("output"))
  try{call("library.create",input,commandId);fail("unknown mutation must not repeat")}catch(e:AppFailure){assertEquals("COMMAND_INTERRUPTED",e.errorCode)}
  assertEquals(1,call("library.list").getJSONArray("works").length())
 }
 private fun jsonValue(value:Any?):Any?=when(value){
  is JSONObject->value.keys().asSequence().associateWith{jsonValue(value.get(it))}
  is JSONArray->(0 until value.length()).map{jsonValue(value.get(it))}
  JSONObject.NULL->null
  else->value
 }
 private suspend fun auditWire(project:String,id:String):String {
  val query=obj("projectId" to project,"jobId" to id,"requestIndex" to 0,"section" to "wire")
  val text=StringBuilder();var offset=0
  while(true){
   val page=call("prompt-audit.page.read",query.put("offset",offset))
   text.append(page.getString("text"));assertEquals(text.length,page.getInt("offset")+page.getString("text").length)
   if(page.isNull("nextOffset"))break
   val next=page.getInt("nextOffset");assertTrue(next>offset);offset=next
  }
  return text.toString()
 }
}
