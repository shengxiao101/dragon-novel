package com.dragonnovel.android

import kotlinx.coroutines.*
import org.json.JSONArray
import org.json.JSONObject

internal fun validationTask(target:JSONObject,text:String,policy:JSONObject,round:Int,previous:JSONArray):JSONObject =
 target.copy().put("kind","prose-validation").put("mode","revise").put("contractId","prose-validation-v1")
  .put("validationPolicy",policy).put("validationInput",obj("text" to text,"inputHash" to sha(text),
   "incomplete" to false,"round" to round,"scope" to "chapter",
   "length" to obj("actual" to text.codePointCount(0,text.length),"target" to target.optInt("targetLength",2500)),
   "previous" to previous))

internal fun validProseRetry(value:Any?):Boolean =
 value==null||value==JSONObject.NULL||value=="until-success"||(value is Number&&value.toDouble() in listOf(0.0,1.0,2.0,3.0))

/** Stages commit independently. A failed rewrite never promotes the previous chapter as a new result. */
internal class ProseCoordinator(private val engine:Engine){
 private val repo=engine.repo
 private val compiler=engine.compiler
 private val checkedMemoryUnits=mutableMapOf<String,Int>()
 private fun checkpoint(job:JSONObject,notify:Boolean=true){
  val projectId=job.getString("projectId")
  if(!job.has("resumeSources"))job.put("resumeSources",engine.resumeSources(projectId))
  repo.saveJob(job)
  if(notify)engine.publish(projectId,"workspace",obj("jobId" to job.getString("id")))
 }
 suspend fun request(job:JSONObject,task:JSONObject,stage:String,prepared:JSONObject?=null,allowRewrite:Boolean=true,preserveOutput:Boolean=false):JSONObject {
  val id=job.getString("id")
  engine.pauseBoundary(id)
  val kind=task.optString("kind")
  val chapter=task.optInt("number").takeIf{kind in listOf("prose","prose-outline","prose-validation")&&it>0}
  val label=when(kind){
   "prose"->if(stage.endsWith(":regenerate"))"正在重新生成正文" else "正在生成正文"
   "prose-outline"->"正在生成章纲"
   "prose-validation"->"正在校验 · 第 ${task.optJSONObject("validationInput")?.optInt("round",1)?:1} 轮"
   "unit-memory"->if(job.optString("kind")=="unit-memory")"正在生成" else "正在生成第 ${task.optInt("unit")} 单元记忆"
   "preparation"->when{
    stage.startsWith("preparation-repair:")->"正在改进 · 第 ${stage.substringAfter(':')} 轮"
    stage.startsWith("preparation-retry:")->"正在重新生成 · 第 ${stage.substringAfter(':')} 轮"
    else->"正在生成候选"
   }
   else->"等待模型响应"
  }
  engine.creationProgress.stage(id,label,chapter,showChapter=kind!="unit-memory")
  val input=job.getJSONObject("originalInput").copy().put("task",task).apply{remove("previewId")}
  val p=prepared ?: engine.prepare(input,allowRewrite)
  val calls=job.optJSONArray("requests") ?: JSONArray().also{job.put("requests",it)}
  val record=obj("id" to uuid(),"stage" to stage,"task" to task,"startedAt" to now(),"state" to "running","frozen" to p.getJSONObject("frozen"),"compiled" to p.getJSONObject("compiled"),"output" to "")
  val hint=obj("id" to record.getString("id"),"stage" to stage,"task" to obj("kind" to task.optString("kind"),"phase" to task.opt("phase"),"number" to task.optInt("number"),"volume" to task.optString("volume")),"startedAt" to now(),"state" to "running");calls.put(hint);job.put("executionStage",stage)
  fun persist(){repo.transaction{
   repo.saveRequest(id,record)
   hint.put("state",record.optString("state")).put("usage",record.opt("usage"))
   checkpoint(job,notify=false)
  }}
  val prose=task.optString("kind")=="prose"
  val validation=task.optString("kind")=="prose-validation"
  val validationBody=task.optJSONObject("validationInput")?.optString("text").orEmpty()
  val progress=StreamCheckpoint()
  var lastPreviewAt:Long?=null
  try{
   val projectId=job.getString("projectId")
   if(!job.has("resumeSources"))job.put("resumeSources",engine.resumeSources(projectId))
   requireApp(job.nullString("resumeSources")==engine.resumeSources(projectId),"SOURCE_CHANGED","检查点来源已变化，请新建任务；旧结果已保留")
   val profile=repo.setting("models").array("profiles").objects().firstOrNull{it.getString("id")==p.getString("profileId")}
    ?: throw AppFailure("MODEL_REQUIRED","模型设置已变化，请重新选择模型")
   if(prose||validation)engine.liveProse.update(job,task,if(prose)"generating" else "validating",validationBody)
   record.put("dispatched",true);persist()
   val result=engine.network.generate(job.getString("id"),profile,engine.vault.resolve(credentialId(profile)),p.getJSONObject("compiled").getJSONObject("wire"),{text->withContext(engine.dispatcher){
    val now=android.os.SystemClock.elapsedRealtime()
    if(prose&&lastPreviewAt?.let{now-it>=400}!=false){
     lastPreviewAt=now
     engine.liveProse.update(job,task,"generating",compiler.invoke(obj("operation" to "prose-preview","text" to text.take(131072))).getString("text"))
    }
    record.put("output",text);if(!preserveOutput)job.put("output",text)
    engine.creationProgress.receiving(id,text.length,label)
    if(progress.shouldSave(text))repo.saveStreamOutput(job.getString("id"),text,record.getString("id"),includeJob=!preserveOutput)
   }},{attempt->withContext(engine.dispatcher){record.put("output","").put("reconnects",attempt);if(!preserveOutput)job.put("output","");progress.reset();lastPreviewAt=null;engine.creationProgress.stage(id,"正在重新连接",chapter,showChapter=kind!="unit-memory");if(prose)engine.liveProse.update(job,task,"generating","");persist()}})
   currentCoroutineContext().ensureActive()
   if(result.optBoolean("streamUsageFallback"))record.put("streamUsageFallback",true)
   val text=result.getString("text");record.put("output",text).put("usage",result.opt("usage")).put("attemptUsages",result.opt("attemptUsages"));if(!preserveOutput)job.put("output",text)
   if(prose){val code=compiler.invoke(obj("operation" to "prose-refusal","text" to text)).nullString("code");if(code!=null)throw AppFailure(code,"模型没有返回可用正文")}
   requireApp(repo.projectCore(job.getString("projectId")).getString("version")==p.getString("projectVersion"),"SOURCE_CHANGED","请求期间资料已变化，输出已保留")
   requireApp(job.nullString("resumeSources")==engine.resumeSources(job.getString("projectId")),"SOURCE_CHANGED","请求来源已变化，输出已保留")
   record.put("state","completed").put("usage",result.opt("usage")).put("attemptUsages",result.opt("attemptUsages")).put("finishedAt",now());persist()
   result.put("sources",p.getJSONObject("frozen").getJSONObject("sources")).put("worldbookDiff",p.getJSONObject("compiled").optJSONObject("contextAudit")?.optJSONObject("worldbookTrace")?.optJSONObject("timedEffectDiff"));return result
  }catch(e:Throwable){if(prose||validation)engine.liveProse.update(job,task,if(e is CancellationException)"interrupted" else "failed","");record.put("state",if(e is CancellationException)"interrupted" else "failed").put("reason",e.message);if(e is TransportFailure)record.put("attemptUsages",e.attemptUsages);persist();throw e}
 }
 suspend fun run(job:JSONObject){
  val projectId=job.getString("projectId");val task=job.getJSONObject("task");val volume=task.getString("volume");val first=task.getInt("number");val count=task.optInt("count",1)
  val project=repo.projectCore(projectId)
  val volumes=project.array("volumes").objects()
  val policy=job.getJSONObject("originalInput").optJSONObject("validationPolicy") ?: project.optJSONObject("validationPolicy") ?: obj("rounds" to 0,"chapterOutline" to false,"authorFirst" to false,"autoRetry" to 0)
  val checkOnly=job.getJSONObject("originalInput").optBoolean("checkOnly")
  if(checkOnly&&policy.optInt("rounds")==0)policy.put("rounds",1)
  requireApp(policy.optInt("rounds") in 0..2&&validProseRetry(policy.opt("autoRetry")),"POLICY","校验轮数或重试次数无效")
  val runs=job.optJSONObject("chapterRuns") ?: JSONObject().also{job.put("chapterRuns",it)}
  for(number in first until first+count){
   currentCoroutineContext().ensureActive();engine.pauseBoundary(job.getString("id"));val key="$volume:$number";val step=runs.optJSONObject(key) ?: obj("number" to number).also{runs.put(key,it)}
   if(step.optBoolean("adopted")){
    val formal=repo.chapter(projectId,volume,number)
    requireApp(formal.nullString("version")==step.nullString("adoptedVersion"),"VERSION_CONFLICT","已完成章节在恢复前发生变化，请新建任务")
    // A checkpoint can commit the chapter before its unit memory request finishes.
    if(!checkOnly&&number%15==0)flushMemories(job,volumes,volume,number+1)
    continue
   }
   engine.creationProgress.stage(job.getString("id"),"正在准备",number)
   if(!checkOnly)flushMemories(job,volumes,volume,number)
   val target=job.getJSONObject("originalInput").getJSONObject("task").copy().put("kind","prose").put("number",number).put("count",1).apply{remove("rewriteSource")};val old=repo.chapter(projectId,volume,number)
   if(!step.has("expectedVersion"))step.put("expectedVersion",old.opt("version"))
   var attempt=step.optInt("attempt",0)
   while(true){try{
    var selected=step.nullString("selectedText")
    if(selected==null){
     if(checkOnly){requireApp(old.optString("text").isNotBlank(),"EMPTY_CHAPTER","本章尚无可校验正文");selected=old.getString("text")}
     else {
      if(policy.optBoolean("chapterOutline")&&!step.has("outline")){
       val outlineTask=target.copy().put("kind","prose-outline");val firstOutline=if(number==first&&job.getJSONObject("frozen").getJSONObject("task").optString("kind")=="prose-outline"&&repo.projectCore(projectId).getString("version")==job.optString("compilationProjectVersion"))obj("frozen" to job.getJSONObject("frozen"),"compiled" to job.getJSONObject("compiled"),"profileId" to job.getString("profileId"),"projectVersion" to job.getString("projectVersion"))else null;val raw=request(job,outlineTask,"$number:outline",firstOutline)
       step.put("outline",compiler.invoke(obj("operation" to "outline-result","text" to raw.getString("text"))));checkpoint(job,notify=false)
      }
      if(step.has("outline"))target.put("instructions","${task.optString("instructions")}\n\n【本轮创作要求：临时章纲】\n${step.getJSONObject("outline")}\n只将其作为本章执行规划，不当成已发生事实。")

      val fallback=step.optBoolean("regenerationFallback")
      val initial=if(!fallback&&number==first&&attempt==0&&!step.has("outline")&&repo.projectCore(projectId).getString("version")==job.optString("compilationProjectVersion"))obj("frozen" to job.getJSONObject("frozen"),"compiled" to job.getJSONObject("compiled"),"profileId" to job.getString("profileId"),"projectVersion" to job.getString("projectVersion"))else null
      val prepared=initial ?: engine.prepare(job.getJSONObject("originalInput").copy().put("task",target),!fallback)
      val result=try{request(job,target,"$number:generate",prepared)}catch(error:AppFailure){
       if(error.errorCode!="MODEL_INPUT_MISSING"||fallback||prepared.getJSONObject("frozen").getJSONObject("task").optString("mode")!="revise")throw error
       engine.pauseBoundary(job.getString("id"));step.put("regenerationFallback",true);checkpoint(job,notify=false)
       request(job,target,"$number:regenerate",allowRewrite=false)
      }
      step.put("worldbookDiff",result.opt("worldbookDiff"))
      val parsed=compiler.invoke(obj("operation" to "prose-result","text" to result.getString("text"),"finish" to result.getString("finish"),"reportInvalid" to true))
      requireApp(parsed.has("text"),"PROSE_RESULT_INVALID","模型未完整返回可用正文")
      selected=parsed.getString("text")
     }
     step.put("selectedText",selected).put("generationComplete",true);checkpoint(job,notify=false)
    }
    val validations=step.optJSONArray("validations") ?: JSONArray().also{step.put("validations",it)}
    for(round in validations.length()+1..policy.optInt("rounds")){
     val text=selected!!;val hash=sha(text)
     val validation=validationTask(target,text,policy,round,validations)
     val frozen=job.getJSONObject("frozen").getJSONObject("task")
     val firstReview=if(checkOnly&&round==1&&frozen.optJSONObject("validationInput")?.optString("inputHash")==hash)
      obj("frozen" to job.getJSONObject("frozen"),"compiled" to job.getJSONObject("compiled"),"profileId" to job.getString("profileId"),"projectVersion" to job.getString("compilationProjectVersion")) else null
     val raw=request(job,validation,"$number:validation-$round",firstReview)
     val sources=raw.getJSONObject("sources");val evidence=JSONArray();for(k in listOf("global","world","volume","previousProse","currentProse","memories"))for(s in sources.array(k).objects())evidence.put(s)
     val accepted=compiler.invoke(obj("operation" to "validation-result","raw" to raw.getString("text"),"options" to obj("text" to text,"inputHash" to hash,"complete" to true,"finish" to raw.getString("finish"),"sources" to evidence,"target" to obj("volume" to volume,"number" to number))))
     selected=accepted.getString("text");step.put("selectedText",selected);validations.put(accepted);checkpoint(job,notify=false)
    }
    val current=repo.chapter(projectId,volume,number);requireApp(current.nullString("version")==step.nullString("expectedVersion"),"VERSION_CONFLICT","正文已变化，结果保留在记录中")
    if(checkOnly){
     val changed=selected!=old.optString("text")
     job.put("output",selected).put("reviewResult",obj("volume" to volume,"number" to number,
      "expectedVersion" to current.opt("version"),"expectedDeletionVersion" to job.getJSONObject("originalInput").opt("expectedDeletionVersion"),
      "changed" to changed,"originalText" to old.optString("text"),"validations" to validations))
     engine.liveProse.update(job,target,"checked","")
     break
    }
    engine.creationProgress.stage(job.getString("id"),"正在保存正文",number)
    val saved=current.copy().put("text",selected).put("version",sha(selected!!)).put("adopted",true).put("updatedAt",now()).put("validation",validations)
    val worldbookProject=step.optJSONObject("worldbookDiff")?.let{diff->repo.project(projectId).also{engine.worldbookCommit(it,diff)}}
    step.put("adopted",true).put("adoptedVersion",saved.getString("version"))
    repo.transaction{
     repo.saveChapter(projectId,saved)
     worldbookProject?.let{engine.saveProject(it);job.put("projectVersion",it.getString("version"))}
     job.put("resumeSources",engine.resumeSources(projectId));checkpoint(job)
    }
    engine.creationProgress.chapterSaved(job.getString("id"),number)
    engine.liveProse.update(job,target,"adopted","");break
   }catch(e:Throwable){
    val unlimited=policy.optString("autoRetry")=="until-success"
    val terminal=e is TransportFailure&&e.retryTerminal||e is AppFailure&&e.errorCode in
     setOf("SOURCE_CHANGED","VERSION_CONFLICT","MODEL_REQUIRED","CREDENTIAL_UNAVAILABLE","CONTEXT_BUDGET","EMPTY_CHAPTER","HISTORY_REQUIRED","MODEL_REFUSAL","CONTENT_FILTER","MODEL_INPUT_MISSING")
    if(e !is Exception||e is CancellationException||checkOnly||terminal||!unlimited&&attempt>=policy.optInt("autoRetry"))throw e
    // The unlimited policy can only retry an incomplete generation, not local or compilation errors.
    if(unlimited&&(step.optBoolean("generationComplete")||e !is AppFailure||e.errorCode!="PROSE_RESULT_INVALID"))throw e
    attempt++;step.put("attempt",attempt);job.put("attempt",attempt);checkpoint(job)
    if(unlimited)delay(minOf(500L*attempt,4000L))
   }}
   if(!checkOnly&&number%15==0)flushMemories(job,volumes,volume,number+1)
  }
  job.put("state","completed").put("completedAt",now());checkpoint(job)
 }
 private suspend fun flushMemories(job:JSONObject,volumes:List<JSONObject>,volume:String,chapter:Int){
  for(v in volumes){
   val id=v.getString("id");val order=id.removePrefix("volume-").toInt().compareTo(volume.removePrefix("volume-").toInt())
   if(order>0)continue
   val units=v.getInt("chapterCount")/15
   val through=if(order==0)minOf(units,(chapter-1)/15) else units
   // Earlier chapters and memories are locked against external edits while this job runs.
   for(unit in (checkedMemoryUnits.getOrDefault(id,0)+1)..through){
    ensureMemory(job,id,unit)
    checkedMemoryUnits[id]=unit
   }
  }
 }
 suspend fun ensureMemory(job:JSONObject,volume:String,unit:Int){
  val projectId=job.getString("projectId");val project=repo.projectCore(projectId);val chapters=repo.formalUnit(projectId,volume,unit)
  requireApp(chapters.size==15,"MEMORY_SOURCE_INCOMPLETE","单元15章尚未全部正式采纳")
  val previous=project.array("cards").objects().firstOrNull{it.optString("type")=="unit-memory"&&it.optString("volume")==volume&&it.optInt("number")==unit}
  if(compiler.invoke(obj("operation" to "memory-valid","card" to previous,"prose" to JSONArray(chapters))).getBoolean("valid"))return
  val versions=JSONObject();for(c in chapters)versions.put(c.getString("id"),c.getString("version"))
  val task=obj("kind" to "unit-memory","volume" to volume,"number" to unit*15,"unit" to unit,"memorySource" to JSONArray(chapters),"targetLength" to 1000,"contextProfile" to "memory")
  var card:JSONObject?=null;var raw=""
  for(attempt in 0..2){if(attempt>0)task.put("dynamicPayload",obj("retryContent" to raw));val result=request(job,task,"$volume:$unit:memory-$attempt");raw=result.getString("text");try{card=compiler.invoke(obj("operation" to "memory-result","text" to raw,"card" to obj("volume" to volume,"number" to unit)));break}catch(e:Exception){if(attempt==2)throw e}}
  val latest=repo.project(projectId);val actual=repo.formalUnit(projectId,volume,unit);requireApp(chapters.all{c->actual.any{it.optString("id")==c.getString("id")&&it.optString("version")==c.getString("version")}},"MEMORY_SOURCE_CHANGED","记忆来源已变化")
  val value=card!!.put("id",previous?.getString("id") ?: "$volume-unit-$unit-memory").put("type","unit-memory").put("title","第${unit}单元记忆").put("status","formal").put("scope","volume").put("sourceChapterIds",JSONArray(chapters.map{it.getString("id")})).put("sourceVersions",versions).put("version",uuid()).put("updatedAt",now())
  val cards=latest.array("cards").objects().filterNot{it.optString("id")==value.getString("id")}.toMutableList();cards.add(value);latest.put("cards",JSONArray(cards));engine.saveProject(latest);job.put("projectVersion",latest.getString("version")).put("resumeSources",engine.resumeSources(projectId));checkpoint(job)
 }
}
