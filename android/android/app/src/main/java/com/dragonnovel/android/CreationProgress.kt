package com.dragonnovel.android

import android.os.SystemClock
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONObject

internal data class CreationStatus(
 val jobId:String,
 val projectId:String,
 val projectTitle:String,
 val taskLabel:String,
 val stage:String="正在准备",
 val received:Int=0,
 val chapter:Int?=null,
 val firstChapter:Int=0,
 val chapterTotal:Int=0,
 val chaptersDone:Int=0,
 val pausing:Boolean=false
){
 val title:String get()=when{
  pausing->"正在暂停 · $taskLabel"
  chapter!=null->"第 $chapter 章 · $stage"
  else->"$taskLabel · $stage"
 }
 fun detail(otherCount:Int=0):String = listOfNotNull(
  projectTitle.takeIf{it.isNotBlank()},
  if(chapterTotal>0)"已完成 $chaptersDone/$chapterTotal 章" else null,
  if(received>0&&!pausing)"已接收 $received 字符" else null,
  if(otherCount>0)"另有 $otherCount 项运行中" else null
 ).joinToString(" · ")
}

/** Updates come from the engine dispatcher. Only short immutable snapshots reach Android. */
internal class CreationProgress(private val clock:()->Long=SystemClock::elapsedRealtime){
 private val mutable=MutableStateFlow<List<CreationStatus>>(emptyList())
 val active=mutable.asStateFlow()
 private val lastStreamUpdate=mutableMapOf<String,Long>()

 fun start(job:JSONObject,projectTitle:String){
  val id=job.getString("id")
  val task=job.optJSONObject("task") ?: JSONObject()
  val kind=job.optString("kind")
  val first=task.optInt("number")
  val checkOnly=job.optBoolean("checkOnly")
  val count=if(kind=="prose"&&!checkOnly)task.optInt("count",1) else 0
  val prefix=task.optString("volume")
  val runs=job.optJSONObject("chapterRuns")
  val done=(first until (first+count)).count{runs?.optJSONObject("$prefix:$it")?.optBoolean("adopted")==true}
  val label=when(kind){
   "preparation"->when(val phase=task.optString("phase")){
    "P0"->"P0 创作方向"
    "P1"->"P1 全书主线"
    "P2"->"P2 角色与关系"
    "P3"->"P3 世界设定"
    "P4"->"P4 本卷卷纲"
    "P5"->"P5 单元规划"
    "P6"->"P6 章节设定"
    else->phase.ifEmpty{"创作准备"}
   }
   "prose"->if(checkOnly)"正文校验" else "正文创作"
   "unit-memory"->"第 "+task.optInt("unit")+" 单元记忆"
   "portrait"->"角色立绘"
   "portrait-prompt"->"立绘提示词"
   else->"创作任务"
  }
  val chapter=first.takeIf{kind=="prose"&&it>0}?.plus(done.coerceAtMost((count-1).coerceAtLeast(0)))
  mutable.value=mutable.value+CreationStatus(id,job.getString("projectId"),projectTitle,label,
   chapter=chapter,firstChapter=first,chapterTotal=count,chaptersDone=done)
 }

 private fun update(id:String,change:(CreationStatus)->CreationStatus){
  val current=mutable.value
  val at=current.indexOfFirst{it.jobId==id}
  if(at>=0){
   val next=change(current[at])
   if(next!=current[at])mutable.value=current.toMutableList().apply{set(at,next)}
  }
 }

 fun stage(id:String,label:String,chapter:Int?=null,showChapter:Boolean=true){
  lastStreamUpdate.remove(id)
  update(id){it.copy(stage=label,chapter=if(showChapter)chapter?:it.chapter else null,received=0)}
 }

 fun receiving(id:String,length:Int,label:String?=null){
  val now=clock()
  if(lastStreamUpdate[id]?.let{now-it<1_500}==true)return
  lastStreamUpdate[id]=now
  update(id){it.copy(received=length,stage=label?:it.stage)}
 }

 fun chapterSaved(id:String,chapter:Int){
  lastStreamUpdate.remove(id)
  update(id){it.copy(stage="正文已保存",chapter=chapter,received=0,
   chaptersDone=maxOf(it.chaptersDone,(chapter-it.firstChapter+1).coerceIn(0,it.chapterTotal)))}
 }

 fun pausing(id:String){
  update(id){it.copy(pausing=true)}
 }

 fun finish(id:String):CreationStatus?{
  lastStreamUpdate.remove(id)
  val current=mutable.value
  val value=current.find{it.jobId==id} ?: return null
  mutable.value=current.filterNot{it.jobId==id}
  return value
 }
}

