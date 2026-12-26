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

function transcript(path, lines) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${lines.join('\n')}\n`)
  return path
}

const wrote = (project, path) => use('Write', { file_path: join(project, path), content: 'x' })
const configure = (project, config) => writeFileSync(join(project, 'tdd.config.json'), JSON.stringify(config))

/** The gate's reason for refusing a commit after these transcript lines, or null. */
const commit = (project, lines) =>
  run(project, 'git commit -m x', { transcript_path: transcript(join(folder(), 't.jsonl'), lines) })

test('a commit needs a test run after the last write that is not documentation', () => {
  const project = repository()
  assert.match(commit(project, [TEXT]), /Run the tests \(pytest\) in this session/)
  assert.equal(commit(project, [wrote(project, 'src/a.py'), PYTEST, TEXT]), null)
  assert.match(commit(project, [PYTEST, wrote(project, 'src/a.py')]), /after the last write to .*src\/a\.py/)
  assert.notEqual(commit(project, [PYTEST, wrote(project, 'a.toml'), wrote(project, 'a.md')]), null)
  for (const path of ['a.md', 'src/a.md', '.claude/skills/b/a.md']) {
    assert.equal(commit(project, [wrote(project, path)]), null, path)
  }
})

test('a write outside the project needs no test run, one in its other worktree does', () => {
  const project = repository()
  const worktree = join(folder(), 'w')
  git(project, 'worktree', 'add', '-q', worktree)
  assert.equal(commit(project, [PYTEST, wrote(folder(), 'src/a.py')]), null)
  assert.notEqual(commit(project, [PYTEST, wrote(worktree, 'src/a.py')]), null)
  assert.equal(commit(project, [PYTEST, wrote(worktree, 'docs/a.md')]), null)
})

test('tdd.config.json sets the checked folders', () => {
  const project = repository()
  configure(project, { folders: ['lib', 'packages/api/code.d'] })
  for (const name of ['lib/a.py', 'packages/api/code.d/a.ts']) {
    assert.match(write(project, join(project, name)), /did not run/, name)
    leaveMarker(project, join(project, name))
    assert.equal(write(project, join(project, name)), null, name)
  }
  for (const name of ['src/a.py', 'library/a.py', 'code.d/a.ts', 'packages/api/a.ts']) {
    assert.equal(write(project, join(project, name)), null, name)
  }
  assert.match(run(project, 'echo x > lib/a.py'), /under lib\/ and packages\/api\/code\.d\/ with/)
  assert.match(run(project, 'sed -i s/a/b/ $(find lib)'), /names lib or packages\/api\/code\.d anywhere/)
  assert.notEqual(run(project, 'cd packages/api && echo x > code.d/a.ts'), null)
  for (const command of ['echo x > src/a.py', 'echo x > packages/api/codeXd/a.ts', 'ls lib']) {
    assert.equal(run(project, command), null, command)
  }
})

test('a skipped file needs neither a marker nor a test run, unless it is excluded', () => {
  const project = repository()
  assert.equal(write(project, join(project, 'src/a.md')), null)
  configure(project, { skip: { files: ['src/gen/**', '**/*.md'], exclude: ['**/tests/**', 'src/gen/main.py'] } })
  for (const path of ['src/gen/a.py', 'src/.b/a.md']) {
    assert.equal(write(project, join(project, path)), null, path)
    assert.equal(commit(project, [PYTEST, wrote(project, path)]), null, path)
  }
  for (const path of ['src/a.py', 'src/gen/main.py', 'tests/a.md']) {
    assert.match(write(project, join(project, path)), /did not run/, path)
    assert.notEqual(commit(project, [PYTEST, wrote(project, path)]), null, path)
  }
  assert.notEqual(commit(project, [PYTEST, wrote(project, '.c/tests/a.md')]), null)
})

test('blockShellWrites: false lets shell commands write, and changes no other check', () => {
  const project = repository()
  configure(project, { blockShellWrites: false })
  for (const command of ['echo x > src/a.py', 'git apply build/x.diff', 'sed -i s/a/b/ src/a.py']) {
    assert.equal(run(project, command), null, command)
  }
  assert.match(write(project, join(project, 'src/a.py')), /did not run/)
  assert.notEqual(commit(project, [PYTEST, wrote(project, 'src/a.py')]), null)
  configure(project, { blockShellWrites: true })
  assert.notEqual(run(project, 'echo x > src/a.py'), null)
})

test('the shell check before Node finds the folders in any layout of the file', () => {
  const project = repository()
  const layouts = [
    '{"folders":["lib"]}',
    '{\n  "testCommand": "x",\n  "folders" : [\n    "a/b",\n    "lib"\n  ]\n}',
    '{"folders": ["l\\u0069b"]}',
  ]
  for (const text of layouts) {
    writeFileSync(join(project, 'tdd.config.json'), text)
    assert.match(run(project, 'echo x > lib/a.py'), /Edit\/Write/, text)
    assert.equal(run(project, 'echo x > src/a.py'), null, text)
  }
  configure(project, { testCommand: 'npm test' })
  assert.match(run(project, 'echo x > src/a.py'), /Edit\/Write/)
})

test('tdd.config.json sets the test command and the files that need no test run', () => {
  const project = repository()
  const files = ['**/*.md', '.claude/settings*.json']
  configure(project, { testCommand: 'npm test', skip: { files, exclude: ['docs/spec.md'] } })
  const tests = use('Bash', { command: 'CI=1 npm  test -- a' })
  for (const path of ['src/a.md', '.claude/settings.json', '.claude/settings.local.json', 'docs/b/spec.md']) {
    assert.equal(commit(project, [tests, wrote(project, path)]), null, path)
  }
  for (const path of ['docs/spec.md', '.claude/settings/a.json', 'b/.claude/settings.json', 'a.mdx', 'xmd']) {
    assert.match(commit(project, [tests, wrote(project, path)]), /npm test/, path)
  }
  assert.notEqual(commit(project, [PYTEST]), null)
  assert.notEqual(commit(project, [use('Bash', { command: 'git commit -m "npm test"' })]), null)
})

test('a key left out of tdd.config.json keeps its default', () => {
  const project = repository()
  configure(project, { skip: { files: ['**/*.txt'] } })
  assert.equal(commit(project, [PYTEST, wrote(project, 'a.txt')]), null)
  assert.equal(commit(project, [PYTEST, wrote(project, 'src/a.txt')]), null)
  assert.notEqual(commit(project, [PYTEST, wrote(project, 'a.md')]), null)
})

test('writes and guarded commands are refused while tdd.config.json is wrong', () => {
  const project = repository()
  const cases = [
    [{ skipp: {} }, /unknown key "skipp"/],
    [{ skip: { exclusions: [] } }, /unknown key "exclusions"/],
    [{ skip: { files: '**/*.md' } }, /files must be a list/],
    [{ skip: null }, /skip must be an object/],
    [{ model: '' }, /model must be a text/],
    [{ testCommand: ' ' }, /testCommand must be a text/],
    [{ blockShellWrites: 'false' }, /blockShellWrites must be true or false/],
    [[], /must be an object/],
    [{ folders: [] }, /at least one folder/],
    [{ folders: 'src' }, /at least one folder/],
    [{ folders: ['src', '../lib'] }, /"\.\.\/lib", which is not a plain path/],
    [{ folders: ['src/'] }, /not a plain path/],
    [{ folders: ['.'] }, /not a plain path/],
  ]
  for (const [config, reason] of cases) {
    configure(project, config)
    assert.match(commit(project, [PYTEST]), reason)
    assert.match(write(project, join(project, 'docs/a.md')), reason)
    assert.match(run(project, 'echo x > src/a.py'), reason)
  }
  writeFileSync(join(project, 'tdd.config.json'), '{')
  assert.match(commit(project, [PYTEST]), /tdd\.config\.json can't be used/)
  assert.equal(run(project, 'git status'), null)
  assert.equal(write(project, join(project, 'tdd.config.json')), null)
  assert.equal(write(project, join(folder(), 'a.md')), null)
})

test("a subagent's commit is judged by its own transcript", () => {
  const project = repository()
  const transcript_path = transcript(join(folder(), 't.jsonl'), [PYTEST])
  transcript(join(dirname(transcript_path), 't/subagents/agent-a1.jsonl'), [wrote(project, 'src/a.py')])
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
