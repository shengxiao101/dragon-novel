package com.dragonnovel.android

import kotlinx.coroutines.*
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

internal class PortraitService(private val e:Engine){
 private val client=OkHttpClient.Builder().connectTimeout(15,TimeUnit.SECONDS).readTimeout(30,TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false).build()
 private fun hasNegative(config:JSONObject)=config.optJSONObject("workflow")?.toString()?.contains("{{negative}}") ?: true
 internal suspend fun prepareTask(project:JSONObject,task:JSONObject){
  val card=project.array("cards").objects().firstOrNull{it.optString("id")==task.optString("cardId")&&it.optString("type")=="character"}
   ?: throw AppFailure("NOT_FOUND","角色不存在")
  val config=e.repo.setting("comfy")
  val style=task.optString("promptStyle","tags")
  requireApp(style in listOf("tags","natural","compact"),"INPUT","请选择立绘词格式")
  val settings=obj("promptStyle" to style,"supportsNegative" to hasNegative(config))
  if(config.optJSONObject("workflow")==null)settings.put("width",config.optInt("width",768)).put("height",config.optInt("height",1024))
  val state=card.optJSONObject("character")?.optJSONObject("state") ?: obj("name" to card.optString("title"),"appearance" to card.optString("content"))
  val job=obj("volume" to card.optString("volume",task.getString("volume")),"stateInput" to state,
   "instructions" to task.optString("instructions"),"positive" to task.optString("positive"),
   "negative" to task.optString("negative"),"renderSettings" to settings)
  val request=e.compiler.invoke(obj("operation" to "portrait-request","job" to job))
  for(key in request.keys())task.put(key,request.get(key))
  task.put("mode",task.optString("mode","generate")).put("cardVersion",card.optString("version"))
  task.remove("positive");task.remove("negative")
 }
 suspend fun dispatch(method:String,i:JSONObject):JSONObject=when(method){
  "comfy.read"->e.repo.setting("comfy").apply{put("configured",e.vault.configured("comfy"))}
  "comfy.save"->{val c=i.getJSONObject("config").copy();val old=e.repo.setting("comfy");url(c,"object_info");requireApp(c.optInt("width",768) in 64..8192&&c.optInt("height",1024) in 64..8192&&c.optInt("steps",25) in 1..150&&c.optDouble("cfg",7.0) in 0.0..50.0,"COMFY_CONFIG","图像尺寸、步数或 CFG 无效");requireApp(c.nullString("version")==old.nullString("version"),"VERSION_CONFLICT","ComfyUI 设置已更新");if(c.optBoolean("clearKey"))e.vault.set("comfy","")else c.nullString("apiKey")?.takeIf{it.isNotBlank()}?.let{e.vault.set("comfy",it)};c.remove("apiKey");c.remove("clearKey");c.put("version",uuid());e.repo.saveSetting("comfy",c);c}
  "comfy.test"->{val c=i.optJSONObject("config") ?: e.repo.setting("comfy");val result=json(c,"object_info/CheckpointLoaderSimple");val models=result.optJSONObject("CheckpointLoaderSimple")?.optJSONObject("input")?.optJSONObject("required")?.optJSONArray("ckpt_name")?.optJSONArray(0) ?: JSONArray();obj("ok" to true,"checkpoints" to models)}
  "portrait.read"->{val p=e.repo.project(i.getString("projectId"));val record=p.optJSONObject("portraits")?.optJSONObject(i.getString("cardId"));val value=record?.copy() ?: JSONObject()
   val config=e.repo.setting("comfy")
   value.put("supportsNegative",hasNegative(config)).put("defaultNegative",config.optString("negative"))
   record?.nullString("relativePath")?.let{path->val f=File(e.context.filesDir,"attachments/${p.getString("id")}/$path");if(f.isFile)value.put("path",f.path)};value}
  "portrait.start"->{val p=e.repo.projectCore(i.getString("projectId"));e.assertIdle(p.getString("id"));val card=p.array("cards").objects().firstOrNull{it.optString("id")==i.getString("cardId")} ?: throw AppFailure("NOT_FOUND","人物不存在");val config=e.repo.setting("comfy");requireApp(config.optString("url").isNotBlank()&&i.optString("prompt").isNotBlank(),"COMFY_CONFIG","请配置 ComfyUI 并填写立绘提示词")
   if(i.has("negative")&&hasNegative(config))config.put("negative",i.optString("negative"))
   requireApp(i.optString("prompt").length<=12000&&config.optString("negative").length<=8000,"INPUT","立绘提示词过长")
   val job=obj("id" to uuid(),"projectId" to p.getString("id"),"kind" to "portrait","state" to "running","task" to obj("kind" to "portrait","cardId" to card.getString("id"),"volume" to card.optString("volume")),"originalInput" to i,"config" to config,"cardVersion" to card.getString("version"),"createdAt" to now());if(i.has("resumeJobId")){val old=e.repo.job(i.getString("resumeJobId"));requireApp(old.getString("projectId")==p.getString("id"),"NOT_FOUND","任务不属于当前作品");if(old.has("remotePromptId"))job.put("remotePromptId",old.getString("remotePromptId"))};e.launchMaintenance(job){generate(job)};obj("job" to job)}
  "portrait.stop"->{e.pauseTask(i.getString("jobId"),i.getString("projectId"));obj("ok" to true)}
  else->throw AppFailure("METHOD_UNSUPPORTED","未知立绘操作")
 }
 private fun url(c:JSONObject,path:String):okhttp3.HttpUrl {val base=c.getString("url").trimEnd('/').toHttpUrl();requireApp(base.username.isEmpty()&&base.password.isEmpty(),"COMFY_CONFIG","ComfyUI 地址不能包含凭据");requireApp(base.isHttps||BuildConfig.DEBUG||c.optBoolean("allowInsecureHttp"),"HTTP_DISABLED","使用 HTTP 服务前请明确启用局域网明文连接");return "$base".trimEnd('/').plus("/$path").toHttpUrl()}
 private suspend fun json(c:JSONObject,path:String,body:JSONObject?=null):JSONObject=withContext(Dispatchers.IO){val builder=Request.Builder().url(url(c,path));val key=c.nullString("apiKey")?.takeIf{it.isNotBlank()} ?: e.vault.resolve("comfy");if(key.isNotBlank())builder.header("Authorization","Bearer $key");if(body!=null)builder.post(body.toString().toRequestBody("application/json".toMediaType()));client.newCall(builder.build()).execute().use{r->requireApp(r.isSuccessful,"COMFY_HTTP","ComfyUI 返回 HTTP ${r.code}");val source=r.body!!.source();source.request(8L*1024*1024+1);requireApp(source.buffer.size<=8L*1024*1024,"COMFY_LIMIT","ComfyUI 响应超过限制");JSONObject(source.readUtf8())}}
 private fun workflow(c:JSONObject,prompt:String):JSONObject {
  val seed=(java.security.SecureRandom().nextLong() and Long.MAX_VALUE)%9007199254740991L
  val custom=c.optJSONObject("workflow")
  if(custom!=null){requireApp(custom.keys().asSequence().any{custom.optJSONObject(it)?.optString("class_type")=="SaveImage"},"COMFY_WORKFLOW","API 工作流必须包含 SaveImage 节点")
   val placeholders=Regex("""\{\{(prompt|negative|seed)\}\}""")
   val values=mapOf("prompt" to prompt,"negative" to c.optString("negative"),"seed" to seed.toString())
   fun replace(v:Any?):Any?=when(v){is String->if(v=="{{seed}}")seed else placeholders.replace(v){values.getValue(it.groupValues[1])};is JSONObject->JSONObject().apply{for(k in v.keys())put(k,replace(v.get(k)))};is JSONArray->JSONArray().apply{for(n in 0 until v.length())put(replace(v.get(n)))};else->v}
   return replace(custom) as JSONObject
  }
  requireApp(c.optString("checkpoint").isNotBlank(),"COMFY_CONFIG","请选择 Checkpoint")
  return obj("1" to obj("class_type" to "CheckpointLoaderSimple","inputs" to obj("ckpt_name" to c.getString("checkpoint"))),"2" to obj("class_type" to "CLIPTextEncode","inputs" to obj("text" to prompt,"clip" to JSONArray(listOf("1",1)))),"3" to obj("class_type" to "CLIPTextEncode","inputs" to obj("text" to c.optString("negative"),"clip" to JSONArray(listOf("1",1)))),"4" to obj("class_type" to "EmptyLatentImage","inputs" to obj("width" to c.optInt("width",768),"height" to c.optInt("height",1024),"batch_size" to 1)),"5" to obj("class_type" to "KSampler","inputs" to obj("model" to JSONArray(listOf("1",0)),"positive" to JSONArray(listOf("2",0)),"negative" to JSONArray(listOf("3",0)),"latent_image" to JSONArray(listOf("4",0)),"seed" to seed,"steps" to c.optInt("steps",25),"cfg" to c.optDouble("cfg",7.0),"sampler_name" to "euler","scheduler" to "normal","denoise" to 1.0)),"6" to obj("class_type" to "VAEDecode","inputs" to obj("samples" to JSONArray(listOf("5",0)),"vae" to JSONArray(listOf("1",2)))),"7" to obj("class_type" to "SaveImage","inputs" to obj("images" to JSONArray(listOf("6",0)),"filename_prefix" to "DragonNovel")))
 }
 private suspend fun generate(job:JSONObject){
  val c=job.getJSONObject("config");val input=job.getJSONObject("originalInput");val id=job.getString("projectId");val cardId=input.getString("cardId")
  val jobId=job.getString("id")
  e.creationProgress.stage(jobId,"正在准备远端任务")
  if(!job.has("remotePromptId")){val result=json(c,"prompt",obj("prompt" to workflow(c,input.getString("prompt")),"client_id" to uuid()));requireApp(result.optString("prompt_id").isNotBlank(),"COMFY_SUBMIT","ComfyUI 未返回任务编号");job.put("remotePromptId",result.getString("prompt_id"));e.repo.saveJob(job)}
  val promptId=job.getString("remotePromptId");requireApp(promptId.matches(Regex("[a-zA-Z0-9-]{1,100}")),"COMFY_RESPONSE","远端任务编号无效")
  e.creationProgress.stage(jobId,"等待 ComfyUI 出图")
  var image:JSONObject?=null
  withTimeout(c.optLong("timeoutSeconds",1800).coerceIn(30,7200)*1000){while(image==null){currentCoroutineContext().ensureActive();val history=json(c,"history/$promptId").optJSONObject(promptId);if(history?.optJSONObject("status")?.optString("status_str")=="error")throw AppFailure("COMFY_FAILED","ComfyUI 生成失败，旧立绘已保留");val outputs=history?.optJSONObject("outputs");if(outputs!=null)for(k in outputs.keys()){val images=outputs.optJSONObject(k)?.optJSONArray("images");if(images!=null&&images.length()>0){image=images.getJSONObject(0);break}};if(image==null)delay(1500)}}
  e.creationProgress.stage(jobId,"正在取回立绘")
  val query=url(c,"view").newBuilder().addQueryParameter("filename",image!!.getString("filename")).addQueryParameter("subfolder",image!!.optString("subfolder")).addQueryParameter("type",image!!.optString("type","output")).build()
  val bytes=withContext(Dispatchers.IO){val builder=Request.Builder().url(query);val key=c.nullString("apiKey")?.takeIf{it.isNotBlank()} ?: e.vault.resolve("comfy");if(key.isNotBlank())builder.header("Authorization","Bearer $key");client.newCall(builder.build()).execute().use{r->requireApp(r.isSuccessful,"COMFY_IMAGE","取回立绘失败");val source=r.body!!.source();source.request(32L*1024*1024+1);requireApp(source.buffer.size<=32L*1024*1024,"COMFY_LIMIT","立绘图片超过限制");source.readByteArray()}}
  currentCoroutineContext().ensureActive();requireApp(bytes.size>=24&&bytes.copyOfRange(0,8).contentEquals(byteArrayOf(137.toByte(),80,78,71,13,10,26,10)),"COMFY_IMAGE","ComfyUI 未返回有效 PNG")
  val bounds=android.graphics.BitmapFactory.Options().apply{inJustDecodeBounds=true};android.graphics.BitmapFactory.decodeByteArray(bytes,0,bytes.size,bounds)
  requireApp(bounds.outWidth in 1..8192&&bounds.outHeight in 1..8192&&bounds.outWidth.toLong()*bounds.outHeight<=32L*1024*1024,"COMFY_IMAGE","立绘尺寸无效或过大")
  val bitmap=android.graphics.BitmapFactory.decodeByteArray(bytes,0,bytes.size);requireApp(bitmap!=null,"COMFY_IMAGE","PNG 无法解码");bitmap?.recycle()
  val p=e.repo.project(id);requireApp(p.array("cards").objects().any{it.optString("id")==cardId&&it.optString("version")==job.getString("cardVersion")},"VERSION_CONFLICT","人物资料已变化，未覆盖立绘")
  val version=uuid();val relative="portraits/${sha(cardId).take(16)}/$version.png";val file=File(e.context.filesDir,"attachments/$id/$relative");withContext(Dispatchers.IO){file.parentFile!!.mkdirs();file.writeBytes(bytes)}
  val portraits=p.optJSONObject("portraits") ?: JSONObject();portraits.put(cardId,obj("version" to version,"relativePath" to relative,"prompt" to input.getString("prompt"),"negative" to c.optString("negative"),"remotePromptId" to promptId,"createdAt" to now()));p.put("portraits",portraits);e.saveProject(p)
 }
}
