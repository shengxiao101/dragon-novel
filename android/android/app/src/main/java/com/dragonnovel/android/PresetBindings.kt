package com.dragonnovel.android

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/** PC binds an exact revision or the latest revision independently for each purpose. */
internal object PresetBindings {
 const val SNAPSHOT=".dragon-presets.json"
 private val scopes=listOf("project","setting","prose","review")
 private fun idAt(links:JSONObject,slot:String)=if(slot=="project")links.optString(slot) else links.optJSONObject("tasks")?.optString(slot).orEmpty()
 private fun versions(item:JSONObject)=item.array("history").objects()+item
 private fun valid(ok:Boolean)=requireApp(ok,"PRESET_ARCHIVE","预设备份版本、内容或绑定无效")
 private fun resolve(project:JSONObject,links:JSONObject,slot:String):JSONObject?{
  val id=idAt(links,slot)
  if(id.isEmpty())return null
  val current=project.array("presets").objects().firstOrNull{it.optString("id")==id}
    ?: throw AppFailure("PRESET_MISSING","绑定的预设不存在，请在预设工坊重新选择")
  val pin=links.optJSONObject("pins")?.optInt(slot) ?: 0
  return if(pin==0)current else versions(current).firstOrNull{it.optInt("revision")==pin}
    ?: throw AppFailure("PRESET_MISSING","锁定的预设版本已不存在，请重新选择")
 }
 fun effective(project:JSONObject,role:String,kind:String):JSONObject?{
  val links=project.optJSONObject("presetBindings") ?: return null
  return resolve(project,links,role) ?: resolve(project,links,kind) ?: resolve(project,links,"project")
    ?: if(role=="review")resolve(project,links,"prose") else null
 }
 fun bind(project:JSONObject,slot:String,id:String,pin:Int?=null){
  requireApp(slot in scopes,"INPUT","请选择预设用途")
  if(id.isNotEmpty()){
   val current=project.array("presets").objects().firstOrNull{it.optString("id")==id}
   requireApp(current!=null&&(pin==null||versions(current).any{it.optInt("revision")==pin}),"NOT_FOUND","预设或指定版本不存在")
  }
  val links=project.optJSONObject("presetBindings") ?: JSONObject()
  val pins=links.optJSONObject("pins") ?: JSONObject()
  val tasks=links.optJSONObject("tasks") ?: JSONObject()
  if(slot=="project")links.put(slot,id) else {
   tasks.put(slot,id)
   // Older Android builds also accepted task names. A new slot choice supersedes them.
   when(slot){
    "setting"->listOf("preparation","unit-memory","portrait-prompt","work-suggestion")
    "prose"->listOf("prose-outline")
    else->listOf("prose-validation")
   }.forEach{tasks.remove(it)}
  }
  if(pin==null||id.isEmpty())pins.remove(slot) else pins.put(slot,pin)
  project.put("presetBindings",links.put("tasks",tasks).put("pins",pins))
 }
 fun snapshot(project:JSONObject):JSONObject?{
  val links=project.optJSONObject("presetBindings") ?: return null
  val slots=JSONArray()
  val records=linkedMapOf<Pair<String,Int>,JSONObject>()
  for(slot in scopes){
   val item=resolve(project,links,slot) ?: continue
   val id=item.getString("id").let{if(it.matches(Regex("p-[a-f0-9]{16}")))it else "p-"+sha(it).take(16)}
   val revision=item.getInt("revision")
   val text=item.getString("rawText")
   val name=item.getString("sourceName").replace('/','_').replace('\\','_').filter{it>=' '}.take(255).ifBlank{"预设.json"}
   records[id to revision]=obj("id" to id,"revision" to revision,"sourceName" to name,"rawText" to text,"rawHash" to sha(text))
   slots.put(obj("slot" to slot,"id" to id,"revision" to revision,"follow" to (links.optJSONObject("pins")?.has(slot)!=true)))
  }
  return if(slots.length()==0)null else obj("version" to 1,"records" to JSONArray(records.values.toList()),"slots" to slots)
 }
 suspend fun restore(project:JSONObject,file:File,compiler:CompilerRuntime){
  valid(file.length()<=4L*(2L*ResourceTransfer.PRESET_MAX_BYTES+4096))
  val snapshot=JSONObject(file.readText())
  val records=snapshot.getJSONArray("records").objects()
  val slots=snapshot.getJSONArray("slots").objects()
  valid(snapshot.optInt("version")==1&&records.size<=4&&slots.size<=4)
  val grouped=records.groupBy{it.getString("id")}
  val available=mutableSetOf<Pair<String,Int>>()
  val original=project.array("presets").objects().associateBy{it.getString("id")}
  val items=original.filterKeys{it !in grouped}.values.toMutableList()
  for((id,group) in grouped){
   valid(id.matches(Regex("p-[a-f0-9]{16}"))&&group.map{it.getString("sourceName")}.distinct().size==1)
   val revisions=group.sortedBy{it.getInt("revision")}.map{record->
    val text=record.getString("rawText")
    val number=record.getInt("revision")
    valid(number>0&&available.add(id to number)&&text.toByteArray().size<=ResourceTransfer.PRESET_MAX_BYTES&&sha(text)==record.getString("rawHash"))
    compiler.invoke(obj("operation" to "preset-normalize","id" to id,"revision" to number,"text" to text,"name" to record.getString("sourceName")))
   }
   // A PC backup only lists bound versions. Retain earlier phone revisions when
   // available, but let the PC snapshot win if both contain the same revision.
   val older=original[id]?.let(::versions).orEmpty().filter{it.optInt("revision")<revisions.last().getInt("revision")}
   val history=(older+revisions.dropLast(1)).associateBy{it.getInt("revision")}.toSortedMap().values.map{it.selectExcept("history")}
   items.add(revisions.last().put("history",JSONArray(history)))
  }
  project.put("presets",JSONArray(items)).put("presetBindings",JSONObject())
  val seen=mutableSetOf<String>()
  val used=mutableSetOf<Pair<String,Int>>()
  for(link in slots){
   val slot=link.getString("slot");val id=link.getString("id");val revision=link.getInt("revision")
   valid(slot in scopes&&seen.add(slot)&&link.opt("follow") is Boolean&&(id to revision) in available)
   used.add(id to revision)
   val latest=items.first{it.getString("id")==id}.getInt("revision")
   bind(project,slot,id,if(link.getBoolean("follow")&&revision==latest)null else revision)
  }
  valid(available==used)
 }
}
