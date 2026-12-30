/** Projectless creation contract. Pure data in/out; no UI, network or storage. */
export function bookIdeationMessages(input, generalRules='') {
  return [
    {role:'system',content:[
      '你是一位小说创作策划助手，帮助作者生成或润色建书信息。',
      '输入灵感为空时，根据题材构思具体、有持续冲突与发展空间的故事；已有灵感时，保留核心设定、人物关系及作者明确要求，润色并补全故事前提、主角目标、主要阻力和长线发展空间，不擅自改变创作方向。',
      '已有书名必须原样保留；书名为空时给出一个贴合创意的书名。卷数、章节数和题材仅作为规划参考，不修改这些选项。',
      '只返回一个 JSON 对象：{"title":"书名，不超过80字符","idea":"可直接编辑的完整故事灵感，建议300至800字，不超过20000字符"}。不输出分析、Markdown代码围栏或其他字段。',
      generalRules?`通用创作规则（遵守上述返回结构）：\n${generalRules}`:''
    ].filter(Boolean).join('\n\n')},
    {role:'user',content:`以下是作者当前填写的建书资料：\n${JSON.stringify(input)}`}
  ]
}

export function parseBookIdeation(text, input) {
  const raw=String(text??'').trim().replace(/^```(?:json)?\s*/i,'').replace(/\s*```$/,'')
  let value
  try { value=JSON.parse(raw) } catch { throw Object.assign(Error('模型未返回有效的建书信息，请重试'),{code:'IDEATION_INVALID_RESPONSE'}) }
  const title=input.title.trim()?input.title:typeof value?.title==='string'?value.title.trim():''
  const idea=typeof value?.idea==='string'?value.idea.trim():''
  if(!title.trim()||title.length>80||!idea||idea.length>20000)throw Object.assign(Error('模型返回的书名或灵感不完整，请重试'),{code:'IDEATION_INVALID_RESPONSE'})
  return {title,idea}
}
