package com.dragonnovel.android

import org.json.JSONArray
import org.json.JSONObject

internal object PromptAuditPage {
 private const val PAGE_SIZE = 8192
 private val parameterNames=setOf("model","temperature","top_p","top_k","max_tokens","max_completion_tokens","max_output_tokens","frequency_penalty","presence_penalty","repetition_penalty","seed","stop","stream","stream_options","reasoning_effort","thinking","response_format","tools","tool_choice")
 fun body(record:JSONObject):JSONObject=record.optJSONObject("compiled")?.optJSONObject("wire")?.let{ModelWire.body(it).apply{if(record.optBoolean("streamUsageFallback"))remove("stream_options")}} ?: JSONObject()
 private fun parameters(wire:JSONObject)=JSONObject().apply{for(key in parameterNames.sorted())if(wire.has(key))put(key,wire.get(key))}
 private fun layout(record:JSONObject)=record.optJSONObject("compiled")?.optJSONObject("contextAudit")?.optJSONObject("worldbookTrace")?.optJSONObject("layoutReport")
 private fun text(value:Any?):String=when(value){null,JSONObject.NULL->"";is JSONObject->value.toString(2);is JSONArray->value.toString(2);else->value.toString()}
 private fun sameJson(a:Any?,b:Any?):Boolean=when{
  a is JSONObject&&b is JSONObject->a.length()==b.length()&&a.keys().asSequence().all{b.has(it)&&sameJson(a.opt(it),b.opt(it))}
  a is JSONArray&&b is JSONArray->a.length()==b.length()&&(0 until a.length()).all{sameJson(a.opt(it),b.opt(it))}
  else->a==b
 }

 fun compare(current:JSONObject,previous:JSONObject):JSONObject {
  val a=body(current);val b=body(previous)
  requireApp(a.length()>0&&b.length()>0,"AUDIT_UNAVAILABLE","比较需要两份已保存的最终请求")
  val left=messages(a);val right=messages(b)
  var same=0
  while(same<minOf(left.size,right.size)&&sameJson(left[same],right[same]))same++
  val first=left.getOrNull(same);val old=right.getOrNull(same)
  val aLayout=layout(current);val bLayout=layout(previous)
  val block=aLayout?.array("messages")?.optJSONObject(same)?.nullString("logicalBlockId") ?: bLayout?.array("messages")?.optJSONObject(same)?.nullString("logicalBlockId")
  val route=current.optJSONObject("compiled")?.nullString("routeKey");val oldRoute=previous.optJSONObject("compiled")?.nullString("routeKey")
  val sameRoute=if(route==null||oldRoute==null)null else route==oldRoute
  val schemaChanged=if(aLayout==null||bLayout==null)null else aLayout.optString("schemaHash")!=bLayout.optString("schemaHash")
  val aText=text(first?.opt("content"));val bText=text(old?.opt("content"));var offset=0;var common=0
  while(offset<minOf(aText.length,bText.length)&&aText.codePointAt(offset)==bText.codePointAt(offset)){offset+=Character.charCount(aText.codePointAt(offset));common++}
  val reason=when {sameRoute==false->"模型路线或配置变化";schemaChanged==true->"工具或格式声明变化";first==null&&old==null->"完整消息相同";block=="task"->"本次任务变化";block=="dynamic-content"->"动态资料变化";block?.contains("prose")==true->"前文变化";first?.optString("role")=="system"->"系统指令变化";else->"请求消息变化"}
  return obj("sameMessages" to same,"firstChangedIndex" to same.takeIf{first!=null||old!=null},"role" to first?.optString("role"),"previousRole" to old?.optString("role"),"block" to block,"commonPrefixCharacters" to common,"routeComparable" to sameRoute,"schemaChanged" to schemaChanged,"parametersChanged" to !sameJson(parameters(a),parameters(b)),"reason" to reason)
 }
 private fun messages(wire:JSONObject):List<JSONObject> = if(wire.has("prompt"))listOf(obj("role" to "prompt","content" to wire.opt("prompt"))) else wire.array("messages").objects()

 private fun blocks(compiled:JSONObject):JSONArray = compiled.optJSONObject("contextAudit")?.optJSONArray("blocks")
  ?: compiled.optJSONObject("unified")?.array("blocks") ?: JSONArray()

 private fun block(compiled:JSONObject,id:String):JSONObject? =
  compiled.optJSONObject("unified")?.array("blocks")?.objects()?.firstOrNull{it.optString("id")==id}
   ?: blocks(compiled).objects().firstOrNull{it.optString("id")==id}

 private fun blockSources(block:JSONObject):String {
  val versions=block.optJSONObject("sourceVersions")
  val sources=block.array("sourceIds")
  return (0 until sources.length()).joinToString("\n\n"){ index ->
   val id=sources.getString(index)
   "$id\n版本 ${versions?.nullString(id) ?: "未记录"}"
  }
 }

 private val exclusionLabels=mapOf(
  "model-refusal" to "正文为模型拒答", "ambiguous-card-identity" to "资料标识重复",
  "global-preparation-excludes-volume-state" to "全书准备阶段不引用卷内资料",
  "independent-preparation-target" to "本轮准备任务的生成目标",
  "independent-authoring-target" to "本轮独立创作的目标", "unassigned-purpose" to "未指定资料用途",
  "not-yet-effective" to "尚未到生效章节", "memory-not-before-target-unit" to "记忆不早于目标单元",
  "memory-branch-source-changed" to "记忆对应的正文已变化",
  "duplicate-valid-unit-memory" to "有多份有效的单元记忆", "invalid-unit-memory" to "单元记忆已失效"
 )

 private fun blockExclusions(block:JSONObject):String =
  block.array("exclusionReasons").objects().joinToString("\n\n"){ item ->
   val reason=item.optString("reason")
   val details=listOfNotNull(item.nullString("id"),item.nullString("volume"),
    item.nullString("number")?.let{"第 ${it} 章"},item.nullString("unit")?.let{"第 ${it} 单元"},
    item.optJSONArray("cardIds")?.let{ ids -> (0 until ids.length()).joinToString("、"){ids.getString(it)} })
   (listOf(exclusionLabels[reason] ?: reason)+details).filter{it.isNotEmpty()}.joinToString("\n")
  }

 private fun summary(record:JSONObject,compiled:JSONObject,wire:JSONObject):JSONObject {
  val messages=wire.array("messages")
  val layout=layout(record)
  val messageLayout=layout?.array("messages")
  val task=record.optJSONObject("task") ?: record.optJSONObject("frozen")?.optJSONObject("task")
  return obj(
   "messageCount" to messages.length(), "textProtocol" to wire.has("prompt"), "wireAvailable" to (wire.length()>0),
   "wireHash" to sha(wire.toString()), "budget" to compiled.opt("budget"), "model" to wire.opt("model"),
   "streamUsageFallback" to record.optBoolean("streamUsageFallback"),"contextStrategyVersion" to layout?.opt("contextStrategyVersion"),
   "layoutVersion" to layout?.opt("version"), "task" to task?.let{
    obj("kind" to it.opt("kind"),"phase" to it.opt("phase"),"number" to it.opt("number"),"unit" to it.opt("unit"))
   },
   "messages" to JSONArray(messages.objects().mapIndexed{index,message ->
    obj("role" to message.opt("role"),"name" to message.opt("name"),
     "blockId" to messageLayout?.optJSONObject(index)?.opt("logicalBlockId"),
     "characterCount" to (message.opt("content") as? String)?.length)
   }),
   "blocks" to JSONArray(blocks(compiled).objects().map{ block ->
    obj("id" to block.optString("id"),"label" to block.optString("label",block.optString("id")),
     "hash" to (block.nullString("contentHash") ?: sha(block.toString())),"applicable" to block.opt("applicable"),
     "characterCount" to (block.opt("characterCount") ?: (block.opt("content") as? String)?.length),
     "estimatedTokens" to block.opt("estimatedTokens"),"sourceCount" to block.array("sourceIds").length(),
     "exclusionCount" to block.array("exclusionReasons").length())
   }),
   "usage" to record.opt("usage"),"attemptUsages" to record.opt("attemptUsages")
  )
 }

 internal data class Content(val text:String,val role:String?=null,val name:Any?=null)

 internal fun content(record:JSONObject,input:JSONObject):Content {
  val compiled=record.optJSONObject("compiled") ?: JSONObject()
  val section=input.getString("section")
  val wire=compiled.optJSONObject("wire") ?: JSONObject()
  val message=if(section=="message"){
   wire.array("messages").takeUnless{wire.has("prompt")}?.optJSONObject(input.optInt("message",-1))
    ?: throw AppFailure("INPUT","消息序号超出范围")
  }else null
  val selected=when(section){
   "message" -> message?.opt("content")
   "prompt" -> wire.opt("prompt")
   "wire" -> body(record).takeIf{it.length()>0}
   "parameters" -> parameters(wire).apply{if(wire.length()>0)put("stream",true)}.takeIf{it.length()>0}
   "output" -> record.opt("responseText")?.takeUnless{it==JSONObject.NULL} ?: record.opt("output")
   "sources" -> record.optJSONObject("frozen")?.opt("sources")
   "diagnostics" -> compiled.opt("contextAudit")
   "usage" -> record.opt("usage")?.takeUnless{it==JSONObject.NULL} ?: record.opt("attemptUsages")
   "block","block-text","block-sources","block-exclusions" -> block(compiled,input.getString("blockId"))?.let{
    when(section){
     "block-text" -> it.opt("content")
     "block-sources" -> blockSources(it)
     "block-exclusions" -> blockExclusions(it)
     else -> it
    }
   }
   else -> throw AppFailure("INPUT","未知审计分区")
  }
  return Content(text(selected),message?.nullString("role"),message?.opt("name"))
 }

 fun read(record: JSONObject, input: JSONObject): JSONObject {
  if(!input.has("section"))return summary(record,record.optJSONObject("compiled") ?: JSONObject(),body(record))
  val content=content(record,input)
  val text=content.text
  val offset = input.optInt("offset")
  requireApp(offset in 0..text.length && (offset >= text.length || !Character.isLowSurrogate(text[offset]) || offset == 0 || !Character.isHighSurrogate(text[offset-1])), "INPUT", "审计页偏移无效")
  var end = offset + minOf(text.length-offset, PAGE_SIZE)
  if (end < text.length && Character.isHighSurrogate(text[end-1]) && Character.isLowSurrogate(text[end])) end--
  return obj("text" to text.substring(offset, end), "offset" to offset, "nextOffset" to (end.takeIf { it < text.length }), "length" to text.length,
   "role" to content.role,"name" to content.name)
 }
}
