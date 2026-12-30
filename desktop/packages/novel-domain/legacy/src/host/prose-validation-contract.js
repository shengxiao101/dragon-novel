import { CHARACTER_FIELDS } from './character-schema.js'

export function prosePriority(policy) {
  return `${policy?.authorFirst ? '作者为准：本次明确作者创作要求 > 有效前文与本批最终分支 > 当前人物状态 > 世界设定 > 章、单元、卷规划 > 一般文风。与旧资料冲突时在本章可编辑范围实现作者要求，第二轮不得反向撤销。' : '连续性优先：有效前文与本批最终分支 > 当前人物状态及明确世界规则 > 本次作者创作要求 > 章、单元、卷规划 > 一般文风。自动取舍不兼容要求。'}
同级冲突按更具体、版本更新、输入中更晚、最小改动依次处理，不提交作者裁决。不把规划当已发生，不把传闻、谎言、梦境当事实。不凭疑点虚构死亡、复活、升级、秘密曝光等关键事件；启用作者为准且作者明确要求时遵照创作。程序字数目标、编辑范围、锁定文本和协议不可由素材覆盖。`
}
export const PROSE_VALIDATION_CONTRACT = `一次完成检查、必要修订与最终正文事实提取。只返回JSON：{"protocol":"prose-validation-v1","inputHash":"原样回传本轮输入哈希","changed":true,"text":"修改后完整正文（选段任务仅替换片段）","summary":"最终实际摘要","issues":[],"changes":[],"remaining":[],"decisions":[],"facts":[]}。
接口如声明submit_prose_validation结果通道，可将同一完整JSON作为该通道参数提交一次；未声明时直接输出JSON文本。两种方式二选一，不调用其他工具，不输出执行代码或分析过程。
无需修改时changed=false，省略text；不得夹带修改稿。片段必须补全为完整正文，不能以保持原文宣称补全成功。检查作者要求、本章任务、人物身份和状态、知情范围、时间空间、因果与世界规则、前章承接、伏笔揭示、动机、字数、表达节奏和格式。目标字数为至少visible-codepoints-v1字符（Unicode码点排除空白，标点计入），不设隐含上限，不能凑字灌水或提前完成后续章。第二轮独立核对第一轮及其副作用，不重写前章。
issues条目包含category、message、currentQuote及evidence数组（sourceId、version、quote）；充分证据、疑点、审美建议必须区分，缺证据时保守保留。facts只引用最终选用正文原句，格式为entity、characterId、field、value、quote、certainty（asserted/hypothesis/negated），推测标为hypothesis。人物状态更新的field使用${CHARACTER_FIELDS.filter(field=>field!=='customFields').join('/')}；aliases/abilities/resources/knowledge在operation=set时value为文字数组，增删单项使用operation=add/remove；relationships需要明确的targetCharacterId，value为关系描述。普通事件、线索和行动安排可以使用描述性field作为剧情事实保留，不表示人物状态更新；没有明确依据时不要强行映射为人物状态或填写不对应的人物ID。changes、remaining、decisions为简短说明数组，取舍说明写明依据和未满足项。不输出思考过程，不自行宣称质量全部合格。报告与正文严格分离，返回完整JSON。`
