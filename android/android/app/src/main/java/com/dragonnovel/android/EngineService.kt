package com.dragonnovel.android

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.IBinder
import androidx.annotation.RequiresApi
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

internal object CreationNotifications {
 const val CHANNEL="creation"
 const val RUNNING_ID=71
 private const val RESULT_ID=72
 const val OPEN="com.dragonnovel.android.OPEN_CREATION"
 const val PAUSE="com.dragonnovel.android.PAUSE_CREATION"
 const val PROJECT="projectId"
 const val JOB="jobId"
 private val accent=Color.rgb(118,76,160)
 @Volatile var activityVisible=false

 fun channel(context:Context):NotificationManager {
  val manager=context.getSystemService(NotificationManager::class.java)
  manager.createNotificationChannel(NotificationChannel(CHANNEL,"创作进度",NotificationManager.IMPORTANCE_LOW).apply{
   description="在通知栏查看后台创作进度和任务结果"
  })
  return manager
 }

 private fun open(context:Context,status:CreationStatus?):PendingIntent{
  val intent=Intent(context,MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
  if(status!=null)intent.setAction(OPEN)
   .setData(Uri.Builder().scheme("dragonnovel").authority("creation").appendPath(status.jobId).build())
   .putExtra(PROJECT,status.projectId).putExtra(JOB,status.jobId)
  return PendingIntent.getActivity(context,0,intent,PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
 }

 private fun pause(context:Context,status:CreationStatus):PendingIntent {
  val intent=Intent(context,EngineService::class.java).setAction(PAUSE)
   .setData(Uri.Builder().scheme("dragonnovel").authority("pause").appendPath(status.jobId).build())
   .putExtra(JOB,status.jobId)
  return PendingIntent.getService(context,0,intent,PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
 }

 private fun base(context:Context,title:String,description:String,ongoing:Boolean,intent:PendingIntent):Notification.Builder =
  Notification.Builder(context,CHANNEL)
   .setSmallIcon(R.drawable.ic_creation_notification).setColor(accent).setShowWhen(false)
   .setContentTitle(title).setContentText(description)
   .setContentIntent(intent).setCategory(Notification.CATEGORY_PROGRESS)
   .setOnlyAlertOnce(true).setOngoing(ongoing).setVisibility(Notification.VISIBILITY_PRIVATE)

 private fun publicVersion(context:Context,text:String,ongoing:Boolean,intent:PendingIntent):Notification.Builder =
  Notification.Builder(context,CHANNEL).setSmallIcon(R.drawable.ic_creation_notification)
   .setContentTitle(context.getSharedPreferences("interface",Context.MODE_PRIVATE).getString("title",context.getString(R.string.app_name))).setContentText(text)
   .setContentIntent(intent).setShowWhen(false).setOngoing(ongoing)

 fun running(context:Context,status:CreationStatus?,otherCount:Int):Notification {
  val pending=open(context,status)
  val max=status?.chapterTotal?:0
  val done=status?.chaptersDone?:0
  val builder=base(context,status?.title ?: "龙娘正在准备创作",
   status?.detail(otherCount).orEmpty(),true,pending)
   .setPublicVersion(publicVersion(context,status?.title ?: "后台创作进行中",true,pending)
    .setProgress(max,done,max==0).build())
  if(Build.VERSION.SDK_INT>=31)builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
  if(status!=null&&!status.pausing)builder.addAction(Notification.Action.Builder(
   null,"暂停",pause(context,status)).build())
  if(Build.VERSION.SDK_INT>=36&&status!=null)styledProgress(builder,status)
  else builder.setProgress(max,done,max==0)
  return builder.build()
 }

 @RequiresApi(36)
 private fun styledProgress(builder:Notification.Builder,status:CreationStatus){
  val max=status.chapterTotal
  val style=Notification.ProgressStyle()
   .setProgressSegments(listOf(Notification.ProgressStyle.Segment(max.coerceAtLeast(1)).setColor(accent)))
  if(max>0)style.setProgress(status.chaptersDone) else style.setProgressIndeterminate(true)
  val compact=when{
   status.pausing->"暂停中"
   status.chapter!=null->"第${status.chapter}章"
   status.taskLabel.startsWith("P")->status.taskLabel.substringBefore(' ')
   else->"创作中"
  }
  builder.setStyle(style).setShortCriticalText(compact).addExtras(android.os.Bundle().apply{
   putBoolean(NotificationCompat.EXTRA_REQUEST_PROMOTED_ONGOING,true)
  })
 }

 fun publishResult(context:Context,status:CreationStatus,state:String){
  if(activityVisible)return
  val manager=channel(context)
  if(!manager.areNotificationsEnabled()||manager.getNotificationChannel(CHANNEL).importance==NotificationManager.IMPORTANCE_NONE)return
  val result=when(state){
   "completed"->"已完成"
   "paused"->"已暂停"
   "interrupted"->"已中断"
   else->"需要处理"
  }
  val content=listOfNotNull(status.projectTitle.takeIf{it.isNotBlank()},
   if(status.chapterTotal>0)"已完成 "+status.chaptersDone+"/"+status.chapterTotal+" 章" else null,
   "点按查看创作记录").joinToString(" · ")
  val pending=open(context,status)
  val notification=base(context,status.taskLabel+" · "+result,content,false,pending)
   .setPublicVersion(publicVersion(context,"创作任务$result",false,pending).build())
   .setAutoCancel(true).setStyle(Notification.BigTextStyle().bigText(content)).build()
  try{manager.notify(status.jobId,RESULT_ID,notification)}catch(_:SecurityException){}
 }
}

class EngineService:Service(){
 companion object{
  fun begin(context:Context){try{ContextCompat.startForegroundService(context,Intent(context,EngineService::class.java))}
   catch(_:Exception){throw AppFailure("BACKGROUND_UNAVAILABLE","系统暂不允许启动创作服务，请返回应用前台后重试")}}
 }
 private val scope=CoroutineScope(SupervisorJob()+Dispatchers.Main.immediate)
 private val progress by lazy{Engine.get(this).creationProgress.active}
 private var latestStart=0

 override fun onCreate(){
  super.onCreate()
  val manager=CreationNotifications.channel(this)
  val initial=progress.value
  startForeground(CreationNotifications.RUNNING_ID,CreationNotifications.running(this,initial.firstOrNull(),initial.size-1))
  scope.launch{
   var previous=initial.firstOrNull() to initial.size
   progress.collect{tasks->
    val display=tasks.firstOrNull() to tasks.size
    if(tasks.isEmpty()&&latestStart!=0&&progress.value.isEmpty())stopSelfResult(latestStart)
    else if(tasks.isNotEmpty()&&display!=previous){
     try{manager.notify(CreationNotifications.RUNNING_ID,CreationNotifications.running(this@EngineService,tasks.first(),tasks.size-1))}
     catch(_:SecurityException){}
    }
    previous=display
   }
  }
 }
 override fun onStartCommand(intent:Intent?,flags:Int,startId:Int):Int{
  latestStart=startId
  if(intent?.action==CreationNotifications.PAUSE)
   intent.getStringExtra(CreationNotifications.JOB)?.let{Engine.get(this).pauseFromNotification(it)}
  if(progress.value.isEmpty())stopSelfResult(startId)
  return START_NOT_STICKY
 }
 override fun onTimeout(startId:Int,fgsType:Int){
  Engine.get(this).pauseAll("系统后台运行时限已到，已保存检查点")
  stopSelf()
 }
 override fun onDestroy(){scope.cancel();stopForeground(STOP_FOREGROUND_REMOVE);super.onDestroy()}
 override fun onBind(intent:Intent?):IBinder?=null
}

