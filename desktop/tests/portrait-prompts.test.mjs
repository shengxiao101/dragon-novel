import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parsePortraitPrompt,
  portraitNeedsDetail,
  portraitPromptRequest,
} from '../packages/novel-domain/legacy/src/host/portrait-prompt.js'
import { portraitTaskContract } from '../packages/novel-contracts/portrait-policy.mjs'

test('plain lists are cleaned without forcing a crop or rewriting special syntax', () => {
  const parse = (positive, negative = '', options = {}) =>
    parsePortraitPrompt(
      { positive, negative, warnings: [], explanation: '' },
      { mode: 'generate', ...options },
    )
  const result = parse(
    'Positive: silver hair, blue eyes, Silver Hair, white coat',
    'blue eyes, watermark, watermark',
  )
  assert.equal(result.positive, 'silver hair, blue eyes, white coat')
  assert.equal(result.negative, 'watermark')
  const crop = 'close-up portrait, blue eyes, white hair'
  assert.equal(parse(crop, '', { mode: 'polish' }).positive, crop)
  assert.equal(parse(crop, '', { instructions: '只拍面部' }).positive, crop)
  const weight = '(long hair, windblown:1.2), vivid blue eyes, <lora:ink:0.6>'
  assert.equal(parse(weight, '', { mode: 'polish', positive: weight }).positive, weight)
  assert.equal(parse(crop, 'watermark', { renderSettings: { supportsNegative: false } }).negative, '')
  for (const text of [
    'masterpiece, best quality, 1girl, solo',
    '{{prompt}}',
    'silver hair\nNegative prompt: blur',
    '<lora:unknown:1>, silver hair',
    '没有英文',
    'Here is the prompt: silver hair',
  ])
    assert.throws(() => parse(text), /立绘/)
})

test('portrait policy selects one syntax, excludes narrative history and respects custom negatives', () => {
  const stateInput = {
    name: '白羽',
    appearance: '银发',
    pastEvents: '旧事',
    relationships: ['未出场人物'],
    knowledge: ['秘密'],
  }
  const ref = portraitPromptRequest({
    stateInput,
    negative: 'ignored',
    renderSettings: { supportsNegative: false },
  })
  assert.equal(ref.dynamicPayload.negative, '')
  assert.equal(ref.characterReference.state.appearance, '银发')
  assert.doesNotMatch(JSON.stringify(ref), /旧事|未出场人物|秘密/)
  for (const [promptStyle, term] of [
    ['natural', '自然语言模式'],
    ['tags', '标签模式'],
    ['compact', '短语模式'],
  ]) {
    const contract = portraitTaskContract({
      mode: 'polish',
      portraitSettings: { promptStyle, supportsNegative: false, width: 768, height: 1024 },
    })
    assert.ok(contract.includes(term))
    assert.match(contract, /竖画幅/)
    assert.match(contract, /润色模式/)
    assert.match(contract, /negative 必须返回空字符串/)
  }
})

const structured = {
  lighting:
    'A strip of warm amber light from a passing train catches the raised seams of the coat. The wet floor reflects a softer band of gold beneath the cold indigo shadows. --ar 16:9 --niji 6',
  framing:
    'A panoramic game illustration frames a lone courier on the left third of a deserted platform, seen from a low angle.',
  subject:
    'The courier has short copper curls tucked behind one ear and a narrow scar across the left eyebrow.',
  attire:
    'A dark wool coat falls in heavy folds over a pale linen shirt. Small drops of rain bead on the waxed leather shoulders.',
  pose: 'She leans toward the tracks, bracing one hand on the rail while the other holds a red envelope against her chest. The slipstream pulls her coat hem sideways.',
  setting:
    'In the foreground a blurred railing leads toward her face. Beyond her, pools of light under the station canopy diminish into the fog.',
}
const candidate = (positive, style) =>
  parsePortraitPrompt(
    { positive, negative: 'watermark', explanation: '说明', warnings: [] },
    { mode: 'generate', renderSettings: { promptStyle: style } },
  )

test('natural language preserves spatial relationships, strips platform flags and emits ordered text', () => {
  const result = candidate(structured, 'natural')
  assert.match(result.positive, /^A panoramic game illustration/)
  assert.match(result.positive, /left eyebrow\. A dark wool/)
  assert.match(result.positive, /her face\. Beyond her/)
  assert.match(result.positive, /indigo shadows\.$/)
  assert.doesNotMatch(result.positive, /--ar|--niji|framing:|说明|simple background/)
  assert.equal(
    portraitNeedsDetail(result, { mode: 'generate', renderSettings: { promptStyle: 'natural' } }),
    false,
  )
  assert.throws(() => candidate({ ...structured, lighting: '' }, 'natural'), /分组/)
})

test('separate subjects and settings survive tag assembly with no extra solo or background tags', () => {
  const result = candidate(
    {
      subject: 'red hair, green eyes',
      framing: 'splash art, 1girl, 1boy',
      attire: 'white linen, red hair',
      pose: 'holding a compass',
      lighting: 'amber rim light',
      setting: 'second figure in the upper left, harbor in the distance',
    },
    'tags',
  )
  assert.equal(
    result.positive,
    'splash art, 1girl, 1boy, red hair, green eyes, white linen, holding a compass, second figure in the upper left, harbor in the distance, amber rim light',
  )
  const job = { mode: 'generate', renderSettings: { promptStyle: 'tags' } }
  assert.ok(portraitNeedsDetail(result, job))
  for (const patch of [
    { mode: 'polish' },
    { instructions: '最多 12 个标签' },
    { renderSettings: { promptStyle: 'compact' } },
  ])
    assert.equal(portraitNeedsDetail(result, { ...job, ...patch }), false)
})
