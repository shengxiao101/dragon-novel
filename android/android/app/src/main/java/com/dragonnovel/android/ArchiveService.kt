package com.dragonnovel.android

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import android.database.sqlite.SQLiteDatabase
import android.util.JsonWriter
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipOutputStream

/** ZIP bytes stay in native streams; the JS adapter only handles the textual domain format. */
internal class ArchiveService(private val e:Engine){
 suspend fun dispatch(method:String,i:JSONObject):JSONObject=if(method=="archive.export")export(i)else restore(i)
 private fun digest(file:File):String {val hash=MessageDigest.getInstance("SHA-256");file.inputStream().buffered().use{stream->val bytes=ByteArray(128*1024);while(true){val n=stream.read(bytes);if(n<0)break;hash.update(bytes,0,n)}};return hash.digest().joinToString(""){"%02x".format(it)}}
 private fun child(root:File,path:String):File {requireApp(path.isNotBlank()&&!path.startsWith('/')&&!path.startsWith('\\')&&!Regex("^[A-Za-z]:").containsMatchIn(path)&&path.split('/','\\').none{it.isEmpty()||it==".."||it=="."},"ARCHIVE_PATH","备份中有不安全的路径");val file=File(root,path.replace('\\','/')).canonicalFile;requireApp(file.path.startsWith(root.canonicalPath+File.separator),"ARCHIVE_PATH","备份路径越界");return file}
 private fun writeJson(file:File,value:JSONObject){
  fun write(out:JsonWriter,element:Any?){
   when(element){
    null,JSONObject.NULL->out.nullValue()
    is JSONObject->{out.beginObject();for(key in element.keys()){out.name(key);write(out,element.get(key))};out.endObject()}
    is JSONArray->{out.beginArray();for(index in 0 until element.length())write(out,element.get(index));out.endArray()}
    is Boolean->out.value(element)
    is Number->out.value(element)
    else->out.value(element.toString())
   }
  }
  JsonWriter(file.bufferedWriter(Charsets.UTF_8)).use{write(it,value)}
 }
 private fun exportWorldbooks(root:File,books:List<JSONObject>,hashes:JSONObject){
  for(book in books)for(item in book.array("history").objects()+book){
   val directory=".novel-workshop/worldbooks/"+book.getString("bookId")
   val token="r"+item.optInt("revision",1).toString().padStart(3,'0')
   val rawPath=token+".raw.txt"
   val normalizedPath=token+".json"
   val record=item.selectExcept("rawText","rawOriginal","history").put("rawFile",rawPath).put("normalizedFile",normalizedPath)
   if(!record.has("entryIndex")){
    val index=JSONObject()
    for(entry in record.array("entries").objects())entry.optJSONObject("_plugin")?.nullString("key")?.let{index.put(it,entry)}
    record.put("entryIndex",index)
   }
   val raw=child(root,directory+"/"+rawPath)
   raw.parentFile!!.mkdirs()
   val text=item.nullString("rawText") ?: item.nullString("rawOriginal") ?: "{}"
   raw.bufferedWriter(Charsets.UTF_8).use{writer->
    for(offset in text.indices step (64*1024))writer.write(text,offset,minOf(64*1024,text.length-offset))
   }
   val normalized=child(root,directory+"/"+normalizedPath)
   writeJson(normalized,record)
   hashes.put(directory+"/"+rawPath,digest(raw)).put(directory+"/"+normalizedPath,digest(normalized))
  }
 }
 private suspend fun export(i:JSONObject):JSONObject {
  val p=e.presets.attach(e.projectWithImports(i.getString("projectId")),export=true);e.assertIdle(p.getString("id"));val id=uuid();val root=File(e.context.cacheDir,"archive-work/$id").apply{mkdirs()}
  try{
   val books=p.array("worldbooks").objects()
   val projection=p.selectExcept("worldbooks").put("worldbooks",JSONArray(books.map{obj("bookId" to it.getString("bookId"),"bound" to it.optBoolean("bound"))}))
   val chapters=JSONArray(e.repo.chapters(p.getString("id")))
   val files=e.compiler.invoke(obj("operation" to "archive-files","project" to projection,"chapters" to chapters)).getJSONObject("files")
   val desktopHashes=JSONObject()
   withContext(Dispatchers.IO){
    for(path in files.keys()){
     val f=child(root,path);f.parentFile!!.mkdirs();f.writeText(files.getString(path),Charsets.UTF_8)
     desktopHashes.put(path,digest(f))
    }
    PresetBindings.snapshot(p)?.let{snapshot->
     val file=File(root,PresetBindings.SNAPSHOT)
     writeJson(file,snapshot)
     desktopHashes.put(PresetBindings.SNAPSHOT,digest(file))
    }
    exportWorldbooks(root,books,desktopHashes)
    writeJson(File(root,".dragon-mobile.json"),obj("format" to "dragon-mobile-v1","project" to p,"chapters" to chapters,"desktopHashes" to desktopHashes))
   }
   for(j in e.repo.jobs(p.getString("id")))for(record in e.repo.requestRecords(j.getString("id"))){val f=child(root,".dragon-mobile/requests/${record.getString("id")}.json");f.parentFile!!.mkdirs();f.writeText(record.toString(),Charsets.UTF_8)}
   for(j in e.repo.jobs(p.getString("id"))){val f=child(root,".dragon-mobile/jobs/${j.getString("id")}.json");f.parentFile!!.mkdirs();f.writeText(e.repo.job(j.getString("id")).toString(),Charsets.UTF_8)}
   withContext(Dispatchers.IO){val attachments=File(e.context.filesDir,"attachments/${p.getString("id")}");if(attachments.exists())attachments.copyRecursively(child(root,".dragon-mobile/attachments"),overwrite=false)}
   val manifest=JSONArray();withContext(Dispatchers.IO){for(file in root.walkTopDown().filter{it.isFile})manifest.put(obj("path" to file.relativeTo(root).invariantSeparatorsPath,"sha256" to digest(file),"bytes" to file.length()))}
   File(root,".dragon-archive.json").writeText(obj("version" to 1,"application" to "龙娘代写","createdAt" to now(),"workGenre" to p.optString("genre","未分类"),"files" to manifest).toString(),Charsets.UTF_8)
   val token=uuid();val zip=File(SourceService.staging(e.context),token)
   withContext(Dispatchers.IO){ZipOutputStream(zip.outputStream().buffered()).use{out->for(file in root.walkTopDown().filter{it.isFile}){out.putNextEntry(ZipEntry(file.relativeTo(root).invariantSeparatorsPath));file.inputStream().buffered().use{it.copyTo(out,128*1024)};out.closeEntry()}}}
   return obj("token" to token,"name" to "${p.getString("title").replace(Regex("[\\\\/:*?\"<>|]"),"-")}-完整备份.zip","bytes" to zip.length(),"temporary" to true)
  }finally{withContext(Dispatchers.IO){root.deleteRecursively()}}
 }
 private suspend fun restore(i:JSONObject):JSONObject {
  val zip=SourceService.file(e.context,i.getString("token"));val stage=File(e.context.cacheDir,"archive-work/${uuid()}").apply{mkdirs()}
  var newId:String?=null;var committed=false
  try{
   val manifest=withContext(Dispatchers.IO){
    val names=mutableSetOf<String>();ZipFile(zip).use{archive->var total=0L;var count=0;val entries=archive.entries();while(entries.hasMoreElements()){
     val entry=entries.nextElement();if(entry.isDirectory)continue;requireApp(++count<=100000,"ARCHIVE_LIMIT","备份文件过多");val path=entry.name.replace('\\','/');requireApp(names.add(path.lowercase()),"ARCHIVE_DUPLICATE","备份包含重复路径");val file=child(stage,path);file.parentFile!!.mkdirs()
     archive.getInputStream(entry).use{input->file.outputStream().buffered().use{output->val buffer=ByteArray(128*1024);var bytes=0L;while(true){val n=input.read(buffer);if(n<0)break;bytes+=n;total+=n;requireApp(bytes<=256L*1024*1024&&total<=2L*1024*1024*1024,"ARCHIVE_LIMIT","备份解压超过限制");output.write(buffer,0,n)}}}
    }}
    val manifest=JSONObject(child(stage,".dragon-archive.json").readText());requireApp(manifest.optInt("version")==1,"ARCHIVE_VERSION","不支持的备份版本");val files=manifest.getJSONArray("files").objects();requireApp(files.size==names.size-1,"ARCHIVE_MANIFEST","备份清单与文件集合不一致");val declared=mutableSetOf<String>();for(item in files){val path=item.getString("path");requireApp(declared.add(path.lowercase()),"ARCHIVE_DUPLICATE","备份清单重复");val file=child(stage,path);requireApp(file.isFile&&digest(file)==item.getString("sha256"),"ARCHIVE_HASH","备份内容校验失败")}
    manifest
   }
   val mobileFile=File(stage,".dragon-mobile.json");val mobile=if(mobileFile.isFile)JSONObject(mobileFile.readText())else null
   var same=mobile!=null&&!File(stage,".novel-workshop/workflow-v2/state.sqlite").exists()
   if(same){val hashes=mobile!!.getJSONObject("desktopHashes");same=hashes.keys().asSequence().all{path->val f=child(stage,path);f.isFile&&digest(f)==hashes.getString(path)}}
   val project:JSONObject;val chapters=mutableListOf<JSONObject>();val jobs=mutableListOf<JSONObject>()
   if(same){project=mobile!!.getJSONObject("project");chapters.addAll(mobile.array("chapters").objects())}
   else {
    val index=JSONObject(child(stage,".novel-workshop/workflow-v2/project.json").readText());val files=JSONObject();for(card in index.array("cards").objects()){val path=card.getString("sourcePath");files.put(path,child(stage,path).readText())}
    project=e.compiler.invoke(obj("operation" to "archive-hydrate","project" to index,"files" to files)).getJSONObject("project")
    val creation=File(stage,".novel-workshop/creation.json").takeIf{it.isFile}?.let{JSONObject(it.readText())} ?: JSONObject();project.put("title",creation.optString("title","导入作品")).put("idea",creation.optString("idea"))
    val runtime=readRuntime(stage);val canonical=runtime.array("prose").objects().associateBy{it.getString("id")}.toMutableMap();for(c in runtime.array("drafts").objects()){val formal=canonical[c.getString("id")];if(formal!=null)c.put("formal",formal);canonical[c.getString("id")]=c};chapters.addAll(canonical.values)
    val buffers=File(stage,".dragon-editor-buffers.json");if(buffers.isFile)for(b in JSONArray(buffers.readText()).objects()){
     val id="${b.getString("volume")}-chapter-${b.getInt("number").toString().padStart(4,'0')}";val old=canonical[id];val buffer=obj("id" to id,"volume" to b.getString("volume"),"number" to b.getInt("number"),"text" to b.getString("text"),"version" to uuid(),"adopted" to false,"formal" to (old?.takeIf{it.optBoolean("adopted")} ?: old?.optJSONObject("formal")));chapters.removeAll{it.optString("id")==id};chapters.add(buffer)
    }
    for(j in runtime.array("jobs").objects()){j.put("task",obj("kind" to j.optString("kind"),"phase" to j.optString("phase"),"volume" to j.optString("volume","volume-01"),"number" to j.optInt("start",1),"count" to j.optInt("count",1))).put("output",j.array("chapters").objects().joinToString("\n\n"){it.optString("text")}).put("importedDesktop",true);jobs.add(j)}
    for((key,folder,field) in listOf(Triple("presets","presets","id"),Triple("worldbooks","worldbooks","bookId"))){val items=mutableListOf<JSONObject>();val dir=File(stage,".novel-workshop/$folder");for(bookDir in dir.listFiles()?.filter{it.isDirectory} ?: emptyList()){
     val revisions=bookDir.listFiles()?.filter{Regex("r\\d+\\.json").matches(it.name)}?.sortedBy{it.nameWithoutExtension.drop(1).toInt()} ?: emptyList();val values=revisions.map{f->val value=JSONObject(f.readText());val raw=File(bookDir,"${f.nameWithoutExtension}.raw.txt");value.put("rawText",if(raw.isFile)raw.readText()else "{}");value};if(values.isNotEmpty())items.add(values.last().put("history",JSONArray(values.dropLast(1))))
    };project.put(key,JSONArray(items))}
    val bindings=File(stage,".novel-workshop/preset-bindings.json");if(bindings.isFile)project.put("presetBindings",JSONObject(bindings.readText()))
    val presetFile=File(stage,PresetBindings.SNAPSHOT)
    if(presetFile.isFile)PresetBindings.restore(project,presetFile,e.compiler)
    else if(project.optJSONObject("presetBindings")?.optInt("desktopSlots")==1)project.put("presetBindings",JSONObject())
    val worlds=File(stage,".novel-workshop/worldbook-bindings.json");if(worlds.isFile){val ids=JSONObject(worlds.readText()).optJSONObject("scopes")?.optJSONArray("project") ?: JSONArray();for(b in project.array("worldbooks").objects())b.put("bound",(0 until ids.length()).any{ids.optString(it)==b.optString("bookId")})}
    val policy=File(stage,".novel-workshop/workflow-v2/prose-validation.json");if(policy.isFile)project.put("validationPolicy",JSONObject(policy.readText()))
    if(mobile!=null)for(k in listOf("sources","portraits"))if(mobile.getJSONObject("project").has(k))project.put(k,mobile.getJSONObject("project").get(k))
   }
   val genre=manifest.nullString("workGenre") ?: project.nullString("genre") ?: mobile?.optJSONObject("project")?.nullString("genre") ?: "未分类"
   project.put("genre",genre)
   val history=File(stage,".dragon-mobile/jobs");for(file in history.listFiles()?.filter{it.isFile&&it.extension=="json"} ?: emptyList())jobs.add(JSONObject(file.readText()))
   newId=uuid();val id=newId;project.put("id",id).put("version",if(same)project.optString("version",uuid())else uuid()).put("updatedAt",now())
   requireApp(project.array("volumes").length()>0&&project.array("volumes").objects().all{it.optInt("chapterCount") in 15..1995&&it.optInt("chapterCount")%15==0},"ARCHIVE_SCALE","作品规模无效")
   for(c in chapters)requireApp(project.array("volumes").objects().any{it.optString("id")==c.optString("volume")&&c.optInt("number") in 1..it.optInt("chapterCount")},"ARCHIVE_CHAPTER","备份章节范围无效")
   val attachments=File(stage,".dragon-mobile/attachments");if(attachments.exists())withContext(Dispatchers.IO){attachments.copyRecursively(File(e.context.filesDir,"attachments/$id"),overwrite=false)}
   val requestFiles=File(stage,".dragon-mobile/requests").listFiles()?.filter{it.isFile&&it.extension=="json"} ?: emptyList()
   ResourceService(e).restoreLegacyImports(project)
   e.repo.transaction{e.presets.absorb(project);e.repo.saveProject(project);for(c in chapters)e.repo.saveChapter(id,c);for(j in jobs){val newJob=uuid();j.put("id",newJob).put("projectId",id);j.optJSONObject("originalInput")?.put("projectId",id);if(j.optString("state")=="running")j.put("state","interrupted");e.repo.saveJob(j);val hints=j.array("requests").objects();for(h in hints){val originalRequest=h.optString("id");val f=requestFiles.firstOrNull{it.nameWithoutExtension==originalRequest};if(f!=null){val record=JSONObject(f.readText());val newRequest=uuid();record.put("id",newRequest);h.put("id",newRequest);e.repo.saveRequest(newJob,record)}else if(h.has("compiled")){val newRequest=uuid();h.put("id",newRequest);e.repo.saveRequest(newJob,h)}};e.repo.saveJob(j)};e.publish(id,"workspace",JSONObject())};committed=true
   return obj("work" to (if(i.optBoolean("summaryOnly"))e.workspaceProject(project) else e.presets.attach(project)),"chapters" to chapters.size)
  }finally{withContext(Dispatchers.IO){stage.deleteRecursively();if(!committed&&newId!=null)File(e.context.filesDir,"attachments/$newId").deleteRecursively()}}
 }
 private fun readRuntime(root:File):JSONObject {
  val sqlite=File(root,".novel-workshop/workflow-v2/state.sqlite")
  if(sqlite.isFile){val local=File(e.context.cacheDir,"archive-db-${uuid()}.sqlite");sqlite.copyTo(local);for(suffix in listOf("-wal","-shm")){val side=File(sqlite.path+suffix);if(side.isFile)side.copyTo(File(local.path+suffix))};var db:SQLiteDatabase?=null;return try{db=SQLiteDatabase.openDatabase(local.path,null,SQLiteDatabase.OPEN_READONLY);val result=JSONObject();for(table in listOf("prose","drafts","jobs","facts")){val list=JSONArray();db.rawQuery("SELECT payload FROM $table",null).use{c->while(c.moveToNext())list.put(JSONObject(c.getString(0)))};result.put(table,list)};result}finally{db?.close();for(suffix in listOf("","-wal","-shm"))File(local.path+suffix).delete()}}
  val runtime=File(root,".novel-workshop/workflow-v2/runtime.json");if(!runtime.isFile)return obj("prose" to JSONArray(),"drafts" to JSONArray(),"jobs" to JSONArray())
  fun decode(value:Any?,depth:Int=0):Any?{requireApp(depth<80,"ARCHIVE_DEPTH","运行记录嵌套过深");if(value is JSONObject){if(value.length()==1&&value.has("_workflowRef")){val hash=value.getString("_workflowRef");requireApp(hash.matches(Regex("[a-f0-9]{64}")),"ARCHIVE_REF","运行引用无效");val file=child(root,".novel-workshop/workflow-v2/records/$hash.json");requireApp(digest(file)==hash,"ARCHIVE_HASH","运行记录哈希无效");return decode(org.json.JSONTokener(file.readText()).nextValue(),depth+1)};return JSONObject().apply{for(k in value.keys())put(k,decode(value.get(k),depth+1))}};if(value is JSONArray)return JSONArray().apply{for(n in 0 until value.length())put(decode(value.get(n),depth+1))};return value}
  return decode(JSONObject(runtime.readText())) as JSONObject
 }
}
