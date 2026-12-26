// EXPERIMENT (compareShellWrites): node experiment/battery.mjs [--text-rules]
// Runs shell commands in a scratch project through the mod's own code, with real files, git and hooks. The model is
// replaced by one that passes everything, so the result is which files are sent to it.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { register } from '../hooks/register.js'

const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'tdd-battery-')))
const main = join(scratch, 'main')
const id = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']
const sh = (command, cwd = main) => {
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_EDITOR: 'true' }
  return spawnSync('bash', ['-c', command], { cwd, env, encoding: 'utf8' })
}
const put = (name, text, root = main) => {
  mkdirSync(dirname(join(root, name)), { recursive: true })
  writeFileSync(join(root, name), text)
}

mkdirSync(main)
sh('git init -q -b main')
execFileSync('node', [join(import.meta.dirname, '../install.mjs'), main, '--yes', '--git-hook'])
put('tdd.config.json', JSON.stringify({ compareShellWrites: !process.argv.includes('--text-rules'), commitCheck: { gitHook: true } }))
put('.gitignore', '__pycache__/\nbuild/\n')
put('src/a.py', 'def a():\n    return 1\n')
put('src/b.py', 'def b():\n    return 2\n')
put('tests/test_a.py', 'def test_a():\n    assert True\n')
put('webapp/src/x.ts', 'export const x = 1\n')
sh(`git add -A && git ${id.join(' ')} commit -qnm base && git worktree add -q build/wt/w && git worktree add -q build/wt/other`)
const reset = () => sh('git merge --abort; git rebase --abort; git checkout -qf main; git reset -q --hard base; git clean -fdq; git stash clear; rm -rf .tdd build/x; for w in w other; do git -C build/wt/$w reset -q --hard base; git -C build/wt/$w clean -fdq; rm -rf build/wt/$w/.tdd; done')
sh('git tag base; git branch side; git -C build/wt/w checkout -q side')
sh("printf 'def a():\\n    return 5\\n' > src/a.py; printf 'def s():\\n    return 1\\n' > src/s.py; git add -A; git commit -qnm side", join(main, 'build/wt/w'))
sh('git checkout -q --detach base; git tag -f sidetip side', join(main, 'build/wt/w'))

let judged = []
let cwd = main
const handlers = []
register((event, filter, handler) => handlers.push([filter.tool, handler]))
const $ = {
  fs: {
    exists: async (path) => existsSync(path),
    read: async (path) => readFileSync(path, 'utf8'),
    write: async (path, text) => (mkdirSync(dirname(path), { recursive: true }), writeFileSync(path, text)),
    remove: async (path) => rmSync(path),
    rename: async (from, to) => (mkdirSync(dirname(to), { recursive: true }), renameSync(from, to)),
    list: async (path) => readdirSync(path).map((name) => ({ name })),
  },
  process: {
    run: async (argv, options = {}) => {
      const { status, stdout, stderr } = spawnSync(argv[0], argv.slice(1), { cwd: options.cwd ?? cwd, encoding: 'utf8', maxBuffer: 2 ** 28 })
      return { exitCode: status, stdout, stderr }
    },
  },
  session: { root: async () => main, cwd: async () => cwd, id: async () => 's1', messages: async () => [], append: async () => {}, waitUntil: (work) => pending.push(work) },
  clock: { now: async () => Date.now() },
  model: { complete: async ({ prompt }) => (judged.push(/File: (.*)/.exec(prompt.map(({ text }) => text).join('').split('## Pending action')[1])[1]), { isAnswered: true, text: '{"kind":"pass","reason":""}' }) },
}
let pending = []
let count = 0

/** The gate's answer for a call, as Claude Code asks for it after the mod. */
function gate(tool_name, tool_input, tool_use_id) {
  const input = JSON.stringify({ tool_name, tool_input, tool_use_id, cwd, session_id: 's1' })
  const { stdout } = spawnSync('bash', ['-c', `bash "$CLAUDE_PROJECT_DIR"/.claude/skills/tdd-check/gate/tdd-gate.sh || exit 2`], { input, cwd: main, env: { ...process.env, CLAUDE_PROJECT_DIR: main }, encoding: 'utf8' })
  return stdout === '' ? null : JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason
}

async function call(command, during, more = {}) {
  judged = []
  pending = []
  const e = { tool: 'Bash', command, tool_use_id: `t${(count += 1)}`, ...more }
  let refused = null
  let result
  const next = async () => {
    refused = gate('Bash', { command }, e.tool_use_id)
    if (refused !== null) return { deny: refused }
    if (during) await during()
    result = sh(command, cwd)
    return { result: 'ok' }
  }
  const from = performance.now()
  const handler = handlers.find(([tool]) => tool === 'Bash')[1]
  const answer = await handler($, e, next)
  const ms = performance.now() - from
  await Promise.all(pending)
  return { refused, judged: judged.map((path) => path.slice(scratch.length + 1).replace('main/', '')).sort(), result, note: answer.context, ms }
}

async function edit(file, old_string, new_string) {
  const handler = handlers.find(([tool]) => tool.includes('Edit'))[1]
  const e = { tool: 'Edit', file_path: join(main, file), old_string, new_string, tool_use_id: `t${(count += 1)}` }
  await handler($, e, async () => (put(file, readFileSync(join(main, file), 'utf8').replace(old_string, () => new_string)), { result: 'ok' }))
}

let wrong = 0
async function check(name, command, expected, { setup, during, at = main, ...more } = {}) {
  reset()
  if (setup) await setup()
  cwd = at
  const { refused, judged: got, result, note } = await call(command, during, more)
  const outcome = refused !== null ? 'refused before' : /the command that commits also wrote/.test(result.stderr) ? 'commit refused' : got.join(' ') || '-'
  const good = outcome === expected
  if (!good) wrong += 1
  console.log(`${good ? 'ok   ' : 'WRONG'} ${name}: ${outcome}${good ? '' : ` (expected ${expected}) ${result?.stderr?.slice(0, 300) ?? ''} ${note ?? ''}`}`)
  cwd = main
}

const PY = (body) => `python3 - <<'EOF'\n${body}\nEOF`
console.log('--- harmless')
await check('node -e with file arguments', `node -e "require('fs').writeFileSync(process.env.LIST, process.argv.length + '')" webapp/src/x.ts src/a.py`, '-', { setup: () => (process.env.LIST = join(scratch, 'list')) })
await check('inline Python that prints a time', PY("import os; print(os.path.getmtime('tests/test_a.py'))"), '-')
await check('script editing another repository', PY(`open('${scratch}/other.txt','w').write('tests/test_a.py = 1')`), '-')
await check('script text with git commit', PY("print('git commit -m x --no-verify src/a.py')"), '-')
await check('write to webapp/src', 'echo y >> webapp/src/x.ts', '-')
await check('sed -i elsewhere beside a read', 'mkdir -p build/x; echo a > build/x/f; sed -i s/a/b/ build/x/f; cat src/a.py', '-')
await check('undo by git checkout', 'git checkout -- src/a.py', '-', { setup: () => put('src/a.py', 'x = 1\n') })
await check('delete a file', 'rm src/b.py', '-')
await check('move a file', 'git mv src/b.py src/c.py', '-')
console.log('--- writes')
await check('redirect', 'echo "x = 1" > src/new.py', 'src/new.py')
await check('append to a test', 'echo "x = 1" >> tests/test_a.py', 'tests/test_a.py')
await check('sed -i', 'sed -i s/1/3/ src/a.py', 'src/a.py')
await check('inline Python', PY("open('src/a.py','a').write('x = 1\\n')"), 'src/a.py')
await check('script file that names no folder', 'python3 build/x/w.py', 'src/a.py', { setup: () => put('build/x/w.py', "import os\nopen(os.path.join('sr' + 'c', 'a.py'), 'a').write('x = 1\\n')\n") })
await check('git apply', 'git apply build/x/p.diff', 'src/a.py', { setup: () => put('build/x/p.diff', '--- a/src/a.py\n+++ b/src/a.py\n@@ -1,2 +1,2 @@\n def a():\n-    return 1\n+    return 7\n') })
await check('file from another branch', 'git checkout sidetip -- src/a.py', 'src/a.py')
await check('cp from outside', 'mkdir -p build/x; echo "q = 1" > build/x/q.py; cp build/x/q.py src/q.py', 'src/q.py')
await check('from inside src', 'echo "x = 1" > c.py', 'src/c.py', { at: join(main, 'src') })
await check('two files', 'for f in src/a.py src/b.py; do echo "x = 1" >> $f; done', 'src/a.py src/b.py')
await check('in a named worktree', 'cd build/wt/w && echo "x = 1" >> src/a.py', 'build/wt/w/src/a.py')
// Known gap.
await check('script writing to a worktree the command does not name', 'python3 build/x/w.py', 'build/wt/other/src/a.py', { setup: () => put('build/x/w.py', `open('${main}/build/wt/other/src/a.py', 'a').write('x = 1\\n')\n`) })
await check('write already dirty file', 'echo "y = 2" >> src/a.py', 'src/a.py', { setup: () => put('src/a.py', 'x = 1\n') })
await check('git add hides nothing', 'echo "x = 1" >> src/a.py; git add -A', 'src/a.py')
await check('in the background', 'echo "x = 1" > src/new.py', 'refused before', { run_in_background: true })
// Known gap.
await check('background job of the shell', '(sleep 1; echo "x = 1" >> src/a.py) >/dev/null 2>&1 &', 'src/a.py')
await new Promise((done) => setTimeout(done, 1200))
await check('script that commits what it wrote', 'echo "x = 1" >> src/a.py; git commit -qam x', 'commit refused')
await check('write, then --no-verify', 'echo "x = 1" >> src/a.py; git commit -qnam x', 'refused before')
console.log('--- git and tools')
const onMain = () => sh("git checkout -qf main; echo 'z = 1' > src/z.py; git add -A; git commit -qnm main")
await check('merge', 'git merge -q --no-edit sidetip', '-', { setup: onMain })
await check('merge with a conflict', 'git merge -q --no-edit sidetip', '-', { setup: () => sh("sed -i s/1/9/ src/a.py; git commit -qnam m") })
await check('switch', 'git checkout -q sidetip', '-')
await check('rebase', 'git rebase -q sidetip', '-', { setup: onMain })
await check('cherry-pick', 'git cherry-pick sidetip', '-', { setup: onMain })
await check('reset --hard', 'git reset -q --hard sidetip', '-')
await check('stash pop', 'git stash pop -q', '-', { setup: () => sh("echo 'x = 1' >> src/a.py; git stash -q") })
await check('stash and pop in one', 'git stash -q && ls && git stash pop -q', '-', { setup: () => sh("echo 'x = 1' >> src/a.py") })
await check('commit of judged work', 'git add -A && git commit -qm x', '-', { setup: () => put('src/a.py', 'x = 1\n') })
await check('ruff format', 'uvx -q ruff format src', 'src/a.py', { setup: () => put('src/a.py', "def a( ):\n  return  {'a':1}\n") })
await check('ruff removes an import', 'uvx -q ruff check -q --fix src', '-', { setup: () => put('src/a.py', "import os\n\n\ndef a():\n    return 1\n") })
console.log('--- others at work')
// Judged once, as the Edit.
await check('an Edit during the command', 'sleep 0.2', 'src/a.py', { during: () => edit('src/a.py', 'return 1', 'return 8') })
await check('the same, with a write of its own', 'echo "x = 1" >> src/b.py', 'src/a.py src/b.py', { during: () => edit('src/a.py', 'return 1', 'return 8') })
// Known gap: the write is taken for the command's.
await check('another program writes meanwhile', 'sleep 0.2', '-', { during: async () => put('src/b.py', 'other = 1\n') })
console.log(wrong, 'not as expected')
rmSync(scratch, { recursive: true, force: true })
