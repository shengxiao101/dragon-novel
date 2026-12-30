package com.dragonnovel.android

import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.ByteArrayInputStream
import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.zip.CRC32
import java.util.zip.InflaterInputStream

internal class SourceService(private val e:Engine){
 companion object {
  fun staging(context:android.content.Context)=File(context.cacheDir,"imports").apply{mkdirs()}
  fun file(context:android.content.Context,token:String):File{requireApp(token.matches(Regex("[a-f0-9-]{36}")),"FILE_TOKEN","文件引用无效");val file=File(staging(context),token);requireApp(file.isFile,"FILE_MISSING","导入文件已过期，请重新选择");return file}
 }
 fun text(input:JSONObject):String=if(input.has("text"))input.getString("text")
  else decodeUtf8(file(e.context,input.getString("token")).readBytes())

 private data class CardFile(val name:String,val original:ByteArray,val text:String,val hash:String)
 private fun cardFile(input:JSONObject):CardFile {
  val name=input.optString("name","角色卡.json")
  requireApp(name.length in 1..255&&name.none{it<' '||it=='/'||it==92.toChar()}&&
   name.substringAfterLast('.', "").lowercase() in listOf("json","png"),"CARD_FILE","请选择 JSON 或 PNG 角色卡")
  val limit=16*1024*1024
  val original=if(input.has("token")){
   val attachment=file(e.context,input.getString("token"))
   requireApp(attachment.length() in 1..limit.toLong(),"FILE_LIMIT","角色卡为空或超过16 MiB")
   attachment.readBytes()
  }else input.getString("text").toByteArray(Charsets.UTF_8)
  requireApp(original.size in 1..limit,"FILE_LIMIT","角色卡为空或超过16 MiB")
  val isPng=original.copyOfRange(0,minOf(original.size,8)).contentEquals(byteArrayOf(137.toByte(),80,78,71,13,10,26,10))
  requireApp(!name.endsWith(".png",ignoreCase=true)||isPng,"PNG","PNG 角色卡文件无效")
  val raw=(if(isPng)png(original)else decodeUtf8(original)).removePrefix("\uFEFF")
  val hash=MessageDigest.getInstance("SHA-256").digest(original).joinToString(""){"%02x".format(it)}
  return CardFile(name,original,raw,hash)
 }
 private fun decodeUtf8(bytes:ByteArray):String=try{
  Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString()
 }catch(error:java.nio.charset.CharacterCodingException){throw AppFailure("FILE_ENCODING","文件内容不是有效 UTF-8")}

 suspend fun dispatch(method:String,input:JSONObject):JSONObject {
  val project=e.repo.project(input.getString("projectId"))
  val projectId=project.getString("id")
  val sources=project.array("sources")
  if(method=="sources.list")return obj("sources" to sources)
  if(method=="sources.read"){
   val source=sources.objects().firstOrNull{it.getString("id")==input.getString("sourceId")}
    ?:throw AppFailure("NOT_FOUND","角色来源不存在")
   return source.copy().put("text",sourceFile(projectId,source.getString("id")).readText())
  }
  val preview=method=="sources.import-preview"
  if(!preview)e.assertIdle(projectId)
  val file=cardFile(input)
  val expected=input.nullString("expectedFileHash")
  requireApp(expected==null||expected==file.hash,"FILE_CHANGED","角色卡内容已变化，请重新选择文件")
  val includeBook=input.optBoolean("saveEmbeddedWorldbook")
  val inspected=e.compiler.invoke(obj("operation" to "character-source","text" to file.text,"time" to now(),
   "preview" to preview,"draftWorldbook" to preview,"includeWorldbook" to includeBook))
  val contentHash=inspected.getString("contentHash")
  val existing=sources.objects().firstOrNull{it.optString("hash")==contentHash}
  if(preview)return inspected.put("fileHash",file.hash).put("name",file.name).put("reused",existing!=null)
  requireApp(!includeBook||!inspected.has("worldbookError"),"CARD_WORLDBOOK",
   "内嵌世界书无法导入："+inspected.optString("worldbookError"))

  val id=existing?.getString("id") ?: "source-"+contentHash.take(24)
  val source=existing ?: obj("id" to id,"name" to file.name,"hash" to contentHash,"version" to contentHash,"createdAt" to now())
  val aliases=(0 until source.array("aliases").length()).map{source.getJSONArray("aliases").getString(it)}.toMutableSet()
  aliases.add(file.name)
  source.put("aliases",JSONArray(aliases.toList())).put("characterName",inspected.getString("characterName"))
   .put("specVersion",inspected.getInt("specVersion")).put("hasEmbeddedWorldbook",inspected.getBoolean("hasEmbeddedWorldbook"))

  val decoded=sourceFile(projectId,id)
  val dir=decoded.parentFile!!
  dir.mkdirs()
  val variants=source.array("variants")
  val variant=sha(file.hash+"\u0000"+file.name)
  if(variants.objects().none{it.optString("id")==variant}){
   val original=if(existing==null)File(dir,"source.original") else File(File(dir,"originals").apply{mkdirs()},variant)
   original.writeBytes(file.original)
   variants.put(obj("id" to variant,"name" to file.name,"hash" to file.hash,"bytes" to file.original.size,
    "path" to original.relativeTo(dir).invariantSeparatorsPath))
  }
  if(existing==null){
   decoded.writeText(file.text,Charsets.UTF_8)
   sources.put(source)
  }
  source.put("variants",variants)
  project.put("sources",sources)
  inspected.optJSONObject("worldbook")?.let{ book->
   val books=project.array("worldbooks")
   val stored=books.objects().firstOrNull{it.optString("bookId")==book.getString("bookId")}
   val bind=input.optBoolean("bindEmbeddedWorldbook")
   if(stored==null)books.put(book.put("bound",bind))
   else if(bind)stored.put("bound",true)
   project.put("worldbooks",books)
  }
  e.saveProject(project)
  return obj("source" to source,"reused" to (existing!=null))
 }
 suspend fun prompt(project:JSONObject,id:String):JSONObject {
  val source=project.array("sources").objects().firstOrNull{it.getString("id")==id}
   ?:throw AppFailure("NOT_FOUND","角色来源不存在")
  val raw=sourceFile(project.getString("id"),id).readText(Charsets.UTF_8)
  val text=e.compiler.invoke(obj("operation" to "character-source-material","text" to raw)).getString("text")
  return obj("id" to id,"kind" to "character","name" to source.getString("name"),"hash" to source.getString("hash"),"text" to text)
 }
 private fun sourceFile(project:String,id:String):File {requireApp(project.matches(Regex("[a-f0-9-]{36}"))&&id.matches(Regex("source-[a-f0-9]{24}")),"SOURCE_PATH","来源标识无效");return File(e.context.filesDir,"attachments/$project/$id/source.json")}
 private fun png(bytes:ByteArray):String {
  fun uint(pos:Int):Long{requireApp(pos+4<=bytes.size,"PNG","PNG 不完整");return (0..3).fold(0L){n,k->(n shl 8) or (bytes[pos+k].toLong() and 255)}}
  fun inflate(value:ByteArray):ByteArray=InflaterInputStream(ByteArrayInputStream(value)).use{stream->val out=java.io.ByteArrayOutputStream();val buffer=ByteArray(8192);while(true){val n=stream.read(buffer);if(n<0)break;requireApp(out.size()+n<=16*1024*1024,"PNG_LIMIT","PNG 文本解压超过限制");out.write(buffer,0,n)};out.toByteArray()}
  var offset=8
  var ended=false
  val texts=mutableMapOf<String,ByteArray>()
  while(offset+12<=bytes.size){
   val size=uint(offset)
   requireApp(size<=20*1024*1024&&offset+12L+size<=bytes.size,"PNG","PNG 块长度无效")
   val end=offset+8+size.toInt()
   val type=bytes.copyOfRange(offset+4,offset+8).toString(Charsets.US_ASCII)
   val crc=CRC32().apply{update(bytes,offset+4,size.toInt()+4)}
   requireApp(crc.value==uint(end),"PNG","PNG 块校验失败")
   if(type in listOf("tEXt","zTXt","iTXt")){
    val data=bytes.copyOfRange(offset+8,end)
    val zero=data.indexOf(0)
    val key=if(zero>0)data.copyOfRange(0,zero).toString(Charsets.ISO_8859_1).trim().lowercase()else ""
    if(key in listOf("chara","ccv3")&&!texts.containsKey(key)){
     val payload=when(type){
      "tEXt"->data.copyOfRange(zero+1,data.size)
      "zTXt"->{requireApp(zero+2<=data.size&&data[zero+1].toInt()==0,"PNG","PNG 压缩类型无效");inflate(data.copyOfRange(zero+2,data.size))}
      else->{
       requireApp(zero+3<=data.size,"PNG","PNG 国际文本块无效")
       val compressed=data[zero+1].toInt()==1
       requireApp(!compressed||data[zero+2].toInt()==0,"PNG","PNG 压缩类型无效")
       var cursor=zero+3
       repeat(2){
        while(cursor<data.size&&data[cursor]!=0.toByte())cursor++
        requireApp(cursor<data.size,"PNG","PNG 国际文本块无效")
        cursor++
       }
       val value=data.copyOfRange(cursor,data.size)
       if(compressed)inflate(value)else value
      }
     }
     texts[key]=payload
    }
   }
   offset=end+4
   if(type=="IEND"){ended=true;break}
  }
  requireApp(ended,"PNG","PNG 缺少结束块")
  for(key in listOf("ccv3","chara")){
   val encoded=texts[key]?.toString(Charsets.ISO_8859_1)?.trim().orEmpty()
   if(encoded.isEmpty())continue
   val base64=encoded.replace('-','+').replace('_','/').filter{it in 'A'..'Z'||it in 'a'..'z'||it in '0'..'9'||it=='+'||it=='/'||it=='='}
   val decoded=try{Base64.decode(base64,Base64.DEFAULT)}catch(error:IllegalArgumentException){throw AppFailure("PNG","PNG 内嵌角色卡不是合法 Base64")}
   return decodeUtf8(decoded)
  }
  throw AppFailure("PNG","图片不包含酒馆角色卡文本")

 }
}
