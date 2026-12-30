package com.dragonnovel.android

import kotlinx.coroutines.*
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk=[34])
class NativeTransportTest {
 @Test fun longReasoningDoesNotHideRefusalWhenDisconnected()=runBlocking<Unit>{
  val server=MockWebServer();server.start()
  try{
   val profile=obj("baseUrl" to server.url("v1").toString(),"protocol" to "chat-completion")
   val transport=NativeTransport{if(it=="refused")"MODEL_REFUSAL" else null}
   val output="```markdown\n<think>"+"x".repeat(25000)+"</think>\n<prewrite>plan</prewrite>refused"
   val frame=obj("choices" to org.json.JSONArray().put(obj("delta" to obj("content" to output))))
   server.enqueue(MockResponse().setBody("data: "+frame+"\n\n"))
   try{transport.generate("long",profile,"",obj(),{},{fail("refusal reconnected")});fail("expected refusal")}
   catch(e:TransportFailure){assertEquals("MODEL_REFUSAL",e.errorCode)}
   assertEquals(1,server.requestCount)
  }finally{server.shutdown()}
 }
 @Test fun truncatedTrailerAfterStopKeepsCompleteTextAndUsage()=runBlocking<Unit>{
  val server=MockWebServer();server.start()
  try{
   val profile=obj("baseUrl" to server.url("v1").toString(),"protocol" to "chat-completion")
   val body="""data: {"choices":[{"delta":{"content":"完整正文"},"finish_reason":"stop"}]}

data: {"usage":{"prompt_tokens":72}}

"""
   server.enqueue(MockResponse().setBody(body).setHeader("Content-Length",body.toByteArray().size+20)
    .setSocketPolicy(okhttp3.mockwebserver.SocketPolicy.DISCONNECT_AT_END))
   val result=NativeTransport().generate("trailer",profile,"",obj(),{},{fail("completed answer reconnected")})
   assertEquals("完整正文",result.getString("text"))
   assertEquals(72,result.getJSONObject("usage").getInt("prompt_tokens"))
   assertEquals(1,server.requestCount)
  }finally{server.shutdown()}
 }
 @Test fun splitCacheFramesAndNonStreamingCompletion()=runBlocking<Unit>{
  val server=MockWebServer();server.start()
  try{
   val transport=NativeTransport()
   val profile=obj("baseUrl" to server.url("v1").toString(),"protocol" to "chat-completion")
   val response="""{"choices":[{"message":{"content":"完整正文"},"finish_reason":"stop"}],"usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":80}}}"""
   server.enqueue(MockResponse().setBody(response))
   assertEquals("完整正文",transport.generate("json",profile,"",obj(),{},{}).getString("text"))
   val before="""{"usage":{"input_tokens":10,"cache_read_input_tokens":80,"cache_creation_input_tokens":10}}"""
   server.enqueue(MockResponse().setBody("data: "+before+"\n\ndata: "+response))
   val result=transport.generate("split",profile,"",obj(),{},{})
   assertEquals("完整正文",result.getString("text"))
   val usage=result.getJSONObject("usage")
   assertEquals(100,usage.getInt("prompt_tokens"))
   assertEquals(80,usage.getInt("prompt_cache_hit_tokens"))
   assertFalse(usage.has("cache_creation_input_tokens"))
   assertEquals(2,server.requestCount)
  }finally{server.shutdown()}
 }
 @Test fun incompleteRefusalKeepsPartialOutputAndDoesNotReconnect()=runBlocking<Unit>{
  val server=MockWebServer();server.start()
  try{
   val transport=NativeTransport{if(it=="refused")"MODEL_REFUSAL" else null}
   val profile=obj("baseUrl" to server.url("v1/chat/completions").toString(),"protocol" to "chat-completion")
   server.enqueue(MockResponse().setBody("""data: {"choices":[{"delta":{"content":"refused"}}]}

"""))
   var partial=""
   try{transport.generate("partial",profile,"",obj(),{partial=it},{fail("refusal should not reset")});fail("expected refusal")}
   catch(error:TransportFailure){assertEquals("MODEL_REFUSAL",error.errorCode)}
   assertEquals("refused",partial)
   assertEquals("/v1/chat/completions",server.takeRequest().path)
   assertEquals(1,server.requestCount)
  }finally{server.shutdown()}
 }
 @Test fun streamUsageFallbackOnlyForSpecificParameterAndNullDeltas()=runBlocking{
  val server=MockWebServer();server.start()
  try{
   val transport=NativeTransport()
   val profile=obj("baseUrl" to server.url("v1").toString(),"protocol" to "chat-completion")
   val wire=obj("stream_options" to obj("include_usage" to true),"messages" to org.json.JSONArray())
   server.enqueue(MockResponse().setResponseCode(422).setBody("""{"error":{"param":"stream_options","code":"unknown_parameter"}}"""))
   server.enqueue(MockResponse().setBody("""data: {"choices":[{"delta":{"content":null}}]}

data: {"choices":[{"delta":{"content":"海风"},"finish_reason":"stop"}]}

data: [DONE]

"""))
   val result=transport.generate("fallback",profile,"",wire,{},{})
   assertEquals("海风",result.getString("text"))
   assertTrue(result.getBoolean("streamUsageFallback"))
   assertTrue(server.takeRequest().body.readUtf8().contains("include_usage"))
   assertFalse(server.takeRequest().body.readUtf8().contains("include_usage"))
   assertTrue(wire.has("stream_options"))
   server.enqueue(MockResponse().setResponseCode(400).setBody("""{"error":{"param":"model","message":"unknown parameter: stream_options"}}"""))
   try{transport.generate("model",profile,"",wire,{},{});fail("unrelated errors must not be retried")}catch(e:AppFailure){assertEquals("HTTP_400",e.errorCode)}
   assertEquals(3,server.requestCount)
  }finally{server.shutdown()}
 }
 @Test fun `zero placeholder preserves cache hits but explicit zero overrides them`()=runBlocking{
  val server=MockWebServer();server.start()
  try{
   val transport=NativeTransport();val profile=obj("baseUrl" to server.url("v1").toString(),"protocol" to "chat-completion")
   val reported="data: {\"usage\":{\"prompt_tokens\":100,\"prompt_cache_hit_tokens\":80}}\n\n"
   for(input in listOf(0,100)){
    server.enqueue(MockResponse().setBody(reported+"data: {\"usage\":{\"prompt_tokens\":$input,\"prompt_tokens_details\":{\"cached_tokens\":0},\"completion_tokens\":10,\"total_tokens\":${input+10}},\"choices\":[{\"delta\":{\"content\":\"正文\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"))
    val usage=transport.generate("usage-$input",profile,"",obj(),{},{}).getJSONObject("usage")
    assertEquals(100,usage.getInt("prompt_tokens"));assertEquals(110,usage.getInt("total_tokens"));assertEquals(if(input==0)80 else 0,usage.getInt("prompt_cache_hit_tokens"))
   }
   server.enqueue(MockResponse().setBody("data: {\"choices\":[{\"delta\":{\"refusal\":\"Denied\"}}]}\n\n"))
   try{transport.generate("refusal",profile,"",obj(),{},{});fail("refusal must terminate")}catch(error:AppFailure){assertEquals("MODEL_REFUSAL",error.errorCode)}
   assertEquals(3,server.requestCount)
  }finally{server.shutdown()}
 }
 @Test fun `short model catalog and multiline Chinese SSE are parsed without extra reads`()=runBlocking{
  val server=MockWebServer();server.start()
  try{
   val p=obj("baseUrl" to server.url("v1").toString(),"protocol" to "chat-completion","timeout" to 15)
   server.enqueue(MockResponse().setBody("{\"data\":[{\"id\":\"model-1\"}]}"))
   assertEquals("model-1",NativeTransport().models(p,"").getJSONArray("data").getJSONObject(0).getString("id"))
   server.enqueue(MockResponse().setHeader("Content-Type","text/event-stream").setBody("data: {\"choices\":[\ndata: {\"delta\":{\"content\":\"银龙🐉\"}}]}\r\n\r\ndata: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"))
   val result=NativeTransport().generate("test",p,"",obj("messages" to org.json.JSONArray()),{},{});assertEquals("银龙🐉",result.getString("text"));assertEquals(2,server.requestCount)
  }finally{server.shutdown()}
 }
 @Test fun `authentication failure never retries and output limit never publishes`()=runBlocking{
  val server=MockWebServer();server.start()
  try{
   val p=obj("baseUrl" to server.url("v1").toString(),"protocol" to "chat-completion","timeout" to 15)
   server.enqueue(MockResponse().setResponseCode(401))
   try{NativeTransport().generate("auth",p,"",obj("messages" to org.json.JSONArray()),{},{});fail("must reject authentication")}catch(e:AppFailure){assertEquals("HTTP_401",e.errorCode)}
   assertEquals(1,server.requestCount)
   server.enqueue(MockResponse().setBody("data: {\"choices\":[{\"delta\":{\"content\":\"未写完的正文\"},\"finish_reason\":\"length\"}]}\n\ndata: [DONE]\n\n"))
   try{NativeTransport().generate("limit",p,"",obj("messages" to org.json.JSONArray()),{},{});fail("must preserve incomplete output without publication")}catch(e:AppFailure){assertEquals("INCOMPLETE_RESULT",e.errorCode)}
   assertEquals(2,server.requestCount)
  }finally{server.shutdown()}
 }
 @Test fun `retry usage stays partial cancellation stops retries and unexpected tools are rejected`()=runBlocking{
  val server=MockWebServer();server.start();val transport=NativeTransport();val p=obj("baseUrl" to server.url("v1").toString(),"protocol" to "chat-completion","timeout" to 15)
  try{
   server.enqueue(MockResponse().setResponseCode(503).setHeader("Retry-After","0"))
   server.enqueue(MockResponse().setBody("data: {\"choices\":[{\"delta\":{\"content\":\"完成\"},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":20,\"completion_tokens\":10,\"total_tokens\":30}}\n\ndata: [DONE]\n\n"))
   val result=transport.generate("retry",p,"",obj("messages" to org.json.JSONArray()),{},{});assertEquals(2,result.array("attemptUsages").length());assertEquals(1,result.getJSONObject("usage").getInt("unknownAttempts"));assertTrue(result.getJSONObject("usage").getBoolean("partial"));assertEquals(30,result.getJSONObject("usage").getInt("total_tokens"))
   server.enqueue(MockResponse().setSocketPolicy(okhttp3.mockwebserver.SocketPolicy.NO_RESPONSE))
   val waiting=async{try{transport.generate("cancelled",p,"",obj("messages" to org.json.JSONArray()),{},{});"returned"}catch(e:AppFailure){e.errorCode}}
   withTimeout(3000){while(server.requestCount<3)delay(10)};transport.cancel("cancelled");assertEquals("CANCELLED",withTimeout(3000){waiting.await()});delay(1100);assertEquals(3,server.requestCount)
   val tool=obj("choices" to org.json.JSONArray().put(obj("delta" to obj("tool_calls" to org.json.JSONArray().put(obj("index" to 0,"function" to obj("name" to "submit_preparation_result","arguments" to "{}")))),"finish_reason" to "tool_calls")))
   server.enqueue(MockResponse().setBody("data: $tool\n\ndata: [DONE]\n\n"));try{transport.generate("tools",p,"",obj("messages" to org.json.JSONArray()),{},{});fail("unrequested result channel")}catch(e:AppFailure){assertEquals("RESULT_CHANNEL",e.errorCode)}
   val malformed="{\"cards\":["
   val fn=tool.array("choices").getJSONObject(0).getJSONObject("delta").array("tool_calls").getJSONObject(0).getJSONObject("function")
   fn.put("arguments",malformed)
   server.enqueue(MockResponse().setBody("data: $tool\n\ndata: [DONE]\n\n"))
   val wire=obj("tools" to org.json.JSONArray().put(obj("function" to obj("name" to "submit_preparation_result"))))
   var retained=""
   try{transport.generate("tool-json",p,"",wire,{retained=it},{});fail("invalid tool JSON was accepted")}
   catch(e:TransportFailure){assertEquals("RESULT_JSON",e.errorCode);assertFalse(e.retryTerminal)}
   assertEquals(malformed,retained);assertEquals(5,server.requestCount)
  }finally{server.shutdown()}
 }

}
