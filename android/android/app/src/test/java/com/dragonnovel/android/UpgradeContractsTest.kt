package com.dragonnovel.android

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk=[34])
class UpgradeContractsTest {
 @Test fun `message comparison tracks the first changed role and Unicode prefix`() {
  fun record(last:String,limit:Int)=obj("compiled" to obj("routeKey" to "route","wire" to obj("model" to "m","max_tokens" to limit,"metadata" to obj("local" to true),"messages" to JSONArray().put(obj("role" to "system","content" to "fixed")).put(obj("role" to "user","content" to last)))))
  val a=record("🐉新稿",128);val b=record("🐉旧稿",256)
  val diff=PromptAuditPage.compare(a,b)
  assertEquals(1,diff.getInt("sameMessages"));assertEquals(1,diff.getInt("firstChangedIndex"));assertEquals(1,diff.getInt("commonPrefixCharacters"));assertEquals("user",diff.getString("role"));assertTrue(diff.getBoolean("parametersChanged"))
  assertFalse(PromptAuditPage.body(a).has("metadata"));assertTrue(PromptAuditPage.body(a).getBoolean("stream"))
  val text=obj("compiled" to obj("wire" to obj("prompt" to "exact","messages" to JSONArray().put(obj("role" to "user","content" to "internal")))))
  assertFalse(PromptAuditPage.body(text).has("messages"));assertEquals("exact",PromptAuditPage.read(text,obj("section" to "prompt")).getString("text"))
 }

 @Test fun `database upgrades inline requests and deduplicates new messages per work`() {
  val context=org.robolectric.RuntimeEnvironment.getApplication()
  context.deleteDatabase("dragon-mobile.sqlite")
  val wire=obj("messages" to JSONArray().put(obj("role" to "system","content" to "same")))
  fun job(id:String)=obj("id" to id,"projectId" to "p","compiled" to obj("wire" to wire))
  ProjectRepository(context).use{repo->
   repo.saveProject(obj("id" to "p"))
   repo.writableDatabase.execSQL("INSERT INTO jobs(id,project_id,payload,summary) VALUES(?,?,?,?)",arrayOf("old","p",job("old").toString(),"{}"))
   repo.writableDatabase.execSQL("DROP TABLE wire_messages")
   repo.writableDatabase.execSQL("DROP TABLE stream_outputs")
   removeReadViews(repo)
   repo.writableDatabase.version=3
  }
  ProjectRepository(context).use{repo->
   assertEquals(wire.toString(),repo.job("old").getJSONObject("compiled").getJSONObject("wire").toString())
   repo.saveJob(job("new"));repo.saveRequest("new",job("attempt"))
   assertEquals(wire.toString(),repo.request("attempt","new").getJSONObject("compiled").getJSONObject("wire").toString())
   assertEquals(1,repo.readableDatabase.rawQuery("SELECT count(*) FROM wire_messages",null).use{it.moveToFirst();it.getInt(0)})
   assertThrows(AppFailure::class.java){repo.request("attempt","old")}
   repo.removeProject("p");assertEquals(0,repo.readableDatabase.rawQuery("SELECT count(*) FROM wire_messages",null).use{it.moveToFirst();it.getInt(0)})
  }
 }
 @Test fun `audit page does not split an astral character or project unknown usage as zero`() {
  val source="字".repeat(8191)+"🐉"+"尾"
  val record=obj("compiled" to obj("wire" to obj("messages" to JSONArray().put(obj("content" to source,"role" to "user")))))
  val query=obj("section" to "message","message" to 0)
  val first=PromptAuditPage.read(record,query)
  assertEquals(8191,first.getInt("nextOffset"))
  val second=PromptAuditPage.read(record,query.put("offset",first.getInt("nextOffset")))
  assertEquals(source,first.getString("text")+second.getString("text"));assertTrue(second.isNull("nextOffset"))
  assertTrue(PromptAuditPage.read(record,JSONObject()).isNull("usage"))
 }

 @Test fun `audit directory exposes metadata and keeps original text separate from sources`() {
  val block=obj("id" to "task","label" to "当前生成任务","applicable" to true,"content" to "生成新的方向卡",
   "sourceIds" to JSONArray(listOf("source-1")),"sourceVersions" to obj("source-1" to "v2"),
   "exclusionReasons" to JSONArray().put(obj("id" to "source-2","reason" to "not-yet-effective","number" to 3)))
  val record=obj("task" to obj("kind" to "preparation","phase" to "P0"),"compiled" to obj(
   "unified" to obj("blocks" to JSONArray().put(block)),
   "wire" to obj("model" to "model","messages" to JSONArray().put(obj("role" to "system","content" to "指令")).put(obj("role" to "user","content" to "生成")))))
  val summary=PromptAuditPage.read(record,JSONObject())
  val listing=summary.array("blocks").getJSONObject(0)
  assertFalse(listing.has("content"));assertEquals(1,listing.getInt("sourceCount"));assertTrue(listing.getBoolean("applicable"))
  assertEquals("P0",summary.getJSONObject("task").getString("phase"))
  assertEquals(listOf("system","user"),summary.array("messages").objects().map{it.getString("role")})
  assertFalse(summary.array("messages").getJSONObject(1).has("content"))
  fun read(section:String)=PromptAuditPage.content(record,obj("section" to section,"blockId" to "task")).text
  assertEquals("生成新的方向卡",read("block-text"))
  assertEquals("source-1\n版本 v2",read("block-sources"))
  assertEquals("尚未到生效章节\nsource-2\n第 3 章",read("block-exclusions"))
 }

 @Test fun `live draft lookup requires the active job volume and chapter`() {
  val events=mutableListOf<JSONObject>();val progress=LiveProse{events.add(it)}
  val job=obj("projectId" to "work","id" to "current")
  val task=obj("volume" to "volume-02","number" to 3)
  progress.update(job,task,"generating","新稿")
  progress.update(job,task,"generating","新稿")
  assertEquals(1,events.size)
  val query=obj("projectId" to "work","jobId" to "current","volume" to "volume-02","number" to 3)
  assertEquals("新稿",progress.read(query).getJSONObject("progress").getString("text"))
  progress.update(job,task,"generating","新稿🐉追加")
  val append=events.last().getJSONObject("data")
  assertEquals(events.first().getJSONObject("data").getLong("sequence"),append.getLong("previousSequence"))
  assertEquals("🐉追加",append.getString("append"))
  assertFalse(append.has("text"))
  assertEquals("新稿🐉追加",progress.read(query).getJSONObject("progress").getString("text"))
  progress.update(job,task,"generating","重新生成")
  assertEquals("重新生成",events.last().getJSONObject("data").getString("text"))
  assertTrue(progress.read(query.copy().put("jobId","old")).isNull("progress"))
  assertTrue(progress.read(query.copy().put("number",4)).isNull("progress"))
  progress.update(job,task,"adopted","");assertEquals("adopted",progress.read(query).getJSONObject("progress").getString("stage"))
 }
}
