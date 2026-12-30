package com.dragonnovel.android

import org.json.JSONObject

/** Owned by the engine dispatcher; progress is never written to the journal. */
internal class LiveProse(private val emit: (JSONObject) -> Unit) {
 private val latest = LinkedHashMap<String, JSONObject>()
 private var sequence = 0L

 fun update(job: JSONObject, task: JSONObject, stage: String, text: String) {
  val project = job.getString("projectId")
  val id = job.getString("id")
  val volume = task.getString("volume")
  val number = task.getInt("number")
  val limit = 65536
  val end = minOf(text.length, limit).let { if (it < text.length && Character.isHighSurrogate(text[it - 1])) it - 1 else it }
  val display = text.substring(0, end)
  val previous = latest[project]
  if (previous?.optString("jobId") == id && previous.optString("volume") == volume &&
      previous.optInt("number") == number && previous.optString("stage") == stage &&
      previous.optString("text") == display && previous.optBoolean("truncated") == (end < text.length)) return
  val data = obj("jobId" to id, "volume" to volume, "number" to number, "stage" to stage,
    "text" to display, "truncated" to (end < text.length), "sequence" to ++sequence)
  latest.remove(project)
  latest[project] = data
  if (latest.size > 8) latest.remove(latest.keys.first())
  val previousText=previous?.optString("text")
  val incremental=previousText!=null&&previous.optString("jobId")==id&&previous.optString("volume")==volume&&
   previous.optInt("number")==number&&previous.optString("stage")==stage&&display.startsWith(previousText)
  val event=if(incremental)data.selectExcept("text")
   .put("previousSequence",previous!!.getLong("sequence")).put("append",display.substring(previousText!!.length)) else data
  try { emit(obj("projectId" to project, "type" to "prose-progress", "data" to event)) } catch (_: Exception) {}
 }

 fun read(input: JSONObject): JSONObject {
  val found = latest[input.getString("projectId")]?.takeIf {
   it.optString("jobId") == input.optString("jobId") && it.optString("volume") == input.optString("volume") &&
    it.optInt("number") == input.optInt("number")
  }
  return obj("progress" to found)
 }
}
