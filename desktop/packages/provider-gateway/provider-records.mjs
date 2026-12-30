/** Persisted provider/model projection. No UI, network or credential access. */
export const MAX_CONFIGURED_MODELS=128
export const DEFAULT_MODEL_CONTEXT=1_000_000
export const DEFAULT_MODEL_OUTPUT=250_000
export const MAX_MODEL_TOKENS=1_000_000_000

export function defaultModelOutput(contextLimit){
  return DEFAULT_MODEL_OUTPUT<contextLimit?DEFAULT_MODEL_OUTPUT:Math.max(1,Math.floor(contextLimit/4))
}

export function upgradeProviderRecords(document) {
  const doc=structuredClone(document)
  doc.providers??=[]
  for(const profile of doc.profiles) {
    if(profile.limitSources?.contextLimit==='default'&&profile.outputReserve<DEFAULT_MODEL_CONTEXT)profile.contextLimit=DEFAULT_MODEL_CONTEXT
    if(profile.limitSources?.outputReserve==='default')profile.outputReserve=defaultModelOutput(profile.contextLimit)
    let provider=doc.providers.find(item=>item.id===profile.providerId)
    if(!provider) {
      // Never merge accounts solely because their endpoint happens to match.
      provider={id:profile.id,name:profile.name,baseUrl:profile.baseUrl,protocol:profile.protocol??'chat-completion',credentialId:profile.credentialId??profile.id}
      doc.providers.push(provider)
    }
    Object.assign(profile,{providerId:provider.id,credentialId:provider.credentialId})
  }
  for(const provider of doc.providers){
    provider.protocol??=doc.profiles.find(profile=>profile.providerId===provider.id)?.protocol??'chat-completion'
    for(const profile of doc.profiles)if(profile.providerId===provider.id)profile.protocol=provider.protocol
  }
  doc.version=2
  return doc
}

export function removedModelReferences(doc,ids) {
  const removed=new Set(ids),references=[]
  for(const [task,id] of Object.entries(doc.defaults))if(removed.has(id))references.push({scope:'default',task,id})
  for(const [root,tasks] of Object.entries(doc.works))for(const [task,id] of Object.entries(tasks))if(removed.has(id))references.push({scope:'work',root,task,id})
  return references
}
