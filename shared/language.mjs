import messages from './messages.json' with { type: 'json' }

export const languages = [['zh-CN','简体中文'], ['zh-TW','繁體中文'], ['en','English']]
const key = 'dragon.ui.language'
const listeners = new Set()
const supported = value => languages.some(([code]) => code === value)

export function chooseLanguage(saved, system = '') {
  if (supported(saved)) return saved
  const locale=String(system).replaceAll('_','-')
  if (!/^zh(?:-|$)/i.test(locale)) return 'en'
  if (/^zh-Hans\b/i.test(locale)) return 'zh-CN'
  return /^zh-(?:Hant|TW|HK|MO)\b/i.test(locale) ? 'zh-TW' : 'zh-CN'
}
function initial() {
  let saved
  try { saved = globalThis.localStorage?.getItem(key) } catch { /* private browsing */ }
  return chooseLanguage(saved, globalThis.window?.dragon?.systemLocale || globalThis.navigator?.language || 'en')
}
let current = initial()
export const getLanguage = () => current
export function subscribeLanguage(listener) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

// Only application-authored labels are looked up. Substitutions stay opaque.
export function t(source, ...values) {
  const translated = current === 'zh-CN' || !Object.hasOwn(messages, source)
    ? source : messages[source][current === 'zh-TW' ? 0 : 1]
  return values.length ? translated.replace(/\{(\d+)\}/g, (match, n) => n < values.length ? String(values[n]) : match) : translated
}
function updateDocument() {
  if (typeof document === 'undefined') return
  document.documentElement.lang = current
  document.title = t('龙娘代写')
  const startup = document.querySelector('.startup-caption')
  if (startup) {
    startup.querySelector('strong').textContent = document.title
    startup.querySelector('p').textContent = t('正在打开书架…')
  }
}
export function setLanguage(code) {
  if (!supported(code) || code === current) return
  current = code
  try { globalThis.localStorage?.setItem(key, code) } catch { /* keep this session */ }
  updateDocument()
  for (const listener of listeners) listener()
}
updateDocument()
