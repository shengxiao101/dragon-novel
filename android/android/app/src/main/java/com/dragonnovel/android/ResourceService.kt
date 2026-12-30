package com.dragonnovel.android

import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal class ResourceService(private val e:Engine){
 private val repo=e.repo
 private suspend fun compile(operation:String,vararg pairs:Pair<String,Any?>)=e.compiler.invoke(obj("operation" to operation,*pairs))
 private fun owned(input:JSONObject):JSONObject{val p=repo.project(input.getString("projectId"));e.assertIdle(p.getString("id"));return p}
 private fun checkVersion(actual:JSONObject,input:JSONObject){requireApp(actual.nullString("version")==input.nullString("expectedVersion"),"VERSION_CONFLICT","资料已更新，请重新打开")}
 suspend fun dispatch(method:String,input:JSONObject):JSONObject?=when(method){
  "preferences.read"->e.preferences()
  "preferences.save"->{
   val p=input.copy()
   val entries=p.optJSONArray("generalGenerationRuleEntries")
   if(entries!=null){
    requireApp(entries.length() in 1..128 && (0 until entries.length()).all{entries.opt(it) is String},"INPUT","通用规则条目格式不正确")
    p.put("generalGenerationRules",(0 until entries.length()).joinToString("\n\n"){entries.getString(it)})
   }
   requireApp(p.optString("generalGenerationRules").length<=32000,"INPUT","通用规则最多 32000 字符")
   p.put("version",uuid());repo.saveSetting("preferences",p);p
  }
  "library.ideate"->{val settings=repo.setting("models");val defaults=settings.optJSONObject("defaults") ?: JSONObject();val profileId=defaults.optString("setting").ifEmpty{defaults.optString("global")};val profile=settings.array("profiles").objects().firstOrNull{it.getString("id")==profileId} ?: throw AppFailure("MODEL_REQUIRED","请先配置设定模型");val wire=compile("book-ideation-request","input" to input,"rules" to e.preferences().optString("generalGenerationRules"),"profile" to profile).getJSONObject("wire");val result=e.network.generate(input.optString("requestId",uuid()),profile,e.vault.resolve(credentialId(profile)),wire,{},{});compile("book-ideation-result","input" to input,"text" to result.getString("text"))}
  "library.read"->if(input.optBoolean("coreOnly"))repo.projectCore(input.getString("projectId")) else e.projectWithImports(input.getString("projectId")).apply{if(input.optBoolean("omitPresets"))remove("presets") else e.presets.attach(this)
   if(input.optBoolean("summarizeWorldbooks"))put("worldbooks",JSONArray(array("worldbooks").objects().map{ResourceTransfer.worldbookSummary(it)}))}
  "library.update"->{
   val project=owned(input);checkVersion(project,input)
   val title=input.getString("title").trim()
   val idea=input.optString("idea")
   val genre=input.optString("genre",project.optString("genre","未分类")).trim().ifEmpty{"未分类"}
   requireApp(title.length in 1..80,"INPUT","书名无效")
   requireApp(genre.length<=80,"INPUT","题材最多 80 字")
   if(title!=project.getString("title")||idea!=project.optString("idea")){
    val cards=project.array("cards").objects().filterNot{it.optString("id")=="work-creation-origin"}.toMutableList()
    cards.add(compile("creation-origin","title" to title,"idea" to idea).put("version",uuid()))
    project.put("title",title).put("idea",idea).put("cards",JSONArray(cards))
   }
   project.put("genre",genre)
   e.saveProject(project)
   obj("work" to (if(input.optBoolean("summaryOnly"))e.workspaceProject(project) else project))
  }
  "library.delete"->{val p=owned(input);checkVersion(p,input);repo.transaction{repo.removeProject(p.getString("id"));e.publish(p.getString("id"),"library",JSONObject())};obj("ok" to true)}
  "card.read"->{val p=repo.project(input.getString("projectId"));p.array("cards").objects().firstOrNull{it.optString("id")==input.getString("cardId")} ?: throw AppFailure("NOT_FOUND","卡片不存在")}
  "card.create","card.save"->saveCard(input,method=="card.create")
  "card.delete-preview"->{val p=repo.project(input.getString("projectId"));val targets=cardDeletion(p,input.getString("cardId"));obj("ids" to JSONArray(targets.map{it.getString("id")}),"names" to JSONArray(targets.map{it.optString("title")}),"version" to p.getString("version"))}
  "card.delete"->{val p=owned(input);checkVersion(p,input);val ids=cardDeletion(p,input.getString("cardId")).map{it.getString("id")}.toSet();p.put("cards",JSONArray(p.array("cards").objects().filterNot{it.optString("id") in ids}));e.saveProject(p);obj("ok" to true)}
  "prose.delete-preview"->{val p=repo.project(input.getString("projectId"));val range=chapterRange(p,input);obj("version" to p.getString("version"),"scopeVersion" to deletionScope(p,input,range),"chapters" to JSONArray(repo.rangeSummaries(p.getString("id"),input.getString("volume"),range).map{obj("number" to it.optInt("number"),"version" to it.opt("version"))}),"memoryUnits" to JSONArray(p.array("cards").objects().filter{it.optString("type")=="unit-memory"&&it.optString("volume")==input.getString("volume")&&it.optInt("number")*15>=range.first}.map{it.optInt("number")}))}
  "prose.delete"->{val p=owned(input);checkVersion(p,input);val range=chapterRange(p,input);requireApp(input.optString("scopeVersion")==deletionScope(p,input,range),"VERSION_CONFLICT","清理范围内正文已变化，请重新预览");val deletion=p.optJSONObject("chapterDeletions") ?: JSONObject();for(n in range)deletion.put("${input.getString("volume")}:$n",uuid());p.put("chapterDeletions",deletion);p.put("cards",JSONArray(p.array("cards").objects().filterNot{it.optString("type")=="unit-memory"&&it.optString("volume")==input.getString("volume")&&it.optInt("number")*15>=range.first}));repo.transaction{repo.removeChapters(p.getString("id"),input.getString("volume"),range.first,range.last);e.saveProject(p)};obj("ok" to true)}
  "presets.list"->{val p=e.projectWithImports(input.getString("projectId"))
   obj("items" to JSONArray(e.presets.summaries()),"bindings" to (p.optJSONObject("presetBindings") ?: JSONObject()))}
  "presets.read","worldbooks.read"->{
   val preset=method=="presets.read"
   val transfer=if(preset)e.presetTransfer else e.worldbookTransfer
   if(input.has("readId"))transfer.page(input)
   else {
    val p=e.projectWithImports(input.getString("projectId"))
    val id=input.getString(if(preset)"presetId" else "bookId")
    val item=(if(preset)e.presets.get(id) else p.array("worldbooks").objects().firstOrNull{it.optString("bookId")==id})
     ?:throw AppFailure("NOT_FOUND",if(preset)"预设不存在" else "世界书不存在")
    transfer.page(input,item)
   }
  }
  "presets.save-part"->e.presetTransfer.append(input)
  "worldbooks.save-part"->e.worldbookTransfer.append(input)
  "worldbooks.list"->{
   val p=e.projectWithImports(input.getString("projectId"))
   val books=p.array("worldbooks")
   obj("items" to if(input.optBoolean("summaryOnly"))JSONArray(books.objects().map{ResourceTransfer.worldbookSummary(it)}) else books,
    "bindings" to (p.optJSONObject("presetBindings") ?: JSONObject()))
  }
  "presets.export","worldbooks.export"->{
   val project=e.projectWithImports(input.getString("projectId"))
   val preset=method=="presets.export"
   val key=if(preset)"presets" else "worldbooks"
   val field=if(preset)"id" else "bookId"
   val id=input.getString(if(preset)"presetId" else "bookId")
   val item=(if(preset)e.presets.get(id) else project.array(key).objects().firstOrNull{it.optString(field)==id})
    ?:throw AppFailure("NOT_FOUND","资料不存在")
   val token=uuid()
   val file=File(SourceService.staging(e.context),token)
   withContext(Dispatchers.IO){try{file.writeText(item.getString("rawText"),Charsets.UTF_8)}catch(error:Exception){file.delete();throw error}}
   val label=item.optString("sourceName").replace(Regex("""[^\p{L}\p{N}._ ()-]"""),"-").take(100).ifBlank{if(preset)"预设" else "世界书"}
   obj("token" to token,"name" to if(label.endsWith(".json",ignoreCase=true))label else "$label.json","type" to "application/json","temporary" to true)
  }
  "presets.import","presets.save","worldbooks.import","worldbooks.save"->saveExternal(method,input)
  "presets.bind"->{
   val project=owned(input)
   val slot=if(input.optString("scope")=="task")input.getString("taskType") else "project"
   e.presets.attach(project,input.getString("presetId"))
   PresetBindings.bind(project,slot,input.getString("presetId"),if(input.isNull("revision"))null else input.getInt("revision"))
   project.remove("presets");e.saveProject(project);obj("ok" to true)
  }
  "presets.copy"->{
   val project=owned(input)
   val original=e.presets.get(input.getString("presetId")) ?: throw AppFailure("NOT_FOUND","预设不存在")
   requireApp(original.getInt("revision")==input.getInt("expectedRevision"),"VERSION_CONFLICT","预设已有新版本，请刷新")
   val name=original.getString("sourceName").removeSuffix(".json").take(228)+" · 副本"
   var title=name+".json";var n=2
   val names=e.presets.summaries().map{it.optString("sourceName")}.toSet()
   while(title in names)title=name+" "+n++ +".json"
   val copy=normalizeExternal(true,title,original.getString("rawText"),1,"p-"+sha(uuid()).take(16))
   e.presets.save(project,copy,false);obj("item" to ResourceTransfer.presetSummary(copy))
  }
  "worldbooks.bind"->{val p=owned(input);val book=p.array("worldbooks").objects().firstOrNull{it.getString("bookId")==input.getString("bookId")} ?: throw AppFailure("NOT_FOUND","世界书不存在");book.put("bound",input.optBoolean("enabled"));e.saveProject(p);obj("ok" to true)}
  "presets.delete","worldbooks.delete"->{val p=owned(input);val preset=method.startsWith("presets");val key=if(preset)"presets" else "worldbooks";val field=if(preset)"id" else "bookId";val id=input.getString(field);if(preset)e.presets.attach(p,id);val item=p.array(key).objects().firstOrNull{it.optString(field)==id} ?: throw AppFailure("NOT_FOUND","资料不存在");requireApp(item.optInt("revision")==input.getInt("expectedRevision"),"VERSION_CONFLICT","修订已变化");p.put(key,JSONArray(p.array(key).objects().filterNot{it.optString(field)==id}));if(preset){val b=p.optJSONObject("presetBindings") ?: JSONObject();if(b.optString("project")==id){b.remove("project");b.optJSONObject("pins")?.remove("project")};val tasks=b.optJSONObject("tasks") ?: JSONObject();for(k in tasks.keys().asSequence().toList())if(tasks.optString(k)==id){tasks.remove(k);b.optJSONObject("pins")?.remove(k)};p.put("presetBindings",b);e.presets.delete(p,id)}else e.saveProject(p);obj("ok" to true)}
  "validation.adopt"->{
   val project=owned(input)
   val projectId=project.getString("id")
   val job=repo.job(input.getString("jobId"))
   requireApp(job.optString("projectId")==projectId&&job.optBoolean("checkOnly")&&job.optString("state")=="completed",
    "STATE","这条记录没有可采纳的校验结果")
   if(job.optBoolean("adopted"))obj("alreadyAdopted" to true)
   else {
    val review=job.optJSONObject("reviewResult") ?: throw AppFailure("STATE","校验结果不存在")
    val volume=review.getString("volume");val number=review.getInt("number")
    val current=repo.chapter(projectId,volume,number)
    requireApp(review.optBoolean("changed")&&job.optString("output").isNotBlank(),"STATE","校验未建议修改正文")
    requireApp(current.nullString("version")==review.nullString("expectedVersion")&&
     project.optJSONObject("chapterDeletions")?.nullString("$volume:$number")==review.nullString("expectedDeletionVersion"),
     "VERSION_CONFLICT","正文已变化，请重新校验")
    requireApp(e.gate(project).array("volumes").objects().any{it.optString("id")==volume&&it.optBoolean("preparationComplete")},
     "PROSE_LOCKED","本卷准备资料已变化，请先完成创作准备")
    val text=job.getString("output")
    val saved=current.copy().put("text",text).put("version",sha(text)).put("adopted",true).put("updatedAt",now())
     .put("validation",review.array("validations")).apply{remove("formal")}
    repo.transaction{repo.saveChapter(projectId,saved);repo.saveJob(job.put("adopted",true));e.publish(projectId,"workspace",JSONObject())}
    obj("chapter" to saved)
   }
  }
  "validation.save"->{val p=owned(input);val policy=input.getJSONObject("policy");requireApp(policy.optInt("rounds") in 0..2&&validProseRetry(policy.opt("autoRetry")),"INPUT","校验选项无效");p.put("validationPolicy",policy);e.saveProject(p);obj("policy" to policy)}
  "preparation.template"->{val p=repo.project(input.getString("projectId"));compile("preparation-template","phase" to input.getString("phase"),"units" to p.array("volumes").objects().first{it.getString("id")==input.getString("volume")}.getInt("chapterCount")/15)}
  "preparation.manual"->{
   val p=owned(input);val task=input.getJSONObject("task").copy().put("kind","preparation").put("blueprintVersion",1).put("blueprintSchemaVersion",2).put("planningVersion",1).put("planningSchemaVersion",1).put("characterGenerationVersion",1).put("incrementalVersion",1)
   compile("check-allowed","project" to e.compilerProject(p),"runtime" to e.workflowRuntime(p.getString("id")),"workflowSummaries" to true,"task" to task)
   if(task.optString("phase") in listOf("P5","P6"))task.put("count",p.array("volumes").objects().first{it.getString("id")==task.getString("volume")}.getInt("chapterCount")/15)
   val supplied=JSONObject(input.getString("text"));val statuses=supplied.array("cards").objects().associate{it.optString("slot") to it.optString("status")};if(task.optString("phase") in listOf("P0","P1"))for(c in supplied.array("cards").objects()){c.put("status","mixed").put("authority","ai")};val raw=supplied.toString();val candidates=compile("candidates","text" to raw,"options" to e.candidateOptions(p,task));for(c in candidates.array("cards").objects()){c.put("id","card-${uuid()}").put("version",uuid());if(statuses[c.optString("blueprintSlot")]=="confirmed")c.put("blueprintStatus","confirmed").put("blueprintAuthority","author")}
   val job=obj("id" to uuid(),"projectId" to p.getString("id"),"projectVersion" to p.getString("version"),"kind" to "preparation","task" to task,"state" to "completed","authorEdited" to true,"candidatesVersion" to uuid(),"output" to raw,"candidates" to candidates,"report" to compile("report","text" to raw,"options" to e.candidateOptions(p,task)),"createdAt" to now(),"completedAt" to now(),"originalInput" to input)
   repo.saveJob(job);e.publish(p.getString("id"),"workspace",JSONObject());obj("job" to job)
  }
  "candidates.preview.read"->candidatePreview(input)
  "candidates.discard"->{
   val project=input.getString("projectId")
   e.assertIdle(project)
   val job=repo.job(input.getString("jobId"))
   requireApp(job.optString("projectId")==project&&job.optString("kind")=="preparation"&&job.optString("state")=="completed"&&!job.optBoolean("adopted"),"STATE","没有可放弃的候选")
   requireApp(input.has("expectedCandidatesVersion"),"VERSION_CONFLICT","请重新打开候选列表")
   checkSelection(job,input)
   val count=job.getJSONObject("candidates").array("cards").objects().count{job.optJSONObject("adoptedIds")?.has(it.getString("id"))!=true}
   requireApp(count>0,"STATE","没有可放弃的候选")
   // Keep the original response and adoption history for the read-only audit.
   job.put("candidatesDiscarded",true).put("discardedCount",count).put("candidatesVersion",uuid())
   repo.transaction{repo.saveJob(job);e.publish(project,"workspace",obj("jobId" to job.getString("id")))}
   obj("discarded" to count)
  }
  "candidates.edit","candidates.delete","candidates.reparse"->editCandidates(method,input)
  "candidates.adopt"->adopt(input)
  "workflow.improve"->{
   val project=owned(input)
   val job=repo.job(input.getString("jobId"))
   requireApp(job.getString("projectId")==project.getString("id")&&job.optString("kind")=="preparation"&&
    !job.optBoolean("candidatesDiscarded")&&!job.optBoolean("authorEdited")&&!job.has("editedOutput")&&!job.optBoolean("adopted")&&
    (job.optJSONObject("adoptedIds")?.length() ?: 0)==0,"STATE","已有手动修改或采纳记录，请在候选或正式卡片中继续编辑")
   requireApp(job.nullString("projectVersion")==project.nullString("version"),"SOURCE_CHANGED","作品资料已变化，请重新生成候选")
   val raw=job.optString("output")
   val task=job.getJSONObject("originalInput").getJSONObject("task").selectExcept("preparationImprovement","dynamicPayload")
   val options=e.candidateOptions(project,job.getJSONObject("task")).put("existingCards",project.array("cards"))
   val plan=compile("improvement-plan","text" to raw,"options" to options)
   requireApp(plan.optBoolean("recover")||plan.array("targets").length()>0,"REPORT_VALID","没有可单独修复的缺陷")
   e.start(job.getJSONObject("originalInput").selectExcept("previewId","resumeJobId","repairBaseOutput")
    .put("task",task).put("repairBaseOutput",raw))
  }
  "memory.generate"->{val p=owned(input);val job=obj("id" to uuid(),"projectId" to p.getString("id"),"state" to "running","kind" to "unit-memory","task" to obj("kind" to "unit-memory","volume" to input.getString("volume"),"unit" to input.getInt("unit")),"originalInput" to input.copy().put("task",obj("kind" to "unit-memory")));e.launchMaintenance(job){ProseCoordinator(e).ensureMemory(job,input.getString("volume"),input.getInt("unit"))};obj("job" to job)}
  "prompt-audit.list","prompt-audit.read","prompt-audit.page.read","prompt-audit.compare.read","prompt-audit.copy","prompt-audit.export"->PromptAuditService(e).dispatch(method,input)
  "sources.import-preview","sources.save","sources.list","sources.read"->SourceService(e).dispatch(method,input)
  "archive.export","archive.import"->ArchiveService(e).dispatch(method,input)
  "comfy.read","comfy.save","comfy.test","portrait.start","portrait.read","portrait.stop"->PortraitService(e).dispatch(method,input)
  else->null
 }
 suspend fun saveCard(input:JSONObject,create:Boolean=false):JSONObject{
  val p=owned(input);val cards=p.array("cards").objects().toMutableList();val old=cards.firstOrNull{it.optString("id")==input.optString("cardId")};if(!create){requireApp(old!=null,"NOT_FOUND","卡片不存在");checkVersion(old!!,input)}
  var card=if(create)input.getJSONObject("card").copy().put("id","card-${uuid()}")else old!!.copy().put("title",input.optString("title",old.optString("title"))).put("content",input.optString("content",old.optString("content")))
  if(input.has("card"))for(k in input.getJSONObject("card").keys())if(k !in listOf("id","version","type","volume","scope"))card.put(k,input.getJSONObject("card").get(k))
  requireApp(card.optString("title").isNotBlank()&&card.optString("content").length<=1024*1024,"INPUT","卡片名称或内容无效")
  if(card.optString("type")=="character"){card.optJSONObject("character")?.optJSONObject("state")?.nullString("name")?.let{card.put("title",it)};card=compile("character-normalize","card" to card,"existing" to old,"volumes" to p.array("volumes"))}
  requireApp(card.optString("type")!="chapter-collection"||!input.has("content")||input.has("chapters"),"STRUCTURED_REQUIRED","章节集合请在卷与章节规划中编辑完整15章")
  if(card.optString("type")=="chapter-collection"&&input.has("chapters")){val chapters=input.getJSONArray("chapters");requireApp(chapters.length()==15&&chapters.objects().map{it.getInt("number")}.toSet()==((card.getInt("number")-1)*15+1..card.getInt("number")*15).toSet()&&chapters.objects().all{it.optString("title").isNotBlank()&&it.optString("content").isNotBlank()},"INPUT","章节集合需要完整15章");card.put("chapters",chapters).put("unitSummary",input.optString("unitSummary"));card.put("content",input.optString("unitSummary")+"\n\n"+chapters.objects().joinToString("\n\n"){"## 第${it.getInt("number")}章 · ${it.getString("title")}\n\n${it.getString("content")}"})}
  if(card.optString("type")=="world"){
   var parent=card.nullString("parentId");val visited=mutableSetOf(card.getString("id"))
   while(!parent.isNullOrBlank()){requireApp(visited.add(parent),"WORLD_CYCLE","世界树不能形成循环");val target=cards.firstOrNull{it.optString("id")==parent&&it.optString("type")=="world"} ?: throw AppFailure("WORLD_PARENT","上级世界条目不存在");requireApp(target.optString("volume")==card.optString("volume"),"WORLD_PARENT","上级条目应属于同一卷");parent=target.nullString("parentId")}
  }
  card.put("version",uuid());val index=cards.indexOfFirst{it.optString("id")==card.getString("id")};if(index<0)cards.add(card)else cards[index]=card;p.put("cards",JSONArray(cards));e.saveProject(p);return obj("card" to card)
 }
 private fun deletionScope(p:JSONObject,i:JSONObject,range:IntRange):String=sha(repo.rangeSummaries(p.getString("id"),i.getString("volume"),range).joinToString("|"){"${it.getString("id")}:${it.optString("version")}"})
 internal fun exportProse(input:JSONObject):JSONObject{
  val id=input.getString("projectId")
  val volume=input.getString("volume")
  val project=repo.projectCore(id)
  val range=chapterRange(project,input)
  val titles=e.chapterTitles(input).getJSONObject("titles")
  val drafts=input.optBoolean("includeDrafts")
  val title=project.getString("title")
  val suffix=if(input.has("start")||input.has("end"))"-"+range.first+"-"+range.last else ""
  val name=(title+"-"+volume+suffix).map{if(it.code<32||it in "\\/:*?\"<>|")'-' else it}.joinToString("")+".md"
  val result=obj("name" to name)
  fun render(out:Appendable){
   var count=0
   out.append("# ").append(title)
   repo.forEachChapter(id,volume,range){chapter->
    val formal=if(chapter.optBoolean("adopted"))chapter else chapter.optJSONObject("formal")
    val selected=if(drafts&&chapter.optString("text").isNotBlank())chapter else formal
    if(selected!=null&&selected.optString("text").isNotBlank()){
     val number=chapter.getInt("number")
     val chapterName=titles.optString(number.toString()).lineSequence().first().trim()
      .replaceFirst(Regex("""^第\s*$number\s*章[\s:：·、—-]*"""),"")
     out.append("\n\n## 第").append(number.toString()).append("章")
     if(chapterName.isNotEmpty())out.append(" ").append(chapterName)
     out.append("\n\n").append(selected.getString("text"))
     count++
    }
   }
   requireApp(count>0,"EMPTY_EXPORT",if(drafts)"所选范围暂无正文" else "所选范围暂无正式正文")
   result.put("chapterCount",count)
  }
  if(!input.optBoolean("stageFile"))return result.put("text",buildString{render(this)})
  val token=uuid()
  val file=File(SourceService.staging(e.context),token)
  try{
   file.bufferedWriter().use{render(it)}
   return result.put("token",token).put("temporary",true).put("type","text/markdown")
  }catch(error:Throwable){file.delete();throw error}
 }
 private fun chapterRange(p:JSONObject,i:JSONObject):IntRange{val max=p.array("volumes").objects().firstOrNull{it.getString("id")==i.optString("volume")}?.getInt("chapterCount") ?: 0;val start=i.optInt("start",1);val end=i.optInt("end",max);requireApp(start>=1&&end>=start&&end<=max,"CHAPTER_RANGE","章节范围无效");return start..end}
 private fun cardDeletion(p:JSONObject,id:String):List<JSONObject>{val cards=p.array("cards").objects();val ids=mutableSetOf(id);requireApp(cards.any{it.optString("id")==id},"NOT_FOUND","卡片不存在");var changed=true;while(changed){changed=false;for(c in cards)if(c.optString("parentId") in ids&&ids.add(c.getString("id")))changed=true};return cards.filter{it.optString("id") in ids}}
 private suspend fun normalizeExternal(preset:Boolean,name:String,text:String,revision:Int,id:String?=null,time:String?=null,sourceFormat:String?=null,rawDigest:JSONObject?=null):JSONObject {
  val input=obj("operation" to if(preset)"preset-normalize" else "worldbook-normalize",
   "id" to id,"name" to name,"revision" to revision,"time" to time,"sourceFormat" to sourceFormat)
  if(preset)return e.compiler.invoke(input.put("text",text))
  val digest=rawDigest ?: text.toByteArray(Charsets.UTF_8).let{obj("hash" to sha(it),"bytes" to it.size)}
  return try{
   e.compiler.invoke(input.put("compact",true).put("rawDigest",digest),worldbookText=text).put("rawText",text)
  }catch(error:Exception){
   if(error is kotlinx.coroutines.CancellationException || error.message?.contains("out of memory",ignoreCase=true)!=true)throw error
   throw AppFailure("WORLDBOOK_MEMORY","世界书内容过大，手机内存不足，导入未完成。可将词条拆成多个文件后导入")
  }
 }

 suspend fun restoreLegacyImports(project:JSONObject):Boolean {
  var changed=false
  for(collection in listOf("presets","worldbooks")){
   val preset=collection=="presets"
   val idField=if(preset)"id" else "bookId"
   val records=project.array(collection)
   for(index in 0 until records.length()){
    val old=records.getJSONObject(index)
    if(old.has(if(preset)"rawBytes" else "format")||old.has("importProjectionError"))continue
    val result=try{
     normalizeExternal(preset,old.getString("sourceName"),old.getString("rawText"),old.getInt("revision"),
      old.getString(idField),old.nullString("createdAt"))
    }catch(error:kotlinx.coroutines.CancellationException){throw error}
    catch(error:Exception){
     old.copy().put("importProjectionError",error.message ?: "原件无法转换").apply{
      if(!preset)put("activationSupported",false).put("rawOnly",true).put("entryCount",0)
     }
    }
    for(field in listOf("history","bound"))if(old.has(field))result.put(field,old.get(field))
    records.put(index,result)
    changed=true
   }
  }
  return changed
 }

 private suspend fun saveExternal(method:String,input:JSONObject):JSONObject {
  val p=e.projectWithImports(input.getString("projectId"))
  e.assertIdle(p.getString("id"))
  val preset=method.startsWith("presets")
  val collection=if(preset)"presets" else "worldbooks"
  val field=if(preset)"id" else "bookId"
  val items=p.array(collection)
  val editing=method.endsWith(".save")
  val transfer=if(preset)e.presetTransfer else e.worldbookTransfer
  fun receipt(item:JSONObject)=when{
   !input.optBoolean("summaryOnly")->item
   preset->ResourceTransfer.presetSummary(item)
   else->ResourceTransfer.worldbookSummary(item)
  }
  val target=if(preset)input.optString("presetId").ifEmpty{input.optString(field)} else input.optString(field)
  val byId=if(preset)e.presets.get(target) else items.objects().firstOrNull{it.optString(field)==target}
  if(editing)requireApp(byId!=null&&byId.optInt("revision")==input.optInt("expectedRevision"),"VERSION_CONFLICT","资料修订已变化")
  val text=if(editing&&input.has("uploadId"))transfer.uploaded(input,target) else SourceService(e).text(input)
  val digest=text.toByteArray(Charsets.UTF_8).let{bytes->
   val max=if(preset)ResourceTransfer.PRESET_MAX_BYTES else ResourceTransfer.WORLD_MAX_BYTES
   requireApp(bytes.size in 1..max,"INPUT","导入文件为空或超过大小上限")
   if(preset)null else obj("hash" to sha(bytes),"bytes" to bytes.size)
  }
  val name=input.optString("name",byId?.optString("sourceName") ?: "导入资料.json")
  val canonicalId=if(editing)target else compile("external-import-id","preset" to preset,"name" to name).getString("id")
  val matched=when{
   editing->byId
   preset->e.presets.get(canonicalId) ?: e.presets.summaries().firstOrNull{it.optString("sourceName")==name}?.let{e.presets.get(it.getString("id"))}
   else->items.objects().firstOrNull{it.optString(field)==canonicalId} ?: items.objects().firstOrNull{it.optString("sourceName")==name}
  }
  // Never revise another work's preset just because the selected file has the same name.
  val fork=preset&&!editing&&matched!=null&&text!=matched.optString("rawText")&&e.presets.usedElsewhere(p.getString("id"),matched.getString("id"))
  val old=if(fork)null else matched
  if((editing||preset)&&old!=null&&text==old.optString("rawText")&&name==old.optString("sourceName")){
   if(preset&&!editing&&input.optBoolean("bind",p.optJSONObject("presetBindings")?.optString("project").isNullOrBlank())){
    e.presets.attach(p,old.getString("id"));PresetBindings.bind(p,"project",old.getString("id"));p.remove("presets");e.saveProject(p)
   }
   transfer.finish(input)
   return obj("item" to receipt(old),"unchanged" to true)
  }
  val id=old?.getString(field) ?: if(fork)"p-"+sha(uuid()).take(16) else canonicalId
  if(editing&&preset){
   val document=try{JSONObject(text.removePrefix("\uFEFF"))}catch(_:org.json.JSONException){
    throw AppFailure("PRESET_EDIT_INVALID","预设 JSON 格式有误，请检查后保存")
   }
   if(old?.optString("sourceFormat")=="prompt_manager_bundle")
    requireApp(document.optJSONObject("data")!=null,"PRESET_EDIT_INVALID","提示词管理器预设需要保留 data 对象")
  }
  val value=normalizeExternal(preset,name,text,(old?.optInt("revision") ?: 0)+1,id,
   sourceFormat=if(editing)old?.nullString("sourceFormat")?.takeUnless{it=="world_info"} else null,rawDigest=digest)
  if(old!=null&&!preset){
   val updated=value.array("entries").objects()
   for(entry in old.array("entries").objects().filter{it.isDerivedEntry()})
    requireApp(updated.singleOrNull{it.optString("uid")==entry.optString("uid")}?.toString()==entry.toString(),"FORMAT","派生词条需要从来源卡片编辑")
  }
  val history=old?.array("history") ?: JSONArray()
  if(old!=null)history.put(old.selectExcept("history","entryIndex"))
  value.put("history",history)
  val bind=input.optBoolean("bind",!editing&&(!preset||p.optJSONObject("presetBindings")?.optString("project").isNullOrBlank()))
  if(!preset)value.put("bound",if(editing)old?.optBoolean("bound") ?: false else bind||old?.optBoolean("bound")==true)
  val index=items.objects().indexOf(old)
  if(index<0)items.put(value)else items.put(index,value)
  p.put(collection,items)
  if(preset&&!editing&&bind)PresetBindings.bind(p,"project",id)
  if(preset)e.presets.save(p,value,old!=null)else e.saveProject(p)
  transfer.finish(input)
  return obj("item" to receipt(value))
 }
 private fun candidatePreview(input:JSONObject):JSONObject{
  val job=repo.jobDetails(input.getString("jobId"))
  requireApp(job.getString("projectId")==input.getString("projectId")&&job.optString("kind")=="preparation",
   "NOT_FOUND","候选任务不属于当前作品")
  val adopted=job.optJSONObject("adoptedIds")
  val pending=if(job.optBoolean("candidatesDiscarded")||job.optBoolean("adopted")||job.optString("state")!="completed")emptyList()
   else job.optJSONObject("candidates")?.array("cards")?.objects().orEmpty().filter{
    adopted?.has(it.getString("id"))!=true
   }
  input.nullString("candidateId")?.let{id->
   val card=pending.firstOrNull{it.getString("id")==id} ?: throw AppFailure("NOT_FOUND","这张候选已采纳或移除")
   return obj("card" to card)
  }
  val offset=input.optInt("offset").coerceIn(0,pending.size)
  val end=minOf(offset+24,pending.size)
  fun excerpt(text:String):String {
   val prefix=text.take(480)
   return if(prefix.lastOrNull()?.isHighSurrogate()==true)prefix.dropLast(1) else prefix
  }
  val items=pending.subList(offset,end).map{card->obj(
   "id" to card.getString("id"),"title" to card.optString("title"),"excerpt" to excerpt(card.optString("content")))
  }
  return obj("items" to JSONArray(items),"total" to pending.size,"nextOffset" to end.takeIf{it<pending.size})
 }
 private fun checkSelection(job:JSONObject,input:JSONObject){
  requireApp(!job.optBoolean("candidatesDiscarded"),"STATE","已放弃本组未采纳候选")
  if(input.has("expectedCandidatesVersion"))requireApp(input.optString("expectedCandidatesVersion")==job.optString("candidatesVersion",""),"VERSION_CONFLICT","候选已变化，请重新打开并审阅")
 }
 private suspend fun editCandidates(method:String,i:JSONObject):JSONObject{
  val p=owned(i);val job=repo.job(i.getString("jobId"));requireApp(job.getString("projectId")==p.getString("id")&&!job.optBoolean("adopted"),"STATE","已采纳候选请修改正式卡片")
  checkSelection(job,i)
  requireApp(job.optString("kind")=="preparation"&&job.optString("state")!="running","STATE","当前任务不能编辑候选")
  if(method=="candidates.reparse")requireApp((job.optJSONObject("adoptedIds")?.length() ?: 0)==0,"STATE","部分候选已采纳，不能整组重新解析")
  if(i.has("text"))job.put("editedOutput",i.getString("text")).put("authorEdited",true)
  val cards=job.optJSONObject("candidates")?.array("cards")?.objects()?.toMutableList() ?: mutableListOf()
  if(method!="candidates.reparse"){
   val index=cards.indexOfFirst{it.optString("id")==i.getString("candidateId")};requireApp(index>=0,"NOT_FOUND","候选不存在");val old=cards[index];requireApp(job.optJSONObject("adoptedIds")?.has(old.getString("id"))!=true,"STATE","已采纳候选请修改正式卡片");requireApp(old.nullString("version")==i.nullString("expectedVersion"),"VERSION_CONFLICT","候选已变化")
   if(method=="candidates.delete"){
    val key=old.nullString("key")
    requireApp(old.optString("type")!="world"||key.isNullOrBlank()||cards.none{it.nullString("parent")==key},"WORLD_PARENT","请先移除该条目的下级候选")
    cards.removeAt(index)
   }else{val patch=i.getJSONObject("patch");for(k in patch.keys())if(k in listOf("title","content","characterState","characterPlan","characterAuthorNotes","chapters","unitSummary","number"))old.put(k,patch.get(k));if(old.optString("type")=="chapter-collection")old.put("content",old.optString("unitSummary")+"\n\n"+old.array("chapters").objects().joinToString("\n\n"){"## 第${it.getInt("number")}章 · ${it.getString("title")}\n\n${it.getString("content")}"});old.put("version",uuid());job.put("authorEdited",true)}
   job.put("editedOutput",compile("candidates-wire","cards" to JSONArray(cards),"discussion" to job.optJSONObject("candidates")?.optString("discussion")).getString("text"));job.put("candidates",(job.optJSONObject("candidates") ?: JSONObject()).put("cards",JSONArray(cards)))
  }
  val raw=job.optString("editedOutput",job.optString("output"));val options=e.candidateOptions(p,job.getJSONObject("task"));job.put("report",compile("report","text" to raw,"options" to options))
  if(method=="candidates.reparse"){val parsed=compile("candidates","text" to raw,"options" to options);for(c in parsed.array("cards").objects())c.put("id","card-${uuid()}").put("version",uuid());job.put("candidates",parsed).put("state","completed");job.remove("reason");job.remove("code")
   job.optJSONObject("preparationReview")?.let{review->
    val remaining=job.getJSONObject("report").array("rows").objects().count{!it.optBoolean("valid")}
    review.put("remaining",remaining).put("state",if(remaining==0)"passed" else "needs-review")
   }
  }
  job.put("candidatesVersion",uuid())
  repo.transaction{repo.saveJob(job);e.publish(p.getString("id"),"workspace",obj("jobId" to job.getString("id")))}
  return if(i.optBoolean("summaryOnly"))obj("ok" to true) else job
 }
 suspend fun adopt(i:JSONObject):JSONObject{
  val p=owned(i);val job=repo.job(i.getString("jobId"));requireApp(job.getString("projectId")==p.getString("id")&&job.optString("state")=="completed","STATE","没有可采纳候选")
  if(job.optBoolean("adopted"))return obj("ok" to true,"alreadyAdopted" to true)
  checkSelection(job,i)
  requireApp(p.getString("version")==job.getString("projectVersion"),"SOURCE_CHANGED","资料已变化，请重新审阅候选")
  val task=job.getJSONObject("task");val raw=job.optString("editedOutput",job.getString("output"));compile("candidates","text" to raw,"options" to e.candidateOptions(p,task))
  val candidates=job.getJSONObject("candidates").array("cards").objects();val chosen=i.optJSONArray("candidateIds")?.let{a->(0 until a.length()).map{a.getString(it)}.toSet()} ?: candidates.map{it.getString("id")}.toSet()
  val done=job.optJSONObject("adoptedIds") ?: JSONObject();val cards=p.array("cards").objects().toMutableList();val dependencies=compile("phase-completion","project" to e.compilerProject(p),"volume" to task.getString("volume"),"phase" to task.getString("phase")).getJSONObject("dependencies")
  val ids=candidates.mapTo(mutableSetOf()){it.getString("id")}
  requireApp(ids.containsAll(chosen)&&chosen.any{!done.has(it)},"VERSION_CONFLICT","所选候选已变化，请重新审阅")
  val keyIds=mutableMapOf<String,String>();for(c in candidates)if(c.has("key"))keyIds[c.getString("key")]=done.optString(c.getString("id"),c.getString("id"))
  val selectedWorld=if(task.optString("phase")=="P3")chosen.filterNot{done.has(it)}.toSet() else emptySet()
  val cardPositions=cards.withIndex().associate{it.value.getString("id") to it.index}
  for(candidate in candidates.filter{it.getString("id") in chosen&&!done.has(it.getString("id"))}){
   var c=candidate.copy();c.put("preparationPhase",task.getString("phase")).put("status","saved").put("preparationDependencies",dependencies).put("preparationVolume",task.getString("volume"))
   if(task.getString("phase") in listOf("P0","P1")){c.put("scope","global");c.remove("volume")}else c.put("volume",task.getString("volume")).put("scope","volume")
   if(c.optString("type")=="character"){
    val merge=i.optJSONObject("merges")?.optJSONObject(candidate.getString("id"));val target=merge?.let{m->cards.firstOrNull{it.optString("id")==m.optString("targetId")}}
    if(merge!=null){requireApp(target!=null&&target.optString("version")==merge.optString("expectedVersion"),"VERSION_CONFLICT","关联人物版本已变化");val ch=target!!.getJSONObject("character").copy();val state=ch.getJSONObject("state");val incoming=c.getJSONObject("characterState");val fields=merge.array("fields");for(n in 0 until fields.length()){val field=fields.getString(n);if(incoming.has(field))state.put(field,incoming.get(field))};if(merge.optBoolean("plan"))ch.put("plan",c.optString("characterPlan"));val notes=ch.optJSONObject("authorNotes") ?: JSONObject();val incomingNotes=c.optJSONObject("characterAuthorNotes") ?: JSONObject();for(k in listOf("notes","secrets"))if(merge.optBoolean(k))notes.put(k,incomingNotes.optString(k));ch.put("authorNotes",notes);c=compile("character-normalize","card" to target.copy().put("title",state.optString("name",target.optString("title"))).put("character",ch),"existing" to target,"volumes" to p.array("volumes"))}
    else{c.put("characterId","char-${uuid()}").put("status","confirmed").put("character",obj("state" to c.getJSONObject("characterState"),"plan" to c.optString("characterPlan"),"authorNotes" to c.optJSONObject("characterAuthorNotes"),"status" to "confirmed"));c=compile("character-normalize","card" to c,"volumes" to p.array("volumes"))}
   }
   if(c.optString("type")=="world"){
    val parent=c.nullString("parent")?.takeUnless{it.isBlank()}
    if(parent==null)c.remove("parentId") else c.put("parentId",keyIds[parent] ?: parent)
   }
   val old=if(task.optString("phase") in setOf("P2","P3"))cardPositions[c.getString("id")] ?: -1 else cards.indexOfFirst{it.optString("id")==c.optString("id")||it.optString("type")==c.optString("type")&&it.optString("volume")==c.optString("volume")&&it.optString("blueprintSlot")==c.optString("blueprintSlot")&&it.optInt("number")==c.optInt("number")}
   if(old>=0)c.put("id",cards[old].getString("id"));c.put("version",uuid());if(old>=0)cards[old]=c else cards.add(c);done.put(candidate.getString("id"),c.getString("id"))
  }
  if(selectedWorld.isNotEmpty()){
   val world=cards.filter{it.optString("type")=="world"&&it.optString("volume")==task.getString("volume")}.associateBy{it.getString("id")}
   val checked=mutableSetOf<String>()
   for(id in selectedWorld){
    val path=mutableSetOf<String>()
    var current:String?=id
    while(!current.isNullOrBlank()&&current !in checked){
     requireApp(path.add(current),"WORLD_CYCLE","世界树父节点存在循环")
     val node=world[current] ?: throw AppFailure("WORLD_PARENT","请同时选中「"+world[id]?.optString("title")+"」的上级条目，或先采纳上级条目")
     current=node.nullString("parentId")
    }
    checked.addAll(path)
   }
  }
  if(!job.optBoolean("worldbookCommitted")){e.worldbookCommit(p,job.optJSONObject("compiled")?.optJSONObject("contextAudit")?.optJSONObject("worldbookTrace")?.optJSONObject("timedEffectDiff"));job.put("worldbookCommitted",true)}
  job.put("adoptedIds",done).put("adopted",candidates.all{done.has(it.getString("id"))}).put("candidatesVersion",uuid());p.put("cards",JSONArray(cards));repo.transaction{e.saveProject(p);job.put("projectVersion",p.getString("version"));repo.saveJob(job)};return obj("ok" to true,"remaining" to candidates.count{!done.has(it.getString("id"))})
 }
}
