import {phaseEditorFields} from '../story-bible/phase-editor.js'

/** Fixed authoring operation templates owned by the prompt registry. */
export function authoringOperation(input={}) {
  const action=input.mode??'discuss',fields=Object.keys(input.outputSchema?.answers??{}),draft={answers:input.dynamicPayload?.authoringDraft??{}}
  const editor=/^P[0-5]$/.test(input.phase??'')?phaseEditorFields(input.phase):[]
  const scaleLabel=input.outputSchema?.answers?.篇幅假设??'正式作品规模'
  const listInstruction=action==='assist'?(editor??[]).filter(f=>f.type==='list'&&Array.isArray(draft?.answers?.[f.key])&&draft.answers[f.key].length).map(f=>`“${f.key}”已有 ${draft.answers[f.key].length} 条，逐条补齐每条的空字段并润色已有文字，返回完整数组，不省略、删除或调换已有条目。${input.phase==='P4'&&f.key==='主线转折'?'同一剧情线的多条转折复用同一编号，不同剧情线才使用不同编号。':f.items.some(i=>/(?:_id|稳定\s*ID|编号)$/.test(i.key))?'已有非空编号必须保留，空编号须生成唯一的新编号。':''}${f.items.some(i=>i.key==='姓名')?'已有姓名保持不变。':''}`).join(''):''
  const storylineInstruction=input.phase==='P4'?'“剧情线”填写简洁自然标题，可以包含空格和标点，不用作编号。“剧情线编号”独立填写安全稳定的编号，例如 ARC-MAIN，使用 1–96 个字母、数字、汉字、下划线或连字符，不含路径、标点或系统保留名。沿用已有编号；同一剧情线的多条转折复用同一编号且标题一致，不同剧情线使用不同编号。':''
  const optionInstruction=(editor??[]).filter(f=>fields.includes(f.key)).flatMap(f=>(f.items??[]).filter(i=>i.options).map(i=>`“${f.key}”的“${i.key}”仅可填写：${i.options.map(o=>`${o}（${i.optionLabels?.[o]??o}）`).join('、')}。根据建立与兑现的阶段选择，沿用已有有效状态，返回英文选项值；伏笔状态不可使用 active、seeded 或 paid 等通用账本状态，尚未发生的伏笔用 planned；没有条目时返回空数组。`)).join('\n')
  const operation=(action==='assist'?`补齐所有空字段，润色已有字段：保持作者事实、稳定编号和引用不变，改善表达及一致性。返回完整可编辑结果，不能使用待作者确认。${input.phase==='P0'?`作品规模已经锁定；篇幅假设只填写 ${scaleLabel}，不能修改卷数、章节数或每单元15章的规则。`:''}`:action==='polish'?'润色当前草稿：保持事实、稳定 ID 和引用不变，只改善表达与一致性；只返回本轮选择的字段。':action==='generate'?'从空白独立生成本阶段表单候选：只以前置正式资料与本轮作者要求为约束，不润色旧候选或旧目标答案，不能用待作者确认作为答案。':'与作者讨论、必要时提出问题，并生成可以编辑的候选。')+listInstruction+storylineInstruction+'\n'+optionInstruction
  return operation
}
