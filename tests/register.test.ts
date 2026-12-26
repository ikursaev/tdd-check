import type { HookFor, On } from 'claude-code'
import { expect, test } from 'claude-code/testing'

type ModelReply = Awaited<ReturnType<HookFor<'model.complete'>>>
type Seen = { prompts: string[]; models: unknown[]; written: Record<string, string>; ran: number }

const FILE = '/repo/src/a.py'
const OLD = 'import os\n\nLIMIT = 3\n'
const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
const answer = (text: string): ModelReply => ({ value: { isAnswered: true, text, usage } })
const PASS = answer('{"kind":"pass","reason":""}')

function stubFiles(on: On, seen: Seen, config?: string) {
  const present: Record<string, string> = {
    ...(config !== undefined && { '/repo/tdd.config.json': config }),
    [FILE]: OLD,
    '/repo/src/page.js': OLD,
    '/repo/.git/HEAD': '',
    '/wt/a/.git': 'gitdir: /repo/.git/worktrees/a\n',
    '/repo/build/b/.git': 'gitdir: ../../.git/worktrees/b\n',
    '/other/.git/HEAD': '',
    '/module/.git': 'gitdir: /repo/.git/modules/m\n',
  }
  on('session.root', () => ({ value: '/repo/docs' }))
  on('fs.exists', ($, e) => ({ value: e.path in present }))
  on('fs.read', ($, e) => ({ value: present[e.path] }))
  on('fs.write', ($, e) => {
    seen.written[e.path] = String(e.text)
    return { value: undefined }
  })
}

function stubModel(on: On, seen: Seen, reply: (attempt: number) => ModelReply) {
  on('session.messages', () => ({ value: [] }))
  on('model.complete', ($, e) => {
    seen.prompts.push(String(e.prompt))
    seen.models.push(e.model)
    return reply(seen.prompts.length)
  })
}

function session(on: On, reply: (attempt: number) => ModelReply, config?: string) {
  const seen: Seen = { prompts: [], models: [], written: {}, ran: 0 }
  stubFiles(on, seen, config)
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
  Object.entries(seen.written).filter(([path]) => path.includes('/.tdd/passed/'))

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
  expect(seen.written['/repo/.tdd/.gitignore']).toBe('*\n')
  expect(seen.ran).toBe(1)
})

test('an import edit and a single new test pass without the model', async ($, on) => {
  const seen = session(on, () => answer('{"kind":"violation","reason":"asked"}'))
  await $.tool.call(edit('import os\n', 'import os\nimport sys\n'))
  await $.tool.call(edit('LIMIT = 3\n', 'LIMIT = 3\n\n\ndef test_a():\n    assert LIMIT == 4\n'))
  expect(seen.prompts.length).toBe(0)
  expect(markers(seen).length).toBe(2)
})

test('a file that is not Python always goes to the model', async ($, on) => {
  const seen = session(on, () => PASS)
  await $.tool.call(edit('import os\n', '', '/repo/src/page.js'))
  expect(seen.prompts.length).toBe(1)
  expect(markers(seen).length).toBe(1)
})

const unjudged: Record<string, () => ModelReply> = {
  'an API error': () => ({ value: { isAnswered: false, reason: 'api-error', status: 429, error: 'rate_limit', usage } }),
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
  const seen = session(on, () => PASS, '{"folders": ["build", "lib/a"]}')
  const checked = ['/repo/build/x.py', '/repo/build/b/lib/a/x.py', '/wt/a/lib/a/x.py']
  for (const file_path of checked) await $.tool.call({ tool: 'Write', file_path, content: 'x = 1\n' })
  const folders = markers(seen).map(([path]) => path.slice(0, path.indexOf('/.tdd/')))
  expect(folders).toEqual(['/repo', '/repo/build/b', '/wt/a'])
  const others = [FILE, '/repo/build/b/x.py', '/repo/lib/x.py']
  for (const file_path of others) await $.tool.call({ tool: 'Write', file_path, content: 'x = 1\n' })
  expect(seen.prompts.length).toBe(checked.length)
  expect(seen.ran).toBe(checked.length + others.length)
})

test('tdd.config.json sets the model and the files the mod leaves alone', async ($, on) => {
  const seen = session(on, () => PASS, '{"model": "sonnet", "skip": {"files": ["src/gen/**"], "exclude": ["src/gen/main.py"]}}')
  await $.tool.call({ tool: 'Write', file_path: '/repo/src/gen/a.py', content: 'x = 1\n' })
  expect(seen.models).toEqual([])
  await $.tool.call({ tool: 'Write', file_path: '/repo/src/gen/main.py', content: 'x = 1\n' })
  expect(seen.models).toEqual(['sonnet'])
  expect(seen.ran).toBe(2)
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
