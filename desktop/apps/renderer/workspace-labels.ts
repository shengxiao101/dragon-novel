export const phases = [
  ['P0', '创作方向', '写下故事的第一束光'],
  ['P1', '全书主线', '让灵感拥有自己的脉络'],
  ['P2', '角色与关系', '让每个人物鲜活起来'],
  ['P3', '世界设定', '搭建故事发生的世界'],
  ['P4', '本卷卷纲', '为这一卷安排起承转合'],
  ['P5', '单元规划', '把漫长旅程分成小段'],
  ['P6', '章节设定', '让每一章都有前进的方向'],
]
export const phaseTypes: Record<string, string> = {
  P0: 'direction',
  P1: 'story',
  P2: 'character',
  P3: 'world',
  P4: 'volume-outline',
  P5: 'unit',
  P6: 'chapter-collection',
}
export const statuses: Record<string, string> = {
  running: '正在创作',
  completed: '已完成',
  failed: '需要处理',
  paused: '已暂停',
  interrupted: '已中断',
  pending: '等待中',
  'review-pending': '校验中',
  incomplete: '待完善',
}
export const count = (text: string) => Array.from(text.replace(/\s/gu, '')).length
export const short = (value: number) =>
  value >= 10000 ? `${(value / 10000).toFixed(1)}万` : value.toLocaleString('zh-CN')

export { chapterName } from '../../packages/novel-contracts/chapter-title.mjs'
