import {extractGeneratedProse} from '../novel-domain/legacy/src/host/prose-validation-local.js'
import {responseRefusalCode} from '../novel-contracts/model-response.mjs'

function startsStructuredResponse(text){
  const opening=text.trimStart()
  if(/^\{\s*(?:["}]|$)/u.test(opening))return true
  if(!opening.startsWith('['))return false
  const first=opening.slice(1).trimStart()
  return /^(?:["\[{]|\]\s*$|$)/u.test(first)||/^(?:-?\d+(?:\.\d*)?(?:[eE][+-]?\d*)?|true|false|null)\s*(?:,|\]\s*$|$)/u.test(first)
}

// Display-only progress: no journal, runtime checkpoint or formal prose write.
// Keep one current chapter per project; completed chapters come from the store.
export function createProseProgress({emit,interval=200}={}){
  const latest=new Map(),sessions=new Map();let sequence=0,disposed=false
  const deliver=(projectId,value,owner)=>{
    if(disposed||sessions.get(projectId)!==owner)return
    const data={...value,sequence:++sequence};latest.set(projectId,data)
    try{const result=emit?.({projectId,type:'prose-progress',sequence:data.sequence,data});result?.catch?.(()=>{})}catch{/* Losing a view cannot fail generation. */}
  }
  return {
    begin(projectId,input){
      if(!projectId||!input.auditJobId||!['prose','prose-validation'].includes(input.kind)||disposed)return null
      const validation=input.kind==='prose-validation',previous=latest.get(projectId)
      sessions.get(projectId)?.()
      let raw='',timer,ended=false,changed=false
      const validationBody=validation&&typeof input.validationInput?.text==='string'?input.selection?input.selection.text:input.validationInput.text:null
      let state={jobId:input.auditJobId,volume:input.volume,number:input.number,stage:validation?'validating':'generating',text:validationBody??(validation&&previous?.jobId===input.auditJobId&&previous.volume===input.volume&&previous.number===input.number?previous.text:''),active:true}
      const visible=()=>{
        let body=raw.trimStart()
        // An incomplete reasoning/fence opener must never flash in the editor.
        if(body.startsWith('<')&&!body.includes('>'))return ''
        body=extractGeneratedProse(raw,{preserveLeadingWhitespace:!!input.continuation,preserveTrailingWhitespace:true})
        if(/^\s*```[^\n]*$/.test(body)||/^\s*```json(?:\s|$)/i.test(body))return ''
        body=body.replace(/^\s*```(?:text|markdown)?[ \t]*\r?\n/i,'').replace(/\r?\n```\s*$/,'')
        body=extractGeneratedProse(body,{preserveLeadingWhitespace:!!input.continuation,preserveTrailingWhitespace:true})
        // A bracketed title or stage direction can be ordinary prose.
        if(body.trimStart().startsWith('<')&&!body.includes('>')||['`','``'].includes(body.trim())||startsStructuredResponse(body))return ''
        if(responseRefusalCode(body))return ''
        if(!body)return ''
        body=(responseRefusalCode(input.continuation)?'':input.continuation??'')+body
        return input.selection?input.selection.text.slice(0,input.selection.from)+body+input.selection.text.slice(input.selection.to):body
      }
      const flush=()=>{clearTimeout(timer);timer=undefined;if(!changed||ended||disposed)return;changed=false;const text=visible();if(text!==state.text){state={...state,text};deliver(projectId,state,cancel)}}
      const cancel=()=>{ended=true;clearTimeout(timer);if(sessions.get(projectId)===cancel)sessions.delete(projectId)};sessions.set(projectId,cancel)
      deliver(projectId,state,cancel)
      return {
        chunk(chunk){
          if(ended)return
          if(chunk.requestReset){
            clearTimeout(timer);timer=undefined;raw='';changed=false
            state={...state,text:validation?state.text:'',reasoning:false,reconnect:chunk.reconnect?.attempt}
            deliver(projectId,state,cancel)
          }
          if(chunk.reasoningStarted&&!state.reasoning&&!chunk.text){
            state={...state,reasoning:true};deliver(projectId,state,cancel)
          }
          if(chunk.text&&state.reasoning){
            state={...state,reasoning:false}
            if(validation)deliver(projectId,state,cancel)
          }
          if(validation)return
          if(chunk.text){raw+=chunk.text;changed=true;if(!timer){timer=setTimeout(flush,interval);timer.unref?.()}}
          if(chunk.finish_reason==='content_filter'){raw='';changed=true}
        },
        end(error,cancelled=false){
          if(ended)return
          if(!validation&&['CONTENT_FILTER','MODEL_REFUSAL','MODEL_INPUT_MISSING'].includes(error?.code)){raw='';changed=true}
          flush();if(ended)return
          state={...state,active:false,stage:cancelled?'cancelled':error?'failed':validation?'validated':'generated'};deliver(projectId,state,cancel);cancel()
        }
      }
    },
    isStreaming(projectId){return sessions.has(projectId)},
    read({projectId,jobId,volume,number}){const value=latest.get(projectId);return value&&value.jobId===jobId&&value.volume===volume&&value.number===number?value:null},
    clear(projectId){sessions.get(projectId)?.();latest.delete(projectId)},
    dispose(){disposed=true;for(const cancel of sessions.values())cancel();latest.clear()}
  }
}
