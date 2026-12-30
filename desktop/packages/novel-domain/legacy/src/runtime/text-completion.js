/** Deliberately bounded context/instruct formatting. No implicit chat fallback. */
export const TEXT_TEMPLATE_FIELDS = Object.freeze(['input_sequence', 'input_suffix', 'output_sequence', 'output_suffix', 'system_sequence', 'system_suffix', 'story_string_prefix', 'story_string_suffix', 'story_string', 'stop_sequence'])
const KEYS = new Set(TEXT_TEMPLATE_FIELDS)
export function validateTextTemplate(value = {}) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('TEXT_TEMPLATE_INVALID')
  for (const [key, text] of Object.entries(value)) {
    if (!KEYS.has(key) || typeof text !== 'string' || text.length > 65536) throw new Error(`TEXT_TEMPLATE_UNSUPPORTED:${key}`)
    const tokens = text.match(/{{[\s\S]*?}}/g) ?? []
    if (tokens.some(token => key !== 'story_string' || !['{{system}}', '{{messages}}'].includes(token))) throw new Error(`TEXT_TEMPLATE_MACRO_UNSUPPORTED:${key}`)
  }
  if (value.story_string !== undefined && (!value.story_string.includes('{{system}}') || !value.story_string.includes('{{messages}}'))) throw new Error('TEXT_TEMPLATE_REQUIRES_SYSTEM_AND_MESSAGES')
  return { ...value }
}
export function formatTextPrompt(messages, template = {}) {
  const config = validateTextTemplate(template)
  if (!Array.isArray(messages) || messages.length === 0) throw new Error('TEXT_PROMPT_MESSAGES_REQUIRED')
  const roleText = (message) => {
    if (!['system', 'user', 'assistant'].includes(message.role) || typeof message.content !== 'string') throw new Error('TEXT_PROMPT_ROLE_UNSUPPORTED')
    const prefix = message.role === 'system' ? (config.system_sequence ?? 'System:\n') : message.role === 'user' ? (config.input_sequence ?? 'User:\n') : (config.output_sequence ?? 'Assistant:\n')
    const suffix = message.role === 'system' ? (config.system_suffix ?? '\n\n') : message.role === 'user' ? (config.input_suffix ?? '\n\n') : (config.output_suffix ?? '\n\n')
    return prefix + message.content + suffix
  }
  const body = config.story_string === undefined ? messages.map(roleText).join('') : config.story_string.replace(/{{(system|messages)}}/g, (_token, group) => messages.filter(message => group === 'system' ? message.role === 'system' : message.role !== 'system').map(roleText).join(''))
  return (config.story_string_prefix ?? '') + body + (config.story_string_suffix ?? '') + (config.output_sequence ?? 'Assistant:\n')
}
