/** Stable identity of the author's editable, book-wide creative starting point. */
export const CREATION_ORIGIN_CARD_ID = 'work-creation-origin'

/** Build the initial card without adding model-generated intent. */
export function creationOriginCard({ title, idea }) {
  return { id: CREATION_ORIGIN_CARD_ID, type: 'setting', scope: 'global', status: 'confirmed',
    title: '创作起点（作者意图）', content: `# 创作起点\n\n## 作品名称\n${title}\n\n## 作者意图\n${idea}` }
}
