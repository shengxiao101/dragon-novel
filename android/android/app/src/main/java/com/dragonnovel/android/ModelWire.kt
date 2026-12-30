package com.dragonnovel.android

import org.json.JSONObject

internal object ModelWire {
 fun body(wire:JSONObject, textProtocol:Boolean=wire.has("prompt")):JSONObject =
  wire.selectExcept("metadata","protocol",if(textProtocol)"messages" else "prompt").put("stream",true)
}
