// The gate, run as the plugin's hooks run it.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { runHook } from './plugin.mjs'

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

test('without judgeInBackground an edit of a notebook is refused with what to do', () => {
  const project = repository()
  writeFileSync(join(project, 'tdd.config.json'), '{"judgeInBackground": false}')
  assert.match(refusal(project, 'NotebookEdit', { notebook_path: `${project}/src/a.ipynb` }), /judged only after it ran[^]*skip\.files/)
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

test('a checkout with its git folder elsewhere, like a submodule, is guarded by its own settings', () => {
  const project = folder()
  git(project, 'init', '-q', '--separate-git-dir', join(folder(), 'm'), '.')
  configure(project, { folders: ['lib'] })
  assert.match(write(project, join(project, 'lib/a.py')), /did not run/)
  assert.match(run(project, 'echo x > lib/a.py'), /Edit\/Write/)
  assert.equal(run(project, 'echo x > src/a.py'), null)
})

test('a worktree of a bare repository has its own settings or the defaults, like in the mod', () => {
  const [seed, home] = [repository(), folder()]
  const [bare, own, plain] = ['r.git', 'own', 'plain'].map((name) => join(home, name))
  git(home, 'clone', '-q', '--bare', seed, bare)
  for (const worktree of [own, plain]) git(bare, 'worktree', 'add', '-q', worktree)
  configure(own, { folders: ['lib'] })
  for (const [checkout, checked, other] of [[own, 'lib', 'src'], [plain, 'src', 'lib']]) {
    assert.match(write(own, join(checkout, checked, 'a.py')), /did not run/)
    assert.equal(write(own, join(checkout, other, 'a.py')), null)
  }
})

test('a submodule inside a worktree is held to its own settings', () => {
  const outer = repository()
  const worktree = join(folder(), 'w')
  git(outer, 'worktree', 'add', '-q', worktree)
  const project = join(worktree, 'm')
  mkdirSync(join(outer, '.git/worktrees/w/modules'))
  git(worktree, 'init', '-q', '--separate-git-dir', join(outer, '.git/worktrees/w/modules/m'), project)
  configure(project, { folders: ['lib'] })
  assert.match(run(project, 'echo x > lib/a.py'), /Edit\/Write/)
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

test('a command that starts elsewhere but names a worktree does not run elsewhere', () => {
  const project = repository()
  const worktree = join(folder(), 'feature')
  git(project, 'worktree', 'add', '-q', worktree)
  assert.match(run(project, `cd ${folder()} && echo x > ${worktree}/src/a.py`), /Edit\/Write/)
})

test('a folder right after a short option names its checkout', () => {
  const project = repository()
  const [parent, name] = [dirname(project), project.split('/').at(-1)]
  for (const option of [`-d${project}`, `-d${name}`]) {
    assert.match(run(project, `cd ${parent} && patch ${option} src/a.py < x.diff`), /Edit\/Write/, option)
  }
  assert.equal(run(project, `cd ${parent} && echo x > my-d${name}/src/a.py`), null)
})

test('a Monitor is held to the text rules, also where the mod compares, and may read or listen to a socket', () => {
  const project = repository()
  const monitor = (tool_input) => refusal(project, 'Monitor', tool_input)
  assert.equal(monitor({ command: 'tail -f src/a.py' }), null)
  assert.equal(monitor({ ws: { url: 'ws://localhost/src' } }), null)
  mkdirSync(join(project, '.tdd/running'), { recursive: true })
  writeFileSync(join(project, '.tdd/running/toolu_1.json'), '{}')
  assert.equal(run(project, 'echo x > src/a.py'), null)
  assert.match(monitor({ command: 'echo x > src/a.py' }), /Edit\/Write/)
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

const configure = (project, config) => writeFileSync(join(project, 'tdd.config.json'), JSON.stringify(config))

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

test('a session in a subfolder or a worktree has the settings of the checkout, or else of the main one', () => {
  const project = repository()
  configure(project, { folders: ['lib'] })
  const [docs, own, bare] = ['docs', 'build/wt/own', 'build/wt/bare'].map((name) => join(project, name))
  mkdirSync(docs)
  for (const worktree of [own, bare]) git(project, 'worktree', 'add', '-q', worktree)
  configure(own, { folders: ['app'] })
  for (const [start, checkout, checked, other] of [[docs, project, 'lib', 'src'], [own, own, 'app', 'lib'], [bare, bare, 'lib', 'src'], [project, own, 'app', 'lib']]) {
    assert.match(write(start, join(checkout, checked, 'a.py')), /did not run/, start)
    assert.equal(write(start, join(checkout, other, 'a.py')), null, start)
    const more = { cwd: checkout }
    assert.match(run(start, `echo x > ${checked}/a.py`, more), /Edit\/Write/, start)
    assert.equal(run(start, `echo x > ${other}/a.py`, more), null, start)
  }
})

test('a command that starts outside the project is held to the settings of the project', () => {
  const project = repository()
  configure(project, { folders: ['lib'] })
  assert.match(run(project, `echo x > ${project}/lib/a.py`, { cwd: folder() }), /Edit\/Write/)
})

test('a shell write in a project without git is held to its settings', () => {
  const project = folder()
  configure(project, { folders: ['lib'] })
  assert.match(run(project, 'echo x > lib/a.py'), /Edit\/Write/)
})

test('a skipped file needs no marker, unless it is excluded', () => {
  const project = repository()
  assert.equal(write(project, join(project, 'src/a.md')), null)
  configure(project, { skip: { files: ['src/gen/**', '**/*.md'], exclude: ['**/tests/**', 'src/gen/main.py'] } })
  for (const path of ['src/gen/a.py', 'src/.b/a.md']) {
    assert.equal(write(project, join(project, path)), null, path)
  }
  for (const path of ['src/a.py', 'src/gen/main.py', 'tests/a.md']) {
    assert.match(write(project, join(project, path)), /did not run/, path)
  }
})

test('Node starts for a command only when the mod does not compare all that it may write, or a rule may still hold', () => {
  const project = repository()
  mkdirSync(join(project, 'docs'))
  mkdirSync(join(project, 'bin'))
  writeFileSync(join(project, 'bin/node'), '#!/bin/sh\nexit 3\n', { mode: 0o755 })
  const starts = (command, cwd = project) => {
    const payload = { session_id: 's1', cwd, tool_name: 'Bash', tool_input: { command }, tool_use_id: 'toolu_1' }
    return runHook('PreToolUse', project, payload, { tool: 'Bash', env: { ...process.env, PATH: `${join(project, 'bin')}:${process.env.PATH}` } }).status !== 0
  }
  const record = (covers) => put(join(project, '.tdd/running/toolu_1.json'), { covers })
  assert.equal(starts('ls'), true)
  record(false)
  assert.equal(starts('ls'), true)
  record(true)
  for (const command of ['ls', 'echo x > src/a.py', 'patch -p1 < x.diff']) assert.deepEqual([starts(command), starts(command, join(project, 'docs'))], [false, false], command)
  for (const command of ['git commit -m x', 'git -c core.hooksPath=x pull', 'git config --remove-section hook.tdd-check', 'cp a TDD.config.json']) {
    assert.equal(starts(command), true, command)
  }
})

test('a key left out of tdd.config.json keeps its default', () => {
  const project = repository()
  configure(project, { skip: { files: ['**/*.txt'] } })
  assert.equal(write(project, join(project, 'src/a.txt')), null)
  assert.match(write(project, join(project, 'src/a.md')), /did not run/)
})

test('writes and guarded commands are refused while tdd.config.json is wrong', () => {
  const project = repository()
  const cases = [
    [{ testCommand: 'x' }, /unknown key "testCommand"/],
    [{ skip: { exclusions: [] } }, /unknown key "exclusions"/],
    [{ skip: { files: '**/*.md' } }, /files must be a list/],
    [{ skip: null }, /skip must be an object/],
    [{ model: '' }, /model must be a text/],
    [{ effort: 'huge' }, /effort must be low, medium, high, xhigh, max, or null/],
    [{ maxEvents: 0 }, /maxEvents must be a whole number from 1 to 100/],
    [{ maxEvents: 2.5 }, /maxEvents must be a whole number/],
    [{ maxEvents: 101 }, /maxEvents must be a whole number/],
    [{ fastPath: 'yes' }, /fastPath must be true or false/],
    [{ judgeInBackground: 1 }, /judgeInBackground must be true or false/],
    [{ newTests: { command: '' } }, /newTests\.command must be a text/],
    [{ newTests: { commands: { files: ['**'], command: 'x' } } }, /newTests\.commands must be a list/],
    [{ newTests: { commands: [{ file: ['**'], command: 'x' }] } }, /newTests\.commands\[0\] has an unknown key "file"/],
    [{ newTests: { commands: [{ files: ['**'], command: 'x' }, { files: [], command: 'x' }] } }, /newTests\.commands\[1\]\.files must be a list of at least one pattern/],
    [{ newTests: { commands: [{ files: ['**'] }] } }, /newTests\.commands\[0\]\.command must be a text/],
    [{ newTests: { seconds: '9' } }, /newTests\.seconds must be a number from 1 to 600/],
    [{ newTests: { seconds: 601 } }, /newTests\.seconds must be a number/],
    [[], /must be an object/],
    [{ folders: [] }, /at least one folder/],
    [{ folders: 'src' }, /at least one folder/],
    [{ folders: ['src', '../lib'] }, /"\.\.\/lib", which is not a plain path/],
    [{ folders: ['src/'] }, /not a plain path/],
    [{ folders: ['.'] }, /not a plain path/],
  ]
  for (const [config, reason] of cases) {
    configure(project, config)
    assert.match(run(project, 'git commit -m x'), reason)
    assert.match(write(project, join(project, 'docs/a.md')), reason)
    assert.match(run(project, 'echo x > src/a.py'), reason)
  }
  writeFileSync(join(project, 'tdd.config.json'), '{')
  assert.match(run(project, 'git commit -m x'), /tdd\.config\.json can't be used/)
  assert.match(run(project, 'echo x > lib/a.py'), /tdd\.config\.json can't be used/)
  for (const command of ['git status', 'cat src/a.py', 'cat tdd.config.json']) assert.equal(run(project, command), null, command)
  assert.equal(write(project, join(project, 'tdd.config.json')), null)
  assert.equal(write(project, join(folder(), 'a.md')), null)
})

/** What the gate says of a call: 'ask', 'deny' or null. */
function decision(project, tool, tool_input, cwd = project) {
  const payload = { tool_name: tool, tool_input, cwd, tool_use_id: 'toolu_1' }
  const { status, stdout, stderr } = runHook('PreToolUse', project, payload, { tool })
  assert.equal(status, 0, stderr)
  return stdout === '' ? null : JSON.parse(stdout).hookSpecificOutput.permissionDecision
}

test('the user is asked before a write to tdd.config.json, unless the settings are wrong', () => {
  const project = repository()
  const worktree = join(project, 'build/wt/a')
  git(project, 'worktree', 'add', '-q', worktree)
  const all = [project, worktree].map((root) => ({ file_path: join(root, 'tdd.config.json'), content: '{}' }))
  const said = () => all.map((input) => decision(project, 'Write', input))
  assert.deepEqual(said(), ['ask', 'ask'])
  configure(project, { fastPath: true })
  assert.deepEqual(said(), ['ask', 'ask'])
  configure(worktree, { folders: [] })
  assert.deepEqual(said(), ['ask', null])
  assert.equal(decision(project, 'Write', { file_path: join(project, 'docs/tdd.config.json'), content: '{}' }), null)
})

test('the user is asked before a command that writes tdd.config.json, unless the settings are wrong', () => {
  const project = repository()
  const writes = [
    'echo {} > tdd.config.json',
    `cd ${folder()} && echo {} >> "${project}/tdd.config.json"`,
    'jq .x build/a.json | tee ./tdd.config.json',
    "sed -i '' s/a/b/ tdd.config.json",
    "sed -E -i '' 's/a/b/' tdd.config.json",
    'echo {} > "/my projects/../$PWD/tdd.config.json"',
    'rm -f tdd.config.json',
    'cp build/a.json tdd.config.json',
    'git checkout main -- tdd.config.json',
    "python3 - <<'EOF'\nopen('tdd.config.json', 'w')\nEOF",
    'echo {} >| tdd.config.json',
    'mv build/a.json tdd.config.json',
    'touch tdd.config.json',
    'ln -sf build/a.json tdd.config.json',
    'dd if=build/a.json of=tdd.config.json',
    'truncate -s 0 tdd.config.json',
    'curl -o tdd.config.json localhost',
    "perl -pi -e 's/a/b/' tdd.config.json",
    'git restore tdd.config.json',
    `node -e "fs.writeFileSync('tdd.config.json', '{}')"`,
    `python -c "open('tdd.config.json', 'w')"`,
  ]
  const others = [
    'cat tdd.config.json',
    'jq .x tdd.config.json 2>/dev/null > build/x',
    'git diff tdd.config.json; rm build/x',
    `cd ${folder()} && echo {} > tdd.config.json`,
  ]
  const said = (commands) => commands.map((command) => [command, decision(project, 'Bash', { command })])
  assert.deepEqual(said(writes), writes.map((command) => [command, 'ask']))
  assert.deepEqual(said(others), others.map((command) => [command, null]))
  assert.equal(decision(project, 'Bash', { command: 'echo {} > tdd.config.json; echo x > src/a.py' }), 'deny')
  configure(project, { model: '' })
  assert.deepEqual(said(['cat tdd.config.json', 'echo {} > tdd.config.json']).map(([, what]) => what), [null, null])
})

test('the user is asked for the settings in any case, where the file system ignores it', (t) => {
  const project = repository()
  configure(project, {})
  if (!existsSync(join(project, 'TDD.config.json'))) return t.skip('this file system minds the case')
  assert.equal(decision(project, 'Write', { file_path: join(project, 'TDD.config.json'), content: '{}' }), 'ask')
  assert.equal(decision(project, 'Bash', { command: 'echo {} > TDD.config.json' }), 'ask')
})

test('the settings of earlier versions are ignored', () => {
  const project = repository()
  configure(project, { commitCheck: { session: true, gitHook: false, testCommand: 'npm test' }, blockShellWrites: false, compareShellWrites: false, shellWrites: 'allow' })
  assert.match(run(project, 'echo x > src/a.py'), /Edit\/Write/)
  assert.equal(run(project, 'git commit -m x'), null)
  assert.match(run(project, 'git commit --no-verify -m x'), /without --no-verify/)
})

test('no command may skip the git hook', () => {
  const project = repository()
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

test('no command may skip the git hook from a folder outside the project either', () => {
  const project = repository()
  const worktree = join(folder(), 'feature')
  git(project, 'worktree', 'add', '-q', worktree)
  assert.match(run(project, `cd ${folder()} && git -C ${worktree} commit --no-verify -m x`), /without --no-verify/)
  assert.equal(run(project, `cd ${folder()} && git -C ${worktree} commit -m x`), null)
})

test('a commit is refused where git does not run the check, and the gate registers it when it is missing', () => {
  const project = repository()
  const real = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  mkdirSync(join(project, 'bin'))
  writeFileSync(join(project, 'bin/git'), `#!/bin/bash\n[[ " $* " != *" hook list "* ]] || exit 129\nexec ${real} "$@"\n`, { mode: 0o755 })
  const call = { tool_name: 'Bash', tool_input: { command: 'git commit -m x' }, cwd: project }
  const env = { ...process.env, PATH: `${project}/bin:${process.env.PATH}` }
  assert.match(runHook('PreToolUse', project, call, { tool: 'Bash', env }).stdout, /needs git 2\.54 or newer, and this is git version/)
  assert.equal(run(folder(), 'git commit -m x'), null)
  git(project, 'config', '--remove-section', 'hook.tdd-check')
  assert.equal(run(project, 'git commit -m x'), null)
  assert.match(execFileSync('git', ['hook', 'list', 'pre-commit'], { cwd: project, encoding: 'utf8' }), /tdd-check/)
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
  const project = repository()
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

const put = (path, data) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof data === 'string' ? data : JSON.stringify(data))
}

/** A project with one refused or pending write of src/a.py. */
function withRecord(kind, more = {}) {
  const project = repository()
  put(join(project, 'src/a.py'), 'A = 2\n')
  const record = { id: 'w1', at: Date.now(), before: 'A = 1\n', reason: 'no failing test', agent: null, session: 's1', ...more }
  if (kind === 'refused') put(join(project, '.tdd/refused/src/a.py.json'), { entries: [record] })
  else put(join(project, '.tdd/pending/w1.json'), { ...record, file: 'src/a.py' })
  return project
}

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
})

test('a refused write is over once it is undone, committed by somebody or no longer judged in the background', () => {
  const undone = withRecord('refused')
  put(join(undone, 'src/a.py'), 'A = 1\n')
  assert.deepEqual(stop(undone), [0, ''])
  put(join(undone, 'src/a.py'), 'A = 2\n')
  assert.deepEqual(stop(undone), [0, ''])
  const project = withRecord('refused')
  configure(project, { judgeInBackground: false })
  assert.deepEqual(stop(project), [0, ''])
  configure(project, {})
  git(project, 'add', 'src/a.py')
  git(project, 'commit', '-q', '-m', 'x')
  assert.deepEqual(stop(project), [0, ''])
})

test('the end of a turn goes by the settings of the checkout that holds the refused write', () => {
  const project = withRecord('refused')
  configure(project, { judgeInBackground: false })
  const worktree = join(project, 'build/wt/a')
  git(project, 'worktree', 'add', '-q', worktree)
  configure(worktree, {})
  put(join(worktree, 'src/b.py'), 'B = 2\n')
  put(join(worktree, '.tdd/refused/src/b.py.json'), { entries: [{ id: 'w2', before: null, reason: 'no test', agent: null, session: 's1' }] })
  const [status, stderr] = stop(project)
  assert.equal(status, 2)
  assert.match(stderr, /\n- src\/b\.py: no test\n$/)
  assert.doesNotMatch(stderr, /src\/a\.py/)
})

test('the end of a turn tells of refused writes also while a tdd.config.json is wrong', () => {
  const project = withRecord('refused')
  configure(project, { folder: [] })
  const [status, stderr] = stop(project)
  assert.equal(status, 2)
  assert.match(stderr, /- src\/a\.py: no failing test\n$/)
})

test('the end of a turn tells of refused writes also when a file has taken the place of the folder of one', () => {
  const project = withRecord('refused')
  mkdirSync(join(project, '.tdd/refused/src/b'))
  writeFileSync(join(project, '.tdd/refused/src/b/c.py.json'), JSON.stringify({ entries: [{ id: 'x', at: 1, before: 'old', reason: 'r', agent: null, session: 's1' }] }))
  writeFileSync(join(project, 'src/b'), 'x')
  assert.match(stop(project)[1], /^- src\/a\.py: no failing test$/m)
})

test('the end of a turn waits for a verdict', () => {
  const project = withRecord('pending')
  put(join(project, 'r.json'), { entries: [{ id: 'w1', before: 'A = 1\n', reason: 'no failing test', agent: null, session: 's1' }] })
  spawn('bash', ['-c', 'sleep 0.6; mkdir -p .tdd/refused/src; mv r.json .tdd/refused/src/a.py.json; rm .tdd/pending/w1.json'], { cwd: project, stdio: 'ignore' })
  assert.equal(stop(project)[0], 2)
})

test('a write without a verdict or a failure lets the turn end', () => {
  assert.deepEqual(stop(withRecord('pending', { failed: 'x' })), [0, ''])
  const project = withRecord('refused')
  writeFileSync(join(project, '.tdd/refused/src/a.py.json'), '{')
  assert.notEqual(stop(project)[0], 2)
})

test('a failure of the gate blocks the call', () => {
  const project = repository()
  for (const tool of ['Bash', 'Write']) {
    for (const payload of ['', 'not json: src', '{"tool_name": "Bash", "tool_input": {}, "cwd": "/src"}']) {
      assert.equal(runHook('PreToolUse', project, payload, { tool }).status, 2, `${tool} ${payload}`)
    }
  }
})
