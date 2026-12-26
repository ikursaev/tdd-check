import type { HookFor, On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

type ModelReply = Awaited<ReturnType<HookFor<'model.complete'>>>
type Seen = { prompts: string[]; written: Record<string, string>; ran: number }

const FILE = '/repo/src/a.py'
const OLD = 'import os\n\nLIMIT = 3\n'
const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const answer = (text: string): ModelReply => ({ value: { isAnswered: true, text, usage } })

function stubFiles(on: On, seen: Seen) {
  on('session.root', () => ({ value: '/project' }))
  on('fs.exists', ($, e) => ({ value: [FILE, '/repo/probity.config.ts'].includes(e.path) }))
  on('fs.read', () => ({ value: OLD }))
  on('fs.write', ($, e) => {
    seen.written[e.path] = String(e.text)
    return { value: undefined }
  })
}

function stubModel(on: On, seen: Seen, reply: () => ModelReply) {
  on('session.messages', () => ({ value: [] }))
  on('model.complete', ($, e) => {
    seen.prompts.push(String(e.prompt))
    return reply()
  })
}

function session(on: On, reply: () => ModelReply) {
  const seen: Seen = { prompts: [], written: {}, ran: 0 }
  stubFiles(on, seen)
  stubModel(on, seen, reply)
  on('tool.call', () => {
    seen.ran += 1
    return { result: 'ok' }
  })
  return seen
}

const edit = (old_string: string, new_string: string, file_path = FILE) => ({
  tool: 'Edit' as const,
  file_path,
  old_string,
  new_string,
})
const markers = (seen: Seen) =>
  Object.entries(seen.written).filter(([path]) => path.startsWith('/project/build/tdd-check/'))

test('a violation refuses the write and leaves no marker', async ($, on) => {
  const seen = session(on, () => answer('{"kind":"violation","reason":"no failing test"}'))
  const result = await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  expect(result.deny).toBe('Probity: no failing test')
  expect(seen.ran).toBe(0)
  expect(markers(seen)).toEqual([])
})

test('a pass leaves a marker that names the file, then the write runs', async ($, on) => {
  const seen = session(on, () => answer('{"kind":"pass","reason":""}'))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  expect(seen.prompts.length).toBe(1)
  expect(seen.prompts[0].includes('import os\n\nLIMIT = 4\n')).toBe(true)
  expect(markers(seen).map(([, data]) => data)).toEqual([`${FILE}\n`])
  expect(seen.ran).toBe(1)
})

test('an import edit and a single new test pass without the model', async ($, on) => {
  const seen = session(on, () => answer('{"kind":"violation","reason":"asked"}'))
  await $.tool.call(edit('import os\n', 'import os\nimport sys\n'))
  await $.tool.call(edit('LIMIT = 3\n', 'LIMIT = 3\n\n\ndef test_a():\n    assert LIMIT == 4\n'))
  expect(seen.prompts.length).toBe(0)
  expect(markers(seen).length).toBe(2)
})

const undecided: Record<string, () => ModelReply> = {
  'an API error': () => ({ value: { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit', usage } }),
  'a reply without a verdict': () => answer('I think this is fine.'),
  'a rejected call': () => ({ deny: 'no model' }),
}

for (const [name, reply] of Object.entries(undecided)) {
  test(`${name} leaves the decision to the hook`, async ($, on) => {
    const seen = session(on, reply)
    await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
    expect(markers(seen)).toEqual([])
    expect(seen.ran).toBe(1)
  })
}

test('writes it cannot judge go to the hook without a marker', async ($, on) => {
  const seen = session(on, () => answer('{"kind":"pass","reason":""}'))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4', '/elsewhere/src/a.py'))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4', '/repo/docs/../src/a.py'))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4', '/repo/src/a.js'))
  await $.tool.call(edit('not there', 'LIMIT = 4'))
  expect(seen.prompts.length).toBe(0)
  expect(markers(seen)).toEqual([])
  expect(seen.ran).toBe(4)
})
