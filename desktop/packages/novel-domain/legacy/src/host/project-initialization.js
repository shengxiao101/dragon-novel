/**
 * Read-only plans and confirmed initialization of fixed project skeletons.
 *
 * This module deliberately accepts no caller-supplied file list or output path.
 * The caller is the Host after `scopeGuard` has resolved its bound canonical root.
 * @module host/project-initialization
 */

import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

import { digestJson, sha256FileSync } from '../lib/hashing.js'
import { isReparsePoint, projectBoundaryCheck, resolveProjectPathWithin } from '../lib/paths.js'
import { memoryFilesForProject, chapterNumbers } from '../commands/init-novel-memory.js'
import { buildPlan as buildStoryBiblePlan, bootstrap as bootstrapStoryBible, filesToCreate } from '../story-bible/bootstrap.js'

const KINDS = new Set(['story-bible', 'memory'])

function refusal(code, reason) {
  return { ok: false, code, reason }
}

function normalizedRoot(root) {
  const boundary = projectBoundaryCheck(root)
  if (boundary.ok !== true) return boundary
  return boundary
}

function storyBiblePlan(root, options) {
  const bootstrapOptions = options.templateSource === undefined ? {} : { templateSource: options.templateSource }
  const native = buildStoryBiblePlan(root, bootstrapOptions)
  const contents = filesToCreate(bootstrapOptions)
  const files = native.write_set.map((path) => {
    const relativePath = path.slice('story-bible/'.length)
    const content = contents.get(relativePath.split('/').join(sep)) ?? contents.get(relativePath)
    const text = typeof content === 'string' ? content.replace(/\r\n?/g, '\n') : ''
    return {
      path,
      bytes: Buffer.byteLength(text, 'utf8'),
      contentDigest: digestJson(text),
    }
  })
  const core = {
    kind: 'story-bible',
    root,
    safeToExecute: native.safe_to_execute === true,
    files: native.safe_to_execute === true ? files : [],
    issues: (native.issues ?? []).map((item) => ({ code: String(item.code ?? ''), message: String(item.message ?? '') })),
    importedFacts: false,
    existingChapters: chapterNumbers(root).length,
  }
  const planDigest = digestJson({ nativePlanDigest: native.plan_digest, ...core })
  return {
    plan: { ...core, files: core.files.map(({ path, bytes }) => ({ path, bytes })), planDigest },
    writeFiles: files,
  }
}

function memoryPlan(root) {
  const memoryDir = join(root, 'memory')
  if (existsSync(memoryDir)) {
    const issue = isReparsePoint(memoryDir)
      ? { code: 'PATH_REPARSE', message: 'memory/ 是符号链接或 Junction；初始化拒绝跟随该路径。' }
      : { code: 'MEMORY_EXISTS', message: 'memory/ 已存在；本次不会覆盖或合并。' }
    return {
      plan: {
        kind: 'memory',
        root,
        safeToExecute: false,
        files: [],
        issues: [issue],
        importedFacts: false,
        existingChapters: chapterNumbers(root).length,
        planDigest: digestJson({ kind: 'memory', root, issue }),
      },
      writeFiles: [],
    }
  }
  const contents = memoryFilesForProject(root)
  const files = Object.entries(contents).sort(([a], [b]) => a.localeCompare(b, 'en')).map(([path, source]) => {
    const text = `${source.replace(/\s+$/, '')}\n`
    return {
      path: `memory/${path.split('/').join('/')}`,
      bytes: Buffer.byteLength(text, 'utf8'),
      contentDigest: digestJson(text),
    }
  })
  const core = {
    kind: 'memory',
    root,
    safeToExecute: true,
    files,
    issues: [],
    importedFacts: false,
    existingChapters: chapterNumbers(root).length,
  }
  const planDigest = digestJson(core)
  return {
    plan: { ...core, files: core.files.map(({ path, bytes }) => ({ path, bytes })), planDigest },
    writeFiles: files,
  }
}

/**
 * Build the exact visible plan for one fixed initialization kind.
 * @param {string} root - canonical bound project root.
 * @param {'story-bible'|'memory'} kind - fixed skeleton selector.
 * @param {{templateSource?: string}} [options] - test seam for Story Bible templates.
 * @returns {{ok: boolean, code?: string, reason?: string, plan?: object}} result.
 */
export function previewProjectInitialization(root, kind, options = {}) {
  if (!KINDS.has(kind)) return refusal('PROJECT_INITIALIZATION_KIND_INVALID', `未知初始化类型：${String(kind)}`)
  const boundary = normalizedRoot(root)
  if (boundary.ok !== true) return refusal(boundary.code ?? 'PROJECT_ROOT_REJECTED', boundary.reason)
  try {
    const built = kind === 'story-bible'
      ? storyBiblePlan(boundary.root, options)
      : memoryPlan(boundary.root)
    if (built.plan.issues.some((issue) => issue.code === 'PATH_REPARSE')) {
      return refusal('PATH_REPARSE', built.plan.issues.find((issue) => issue.code === 'PATH_REPARSE').message)
    }
    return { ok: true, plan: built.plan }
  } catch (error) {
    return refusal('PROJECT_INITIALIZATION_PREVIEW_FAILED', String(error?.message ?? error))
  }
}

function ensureTargetPath(root, relativePath) {
  const checked = resolveProjectPathWithin(root, relativePath, 'write')
  if (checked.ok !== true) throw Object.assign(new Error(checked.reason), { code: checked.code })
  return checked.absolute
}

function ensureMemoryDirectories(root, relativePath, createdDirectories) {
  const parts = relativePath.split('/').slice(0, -1)
  let current = root
  for (const part of parts) {
    current = join(current, part)
    const rel = relative(root, current).split(sep).join('/')
    ensureTargetPath(root, rel)
    if (existsSync(current)) {
      if (isReparsePoint(current)) throw Object.assign(new Error(`目录不能是符号链接或 Junction：${rel}`), { code: 'PATH_REPARSE' })
      continue
    }
    mkdirSync(current)
    createdDirectories.push(current)
  }
}

function rollback(files, directories) {
  for (const item of [...files].reverse()) {
    try {
      const stat = lstatSync(item.path)
      const text = readFileSync(item.path, 'utf8')
      const sameOwnedFile = stat.isFile() && !isReparsePoint(item.path)
        && stat.dev === item.dev && stat.ino === item.ino
      const unchanged = item.digest === null
        ? item.text.startsWith(text)
        : sha256FileSync(item.path) === item.digest
      if (sameOwnedFile && unchanged) unlinkSync(item.path)
    } catch { /* preserve anything that no longer matches this transaction */ }
  }
  for (const directory of [...directories].reverse()) {
    try { rmdirSync(directory) } catch { /* only remove directories made here when empty */ }
  }
}

function exclusiveWriteText(root, relativePath, target, text, createdFiles, options) {
  options.beforeCreateFile?.(target)
  const checked = ensureTargetPath(root, relativePath)
  if (checked !== target) throw Object.assign(new Error(`输出路径在写入期间发生变化：${relativePath}`), { code: 'PATH_REPARSE' })
  let fd
  try {
    fd = openSync(target, 'wx')
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw Object.assign(new Error(`初始化目标已存在，拒绝覆盖：${target}`), { code: 'PROJECT_INITIALIZATION_BLOCKED' })
    }
    throw error
  }
  const opened = fstatSync(fd)
  const record = { path: target, dev: opened.dev, ino: opened.ino, text, digest: null }
  createdFiles.push(record)
  try {
    writeFileSync(fd, text, { encoding: 'utf8' })
    closeSync(fd)
    fd = undefined
    record.digest = sha256FileSync(target)
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function executeMemory(root, plan, options) {
  const memoryDir = join(root, 'memory')
  const createdDirectories = []
  const createdFiles = []
  const contents = memoryFilesForProject(root)
  try {
    const checkedRoot = projectBoundaryCheck(root)
    if (checkedRoot.ok !== true) throw Object.assign(new Error(checkedRoot.reason), { code: checkedRoot.code })
    if (existsSync(memoryDir)) throw Object.assign(new Error('memory/ 已存在；本次不会覆盖或合并。'), { code: 'MEMORY_EXISTS' })
    mkdirSync(memoryDir)
    createdDirectories.push(memoryDir)
    for (const file of plan) {
      const subPath = file.path.slice('memory/'.length)
      const source = contents[subPath]
      if (typeof source !== 'string') throw Object.assign(new Error(`固定模板缺少文件：${file.path}`), { code: 'PROJECT_INITIALIZATION_PLAN_STALE' })
      const text = `${source.replace(/\s+$/, '')}\n`
      if (digestJson(text) !== file.contentDigest) throw Object.assign(new Error('记忆模板在预览后发生变化，请重新预览。'), { code: 'PROJECT_INITIALIZATION_PLAN_STALE' })
      const target = ensureTargetPath(root, file.path)
      if (existsSync(target)) throw Object.assign(new Error(`初始化目标已存在，拒绝覆盖：${file.path}`), { code: 'PROJECT_INITIALIZATION_BLOCKED' })
      ensureMemoryDirectories(root, file.path, createdDirectories)
      if (typeof options.writeText === 'function') {
        options.beforeCreateFile?.(target)
        const checkedAgain = ensureTargetPath(root, file.path)
        if (checkedAgain !== target) throw Object.assign(new Error(`输出路径在写入期间发生变化：${file.path}`), { code: 'PATH_REPARSE' })
        options.writeText(target, text)
        const stat = lstatSync(target)
        createdFiles.push({ path: target, dev: stat.dev, ino: stat.ino, text, digest: sha256FileSync(target) })
      } else {
        exclusiveWriteText(root, file.path, target, text, createdFiles, options)
      }
    }
  } catch (error) {
    rollback(createdFiles, createdDirectories)
    throw error
  }
  return createdFiles.map((item) => relative(root, item.path).split(sep).join('/'))
}

/**
 * Recompute and execute one initialization plan only when its digest still matches.
 * @param {string} root - canonical bound project root.
 * @param {'story-bible'|'memory'} kind - fixed skeleton selector.
 * @param {string} planDigest - digest returned by the reviewed preview.
 * @param {{templateSource?: string, writeText?: (target: string, text: string) => void}} [options] - test seam.
 * @returns {{ok: boolean, code?: string, reason?: string, kind?: string, created?: number, files?: string[], importedFacts?: false}} result.
 */
export function initializeProject(root, kind, planDigest, options = {}) {
  if (!KINDS.has(kind)) return refusal('PROJECT_INITIALIZATION_KIND_INVALID', `未知初始化类型：${String(kind)}`)
  const current = previewProjectInitialization(root, kind, options)
  if (current.ok !== true) return current
  if (current.plan.safeToExecute !== true) {
    return refusal('PROJECT_INITIALIZATION_BLOCKED', current.plan.issues.map((item) => item.message).join('；') || '初始化计划当前不可执行。')
  }
  if (typeof planDigest !== 'string' || planDigest !== current.plan.planDigest) {
    return refusal('PROJECT_INITIALIZATION_PLAN_STALE', '作品状态或初始化内容已变化，请重新预览后确认。')
  }
  try {
    const boundary = normalizedRoot(root)
    if (boundary.ok !== true) return refusal(boundary.code ?? 'PROJECT_ROOT_REJECTED', boundary.reason)
    let files
    if (kind === 'story-bible') {
      const rechecked = storyBiblePlan(boundary.root, options)
      if (!rechecked.plan.safeToExecute || rechecked.plan.planDigest !== current.plan.planDigest) {
        return refusal('PROJECT_INITIALIZATION_PLAN_STALE', 'Story Bible 初始化目标或模板已变化，请重新预览。')
      }
      const bootstrapOptions = {
        ...(options.templateSource === undefined ? {} : { templateSource: options.templateSource }),
        ...(typeof options.beforeCreateFile === 'function' ? { beforeCreateFile: options.beforeCreateFile } : {}),
        ...(typeof options.beforeCheckDirectory === 'function' ? { beforeCheckDirectory: options.beforeCheckDirectory } : {}),
      }
      const result = bootstrapStoryBible(boundary.root, true, bootstrapOptions)
      files = result.created
    } else {
      const rechecked = memoryPlan(boundary.root)
      if (!rechecked.plan.safeToExecute || rechecked.plan.planDigest !== current.plan.planDigest) {
        return refusal('PROJECT_INITIALIZATION_PLAN_STALE', 'memory 初始化目标或模板已变化，请重新预览。')
      }
      files = executeMemory(boundary.root, rechecked.writeFiles, options)
    }
    return { ok: true, kind, created: files.length, files, importedFacts: false }
  } catch (error) {
    return refusal(error?.code ?? 'PROJECT_INITIALIZATION_FAILED', String(error?.message ?? error))
  }
}
