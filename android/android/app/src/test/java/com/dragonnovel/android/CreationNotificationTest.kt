package com.dragonnovel.android

import android.app.Notification
import android.app.NotificationManager
import android.content.Intent
import android.os.Looper
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RuntimeEnvironment
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk=[34])
class CreationNotificationTest {
 @Test fun progressOnlyCountsSavedChaptersAndThrottlesStreamUpdates(){
  var now=0L
  val progress=CreationProgress{now}
  val job=obj("id" to "job","projectId" to "project","kind" to "prose","task" to
   obj("volume" to "volume-01","number" to 2,"count" to 3),
   "chapterRuns" to obj("volume-01:2" to obj("adopted" to true)))
  progress.start(job,"灯塔故事")
  fun state()=progress.active.value.single()
  assertEquals(3,state().chapter)
  assertEquals(1,state().chaptersDone)
  progress.stage("job","正在生成正文",3)
  progress.receiving("job",20)
  now=400L;progress.receiving("job",50)
  assertEquals(20,state().received)
  assertEquals("第 3 章 · 正在生成正文",state().title)
  now=1_500L;progress.receiving("job",80)
  assertEquals(80,state().received)
  progress.chapterSaved("job",3)
  assertEquals(2,state().chaptersDone)
  progress.pausing("job")
  assertTrue(state().title.startsWith("正在暂停"))
  assertEquals(2,progress.finish("job")!!.chaptersDone)
  assertTrue(progress.active.value.isEmpty())
 }

 @Test fun foregroundNotificationShowsProgressAndTargetsOnlyItsOwnJob(){
  val context=RuntimeEnvironment.getApplication()
  val status=CreationStatus("primary-job","project","我的小说","正文创作",
   stage="正在生成正文",chapter=4,chapterTotal=6,chaptersDone=2,received=120)
  val notification=CreationNotifications.running(context,status,1)
  assertTrue(notification.flags and Notification.FLAG_ONGOING_EVENT!=0)
  assertEquals("第 4 章 · 正在生成正文",notification.extras.getCharSequence(Notification.EXTRA_TITLE))
  val detail=notification.extras.getCharSequence(Notification.EXTRA_TEXT).toString()
  assertTrue(detail.contains("我的小说")&&detail.contains("已完成 2/6 章")&&detail.contains("已接收 120 字符")&&detail.contains("另有 1 项运行中"))
  assertEquals(6,notification.extras.getInt(Notification.EXTRA_PROGRESS_MAX))
  assertEquals(2,notification.extras.getInt(Notification.EXTRA_PROGRESS))
  assertFalse(notification.extras.getBoolean(Notification.EXTRA_PROGRESS_INDETERMINATE))
  assertEquals(Notification.VISIBILITY_PRIVATE,notification.visibility)
  assertEquals(status.title,notification.publicVersion.extras.getCharSequence(Notification.EXTRA_TEXT))
  assertEquals(6,notification.publicVersion.extras.getInt(Notification.EXTRA_PROGRESS_MAX))
  val open=shadowOf(notification.contentIntent).savedIntent
  assertEquals(CreationNotifications.OPEN,open.action)
  assertEquals("project",open.getStringExtra(CreationNotifications.PROJECT))
  assertEquals("primary-job",open.getStringExtra(CreationNotifications.JOB))
  val pause=shadowOf(notification.actions.single().actionIntent).savedIntent
  assertEquals(CreationNotifications.PAUSE,pause.action)
  assertEquals("primary-job",pause.getStringExtra(CreationNotifications.JOB))
  val preparing=CreationNotifications.running(context,status.copy(chapter=null,chapterTotal=0,pausing=true),0)
  assertTrue(preparing.extras.getBoolean(Notification.EXTRA_PROGRESS_INDETERMINATE))
  assertTrue(preparing.actions.isNullOrEmpty())
 }

 @Test fun backgroundResultsAreDismissibleAndDisabledChannelsStayQuiet(){
  val context=RuntimeEnvironment.getApplication()
  val manager=CreationNotifications.channel(context)
  val status=CreationStatus("result-job","project","故事","P0 创作方向")
  CreationNotifications.activityVisible=false
  CreationNotifications.publishResult(context,status,"completed")
  val result=manager.activeNotifications.single().notification
  assertEquals("P0 创作方向 · 已完成",result.extras.getCharSequence(Notification.EXTRA_TITLE))
  assertTrue(result.flags and Notification.FLAG_AUTO_CANCEL!=0)
  assertTrue(result.flags and Notification.FLAG_ONGOING_EVENT==0)
  manager.cancelAll()
  CreationNotifications.activityVisible=true
  try{CreationNotifications.publishResult(context,status,"failed");assertTrue(manager.activeNotifications.isEmpty())}
  finally{CreationNotifications.activityVisible=false}
  shadowOf(manager).setNotificationsEnabled(false)
  CreationNotifications.publishResult(context,status,"paused")
  assertTrue(manager.activeNotifications.isEmpty())
 }

 @Test fun serviceRefreshesTheSameNotificationAndStopsWhenIdle()=runBlocking<Unit>{
  val context=RuntimeEnvironment.getApplication()
  val engine=Engine.get(context)
  val progress=engine.creationProgress
  withContext(engine.dispatcher){
   progress.start(obj("id" to "job","projectId" to "project","kind" to "preparation","task" to obj("phase" to "P1")),"作品")
  }
  val controller=Robolectric.buildService(EngineService::class.java).create()
  val service=controller.get()
  try{
   service.onStartCommand(Intent(context,EngineService::class.java),0,1)
   val shadow=shadowOf(service)
   assertEquals(CreationNotifications.RUNNING_ID,shadow.lastForegroundNotificationId)
   assertEquals("P1 全书主线 · 正在准备",shadow.lastForegroundNotification.extras.getCharSequence(Notification.EXTRA_TITLE))
   withContext(engine.dispatcher){progress.stage("job","正在改进 · 第 1 轮")}
   shadowOf(Looper.getMainLooper()).idle()
   val current=CreationNotifications.channel(context).activeNotifications.single{it.id==CreationNotifications.RUNNING_ID}
   assertEquals("P1 全书主线 · 正在改进 · 第 1 轮",current.notification.extras.getCharSequence(Notification.EXTRA_TITLE))
   withContext(engine.dispatcher){progress.finish("job")}
   shadowOf(Looper.getMainLooper()).idle()
   assertEquals(1,shadow.stopSelfResultId)
  }finally{controller.destroy();engine.closeForTest()}
 }
}

