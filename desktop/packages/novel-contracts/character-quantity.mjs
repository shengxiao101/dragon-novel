/** P2 counts are author preferences, never candidate acceptance limits. */
export function characterQuantityReference(count){
 return Number.isInteger(count)&&count>0?`按需生成（参考约${count}人，可多可少）`:'按本卷剧情与已有角色按需生成，数量不限于固定批次'
}
export function characterQuantityInstructions(input={}){
 return input.mode==='extract'
  ?'按来源中实际存在的独立人物逐人提取，不按参考数量筛掉来源人物，不凑数；逐人附原文证据，缺失字段留空。'
  :`${characterQuantityReference(input.count)}。优先补充本卷确有剧情作用的独立人物，不重复已保存人物，不为凑数量制造角色。若当前无需新增人物，返回 cards:[] 并在 discussion 说明原因；新增构思标记 adapted，不伪造来源证据。`
}
