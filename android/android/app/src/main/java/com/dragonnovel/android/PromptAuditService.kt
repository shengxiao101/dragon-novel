package com.dragonnovel.android

import android.content.ClipData
import android.content.ClipboardManager
import android.os.PersistableBundle
import java.io.File
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

internal class PromptAuditService(private val engine:Engine){
 private val repo=engine.repo

 private fun job(project:String,id:String):JSONObject=repo.job(id).also{
  requireApp(it.getString("projectId")==project,"NOT_FOUND","任务不属于当前作品")
 }

 private fun records(job:JSONObject):JSONArray=job.optJSONArray("requests")?.takeIf{it.length()>0}
  ?: if(job.optJSONObject("compiled")!=null)JSONArray().put(job) else JSONArray()

 private fun resolve(input:JSONObject):JSONObject {
  val project=input.getString("projectId")
  if(input.has("previewId")){
   val preview=repo.setting("preview:$project")
   requireApp(input.getString("previewId").isNotEmpty()&&preview.optString("id")==input.getString("previewId"),"PREVIEW_STALE","这份预览已失效，请重新预览")
   return preview.getJSONObject("prepared")
  }
  val job=job(project,input.getString("jobId"))
  val hint=records(job).optJSONObject(input.optInt("requestIndex",-1)) ?: throw AppFailure("NOT_FOUND","请求不存在")
  return if(hint.optJSONObject("compiled")!=null)hint else repo.request(hint.getString("id"),job.getString("id"))
 }

 suspend fun dispatch(method:String,input:JSONObject):JSONObject=when(method){
  "prompt-audit.list"->{val project=repo.projectCore(input.getString("projectId"));obj("items" to JSONArray(repo.jobs(project.getString("id")).map{obj("jobId" to it.getString("id"),"task" to it.opt("task"),"state" to it.opt("state"),"createdAt" to it.opt("createdAt"))}))}
  "prompt-audit.read"->obj("requests" to JSONArray(records(job(input.getString("projectId"),input.getString("jobId"))).objects().map{record->
   obj("id" to record.getString("id"),"stage" to record.opt("stage"),"state" to record.opt("state"),"task" to record.optJSONObject("task")?.let{obj("kind" to it.opt("kind"),"phase" to it.opt("phase"),"number" to it.opt("number"))})
  }))
  "prompt-audit.page.read"->PromptAuditPage.read(resolve(input),input)
  "prompt-audit.compare.read"->PromptAuditPage.compare(resolve(input),resolve(input.getJSONObject("previous").copy().put("projectId",input.getString("projectId"))))
  "prompt-audit.copy"->{
   val text=PromptAuditPage.content(resolve(input),input).text
   requireApp(text.isNotEmpty(),"AUDIT_UNAVAILABLE","这部分没有可复制的内容")
   requireApp(text.length<=96_000,"AUDIT_CLIPBOARD_LIMIT","内容超出剪贴板容量，请导出当前内容")
   withContext(Dispatchers.Main){
    val clip=ClipData.newPlainText("龙娘代写 · 提示词",text)
    clip.description.extras=PersistableBundle().apply{putBoolean("android.content.extra.IS_SENSITIVE",true)}
    val clipboard=engine.context.getSystemService(ClipboardManager::class.java)
     ?: throw AppFailure("AUDIT_UNAVAILABLE","系统剪贴板不可用")
    clipboard.setPrimaryClip(clip)
   }
   obj("copied" to true)
  }
  "prompt-audit.export"->{
   val selection=input.optString("section","wire")
   val text=PromptAuditPage.content(resolve(input),obj("section" to selection,"blockId" to input.opt("blockId"),"message" to input.opt("message"))).text
   requireApp(text.isNotEmpty(),"AUDIT_UNAVAILABLE","这部分没有可导出的内容")
   val json=selection in setOf("wire","parameters","sources","diagnostics","usage")
   val token=uuid();val file=File(SourceService.staging(engine.context),token)
   withContext(Dispatchers.IO){try{file.writeText(text,Charsets.UTF_8)}catch(e:Throwable){file.delete();throw e}}
   val suffix=if(json)"json" else "txt"
   obj("token" to token,"name" to "dragon-prompt-${selection}-${token.take(8)}.$suffix","type" to if(json)"application/json" else "text/plain","temporary" to true)
  }
  else->error("Unsupported prompt audit operation")
 }
}
