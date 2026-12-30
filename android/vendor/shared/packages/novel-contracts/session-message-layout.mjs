/** Historical host layout. Keep v1 unchanged for frozen request replay. */
export function sessionMessageLayout(messages) {
  const systems=messages.filter(message=>message.role==='system')
  if(!systems.length||systems.length===1&&messages[0]?.role==='system')return messages
  return [{role:'system',content:systems.map(message=>message.content).join('\n\n')},...messages.filter(message=>message.role!=='system')]
}

/** Direct-API compatibility without hoisting request-local instructions.
 * Tail messages retain their role and relative position. Matching by content
 * also covers strict worldbook placement, which creates new message objects.
 */
export function cacheAwareSystemLayout(messages,tailMessages) {
  const key=message=>JSON.stringify([message.role,message.name??null,message.content])
  const tail=new Set(tailMessages.map(key))
  const systems=messages.filter(message=>message.role==='system'&&!message.name&&!tail.has(key(message)))
  if(!systems.length)return messages
  const selected=new Set(systems)
  if(systems.length===1&&messages[0]===systems[0])return messages
  return [{role:'system',content:systems.map(message=>message.content).join('\n\n')},...messages.filter(message=>!selected.has(message))]
}
