package com.dragonnovel.android

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

fun obj(vararg pairs: Pair<String, Any?>): JSONObject = JSONObject().apply { pairs.forEach { put(it.first,it.second ?: JSONObject.NULL) } }
fun JSONArray.objects(): List<JSONObject> = (0 until length()).map { getJSONObject(it) }
fun JSONObject.array(key:String):JSONArray = optJSONArray(key) ?: JSONArray()
fun JSONObject.copy():JSONObject = JSONObject(toString())
internal fun JSONObject.selectExcept(vararg excluded:String):JSONObject =
 JSONObject().apply{for(key in this@selectExcept.keys())if(key !in excluded)put(key,this@selectExcept.get(key))}
fun JSONObject.nullString(key:String):String? = if(isNull(key) || !has(key)) null else getString(key)
fun uuid():String = UUID.randomUUID().toString()
fun credentialId(profile:JSONObject):String=profile.optString("providerId").ifEmpty{profile.getString("id")}
fun now():String = Instant.now().toString()
fun sha(value:String):String = sha(value.toByteArray(Charsets.UTF_8))
internal fun sha(bytes:ByteArray):String{
 val hex="0123456789abcdef"
 return buildString(64){for(byte in MessageDigest.getInstance("SHA-256").digest(bytes)){
  val value=byte.toInt() and 255
  append(hex[value ushr 4]);append(hex[value and 15])
 }}
}
open class AppFailure(val errorCode:String,message:String):RuntimeException(message)
class TransportFailure(code:String,message:String,val retryTerminal:Boolean=true,val attemptUsages:JSONArray=JSONArray()):AppFailure(code,message)
fun requireApp(ok:Boolean,code:String,message:String){if(!ok)throw AppFailure(code,message)}
