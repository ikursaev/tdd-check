// The check of a write before it runs (judgeInBackground: false), and which files it covers.
import type { On } from 'claude-code'
import { expect, test } from 'claude-code/testing'
import * as stub from './session.ts'
import { API_ERROR, FILE, OLD, type ModelReply, PASS, answer, edit } from './session.ts'

const session = (on: On, reply: (attempt: number) => ModelReply, config: object | string = {}) =>
  stub.session(on, reply, typeof config === 'string' ? config : { judgeInBackground: false, ...config })
type Seen = ReturnType<typeof session>
const markers = (seen: Seen) =>
  Object.entries(seen.files).filter(([path]) => path.includes('/.tdd/passed/'))

test('a violation refuses the write and leaves no marker', async ($, on) => {
  const seen = session(on, () => answer('{"kind":"violation","reason":"no failing test"}'))
  const result = await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  expect(result.deny).toBe('TDD check: no failing test')
  expect(seen.ran).toBe(0)
  expect(markers(seen)).toEqual([])
})

test('a pass leaves a marker that names the file, then the write runs', async ($, on) => {
  const seen = session(on, () => PASS)
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  expect(seen.prompts.length).toBe(1)
  expect(seen.prompts[0].includes('import os\n\nLIMIT = 4\n')).toBe(true)
  expect(markers(seen).map(([, data]) => data)).toEqual([`${FILE}\n`])
  expect(seen.files['/repo/.tdd/.gitignore']).toBe('*\n')
  expect(seen.ran).toBe(1)
})

test('an import edit passes without the model, a single new test in a test file only with fastPath', async ($, on) => {
  const seen = session(on, () => answer('{"kind":"violation","reason":"asked"}'))
  await $.tool.call(edit('import os\n', 'import os\nimport sys\n'))
  expect(seen.prompts.length).toBe(0)
  const [TEST, BODY] = ['/repo/tests/test_a.py', 'def test_a():\n    assert LIMIT == 4\n']
  Object.assign(seen.files, { [TEST]: OLD, '/repo/tests/test_b.py': OLD })
  const newTest = edit('LIMIT = 3\n', `LIMIT = 3\n\n\n${BODY}`, TEST)
  expect((await $.tool.call(newTest)).deny).toBe('TDD check: asked')
  seen.files['/repo/tdd.config.json'] = '{"judgeInBackground": false, "fastPath": true}'
  await $.tool.call(newTest)
  await $.tool.call(edit('LIMIT = 3\n', `LIMIT = 3\n\n\nasync ${BODY}`, '/repo/tests/test_b.py'))
  expect(seen.prompts.length).toBe(1)
  expect(markers(seen).length).toBe(3)
  expect((await $.tool.call(edit('LIMIT = 3\n', `LIMIT = 3\n\n\n${BODY}`))).deny).toBe('TDD check: asked')
})

test('an import edit and a single new test pass in JavaScript too, a test only in a test file', async ($, on) => {
  const seen = session(on, () => PASS, { fastPath: true, newTests: { run: false } })
  seen.files['/repo/src/a.js'] = "import os from 'node:os'\n"
  seen.files['/repo/src/a.test.js'] = "import { it } from 'vitest'\n"
  await $.tool.call(edit("'node:os'\n", "'node:os'\nimport fs from 'node:fs'\n", '/repo/src/a.js'))
  await $.tool.call(edit("'vitest'\n", "'vitest'\nit('adds', () => {})\n", '/repo/src/a.test.js'))
  expect(seen.prompts.length).toBe(0)
  await $.tool.call(edit("'node:os'\n", "'node:os'\ntest('adds', os)\n", '/repo/src/a.js'))
  await $.tool.call(edit("'vitest'\n", "'vitest'\nit('a', () => {})\nit('b', () => {})\n", '/repo/src/a.test.js'))
  expect(seen.prompts.length).toBe(2)
})

test('a file in another language always goes to the model', async ($, on) => {
  const seen = session(on, () => PASS)
  seen.files['/repo/src/page.css'] = OLD
  await $.tool.call(edit('import os\n', '', '/repo/src/page.css'))
  expect(seen.prompts.length).toBe(1)
  expect(markers(seen).length).toBe(1)
})

const unjudged: Record<string, () => ModelReply> = {
  'an API error': () => API_ERROR,
  'a reply without a verdict': () => answer('I think this is fine.'),
  'a rejected call': () => ({ deny: 'no model' }),
}

for (const [name, reply] of Object.entries(unjudged)) {
  test(`${name} refuses the write`, async ($, on) => {
    const seen = session(on, reply)
    const result = await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
    expect(String(result.deny).includes('could not be judged')).toBe(true)
    expect(markers(seen)).toEqual([])
    expect(seen.ran).toBe(0)
  })
}

test('a failed model call is tried once more', async ($, on) => {
  const seen = session(on, (attempt) => (attempt === 1 ? unjudged['an API error']() : PASS))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  expect(seen.prompts.length).toBe(2)
  expect(seen.ran).toBe(1)
})

test('an edit whose old text is not in the file is refused without the model', async ($, on) => {
  const seen = session(on, () => PASS)
  const result = await $.tool.call(edit('not there', 'LIMIT = 4'))
  expect(String(result.deny).includes('old_string')).toBe(true)
  expect(seen.prompts.length).toBe(0)
  expect(seen.ran).toBe(0)
})

test('a write in any worktree of the project is checked, with the marker in that worktree', async ($, on) => {
  const seen = session(on, () => PASS)
  for (const root of ['/wt/a', '/repo/build/b']) {
    await $.tool.call({ tool: 'Write', file_path: `${root}/tests/test_a.py`, content: 'x = 1\n' })
  }
  expect(seen.prompts.length).toBe(2)
  const folders = markers(seen).map(([path]) => path.slice(0, path.indexOf('/.tdd/')))
  expect(folders).toEqual(['/wt/a', '/repo/build/b'])
})

test('tdd.config.json sets the checked folders, a worktree inside one included', async ($, on) => {
  const seen = session(on, () => PASS, { folders: ['build', 'lib/a'] })
  const checked = ['/repo/build/x.py', '/repo/build/b/lib/a/x.py', '/wt/a/lib/a/x.py']
  for (const file_path of checked) await $.tool.call({ tool: 'Write', file_path, content: 'x = 1\n' })
  const folders = markers(seen).map(([path]) => path.slice(0, path.indexOf('/.tdd/')))
  expect(folders).toEqual(['/repo', '/repo/build/b', '/wt/a'])
  const others = [FILE, '/repo/build/b/x.py', '/repo/lib/x.py']
  for (const file_path of others) await $.tool.call({ tool: 'Write', file_path, content: 'x = 1\n' })
  expect(seen.prompts.length).toBe(checked.length)
  expect(seen.ran).toBe(checked.length + others.length)
})

test('a worktree with a tdd.config.json of its own is held to that one, and can correct it', async ($, on) => {
  const seen = session(on, () => PASS, { folders: ['lib'] })
  seen.files['/wt/a/tdd.config.json'] = '{"folders": ["app"]}'
  for (const file_path of ['/wt/a/app/x.py', '/wt/a/lib/x.py', '/repo/build/b/lib/x.py']) {
    await $.tool.call({ tool: 'Write', file_path, content: 'x = 1\n' })
  }
  expect(markers(seen).map(([, text]) => text)).toEqual(['/wt/a/app/x.py\n', '/repo/build/b/lib/x.py\n'])
  seen.files['/wt/a/tdd.config.json'] = '{"folder": ["app"]}'
  const result = await $.tool.call({ tool: 'Write', file_path: '/wt/a/app/y.py', content: 'x = 1\n' })
  expect(String(result.deny).includes('unknown key "folder"')).toBe(true)
  const corrected = await $.tool.call({ tool: 'Write', file_path: '/wt/a/tdd.config.json', content: '{}' })
  expect(corrected.deny).toBe(undefined)
})

test('tdd.config.json sets the model and the files the mod leaves alone', async ($, on) => {
  const seen = session(on, () => PASS, { model: 'sonnet', skip: { files: ['src/gen/**'], exclude: ['src/gen/main.py'] } })
  await $.tool.call({ tool: 'Write', file_path: '/repo/src/gen/a.py', content: 'x = 1\n' })
  expect(seen.models).toEqual([])
  await $.tool.call({ tool: 'Write', file_path: '/repo/src/gen/main.py', content: 'x = 1\n' })
  expect(seen.models).toEqual(['sonnet'])
  expect(seen.ran).toBe(2)
})

test('tdd.config.json sets the effort of the judge, before a write and in the background, and none by default', async ($, on) => {
  const seen = session(on, () => PASS, {})
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  expect(seen.efforts).toEqual(['none'])
  seen.files['/repo/tdd.config.json'] = '{"judgeInBackground": false, "effort": "low"}'
  await $.tool.call(edit('LIMIT = 4', 'LIMIT = 5'))
  seen.files['/repo/tdd.config.json'] = '{"effort": "max"}'
  await $.tool.call(edit('LIMIT = 5', 'LIMIT = 6'))
  for (let i = 0; i < 400 && seen.efforts.length < 3; i += 1) await new Promise((done) => setTimeout(done, 2))
  expect(seen.efforts).toEqual(['none', 'low', 'max'])
})

test('tdd.config.json sets how much of the session the judge reads, the last ten events by default', async ($, on) => {
  const seen = session(on, () => PASS)
  seen.messages = Array.from({ length: 60 }, (_, i) => [
    { role: 'assistant', content: [{ type: 'tool_use', id: `r${i}`, name: 'Read', input: { n: i } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: `r${i}`, content: 'x' }] },
  ]).flat()
  for (const [i, maxEvents] of [undefined, 3, 50].entries()) {
    seen.files['/repo/tdd.config.json'] = JSON.stringify({ judgeInBackground: false, maxEvents })
    await $.tool.call(edit(`LIMIT = ${i + 3}`, `LIMIT = ${i + 4}`))
  }
  expect(seen.prompts.map((prompt) => prompt.split('Read({').length - 1)).toEqual([10, 3, 50])
})

test('while tdd.config.json is wrong, only the file itself can be written in the project', async ($, on) => {
  const seen = session(on, () => PASS, '{"folder": ["lib"]}')
  const result = await $.tool.call({ tool: 'Write', file_path: '/repo/docs/a.md', content: 'x' })
  expect(String(result.deny).includes('unknown key "folder"')).toBe(true)
  expect(seen.ran).toBe(0)
  for (const file_path of ['/repo/tdd.config.json', '/other/src/a.py']) {
    await $.tool.call({ tool: 'Write', file_path, content: '{}' })
  }
  expect(seen.ran).toBe(2)
})

test('a file outside src and tests of the project is not its business', async ($, on) => {
  const seen = session(on, () => PASS)
  const paths = ['/other/src/a.py', '/module/src/a.py', '/plain/src/a.py', '/repo/webapp/src/a.py', '/repo/docs/../src/a.py']
  for (const file_path of paths) await $.tool.call({ tool: 'Write', file_path, content: 'x = 1\n' })
  expect(seen.prompts.length).toBe(0)
  expect(markers(seen)).toEqual([])
  expect(seen.ran).toBe(paths.length)
})
