package com.dragonnovel.android

import org.json.JSONArray
import org.json.JSONObject

/** Global, revisioned presets. Project documents own only their bindings.
 * The summary index avoids loading prompt bodies when browsing the library. */
internal class SharedPresets(private val engine:Engine) {
 private val repo get()=engine.repo
 private val index="preset-library-v1"
 private fun key(id:String)="preset-item:$id"
 private fun slots(p:JSONObject):Map<String,String> {
  val b=p.optJSONObject("presetBindings") ?: return emptyMap()
  val tasks=b.optJSONObject("tasks") ?: JSONObject()
  val links=mutableMapOf("project" to b.optString("project"))
  for(s in tasks.keys())links[s]=tasks.optString(s)
  return links.filterValues{it.isNotBlank()}
 }
 fun get(id:String)=repo.setting(key(id)).takeIf{it.has("id")}
 fun summaries()=repo.setting(index).array("items").objects()
 fun put(item:JSONObject) {
  val id=item.getString("id")
  val records=summaries().filterNot{it.optString("id")==id}+ResourceTransfer.presetSummary(item)
  repo.saveSetting(key(id),item)
  repo.saveSetting(index,obj("items" to JSONArray(records)))
 }
 // Import a project atomically with its snapshots. Conflicting histories get
 // distinct identities, never a new revision in an unrelated work.
 fun absorb(project:JSONObject) {
  val bindings=project.optJSONObject("presetBindings")
  val links=slots(project)
  val items=project.array("presets").objects()
  val ids=items.map{it.getString("id")}.toSet()
  requireApp(items.size==ids.size&&links.values.all{it in ids},"PRESET_ARCHIVE","作品绑定的预设未包含在备份中")
  for(item in items){
   val id=item.getString("id")
   val existing=get(id)
   fun versions(v:JSONObject)=(v.array("history").objects()+v).associate{it.getInt("revision") to it.getString("rawText")}
   if(existing!=null && versions(existing)==versions(item) && existing.optString("sourceName")==item.optString("sourceName"))continue
   if(existing!=null || !id.matches(Regex("p-[a-f0-9]{16}"))){
    val fresh="p-"+sha(uuid()).take(16)
    for(v in item.array("history").objects()+item)v.put("id",fresh)
    for((slot,target) in links)if(target==id){
     if(slot=="project")bindings?.put("project",fresh) else bindings?.optJSONObject("tasks")?.put(slot,fresh)
    }
   }
   put(item)
  }
  project.remove("presets")
 }
 // Existing installations keep all versions. Idempotent after interruption.
 private var ready=false
 suspend fun ensure() {
  if(ready)return
  if(repo.setting("preset-library-ready").optBoolean("ready")){ready=true;return}
  for(id in repo.projectIds()){
   val p=engine.projectWithImports(id)
   if(p.array("presets").length()>0)repo.transaction{absorb(p);repo.saveProject(p)}
  }
  repo.saveSetting("preset-library-ready",obj("ready" to true))
  ready=true
 }
 fun attach(p:JSONObject,onlyId:String?=null,export:Boolean=false):JSONObject {
  val links=slots(p)
  val items=(if(onlyId==null)links.values.toSet() else setOf(onlyId)).mapNotNull{ id->
   val item=get(id) ?: return@mapNotNull null
   if(!export)return@mapNotNull item
   val pins=p.optJSONObject("presetBindings")?.optJSONObject("pins")
   val selected=links.filterValues{it==id}.keys.map{pins?.optInt(it)?.takeIf{v->v>0} ?: item.getInt("revision")}
   val versions=(item.array("history").objects()+item).filter{it.getInt("revision") in selected}
   requireApp(selected.all{revision->versions.any{it.optInt("revision")==revision}},"PRESET_MISSING","绑定的预设版本不存在")
   versions.last().selectExcept("history").put("history",JSONArray(versions.dropLast(1)))
  }
  return p.put("presets",JSONArray(items))
 }
 private fun otherUsers(project:String,id:String,followersOnly:Boolean):List<String> =
  repo.projectIds().filter{it!=project}.filter{other->
   val core=repo.projectCore(other)
   val pins=core.optJSONObject("presetBindings")?.optJSONObject("pins")
   slots(core).any{(slot,target)->id==target&&(!followersOnly||pins?.has(slot)!=true)}
  }
 fun usedElsewhere(project:String,id:String)=otherUsers(project,id,false).isNotEmpty()
 fun save(project:JSONObject,value:JSONObject,editing:Boolean) {
  val followers=if(editing)otherUsers(project.getString("id"),value.getString("id"),true) else emptyList()
  followers.forEach{engine.assertIdle(it)}
  repo.transaction{
   put(value)
   project.remove("presets")
   engine.saveProject(project)
   // Invalidate stale previews and resumable plans for followers only.
   for(other in followers)engine.saveProject(repo.project(other))
  }
 }
 fun delete(project:JSONObject,id:String){
  requireApp(!usedElsewhere(project.getString("id"),id),"PRESET_IN_USE","其他作品仍在使用这份预设，请先解除绑定")
  repo.transaction {
   repo.saveSetting(index,obj("items" to JSONArray(summaries().filterNot{it.optString("id")==id})))
   repo.writableDatabase.delete("settings","id=?",arrayOf(key(id)))
   project.remove("presets")
   engine.saveProject(project)
  }
 }
}
