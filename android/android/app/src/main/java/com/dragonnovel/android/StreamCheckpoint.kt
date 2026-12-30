package com.dragonnovel.android

import android.os.SystemClock

/** Persist the first text and periodic checkpoints without rewriting the request snapshot. */
internal class StreamCheckpoint {
 private var savedLength=0
 private var savedAt=0L

 fun shouldSave(text:String):Boolean {
  if(text.length==savedLength)return false
  val now=SystemClock.elapsedRealtime()
  if(savedLength>0&&text.length-savedLength<65536&&now-savedAt<1000)return false
  savedLength=text.length
  savedAt=now
  return true
 }

 fun reset(){savedLength=0;savedAt=0}
}
