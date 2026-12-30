package com.dragonnovel.android

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import org.json.JSONArray
import org.json.JSONObject

/** Keep the last checked candidate separate from incoming model patches. */
internal class PreparationCoordinator(private val engine:Engine){
 private val repo=engine.repo
 private val compiler=engine.compiler
 private val requests=ProseCoordinator(engine)

 private data class Checked(val text:String,val report:JSONObject){
  val rows=report.array("rows").objects()
  val defects=rows.filter{!it.optBoolean("valid")}
  val passed=rows.isNotEmpty()&&defects.isEmpty()
  val unsafe=rows.any{it.optString("code")=="SOURCE_UNSAFE"}
 }

 private suspend fun inspect(text:String,options:JSONObject):Checked =
  Checked(text,compiler.invoke(obj("operation" to "report","text" to text,"options" to options)))

 private fun checkpoint(job:JSONObject,review:JSONObject,state:String,checked:Checked,message:String?=null){
  review.put("state",state).put("remaining",checked.defects.size)
  if(message==null)review.remove("message") else review.put("message",message)
  job.put("output",checked.text).put("report",checked.report).put("preparationReview",review)
  repo.transaction{
   repo.saveJob(job)
   engine.publish(job.getString("projectId"),"workspace",obj("jobId" to job.getString("id")))
  }
 }

 private suspend fun repairTask(task:JSONObject,checked:Checked,options:JSONObject,feedback:String?):JSONObject {
  val result=task.selectExcept()
  fun addInstruction(instruction:String){
   result.put("instructions",listOf(result.optString("instructions"),instruction).filter{it.isNotBlank()}.joinToString("\n\n"))
  }
  if(feedback!=null)addInstruction(feedback)
  if(checked.report.optBoolean("repairable")){
   val plan=compiler.invoke(obj("operation" to "improvement-plan","text" to checked.text,"options" to options))
   val targets=plan.array("targets")
   if(targets.length()>0||plan.optBoolean("recover")){
    val locked=plan.array("locked")
    return result.put("preparationImprovement",obj("targets" to targets,"locked" to locked,"repairSource" to checked.text,"recover" to plan.optBoolean("recover"),"reason" to checked.report.optString("reason").take(600)))
   }
  }
  // A fresh candidate set can recover envelopes whose identities cannot be patched safely.
  val fields=checked.defects.map{it.optString("field")}.distinct().take(12).joinToString("、")
  val retry="上次候选未通过本地检查（"+fields+"）。请依本阶段要求完整重新生成，检查 JSON 和词条身份。"
  addInstruction(retry)
  return result
 }

 private fun canKeep(next:Checked,previous:Checked):Boolean {
  if(next.passed)return true
  if(next.unsafe)return false
  if(previous.unsafe)return true
  val byKey=next.rows.associateBy{it.optString("key")}
  return next.defects.size<=previous.defects.size&&previous.rows.filter{it.optBoolean("valid")}.none{
   byKey[it.optString("key")]?.optBoolean("valid")==false
  }
 }

 private suspend fun rejectRefusal(text:String,message:String){
  val refusal=compiler.invoke(obj("operation" to "prose-refusal","text" to text)).nullString("code")
  if(refusal!=null)throw AppFailure(refusal,message)
 }

 private fun retryHint(code:String):String?=when(code){
  "INCOMPLETE_RESULT"->"上一轮输出未完整结束。只返回本轮要求的结果，并省略合同允许省略的部分。优先补齐目标项，保留完整的 JSON 结构。"
  "AMBIGUOUS_RESULT","RESULT_CHANNEL","RESULT_JSON"->"上一轮未按约定提交结果。按本次任务指定的结果通道返回一份完整 JSON，避免额外内容或重复提交。"
  "MODEL_INPUT_MISSING"->"请检查本次提供的候选原文和缺陷清单，按这份资料返回修复结果。"
  else->null
 }

 suspend fun run(job:JSONObject){
  val projectId=job.getString("projectId")
  val original=job.getJSONObject("originalInput")
  val id=job.getString("id")
  val task=job.getJSONObject("task")
  val requested=original.getJSONObject("task").selectExcept("preparationImprovement")
  val base=original.nullString("repairBaseOutput")
  if(base!=null)requested.remove("dynamicPayload")
  val project=repo.projectCore(projectId)
  val options=engine.candidateOptions(project,task).put("existingCards",project.array("cards"))
  val review=job.optJSONObject("preparationReview") ?: obj("round" to 0,"finishedRounds" to 0)
  review.remove("limit")
  val existing=job.optJSONObject("report")
  var best=when{
   existing!=null->Checked(job.getString("output"),existing)
   base!=null->inspect(base,options)
   else->{
    val reply=requests.request(job,task,"preparation",job)
    val text=reply.getString("text")
    job.put("responseText",text).put("usage",reply.opt("usage")).put("attemptUsages",reply.opt("attemptUsages"))
    rejectRefusal(text,"模型拒绝了本阶段请求，原回复已保留")
    engine.creationProgress.stage(id,"正在复核候选")
    inspect(text,options)
   }
  }
  checkpoint(job,review,"checking",best)

  while(!best.passed){
   currentCoroutineContext().ensureActive()
   val round=review.optLong("finishedRounds")+1
   if(!best.unsafe){
    val locked=compiler.invoke(obj("operation" to "improvement-protection","text" to best.text,"options" to options)).array("keys")
    val prior=job.array("protectedFields")
    val keys=(0 until prior.length()).mapTo(linkedSetOf()){prior.getString(it)}
    for(i in 0 until locked.length())keys.add(locked.getString(i))
    val fields=JSONArray(keys.toList())
    options.put("protected",fields)
    job.put("protectedFields",fields)
   }
   val nextTask=repairTask(requested,best,options,review.nullString("retryHint"))
   val targeted=nextTask.has("preparationImprovement")
   val recover=nextTask.optJSONObject("preparationImprovement")?.optBoolean("recover")==true
   review.put("round",round).put("mode",if(recover)"recover" else if(targeted)"patch" else "regenerate")
   checkpoint(job,review,"repairing",best)
   requireApp(job.nullString("resumeSources")==engine.resumeSources(projectId),
    "SOURCE_CHANGED","复核期间作品资料或模型已变化，已保留上次检查结果")
   val prepared=engine.prepare(obj("projectId" to projectId,"profileId" to job.getString("profileId"),"task" to nextTask))
   val stage=if(targeted)"preparation-repair:$round" else "preparation-retry:$round"
   var note:String?=null
   var feedback:String?=null
   val raw=try{
    val reply=requests.request(job,prepared.getJSONObject("frozen").getJSONObject("task"),stage,prepared,preserveOutput=true)
    reply.getString("text").also{rejectRefusal(it,"模型拒绝了复核请求，已保留上次检查结果")}
   }catch(error:AppFailure){
    feedback=retryHint(error.errorCode) ?: throw error
    note=error.message
    null
   }
   engine.creationProgress.stage(id,"正在复查第 $round 轮结果")
   val updated=if(raw==null)null else try{
    val text=if(targeted)compiler.invoke(obj("operation" to "improvement-merge","text" to best.text,
     "response" to raw,"options" to options.selectExcept().put("recover",recover))).getString("text") else raw
    inspect(text,options)
   }catch(error:CancellationException){throw error}
   catch(error:Exception){note=error.message;null}
   val previousDefects=best.defects.size
   if(updated!=null&&canKeep(updated,best))best=updated
   else if(note==null)note="本轮未改善检查结果，保留上次候选。"
   val stalled=if(best.passed||best.defects.size<previousDefects)0 else (review.optInt("stalledRounds").coerceIn(0,3)+1)
   if(stalled>0&&feedback==null)feedback="上一轮改进后仍有缺陷。请逐项检查清单中的剩余问题，返回完整的修复结果。"
   if(feedback==null)review.remove("retryHint") else review.put("retryHint",feedback)
   review.put("finishedRounds",round).put("stalledRounds",stalled)
   checkpoint(job,review,if(stalled>0)"retrying" else "checking",best,note)
   if(stalled>0){
    engine.creationProgress.stage(id,"正在准备第 ${round+1} 轮改进")
    delay(1000L shl (stalled-1))
   }
  }

  val candidates=compiler.invoke(obj("operation" to "candidates","text" to best.text,"options" to options))
  for(card in candidates.array("cards").objects())card.put("id","card-"+uuid()).put("version",uuid())
  job.put("candidatesVersion",uuid()).put("candidates",candidates).put("state","completed").put("completedAt",now())
  checkpoint(job,review,"passed",best)
 }
}
