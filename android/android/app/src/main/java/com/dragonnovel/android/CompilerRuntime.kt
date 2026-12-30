package com.dragonnovel.android

import android.content.Context
import com.dokar.quickjs.QuickJs
import com.dokar.quickjs.binding.FunctionBinding
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject

class CompilerRuntime(private val context:Context,private val dispatcher:CoroutineDispatcher){
 private var runtime:QuickJs?=null
 private val invocation=Mutex()
 private var inputJson:String?=null
 private var rawWorldbook:String?=null

 suspend fun invoke(value:JSONObject,worldbookText:String?=null):JSONObject=invocation.withLock {
  var js=runtime
  if(js==null){
   js=QuickJs.create(dispatcher);js.memoryLimit=128L*1024*1024;js.maxStackSize=1024L*1024;js.evaluationTimeoutMillis=15000
   js.defineBinding("nativeSha256",FunctionBinding<String>{args->sha(args[0] as String)})
   js.defineBinding("nativeUuid",FunctionBinding<String>{uuid()})
   js.defineBinding("nativeCompilerInput",FunctionBinding<String>{checkNotNull(inputJson)})
   js.defineBinding("nativeWorldbookText",FunctionBinding<String>{checkNotNull(rawWorldbook)})
   js.evaluate<Any?>(context.assets.open("engine/compiler.js").bufferedReader().use{it.readText()})
   runtime=js
  }
  inputJson=value.toString()
  rawWorldbook=worldbookText
  try{
   val source=if(worldbookText==null)"DragonCompiler.invoke(nativeCompilerInput())"
    else "DragonCompiler.invoke(nativeCompilerInput(),nativeWorldbookText())"
   JSONObject(js.evaluate<String>(source))
  }finally{
   inputJson=null
   rawWorldbook=null
  }
 }
 fun manifest():JSONObject = JSONObject(context.assets.open("engine/manifest.json").bufferedReader().use{it.readText()})
 fun close(){runtime?.close();runtime=null}
}
