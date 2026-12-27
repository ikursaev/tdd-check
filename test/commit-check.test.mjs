// The git hook in real repositories: registered by a session's start, with real commits and records of real test runs.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { PLUGIN, startSession } from './plugin.mjs'

const PASSING = 'def test_a():\n    assert True\n'
const FAILING = 'def test_a():\n    assert False\n'
const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
const outside = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
for (const name of Object.keys(outside)) if (/^(GIT_|PRE_COMMIT$|PYTEST_|PYTHONPATH$|TDD_|NODE_)/.test(name)) delete outside[name]
// Of a session's commands, once a project has started one.
let env = outside

const git = (cwd, ...args) => spawnSync('git', [...GIT, ...args], { cwd, env, encoding: 'utf8' })
const PYTEST = ['run', '-q', '--no-project', '--with', 'pytest', '--with', 'pytest-xdist', 'pytest', '-q']
const pytest = (cwd, ...args) => spawnSync('uv', [...PYTEST, ...args], { cwd, env, encoding: 'utf8' })

function put(project, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(project, name)), { recursive: true })
    writeFileSync(join(project, name), text)
  }
}

/** A project with the git hook set up and everything committed. */
function repository(project = realpathSync(mkdtempSync(join(tmpdir(), 'tdd-commit-')))) {
  mkdirSync(project, { recursive: true })
  git(project, 'init', '-q', '-b', 'main')
  put(project, { 'tdd.config.json': '{}' })
  env = startSession(project, outside).env
  put(project, { 'src/a.py': 'A = 1\n', 'tests/test_a.py': PASSING, 'tests/test_b.py': PASSING })
  git(project, 'add', '-A')
  assert.equal(git(project, 'commit', '-q', '--no-verify', '-m', 'base').status, 0)
  return project
}

/** What the hook says about a commit of everything, or null when it went through. */
function commit(project, ...paths) {
  git(project, 'add', '-A', ...paths)
  const { status, stderr } = git(project, 'commit', '-q', '-m', 'x')
  return status === 0 ? null : stderr
}

test('a commit needs its own test files run, not another one', () => {
  const project = repository()
  put(project, { 'src/a.py': 'A = 2\n', 'tests/test_a.py': `${PASSING}\n` })
  assert.match(commit(project), /test_a\.py \(no run is recorded\)/)
  pytest(project, 'tests/test_b.py')
  assert.match(commit(project), /test_a\.py \(no run is recorded\)/)
  pytest(project, 'tests/test_a.py')
  assert.equal(commit(project), null)
  assert.equal(git(project, 'status', '--porcelain').stdout, '')
})

test('a changed test file needs another run, other changes do not', () => {
  const project = repository()
  put(project, { 'tests/test_a.py': `${PASSING}\n` })
  pytest(project)
  put(project, { 'tests/test_a.py': `${PASSING}\n\n`, 'src/a.py': 'A = 3\n' })
  assert.match(commit(project), /test_a\.py \(changed since its last run, or staged only in part\)/)
  put(project, { 'tests/test_a.py': `${PASSING}\n` })
  assert.equal(commit(project), null)
})

test('it does not matter how the run ended', () => {
  const project = repository()
  const texts = [FAILING, `import nothing_here\n${PASSING}`, `import pytest\npytest.skip("x", allow_module_level=True)\n${PASSING}`]
  for (const text of texts) {
    put(project, { 'tests/test_a.py': text })
    pytest(project)
    assert.equal(commit(project), null, text)
  }
})

test('a commit without test files, or with skipped or deleted ones, needs no run', () => {
  const project = repository()
  rmSync(join(project, 'tests/test_b.py'))
  put(project, {
    'tdd.config.json': '{"skip": {"files": ["gen/**"]}}',
    'src/a.py': 'A = 2\n',
    'gen/test_c.py': PASSING,
  })
  assert.equal(commit(project), null)
})

test('a renamed or oddly named test file, and one outside tests, need their own run', () => {
  const project = repository()
  git(project, 'mv', 'tests/test_b.py', 'tests/test_ä b.py')
  put(project, { 'src/pkg/c_test.py': FAILING })
  assert.match(commit(project), /src\/pkg\/c_test\.py \(no run[^]*test_ä b\.py \(no run/)
  pytest(project)
  assert.equal(commit(project), null)
})

test('several commits can follow one run with parallel workers', () => {
  const project = repository()
  put(project, { 'tests/test_a.py': `${PASSING}\n`, 'tests/test_b.py': `${PASSING}\n` })
  assert.equal(pytest(project, '-n', '2').status, 0)
  assert.equal(commit(project, 'tests/test_b.py'), null)
  assert.equal(commit(project), null)
})

test('a file named like a test file that holds no test needs no run', () => {
  const project = repository()
  put(project, { 'src/test_services.py': 'def services():\n    return 1\n' })
  assert.equal(commit(project), null)
  for (const text of ['async def test_a():\n    pass\n', 'class TestA:\n    test_b = None\n']) {
    put(project, { 'src/test_services.py': text })
    assert.match(commit(project), /test_services\.py \(no run is recorded\)/, text)
  }
})

test('a test file that changes during its run is not recorded', () => {
  const project = repository()
  put(project, { 'tests/test_a.py': 'import pathlib\n\n\ndef test_a():\n    pathlib.Path(__file__).open("a").write("# x\\n")\n' })
  pytest(project)
  assert.match(commit(project), /no run is recorded/)
})

test('a run is recorded in the checkout of the test file, whatever root pytest picks', () => {
  const outer = realpathSync(mkdtempSync(join(tmpdir(), 'tdd-outer-')))
  put(outer, { 'pytest.ini': '[pytest]\n' })
  const project = repository(join(outer, 'inner'))
  put(project, { 'tests/test_a.py': FAILING })
  assert.match(pytest(project, '-vv', 'tests/test_a.py').stdout, /rootdir: .*tdd-outer-\w+\n/)
  assert.equal(commit(project), null)
  const worktree = join(outer, 'w')
  git(project, 'worktree', 'add', '-q', worktree)
  put(worktree, { 'tests/test_b.py': FAILING })
  pytest(project, join(worktree, 'tests/test_b.py'))
  assert.equal(commit(worktree), null)
})

test('a wrong config holds a commit back', () => {
  const project = repository()
  put(project, { 'tests/test_a.py': FAILING, 'tdd.config.json': '{' })
  assert.match(commit(project), /can't be used/)
})

test('a merge needs a run only for the test files changed in it', () => {
  const project = repository()
  git(project, 'switch', '-q', '-c', 'side')
  put(project, { 'tests/test_a.py': FAILING, 'tests/test_b.py': `${PASSING}\n` })
  git(project, 'commit', '-q', '-a', '--no-verify', '-m', 'side')
  git(project, 'switch', '-q', 'main')
  put(project, { 'tests/test_a.py': 'def test_a():\n    assert 1\n' })
  git(project, 'commit', '-q', '-a', '--no-verify', '-m', 'main')
  assert.equal(git(project, 'merge', '-q', 'side').status, 1)
  put(project, { 'tests/test_a.py': `${PASSING}\n\n` })
  assert.match(commit(project), /- tests\/test_a\.py \(no run is recorded\)\n$/)
  pytest(project, 'tests/test_a.py')
  assert.equal(commit(project), null)
})

test('a run leaves no record when it collects only, runs in a hook or is outside git', () => {
  const project = repository()
  pytest(project, '--collect-only')
  spawnSync('uv', PYTEST, { cwd: project, env: { ...env, PRE_COMMIT: '1' } })
  rmSync(join(project, '.git'), { recursive: true })
  assert.equal(pytest(project).status, 0)
  assert.equal(existsSync(join(project, '.tdd')), false)
})

test('a commit that no session of Claude makes needs no run, and none does without the plugin', () => {
  const project = repository()
  put(project, { 'tests/test_a.py': FAILING })
  assert.match(commit(project), /no run is recorded/)
  const { status, stderr } = spawnSync('git', [...GIT, 'commit', '-qm', 'x'], { cwd: project, env: outside, encoding: 'utf8' })
  assert.equal(status, 0, stderr)
  put(project, { 'tests/test_a.py': PASSING })
  git(project, 'config', 'hook.tdd-check.command', git(project, 'config', 'hook.tdd-check.command').stdout.trim().replaceAll(PLUGIN, '/gone'))
  assert.equal(commit(project), null)
})

test('the hooks and files of the project stay as they are', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "tdd-it's-")))
  git(project, 'init', '-q')
  put(project, { 'tdd.config.json': '{}', 'src/a.py': 'A = 1\n' })
  writeFileSync(join(project, '.git/hooks/pre-commit'), '#!/bin/sh\ntouch .git/own-hook-ran\n', { mode: 0o755 })
  env = startSession(project, outside).env
  startSession(project, outside)
  assert.equal(git(project, 'config', '--get-all', 'hook.tdd-check.command').stdout.split('\n').length, 2)
  assert.equal(git(project, 'status', '--porcelain').stdout, '?? src/\n?? tdd.config.json\n')
  assert.equal(commit(project), null)
  assert.equal(existsSync(join(project, '.git/own-hook-ran')), true)
})

test('nothing is set up outside git or beside a gate of the project, and no runs are recorded without pytest', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'tdd-commit-')))
  const recorded = () => startSession(project, outside).env.TDD_CHECK_RECORDS
  const registered = () => git(project, 'config', 'hook.tdd-check.command').stdout !== ''
  assert.equal(recorded(), undefined)
  git(project, 'init', '-q')
  put(project, { '.claude/settings.json': '"x/skills/tdd-check/gate/tdd-gate.sh"' })
  assert.deepEqual([recorded(), registered()], [undefined, false])
  put(project, { '.claude/settings.json': '{}', 'tdd.config.json': '{"newTests": {"command": "npm test"}}' })
  assert.deepEqual([recorded(), registered()], [undefined, true])
  put(project, { 'tdd.config.json': '{"newTests": {"command": "npm test", "commands": [{"files": ["a/**"], "command": "uv run pytest"}]}}' })
  assert.equal(recorded(), '1')
  put(project, { 'tdd.config.json': '{}' })
  assert.equal(recorded(), '1')
})

test('the newest of several copies of the plugin is registered', () => {
  const project = repository()
  const copy = (version) => {
    const plugin = realpathSync(mkdtempSync(join(tmpdir(), 'tdd-plugin-')))
    for (const name of ['gate', 'hooks', 'record', 'package.json']) cpSync(join(PLUGIN, name), join(plugin, name), { recursive: true })
    put(plugin, { '.claude-plugin/plugin.json': JSON.stringify({ version }) })
    return plugin
  }
  const registered = () => git(project, 'config', 'hook.tdd-check.command').stdout
  const [old, newer] = [copy('4.10.0'), copy('99.0.0')]
  startSession(project, outside, old)
  assert.equal(registered().includes(PLUGIN), true)
  startSession(project, outside, newer)
  startSession(project, outside)
  assert.equal(registered().includes(newer), true)
  put(newer, { '.orphaned_at': '' })
  startSession(project, outside)
  assert.equal(registered().includes(PLUGIN), true)
})

test('a git without such hooks is told to the user', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'tdd-commit-')))
  git(project, 'init', '-q')
  put(project, { 'tdd.config.json': '{}', 'bin/git': `#!/bin/bash\n[[ " $* " != *" hook list "* ]] || exit 129\nexec ${spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()} "$@"\n` })
  spawnSync('chmod', ['+x', join(project, 'bin/git')])
  const { env: got, said } = startSession(project, { ...outside, PATH: `${join(project, 'bin')}:${outside.PATH}` })
  assert.match(JSON.parse(said).systemMessage, /needs git 2\.54 or newer, and this is git version .* commits are refused/)
  assert.equal(got.TDD_CHECK_RECORDS, undefined)
})

test('a checkout that still has a copy from 4.x is checked too, and its pytest loads one recorder', () => {
  const project = repository()
  put(project, { 'conftest.py': 'pytest_plugins = ["tdd_record"]\n', 'pytest.ini': '[pytest]\npythonpath = .claude/skills/tdd-check/record\n', 'tests/test_a.py': FAILING })
  cpSync(join(PLUGIN, 'record/tdd_record.py'), join(project, '.claude/skills/tdd-check/record/tdd_record.py'), { recursive: true })
  assert.match(commit(project), /no run is recorded/)
  assert.match(pytest(project).stdout, /1 failed, 1 passed/)
  assert.equal(commit(project), null)
})

const RUNNERS = {
  vitest: { command: ['vitest', 'run'], list: ['vitest', 'list'], text: "import { expect, it } from 'vitest'\nit('a', () => expect(1).toBe(2))\n" },
  jest: { command: ['jest', '--runTestsByPath'], all: ['jest'], list: ['jest', '--listTests'], text: "it('a', () => expect(1).toBe(2))\n" },
  node: { command: ['node', '--test'], file: 'src/[(]b[)]/[[]id[]].test.js', list: ['node', '--check', 'src/a.test.js'], text: "import { it } from 'node:test'\nit('a', () => { throw new Error('x') })\n" },
}

/** A project with JavaScript tests, whose session records their runs. */
function jsRepository(runner, more = {}) {
  const project = realpathSync(mkdtempSync(join(tmpdir(), "tdd js'-")))
  git(project, 'init', '-q', '-b', 'main')
  const type = runner === 'jest' ? {} : { type: 'module' }
  put(project, { 'package.json': JSON.stringify({ ...type, devDependencies: { [runner]: '*' } }), '.gitignore': 'node_modules\n', ...more })
  symlinkSync(join(PLUGIN, 'node_modules'), join(project, 'node_modules'))
  env = startSession(project, outside).env
  git(project, 'add', '-A')
  assert.equal(git(project, 'commit', '-q', '-m', 'base').status, 0)
  return project
}

/** Runs a program of the project. */
function runIn(project, [program, ...args], more = {}) {
  const { status, stdout, stderr } = spawnSync(program, args, { cwd: project, env: { ...env, PATH: `${join(PLUGIN, 'node_modules/.bin')}:${env.PATH}`, ...more }, encoding: 'utf8' })
  return { status, said: stdout + stderr }
}

for (const [runner, { command, all = command, file = 'src/(b)/[id].test.js', list, text }] of Object.entries(RUNNERS)) {
  test(`a commit needs its JavaScript test files run by ${runner}, with their present content`, () => {
    const project = jsRepository(runner)
    put(project, { 'src/a.test.js': text, 'src/(b)/[id].test.js': text })
    assert.match(commit(project), /- src\/\(b\)\/\[id\]\.test\.js \(no run is recorded\)\n- src\/a\.test\.js \(no run is recorded\)\n[^]*NODE_OPTIONS/)
    assert.equal(runIn(project, list).status, 0)
    assert.equal(existsSync(join(project, '.tdd/ran')), false)
    const { status, said } = runIn(project, [...command, file])
    assert.equal(status, 1, said)
    assert.deepEqual(readdirSync(join(project, '.tdd/ran/src')), ['(b)'])
    const refused = commit(project)
    assert.match(refused, /src\/a\.test\.js \(no run/)
    assert.doesNotMatch(refused, /\[id\]/)
    runIn(project, all)
    put(project, { 'src/a.test.js': `${text}\n` })
    assert.match(commit(project), /a\.test\.js \(changed since its last run/)
    put(project, { 'src/a.test.js': text })
    assert.equal(commit(project), null)
  })
}

test('JavaScript test files that no known runner runs need no run', () => {
  const { text } = RUNNERS.jest
  const project = jsRepository('mocha')
  put(project, { 'src/a.test.js': text })
  assert.equal(commit(project), null)
  const other = jsRepository('vitest')
  put(other, { 'e2e/a.spec.ts': `import { test } from '@playwright/test'\n${text}`, 'src/__tests__/helper.js': 'export const a = 1\n' })
  assert.equal(commit(other), null)
  put(other, { 'src/a.test.js': text, 'tdd.config.json': '{"newTests": {"jsCommand": "npm test --"}}' })
  assert.equal(commit(other), null)
})

test('a commit needs no run of the test files whose block in newTests.commands names no known runner', () => {
  const { text } = RUNNERS.jest
  const project = jsRepository('jest')
  const python = 'def test_a():\n    pass\n'
  const commands = [{ files: ['own/**'], command: './run-tests' }]
  put(project, { 'own/a.test.js': text, 'own/test_a.py': python, 'tdd.config.json': JSON.stringify({ newTests: { commands } }) })
  assert.equal(commit(project), null)
  put(project, { 'src/a.test.js': text, 'src/test_a.py': python })
  assert.match(commit(project), /- src\/test_a\.py \(no run is recorded\)\n- src\/a\.test\.js \(no run is recorded\)\n/)
})

test('a nested run is not recorded, nor one whose NODE_OPTIONS lost the recorder', () => {
  const { command, text } = RUNNERS.node
  const project = jsRepository('node')
  put(project, { 'src/a.test.js': text })
  for (const more of [{ PRE_COMMIT: '1' }, { TDD_CHECK_NESTED: '1' }, { NODE_OPTIONS: '--no-warnings' }]) {
    assert.equal(runIn(project, command, more).status, 1)
    assert.match(commit(project), /no run is recorded/, JSON.stringify(more))
  }
  runIn(project, command, { NODE_OPTIONS: `${env.NODE_OPTIONS} --no-warnings` })
  assert.equal(commit(project), null)
})

test('node loads the recorder only in a project with a package.json, beside other options, and never when it is gone', () => {
  assert.equal(repository() && env.NODE_OPTIONS, undefined)
  const project = jsRepository('vitest')
  const start = (plugin) => startSession(project, { ...outside, NODE_OPTIONS: '--no-warnings' }, plugin).env
  assert.equal(start().NODE_OPTIONS, `--no-warnings --require="${join(PLUGIN, 'record/tdd_record.cjs')}"`)
  assert.equal(start().TDD_CHECK_JS_RECORDS, '1')
  put(project, { 'tdd.config.json': '{"newTests": {"jsCommand": "npm test --"}}' })
  assert.deepEqual([start().NODE_OPTIONS, start().TDD_CHECK_JS_RECORDS], ['--no-warnings', undefined])
  put(project, { 'tdd.config.json': '{"newTests": {"jsCommand": "npm test --", "commands": [{"files": ["a/**"], "command": "yarn vitest run"}]}}' })
  assert.equal(start().TDD_CHECK_JS_RECORDS, '1')
  put(project, { 'tdd.config.json': '{}' })
  const plugin = realpathSync(mkdtempSync(join(tmpdir(), 'tdd-plugin-')))
  for (const name of ['gate', 'hooks', 'package.json', '.claude-plugin']) cpSync(join(PLUGIN, name), join(plugin, name), { recursive: true })
  assert.deepEqual([start(plugin).NODE_OPTIONS, start(plugin).TDD_CHECK_JS_RECORDS], ['--no-warnings', undefined])
})
