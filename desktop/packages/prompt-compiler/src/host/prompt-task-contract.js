import {characterQuantityInstructions} from '../../../novel-contracts/character-quantity.mjs'
import {chapterCollectionExample} from './preparation-output-schema.js'
import { PREPARATION_BLUEPRINTS } from '../lib/preparation-blueprints.js'
import { concreteCharacterContract } from './preparation-character-contract.js'
import { blueprintStructureInstructions, blueprintV2For } from '../lib/blueprint-contract.js'
import { planningSectionTemplate, PLANNING_CARD_MIN_CHARS, planningMinimumChars } from '../lib/planning-card-contract.js'

/** Build only the task-specific contract for block ⑪. */
export function preparationTaskContract(request = {}) {
  const phase = request.phase
  const blueprint = [1,2].includes(request.blueprintVersion) ? PREPARATION_BLUEPRINTS[phase] : null
  const example = phase === 'P2'
    ? '{"discussion":"说明新增构思和来源保留项","cards":[{"title":"人物姓名","content":"与 state 一致的人物资料 Markdown","origin":"extracted或adapted","evidence":[],"plotRefs":[],"plan":"仅写未来计划，可空","authorNotes":{"notes":"作者说明，可空","secrets":"仅作者掌握的秘密，可空"},"state":{"name":"人物姓名","identity":"个人身份、所属与职责","appearance":"可辨认的外貌与衣着","personality":"性格、行为习惯及内在矛盾","motivation":"个人目标、原因与打算","currentCondition":"卷开始前所处位置、困境与行动条件","pastEvents":"","aliases":[],"abilities":[],"resources":[],"relationships":[],"knowledge":[],"customFields":{}}}],"plots":[]}'
    : '{"discussion":"说明","cards":[{"title":"名称","content":"可自由编辑的Markdown内容","number":1,"key":"本批临时标识","parent":"父节点临时标识或现有ID","origin":"extracted或adapted","evidence":["来源中的连续原文摘录，不添加字段前缀"]}],"plots":[]}'
  let instructions = `当前为${phase}，只做正文前准备。返回JSON：${example}。仅单元和章节需要number，仅世界树需要key/parent。所有内容是准备意图，不是已发生正文事实。不要强制秘密、代价、钩子、量化状态变化或画像。`
  if (phase === 'P0') instructions += '生成全书方向卡，保留作者创作自由。'
  if (phase === 'P1') instructions += '生成全书故事构想和粗略主线，不生成八卷的详细剧情。'
  if (phase === 'P2') {
    instructions += `为当前卷创建不同身份的独立人物与关系，每个候选附完整 state 对象。数组字段 aliases/abilities/resources/knowledge 为文字数组，relationships 为 {targetCharacterId,description} 数组，不编造人物ID。${characterQuantityInstructions(request)}关键情节在 plots 中只写一次，每项包含唯一 id、title、content、status（background/material/planned）。每个人物的 plotRefs 数组只列与其相关的情节 id，没有则填 []。`
    if (request.source) instructions += '从描述、性格、情境、开场、示例、注释和混合字段中语义提取人物与相关关键情节；剔除聊天运行指令。根据第⑨块提供的{{user}}映射处理用户身份。备用开场是互斥分支，不合并为历史。不要复制整张酒馆卡，不导入整个内嵌世界书。'
  }
  if (phase === 'P3') instructions += '增量扩展全书世界树，复用已有节点；按本卷需要生成世界条目，可自由定义地点、规则、势力、历史。'
  if (phase === 'P2') instructions += '本阶段 cards 只能包含独立人物，title 为人物姓名或独有称呼；世界树根节点、故事构想、卷纲、单元和章节计划不能作为人物返回，也不能要求执行其他阶段的结构规划。P2 不使用 key/parent/number。state 的 name/identity/appearance/personality/motivation/pastEvents/currentCondition 必须为文字；pastEvents 是多行经历文字，不是数组。customFields 为文字键值对象。'
  if (phase === 'P4') instructions += '生成当前卷卷纲，使用此前已采纳实际结尾作为起点，未写内容保持可调整。'
  if (phase === 'P5') instructions += '每15章一个单元，生成本卷单元卡，不预制未来卷。'
  if (phase === 'P6') instructions += '每个单元生成一张单元章节卡；每张卡内部必须包含该单元完整15章的具体设定，不生成独立章节子卡或额外卡片。'
  if (blueprint) {
    const slots = request.polishTargets ? blueprint.slots.filter(s => request.polishTargets.some(t => t.slot === s.id)) : blueprint.slots
    const blueprintExample = { discussion: '简短创作说明与待定问题', cards: slots.map(s => ({ slot: s.id, title: s.title, status: 'candidate', authority: 'ai', revision: 1, dependsOn: [], decisionRefs: [], impactNotes: [], content: `# ${s.title}\n## 卡片职责\n### ${Object.keys(blueprintV2For(s.id)?.minimums ?? {字段: 0})[0]}\n${s.hint}` })), plots: [] }
    instructions = `当前为 ${phase} 全书准备，严格生成固定 ${slots.length} 张用途卡，每种用途恰好一张。返回 JSON：${JSON.stringify(blueprintExample)}。slot 必须使用示例的稳定标识，标题可结合作品命名。每张完整表达自己的职责，避免重复其他卡牌全文。${slots.map(s => `${s.id}：${s.hint}`).join('；')}。${request.blueprintMode === 'polish' ? '只润色本次给定的已保存卡牌，不补齐未保存的用途，保留作者要求与待定项；没有新要求不擅自改变已确认方向。' : '只依据作者要求、背景设定和已确认上游规划，从空白独立生成完整一套新候选。本阶段旧方案不作为创作依据。'} 所有内容为创作意图，不是已发生事实；作者明确要求待定的内容继续留白；作者未限定的创作空间可以提出具体候选策略，标明为候选，不视为已发生事实。不生成详细分卷剧情、正式人物档案、世界条目或章节正文。独立生成P1时，支线尚未明确仍返回支线布局卡，记录待定与留白。${request.blueprintSchemaVersion >= 2 ? slots.map(s => blueprintStructureInstructions(s.id)).join('\n') : ''}`
  }
  if (request.workStructure) instructions += `作品篇幅：共${request.workStructure.volumeCount}卷，每卷${request.workStructure.chapterCount}章；每15章为一个单元。这是作者确认的结构，不得另行推测预计规模。`
  if (request.planningVersion === 1) {
    if (phase === 'P3') instructions = '当前为 P3 世界书条目，只做正文前准备。返回 JSON：{"discussion":"说明","cards":[{"type":"world","title":"条目名称","content":"世界设定 Markdown","key":"本批节点标识","parent":null}],"plots":[]}。cards 只包含 type:"world" 的地点、规则、势力、物品或历史条目，复用已有世界节点。人物姓名、个人档案、身份经历、性格、外貌、人物关系表和角色卡一律留给 P2，不返回角色相关条目。不生成其他阶段的计划或正文。全部资料是背景或创作意图，不能把未来计划作为已发生历史。'
    if (phase === 'P4') instructions += request.planningSchemaVersion===1
      ? `本次 cards 严格只返回一张 type:"volume-outline" 的当前卷卷纲卡；不要附世界、角色、单元、章节或情节素材卡。plots 必须为空，不使用 number/key/parent。content 必须按以下标题完整填写，每项写具体信息而非重复标题：\n${planningSectionTemplate('P4')}每个标题下原最低要求20个非空白字符，当前校验按50%执行，至少写${Math.ceil(20 * 0.5)}个；待定与留白确无事项时可写“无”。原最低总量为${PLANNING_CARD_MIN_CHARS.P4}个 Unicode 字符，当前校验至少${planningMinimumChars('P4')}个，通常控制在1800–3500字；只规划当前卷，不复述全书总纲，不把未发生计划写成既成事实。`
      : '本次 cards 严格只返回一张 type:"volume-outline" 的当前卷卷纲卡；不要附世界、角色、单元、章节或情节素材卡。plots 必须为空，不使用 number/key/parent。'
    if (phase === 'P5') instructions = request.planningSchemaVersion===1
      ? `当前为 P5。当前卷 ${request.volume} 共${request.workStructure.chapterCount}章，严格返回${request.count}张 type:"unit" 单元卡，number 只能为 ${(request.unitNumbers ?? Array.from({ length: request.count }, (_, i) => i + 1)).join(',')}。每个单元完整对应15章，第n单元覆盖第(15n-14)至15n章，不允许尾单元不足15章。每张卡的content必须按以下标题填写，事件链写3–6个有因果关系的阶段，不要展开成15条逐章摘要：\n${planningSectionTemplate('P5')}每个标题下原最低要求20个非空白字符，当前校验按50%执行，至少写${Math.ceil(20 * 0.5)}个；待定事项确无事项时可写“无”。原最低总量为${PLANNING_CARD_MIN_CHARS.P5}个 Unicode 字符，当前校验每张至少${planningMinimumChars('P5')}个，通常控制在1000–1800字；关联当前卷P4目标，但不要重复卷纲全文。不得生成其他类型卡或正文。JSON：{"discussion":"说明","cards":[{"type":"unit","number":1,"title":"单元名称","content":"单元规划 Markdown"}],"plots":[]}。`
      : `当前为 P5。当前卷 ${request.volume} 共${request.workStructure.chapterCount}章，严格返回${request.count}张 type:"unit" 单元卡，number 只能为 ${(request.unitNumbers ?? Array.from({ length: request.count }, (_, i) => i + 1)).join(',')}。每个单元完整对应15章，第n单元覆盖第(15n-14)至15n章，不允许尾单元不足15章。每张写单元目标、主要事件、推进与结尾承接；不生成其他类型卡或正文。JSON：{"discussion":"说明","cards":[{"type":"unit","number":1,"title":"单元名称","content":"单元规划 Markdown"}],"plots":[]}。`
    if (phase === 'P6') {
      if(request.planningSchemaVersion!==1){
        instructions = `当前为 P6 单元章节卡。当前卷 ${request.volume}，每单元15章。本次严格返回${(request.unitNumbers??[]).length}张 type:"chapter-collection" 卡，number 只能为 ${(request.unitNumbers??[]).join(',')}（单元编号，不是章号）。每张卡必须包含完整15章，章号连续、无遗漏、不重复。依据当前卷正式卷纲和对应P5单元卡，为每章写具体场景、出场人物、事件推进、关系或状态变化、与前后章的承接和待定事项；content只写单元摘要，chapters写逐章设定。不写正文，不生成其他卡片，plots必须为空。JSON：${JSON.stringify({discussion:'说明',cards:[chapterCollectionExample((request.unitNumbers??[1])[0])],plots:[]})}。`
      } else {
      const numbers = request.unitNumbers ?? Array.from({ length: request.count }, (_, i) => i + 1)
      const chapterContent = planningSectionTemplate('P6')
      const example = chapterCollectionExample(numbers[0])
      example.content = `### 单元摘要\n${'说明本单元承接的卷级目标、承担的叙事作用，以及结束时形成的新局面。'.repeat(5)}`
      example.chapters[0].content = chapterContent
        instructions = `当前为 P6 单元章节卡。当前卷 ${request.volume}，每单元15章。本次严格返回${numbers.length}张 type:"chapter-collection" 卡，number 只能为 ${numbers.join(',')}（单元编号，不是章号）。每张卡必须包含完整15章，第n单元章号为(15n-14)至15n，连续、无遗漏、不重复。依据当前卷正式卷纲和对应P5单元卡，content只写单元摘要，原最低要求${PLANNING_CARD_MIN_CHARS.P6_SUMMARY}个字符，当前校验至少${planningMinimumChars('P6_SUMMARY')}个；chapters中每章content严格按以下标题写作：\n${chapterContent}每章原最低要求${PLANNING_CARD_MIN_CHARS.P6_CHAPTER}个字符，当前校验至少${planningMinimumChars('P6_CHAPTER')}个，通常140–220字。每个标题下面原最低要求20个非空白字符，当前校验至少${Math.ceil(20 * 0.5)}个；“待定项”若确实没有可写“无”。人物引用已有角色姓名或稳定身份，不编造角色ID。写清承接和实际结果，不要求每章都出现秘密、代价、钩子或量化变化。不写小说正文，不生成独立chapter子卡或额外卡片，plots必须为空。JSON：${JSON.stringify({discussion:'说明',cards:[example],plots:[]})}。`
      }
    }
  }
  if (phase === 'P2') instructions += concreteCharacterContract(request) + 'relationships.targetCharacterId 只能使用已有真实 char- 人物ID；本批新人物和身份未确认者使用 null，将对方姓名写进 description。禁止把姓名填进 targetCharacterId，禁止为新人物编造ID。'
  if (request.incrementalVersion === 1) instructions += '本次只新增尚未存在的条目，不润色或重写已有卡。排除名单仅含已保存卡片，其他任务未采纳的候选无需排除；本批回复仍不得重复。人物姓名和别名视为同一条目，世界条目复用现有 parent ID，不重新返回父节点。没有必要新增时返回 cards:[] 并在 discussion 说明，不得用同义标题重复既有内容。'
  if(request.preparationImprovement?.recover){
    instructions=instructions.replace('只依据作者要求、背景设定和已确认上游规划，从空白独立生成完整一套新候选。本阶段旧方案不作为创作依据。','以本次待复核候选为基础，保持已有设定、人物、用途、标题和作者意图。')
    instructions+='\n本次操作为“复核并改进”。根据保留的原回复与失败原因恢复该阶段的候选结构。将分段结果整理进同一个 JSON 对象，修正截断、重复、缺字段或格式错误。优先复用已有卡片和字段原文，只有缺失或不符合合同的地方才补齐；有冲突时按作者意图与已确认资料取舍。返回符合本阶段要求的一份完整候选 JSON，不输出分析，不宣称已采纳。'
  }else if(request.preparationImprovement){
    instructions=instructions.replace('只依据作者要求、背景设定和已确认上游规划，从空白独立生成完整一套新候选。本阶段旧方案不作为创作依据。','以本次待复核候选为修复基础，保持已有设定、人物、用途、标题和作者意图。')
    instructions+= '\n本次操作为“复核并改进”，不是从空白重新生成。仅针对程序提供的 targets 缺陷词条清单逐项修复，不做通篇润色或自行扩大修改范围。locked 中的卡片及未列为缺陷的字段、章节、标题、人物身份、来源证据、情节与自定义内容全部保持原文，包括措辞、标点和格式；即使认为可以写得更好也不得改写。优先补足缺陷字段字数、补齐缺失词条或结构，已有完善词条不得删减、替换或移动。字数门槛以本合同当前校验值为准，已按50%计算的数值不得再次减半，补充具体有效信息，不用同义重复凑字数。只缺整卡总字数且各字段完善时，用该卡额外的 repairSupplement 文字属性提供补充，不改已有字段。可以仅在 cards 中返回需修复的卡片（保留 slot/number/title 身份；如需修复人物姓名，用 repairTarget 填对应 target）；卡片 content 只需包含 targets 列出的缺陷字段标题与修复正文，完整卡片或完整结果也可返回，程序只合入许可范围，未返回的合格内容由原结果复用。P6 只返回缺陷单元及缺陷/缺失章节，合格单元、摘要、章节与字段不重写。不得宣称作者确认。合并后仍须满足原阶段数量、编号、字段、来源证据及章节完整性要求。只执行本次复核，不要求额外模型调用。'
  }
  return instructions+'若本次请求提供 submit_preparation_result，可用它提交同结构最终 JSON 一次，或直接返回 JSON 文本，二选一；不调用其他工具，不声称已保存或采纳候选。'
}
