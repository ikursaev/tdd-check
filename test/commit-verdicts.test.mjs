// The git hook and the verdicts on Claude's writes: real commits in real repositories, with the records the mod leaves.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { startSession } from './plugin.mjs'

const OLD = 'A = 1\n'
const REFUSED = /undo or correct these refused writes, stage that with git add, then commit:\n- src\/a\.py: no failing test/
const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
const env = { ...process.env }
for (const name of Object.keys(env)) if (/^(GIT_|PRE_COMMIT$)/.test(name)) delete env[name]

const git = (cwd, ...args) => spawnSync('git', [...GIT, ...args], { cwd, env, encoding: 'utf8' })

function put(project, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(project, name)), { recursive: true })
    writeFileSync(join(project, name), text)
  }
}

/** A project with the git hook set up and src/a.py committed as OLD. */
function repository() {
  const project = realpathSync(mkdtempSync(join(tmpdir(), 'tdd-verdicts-')))
  git(project, 'init', '-q', '-b', 'main')
  put(project, { 'tdd.config.json': '{}' })
  startSession(project, env)
  put(project, { 'src/a.py': OLD, '.tdd/.gitignore': '*\n' })
  git(project, 'add', '-A')
  assert.equal(git(project, 'commit', '-q', '-m', 'base').status, 0)
  return project
}

const refused = (entry = {}) =>
  JSON.stringify({ entries: [{ id: 'w1', at: 0, before: OLD, reason: 'no failing test', agent: null, session: 's1', ...entry }] })
const pending = (more = {}) =>
  JSON.stringify({ id: 'w1', at: Date.now(), file: 'src/a.py', before: OLD, agent: null, session: 's1', ...more })

/** What the hook says about a commit, or null when it went through. */
function commit(project, ...args) {
  const { status, stderr } = git(project, 'commit', '-q', '-m', 'x', ...args)
  return status === 0 ? null : stderr
}

test('a commit that holds a refused write is refused until the write is undone', () => {
  const project = repository()
  put(project, { 'src/a.py': 'A = 2\n', '.tdd/refused/src/a.py.json': refused() })
  git(project, 'add', '-A')
  assert.match(commit(project), REFUSED)
  // Undone on disk only: the commit would still hold it.
  put(project, { 'src/a.py': OLD, 'src/b.py': 'B = 1\n' })
  assert.match(commit(project), REFUSED)
  git(project, 'add', '-A')
  assert.equal(commit(project), null)
})

test('a refused write that is not in the commit holds nothing back and stays refused', () => {
  const project = repository()
  put(project, { 'src/a.py': 'A = 2\n', 'src/b.py': 'B = 1\n', '.tdd/refused/src/a.py.json': refused() })
  git(project, 'add', 'src/b.py')
  assert.equal(commit(project), null)
  assert.equal(existsSync(join(project, '.tdd/refused/src/a.py.json')), true)
  assert.match(commit(project, '-a'), REFUSED)
})

test('one command can remove files with refused writes and commit', () => {
  const project = repository()
  put(project, {
    'src/a.py': 'A = 2\n',
    'src/new.py': 'N = 1\n',
    'src/b.py': 'B = 1\n',
    '.tdd/refused/src/a.py.json': refused(),
    '.tdd/refused/src/new.py.json': refused({ before: null }),
  })
  git(project, 'add', '-A')
  const command = `rm src/new.py src/a.py && git add -A && git ${GIT.join(' ')} commit -qm x`
  const { status, stderr } = spawnSync('bash', ['-c', command], { cwd: project, env, encoding: 'utf8' })
  assert.equal(status, 0, stderr)
})

test('a commit waits for the verdict on a write it holds', () => {
  const refuse = 'mkdir -p .tdd/refused/src; mv .tdd/r .tdd/refused/src/a.py.json;'
  for (const [action, reason] of [['', null], [refuse, REFUSED]]) {
    const project = repository()
    put(project, { 'src/a.py': 'A = 2\n', '.tdd/r': refused(), '.tdd/pending/w1.json': pending() })
    git(project, 'add', '-A')
    spawn('bash', ['-c', `sleep 0.8; ${action} rm .tdd/pending/w1.json`], { cwd: project, stdio: 'ignore' })
    const from = Date.now()
    const said = commit(project)
    assert.ok(Date.now() - from > 600)
    if (reason === null) assert.equal(said, null)
    else assert.match(said, reason)
  }
})

test('a write that nobody judges holds the commit back without a wait', () => {
  const project = repository()
  put(project, { 'src/a.py': 'A = 2\n' })
  git(project, 'add', '-A')
  const cases = [
    [{ failed: 'the model call failed (rate_limit)' }, /no verdict yet[^]*- src\/a\.py: the model call failed \(rate_limit\)/],
    [{ at: Date.now() - 200_000 }, /no verdict yet[^]*- src\/a\.py: still being judged/],
  ]
  for (const [more, reason] of cases) {
    put(project, { '.tdd/pending/w1.json': pending(more) })
    const from = Date.now()
    assert.match(commit(project), reason)
    assert.ok(Date.now() - from < 5000)
  }
  put(project, { 'tdd.config.json': '{"judgeInBackground": false}' })
  assert.equal(commit(project), null)
})

test('a write without a verdict holds back its text under another name too', () => {
  const project = repository()
  put(project, { 'src/moved.py': 'A = 2\n' })
  git(project, 'add', '-A')
  const blob = git(project, 'hash-object', 'src/moved.py').stdout.trim()
  put(project, { '.tdd/pending/w1.json': pending({ blob, failed: 'rate_limit' }) })
  assert.match(commit(project), /no verdict yet[^]*- src\/a\.py: rate_limit/)
})

test('each worktree answers for its own writes', () => {
  const project = repository()
  const worktree = join(project, 'build/w')
  git(project, 'worktree', 'add', '-q', worktree)
  put(project, { 'src/a.py': 'A = 2\n', '.tdd/refused/src/a.py.json': refused() })
  put(worktree, { 'src/a.py': 'A = 2\n' })
  assert.equal(commit(worktree, '-a'), null)
  assert.match(commit(project, '-a'), REFUSED)
})
