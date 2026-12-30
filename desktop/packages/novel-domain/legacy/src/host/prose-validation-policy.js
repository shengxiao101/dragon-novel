import { existsSync, readFileSync } from 'node:fs'
import { atomicWriteJson } from '../lib/fsx.js'
import { withFileLock } from '../runtime/locking.js'

const path = '.novel-workshop/workflow-v2/prose-validation.json'
export const DEFAULT_PROSE_VALIDATION = Object.freeze({ rounds: 1, authorFirst: false, autoRetry: 0, chapterOutline: false, preparationAutoReview: true, preparationReviewMaxRounds: 3, rulesVersion: 3, countVersion: 'visible-codepoints-v1', revision: 0 })
export function normalizeProsePolicy(value = DEFAULT_PROSE_VALIDATION) {
  if (!value || ![0, 1, 2].includes(value.rounds) || typeof value.authorFirst !== 'boolean') throw Error('正文校验设置无效：轮数须为0、1或2，作者为准须为布尔值')
  if(value.autoRetry!==undefined&&![0,1,2,'until-success'].includes(value.autoRetry))throw Error('正文自动重试设置无效')
  if(value.chapterOutline!==undefined&&typeof value.chapterOutline!=='boolean')throw Error('章纲生成设置无效')
  if(value.preparationAutoReview!==undefined&&typeof value.preparationAutoReview!=='boolean')throw Error('创作阶段自动复核设置无效')
  if(value.preparationReviewMaxRounds!==undefined&&(!Number.isSafeInteger(value.preparationReviewMaxRounds)||value.preparationReviewMaxRounds<1))throw Error('自动复核最多轮数须为正整数')
  if(value.revision!==undefined&&(!Number.isSafeInteger(value.revision)||value.revision<0))throw Error('正文校验设置版本无效，请保留原文件并恢复设置')
  return { ...DEFAULT_PROSE_VALIDATION, rounds: value.rounds, authorFirst: value.authorFirst, autoRetry:value.autoRetry??0, chapterOutline:value.chapterOutline??false, preparationAutoReview:value.preparationAutoReview??DEFAULT_PROSE_VALIDATION.preparationAutoReview, preparationReviewMaxRounds:value.preparationReviewMaxRounds??DEFAULT_PROSE_VALIDATION.preparationReviewMaxRounds, revision: value.revision ?? 0 }
}
export function readProsePolicy(store) {
  const file = store.path(path)
  return existsSync(file) ? normalizeProsePolicy(JSON.parse(readFileSync(file, 'utf8'))) : { ...DEFAULT_PROSE_VALIDATION }
}
export function saveProsePolicy(store, value, expectedRevision) {
  return withFileLock(store.path(path,'write'),{timeout:0},()=>{
  const current = readProsePolicy(store)
  if (current.revision !== expectedRevision) throw Error('正文校验设置已变化，请重新打开后保存')
  const next = { ...normalizeProsePolicy({preparationAutoReview:current.preparationAutoReview,preparationReviewMaxRounds:current.preparationReviewMaxRounds,...value}), revision: current.revision + 1 }
  atomicWriteJson(store.path(path, 'write'), next)
  return next
  })
}
