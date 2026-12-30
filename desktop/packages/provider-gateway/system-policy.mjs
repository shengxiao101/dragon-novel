import {resolveSystemPolicy} from '../novel-contracts/prompt-layout-policy.mjs'

const route=value=>({baseUrl:new URL(value.baseUrl).href.replace(/\/$/,''),model:String(value.model).trim(),protocol:value.protocol??'chat-completion'})
/** Declarations apply only to the exact endpoint/model/protocol, never aliases. */
export function boundSystemPolicy(profile){
  const value=profile.systemPolicy
  if(!value||value.semantics==='unknown')return resolveSystemPolicy()
  const current=route(profile),binding=value.binding
  if(!binding||Object.keys(current).some(key=>binding[key]!==current[key]))return resolveSystemPolicy()
  return {...resolveSystemPolicy(value),binding:current}
}
