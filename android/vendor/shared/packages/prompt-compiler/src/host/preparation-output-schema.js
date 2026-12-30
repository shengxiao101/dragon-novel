/** Shared output identities; this module owns no prompt text or workflow state. */
export const PREPARATION_OUTPUT_TYPES=Object.freeze({P0:'direction',P1:'story',P2:'character',P3:'world',P4:'volume-outline',P5:'unit',P6:'chapter-collection'})
export const CHAPTERS_PER_COLLECTION=15
export function chapterCollectionExample(unit=1) {
  return {type:PREPARATION_OUTPUT_TYPES.P6,number:unit,title:'单元章节卡名称',content:'单元摘要',chapters:[{number:(unit-1)*CHAPTERS_PER_COLLECTION+1,title:'章名',content:'本章具体设定'}]}
}
