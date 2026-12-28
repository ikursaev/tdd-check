// Judging while the agent goes on, and the run of new tests.
import { expect, test } from 'claude-code/testing'
import { API_ERROR, FILE, OLD, PASS, edit, records, refuse, session, write } from './session.ts'

type Seen = ReturnType<typeof session>
const until = async (holds: () => boolean) => {
  for (let i = 0; i < 400 && !holds(); i += 1) await new Promise((done) => setTimeout(done, 2))
  expect(holds()).toBe(true)
}
const judged = (seen: Seen) => until(() => Object.keys(records(seen, 'pending')).length === 0)
const entries = (seen: Seen, file = 'src/a.py') => {
  const text = records(seen, 'refused')[`${file}.json`]
  return text === undefined ? [] : (JSON.parse(text).entries as { before: string | null; reason: string; agent: string | null }[])
}
const NO_RUN = { newTests: { run: false } }

test('a write runs before its verdict, with a pending record until then', async ($, on) => {
  let give = (_: typeof PASS) => {}
  const seen = session(on, () => new Promise((resolve) => (give = resolve)))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  expect(seen.ran).toBe(1)
  const [record] = Object.values(records(seen, 'pending')).map((text) => JSON.parse(text))
  expect([record.file, record.before, record.session, record.agent]).toEqual(['src/a.py', OLD, 's1', null])
  expect(Object.keys(records(seen, 'passed')).length).toBe(1)
  await until(() => seen.prompts.length === 1)
  give(PASS)
  await judged(seen)
  expect(entries(seen)).toEqual([])
  expect(seen.told).toEqual([])
})

test('a refusal is recorded and told to the agent that wrote the file', async ($, on) => {
  const seen = session(on, () => refuse('no failing test.'))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  await judged(seen)
  expect(entries(seen).map(({ before, reason }) => [before, reason])).toEqual([[OLD, 'no failing test.']])
  await until(() => seen.told.length === 1)
  expect(seen.told[0].text.includes('src/a.py ran, but is refused: no failing test.')).toBe(true)
})

test('undoing a refused write settles it without the model', async ($, on) => {
  const seen = session(on, () => refuse('no'))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  await judged(seen)
  await $.tool.call(edit('LIMIT = 4', 'LIMIT = 3'))
  expect(entries(seen)).toEqual([])
  expect(seen.prompts.length).toBe(1)
})

test('the next write of a refused file is judged from the text before the refusal, and a pass settles it', async ($, on) => {
  const seen = session(on, (attempt) => (attempt < 3 ? refuse(`no ${attempt}`) : PASS))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  await judged(seen)
  await $.tool.call(edit('LIMIT = 4', 'LIMIT = 5'))
  await judged(seen)
  expect(entries(seen).map(({ before, reason }) => [before, reason])).toEqual([[OLD, 'no 2']])
  await $.tool.call(edit('LIMIT = 5', 'LIMIT = 6'))
  await judged(seen)
  expect(seen.prompts[2].includes('LIMIT = 3') && seen.prompts[2].includes('LIMIT = 6')).toBe(true)
  expect(entries(seen)).toEqual([])
})

test('a harmless write does not settle a refusal of the same file', async ($, on) => {
  const seen = session(on, () => refuse('no'))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  await judged(seen)
  await $.tool.call(edit('import os\n', 'import os\nimport sys\n'))
  expect(seen.prompts.length).toBe(1)
  expect(entries(seen).length).toBe(1)
})

test('a pass does not settle the refusal of a write that was still being judged', async ($, on) => {
  const give: ((reply: typeof PASS) => void)[] = []
  const seen = session(on, () => new Promise((resolve) => give.push(resolve)))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  await $.tool.call(edit('LIMIT = 4', 'LIMIT = 5'))
  await until(() => give.length === 2)
  give[0](refuse('first'))
  await until(() => entries(seen).length === 1)
  give[1](PASS)
  await judged(seen)
  expect(entries(seen).map(({ before, reason }) => [before, reason])).toEqual([[OLD, 'first']])
})

test('a refusal of a file that something else brought back counts no more', async ($, on) => {
  const seen = session(on, (attempt) => (attempt === 1 ? refuse('no') : PASS))
  await $.tool.call(write('/repo/src/new.py', 'x = 1\n'))
  await judged(seen)
  expect(entries(seen, 'src/new.py')[0].before).toBe(null)
  delete seen.files['/repo/src/new.py']
  await $.tool.call(write('/repo/src/new.py', 'import os\n'))
  expect(entries(seen, 'src/new.py')).toEqual([])
})

test('a write that did not run leaves nothing behind', async ($, on) => {
  const seen = session(on, () => refuse('no'))
  await $.tool.call(write('/repo/src/new.py', 'DENIED\n'))
  await judged(seen)
  expect(records(seen, 'refused')).toEqual({})
  expect(seen.told).toEqual([])
})

test('a text that names a settings file of Claude Code is judged like any other', async ($, on) => {
  const seen = session(on, () => refuse('no failing test'))
  const result = await $.tool.call(write('/repo/tests/test_new.py', 'PATH = ".claude/settings.json"\nLIMIT = 1\n'))
  expect(result.deny).toBe(undefined)
  await judged(seen)
  expect(entries(seen, 'tests/test_new.py').length).toBe(1)
})

test('later prompts tell that a write was refused', async ($, on) => {
  const seen = session(on, () => refuse('no failing test'))
  await $.tool.call({ ...edit('LIMIT = 3', 'LIMIT = 4') })
  await judged(seen)
  const [id] = Object.keys(records(seen, 'passed'))
  seen.messages = [
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Edit', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'updated successfully' }] },
  ]
  await $.tool.call(edit('LIMIT = 4', 'LIMIT = 5'))
  await until(() => seen.prompts.length === 2)
  expect(seen.prompts[1].includes('Edit({}) → TDD check refused this write: no failing test')).toBe(true)
  expect(seen.prompts[1].includes('updated successfully')).toBe(false)
})

test('a write without a verdict stays pending, and a commit has it judged again', async ($, on) => {
  const seen = session(on, (attempt) => (attempt < 3 ? API_ERROR : PASS))
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  await until(() => seen.told.length === 1)
  expect(seen.told[0].text.includes('could not be judged: the model call failed (rate_limit)')).toBe(true)
  const [record] = Object.values(records(seen, 'pending')).map((text) => JSON.parse(text))
  expect(record.failed.includes('rate_limit')).toBe(true)
  await $.tool.call({ tool: 'Bash', command: 'git status' })
  expect(seen.prompts.length).toBe(2)
  await $.tool.call({ tool: 'Bash', command: 'cd x && git -C y commit -m z' })
  await judged(seen)
  expect(seen.prompts[2]).toBe(seen.prompts[0])
  expect(entries(seen)).toEqual([])
})

test('a write is judged again by the settings of that time', async ($, on) => {
  const seen = session(on, (attempt) => (attempt < 3 ? API_ERROR : PASS), { model: 'opuss' })
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  await until(() => seen.told.length === 1)
  seen.files['/repo/tdd.config.json'] = '{"model": "sonnet", "effort": "low"}'
  await $.tool.call({ tool: 'Bash', command: 'git commit -m z' })
  await judged(seen)
  expect(seen.models).toEqual(['opuss', 'opuss', 'sonnet'])
  expect(seen.efforts).toEqual(['none', 'none', 'low'])
})

test('a commit has the writes of an ended session judged, in every worktree, but not those that wait', async ($, on) => {
  const seen = session(on, () => refuse('no'))
  const record = { file: 'src/a.py', before: 'x', covered: [], model: 'opus', prompt: [{ text: 'P' }], agent: 'a1', session: 's0' }
  seen.files['/wt/a/.tdd/pending/old.json'] = JSON.stringify({ ...record, id: 'old', at: seen.now - 200_000 })
  seen.files['/repo/.tdd/pending/new.json'] = JSON.stringify({ ...record, id: 'new', at: seen.now - 1000 })
  seen.files['/repo/.tdd/pending/gone.json'] = JSON.stringify({ ...record, id: 'gone', before: OLD, at: 0 })
  seen.files['/wt/a/src/a.py'] = 'y'
  await $.tool.call({ tool: 'Bash', command: 'git commit -m z' })
  await until(() => Object.keys(records(seen, 'pending', '/wt/a')).length === 0)
  expect(Object.keys(records(seen, 'refused', '/wt/a'))).toEqual(['src/a.py.json'])
  expect(Object.keys(records(seen, 'pending'))).toEqual(['new.json'])
  expect(seen.prompts).toEqual(['P'])
})

const TEST = '/repo/tests/test_a.py'
const ONE = 'def test_one():\n    assert False\n'

test('a new test is run after the write, and its result goes to the agent and the judge', async ($, on) => {
  const seen = session(on, () => PASS, { newTests: { command: 'uv run pytest' } })
  const result = await $.tool.call(write(TEST, ONE))
  const [[shell, option, script, ...rest]] = seen.commands
  expect([shell, option, ...rest]).toEqual(['bash', '-c', 'tdd-check', TEST, '-k', 'test_one'])
  expect(seen.recorders[0]?.endsWith('/record')).toBe(true)
  expect(script.endsWith('\nuv run pytest "$@"')).toBe(true)
  expect(seen.commands.length).toBe(1)
  expect(result.context).toEqual(['TDD check ran test_one (exit 1):\n1 failed'])
  const [id] = Object.keys(records(seen, 'passed'))
  seen.messages = [
    { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Write', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'created' }] },
  ]
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  await until(() => seen.prompts.length === 2)
  expect(seen.prompts[1].includes('created\nTDD check ran test_one (exit 1):\n1 failed')).toBe(true)
})

test('only new tests are run, and none when newTests.run is false or the write failed', async ($, on) => {
  const seen = session(on, () => PASS)
  seen.files[TEST] = ONE
  await $.tool.call(edit('assert False', 'assert True', TEST))
  await $.tool.call(write('/repo/tests/helper.py', ONE))
  await $.tool.call(write('/repo/tests/test_b.py', `# DENIED\n${ONE}`))
  expect(seen.commands).toEqual([])
  const text = `${ONE}\n\nclass TestX:\n    async def test_two(self):\n        pass\n\n    def test_three(self):\n        """\n        def test_no():\n        """\n`
  await $.tool.call(write(TEST, text))
  expect(seen.commands.map((argv) => argv.at(-1))).toEqual(['test_two or test_three'])
  seen.files['/repo/tdd.config.json'] = JSON.stringify(NO_RUN)
  await $.tool.call(write('/repo/tests/test_c.py', ONE))
  expect(seen.commands.length).toBe(1)
})

test('a new test that failed is run again after each change until it passes', async ($, on) => {
  const seen = session(on, () => PASS)
  await $.tool.call(write(TEST, ONE))
  const failed = await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  expect(failed.context).toEqual(['TDD check ran test_one again (exit 1):\n1 failed'])
  seen.test = () => ({ exitCode: 0, stdout: '1 passed', stderr: '' })
  const passed = await $.tool.call(edit('LIMIT = 4', 'LIMIT = 5'))
  expect(passed.context).toEqual(['TDD check ran test_one again (exit 0):\n1 passed'])
  expect(seen.commands.map((argv) => argv.slice(4))).toEqual(Array(3).fill([TEST, '-k', 'test_one']))
  await $.tool.call(edit('LIMIT = 5', 'LIMIT = 6'))
  await $.tool.call(write('/repo/tests/test_b.py', ONE))
  await $.tool.call(edit('LIMIT = 6', 'LIMIT = 7'))
  expect(seen.commands.length).toBe(4)
})

test('a failed test is not run again after a change that cannot matter to it: another agent, worktree or language', async ($, on) => {
  const seen = session(on, () => PASS)
  await $.tool.call(write(TEST, ONE))
  await $.tool.call({ ...write('/repo/src/b.py', 'B = 1\n'), agentId: 'a1' })
  await $.tool.call(write('/wt/a/src/b.py', 'B = 1\n'))
  await $.tool.call(write('/repo/src/b.ts', 'export const b = 1\n'))
  expect(seen.commands.length).toBe(1)
  await $.tool.call(write('/repo/src/b.html', '<p></p>\n'))
  expect(seen.commands.length).toBe(2)
})

test('a failed test is not run again once it is renamed or its file is gone', async ($, on) => {
  const seen = session(on, () => PASS)
  await $.tool.call(write(TEST, ONE))
  await $.tool.call(edit('test_one', 'test_uno', TEST))
  expect(seen.commands.map((argv) => argv.at(-1))).toEqual(['test_one', 'test_uno'])
  delete seen.files[TEST]
  await $.tool.call(edit('LIMIT = 3', 'LIMIT = 4'))
  expect(seen.commands.length).toBe(2)
})

test('a failed test is run again ten times at most, and never when its command is not found', async ($, on) => {
  const seen = session(on, () => PASS)
  await $.tool.call(write(TEST, ONE))
  const contexts: string[] = []
  for (let i = 3; i < 15; i += 1) contexts.push(String((await $.tool.call(edit(`LIMIT = ${i}`, `LIMIT = ${i + 1}`))).context))
  expect(seen.commands.length).toBe(11)
  expect(contexts.map((text) => text.includes('Run it yourself from now on.'))).toEqual(Array.from({ length: 12 }, (_, i) => i === 9))
  seen.test = () => ({ exitCode: 127, stdout: '', stderr: 'pytest: command not found' })
  await $.tool.call(write('/repo/tests/test_b.py', ONE))
  await $.tool.call(edit('LIMIT = 15', 'LIMIT = 16'))
  expect(seen.commands.length).toBe(12)
})

test('a new test that cannot be run changes nothing but the note', async ($, on) => {
  const seen = session(on, () => PASS)
  seen.test = () => {
    throw new Error('timed out')
  }
  const result = await $.tool.call(write(TEST, ONE))
  expect(result.result).toBe('ok')
  expect(String(result.context).includes('could not run test_one within 60 s')).toBe(true)
  expect(seen.files[TEST]).toBe(ONE)
})

const JS_TEST = '/repo/packages/a/src/[id].test.ts'

test('a new JavaScript test is run by the runner of its package, in its folder', async ($, on) => {
  const seen = session(on, () => PASS, { folders: ['packages'] })
  seen.files['/repo/packages/a/package.json'] = '{"devDependencies": {"jest": "30"}}'
  seen.files['/repo/package.json'] = '{"devDependencies": {"vitest": "5"}}'
  const result = await $.tool.call(write(JS_TEST, "it('adds (1)', () => {})\nit('b', () => {})\n"))
  expect(seen.commands[0].slice(3)).toEqual(['tdd-check', '--runTestsByPath', JS_TEST, '--testNamePattern=adds \\(1\\)|b'])
  expect(seen.commands[0][2]).toContain('/tdd_record.cjs')
  expect(seen.commands[0][2].endsWith('\njest "$@"')).toBe(true)
  expect(seen.folders).toEqual(['/repo/packages/a'])
  expect(result.context).toEqual(['TDD check ran adds (1), b (exit 1):\n1 failed'])
  await $.tool.call(edit("it('b'", "import { it } from 'vitest'\nit('c', () => {})\nit('b'", JS_TEST))
  expect(seen.commands[1].slice(4)).toEqual([JS_TEST, '--testNamePattern=adds \\(1\\)|b|c'])
  expect(seen.folders[1]).toBe('/repo')
  await $.tool.call(write('/repo/packages/b.test.mjs', "import test from 'node:test'\ntest('d', () => {})\n"))
  expect(seen.commands[2].slice(4)).toEqual(['--test-name-pattern=d', '/repo/packages/b.test.mjs'])
})

test('newTests.commands gives a test file the command of the first block it matches', async ($, on) => {
  const commands = [
    { files: ['webapp/tests/component/**'], command: 'heavy vitest run' },
    { files: ['webapp/tests/**', '**/*.py'], command: 'light run' },
  ]
  const seen = session(on, () => PASS, { folders: ['tests', 'webapp/tests'], newTests: { commands } })
  seen.test = () => ({ exitCode: 0, stdout: '', stderr: '' })
  seen.files['/repo/webapp/package.json'] = '{"devDependencies": {"vitest": "5"}}'
  const files = ['/repo/webapp/tests/component/a.test.ts', '/repo/webapp/tests/b.test.ts']
  for (const file of files) await $.tool.call(write(file, "it('a', () => {})\n"))
  await $.tool.call(write(TEST, ONE))
  expect(seen.commands.map((argv) => argv[2].split('\n').at(-1))).toEqual(['heavy vitest run "$@"', 'light run "$@"', 'light run "$@"'])
  expect(seen.commands.map((argv) => argv.slice(4))).toEqual([[files[0], '--testNamePattern=a'], [files[1]], [TEST, '-k', 'test_one']])
  expect(seen.folders).toEqual(['/repo/webapp', '/repo/webapp', '/repo'])
  await $.tool.call(write('/wt/a/webapp/tests/component/c.test.ts', "import { it } from 'vitest'\nit('a', () => {})\n"))
  expect(seen.commands[3][2].endsWith('\nheavy vitest run "$@"')).toBe(true)
})

test('without a plain name the whole file is run, and nothing without a known runner', async ($, on) => {
  const seen = session(on, () => PASS, { folders: ['packages'] })
  await $.tool.call(write(JS_TEST, "it('a', () => {})\n"))
  await $.tool.call(write('/repo/packages/e2e.spec.ts', "import { test } from '@playwright/test'\ntest('a', () => {})\n"))
  expect(seen.commands).toEqual([])
  const each = "import { it } from 'vitest'\nit.each([1])('a %i', () => {})\n"
  const result = await $.tool.call(write('/repo/packages/c.test.ts', each))
  expect(seen.commands[0].slice(4)).toEqual(['/repo/packages/c.test.ts'])
  expect(result.context).toEqual(['TDD check ran /repo/packages/c.test.ts (exit 1):\n1 failed'])
  seen.files['/repo/tdd.config.json'] = JSON.stringify({ folders: ['packages'], newTests: { jsCommand: 'npm test --' } })
  await $.tool.call(write('/repo/packages/d.test.ts', "it('a', () => {})\n"))
  expect(seen.commands[1][2].endsWith('\nnpm test -- "$@"')).toBe(true)
  expect(seen.commands[1].slice(4)).toEqual(['/repo/packages/d.test.ts'])
})
