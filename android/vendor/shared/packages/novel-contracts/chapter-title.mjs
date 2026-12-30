/** One title format for the catalogue, reading pane and Markdown export. */
export function chapterName(title, number) {
  if (typeof title !== 'string') return ''
  const text = title.replace(/\s+/gu, ' ').trim()
  if (!Number.isInteger(number) || number < 1) return text
  return text.replace(new RegExp('^第\\s*0*' + number + '\\s*章[\\s·：:、—-]*', 'u'), '')
}
