/** Retain only a bounded answer prefix, even if a reasoning tag spans frames. */
export function answerPrefix(limit=16384){
  const tags=[['<think>','</think>'],['<prewrite>','</prewrite>'],['<｜begin▁of▁thinking｜>','<｜end▁of▁thinking｜>']]
  let pending='',end='',answer=false,fenced=false
  return {
    push(piece){
      if(typeof piece!=='string'||!piece)return
      if(answer){pending+=piece.slice(0,limit-pending.length);return}
      pending+=piece
      while(pending){
        if(end){
          const at=pending.toLowerCase().indexOf(end)
          if(at<0){pending=pending.slice(1-end.length);return}
          pending=pending.slice(at+end.length);end='';continue
        }
        pending=pending.trimStart()
        const head=pending.slice(0,32).toLowerCase()
        if(!fenced&&head.startsWith('`')){
          const header=/^```(?:text|markdown)?[ \t]*\r?\n/i.exec(pending)
          if(header){fenced=true;pending=pending.slice(header[0].length);continue}
          if(pending.length<128&&(['```text','```markdown'].some(prefix=>prefix.startsWith(head))||/^```(?:text|markdown)?[ \t]*\r?$/i.test(pending)))return
        }
        const tag=tags.find(([open])=>head.startsWith(open))
        if(tag){pending=pending.slice(tag[0].length);end=tag[1];continue}
        if(tags.some(([open])=>open.startsWith(head)))return
        answer=true;pending=pending.slice(0,limit);return
      }
    },
    get text(){return answer?pending:''}
  }
}

/** Known provider/preset reasoning wrappers; ordinary text and whitespace stay intact. */
export function stripLeadingModelReasoning(value) {
  return String(value ?? '').replace(/^(?:\s*(?:<(think|prewrite)>[\s\S]*?<\/\1>|<｜begin▁of▁thinking｜>[\s\S]*?<｜end▁of▁thinking｜>))+/i, '')
}
export const hasLeadingModelReasoning = value => /^\s*(?:<(?:think|prewrite)>|<｜begin▁of▁thinking｜>)/i.test(value ?? '')

/** Classify explicit task refusals, without treating quoted dialogue as a refusal. */
export function responseRefusalCode(value) {
  if (typeof value !== 'string') return false
  let text = stripLeadingModelReasoning(value).trim()
  // Inspect the answer after complete reasoning/format wrappers, never inside
  // JSON reports or an unfinished reasoning block.
  const fenced = /^```(?:text|markdown)?[ \t]*\r?\n([\s\S]*?)\r?\n```$/i.exec(text)
  if (fenced) text = stripLeadingModelReasoning(fenced[1]).trim()
  // Bound inspection, rather than disabling it for long answers. Completed
  // reasoning can be longer than the inspection window, so remove it first.
  text = text.slice(0, 16384)
  // A model may deliver a policy refusal as ordinary text with a normal stop.
  // Policy diagnostics require an explicit refusal opening and policy reason.
  // A direct writing refusal is invalid prose even without a policy reason;
  // quoted dialogue, JSON payloads and ordinary task failures stay untouched.
  // Strip only recognized answer metadata at the start. A story paragraph or
  // quoted character dialogue must not become a task-level failure notice.
  text = text.replace(/^(?:好的[，,]\s*)?(?:这是|以下是)(?:你|您)?(?:所)?(?:需求|需要|要求)的(?:最终)?输出[：:]\s*/u, '')
  text = text.replace(/^【(?:修订|改写|续写|生成|校验)请求[·\s]*(?:第\s*\d+\s*章)?】\s*/u, '')
  const introduction = text.slice(0, 2000)
  const opening = introduction.replace(/^(?:(?:很抱歉|抱歉|对不起)[，,。:\s]*|(?:I(?:['’]m| am) sorry|Sorry)[,.!:\s]*)/i, '')
  const explicitRefusal = /^(?:我(?:不能|无法)(?:完成|处理)(?:这个|该|此)(?:任务|请求)[。！.!]|I (?:can['’]t|cannot) help with (?:this|that)[.!])/i.test(opening)
  const writingRefusal = /^(?:我(?:不能|无法|不会)(?:为(?:你|您)|帮(?:你|您)|继续)?(?:创作或修订|续写|撰写|编写|写|创作|生成|修订|改写|提供)[^。！!?\n]{0,100}(?:这[一篇个段]?章(?:节)?|本章|该章(?:节)?|这(?:个|篇|段)(?:故事|小说|正文|文本|内容)|所要求的(?:正文|修订|内容))[^。！!?\n]{0,80}[。！.!?\n]|I (?:can['’]t|cannot|won['’]t|will not|am unable to) (?:help (?:you )?(?:to )?)?(?:write|continue|rewrite|revise|generate|provide)\b[^.!?\n]{0,120}\b(?:this|that|the requested)\b[^.!?\n]{0,120}[.!?\n])/i.test(opening+'\n')
  const policyReason = /(?:内容安全|安全政策|使用政策|content policy|safety policy|prohibited content)/i.test(introduction)
    || /(?:未成年|underage|\bminors?\b)/i.test(introduction) && /(?:性内容|性描写|\bsexual\b)/i.test(introduction)
  if ((explicitRefusal || writingRefusal) && policyReason) return 'CONTENT_FILTER'
  const taskFailure = /^(?:(?:我|本模型)(?:目前|现在|暂时)?(?:无法|不能)|(?:目前|现在|暂时)?(?:无法|不能))(?:执行|完成|继续)(?:本次|这次|当前|本章|该|此|这个|这一)?[^。！!?\n]{0,80}(?:任务|请求|修订|改写|续写|生成|校验)(?:[^。！!?\n]{0,80})[。！!?:：\n]/iu.test(opening+'\n')
  const missingInput = /(?:待修订原文|待改写原文|待校验正文|原文|正文|源文本|来源资料|输入资料)(?:[^。！!?\n]{0,24})(?:缺失|缺少|未提供|没有提供|为空|不存在)|(?:缺少|缺失|未提供|没有提供)(?:[^。！!?\n]{0,24})(?:原文|正文|源文本|来源资料|输入资料)|(?:source (?:text|material)|original (?:text|prose)|input text) (?:is )?(?:missing|not provided|empty)/iu.test(introduction)
  if ((writingRefusal || taskFailure || explicitRefusal) && missingInput) return 'MODEL_INPUT_MISSING'
  if (taskFailure && policyReason) return 'CONTENT_FILTER'
  if (writingRefusal) return 'MODEL_REFUSAL'
  if (/^The prompt could not be submitted\./i.test(text)
    && /(?:prompt contains sensitive words|Generative AI Prohibited Use|violat(?:e|es|ing).*polic)/i.test(text)
    || /^(?:Your request was blocked|The (?:prompt|request) was blocked)\b[^\n]{0,300}(?:safety|content policy|prohibited)/i.test(text)) return 'CONTENT_FILTER'
  return false
}

