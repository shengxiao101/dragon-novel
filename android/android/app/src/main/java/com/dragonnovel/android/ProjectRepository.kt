package com.dragonnovel.android

import android.content.Context
import android.content.ContentValues
import android.database.sqlite.SQLiteBlobTooBigException
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import org.json.JSONArray
import org.json.JSONObject

/** All access is owned by Engine's single dispatcher. No database work on the UI thread. */
class ProjectRepository(context:Context):SQLiteOpenHelper(context,"dragon-mobile.sqlite",null,6){
 internal var projectChanges=0L
  private set
 internal var chapterChanges=0L
  private set
 internal var formalChanges=0L
  private set
 internal fun inTransaction()=readableDatabase.inTransaction()
 override fun onConfigure(db:SQLiteDatabase){db.setForeignKeyConstraintsEnabled(true)}
 override fun onCreate(db:SQLiteDatabase){
  db.execSQL("CREATE TABLE projects(id TEXT PRIMARY KEY,payload TEXT NOT NULL)")
  db.execSQL("CREATE TABLE chapters(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,volume TEXT NOT NULL,number INTEGER NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(project_id,volume,number))")
  db.execSQL("CREATE TABLE jobs(id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,payload TEXT NOT NULL,summary TEXT NOT NULL)")
  db.execSQL("CREATE TABLE commands(id TEXT PRIMARY KEY,signature TEXT NOT NULL,status TEXT NOT NULL,receipt TEXT)")
  db.execSQL("CREATE TABLE events(sequence INTEGER PRIMARY KEY AUTOINCREMENT,project_id TEXT NOT NULL,type TEXT NOT NULL,payload TEXT NOT NULL)")
  db.execSQL("CREATE TABLE settings(id TEXT PRIMARY KEY,payload TEXT NOT NULL)")
  db.execSQL("CREATE TABLE requests(id TEXT PRIMARY KEY,job_id TEXT NOT NULL,payload TEXT NOT NULL)")
  db.execSQL("CREATE INDEX requests_job ON requests(job_id)")
  createMessageTable(db)
  createStreamTable(db)
  createViewTables(db)
 }
 private fun createViewTables(db:SQLiteDatabase){
  db.execSQL("CREATE TABLE project_views(id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,shelf TEXT NOT NULL,core TEXT NOT NULL)")
  db.execSQL("CREATE TABLE chapter_views(project_id TEXT NOT NULL,volume TEXT NOT NULL,number INTEGER NOT NULL,summary TEXT NOT NULL,formal TEXT NOT NULL,PRIMARY KEY(project_id,volume,number),FOREIGN KEY(project_id,volume,number) REFERENCES chapters(project_id,volume,number) ON DELETE CASCADE)")
  db.execSQL("CREATE INDEX events_project_sequence ON events(project_id,sequence)")
 }
 private fun createStreamTable(db:SQLiteDatabase){
  db.execSQL("CREATE TABLE stream_outputs(id TEXT PRIMARY KEY,job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,payload TEXT NOT NULL)")
 }
 private fun createMessageTable(db:SQLiteDatabase){
  db.execSQL("CREATE TABLE wire_messages(project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,hash TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(project_id,hash))")
 }
 override fun onUpgrade(db:SQLiteDatabase,old:Int,new:Int){
  requireApp(old in 1..5&&new==6,"MIGRATION_REQUIRED","资料库需要升级，原数据已保留")
  if(old==1){db.execSQL("ALTER TABLE jobs ADD COLUMN summary TEXT NOT NULL DEFAULT '{}'");val values=db.rawQuery("SELECT payload FROM jobs",null).use{c->buildList{while(c.moveToNext())add(JSONObject(c.getString(0)))}};for(j in values)db.execSQL("UPDATE jobs SET summary=? WHERE id=?",arrayOf(summary(j).toString(),j.getString("id")))}
  if(old<3){db.execSQL("CREATE TABLE requests(id TEXT PRIMARY KEY,job_id TEXT NOT NULL,payload TEXT NOT NULL)");db.execSQL("CREATE INDEX requests_job ON requests(job_id)")}
  if(old<4)createMessageTable(db)
  if(old<5)createStreamTable(db)
  createViewTables(db)
 }
 init { setWriteAheadLoggingEnabled(true) }
 fun <T> transaction(block:()->T):T {val db=writableDatabase;db.beginTransaction();try{val value=block();db.setTransactionSuccessful();return value}finally{db.endTransaction()}}
 private fun read(sql:String,args:Array<String> = emptyArray()):List<JSONObject> = readableDatabase.rawQuery(sql,args).use { c->buildList {while(c.moveToNext())add(JSONObject(c.getString(0)))}}
 private fun ids(sql:String,args:Array<String>?=null):List<String> = readableDatabase.rawQuery(sql,args).use { cursor->
  buildList{while(cursor.moveToNext())add(cursor.getString(0))}
 }
 private fun payload(table:String,id:String):JSONObject?=largeJson(table,"payload","id=?",arrayOf(id))
 private fun largeJson(table:String,column:String,where:String,args:Array<String>):JSONObject? {
  val db=readableDatabase
  try{return read("SELECT $column FROM $table WHERE $where",args).firstOrNull()}
  catch(_:SQLiteBlobTooBigException){/* Read the original bytes across multiple CursorWindows. */}
  val size=db.rawQuery("SELECT length(CAST($column AS BLOB)) FROM $table WHERE $where",args).use{
   if(it.moveToFirst())it.getInt(0)else return null
  }
  val bytes=ByteArray(size)
  val chunk=512*1024
  var offset=0
  while(offset<size){
   db.rawQuery("SELECT substr(CAST($column AS BLOB),?,?) FROM $table WHERE $where",
    arrayOf((offset+1).toString(),chunk.toString())+args).use{cursor->
    requireApp(cursor.moveToFirst(),"LOCAL_STORAGE","无法读取本地资料")
    val part=cursor.getBlob(0)
    requireApp(part.isNotEmpty()&&part.size<=size-offset,"LOCAL_STORAGE","本地资料长度不一致")
    part.copyInto(bytes,offset)
    offset+=part.size
   }
  }
  return JSONObject(bytes.toString(Charsets.UTF_8))
 }
 private fun upsert(table:String,values:Map<String,Any>,keys:List<String>){transaction{val data=ContentValues();for((k,v)in values)when(v){is Int->data.put(k,v);else->data.put(k,v.toString())};val where=keys.joinToString(" AND "){"$it=?"};val args=keys.map{values.getValue(it).toString()}.toTypedArray();if(writableDatabase.update(table,data,where,args)==0)writableDatabase.insertOrThrow(table,null,data)}}
 fun projectIds():List<String> = ids("SELECT id FROM projects ORDER BY rowid DESC")
 fun removeProject(id:String){projectChanges++;writableDatabase.execSQL("DELETE FROM requests WHERE job_id IN (SELECT id FROM jobs WHERE project_id=?)",arrayOf(id));writableDatabase.delete("projects","id=?",arrayOf(id));writableDatabase.delete("events","project_id=?",arrayOf(id));writableDatabase.delete("settings","id=?",arrayOf("preview:$id"))}
 fun removeChapters(project:String,volume:String,start:Int,end:Int){
  if(writableDatabase.delete("chapters","project_id=? AND volume=? AND number BETWEEN ? AND ?",arrayOf(project,volume,start.toString(),end.toString()))>0){
   chapterChanges++;formalChanges++
  }
 }
 fun project(id:String):JSONObject = payload("projects",id) ?: throw AppFailure("NOT_FOUND","作品不存在")
 internal fun projectCore(id:String):JSONObject=largeJson("project_views","core","id=?",arrayOf(id)) ?: project(id).let{
  val core=withoutResources(it)
  storeProjectView(it,core)
  core
 }
 internal fun shelf():List<JSONObject> {
  val rows=try{readableDatabase.rawQuery("SELECT p.id,v.shelf FROM projects p LEFT JOIN project_views v ON p.id=v.id ORDER BY p.rowid DESC",null).use{cursor->
   buildList<Pair<String,String?>>{while(cursor.moveToNext())add(cursor.getString(0) to cursor.getString(1))}
  }}catch(_:SQLiteBlobTooBigException){return projectIds().map{id->
   largeJson("project_views","shelf","id=?",arrayOf(id)) ?: project(id).let{storeProjectView(it,withoutResources(it))}
  }}
  return rows.map{(id,shelf)->if(shelf!=null)JSONObject(shelf) else project(id).let{storeProjectView(it,withoutResources(it))}}
 }
 internal fun withoutResources(value:JSONObject)=value.selectExcept("presets","worldbooks","sources","portraits")
 private fun storeProjectView(value:JSONObject,core:JSONObject):JSONObject{
  val id=value.getString("id")
  val shelf=obj("id" to id,"title" to value.optString("title"),"idea" to value.optString("idea"),
   "genre" to value.optString("genre","未分类"),"updatedAt" to value.optString("updatedAt"),"volumeCount" to value.array("volumes").length())
  upsert("project_views",mapOf("id" to id,"shelf" to shelf.toString(),"core" to core.toString()),listOf("id"))
  return shelf
 }
 fun saveProject(value:JSONObject){transaction{
  upsert("projects",mapOf("id" to value.getString("id"),"payload" to value.toString()),listOf("id"))
  storeProjectView(value,withoutResources(value))
  projectChanges++
 }}
 private fun chapterRow(project:String,volume:String,number:Int)=largeJson("chapters","payload","project_id=? AND volume=? AND number=?",arrayOf(project,volume,number.toString()))
 fun chapter(project:String,volume:String,number:Int):JSONObject = chapterRow(project,volume,number)
  ?: obj("id" to "$volume-chapter-"+number.toString().padStart(4,'0'),"volume" to volume,"number" to number,"text" to "","version" to null,"adopted" to false)
 private fun chapterKeys(sql:String,args:Array<String>):List<Pair<String,Int>> = readableDatabase.rawQuery(sql,args).use{cursor->
  buildList{while(cursor.moveToNext())add(cursor.getString(0) to cursor.getInt(1))}
 }
 fun chapters(project:String):List<JSONObject> =
  readChapters(arrayOf(project),"FROM chapters c WHERE c.project_id=?")
 private fun readChapters(args:Array<String>,from:String):List<JSONObject> {
  val tail="$from ORDER BY c.volume,c.number"
  return try{read("SELECT payload $tail",args)}
   catch(_:SQLiteBlobTooBigException){chapterKeys("SELECT c.volume,c.number $tail",args)
    .mapNotNull{(volume,number)->chapterRow(args[0],volume,number)}}
 }
 internal fun chapterSummary(chapter:JSONObject):JSONObject {
  val text=chapter.optString("text")
  return obj("id" to chapter.getString("id"),"volume" to chapter.getString("volume"),"number" to chapter.getInt("number"),
   "version" to chapter.opt("version"),"adopted" to chapter.optBoolean("adopted"),"characters" to text.codePointCount(0,text.length))
 }
 private fun formalView(chapter:JSONObject):JSONObject?{
  val formal=if(chapter.optBoolean("adopted"))chapter else chapter.optJSONObject("formal") ?: return null
  return obj("id" to formal.optString("id"),"volume" to formal.optString("volume"),"number" to formal.optInt("number"),"version" to formal.opt("version"),"adopted" to formal.optBoolean("adopted"),
   "needsReview" to formal.optBoolean("needsReview"),"sourceMissing" to formal.optBoolean("sourceMissing"))
 }
 private fun storeChapterView(project:String,value:JSONObject){
  upsert("chapter_views",mapOf("project_id" to project,"volume" to value.getString("volume"),"number" to value.getInt("number"),
   "summary" to chapterSummary(value).toString(),"formal" to (formalView(value)?.toString() ?: "")),listOf("project_id","volume","number"))
 }
 private fun ensureChapterViews(project:String){
  val missing=chapterKeys("SELECT c.volume,c.number FROM chapters c LEFT JOIN chapter_views v ON v.project_id=c.project_id AND v.volume=c.volume AND v.number=c.number WHERE c.project_id=? AND v.project_id IS NULL",arrayOf(project))
  if(missing.isNotEmpty())transaction{for((volume,number) in missing)chapterRow(project,volume,number)?.let{storeChapterView(project,it)}}
 }
 internal fun rangeSummaries(project:String,volume:String,range:IntRange):List<JSONObject>{
  ensureChapterViews(project)
  return read("SELECT summary FROM chapter_views WHERE project_id=? AND volume=? AND number BETWEEN ? AND ? ORDER BY number",arrayOf(project,volume,range.first.toString(),range.last.toString()))
 }
 internal fun forEachChapter(project:String,volume:String,range:IntRange,visit:(JSONObject)->Unit){
  val keys=chapterKeys("SELECT volume,number FROM chapters WHERE project_id=? AND volume=? AND number BETWEEN ? AND ? ORDER BY number",arrayOf(project,volume,range.first.toString(),range.last.toString()))
  for((_,number) in keys)chapterRow(project,volume,number)?.let(visit)
 }
 internal fun chapterSummaries(project:String):List<JSONObject>{
  ensureChapterViews(project)
  return read("SELECT summary FROM chapter_views WHERE project_id=? ORDER BY volume,number",arrayOf(project))
 }
 internal fun formalViews(project:String):List<JSONObject>{
  ensureChapterViews(project)
  return read("SELECT formal FROM chapter_views WHERE project_id=? AND formal<>'' ORDER BY volume,number",arrayOf(project))
 }
 internal data class FormalRow(val volume:String,val number:Int,val stored:String,val summary:JSONObject)
 internal fun workflowChapters(project:String):List<FormalRow>{
  ensureChapterViews(project)
  return readableDatabase.rawQuery("SELECT volume,number,formal FROM chapter_views WHERE project_id=? AND formal<>'' ORDER BY volume,number",arrayOf(project)).use{cursor->
   buildList{while(cursor.moveToNext()){
    val stored=cursor.getString(2)
    add(FormalRow(cursor.getString(0),cursor.getInt(1),stored,JSONObject(stored)))
   }}
  }
 }
 internal fun cacheChapterRefusals(project:String,rows:List<FormalRow>){transaction{
  val update=writableDatabase.compileStatement("UPDATE chapter_views SET formal=? WHERE project_id=? AND volume=? AND number=? AND formal=?")
  update.use{for(row in rows){
   it.bindString(1,row.summary.toString());it.bindString(2,project);it.bindString(3,row.volume)
   it.bindLong(4,row.number.toLong());it.bindString(5,row.stored);it.executeUpdateDelete()
  }}
 }}
 internal fun formalChapters(project:String):List<JSONObject>{
  ensureChapterViews(project)
  return readChapters(arrayOf(project),"FROM chapter_views v JOIN chapters c USING(project_id,volume,number) WHERE v.project_id=? AND v.formal<>''")
   .mapNotNull{if(it.optBoolean("adopted"))it else it.optJSONObject("formal")}
 }
 internal fun formalUnit(project:String,volume:String,unit:Int)=formalRange(project,volume,(unit-1)*15+1,unit*15)
 internal fun formalRange(project:String,volume:String,first:Int,last:Int):List<JSONObject>{
  ensureChapterViews(project)
  val args=arrayOf(project,volume,first.toString(),last.toString())
  return readChapters(args,"FROM chapter_views v JOIN chapters c USING(project_id,volume,number) WHERE v.project_id=? AND v.volume=? AND v.number BETWEEN ? AND ? AND v.formal<>''")
   .mapNotNull{if(it.optBoolean("adopted"))it else it.optJSONObject("formal")}
 }
 fun saveChapter(project:String,value:JSONObject,formalChanged:Boolean=true){transaction{
  val volume=value.getString("volume")
  val number=value.getInt("number")
  upsert("chapters",mapOf("project_id" to project,"volume" to volume,"number" to number,"payload" to value.toString()),listOf("project_id","volume","number"))
  val updated=if(formalChanged)0 else writableDatabase.update("chapter_views",
   ContentValues().apply{put("summary",chapterSummary(value).toString())},
   "project_id=? AND volume=? AND number=?",arrayOf(project,volume,number.toString()))
  if(updated==0)storeChapterView(project,value)
  chapterChanges++
  if(formalChanged)formalChanges++
 }}
 internal fun workspaceRevision(project:String):Long = readableDatabase.rawQuery(
  "SELECT sequence FROM events WHERE project_id=? AND type IN ('workspace','chapter','library','reconnect') ORDER BY sequence DESC LIMIT 1",arrayOf(project)
 ).use{if(it.moveToFirst())it.getLong(0)else 0L}
 private val compacted=mutableSetOf<String>()
 fun jobs(project:String):List<JSONObject> {
  val args=arrayOf(project)
  // Older builds copied imported sources into each list item. Compact once on access.
  if(project in compacted)return read("SELECT summary FROM jobs WHERE project_id=? ORDER BY rowid DESC",args)
  val large=ids("SELECT id FROM jobs WHERE project_id=? AND length(summary)>4096",args)
  if(large.isNotEmpty())transaction{for(id in large){
   val reduced=summary(largeJson("jobs","summary","id=?",arrayOf(id)) ?: continue).toString()
   writableDatabase.execSQL("UPDATE jobs SET summary=? WHERE id=?",arrayOf(reduced,id))
  }}
  if(!inTransaction())compacted.add(project)
  return read("SELECT summary FROM jobs WHERE project_id=? ORDER BY rowid DESC",args)
 }
 internal fun hasRunningJob(project:String):Boolean =
  readableDatabase.rawQuery("SELECT summary FROM jobs WHERE project_id=? AND instr(summary, ?) > 0",arrayOf(project,"\"running\"")).use{cursor->
   while(cursor.moveToNext())if(JSONObject(cursor.getString(0)).optString("state")=="running")return@use true
   false
  }
 private fun jobValue(id:String):JSONObject = payload("jobs",id)?.let{withStreamOutput(id,it)}
  ?: throw AppFailure("NOT_FOUND","任务不存在")
 private fun withStreamOutput(id:String,value:JSONObject):JSONObject {
  payload("stream_outputs",id)?.let{value.put("output",it.getString("output"))}
  return value
 }
 internal fun saveStreamOutput(jobId:String,text:String,requestId:String?=null,includeJob:Boolean=true){transaction{
  val fragment=obj("output" to text).toString()
  fun save(id:String){
   writableDatabase.execSQL("INSERT OR REPLACE INTO stream_outputs(id,job_id,payload) VALUES(?,?,?)",arrayOf(id,jobId,fragment))
  }
  if(includeJob)save(jobId)
  if(requestId!=null)save(requestId)
 }}
 fun job(id:String):JSONObject = jobValue(id).let{restoreWire(it.getString("projectId"),it)}
 fun jobDetails(id:String):JSONObject = jobValue(id).apply{
  val calls=array("requests").objects()
  if(calls.isNotEmpty())put("requestUsage",JSONArray(calls.map{it.optJSONObject("usage") ?: JSONObject.NULL}))
  for(key in listOf("compiled","requests","originalInput","frozen","responseText"))remove(key)
  if(has("candidates")&&optString("state")=="completed"){
   remove("output");remove("editedOutput")
  }
 }
 private fun summary(value:JSONObject):JSONObject {
  val out=JSONObject()
  for(key in listOf("id","projectId","state","kind","phase","volume","createdAt","completedAt","reason","code","adopted","attempt","checkOnly","preparationReview","candidatesVersion","candidatesDiscarded","executionStage"))
   if(value.has(key))out.put(key,value.get(key))
  // Keep source cards, character evidence, rewrite text and instructions in job details.
  value.optJSONObject("task")?.let{task->
   val brief=JSONObject()
   for(key in listOf("kind","phase","volume","number","unit","count","cardId","mode","sourceId","targetLength"))
    if(task.has(key))brief.put(key,task.get(key))
   out.put("task",brief)
  }
  return out
 }
 fun saveJob(value:JSONObject){transaction{
  val id=value.getString("id");val project=value.getString("projectId")
  upsert("jobs",mapOf("id" to id,"project_id" to project,"payload" to storeWire(project,value).toString(),"summary" to summary(value).toString()),listOf("id"))
  writableDatabase.delete("stream_outputs","id=?",arrayOf(id))
 }}
 fun saveRequest(jobId:String,value:JSONObject){transaction{
  val id=value.getString("id");val project=jobProject(jobId)
  upsert("requests",mapOf("id" to id,"job_id" to jobId,"payload" to storeWire(project,value).put("jobId",jobId).toString()),listOf("id"))
  writableDatabase.delete("stream_outputs","id=?",arrayOf(id))
 }}
 private fun jobProject(id:String):String=readableDatabase.rawQuery("SELECT project_id FROM jobs WHERE id=?",arrayOf(id)).use{if(it.moveToFirst())it.getString(0)else throw AppFailure("NOT_FOUND","任务不存在")}
 fun request(id:String,jobId:String):JSONObject {
  val value=payload("requests",id)
  requireApp(value?.optString("jobId")==jobId,"AUDIT_UNAVAILABLE","请求原文未保存")
  return restoreWire(jobProject(jobId),withStreamOutput(id,checkNotNull(value)))
 }
 fun requestRecords(jobId:String):List<JSONObject> {
  val project=jobProject(jobId)
  return ids("SELECT id FROM requests WHERE job_id=? ORDER BY rowid",arrayOf(jobId)).mapNotNull{id->
   payload("requests",id)?.let{restoreWire(project,withStreamOutput(id,it))}
  }
 }
 private fun storeWire(project:String,value:JSONObject):JSONObject {
  val sourceCompiled=value.optJSONObject("compiled") ?: return value.selectExcept()
  val sourceWire=sourceCompiled.optJSONObject("wire") ?: return value.selectExcept()
  val messages=sourceWire.optJSONArray("messages") ?: return value.selectExcept()
  val wire=sourceWire.selectExcept("messages").put("messages",JSONArray())
  val compiled=sourceCompiled.selectExcept("wire").put("wire",wire)
  val result=value.selectExcept("compiled").put("compiled",compiled)
  val ids=JSONArray()
  for(message in messages.objects()){
   val payload=message.toString();val hash=sha(payload);ids.put(hash)
   writableDatabase.execSQL("INSERT OR IGNORE INTO wire_messages(project_id,hash,payload) VALUES(?,?,?)",arrayOf(project,hash,payload))
  }
  wire.put("messages",JSONArray());compiled.put("wireMessageIds",ids)
  return result
 }
 private fun restoreWire(project:String,value:JSONObject):JSONObject {
  val compiled=value.optJSONObject("compiled") ?: return value
  val ids=compiled.optJSONArray("wireMessageIds") ?: return value
  val messages=JSONArray();val cache=mutableMapOf<String,JSONObject>()
  for(i in 0 until ids.length()){
   val hash=ids.getString(i)
   val message=cache.getOrPut(hash){read("SELECT payload FROM wire_messages WHERE project_id=? AND hash=?",arrayOf(project,hash)).firstOrNull() ?: throw AppFailure("AUDIT_UNAVAILABLE","请求消息原文缺失")}
   messages.put(message)
  }
  compiled.getJSONObject("wire").put("messages",messages);compiled.remove("wireMessageIds")
  return value
 }
 fun setting(id:String):JSONObject = payload("settings",id) ?: JSONObject()
 fun saveSetting(id:String,value:JSONObject){upsert("settings",mapOf("id" to id,"payload" to value.toString()),listOf("id"))}
 fun command(id:String):JSONObject? = readableDatabase.rawQuery("SELECT signature,status,receipt FROM commands WHERE id=?",arrayOf(id)).use { if(!it.moveToFirst())null else obj("signature" to it.getString(0),"status" to it.getString(1),"receipt" to if(it.isNull(2))null else JSONObject(it.getString(2))) }
 fun beginCommand(id:String,signature:String){writableDatabase.execSQL("INSERT INTO commands(id,signature,status) VALUES(?,?,'pending')",arrayOf(id,signature))}
 fun finishCommand(id:String,value:JSONObject){writableDatabase.execSQL("UPDATE commands SET status='completed',receipt=? WHERE id=?",arrayOf(value.toString(),id))}
 fun event(project:String,type:String,data:JSONObject):JSONObject {val db=writableDatabase;db.execSQL("INSERT INTO events(project_id,type,payload) VALUES(?,?,?)",arrayOf(project,type,data.toString()));val sequence=db.rawQuery("SELECT last_insert_rowid()",null).use{it.moveToFirst();it.getLong(0)};return obj("sequence" to sequence,"projectId" to project,"type" to type,"data" to data)}
 fun events(after:Long):JSONArray = readableDatabase.rawQuery("SELECT sequence,project_id,type,payload FROM events WHERE sequence>? ORDER BY sequence LIMIT 200",arrayOf(after.toString())).use{c->JSONArray().apply{while(c.moveToNext())put(obj("sequence" to c.getLong(0),"projectId" to c.getString(1),"type" to c.getString(2),"data" to JSONObject(c.getString(3))))}}
 fun recover(){transaction{
  // Summaries identify interrupted jobs. Their original prompts are only needed if the author opens them.
  for(id in ids("""SELECT id FROM jobs WHERE instr(summary, '"running"') > 0""")){
   val job=jobValue(id)
   if(job.optString("state")!="running")continue
   job.put("state","interrupted").put("reason","应用中断，已保留片段；恢复会重新发送未完成请求")
   job.optJSONObject("preparationReview")?.takeIf{it.optString("state") in listOf("checking","repairing","retrying")}?.put("state","interrupted")
   writableDatabase.execSQL("UPDATE jobs SET payload=?,summary=? WHERE id=?",
    arrayOf(job.toString(),summary(job).toString(),id))
  }
  writableDatabase.execSQL("UPDATE commands SET status='interrupted' WHERE status='pending'")
 }}
}
