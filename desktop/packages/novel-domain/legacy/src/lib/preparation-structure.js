export const CHAPTERS_PER_UNIT = 15
export function normalizeChapterCount(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 1 || number > 1995) throw Error('每卷章数须为1–1995，自动向上取整为15的倍数')
  return Math.ceil(number / CHAPTERS_PER_UNIT) * CHAPTERS_PER_UNIT
}
export function planningCount(phase, chapterCount) {
  return phase === 'P4' ? 1 : ['P5', 'P6'].includes(phase) ? normalizeChapterCount(chapterCount) / CHAPTERS_PER_UNIT : undefined
}
