package com.dragonnovel.android

import org.json.JSONObject

/** Keep large resource documents out of individual WebView bridge messages. */
internal class ResourceTransfer(private val worldbook:Boolean=false) {
 private val label=if(worldbook)"世界书" else "预设"
 private val idField=if(worldbook)"bookId" else "presetId"
 private val limit=if(worldbook)WORLD_MAX_BYTES else PRESET_MAX_BYTES
 companion object {
  const val PAGE_SIZE=65536
  const val PRESET_MAX_BYTES=2*1024*1024
  const val WORLD_MAX_BYTES=20*1024*1024
  fun worldbookSummary(item:JSONObject):JSONObject=JSONObject().apply{
   for(key in listOf("bookId","name","sourceName","revision","format","sourceFormat","bound","entryCount",
    "rawOnly","activationSupported","conversionGap","importProjectionError","rawBytes"))
    if(item.has(key))put(key,item.get(key))
  }
  fun presetSummary(item:JSONObject):JSONObject {
   val normalized=item.optJSONObject("normalized")
   val payload=if(item.optString("sourceFormat")=="prompt_manager_bundle")normalized?.optJSONObject("data") else normalized
   return obj("id" to item.getString("id"),"revisions" to org.json.JSONArray((item.array("history").objects()+item).map{it.getInt("revision")}),"sourceName" to item.optString("sourceName"),
    "revision" to item.optInt("revision"),"sourceFormat" to item.optString("sourceFormat"),
    "promptCount" to (payload?.array("prompts")?.length() ?: 0),"rawBytes" to item.opt("rawBytes"))
  }
 }
 private data class Read(val token:String,val projectId:String,val resourceId:String,val part:String,val text:String)
 private data class Upload(val token:String,val projectId:String,val resourceId:String,val revision:Int,val text:StringBuilder)
 private var read:Read?=null
 private var upload:Upload?=null

 fun page(input:JSONObject,item:JSONObject?=null):JSONObject {
  val projectId=input.getString("projectId")
  val resourceId=input.getString(idField)
  val offset=input.optInt("offset")
  val part=if(worldbook)input.optString("part","raw") else "raw"
  requireApp(part in setOf("raw","entries"),"INPUT","读取类型无效")
  val snapshot=if(item!=null){
   val text=if(part=="entries")item.array("entries").toString() else item.getString("rawText")
   Read(uuid(),projectId,resourceId,part,text).also{read=it}
  }
   else read?.takeIf{it.token==input.optString("readId")&&it.projectId==projectId&&it.resourceId==resourceId&&it.part==part}
    ?:throw AppFailure("RESOURCE_READ_EXPIRED",label+"读取已过期，请重新打开")
  val text=snapshot.text
  requireApp(offset in 0..text.length,"INPUT",label+"读取位置无效")
  var end=minOf(text.length,offset+PAGE_SIZE)
  if(end<text.length&&text[end-1].isHighSurrogate()&&text[end].isLowSurrogate())end--
  val result=obj("readId" to snapshot.token,"text" to text.substring(offset,end),"nextOffset" to end.takeIf{it<text.length})
  if(item!=null){
   val summary=if(worldbook)worldbookSummary(item) else presetSummary(item)
   if(worldbook&&part=="raw")summary.put("protectedIds",org.json.JSONArray(item.array("entries").objects()
    .filter{it.isDerivedEntry()}.map{it.optString("uid")}))
   result.put("item",summary.put("unknownFields",item.array("unknownFields")))
  }
  if(end==text.length)read=null
  return result
 }

 fun append(input:JSONObject):JSONObject {
  val projectId=input.getString("projectId")
  val resourceId=input.getString(idField)
  val revision=input.getInt("expectedRevision")
  val offset=input.getInt("offset")
  val part=input.getString("text")
  val target=if(offset==0)Upload(uuid(),projectId,resourceId,revision,StringBuilder()).also{upload=it}
   else upload?.takeIf{it.token==input.optString("uploadId")} ?:throw AppFailure("RESOURCE_UPLOAD_EXPIRED",label+"编辑已过期，请重新保存")
  requireApp(target.projectId==projectId&&target.resourceId==resourceId&&target.revision==revision&&offset==target.text.length,
   "INPUT",label+"分段顺序不一致")
  requireApp(part.length in 1..PAGE_SIZE&&target.text.length+part.length<=limit,"INPUT",label+"内容不能超过 "+(limit/(1024*1024))+" MiB")
  target.text.append(part)
  return obj("uploadId" to target.token)
 }

 fun uploaded(input:JSONObject,resourceId:String):String {
  val value=upload?.takeIf{it.token==input.optString("uploadId")&&it.projectId==input.getString("projectId")&&
   it.resourceId==resourceId&&it.revision==input.optInt("expectedRevision")}
   ?:throw AppFailure("RESOURCE_UPLOAD_EXPIRED",label+"编辑已过期，请重新保存")
  return value.text.toString()
 }
 fun finish(input:JSONObject){if(upload?.token==input.optString("uploadId"))upload=null}
}

internal fun JSONObject.isDerivedEntry():Boolean {
 fun derived(value:JSONObject?)=value?.optBoolean("derived")==true || value?.optJSONObject("derived")!=null
 return derived(this)||derived(optJSONObject("_plugin"))
}
