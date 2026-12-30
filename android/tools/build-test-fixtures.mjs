import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {PREPARATION_BLUEPRINTS} from '../vendor/shared/packages/novel-contracts/preparation-blueprints.mjs';
import {BLUEPRINT_V2,nonWhitespaceUnicodeLength} from '../vendor/shared/packages/novel-contracts/blueprint-contract.mjs';
import {planningSectionTemplate} from '../vendor/shared/packages/novel-contracts/planning-card-contract.mjs';
const out=resolve(import.meta.dirname,'../android/app/src/test/resources');mkdirSync(out,{recursive:true});
const reply=phase=>({cards:PREPARATION_BLUEPRINTS[phase].slots.map(slot=>{
 const schema=BLUEPRINT_V2[slot.id];let content=schema.sections.map(section=>`## ${section}\n`+(section==='结构化登记'?Object.entries(schema.minimums).map(([field,min])=>`### ${field}\n${'具体设定'.repeat(Math.ceil(min/4))}`).join('\n'):'本作全书的明确创作意图。')).join('\n');
 while(nonWhitespaceUnicodeLength(content)<schema.minChars/2)content+='具体、可执行的作者设定。';
 return {slot:slot.id,title:slot.title,status:'candidate',authority:'ai',content};}),plots:[],discussion:'待作者确认'});
const planning=phase=>[...planningSectionTemplate(phase).matchAll(/^### (.+)$/gmu)].map(m=>`### ${m[1]}\n${'银龙在海岸调查来信的来源，并沿线索寻找具体的见证人，选择继续前行。'.repeat(8)}`).join('\n');
const fixtures={P0:reply('P0'),P1:reply('P1'),P4:{cards:[{title:'雾海第一卷',type:'volume-outline',content:planning('P4')}],plots:[]},P5:{cards:[{title:'海岸来信',type:'unit',number:1,content:planning('P5')}],plots:[]},P6:{cards:[{title:'海岸十五章',type:'chapter-collection',number:1,content:'银龙沿着海岸调查来信的来源，依次寻找可靠的见证人。'.repeat(15),chapters:Array.from({length:15},(_,i)=>({number:i+1,title:`海岸调查${i+1}`,content:planning('P6')}))}],plots:[]},prose:'晨雾贴着海面缓缓流动，银龙将来信收进袖中，沿着昨夜留下的足迹走向岸边的灯塔。'.repeat(70)};
writeFileSync(join(out,'generation-fixtures.json'),JSON.stringify(fixtures));
console.log('隔离测试候选已生成；仅放入 test/resources，不进入 APK。');
