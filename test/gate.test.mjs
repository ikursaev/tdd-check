// The gate, run as the plugin's hooks run it.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { runHook, startSession } from './plugin.mjs'

const folder = () => realpathSync(mkdtempSync(join(tmpdir(), 'tdd-gate-')))
const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd, stdio: 'ignore' })

function repository() {
  const project = folder()
  git(project, 'init', '-q')
  git(project, 'commit', '-q', '--allow-empty', '-m', 'base')
  return project
}

/** The gate's reason for refusing the call, or null. */
function refusal(project, tool, tool_input, more = {}) {
  const payload = { tool_name: tool, tool_input, cwd: project, tool_use_id: 'toolu_1', ...more }
  const { status, stdout, stderr } = runHook('PreToolUse', project, payload, { tool })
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
  const project = folder()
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
    '{\n  "model": "x",\n  "folders" : [\n    "a/b",\n    "lib"\n  ]\n}',
    '{"folders": ["l\\u0069b"]}',
  ]
  for (const text of layouts) {
    writeFileSync(join(project, 'tdd.config.json'), text)
    assert.match(run(project, 'echo x > lib/a.py'), /Edit\/Write/, text)
    assert.equal(run(project, 'echo x > src/a.py'), null, text)
  }
  configure(project, { model: 'sonnet' })
  assert.match(run(project, 'echo x > src/a.py'), /Edit\/Write/)
})

test('tdd.config.json sets the test command and the files that need no test run', () => {
  const project = repository()
  const files = ['**/*.md', '.claude/settings*.json']
  configure(project, { commitCheck: { testCommand: 'npm test' }, skip: { files, exclude: ['docs/spec.md'] } })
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
    [{ testCommand: 'x' }, /unknown key "testCommand"/],
    [{ commitCheck: { hook: true } }, /commitCheck has an unknown key "hook"/],
    [{ skip: { exclusions: [] } }, /unknown key "exclusions"/],
    [{ skip: { files: '**/*.md' } }, /files must be a list/],
    [{ skip: null }, /skip must be an object/],
    [{ commitCheck: { testCommand: ' ' } }, /testCommand must be a text/],
    [{ commitCheck: { session: 'no' } }, /session must be true or false/],
    [{ commitCheck: true }, /commitCheck must be an object/],
    [{ model: '' }, /model must be a text/],
    [{ judgeInBackground: 1 }, /judgeInBackground must be true or false/],
    [{ newTests: { command: '' } }, /newTests\.command must be a text/],
    [{ newTests: { seconds: '9' } }, /newTests\.seconds must be a number from 1 to 600/],
    [{ newTests: { seconds: 601 } }, /newTests\.seconds must be a number/],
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

test('commitCheck.session: false lets a commit through', () => {
  const project = repository()
  configure(project, { commitCheck: { session: false } })
  assert.equal(commit(project, [PYTEST, wrote(project, 'src/a.py')]), null)
  assert.equal(run(project, 'git commit --no-verify -m x'), null)
})

/** A project whose commits a git hook checks. */
function withGitHook() {
  const project = repository()
  configure(project, { commitCheck: { gitHook: true } })
  startSession(project)
  return project
}

test('with commitCheck.gitHook no command may skip the hook', () => {
  const project = withGitHook()
  for (const command of ['git commit -m x', 'git commit --amend --no-edit', 'git log -n 3 && git commit -qam "x"']) {
    assert.equal(run(project, command), null, command)
  }
  const skipping = [
    'git commit --no-verify -m x',
    'git commit -nm x',
    'git -C . commit -an',
    'git commit -m x "--no-verify"',
    'git -c core.hooksPath=/dev/null commit -m x',
    'git config core.hooksPath /tmp',
    'git config core.hooksPath "$X"',
    'git config --unset core.hooksPath',
    'git -c hook.tdd-check.enabled=false commit -m x',
    'git config hook.tdd-check.command true',
    'git config --remove-section hook.tdd-check',
    'bash -c "git commit --no-verify -m x"',
    'bash <<EOF\ngit commit -n -m x\nEOF',
    'echo "$(git commit -n -m x)"',
  ]
  for (const command of skipping) assert.match(run(project, command), /without --no-verify/, command)
})

test('where git does not run the hook, a commit is held to the session', () => {
  const project = repository()
  configure(project, { commitCheck: { gitHook: true } })
  assert.match(commit(project, [PYTEST, wrote(project, 'src/a.py')]), /Run the tests/)
  assert.equal(commit(project, [wrote(project, 'src/a.py'), PYTEST]), null)
})

test('the gate stands aside where the project starts one of its own', () => {
  const project = repository()
  const path = join(project, 'src/a.py')
  leaveMarker(project, path)
  put(join(project, '.claude/settings.json'), { hooks: { PreToolUse: ['bash .claude/skills/tdd-check/gate/tdd-gate.sh'] } })
  for (let i = 0; i < 2; i += 1) assert.equal(write(project, path), null)
  assert.equal(existsSync(join(project, '.tdd/passed/toolu_1')), true)
  assert.equal(run(project, 'echo x > src/a.py'), null)
})

test('without the plugin nothing is refused, and with a gate that fails everything is', () => {
  const project = repository()
  const plugin = folder()
  mkdirSync(join(plugin, 'hooks'))
  writeFileSync(join(plugin, 'hooks/hooks.json'), readFileSync(join(import.meta.dirname, '../hooks/hooks.json')))
  const said = (event, tool) => runHook(event, project, { tool_name: tool, tool_input: { command: 'ls' } }, { tool, plugin })
  for (const [event, tool] of [['SessionStart'], ['PreToolUse', 'Bash'], ['PreToolUse', 'Write'], ['Stop'], ['SubagentStop']]) {
    assert.deepEqual([said(event, tool).status, said(event, tool).stdout], [0, ''], `${event} ${tool}`)
  }
  mkdirSync(join(plugin, 'gate'))
  for (const name of ['tdd-gate.sh', 'tdd-gate.mjs']) writeFileSync(join(plugin, 'gate', name), 'exit(')
  for (const tool of ['Bash', 'Write']) assert.equal(said('PreToolUse', tool).status, 2)
})

test('text that only names a commit or its options is no commit', () => {
  const project = withGitHook()
  const commands = [
    'git commit -m "say --no-verify and -n"',
    "git commit -F - <<'EOF'\nnever git commit --no-verify\nEOF",
    'git commit -m x # not --no-verify',
    'git config core.hooksPath',
    'git config --get core.hooksPath 2>/dev/null; ls',
    'git config hook.tdd-check.command',
  ]
  for (const command of commands) assert.equal(run(project, command), null, command)
  for (const command of ['python3 build/a.py "git commit -m x"', "cat > build/a.sh <<'EOF'\ngit commit -m x\nEOF"]) {
    assert.equal(run(project, command), null, command)
  }
})

test('with commitCheck.gitHook the hook answers for the writes, not the session', () => {
  const project = withGitHook()
  assert.equal(commit(project, [wrote(project, 'src/a.py')]), null)
  put(join(project, 'src/a.py'), 'A = 2\n')
  put(join(project, '.tdd/refused/src/a.py.json'), { entries: [{ id: 'w1', before: null, reason: 'no', session: 's1' }] })
  assert.equal(run(project, 'git commit -m x', { session_id: 's1' }), null)
})

test('the gate asks for the verdicts in a worktree whose copy of the hook does not', () => {
  const project = withGitHook()
  const worktree = join(folder(), 'w')
  git(project, 'worktree', 'add', '-q', worktree)
  const entries = [{ id: 'w1', before: null, reason: 'no failing test', session: 's1' }]
  for (const checkout of [project, worktree]) {
    put(join(checkout, 'src/a.py'), 'A = 2\n')
    put(join(checkout, '.tdd/refused/src/a.py.json'), { entries })
  }
  const check = join(worktree, '.claude/skills/tdd-check/gate/commit-check.mjs')
  put(check, '// 4.0.2: only the test runs\n')
  for (const command of [`cd ${worktree} && git commit -m x`, 'git -C "$W" commit -m x']) {
    assert.match(run(project, command, { session_id: 's1' }), /undo or correct[^]*no failing test$/, command)
  }
  assert.equal(run(project, 'git commit -m x', { session_id: 's1' }), null)
  put(check, "import './verdicts.mjs'\n")
  assert.equal(run(project, `cd ${worktree} && git commit -m x`, { session_id: 's1' }), null)
})

const put = (path, data) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
}

/** A project where every commit may pass but for the verdicts, with one refused or pending write of src/a.py. */
function withRecord(kind, more = {}) {
  const project = repository()
  configure(project, { commitCheck: { session: false } })
  put(join(project, 'src/a.py'), 'A = 2\n')
  const record = { id: 'w1', at: Date.now(), before: 'A = 1\n', reason: 'no failing test', agent: null, session: 's1', ...more }
  if (kind === 'refused') put(join(project, '.tdd/refused/src/a.py.json'), { entries: [record] })
  else put(join(project, '.tdd/pending/w1.json'), { ...record, file: 'src/a.py' })
  return project
}

const REFUSED = /undo or correct these refused writes in a call of their own, then commit:\n- src\/a\.py: no failing test/

test('a refused write holds commits back until its file has the earlier text', () => {
  const project = withRecord('refused')
  for (const command of ['git commit -m x', `git -C ${project} commit -m x`, `cd ${project}/src && git add -A && git commit -m x`]) {
    assert.match(run(project, command, { session_id: 's2' }), REFUSED, command)
  }
  put(join(project, 'src/a.py'), 'A = 1\n')
  assert.equal(run(project, 'git commit -m x'), null)
  put(join(project, 'src/a.py'), 'A = 2\n')
  assert.equal(run(project, 'git commit -m x'), null)
})

test('a refused write that somebody committed is over, and so is every one without judgeInBackground', () => {
  const project = withRecord('refused')
  configure(project, { commitCheck: { session: false }, judgeInBackground: false })
  assert.equal(run(project, 'git commit -m x'), null)
  configure(project, { commitCheck: { session: false } })
  assert.match(run(project, 'git commit -m x'), REFUSED)
  git(project, 'add', 'src/a.py')
  git(project, 'commit', '-q', '-m', 'x')
  assert.equal(run(project, 'git commit -m x'), null)
})

test('a commit elsewhere in the project is held only when its text does not tell where', () => {
  const project = withRecord('refused')
  const worktree = join(folder(), 'w')
  git(project, 'worktree', 'add', '-q', worktree)
  for (const command of [`cd ${worktree} && git commit -m x`, `git -C "${worktree}" commit -m x`, `cd ${worktree}; cd . && git add -A && git commit -m "a b"`]) {
    assert.equal(run(project, command, { session_id: 's1' }), null, command)
  }
  assert.equal(run(project, 'git commit -m x', { cwd: worktree }), null)
  for (const command of ['cd "$W" && git commit -m x', 'git -C $W commit -m x', `(cd ${worktree} && ls); git commit -m x`]) {
    assert.match(run(project, command, { session_id: 's1' }), REFUSED, command)
    assert.equal(run(project, command, { session_id: 's2' }), null, command)
  }
})

test('a commit waits for a verdict', () => {
  const project = withRecord('pending')
  const later = (action) => spawn('bash', ['-c', `sleep 0.6; ${action}`], { cwd: project, stdio: 'ignore' })
  later('rm .tdd/pending/w1.json')
  const from = Date.now()
  assert.equal(run(project, 'git commit -m x'), null)
  assert.ok(Date.now() - from > 500)
  const other = withRecord('pending')
  const entries = JSON.stringify({ entries: [{ id: 'w1', before: 'A = 1\n', reason: 'no failing test' }] })
  put(join(other, 'r.json'), entries)
  spawn('bash', ['-c', 'sleep 0.6; mkdir -p .tdd/refused/src; mv r.json .tdd/refused/src/a.py.json; rm .tdd/pending/w1.json'], { cwd: other, stdio: 'ignore' })
  assert.match(run(other, 'git commit -m x'), REFUSED)
})

test('a write that nobody judges holds commits back without a wait, unless it never ran', () => {
  const cases = [
    [{ failed: 'the model call failed (rate_limit)' }, /no verdict yet[^]*- src\/a\.py: the model call failed \(rate_limit\)/],
    [{ at: Date.now() - 200_000 }, /no verdict yet[^]*- src\/a\.py: still being judged/],
  ]
  for (const [more, reason] of cases) {
    const from = Date.now()
    assert.match(run(withRecord('pending', more), 'git commit -m x'), reason)
    assert.ok(Date.now() - from < 5000)
  }
  assert.equal(run(withRecord('pending', { before: 'A = 2\n' }), 'git commit -m x'), null)
})

function stop(project, more = {}) {
  const payload = { hook_event_name: 'Stop', session_id: 's1', stop_hook_active: false, cwd: project, ...more }
  const { status, stderr } = runHook('Stop', project, payload)
  return [status, stderr]
}

test('the end of a turn tells an agent once of its own refused writes', () => {
  const project = withRecord('refused', { agent: 'a1' })
  assert.deepEqual(stop(project), [0, ''])
  assert.deepEqual(stop(project, { agent_id: 'a1', session_id: 's2' }), [0, ''])
  assert.deepEqual(stop(project, { agent_id: 'a1', stop_hook_active: true }), [0, ''])
  const [status, stderr] = stop(project, { agent_id: 'a1' })
  assert.equal(status, 2)
  assert.match(stderr, /Undo or correct each[^]*- src\/a\.py: no failing test/)
  assert.deepEqual(stop(project, { agent_id: 'a1' }), [0, ''])
  assert.match(run(project, 'git commit -m x'), REFUSED)
})

test('a write without a verdict or a failure lets the turn end', () => {
  assert.deepEqual(stop(withRecord('pending', { failed: 'x' })), [0, ''])
  const project = withRecord('refused')
  writeFileSync(join(project, 'tdd.config.json'), '{')
  assert.notEqual(stop(project)[0], 2)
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
      assert.equal(runHook('PreToolUse', project, payload, { tool }).status, 2, `${tool} ${payload}`)
    }
  }
})
