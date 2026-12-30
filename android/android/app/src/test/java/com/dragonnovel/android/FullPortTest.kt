package com.dragonnovel.android

import android.content.Context
import kotlinx.coroutines.*
import okhttp3.mockwebserver.*
import org.json.JSONArray
import org.json.JSONObject
import org.junit.*
import org.junit.Assert.*
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.zip.ZipOutputStream
import java.util.zip.ZipEntry

@RunWith(RobolectricTestRunner::class)
@Config(sdk=[34])
class FullPortTest {
 private lateinit var engine:Engine
 private lateinit var ctx:Context
 private lateinit var server:MockWebServer
 private lateinit var fixtures:JSONObject
 private val prompts=CopyOnWriteArrayList<String>()
 private val reviewText=java.util.concurrent.atomic.AtomicReference<String?>(null)
 private val invalidNextProse=java.util.concurrent.atomic.AtomicBoolean()
 private val failNextMemory = java.util.concurrent.atomic.AtomicBoolean()
 @Before fun setup(){ctx=RuntimeEnvironment.getApplication();ctx.deleteDatabase("dragon-mobile.sqlite");engine=Engine.get(ctx);fixtures=JSONObject(javaClass.classLoader!!.getResourceAsStream("generation-fixtures.json")!!.bufferedReader().readText());server=MockWebServer();server.dispatcher=object:Dispatcher(){override fun dispatch(request:RecordedRequest):MockResponse{
  val wire=JSONObject(request.body.readUtf8());val prompt=wire.array("messages").objects().joinToString("\n"){it.optString("content")};prompts.add(prompt)
  if (prompt.contains("任务类型：unit-memory") && failNextMemory.getAndSet(false)) return MockResponse().setResponseCode(401)
  val phase=Regex("任务类型：preparation / (P\\d)").find(prompt)?.groupValues?.get(1)
  val text=when {
   prompt.contains("任务类型：prose-validation")->{val revised=reviewText.getAndSet(null);JSONObject().put("protocol","prose-validation-v1").put("inputHash",Regex("\"inputHash\"\\s*:\\s*\"([a-f0-9]{64})\"").find(prompt)!!.groupValues[1]).put("changed",revised!=null).apply{if(revised!=null)put("text",revised)}.put("issues",JSONArray()).put("facts",JSONArray()).put("changes",JSONArray()).put("remaining",JSONArray()).put("decisions",JSONArray()).toString()}
   prompt.contains("任务类型：prose-outline")->obj("purpose" to "调查来信","beats" to JSONArray(listOf("开端","推进","转折","收束").map{obj("stage" to it,"scene" to "海岸灯塔","action" to "寻找见证人","conflict" to "守卫隐瞒","turn" to "发现银色徽记")}),"characterChanges" to JSONArray(listOf("决定继续调查")),"continuity" to JSONArray(listOf("不知道来信来源")),"endingHook" to "门后传来脚步声").toString()
   prompt.contains("任务类型：unit-memory")->obj("content" to "MEMORY_AT_BOUNDARY：银龙在灯塔收到来信，沿海岸依次找到十五位见证人。").toString()
   phase!=null->{val result=fixtures.getJSONObject(phase).copy();if(phase in listOf("P5","P6")){val first=result.getJSONArray("cards").getJSONObject(0);val second=first.copy().put("number",2).put("title","第二单元");if(phase=="P6")for(c in second.array("chapters").objects())c.put("number",c.getInt("number")+15);result.getJSONArray("cards").put(second)};result.toString()}
   invalidNextProse.getAndSet(false)->obj("error" to "模拟不可用的正文").toString()
   else->fixtures.getString("prose")
  }
  return MockResponse().setHeader("Content-Type","text/event-stream").setBody("data: ${obj("choices" to JSONArray().put(obj("delta" to obj("content" to text))))}\n\ndata: ${obj("choices" to JSONArray().put(obj("delta" to JSONObject(),"finish_reason" to "stop")),"usage" to obj("prompt_tokens" to 100,"completion_tokens" to 200,"total_tokens" to 300))}\n\ndata: [DONE]\n\n")
 }};server.start()}
 @After fun cleanup()=runBlocking<Unit>{engine.closeForTest();server.shutdown()}
 private suspend fun call(m:String,i:JSONObject=JSONObject()):JSONObject=engine.call(obj("bridgeVersion" to 1,"requestId" to uuid(),"method" to m,"input" to i))
 private suspend fun settle(p:String,id:String):JSONObject=withTimeout(300000){while(true){val j=call("job.read",obj("projectId" to p,"jobId" to id));if(j.optString("state")!="running")return@withTimeout j;val out=File(System.getProperty("dragon.testOutputDir")).apply{mkdirs()};File(out,"batch-status.txt").writeText("requests=${prompts.size}; state=${j.optString("state")}; stage=${j.optString("executionStage")}; frames=${j.array("requests").length()}");delay(200)};error("unreachable")}
 private suspend fun previewWire(project:String,preview:JSONObject):String{val file=call("prompt-audit.export",obj("projectId" to project,"previewId" to preview.getJSONObject("mobilePreview").getString("id")));return SourceService.file(ctx,file.getString("token")).readText()}
 @Test fun `stale selection cannot adopt unseen changes and discard preserves adopted cards`()=runBlocking<Unit>{
  val project=prepared()
  val start=call("workflow.start",obj("projectId" to project,"task" to obj("kind" to "preparation","phase" to "P6","volume" to "volume-01"))).getJSONObject("job")
  val id=start.getString("id")
  val job=settle(project,id)
  val first=job.getJSONObject("candidates").array("cards").getJSONObject(0)
  val selection=obj("projectId" to project,"jobId" to id,"candidateIds" to JSONArray().put(first.getString("id")),"expectedCandidatesVersion" to job.optString("candidatesVersion",""))
  val edited=call("candidates.edit",selection.copy().put("candidateId",first.getString("id")).put("expectedVersion",first.getString("version")).put("patch",obj("unitSummary" to first.getString("unitSummary")+"补充一项决定。")))
  repeat(2){
   val attempt=runCatching{call("candidates.adopt",selection)};val error=attempt.exceptionOrNull()
   assertFalse("unexpected adoption: "+attempt.getOrNull(),attempt.isSuccess)
   assertEquals("VERSION_CONFLICT",(error as? AppFailure)?.errorCode)
  }
  selection.put("expectedCandidatesVersion",edited.getString("candidatesVersion"))
  val adopted=call("candidates.adopt",selection)
  assertTrue(adopted.getInt("remaining")>0)
  val before=call("library.read",obj("projectId" to project)).array("cards").toString()
  assertEquals("VERSION_CONFLICT",(runCatching{call("candidates.discard",selection)}.exceptionOrNull() as? AppFailure)?.errorCode)
  val partial=call("job.read",selection)
  selection.put("expectedCandidatesVersion",partial.getString("candidatesVersion"))
  assertEquals(adopted.getInt("remaining"),call("candidates.discard",selection).getInt("discarded"))
  assertEquals(before,call("library.read",obj("projectId" to project)).array("cards").toString())
  assertTrue(call("job.read",selection).getBoolean("candidatesDiscarded"))
  assertTrue(runCatching{call("candidates.adopt",selection)}.isFailure)
  assertTrue(runCatching{call("candidates.reparse",selection)}.isFailure)
 }
 @Test fun `world candidates cannot leave an orphan after partial adoption`()=runBlocking<Unit>{
  val id=prepared()
  val task=obj("volume" to "volume-01","phase" to "P3")
  val cards=JSONArray().put(obj("type" to "world","title" to "雾潮港","content" to "每月海雾封锁外港。","key" to "harbor","parent" to null))
    .put(obj("type" to "world","title" to "风暴灯塔","content" to "照亮外港。","key" to "lamp","parent" to "harbor"))
  val job=call("preparation.manual",obj("projectId" to id,"task" to task,"text" to obj("cards" to cards,"plots" to JSONArray()).toString())).getJSONObject("job")
  val group=job.getJSONObject("candidates").array("cards")
  val input=obj("projectId" to id,"jobId" to job.getString("id"))
  val onlyChild=input.copy().put("candidateIds",JSONArray().put(group.getJSONObject(1).getString("id")))
  val result=runCatching{call("candidates.adopt",onlyChild)}
  if(result.isSuccess){
   val tree=call("library.read",obj("projectId" to id)).array("cards").objects()
   val child=tree.first{it.optString("title")=="风暴灯塔"}
   assertTrue("orphan persisted with missing parent "+child.optString("parentId"),tree.any{it.optString("id")==child.optString("parentId")})
  }
  assertFalse("orphan accepted: "+result.getOrNull(),result.isSuccess)
  assertEquals("WORLD_PARENT",(result.exceptionOrNull() as? AppFailure)?.errorCode)
  val rootCard=group.getJSONObject(0)
  val remove=input.copy().put("candidateId",rootCard.getString("id")).put("expectedVersion",rootCard.getString("version"))
  assertEquals("WORLD_PARENT",(runCatching{call("candidates.delete",remove)}.exceptionOrNull() as? AppFailure)?.errorCode)
  call("candidates.adopt",input)
  val saved=call("library.read",obj("projectId" to id)).array("cards").objects()
  val root=saved.single{it.optString("title")=="雾潮港"}
  assertTrue(root.nullString("parentId").isNullOrBlank())
  assertEquals(root.getString("id"),saved.single{it.optString("title")=="风暴灯塔"}.getString("parentId"))
 }
 private suspend fun prepared():String{
  val p=call("library.create",obj("title" to "完整移植测试","idea" to "银龙沿海岸调查来信","genre" to "奇幻推理","chapterCount" to 30)).getJSONObject("work").getString("id")
  call("settings.save",obj("profiles" to JSONArray().put(obj("id" to "test","name" to "本地测试","baseUrl" to server.url("v1").toString(),"model" to "mock","protocol" to "chat-completion","contextLimit" to 524288,"outputReserve" to 16384,"timeout" to 30)),"defaults" to obj("global" to "test")))
  for(phase in listOf("P0","P1","P2","P3","P4","P5","P6")){if(phase in listOf("P2","P3")){call("phase.skip",obj("projectId" to p,"volume" to "volume-01","phase" to phase));continue};val j=call("workflow.start",obj("projectId" to p,"task" to obj("kind" to "preparation","phase" to phase,"volume" to "volume-01"))).getJSONObject("job");val final=settle(p,j.getString("id"));assertEquals(final.optString("reason"),"completed",final.getString("state"));call("candidates.adopt",obj("projectId" to p,"jobId" to j.getString("id")))};return p
 }
 @Test fun reviewKeepsOriginalUntilAdoptedAndRejectsStaleResult()=runBlocking<Unit>{
  val project=prepared()
  val chapter=obj("projectId" to project,"volume" to "volume-01","number" to 15)
  val original=call("chapter.save",chapter.copy().put("text","银龙推门走进灯塔。"))
  suspend fun check(version:String,revised:String):JSONObject{
   reviewText.set(revised)
   val before=prompts.size
   val task=obj("kind" to "prose","volume" to "volume-01","number" to 15,"count" to 1)
   val input=obj("projectId" to project,"task" to task,"expectedChapterVersion" to version,"checkOnly" to true)
   val job=settle(project,call("workflow.start",input).getJSONObject("job").getString("id"))
   assertEquals(job.optString("reason"),"completed",job.getString("state"))
   assertEquals(1,prompts.size-before)
   assertTrue(prompts.last().contains("任务类型：prose-validation"))
   assertEquals(revised,job.getString("output"))
   return job
  }
  val proposal=check(original.getString("version"),"银龙推开木门，灯塔里传来一阵脚步声。")
  val untouched=call("chapter.read",chapter)
  assertEquals(original.getString("text"),untouched.getString("text"))
  assertEquals(original.getString("version"),untouched.getString("version"))
  assertFalse(proposal.optBoolean("adopted"))
  val adopted=call("validation.adopt",obj("projectId" to project,"jobId" to proposal.getString("id"))).getJSONObject("chapter")
  assertEquals(proposal.getString("output"),adopted.getString("text"))
  val stale=check(adopted.getString("version"),"银龙推开木门，先听到海水拍打窗沿。")
  call("chapter.save",chapter.copy().put("expectedVersion",adopted.getString("version")).put("text","作者后来手写的正文。"))
  try{
   call("validation.adopt",obj("projectId" to project,"jobId" to stale.getString("id")))
   fail("Expected validation adoption to reject newer chapter")
  }catch(error:AppFailure){assertEquals("VERSION_CONFLICT",error.errorCode)}
  assertEquals("作者后来手写的正文。",call("chapter.read",chapter).getString("text"))
 }

 @Test fun untilSuccessRetriesInvalidProseAndPreservesCheckpoint()=runBlocking<Unit>{
  val project=prepared()
  call("validation.save",obj("projectId" to project,"policy" to obj("rounds" to 0,"autoRetry" to "until-success")))
  invalidNextProse.set(true)
  val before=prompts.size
  val task=obj("kind" to "prose","volume" to "volume-01","number" to 1,"count" to 1)
  val result=call("workflow.start",obj("projectId" to project,"task" to task)).getJSONObject("job")
  val job=settle(project,result.getString("id"))
  assertEquals(job.optString("reason"),"completed",job.getString("state"))
  assertEquals(2,prompts.size-before)
  assertEquals(1,job.optInt("attempt"))
  assertEquals("completed",job.array("requests").getJSONObject(1).getString("state"))
 }

 @Test fun `sixteen chapters enforce outline validation and memory barrier with resumable checkpoints`()=runBlocking<Unit>{
  val p=prepared();call("validation.save",obj("projectId" to p,"policy" to obj("rounds" to 2,"chapterOutline" to true,"authorFirst" to true,"autoRetry" to 0)))
  val input=obj("projectId" to p,"task" to obj("kind" to "prose","volume" to "volume-01","number" to 1,"count" to 16,"targetLength" to 2500))
  val preview=call("prompt.preview",input);assertTrue(previewWire(p,preview).contains("任务类型：prose-outline"))
  input.put("previewId",preview.getJSONObject("mobilePreview").getString("id"));val started=call("workflow.start",input);val job=settle(p,started.getJSONObject("job").getString("id"));assertEquals(job.optString("reason"),"completed",job.getString("state"))
  val workspace=call("workspace.read",obj("projectId" to p));assertEquals(16,workspace.array("chapters").length());assertEquals(16,job.getJSONObject("chapterRuns").length())
  assertEquals(5+16*4+1,server.requestCount)
  val memoryIndex=prompts.indexOfFirst{it.contains("任务类型：unit-memory")};assertTrue(memoryIndex>0);assertTrue(prompts[memoryIndex+1].contains("MEMORY_AT_BOUNDARY"))
  val memory=call("library.read",obj("projectId" to p)).array("cards").objects().single{it.optString("type")=="unit-memory"};assertEquals(15,memory.array("sourceChapterIds").length())
  assertTrue(engine.compiler.invoke(obj("operation" to "memory-valid","card" to memory,"prose" to JSONArray(engine.formalProse(p)))).getBoolean("valid"))
  val chapter=call("chapter.read",obj("projectId" to p,"volume" to "volume-01","number" to 1));call("chapter.save",obj("projectId" to p,"volume" to "volume-01","number" to 1,"expectedVersion" to chapter.getString("version"),"text" to "作者改写了第一章的事实。"))
  assertFalse(engine.compiler.invoke(obj("operation" to "memory-valid","card" to memory,"prose" to JSONArray(engine.formalProse(p)))).getBoolean("valid"))
 }
 @Test fun `resuming a final chapter retries unfinished unit memory without rewriting the chapter`()=runBlocking<Unit>{
  val project=prepared()
  val volume="volume-01"
  val text="银龙沿海岸寻找见证人。"
  withContext(engine.dispatcher){
   for (number in 1..14){
    val chapter=engine.repo.chapter(project,volume,number)
    engine.repo.saveChapter(project,chapter.put("text",text).put("version",sha(text)).put("adopted",true))
   }
  }
  failNextMemory.set(true)
  val task=obj("kind" to "prose","volume" to volume,"number" to 15)
  val job=call("workflow.start",obj("projectId" to project,"task" to task)).getJSONObject("job")
  val failed=settle(project,job.getString("id"))
  assertEquals("failed",failed.getString("state"))
  assertTrue(failed.getJSONObject("chapterRuns").getJSONObject("$volume:15").getBoolean("adopted"))
  val firstVersion=call("chapter.read",obj("projectId" to project,"volume" to volume,"number" to 15)).getString("version")
  val requestsBeforeResume=server.requestCount

  val resumed=call("workflow.resume",obj("projectId" to project,"jobId" to job.getString("id"))).getJSONObject("job")
  val result=settle(project,resumed.getString("id"))
  assertEquals(result.optString("reason"),"completed",result.getString("state"))
  assertEquals(requestsBeforeResume+1,server.requestCount)
  assertTrue(prompts.last().contains("任务类型：unit-memory"))
  assertEquals(firstVersion,call("chapter.read",obj("projectId" to project,"volume" to volume,"number" to 15)).getString("version"))
  assertTrue(call("library.read",obj("projectId" to project)).array("cards").objects().any{it.optString("type")=="unit-memory"})
 }

 @Test fun `genre survives library listing and archives`()=runBlocking<Unit>{
  val created=call("library.create",obj("title" to "龙与来信","genre" to "奇幻推理","chapterCount" to 15)).getJSONObject("work")
  val project=created.getString("id")
  assertEquals("奇幻推理",call("library.list").array("works").objects().single().getString("genre"))
  val edited=call("library.update",obj("projectId" to project,"title" to "龙与来信","idea" to "","genre" to "悬疑","expectedVersion" to created.getString("version"))).getJSONObject("work")
  val origin=created.array("cards").objects().single()
  assertEquals(origin.getString("version"),edited.array("cards").objects().single().getString("version"))
  val exported=call("archive.export",obj("projectId" to project))
  assertTrue(exported.getBoolean("temporary"))
  val token=exported.getString("token")
  java.util.zip.ZipFile(SourceService.file(ctx,token)).use{zip->
   val manifest=zip.getInputStream(zip.getEntry(".dragon-archive.json")).bufferedReader().use{JSONObject(it.readText())}
   assertEquals("悬疑",manifest.getString("workGenre"))
  }
  val restored=call("archive.import",obj("token" to token)).getJSONObject("work")
  assertEquals("悬疑",restored.getString("genre"))
 }
 @Test fun `desktop editor buffer preserves the existing formal chapter underneath a draft`()=runBlocking<Unit>{
  val project=call("library.create",obj("title" to "导入正文版本","chapterCount" to 15)).getJSONObject("work")
  val formalText="这是正式发布的正文。"
  val draftText="这是稍早的领域草稿。"
  val latestText="这是桌面编辑器最新的草稿。"
  val formal=obj("id" to "volume-01-chapter-0001","volume" to "volume-01","number" to 1,"adopted" to true,"text" to formalText,"version" to sha(formalText))
  val draft=formal.copy().put("adopted",false).put("text",draftText).put("version",sha(draftText)).put("formal",formal)
  val files=engine.compiler.invoke(obj("operation" to "archive-files","project" to project,"chapters" to JSONArray().put(draft))).getJSONObject("files")
  files.put(".dragon-editor-buffers.json",JSONArray().put(obj("volume" to "volume-01","number" to 1,"text" to latestText,"version" to sha(latestText),"base_version" to sha(draftText))).toString())
  val manifest=JSONArray()
  val token=uuid()
  ZipOutputStream(File(SourceService.staging(ctx),token).outputStream()).use{zip->
   for(path in files.keys()){
    val value=files.getString(path)
    manifest.put(obj("path" to path,"sha256" to sha(value)))
    zip.putNextEntry(ZipEntry(path));zip.write(value.toByteArray(Charsets.UTF_8));zip.closeEntry()
   }
   zip.putNextEntry(ZipEntry(".dragon-archive.json"))
   zip.write(obj("version" to 1,"workGenre" to "奇幻推理","files" to manifest).toString().toByteArray(Charsets.UTF_8))
   zip.closeEntry()
  }

  val restored=call("archive.import",obj("token" to token)).getJSONObject("work")
  val id=restored.getString("id")
  val chapter=call("chapter.read",obj("projectId" to id,"volume" to "volume-01","number" to 1))
  assertEquals(latestText,chapter.getString("text"))
  assertEquals(formalText,chapter.optJSONObject("formal")?.optString("text"))
  assertTrue(call("export.prose",obj("projectId" to id,"volume" to "volume-01")).getString("text").contains(formalText))
  val range=obj("projectId" to id,"volume" to "volume-01","start" to 1,"end" to 1,"stageFile" to true)
  for(drafts in listOf(true,false)){
   val file=call("export.prose",range.put("includeDrafts",drafts))
   assertFalse(file.has("text"));assertTrue(file.getBoolean("temporary"))
   assertEquals(1,file.getInt("chapterCount"))
   val staged=SourceService.file(ctx,file.getString("token"))
   assertTrue(staged.readText().endsWith(if(drafts)latestText else formalText))
   staged.delete()
  }
  assertTrue(runCatching{call("export.prose",range.put("end",0))}.isFailure)
  assertEquals("奇幻推理",restored.getString("genre"))
 }
 @Test fun `ZIP preserves preparations resources drafts and native history and rejects traversal`()=runBlocking<Unit>{
  val p=prepared();call("chapter.save",obj("projectId" to p,"volume" to "volume-01","number" to 1,"expectedVersion" to null,"text" to "手机端正式正文，等待桌面修改。"))
  val importedPreset=call("presets.import",obj("projectId" to p,"name" to "测试预设.json","text" to "{\"temperature\":0.7,\"prompts\":[{\"identifier\":\"main\",\"role\":\"system\",\"content\":\"保留预设\"}],\"prompt_order\":[{\"character_id\":100001,\"order\":[{\"identifier\":\"main\",\"enabled\":true}]}]}"))
  val presetId=importedPreset.getJSONObject("item").getString("id")
  call("presets.bind",obj("projectId" to p,"scope" to "task","taskType" to "review","presetId" to presetId,"revision" to 1))
  call("worldbooks.import",obj("projectId" to p,"name" to "测试世界书.json","bind" to true,"text" to "{\"entries\":{\"0\":{\"uid\":0,\"key\":[],\"content\":\"WORLD_BOOK_CONST\",\"constant\":true}}}"))
  val worldPreview=call("prompt.preview",obj("projectId" to p,"task" to obj("kind" to "prose","volume" to "volume-01","number" to 1)));assertTrue(previewWire(p,worldPreview).contains("WORLD_BOOK_CONST"));assertEquals(11,worldPreview.array("blocks").length())
  val exported=call("archive.export",obj("projectId" to p));val output=File(System.getProperty("dragon.testOutputDir")).apply{mkdirs()};SourceService.file(ctx,exported.getString("token")).copyTo(File(output,"android-export.zip"),overwrite=true)
  val imported=call("archive.import",obj("token" to exported.getString("token"))).getJSONObject("work");assertNotEquals(p,imported.getString("id"));assertEquals("手机端正式正文，等待桌面修改。",call("chapter.read",obj("projectId" to imported.getString("id"),"volume" to "volume-01","number" to 1)).getString("text"));assertEquals(1,imported.array("presets").length());assertEquals(1,imported.array("worldbooks").length())
  val token=uuid();val bad=File(SourceService.staging(ctx),token);ZipOutputStream(bad.outputStream()).use{it.putNextEntry(ZipEntry("../escape"));it.write(byteArrayOf(1));it.closeEntry()}
  try{call("archive.import",obj("token" to token));fail("must reject traversal")}catch(e:AppFailure){assertEquals("ARCHIVE_PATH",e.errorCode)}
 }
 @Test fun `desktop return archive uses edited originals instead of stale mobile snapshot`()=runBlocking<Unit>{
  val file=File(System.getProperty("dragon.testOutputDir"),"desktop-return.zip");Assume.assumeTrue("run tools/test-desktop-roundtrip.mjs first",file.isFile)
  val token=uuid();file.copyTo(File(SourceService.staging(ctx),token),overwrite=true);val imported=call("archive.import",obj("token" to token)).getJSONObject("work");val id=imported.getString("id")
  assertEquals("桌面改版题材",imported.getString("genre"))
  val latest=PresetBindings.effective(imported,"prose","prose")!!
  val locked=PresetBindings.effective(imported,"review","prose-validation")!!
  assertEquals(2,latest.getInt("revision"));assertTrue(latest.getString("rawText").contains("桌面预设修订"))
  assertEquals(1,locked.getInt("revision"));assertTrue(locked.getString("rawText").contains("保留预设"))
  assertEquals("桌面编辑后的正文。",call("chapter.read",obj("projectId" to id,"volume" to "volume-01","number" to 1)).getString("text"));assertEquals(1,imported.array("presets").length());assertEquals(1,imported.array("worldbooks").length())
  assertTrue(call("workspace.read",obj("projectId" to id)).getJSONObject("workflowGate").array("volumes").getJSONObject(0).getBoolean("preparationComplete"))
 }
 @Test fun `sources remain separate identities merge by selected fields and deletion rejects stale buffers`()=runBlocking<Unit>{
  val p=prepared();val before=call("library.read",obj("projectId" to p)).array("cards").length()
  val data=obj("name" to "璃音","description" to "银龙灯塔守望者","personality" to "谨慎","scenario" to "海岸灯塔","first_mes" to "来信到了","mes_example" to "你好","assets" to JSONArray().put(obj("uri" to "BASE64_NOT_IN_PROMPT")),"character_book" to obj("extensions" to JSONObject(),"entries" to JSONArray().put(obj("keys" to JSONArray(),"content" to "海岸灯塔的旧规","constant" to true))))
  val input=obj("projectId" to p,"name" to "璃音.json","text" to obj("spec" to "chara_card_v3","spec_version" to "3.0","data" to data).toString())
  val previewSource=call("sources.import-preview",input)
  assertEquals("银龙灯塔守望者",previewSource.getJSONObject("sourcePreview").getString("description"))
  assertEquals(1,previewSource.getInt("worldbookEntries"))
  assertEquals(0,call("sources.list",obj("projectId" to p)).array("sources").length())
  val source=call("sources.save",input.copy().put("expectedFileHash",previewSource.getString("fileHash")).put("saveEmbeddedWorldbook",true)).getJSONObject("source")
  val duplicate=call("sources.save",obj("projectId" to p,"name" to "璃音副本.json","text" to obj("data" to data,"spec_version" to "3.0","spec" to "chara_card_v3").toString(2)));assertTrue(duplicate.getBoolean("reused"));assertEquals(2,duplicate.getJSONObject("source").array("variants").length())
  val v1=call("sources.save",obj("projectId" to p,"name" to "v1.json","text" to data.toString())).getJSONObject("source");assertNotEquals(source.getString("id"),v1.getString("id"))
  val png=java.io.ByteArrayOutputStream();png.write(byteArrayOf(137.toByte(),80,78,71,13,10,26,10))
  fun chunk(type:String,bytes:ByteArray){val stream=java.io.DataOutputStream(png);stream.writeInt(bytes.size);val name=type.toByteArray();stream.write(name);stream.write(bytes);val crc=java.util.zip.CRC32();crc.update(name);crc.update(bytes);stream.writeInt(crc.value.toInt())}
  val v2=data.copy().put("creator_notes","").put("system_prompt","").put("post_history_instructions","").put("alternate_greetings",JSONArray()).put("tags",JSONArray()).put("creator","").put("character_version","1").put("extensions",JSONObject())
  chunk("tEXt","chara\u0000${android.util.Base64.encodeToString(obj("spec" to "chara_card_v2","spec_version" to "2.0","data" to v2).toString().toByteArray(),android.util.Base64.NO_WRAP)}".toByteArray());chunk("IEND",byteArrayOf())
  val token=uuid();File(SourceService.staging(ctx),token).writeBytes(png.toByteArray());call("sources.save",obj("projectId" to p,"name" to "v2.png","token" to token))
  val project=call("library.read",obj("projectId" to p));assertEquals(before,project.array("cards").length());assertFalse(project.array("worldbooks").getJSONObject(0).getBoolean("bound"))
  val preview=call("prompt.preview",obj("projectId" to p,"task" to obj("kind" to "preparation","phase" to "P2","volume" to "volume-01","sourceId" to source.getString("id"),"mode" to "extract")));assertFalse(previewWire(p,preview).contains("BASE64_NOT_IN_PROMPT"));assertTrue(previewWire(p,preview).contains("银龙灯塔守望者"))
  val candidate=obj("type" to "character","title" to "璃音","content" to "银龙灯塔守望者","state" to obj("name" to "璃音","identity" to "灯塔守望者","appearance" to "银发龙角","personality" to "谨慎","motivation" to "查明来信","currentCondition" to "守在灯塔"),"plan" to "调查海岸","authorNotes" to obj("notes" to "原备注","secrets" to "不可提前知晓的秘密"))
  suspend fun manual(value:JSONObject)=call("preparation.manual",obj("projectId" to p,"task" to obj("phase" to "P2","volume" to "volume-01"),"text" to obj("cards" to JSONArray().put(value),"plots" to JSONArray()).toString())).getJSONObject("job")
  val first=manual(candidate);call("candidates.adopt",obj("projectId" to p,"jobId" to first.getString("id")))
  val character=call("library.read",obj("projectId" to p)).array("cards").objects().single{it.optString("type")=="character"};val identity=character.getString("characterId")
  val incoming=candidate.copy().put("title","璃音新身份");incoming.getJSONObject("state").put("name","璃音新身份").put("appearance","黑发龙角");incoming.put("plan","新计划").put("authorNotes",obj("notes" to "新备注","secrets" to "新秘密"))
  val second=manual(incoming);val candidateId=second.getJSONObject("candidates").array("cards").getJSONObject(0).getString("id")
  call("candidates.adopt",obj("projectId" to p,"jobId" to second.getString("id"),"merges" to obj(candidateId to obj("targetId" to character.getString("id"),"expectedVersion" to character.getString("version"),"fields" to JSONArray(listOf("appearance")),"notes" to true))))
  val merged=call("card.read",obj("projectId" to p,"cardId" to character.getString("id")));assertEquals(identity,merged.getString("characterId"));assertEquals("璃音",merged.getJSONObject("character").getJSONObject("state").getString("name"));assertEquals("黑发龙角",merged.getJSONObject("character").getJSONObject("state").getString("appearance"));assertEquals("不可提前知晓的秘密",merged.getJSONObject("character").getJSONObject("authorNotes").getString("secrets"));assertEquals("新备注",merged.getJSONObject("character").getJSONObject("authorNotes").getString("notes"))
  val empty=call("chapter.read",obj("projectId" to p,"volume" to "volume-01","number" to 1));val range=call("prose.delete-preview",obj("projectId" to p,"volume" to "volume-01","start" to 1,"end" to 1));call("prose.delete",obj("projectId" to p,"volume" to "volume-01","start" to 1,"end" to 1,"expectedVersion" to range.getString("version"),"scopeVersion" to range.getString("scopeVersion")))
  try{call("chapter.save",obj("projectId" to p,"volume" to "volume-01","number" to 1,"text" to "旧缓冲不能复活","expectedVersion" to empty.opt("version")));fail("must reject deleted buffer")}catch(error:AppFailure){assertEquals("VERSION_CONFLICT",error.errorCode)}
  val fresh=call("chapter.read",obj("projectId" to p,"volume" to "volume-01","number" to 1));call("chapter.save",obj("projectId" to p,"volume" to "volume-01","number" to 1,"text" to "重新打开后写入新稿","expectedVersion" to fresh.opt("version"),"expectedDeletionVersion" to fresh.getString("deletionVersion")))
 }

 @Test fun `Comfy remote task resumes without resubmission and invalid image preserves old portrait`()=runBlocking<Unit>{
  val p=prepared();val card=call("card.create",obj("projectId" to p,"card" to obj("type" to "character","title" to "璃音","content" to "银龙","volume" to "volume-01","character" to obj("state" to obj("name" to "璃音"))))).getJSONObject("card")
  withContext(engine.dispatcher){val project=engine.repo.project(p);project.put("portraits",obj(card.getString("id") to obj("version" to "old-image","prompt" to "旧提示词")));engine.saveProject(project)}
  val submits=java.util.concurrent.atomic.AtomicInteger();val comfy=MockWebServer();comfy.dispatcher=object:Dispatcher(){override fun dispatch(request:RecordedRequest):MockResponse=when{
   request.path!!.contains("object_info")->MockResponse().setBody(obj("CheckpointLoaderSimple" to obj("input" to obj("required" to obj("ckpt_name" to JSONArray().put(JSONArray(listOf("dragon.safetensors"))))))).toString())
   request.path=="/prompt"->{submits.incrementAndGet();assertTrue(JSONObject(request.body.readUtf8()).getJSONObject("prompt").has("7"));MockResponse().setBody("{\"prompt_id\":\"remote-test\"}")}
   request.path!!.startsWith("/history")->MockResponse().setBody("{\"remote-test\":{\"outputs\":{\"7\":{\"images\":[{\"filename\":\"test.png\"}]}}}}")
   else->MockResponse().setBody("invalid-image")
  }};comfy.start()
  try{
   val config=obj("url" to comfy.url("").toString().trimEnd('/'),"checkpoint" to "dragon.safetensors","width" to 768,"height" to 1024);call("comfy.save",obj("config" to config));assertEquals(1,call("comfy.test").array("checkpoints").length())
   val job=call("portrait.start",obj("projectId" to p,"cardId" to card.getString("id"),"prompt" to "silver dragon")).getJSONObject("job");assertEquals("failed",settle(p,job.getString("id")).getString("state"))
   assertEquals("old-image",call("portrait.read",obj("projectId" to p,"cardId" to card.getString("id"))).getString("version"))
   val resumed=call("workflow.resume",obj("projectId" to p,"jobId" to job.getString("id"))).getJSONObject("job");assertEquals("failed",settle(p,resumed.getString("id")).getString("state"));assertEquals(1,submits.get())
  }finally{comfy.shutdown()}
 }
 @Test fun `review batch rewrite must not reuse chapter one rewriteSource in chapter two`()=runBlocking<Unit>{
  val p=prepared();val marker="UNIQUE_OLD_CHAPTER_ONE";val old=call("chapter.save",obj("projectId" to p,"volume" to "volume-01","number" to 1,"expectedVersion" to null,"text" to marker))
  val started=call("workflow.start",obj("projectId" to p,"task" to obj("kind" to "prose","volume" to "volume-01","number" to 1,"count" to 2),"expectedChapterVersion" to old.getString("version")))
  val final=settle(p,started.getJSONObject("job").getString("id"));assertEquals(final.optString("reason"),"completed",final.getString("state"))
  assertFalse("第二章不应含已经被重写替换的第一章旧稿",prompts.last().contains(marker))
 }
 @Test fun `review resume must not adopt text generated against old project sources`()=runBlocking<Unit>{
  val p=prepared();val stale="STALE_RESULT_FROM_OLD_WORLD";val jobId=uuid()
  withContext(engine.dispatcher){val project=engine.repo.project(p);val task=obj("kind" to "prose","volume" to "volume-01","number" to 1,"count" to 1);engine.repo.saveJob(obj("id" to jobId,"projectId" to p,"kind" to "prose","state" to "paused","projectVersion" to project.getString("version"),"resumeSources" to engine.resumeSources(p),"task" to task,"originalInput" to obj("projectId" to p,"task" to task,"expectedChapterVersion" to null),"chapterRuns" to obj("volume-01:1" to obj("number" to 1,"expectedVersion" to null,"selectedText" to stale,"generationComplete" to true))))
   project.put("version",uuid()).put("generalRevisionMarker","NEW_WORLD");engine.repo.saveProject(project)
  }
  try{call("workflow.resume",obj("projectId" to p,"jobId" to jobId));fail("来源变化必须拒绝恢复")}catch(e:AppFailure){assertEquals("SOURCE_CHANGED",e.errorCode)}
  assertNotEquals(stale,call("chapter.read",obj("projectId" to p,"volume" to "volume-01","number" to 1)).optString("text"))
 }
 @Test fun `unchanged checkpoint resumes without regenerating selected prose`()=runBlocking<Unit>{
  val p=prepared();val text="可恢复的已生成正文。";val id=uuid();val before=server.requestCount
  withContext(engine.dispatcher){val task=obj("kind" to "prose","volume" to "volume-01","number" to 1,"count" to 1);engine.repo.saveJob(obj("id" to id,"projectId" to p,"kind" to "prose","state" to "paused","resumeSources" to engine.resumeSources(p),"task" to task,"originalInput" to obj("projectId" to p,"task" to task,"expectedChapterVersion" to null),"chapterRuns" to obj("volume-01:1" to obj("number" to 1,"expectedVersion" to null,"selectedText" to text))))}
  val resumed=call("workflow.resume",obj("projectId" to p,"jobId" to id)).getJSONObject("job");assertEquals("completed",settle(p,resumed.getString("id")).getString("state"));assertEquals(before,server.requestCount);assertEquals(text,call("chapter.read",obj("projectId" to p,"volume" to "volume-01","number" to 1)).getString("text"))
 }

 @Test fun `imported candidate can retain a relationship to an existing identity when adopted`()=runBlocking<Unit>{
  val p=prepared();val anchor=call("card.create",obj("projectId" to p,"card" to obj("type" to "character","title" to "璃音","content" to "银龙","volume" to "volume-01","character" to obj("state" to obj("name" to "璃音"))))).getJSONObject("card")
  val candidate=obj("title" to "海岚","content" to "灯塔见证人","origin" to "extracted","evidence" to JSONArray(listOf("灯塔见证人")),"state" to obj("name" to "海岚","identity" to "灯塔见证人","relationships" to JSONArray().put(obj("targetCharacterId" to anchor.getString("characterId"),"description" to "璃音的友人"))))
  val raw=obj("cards" to JSONArray().put(candidate),"plots" to JSONArray()).toString();val task=obj("kind" to "preparation","phase" to "P2","volume" to "volume-01","sourceId" to "source-test","sourceText" to "灯塔见证人","characterImportVersion" to 1,"characterGenerationVersion" to 1)
  val id=uuid();withContext(engine.dispatcher){val parsed=engine.compiler.invoke(obj("operation" to "candidates","text" to raw,"options" to task.copy().put("characterIdentities",JSONArray().put(obj("id" to anchor.getString("characterId"),"name" to "璃音")))));for(c in parsed.array("cards").objects())c.put("id","card-${uuid()}").put("version",uuid());engine.repo.saveJob(obj("id" to id,"projectId" to p,"projectVersion" to engine.repo.project(p).getString("version"),"state" to "completed","kind" to "preparation","task" to task,"output" to raw,"candidates" to parsed))}
  call("candidates.adopt",obj("projectId" to p,"jobId" to id));val saved=call("library.read",obj("projectId" to p)).array("cards").objects().single{it.optString("title")=="海岚"};assertEquals(anchor.getString("characterId"),saved.getJSONObject("character").getJSONObject("state").array("relationships").getJSONObject(0).getString("targetCharacterId"))
 }

 @Test fun `editing and reparsing chapter collections keeps summary separate and content consistent`()=runBlocking<Unit>{
  val p=prepared();val started=call("workflow.start",obj("projectId" to p,"task" to obj("kind" to "preparation","phase" to "P6","volume" to "volume-01"))).getJSONObject("job");val job=settle(p,started.getString("id"));assertEquals("completed",job.getString("state"));val first=job.getJSONObject("candidates").array("cards").getJSONObject(0);val summary=first.getString("unitSummary");val chapters=JSONArray(first.getJSONArray("chapters").toString());chapters.getJSONObject(0).put("content",chapters.getJSONObject(0).getString("content")+"作者补充的行动。");
  val edited=call("candidates.edit",obj("projectId" to p,"jobId" to job.getString("id"),"candidateId" to first.getString("id"),"expectedVersion" to first.getString("version"),"patch" to obj("chapters" to chapters)));assertTrue(edited.getJSONObject("candidates").array("cards").getJSONObject(0).getString("content").contains("作者补充的行动。"))
  val reparsed=call("candidates.reparse",obj("projectId" to p,"jobId" to job.getString("id"),"text" to edited.getString("editedOutput")));assertEquals(summary,reparsed.getJSONObject("candidates").array("cards").getJSONObject(0).getString("unitSummary"))
 }


 @Test fun `chapter titles follow edited outlines and compact reads preserve versions`()=runBlocking<Unit>{
  val id=prepared()
  val scope=obj("projectId" to id,"volume" to "volume-01")
  val titles=call("chapter.titles.read",scope).getJSONObject("titles")
  assertEquals(30,titles.length())
  val collection=call("workspace.read",scope).getJSONObject("project").array("cards").objects()
   .first{it.optString("type")=="chapter-collection"&&it.optInt("number")==1}
  val card=call("card.read",scope.copy().put("cardId",collection.getString("id")))
  val chapters=card.getJSONArray("chapters")
  chapters.getJSONObject(0).put("title","银色潮汐")
  call("card.save",scope.copy().put("cardId",card.getString("id")).put("expectedVersion",card.getString("version"))
   .put("chapters",chapters).put("unitSummary",card.optString("unitSummary")))
  assertEquals("银色潮汐",call("chapter.titles.read",scope).getJSONObject("titles").getString("1"))
  val first=scope.copy().put("number",1)
  val saved=call("chapter.save",first.copy().put("text","灯塔的信").put("summaryOnly",true))
  assertTrue(call("export.prose",scope.copy().put("includeDrafts",true)).getString("text").contains("## 第1章 银色潮汐"))
  val compact=call("chapter.read",first.copy().put("editorOnly",true))
  assertEquals("灯塔的信",compact.getString("text"))
  assertEquals(saved.getString("version"),compact.getString("version"))
  assertFalse(compact.has("formal"))
  assertEquals("灯塔的信",call("chapter.read",first).getString("text"))
 }
}
