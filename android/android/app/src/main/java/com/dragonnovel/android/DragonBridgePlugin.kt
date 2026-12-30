package com.dragonnovel.android

import android.Manifest
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import com.getcapacitor.PermissionState
import android.content.Context
import android.content.Intent
import android.app.Activity
import android.os.Build
import android.provider.Settings
import androidx.activity.result.ActivityResult
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.Dispatchers

@CapacitorPlugin(name="DragonBridge",permissions=[
 Permission(alias="creationNotifications",strings=[Manifest.permission.POST_NOTIFICATIONS])
])
class DragonBridgePlugin:Plugin(){
 private val backgroundActions=setOf("workflow.start","workflow.resume","workflow.improve","memory.generate","portrait.start")
 private var pendingExport:String?=null
 private var pendingFile:String?=null
 private var pendingKind:String?=null
 override fun load(){Engine.get(context).onEvent={event->notifyListeners("engineEvent",JSObject(event.toString()))}}
 @PluginMethod
 fun openRepository(call:PluginCall) {
  val repo = call.getString("repo").orEmpty()
  if(!repo.matches(Regex("[a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+")) || repo.substringAfter('/') in listOf(".","..")){ call.reject("Invalid repository");return }
  try {
   activity.startActivity(Intent(Intent.ACTION_VIEW,android.net.Uri.parse("https://github.com/$repo")))
   call.resolve()
  }catch(_:RuntimeException){call.reject("Cannot open GitHub")}
 }
 @PluginMethod
 fun installUpdate(call:PluginCall) { AppUpdate.start(context.applicationContext,call) }
 @PluginMethod
 fun setAppLanguage(call:PluginCall) {
  val lang = call.getString("language")
  if(lang !in listOf("zh-CN","zh-TW","en")) { call.reject("Unsupported language"); return }
  val name = when(lang) { "zh-TW" -> "龍娘代寫"; "en" -> "Dragon Novel"; else -> "龙娘代写" }
  context.getSharedPreferences("interface",Context.MODE_PRIVATE).edit().putString("title",name).apply()
  activity.runOnUiThread { activity.title = name; call.resolve() }
 }
 @PluginMethod
 fun minimizeApp(call:PluginCall){activity.runOnUiThread{activity.moveTaskToBack(true);call.resolve()}}
 @PluginMethod
 fun execute(call:PluginCall){
  val method=call.getObject("envelope")?.optString("method")
  if(method in backgroundActions&&Build.VERSION.SDK_INT>=33&&getPermissionState("creationNotifications")!=PermissionState.GRANTED){
   val preferences=context.getSharedPreferences("creation-notifications",Context.MODE_PRIVATE)
   if(!preferences.getBoolean("asked",false)){
    preferences.edit().putBoolean("asked",true).apply()
    activity.runOnUiThread{
     try{requestPermissionForAlias("creationNotifications",call,"onCreationPermission")}
     catch(_:RuntimeException){executeCommand(call)}
    }
    return
   }
  }
  executeCommand(call)
 }
 @PermissionCallback
 private fun onCreationPermission(call:PluginCall){executeCommand(call)}

 @PluginMethod
 fun openCreationNotificationSettings(call:PluginCall){
  val manager=CreationNotifications.channel(context)
  val intent=if(manager.areNotificationsEnabled())Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
   .putExtra(Settings.EXTRA_CHANNEL_ID,CreationNotifications.CHANNEL) else Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
  try{
   activity.startActivity(intent.putExtra(Settings.EXTRA_APP_PACKAGE,context.packageName));call.resolve()
  }catch(_:RuntimeException){call.reject("无法打开系统通知设置")}
 }

 @PluginMethod
 fun takeCreationLink(call:PluginCall){activity.runOnUiThread{
  val link=(activity as? MainActivity)?.takeCreationLink()
  val value=JSObject()
  if(link!=null)value.put("projectId",link.getStringExtra(CreationNotifications.PROJECT))
   .put("jobId",link.getStringExtra(CreationNotifications.JOB))
  call.resolve(value)
 }}
 private fun executeCommand(call:PluginCall){Engine.get(context).scope.launch{
  try{
   val envelope=call.getObject("envelope") ?: throw AppFailure("INPUT","缺少命令")
   val result=Engine.get(context).call(envelope)
   if(result.has("error")){val error=result.getJSONObject("error");call.reject(error.getString("message"),error.optString("code"))}else call.resolve(JSObject(result.toString()))
  }catch(e:Throwable){call.reject(e.message ?: "操作失败",if(e is AppFailure)e.errorCode else "ENGINE_ERROR")}
 }}
 @PluginMethod
 fun chooseFile(call:PluginCall){if(pendingKind!=null){call.reject("已有文件选择尚未结束");return};pendingKind=call.getString("kind") ?: "json";val intent=Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_MIME_TYPES,if(pendingKind=="archive")arrayOf("application/zip","application/x-zip-compressed","application/octet-stream")else if(pendingKind=="character")arrayOf("application/json","image/png","text/plain","application/octet-stream")else arrayOf("application/json","text/plain","application/octet-stream"));startActivityForResult(call,intent,"chooseResult")}
 @ActivityCallback
 private fun chooseResult(call:PluginCall?,result:ActivityResult){val kind=pendingKind;pendingKind=null;if(call==null)return;if(result.resultCode!=Activity.RESULT_OK){call.resolve(JSObject().put("cancelled",true));return};val uri=result.data?.data ?: run{call.reject("未取得文件");return};Engine.get(context).scope.launch{try{val value=withContext(Dispatchers.IO){val name=context.contentResolver.query(uri,arrayOf(android.provider.OpenableColumns.DISPLAY_NAME),null,null,null)?.use{if(it.moveToFirst())it.getString(0)else "导入文件"} ?: "导入文件";val token=uuid();val file=java.io.File(SourceService.staging(context),token);val max=if(kind=="archive")1024L*1024*1024 else 20L*1024*1024;try{context.contentResolver.openInputStream(uri)!!.use{input->file.outputStream().buffered().use{out->val bytes=ByteArray(128*1024);var total=0L;while(true){val n=input.read(bytes);if(n<0)break;total+=n;requireApp(total<=max,"FILE_LIMIT","文件超过支持大小");out.write(bytes,0,n)}}}}catch(e:Throwable){file.delete();throw e};JSObject().put("token",token).put("name",name).put("bytes",file.length())};call.resolve(value)}catch(e:Throwable){call.reject(e.message ?: "读取文件失败")}}}
 @PluginMethod
 fun saveFile(call:PluginCall){if(pendingFile!=null||pendingExport!=null){call.reject("已有文件正在等待保存");return};val token=call.getString("token") ?: run{call.reject("缺少文件引用");return};try{SourceService.file(context,token)}catch(e:Exception){call.reject(e.message);return};pendingFile=token;val intent=Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(call.getString("type") ?: "application/zip").putExtra(Intent.EXTRA_TITLE,call.getString("name") ?: "作品备份.zip");startActivityForResult(call,intent,"saveFileResult")}
 @ActivityCallback
 private fun saveFileResult(call:PluginCall?,result:ActivityResult){
  pendingFile=null
  val token=call?.getString("token") ?: return
  val temporary=call.getBoolean("temporary",false)==true
  Engine.get(context).scope.launch{
   try{
    val saved=withContext(Dispatchers.IO){
     val source=SourceService.file(context,token)
     try{
      if(result.resultCode!=Activity.RESULT_OK)false else {
       val uri=result.data?.data ?: throw AppFailure("EXPORT","保存位置无效")
       val stream=context.contentResolver.openOutputStream(uri,"wt") ?: throw AppFailure("EXPORT","无法打开保存位置")
       stream.use{out->source.inputStream().buffered().use{it.copyTo(out,128*1024)}}
       true
      }
     }finally{if(temporary)source.delete()}
    }
    call.resolve(JSObject().put(if(saved)"saved" else "cancelled",true))
   }catch(e:Throwable){call.reject(e.message ?: "保存文件失败")}
  }
 }
 @PluginMethod
 fun saveText(call:PluginCall){
  if(pendingExport!=null||pendingFile!=null){call.reject("已有导出正在等待保存");return}
  val text=call.getString("text") ?: run{call.reject("缺少导出内容");return};if(text.length>32*1024*1024){call.reject("导出内容超过限制");return};pendingExport=text
  val intent=Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType("text/markdown").putExtra(Intent.EXTRA_TITLE,call.getString("name") ?: "小说正文.md")
  startActivityForResult(call,intent,"saveTextResult")
 }
 @ActivityCallback
 private fun saveTextResult(call:PluginCall?,result:ActivityResult){val text=pendingExport;pendingExport=null;if(call==null)return;if(result.resultCode!=Activity.RESULT_OK){call.resolve(JSObject().put("cancelled",true));return};val uri=result.data?.data;if(uri==null||text==null){call.reject("保存位置无效，请重新导出");return};Engine.get(context).scope.launch{try{withContext(Dispatchers.IO){val stream=context.contentResolver.openOutputStream(uri,"wt") ?: throw AppFailure("EXPORT","无法打开保存位置");stream.bufferedWriter(Charsets.UTF_8).use{it.write(text)}};call.resolve(JSObject().put("saved",true))}catch(e:Exception){call.reject("导出失败，请更换保存位置后重试")}}}
 override fun handleOnDestroy(){Engine.get(context).onEvent=null;super.handleOnDestroy()}
}
