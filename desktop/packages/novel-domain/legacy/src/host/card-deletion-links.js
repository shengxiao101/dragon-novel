import {listWorldbooks,loadWorldbook,WORLDBOOK_DIR_RELATIVE,WORLDBOOK_REVISION_DIGITS} from '../compat/worldbook-import.js'
import {jsonText} from '../lib/json.js'

/** Prepare new revisions without publishing them ahead of the card transaction. */
export function deletedCardLinkWrites(root,cards){
  const paths=new Set(cards.map(card=>card.sourcePath).filter(Boolean))
  const writes=[]
  for(const {bookId,revision:previous,unreadable} of listWorldbooks(root)){
    if(unreadable)continue
    const book=loadWorldbook(root,bookId,previous)
    const entries=book.entries.filter(entry=>!paths.has(entry.derived?.objectPath))
    if(entries.length===book.entries.length)continue
    const revision=previous+1
    const dir=`${WORLDBOOK_DIR_RELATIVE}/${bookId}`
    const stem='r'+String(revision).padStart(WORLDBOOK_REVISION_DIGITS,'0')
    const rawFile=stem+'.raw.txt',normalizedFile=stem+'.json'
    // Match saveWorldbook's original/normalized pair. Runtime absolute paths
    // belong to the reader, never to the new revision or the transaction.
    const {rawOriginal,files,...record}=book
    const normalized={...record,revision,rawFile,normalizedFile,entries,
      entryKeys:entries.map(entry=>entry._plugin.key),
      entryIndex:Object.fromEntries(entries.map(entry=>[entry._plugin.key,entry])),
      edits:[...(book.edits??[]),{at:new Date().toISOString(),kind:'source-deleted'}]}
    writes.push({path:dir+'/'+rawFile,text:rawOriginal,expectedHash:null},
      {path:dir+'/'+normalizedFile,text:jsonText(normalized),expectedHash:null})
  }
  return writes
}
