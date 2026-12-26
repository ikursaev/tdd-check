// The git hook in real repositories: real commits, and records from real pytest runs.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const INSTALL = join(import.meta.dirname, '../install.mjs')
const PASSING = 'def test_a():\n    assert True\n'
const FAILING = 'def test_a():\n    assert False\n'
const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
for (const name of Object.keys(env)) if (/^(GIT_|PRE_COMMIT$|PYTEST_)/.test(name)) delete env[name]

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
  execFileSync('node', [INSTALL, project, '--yes', '--git-hook'], { env })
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
    'tdd.config.json': '{"commitCheck": {"gitHook": true}, "skip": {"files": ["gen/**"]}}',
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

test('the installer adds no conftest.py when another one loads the recorder', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'tdd-commit-')))
  git(project, 'init', '-q')
  put(project, { 'tests/conftest.py': 'pytest_plugins = ["tdd_record"]\n' })
  const said = execFileSync('node', [INSTALL, project, '--yes', '--git-hook'], { env, encoding: 'utf8' })
  assert.equal(existsSync(join(project, 'conftest.py')), false)
  assert.match(said, /The git hook is set up\./)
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

test('a disabled check passes, a wrong config does not', () => {
  const project = repository()
  put(project, { 'tests/test_a.py': FAILING, 'tdd.config.json': '{' })
  assert.match(commit(project), /can't be used/)
  put(project, { 'tdd.config.json': '{}' })
  assert.equal(commit(project), null)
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

test('the installer never changes a file that has its own content', () => {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'tdd-commit-')))
  git(project, 'init', '-q')
  const own = { 'conftest.py': 'X = 1\n', '.pre-commit-config.yaml': 'repos: []\n', 'tdd.config.json': '{"model": "sonnet"}' }
  put(project, own)
  const { status, stdout } = spawnSync('node', [INSTALL, project, '--yes', '--git-hook'], { env, encoding: 'utf8' })
  assert.equal(status, 0)
  for (const part of ['pytest_plugins', 'commit-check.mjs', 'pre-commit install']) assert.ok(stdout.includes(part), part)
  for (const name of ['conftest.py', '.pre-commit-config.yaml']) assert.equal(readFileSync(join(project, name), 'utf8'), own[name])
  const settings = JSON.parse(readFileSync(join(project, 'tdd.config.json'), 'utf8'))
  assert.deepEqual(settings, { model: 'sonnet', commitCheck: { gitHook: true } })
  assert.equal(existsSync(join(project, '.git/hooks/pre-commit')), false)
})
