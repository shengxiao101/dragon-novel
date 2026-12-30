import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createWorkspaceIndex, workspaceChapter } from '../packages/workflow-runtime/workspace-index.mjs'
test('workspace updates leave full nested request records in the audit store', () => {
  const diagnostics={compilationId:'abc',compiledContext:{blocks:['large snapshot']}}
  const step={status:'completed',raw:'raw response',text:'step text',usage:{prompt_tokens:3},diagnostics}
  const chapter={number:4,text:'正文',generation:step,validationRounds:[step],outlineRequests:[step],unitDiagnostics:{1:diagnostics}}
  const row=workspaceChapter(chapter)
  assert.equal(row.text,chapter.text)
  for(const s of [row.generation,row.validationRounds[0],row.outlineRequests[0]]){
    assert.equal(s.diagnostics.compilationId,'abc')
    assert.deepEqual(s.usage,step.usage)
  }
  assert.doesNotMatch(JSON.stringify(row),/large snapshot|raw response|step text/)
  assert.equal(chapter.generation.raw,'raw response')
  assert.equal(chapter.validationRounds[0].diagnostics.compiledContext.blocks[0],'large snapshot')
})
const chapter = (number, version, volume = 'volume-01') => ({ number, volume, version, adopted: true })
test('the shelf follows adopted rewrites, not row order, and forgets deleted chapters', () => {
  const index = createWorkspaceIndex(),
    a = chapter(1, 'a'),
    b = chapter(2, 'b'),
    c = chapter(3, 'c')
  assert.equal(index.update('a', [a, b, c], b).number, 2)
  assert.equal(index.update('a', [c, b, a]).number, 2)
  assert.equal(index.update('a', [{ ...a, version: 'new' }, b, c]).number, 1)
  assert.equal(index.update('a', [c, b]).number, 3)
  assert.deepEqual(index.update('b', []), { count: 0 })
  assert.equal(index.progress('a').count, 2)
  index.remove('a')
  assert.equal(index.progress('a'), undefined)
})
test('chapter index separates volumes, counts Unicode, strips prose and ignores obsolete buffers', () => {
  const index = createWorkspaceIndex()
  const first = { ...chapter(1, 'a'.repeat(64)), text: '长 夜🌙', history: ['before'] }
  const second = { ...chapter(1, 'b'.repeat(64), 'volume-02'), text: '山' }
  const draft = { ...second, version: 'c'.repeat(64), base_version: second.version, text: '夜 雨' }
  const current = (item, version) => item.base_version === version
  const rows = index.chapters([first, second], [draft], current)
  assert.deepEqual(
    rows.map((r) => r.characters),
    [3, 2],
  )
  assert.ok(rows[1].buffer)
  assert.ok(rows.every((r) => !('text' in r) && !('history' in r) && !('base_version' in r)))
  assert.equal(index.chapters([second], [{ ...draft, base_version: 'old' }], current)[0].characters, 1)
  assert.equal(
    index.chapters([{ ...first, version: 'd'.repeat(64), text: '江 南' }], [], current)[0].characters,
    2,
  )
})
