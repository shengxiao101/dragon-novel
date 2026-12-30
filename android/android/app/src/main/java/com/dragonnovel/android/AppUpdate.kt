package com.dragonnovel.android

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import java.io.File
import java.net.URL
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection
import kotlin.concurrent.thread

internal object AppUpdate {
 private val running = AtomicBoolean(false)

 fun start(context: Context, call: PluginCall) {
  if (!running.compareAndSet(false,true)) { call.reject("Busy"); return }
  thread(name="apk-update") {
   try {
    val message = install(context, call)
    call.resolve(JSObject().put("message",message))
   } catch (_: Exception) {
    call.reject("Update failed")
   } finally { running.set(false) }
  }
 }

 @Suppress("DEPRECATION")
 private fun install(context:Context, call:PluginCall):String {
  val pm = context.packageManager
  val id = context.packageName
  val source = requireNotNull(call.getString("url"))
  val version = requireNotNull(call.getString("version"))
  val expected = requireNotNull(call.getString("hash"))
  val size = requireNotNull(call.getInt("size"))
  require(size in 1..536870912 && expected.matches(Regex("[a-f0-9]{64}")))
  require(version.matches(Regex("[0-9]+[.][0-9]+[.][0-9]+(-[a-zA-Z0-9.-]+)?")))
  require(source.matches(Regex("https://github[.]com/[A-Za-z0-9-]+/[A-Za-z0-9_.-]+/releases/download/v[0-9][A-Za-z0-9_.-]*/DragonNovel-Android-"+Regex.escape(version)+"[.]apk")))
  if (Build.VERSION.SDK_INT>=26 && !pm.canRequestPackageInstalls()) {
   context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,Uri.parse("package:$id")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
   return "请允许安装此来源的应用后重试"
  }
  val apk=File(context.cacheDir,"dragon-update.apk")
  val tmp=File.createTempFile("dragon-update-", ".apk",context.cacheDir)
  try {
   download(source,tmp,size,expected)
   val current=pm.getPackageInfo(id,PackageManager.GET_SIGNATURES)
   val next=pm.getPackageArchiveInfo(tmp.absolutePath,PackageManager.GET_SIGNATURES)
   if(next==null || next.packageName!=id || next.versionName!=version ||
     next.versionCode<=current.versionCode || current.signatures.isNullOrEmpty() ||
     !current.signatures.contentEquals(next.signatures)) return "安装包签名或版本不匹配"
   check(tmp.renameTo(apk))
   val uri=FileProvider.getUriForFile(context,"$id.fileprovider",apk)
   context.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri,"application/vnd.android.package-archive")
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION))
   return "系统安装程序已打开"
  } finally { tmp.delete() }
 }

 private fun download(source:String,tmp:File,size:Int,expected:String) {
  var url=URL(source)
  repeat(4) {
   require(url.protocol=="https" && url.host in setOf("github.com","release-assets.githubusercontent.com","objects.githubusercontent.com") && url.userInfo==null && url.port in listOf(-1,443))
   val http=url.openConnection() as HttpsURLConnection
   http.instanceFollowRedirects=false
   http.connectTimeout=15000
   http.readTimeout=60000
   try {
    if(http.responseCode in listOf(301,302,303,307,308)){
     url=URL(url,requireNotNull(http.getHeaderField("Location")))
     return@repeat
    }
    check(http.responseCode==200)
    val digest=MessageDigest.getInstance("SHA-256")
    var count=0
    http.inputStream.use { input -> tmp.outputStream().use { output ->
     val buffer=ByteArray(65536)
     while(true) {
      val n=input.read(buffer)
      if(n<0)break
      count+=n
      check(count<=size)
      digest.update(buffer,0,n)
      output.write(buffer,0,n)
     }
    }}
    check(count==size && digest.digest().joinToString(""){"%02x".format(it)}==expected)
    return
   } finally { http.disconnect() }
  }
  error("Too many redirects")
 }
}
