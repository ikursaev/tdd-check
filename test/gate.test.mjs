// The gate, run as the settings entries that install.mjs writes run it.
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'

const INSTALL = join(import.meta.dirname, '../install.mjs')
const folder = () => realpathSync(mkdtempSync(join(tmpdir(), 'tdd-gate-')))
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, stdio: 'ignore' })

function installed() {
  const project = folder()
  execFileSync('node', [INSTALL, project, '--yes'])
  return project
}

function repository() {
  const project = installed()
  git(project, 'init', '-q')
  git(project, 'commit', '-q', '--allow-empty', '-m', 'base')
  return project
}

function start(project, input, tool = 'Bash') {
  const { hooks } = JSON.parse(readFileSync(join(project, '.claude/settings.json'), 'utf8'))
  const entry = hooks.PreToolUse.find(({ matcher }) => matcher.split('|').includes(tool))
  const env = { ...process.env, CLAUDE_PROJECT_DIR: project }
  return spawnSync('bash', ['-c', entry.hooks[0].command], { input, env, cwd: project, encoding: 'utf8' })
}

/** The gate's reason for refusing the call, or null. */
function refusal(project, tool, tool_input, more = {}) {
  const payload = { tool_name: tool, tool_input, cwd: project, tool_use_id: 'toolu_1', ...more }
  const { status, stdout, stderr } = start(project, JSON.stringify(payload), tool)
  assert.equal(status, 0, stderr)
  if (stdout === '') return null
  const decision = JSON.parse(stdout).hookSpecificOutput
  assert.equal(decision.permissionDecision, 'deny')
  return decision.permissionDecisionReason
}

const write = (project, file_path, more) => refusal(project, 'Write', { file_path, content: 'x' }, more)
const run = (project, command, more) => refusal(project, 'Bash', { command }, more)

function leaveMarker(checkout, path, name = 'toolu_1') {
  const marker = join(checkout, '.tdd/passed', name)
  mkdirSync(dirname(marker), { recursive: true })
  writeFileSync(marker, `${path}\n`)
  return marker
}

test('a write the mod passed goes through once', () => {
  const project = repository()
  const path = join(project, 'src/a.py')
  const marker = leaveMarker(project, path)
  assert.equal(write(project, path), null)
  assert.equal(existsSync(marker), false)
  assert.match(write(project, path), /did not run/)
})

test('a write without its own marker is refused', () => {
  const project = repository()
  const path = join(project, 'src/a.py')
  const marker = leaveMarker(project, path)
  for (const tool_use_id of ['toolu_2', '../passed/toolu_1', '', undefined]) {
    assert.match(write(project, path, { tool_use_id }), /did not run/)
  }
  assert.match(write(project, join(project, 'src/b.py')), /did not run/)
  assert.equal(existsSync(marker), true)
})

test('a marker older than a day is removed, a newer one stays', () => {
  const project = repository()
  const path = join(project, 'src/a.py')
  const old = leaveMarker(project, path, 'old')
  utimesSync(old, new Date(0), new Date(0))
  const other = leaveMarker(project, path, 'other')
  leaveMarker(project, path)
  assert.equal(write(project, path), null)
  assert.deepEqual([existsSync(old), existsSync(other)], [false, true])
})

test('every way to name a guarded file needs a marker', () => {
  const project = repository()
  mkdirSync(join(project, 'src'))
  symlinkSync(join(project, 'src'), join(project, 'alias'))
  for (const name of ['tests/new/test_a.py', 'src/page.js', 'docs/../src/a.py', 'SRC/a.py', 'alias/a.py']) {
    assert.notEqual(write(project, `${project}/${name}`), null, name)
  }
  assert.notEqual(refusal(project, 'NotebookEdit', { notebook_path: `${project}/src/a.ipynb` }), null)
})

test('other files need none', () => {
  const project = repository()
  for (const name of ['docs/a.md', 'webapp/src/a.ts', 'docs/src-notes.md']) {
    assert.equal(write(project, join(project, name)), null, name)
  }
  assert.equal(write(project, join(repository(), 'src/a.py')), null)
})

test('a worktree of the project uses its own markers', () => {
  const project = repository()
  const worktree = join(project, 'build/wt/a')
  git(project, 'worktree', 'add', '-q', worktree)
  const path = join(worktree, 'src/a.py')
  leaveMarker(project, path)
  assert.notEqual(write(project, path), null)
  leaveMarker(worktree, path)
  assert.equal(write(project, path), null)
})

test('a project without git is guarded too', () => {
  const project = installed()
  const path = join(project, 'src/a.py')
  assert.notEqual(write(project, path), null)
  leaveMarker(project, path)
  assert.equal(write(project, path), null)
})

test('a shell write is refused unless it runs elsewhere', () => {
  const project = repository()
  const other = repository()
  assert.match(run(project, 'echo x > src/a.py'), /Edit\/Write/)
  assert.match(run(project, `${'true;\n'.repeat(3000)}echo x > src/a.py`), /Edit\/Write/)
  assert.equal(run(project, 'git status'), null)
  assert.equal(run(project, 'ls src && echo x > build/a.txt'), null)
  assert.equal(run(project, `cd ${other} && echo x > src/a.py`), null)
  assert.equal(run(project, `cd '${other}' && echo x > src/a.py`), null)
  assert.notEqual(run(project, `cd ${other}/../${other.split('/').at(-1)} && echo x > src/a.py`), null)
  assert.notEqual(run(project, `cd ${other} && cd ${project} && echo x > src/a.py`), null)
  assert.notEqual(run(project, `cd ${project} && echo x > src/a.py`), null)
})

test('the shell check before Node lets no broken rule through', () => {
  const project = repository()
  const commands = [
    'echo x > tests/a.py',
    'cd tests\ncat > a.py',
    'sed -i s/a/b/ $(find src)',
    'git apply build/x.diff',
    'git am < build/x.mbox',
    'patch -p1 < build/x.diff',
    'git restore --source main .',
  ]
  for (const command of commands) assert.notEqual(run(project, command), null, command)
})

const use = (name, input) =>
  JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name, input }] } })
const TEXT = JSON.stringify({ type: 'user', message: { content: 'say "tool_use"' } })
const PYTEST = use('Bash', { command: 'uv run pytest tests/test_a.py' })
const EDIT = use('Edit', { file_path: '/p/src/a.py', old_string: 'a', new_string: 'b' })

function transcript(path, lines) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${lines.join('\n')}\n`)
  return path
}

test('a commit needs pytest after the last write that is not documentation', () => {
  const project = repository()
  const cases = [
    [[TEXT], false],
    [[EDIT, PYTEST, TEXT], true],
    [[PYTEST, EDIT], false],
    [[PYTEST, use('Write', { file_path: '/p/docs/a.md', content: 'x' })], true],
  ]
  for (const [lines, allowed] of cases) {
    const transcript_path = transcript(join(folder(), 't.jsonl'), lines)
    assert.equal(run(project, 'git commit -m x', { transcript_path }) === null, allowed)
  }
})

test("a subagent's commit is judged by its own transcript", () => {
  const project = repository()
  const transcript_path = transcript(join(folder(), 't.jsonl'), [PYTEST])
  transcript(join(dirname(transcript_path), 't/subagents/agent-a1.jsonl'), [EDIT])
  assert.equal(run(project, 'git commit -m x', { transcript_path }), null)
  assert.notEqual(run(project, 'git commit -m x', { transcript_path, agent_id: 'a1' }), null)
})

test('a failure of the gate blocks the call', () => {
  const project = repository()
  for (const tool of ['Bash', 'Write']) {
    for (const payload of ['', 'not json: src', '{"tool_name": "Bash", "tool_input": {}, "cwd": "/src"}']) {
      assert.equal(start(project, payload, tool).status, 2, `${tool} ${payload}`)
    }
  }
  execFileSync('rm', ['-r', join(project, '.claude/skills/tdd-check')])
  assert.equal(start(project, '{}').status, 2)
})
