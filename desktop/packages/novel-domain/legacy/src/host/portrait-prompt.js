import { PORTRAIT_SECTIONS } from '../../../../novel-contracts/portrait-policy.mjs'

// These are lower bounds for detecting a sketch, not a target to pad to.
// Deliberately short prompts and edits retain their requested scope.
export function portraitNeedsDetail(candidate, job) {
  if (
    job.mode !== 'generate' ||
    /简短|简洁|极简|精简|短词|不超过|以内|最多|少于|限制|只要|仅需|\b(?:brief|short|minimal|under|at most)\b|\d+\s*(?:字|词|个|tags?|words?|tokens?)/i.test(
      job.instructions ?? '',
    )
  )
    return false
  const style = job.renderSettings?.promptStyle
  const text = candidate.positive
  if (style === 'natural') return (text.match(/[a-z]+(?:[-'][a-z]+)*/gi)?.length ?? 0) < 85
  if (style !== 'tags') return false
  const tags = text
    .split(/[,，]/)
    .map(key)
    .filter((tag) => tag && !filler.test(tag))
  return new Set(tags).size < 20
}

/** A frozen volume-card reference, independent of ComfyUI execution. */
export { PORTRAIT_PROMPT_CONTRACT } from './portrait-task-contract.js'

export function portraitPromptRequest(job) {
  const { name, identity, appearance, personality, currentCondition, resources, customFields } =
    job.stateInput
  return {
    portraitSettings: job.renderSettings,
    characterReference: {
      volume: job.volume,
      effectiveFrom: job.effectiveFrom,
      state: { name, appearance, identity, personality, currentCondition, resources, customFields },
    },
    dynamicPayload: {
      positive: job.positive ?? '',
      negative: job.renderSettings?.supportsNegative !== false ? (job.negative ?? '') : '',
    },
    instructions: job.instructions ?? '',
  }
}

const label = /^(?:(?:positive|negative)(?:\s+prompt)?|prompt|正向提示词|负向提示词)\s*[:：]\s*/i
const filler =
  /^(?:masterpiece|best quality|high quality|highly detailed|ultra detailed|ultra realistic|beautiful|amazing quality|award winning|absurdres|highres|[248]k|hd|uhd|score_\d+(_up)?)$/i
const key = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase()

function cleanField(value, source) {
  const text = value
    .trim()
    .replace(label, '')
    .replace(
      /(^|\s)--(?:ar|aspect|niji|v|version|stylize|s|chaos|quality|q|seed)\s+\d+(?:(?:[.:])\d+)?(?=$|[\s,.])/gi,
      ' ',
    )
    .replace(/(^|\s)--style\s+raw\b/gi, ' ')
    .trim()
  if (
    /\x60\x60\x60|<\s*\/?think\b|\{\{(?:prompt|negative|seed)\}\}|"(?:positive|negative|warnings|explanation)"\s*:|(?:^|\n)\s*(?:(?:positive|negative) prompt|explanation|warnings|正向提示词|负向提示词|设计说明)\s*[:：]/i.test(
      text,
    )
  )
    throw Error('立绘词中混入了模板或解释，请重新构思')
  const introduced = text
    .match(/<lora:[^>]+>|embedding:[^\s,]+/gi)
    ?.filter((token) => !source.includes(token))
  if (introduced?.length) throw Error('立绘词含未指定的 LoRA 或嵌入模型，请重新构思')
  return text
}

// Only handle plain lists. Weighted groups, wildcard syntax and natural
// sentences may contain commas whose order and repetition are significant.
function list(text) {
  if (/[()[\]{}<>\\\n]|[.!?](?:\s|$)|\b(?:AND|BREAK)\b/.test(text)) return null
  const seen = new Set()
  return text
    .split(/[,，]/)
    .map((item) => item.trim())
    .filter((item) => {
      if (!item || seen.has(key(item))) return false
      seen.add(key(item))
      return true
    })
}

// Return ordinary editable text. Section keys, explanations and warnings must
// never reach a CLIP text node, including when the model reorders JSON keys.
function composePositive(value, style, source) {
  if (typeof value === 'string') return cleanField(value, source)
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !PORTRAIT_SECTIONS.includes(k))
  )
    throw Error('立绘画面分组无效，请重新构思')
  const parts = PORTRAIT_SECTIONS.map((section) => {
    const part = value[section]
    if (typeof part !== 'string') throw Error('立绘画面分组不完整，请重新构思')
    const text = cleanField(part, source)
      .replace(/^(?:framing|subject|attire|pose|setting|lighting)\s*[:：]\s*/i, '')
      .trim()
    if (!text || !/[a-z]{2}/i.test(text)) throw Error('立绘画面分组为空或缺少英文，请重新构思')
    if (style === 'natural') return /[.!?]$/.test(text) ? text : text + '.'
    return text.replace(/^[,，\s]+|[,，.\s]+$/g, '')
  })
  if (style === 'natural') return parts.join(' ')
  return parts.join(', ')
}

export function parsePortraitPrompt(value, job = {}) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => !['positive', 'negative', 'explanation', 'warnings'].includes(k))
  )
    throw Error('AI 立绘提示词格式无效，原始回复已保留')
  for (const [field, max] of [
    ['negative', 8000],
    ['explanation', 4000],
  ]) {
    if (typeof value[field] !== 'string' || value[field].length > max)
      throw Error('AI 立绘提示词过长或类型无效，原始回复已保留')
  }
  if (
    !Array.isArray(value.warnings) ||
    value.warnings.length > 20 ||
    value.warnings.some((s) => typeof s !== 'string' || s.length > 2000)
  )
    throw Error('AI 立绘提示词待确认项格式无效，原始回复已保留')
  const source = [job.positive, job.negative, job.instructions].join('\n')
  let positive = composePositive(value.positive, job.renderSettings?.promptStyle, source)
  if (positive.length > 12000) throw Error('立绘正向提示词超出输入范围，请重新构思')
  let negative = job.renderSettings?.supportsNegative === false ? '' : cleanField(value.negative, source)
  const pos = list(positive),
    neg = list(negative)
  const actual = (pos ?? [positive])
    .map((s) => s.replace(/[.!]+$/, ''))
    .filter(
      (s) =>
        !filler.test(s) &&
        !/^(?:solo|1(?:girl|boy|man|woman|person)|full body|simple background|portrait)$/i.test(s),
    )
    .join(' ')
  if (
    (actual.match(/[a-z]{2,}/gi)?.length ?? 0) < 2 ||
    /^(?:none|null|n\/a|undefined|sorry|i (?:cannot|can't)|here (?:is|are) (?:your|the) prompt)\b/i.test(
      actual,
    )
  )
    throw Error('立绘词缺少有效的英文人物描述，请重新构思')
  // Do not add generic backgrounds or solo tags after author-directed composition.
  if (pos) positive = pos.join(', ')
  if (neg) {
    const required = new Set((pos ?? []).map(key))
    negative = neg.filter((item) => !required.has(key(item))).join(', ')
  }
  if (!positive || positive.length > 12000 || negative.length > 8000)
    throw Error('立绘提示词超出输入范围，请重新构思')
  return { ...value, positive, negative }
}
