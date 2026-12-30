package com.dragonnovel.android

import android.content.Context
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk=[34])
class StartupRecoveryTest {
 private lateinit var context:Context

 @Before fun openDatabase(){
  context=RuntimeEnvironment.getApplication()
  context.deleteDatabase("dragon-mobile.sqlite")
 }

 @Test fun unavailableWebViewShowsNativeRecovery(){
  val controller=Robolectric.buildActivity(MainActivity::class.java)
  try{
   val activity=controller.setup().get()
   assertFalse(activity.isFinishing)
   assertNotNull(activity.findViewById<android.view.View>(R.id.startup_error))
   assertTrue(activity.findViewById<android.view.View>(R.id.retry_startup).isEnabled)
  }finally{
   controller.pause().stop().destroy()
   runBlocking { Engine.get(context).closeForTest() }
  }
 }

 @Test fun opensShelfWithLargeExistingProject()=runBlocking<Unit>{
  val text="龙🐉".repeat(480000)
  ProjectRepository(context).use{repo->
   repo.saveProject(obj("id" to "large","title" to "大作品","worldbooks" to JSONArray().put(obj("rawText" to text))))
   assertEquals(text,repo.project("large").array("worldbooks").getJSONObject(0).getString("rawText"))
  }
  val engine=Engine.get(context)
  try{
   val result=engine.call(obj("bridgeVersion" to 1,"requestId" to uuid(),"method" to "library.list"))
   assertEquals("大作品",result.array("works").getJSONObject(0).getString("title"))
  }finally{engine.closeForTest()}
 }

 @Test fun upgradeKeepsAuditAndRecoversStreamOutput(){
  ProjectRepository(context).use{repo->
   repo.saveProject(obj("id" to "work"))
   repo.saveJob(obj("id" to "job","projectId" to "work","state" to "running","output" to "旧片段"))
   repo.saveRequest("job",obj("id" to "request","output" to "旧请求片段"))
   repo.writableDatabase.execSQL("DROP TABLE stream_outputs")
   removeReadViews(repo)
   repo.writableDatabase.version=4
  }
  ProjectRepository(context).use{repo->
   assertEquals("旧片段",repo.jobDetails("job").getString("output"))
   repo.saveStreamOutput("job","新片段 🐉","request")
   assertEquals("新片段 🐉",repo.request("request","job").getString("output"))
  }
  ProjectRepository(context).use{repo->
   repo.recover()
   val job=repo.jobDetails("job")
   assertEquals("interrupted",job.getString("state"))
   assertEquals("新片段 🐉",job.getString("output"))
   assertEquals("新片段 🐉",repo.requestRecords("job").single().getString("output"))
   repo.saveRequest("job",obj("id" to "request","output" to "完整请求"))
   assertEquals("完整请求",repo.request("request","job").getString("output"))
  }
 }

 @Test fun existingWorkIndexesLargeResourcesAndChaptersOnce(){
  val text="龙🐉".repeat(480000)
  ProjectRepository(context).use{repo->
   repo.saveProject(obj("id" to "archive","title" to "旧版作品","version" to "v1","cards" to JSONArray(),
    "worldbooks" to JSONArray().put(obj("rawText" to text))))
   repo.saveChapter("archive",obj("id" to "chapter","volume" to "volume-01","number" to 1,
    "text" to text,"version" to "draft","adopted" to false,"formal" to obj("id" to "chapter","volume" to "volume-01",
     "number" to 1,"text" to "正式正文","version" to "first","adopted" to true)))
   removeReadViews(repo)
   repo.writableDatabase.version=5
  }
  ProjectRepository(context).use{repo->
   assertEquals("旧版作品",repo.shelf().single().getString("title"))
   assertFalse(repo.projectCore("archive").has("worldbooks"))
   assertEquals(960000,repo.chapterSummaries("archive").single().getInt("characters"))
   assertEquals("first",repo.formalViews("archive").single().getString("version"))
   assertEquals("正式正文",repo.formalChapters("archive").single().getString("text"))
   assertTrue(repo.chapter("archive","volume-01",1).getString("text")==text)
   val t=System.nanoTime()
   repeat(3){repo.project("archive");repo.chapters("archive")}
   val full=(System.nanoTime()-t)/1_000_000
   val u=System.nanoTime()
   repeat(3){repo.shelf();repo.projectCore("archive");repo.chapterSummaries("archive")}
   val indexed=(System.nanoTime()-u)/1_000_000
   println("Three warm reads of project/chapter data: full="+full+" ms, indexed="+indexed+" ms")
   repo.saveProject(repo.project("archive").put("title","新名称"))
   assertEquals("新名称",repo.shelf().single().getString("title"))
   repo.removeChapters("archive","volume-01",1,1)
   assertTrue(repo.chapterSummaries("archive").isEmpty())
   repo.removeProject("archive")
   assertTrue(repo.shelf().isEmpty())
  }
 }

 @Test fun recoveryDoesNotReadHistoricalRequestContent(){
  ProjectRepository(context).use{repo->
   repo.saveProject(obj("id" to "work"))
   val job=obj("id" to "job","projectId" to "work","state" to "running","output" to "已写正文",
    "compiled" to obj("wire" to obj("messages" to JSONArray().put(obj("role" to "user","content" to "请求原文")))))
   repo.saveJob(job)
   repo.beginCommand("command","signature")
   repo.writableDatabase.execSQL("DELETE FROM wire_messages")

   repo.recover()

   val restored=repo.jobDetails("job")
   assertEquals("interrupted",restored.getString("state"))
   assertEquals("已写正文",restored.getString("output"))
   assertEquals("interrupted",repo.command("command")?.getString("status"))
  }
 }
}
