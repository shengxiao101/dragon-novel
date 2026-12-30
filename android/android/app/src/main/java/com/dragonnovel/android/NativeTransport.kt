package com.dragonnovel.android

import kotlinx.coroutines.*
import okhttp3.Call
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.MediaType.Companion.toMediaType
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import kotlin.coroutines.coroutineContext

class NativeTransport(private val refusal:suspend (String)->String?={null}) {
 private val calls=ConcurrentHashMap<String,Call>()
 private val cancelled=ConcurrentHashMap.newKeySet<String>()
 private val client=OkHttpClient.Builder().connectTimeout(15,TimeUnit.SECONDS).followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false).addNetworkInterceptor{chain->
  val response=chain.proceed(chain.request());val builder=response.newBuilder().removeHeader("X-Dragon-Original-Status")
  // OkHttp otherwise retries HTTP 408/503 internally, hiding an attempt and its unknown usage.
  if(response.code in listOf(408,503))builder.header("X-Dragon-Original-Status",response.code.toString()).code(599)
  builder.build()
 }.build()
 private class UnsupportedStreamUsage:Exception()
 private val unsupportedField=Regex("""^(?:invalid request:\s*)?(?:(?:unknown|unrecognized|unsupported|unexpected)\s+(?:request\s+)?(?:parameter|field|argument)\s*[:=]?\s*['"‘“]?(?:stream_options(?:\.include_usage)?|include_usage)\b|(?:parameter\s+)?['"‘“]?(?:stream_options(?:\.include_usage)?|include_usage)['"’”]?\s+(?:(?:is|are)\s+)?(?:not supported|not allowed|unsupported|unrecognized|unknown)\b)""",RegexOption.IGNORE_CASE)
 private fun unsupportedUsage(problem:JSONObject):Boolean{
  val error=problem.optJSONObject("error") ?: problem
  val field=error.nullString("param")
  if(field!=null){
   if(field !in listOf("stream_options","stream_options.include_usage","include_usage"))return false
   if(error.optString("code") in listOf("unsupported_parameter","unknown_parameter","unrecognized_parameter"))return true
  }
  val message=problem.opt("error") as? String ?: error.optString("message")
  return unsupportedField.containsMatchIn(message.trim())
 }
 private class Retry(val wait:Long,val code:String):IOException()
 // Bound the answer passed into QuickJS, not the reasoning that precedes it.
 private fun answerPrefix(output:CharSequence):String {
  val wrappers=listOf("<think>" to "</think>","<prewrite>" to "</prewrite>","<｜begin▁of▁thinking｜>" to "<｜end▁of▁thinking｜>")
  var at=0
  while(at<output.length && output[at].isWhitespace())at++
  val fence=Regex("```(?:markdown|text)?[ \\t]*\\r?\\n",RegexOption.IGNORE_CASE).matchAt(output,at)
  if(fence!=null)at=fence.range.last+1
  while(at<output.length){
   while(at<output.length && output[at].isWhitespace())at++
   val (start,end)=wrappers.firstOrNull{output.startsWith(it.first,at,true)} ?: break
   val close=output.indexOf(end,at+start.length,true)
   if(close<0)return ""
   at=close+end.length
  }
  return output.subSequence(at,minOf(at+16384,output.length)).toString()
 }
 private class Attempt {var usage:JSONObject?=null;val output=StringBuilder()}
 private val inputKeys=listOf("prompt_tokens","promptTokens","input_tokens","inputTokens")
 private val outputKeys=listOf("completion_tokens","completionTokens","output_tokens","outputTokens")
 private val totalKeys=listOf("total_tokens","totalTokens")
 private val hitKeys=listOf("prompt_cache_hit_tokens","cacheReadTokens","cache_read_input_tokens")
 private val missKeys=listOf("prompt_cache_miss_tokens","cacheMissTokens")
 private val writeKeys=listOf("cache_creation_input_tokens","cacheWriteTokens")
 private val detailKeys=listOf("prompt_tokens_details","input_tokens_details","cache")
 private fun count(value:JSONObject?,keys:List<String>):Long?=keys.firstNotNullOfOrNull{(value?.opt(it) as? Number)?.toLong()?.takeIf{n->n>=0}}
 private fun hits(value:JSONObject):Long?=count(value,hitKeys) ?: count(value.optJSONObject("prompt_tokens_details"),listOf("cached_tokens")) ?: count(value.optJSONObject("input_tokens_details"),listOf("cached_tokens")) ?: count(value.optJSONObject("cache"),listOf("hitTokens"))
 private fun misses(value:JSONObject):Long?=count(value,missKeys) ?: count(value.optJSONObject("cache"),listOf("missTokens"))
 private fun promptSize(value:JSONObject):Long? {
  count(value,inputKeys.take(2))?.let{return it}
  val snake=value.has("input_tokens")
  val input=count(value,inputKeys.drop(2)) ?: return null
  val read=if(snake)"cache_read_input_tokens" else "cacheReadTokens"
  val write=if(snake)"cache_creation_input_tokens" else "cacheWriteTokens"
  return input+(count(value,listOf(read)) ?: 0L)+(count(value,listOf(write)) ?: 0L)
 }
 // Provider frames are cumulative snapshots, not additive deltas.
 private fun mergeUsage(previous:JSONObject?,incoming:JSONObject):JSONObject {
  if(previous==null||incoming.has("requestCount"))return incoming.copy()
  val result=previous.copy()
  val before=promptSize(previous)
  val input=promptSize(incoming)
  val placeholder=(before ?: 0)>0 && input==0L && (hits(incoming) ?: 0L)==0L && (misses(incoming) ?: 0L)==0L
  val newOutput=count(incoming,outputKeys)
  val oldOutput=count(previous,outputKeys)
  fun clear(keys:List<String>){for(key in keys)result.remove(key)}
  fun clearHits(){
   clear(hitKeys)
   for(key in detailKeys.take(2))result.optJSONObject(key)?.remove("cached_tokens")
   result.optJSONObject("cache")?.apply{remove("hitTokens");remove("hitRate")}
  }
  fun clearMisses(){clear(missKeys);result.optJSONObject("cache")?.remove("missTokens")}
  if(placeholder){
   if(newOutput!=null&&(oldOutput==null||newOutput>oldOutput)){
    clear(outputKeys+totalKeys)
    result.put("completion_tokens",newOutput).put("total_tokens",before!!+newOutput)
   }
   return result
  }
  val split=incoming.has("input_tokens")&&(incoming.has("cache_read_input_tokens")||incoming.has("cache_creation_input_tokens"))||
   incoming.has("inputTokens")&&(incoming.has("cacheReadTokens")||incoming.has("cacheWriteTokens"))
  if(input!=null){
   clear(inputKeys+writeKeys)
   val retained=hits(previous)
   if(input!=before||split){clearHits();clearMisses()}
   else if(retained!=null){
    clear(hitKeys)
    result.put("prompt_cache_hit_tokens",retained)
   }
  }
  if(newOutput!=null)clear(outputKeys)
  if(count(incoming,totalKeys)!=null||newOutput!=null&&newOutput!=oldOutput||input!=null&&input!=before)clear(totalKeys)
  val hit=hits(incoming)
  val miss=misses(incoming)
  if(hit!=null){clearHits();if(miss==null&&hit!=hits(previous))clearMisses()}
  if(miss!=null){clearMisses();if(hit==null&&misses(previous)!=miss&&(hits(previous) ?: 0)+miss!=(input ?: before))clearHits()}
  for(k in incoming.keys()){
   if(k !in detailKeys){result.put(k,incoming.get(k));continue}
   val detail=incoming.optJSONObject(k) ?: continue
   val merged=result.optJSONObject(k) ?: JSONObject()
   for(field in detail.keys())merged.put(field,detail.get(field))
   result.put(k,merged)
  }
  return result
 }
 fun cancel(id:String){cancelled.add(id);calls.remove(id)?.cancel()}
 private fun checkCancelled(id:String){if(cancelled.contains(id))throw AppFailure("CANCELLED","请求已取消")}
 private fun request(profile:JSONObject,key:String,path:String,body:JSONObject?):Request {
  val uri=java.net.URI(profile.getString("baseUrl").trimEnd('/'))
  requireApp(uri.scheme in listOf("https","http")&&uri.host!=null&&uri.userInfo==null&&uri.query==null&&uri.fragment==null,"CONFIG","模型地址无效")
  requireApp(uri.scheme=="https"||BuildConfig.DEBUG||profile.optBoolean("allowInsecureHttp"),"HTTP_DISABLED","使用 HTTP 接口前请明确启用明文连接")
  // Accept a full endpoint pasted from the desktop settings, as well as a custom API prefix.
  val base=uri.toString().removeSuffix("/chat/completions").removeSuffix("/completions").removeSuffix("/models").removeSuffix("/responses")
  val builder=Request.Builder().url("$base/$path").header("Accept","application/json")
  if(key.isNotEmpty())builder.header("Authorization","Bearer $key")
  if(body!=null)builder.post(body.toString().toRequestBody("application/json; charset=utf-8".toMediaType()))
  return builder.build()
 }
 suspend fun models(profile:JSONObject,key:String,id:String=uuid()):JSONObject=withContext(Dispatchers.IO){
  val call=client.newBuilder().readTimeout(15,TimeUnit.SECONDS).build().newCall(request(profile,key,"models",null));calls[id]=call
  try{checkCancelled(id);call.execute().use{response->requireApp(response.isSuccessful,"HTTP_${response.code}","获取模型失败：HTTP ${response.code}");val source=response.body?.source() ?: throw AppFailure("INVALID_RESPONSE","模型目录为空");source.request(2*1024*1024L+1);requireApp(source.buffer.size<=2*1024*1024L,"RESPONSE_LIMIT","模型目录超过限制");JSONObject(source.readUtf8())}}finally{calls.remove(id,call);cancelled.remove(id)}
 }
 suspend fun generate(id:String,profile:JSONObject,key:String,wire:JSONObject,onProgress:suspend(String)->Unit,onReset:suspend(Int)->Unit):JSONObject {
  val usages=JSONArray();var wait=0L;var compatible=wire
  try{
  for(index in 0..4){
   coroutineContext.ensureActive();checkCancelled(id);if(index>0){
    var left=wait
    while(left>0){delay(minOf(100L,left));checkCancelled(id);left-=100L}
    onReset(index);checkCancelled(id)
   }
   val attempt=Attempt()
   try{
    val result=try{stream(id,profile,key,compatible,attempt,onProgress)}
    catch(_:UnsupportedStreamUsage){
     checkCancelled(id)
     compatible=wire.selectExcept("stream_options")
     stream(id,profile,key,compatible,attempt,onProgress)
    }
    if(compatible!==wire)result.put("streamUsageFallback",true)
    usages.put(attempt.usage ?: JSONObject.NULL);return result.put("attemptUsages",usages).put("usage",aggregateUsage(usages))}
   catch(e:IOException){
    usages.put(attempt.usage ?: JSONObject.NULL);coroutineContext.ensureActive();checkCancelled(id)
    if(attempt.output.isNotEmpty()){
     val reason=refusal(answerPrefix(attempt.output))
     if(reason!=null)throw TransportFailure(reason,"模型拒绝了本次请求，已保留回复",true,usages)
    }
    if(index==4)throw TransportFailure(if(e is Retry)e.code else "TRANSPORT","网络重连已用尽；未完成输出已保留",true,usages);wait=maxOf((1L shl index)*1000,(e as? Retry)?.wait ?: 0L).coerceAtMost(60000)}
   catch(e:AppFailure){usages.put(attempt.usage ?: JSONObject.NULL);throw TransportFailure(e.errorCode,e.message ?: "模型请求失败",e.errorCode!="RESULT_JSON",usages)}
  }
  throw TransportFailure("TRANSPORT","请求未完成")
  }finally{cancelled.remove(id)}
 }
 private fun aggregateUsage(values:JSONArray):JSONObject? {
  val known=(0 until values.length()).mapNotNull{values.optJSONObject(it)};if(known.isEmpty())return null
  val result=JSONObject();for(key in inputKeys+outputKeys+totalKeys+hitKeys+missKeys+writeKeys){val counts=known.mapNotNull{count(it,listOf(key))};if(counts.isNotEmpty())result.put(key,counts.sum())}
  val inputs=known.mapNotNull(::promptSize)
  val outputs=known.mapNotNull{count(it,outputKeys)}
  if(inputs.isNotEmpty())result.put("prompt_tokens",inputs.sum())
  if(outputs.isNotEmpty())result.put("completion_tokens",outputs.sum())
  val totals=known.mapNotNull{count(it,totalKeys)}
  if(totals.isNotEmpty())result.put("total_tokens",totals.sum())
  val hits=known.mapNotNull(::hits);if(hits.isNotEmpty())result.put("prompt_cache_hit_tokens",hits.sum())
  val misses=known.mapNotNull(::misses);if(misses.isNotEmpty())result.put("prompt_cache_miss_tokens",misses.sum())
  for(key in listOf("prompt_tokens_details","input_tokens_details")){val parts=known.mapNotNull{it.optJSONObject(key)};if(parts.isNotEmpty()){val detail=JSONObject();for(k in listOf("cached_tokens","cache_read_tokens","cache_creation_tokens"))if(parts.any{it.has(k)})detail.put(k,parts.sumOf{it.optLong(k)});result.put(key,detail)}}
  result.put("unknownAttempts",values.length()-known.size).put("partial",known.size<values.length()||inputs.size!=known.size||hits.size in 1 until known.size);return result
 }
 private suspend fun stream(id:String,profile:JSONObject,key:String,wire:JSONObject,attempt:Attempt,onProgress:suspend(String)->Unit):JSONObject=withContext(Dispatchers.IO){
  val allowedTools=wire.array("tools").objects().mapNotNull{it.optJSONObject("function")?.nullString("name")}.toSet()
  val body=ModelWire.body(wire,profile.optString("protocol")=="text-completion")
  val call=client.newBuilder().readTimeout(profile.optLong("timeout",120).coerceIn(15,3600),TimeUnit.SECONDS).build().newCall(request(profile,key,if(profile.optString("protocol")=="text-completion")"completions" else "chat/completions",body));calls[id]=call
  try{checkCancelled(id);call.execute().use{response->
   val status=response.header("X-Dragon-Original-Status")?.toIntOrNull() ?: response.code
   if(!response.isSuccessful){
    var quota=false
    if(status==429||status in listOf(400,422)&&body.has("stream_options")){
     val problem=try{
      val source=response.body?.source()
      if(source!=null&&!source.request(16385))JSONObject(source.readUtf8()) else null
     }catch(_:Exception){null}
     if(status==429)quota=(problem?.optJSONObject("error") ?: problem)?.optString("code") in listOf("insufficient_quota","quota_exceeded")
     else if(problem!=null&&unsupportedUsage(problem))throw UnsupportedStreamUsage()
    }
    if(!quota&&(status in listOf(408,425,429)||status in 500..599&&status !in listOf(501,505))){val header=response.header("Retry-After");val advised=header?.toDoubleOrNull()?.let{(it*1000).toLong()} ?: try{ZonedDateTime.parse(header,DateTimeFormatter.RFC_1123_DATE_TIME).toInstant().toEpochMilli()-System.currentTimeMillis()}catch(_:Exception){0L};throw Retry(advised.coerceIn(0,60000),if(status==429)"RATE_LIMIT" else "SERVER")}
    throw AppFailure(if(quota)"QUOTA" else "HTTP_${status}",when(status){401,403->"模型认证失败，请检查地址和密钥";429->"模型余额不足，请检查供应商账户";in 300..399->"模型接口重定向已被阻止";else->"模型请求失败：HTTP ${status}"})
   }
   val source=response.body?.source() ?: throw IOException("响应为空")
   var finish="";val data=StringBuilder();var lastEmit=0L;val tools=mutableMapOf<Int,Pair<StringBuilder,StringBuilder>>()
   fun consume():Boolean {
    if(data.isEmpty())return false;val raw=data.toString().trim();data.setLength(0);if(raw=="[DONE]")return true
    val event=try{JSONObject(raw)}catch(_:Exception){throw AppFailure("INVALID_RESPONSE","模型流式 JSON 无效")};if(event.has("error"))throw AppFailure("PROVIDER_ERROR","模型服务返回错误，原输出已保留")
    event.optJSONObject("usage")?.let{attempt.usage=mergeUsage(attempt.usage,it)}
    val choice=event.array("choices").optJSONObject(0) ?: return false;val delta=choice.optJSONObject("delta") ?: choice.optJSONObject("message")?.takeIf{attempt.output.isEmpty()}
    requireApp(delta?.nullString("refusal").isNullOrBlank()&&choice.optJSONObject("message")?.nullString("refusal").isNullOrBlank(),"MODEL_REFUSAL","模型明确拒绝了请求")
    attempt.output.append(delta?.nullString("content") ?: choice.nullString("text").orEmpty());requireApp(attempt.output.length<=16*1024*1024,"RESPONSE_LIMIT","模型输出超过限制")
    for(i in 0 until (delta?.optJSONArray("tool_calls")?.length() ?: 0)){val item=delta!!.getJSONArray("tool_calls").getJSONObject(i);val pair=tools.getOrPut(item.optInt("index")){Pair(StringBuilder(),StringBuilder())};val f=item.optJSONObject("function");pair.first.append(f?.optString("name","") ?: "");pair.second.append(f?.optString("arguments","") ?: "");requireApp(pair.second.length<=16*1024*1024,"RESPONSE_LIMIT","工具结果超过限制")}
    if(!choice.isNull("finish_reason"))finish=choice.optString("finish_reason");requireApp(finish!="content_filter","CONTENT_FILTER","模型服务过滤了输出");return false
   }
   var done=false
   try{
    val limit=16L*1024*1024
    var first=true
    while(!done){
     coroutineContext.ensureActive()
     val line=try {
      if(source.exhausted())break
      val end=source.indexOf(10.toByte(),0,limit+1)
      requireApp(end>=0||source.buffer.size<=limit,"RESPONSE_LIMIT","流式事件超过限制")
      (if(end<0)source.readUtf8() else source.readUtf8LineStrict(limit)).removePrefix("\uFEFF")
     }catch(io:IOException){
      coroutineContext.ensureActive();checkCancelled(id)
      if(finish!="stop" || attempt.output.isBlank() || tools.isNotEmpty())throw io
      // Only a trailer was interrupted. Never parse half a usage frame.
      data.setLength(0)
      break
     }
     if(first&&line.trimStart().startsWith("{")){
      // Some compatible providers return one JSON completion even for stream=true.
      requireApp(!source.request(limit+1),"RESPONSE_LIMIT","模型响应超过限制")
      data.append(line).append('\n').append(source.readUtf8())
      requireApp(data.length<=limit,"RESPONSE_LIMIT","模型响应超过限制")
      consume()
      break
     }
     if(line.isBlank()){
      done=consume()
      val current=System.currentTimeMillis()
      if(current-lastEmit>=200){onProgress(attempt.output.toString());lastEmit=current}
     }else if(line.startsWith("data:")){
      first=false
      if(data.isNotEmpty())data.append('\n')
      data.append(line.substring(5).trimStart())
      requireApp(data.length<=limit,"RESPONSE_LIMIT","流式事件超过限制")
     }
    }
    if(data.isNotEmpty())consume()
   }finally{onProgress(attempt.output.toString())}
   coroutineContext.ensureActive();checkCancelled(id)
   if(tools.isNotEmpty()){
    requireApp(tools.size==1&&attempt.output.isBlank(),"AMBIGUOUS_RESULT","模型同时返回多个结果通道，未采纳")
    val result=tools.values.single();requireApp(result.first.toString() in allowedTools&&result.first.toString() in listOf("submit_preparation_result","submit_prose_validation")&&finish in listOf("tool_calls","stop"),"RESULT_CHANNEL","结果通道不属于当前请求合同")
    val arguments=result.second.toString()
    attempt.output.append(arguments);onProgress(attempt.output.toString())
    try{JSONObject(arguments)}catch(_:org.json.JSONException){throw AppFailure("RESULT_JSON","模型返回的工具结果不是完整 JSON")}
    finish="stop"
   }
   if(finish.isEmpty()||finish=="stop"&&attempt.output.isBlank())throw Retry(0,if(finish.isEmpty())"STREAM_CLOSED" else "EMPTY_RESPONSE")
   requireApp(finish!="content_filter","CONTENT_FILTER","模型服务过滤了输出")
   requireApp(finish=="stop","INCOMPLETE_RESULT",if(finish=="length")"模型输出达到上限，未采纳不完整结果" else "模型未完整结束，原输出已保留")
   obj("text" to attempt.output.toString(),"finish" to finish)
  }}finally{calls.remove(id,call)}
 }
}
