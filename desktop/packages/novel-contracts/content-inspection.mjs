/** Pure counting and Markdown ranges shared by validation, reports and repair. */
export const unicodeLength=value=>Array.from(String(value??'').replace(/\s/gu,'')).length
const escape=value=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
export function blueprintFieldRanges(text,name){
 return [...text.matchAll(new RegExp(`^###\\s+${escape(name)}\\s*$`,'gmu'))].map(match=>{
  const bodyStart=match.index+match[0].length,rest=text.slice(bodyStart),next=/^###\s+[^\r\n]+|^##\s+[^\r\n]+/m.exec(rest)
  return {title:name,level:3,start:match.index,bodyStart,end:next?bodyStart+next.index:text.length}
 })
}
export function planningFieldRanges(text){
 const matches=[...text.matchAll(/^#{1,6}[ \t]*([^\r\n#]+?)[ \t]*#*[ \t]*$/gmu)]
 return matches.map((match,i)=>({title:match[1].trim(),start:match.index,bodyStart:match.index+match[0].length,end:matches[i+1]?.index??text.length}))
}
