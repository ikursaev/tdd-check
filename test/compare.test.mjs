// The comparison of shell commands (../hooks/compare.js): real commands, files, git and hooks, through the mod's own
// code. Only the session and the model are replaced. The model passes everything, unless told otherwise.
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { register } from '../hooks/register.js'
import * as plugin from './plugin.mjs'
import { cleanEnv, PLUGIN, runHook, startSession, temporary } from './plugin.mjs'

const scratch = temporary('tdd-compare-')
const main = join(scratch, 'main')
const [w, other] = [join(main, 'build/wt/w'), join(main, 'build/wt/other')]
after(() => rmSync(scratch, { recursive: true, force: true }))

const env = { ...cleanEnv(), CLAUDE_PROJECT_DIR: main, CLAUDE_CODE_SESSION_ID: 's1', GIT_EDITOR: 'true' }
for (const who of ['AUTHOR', 'COMMITTER']) Object.assign(env, { [`GIT_${who}_NAME`]: 't', [`GIT_${who}_EMAIL`]: 't@example.invalid' })

const sh = (command, cwd = main, more = {}) => spawnSync('bash', ['-c', command], { cwd, env: { ...env, ...more }, encoding: 'utf8' })
// macOS has a sed that wants an ending for the copy it leaves, here none.
const SED = sh('sed --version', scratch).status === 0 ? 'sed -i' : "sed -i ''"
const put = (name, text, root = main) => plugin.put(root, { [name]: text })
const configure = (more = {}) => put('tdd.config.json', JSON.stringify(more))

mkdirSync(main)
sh('git init -q -b main')
configure()
startSession(main, env)
put('.gitignore', '__pycache__/\nbuild/\n')
put('src/a.py', 'def a():\n    return 1\n')
put('src/b.py', 'def b():\n    return 2\n')
put('tests/test_a.py', 'def test_a():\n    assert True\n')
put('webapp/src/x.ts', 'export const x = 1\n')
sh('git add -A && git commit -qnm base && git tag base && git worktree add -q -b side build/wt/w && git worktree add -q --detach build/wt/other')
sh("printf 'def a():\\n    return 5\\n' > src/a.py; printf 'def s():\\n    return 1\\n' > src/s.py; git add -A; git commit -qnm side; git tag sidetip; git checkout -q --detach base", w)

// What a test may change about the session.
let world
const written = (path) => path.slice(scratch.length + 1).replace('main/', '')
beforeEach(() => {
  sh('git merge --abort; git rebase --abort; git checkout -qf main; git reset -q --hard base; git clean -fdq; git stash clear; rm -rf .tdd build/x')
  for (const root of [w, other]) sh('git reset -q --hard base; git clean -fdq; rm -rf .tdd', root)
  world = { root: main, cwd: main, session: 's1', late: 0, judged: [], prompts: [], told: [], work: [], verdict: () => '{"kind":"pass","reason":""}', beforeRun: async () => {} }
})

const handlers = []
register((event, filter, handler) => handlers.push([filter.tool, handler]))
const $ = {
  plugin: { root: PLUGIN },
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
      await world.beforeRun(argv)
      return new Promise((resolve) => {
        const done = (error, stdout, stderr) => resolve({ exitCode: error ? (error.code ?? 1) : 0, stdout, stderr })
        const { stdin } = execFile(argv[0], argv.slice(1), { cwd: options.cwd ?? main, env: { ...env, ...options.env }, maxBuffer: 2 ** 28 }, done)
        // A command may end before it has read its input.
        stdin.on('error', () => {})
        stdin.end(options.stdin ?? '')
      })
    },
  },
  session: {
    root: async () => world.root,
    cwd: async () => world.cwd,
    id: async () => world.session,
    messages: async () => [],
    append: async ({ message }) => world.told.push(message.content[0].text),
    waitUntil: (work) => world.work.push(work),
  },
  clock: { now: async () => Date.now() + world.late },
  model: {
    complete: async ({ prompt }) => {
      const text = prompt.map((block) => block.text).join('')
      const file = written(/File: (.*)/.exec(text.split('## Pending action')[1])[1])
      world.judged.push(file)
      world.prompts.push(text)
      return { isAnswered: true, text: world.verdict(file) }
    },
  },
}
const handlerOf = (tool) => handlers.find(([tools]) => tools.includes(tool))?.[1] ?? (async ($, e, next) => next(e))

async function until(holds) {
  while (!holds()) await new Promise((resolve) => setTimeout(resolve, 5))
}

/** Waits for what the mod does in the background. */
async function quiet() {
  while (world.work.length > 0) await Promise.all(world.work.splice(0))
}

/** The gate's answer for a call, as Claude Code asks for it after the mod. */
function gate(tool_input, tool_use_id) {
  const payload = { tool_name: 'Bash', tool_input, tool_use_id, cwd: world.cwd, session_id: world.session }
  const { status, stdout, stderr } = runHook('PreToolUse', main, payload, { tool: 'Bash', env })
  assert.equal(status, 0, stderr)
  return stdout === '' ? null : JSON.parse(stdout).hookSpecificOutput.permissionDecisionReason
}

let count = 0
/** Runs a command as Claude would. `during` runs beside it. Returns { refused, stderr, status, context }. */
async function bash(command, { during = async () => {}, result, ...more } = {}) {
  const tool_use_id = `t${(count += 1)}`
  const outcome = { refused: null }
  const next = async () => {
    outcome.refused = gate({ command, ...more }, tool_use_id)
    if (outcome.refused !== null) return { deny: outcome.refused }
    const run = new Promise((resolve) => execFile('bash', ['-c', command], { cwd: world.cwd, env }, (error, stdout, stderr) => resolve({ status: error?.code ?? 0, stderr })))
    await during()
    Object.assign(outcome, await run)
    return { result: result ?? {} }
  }
  const { context = [] } = await handlerOf('Bash')($, { tool: 'Bash', command, tool_use_id, ...more }, next)
  world.told.push(...context)
  return { ...outcome, context }
}

/** Edits a file as Claude would. `before` runs between the mod's part and the write. */
async function edit(file, old_string, new_string, before = async () => {}) {
  const e = { tool: 'Edit', file_path: join(main, file), old_string, new_string, tool_use_id: `t${(count += 1)}` }
  await handlerOf('Edit')($, e, async () => {
    await before()
    put(file, readFileSync(join(main, file), 'utf8').replace(old_string, () => new_string))
    return { result: 'ok' }
  })
}

const running = (root = main) => (existsSync(join(root, '.tdd/running')) ? readdirSync(join(root, '.tdd/running')) : [])
const python = (body) => `python3 - <<'EOF'\n${body}\nEOF`

/** Runs commands of which each has files judged: { name: [command, files, setup, cwd] }. */
function judges(cases) {
  for (const [name, [command, files, setup = () => {}, cwd = main]] of Object.entries(cases)) {
    test(name, async () => {
      setup()
      world.cwd = cwd
      const { refused } = await bash(command)
      await quiet()
      assert.equal(refused, null)
      assert.deepEqual(world.judged.sort(), files)
      assert.deepEqual([running(), running(w)], [[], []])
    })
  }
}

const onMain = () => sh("echo 'z = 1' > src/z.py; git add -A; git commit -qnm main")
const conflict = () => sh(`${SED} s/1/9/ src/a.py; git commit -qnam m`)

judges({
  'arguments and inline code that only name checked files': ['node -e "process.argv.length" webapp/src/x.ts src/a.py', []],
  'inline Python that reads': [python("import os; print(os.path.getmtime('tests/test_a.py'), 'git commit --no-verify')"), []],
  'a script that writes elsewhere': [python(`open('${scratch}/other.txt','w').write('tests/test_a.py = 1')`), []],
  'a write to a folder of the same name that is not checked': ['echo y >> webapp/src/x.ts', []],
  'an undo': ['git checkout -- src/a.py', [], () => put('src/a.py', 'x = 1\n')],
  'a deletion and a move': ['rm src/b.py; git mv src/a.py src/c.py', []],
})

judges({
  'a redirect, sed and inline Python': [`echo "x = 1" > src/new.py; ${SED} s/2/3/ src/b.py; ${python("open('src/a.py','a').write('x = 1\\n')")}`, ['src/a.py', 'src/b.py', 'src/new.py']],
  'a script that names no folder': ['python3 build/x/w.py', ['src/a.py'], () => put('build/x/w.py', "import os\nopen(os.path.join('sr' + 'c', 'a.py'), 'a').write('x = 1\\n')\n")],
  'a patch': ['git apply build/x/p.diff', ['src/a.py'], () => put('build/x/p.diff', '--- a/src/a.py\n+++ b/src/a.py\n@@ -1,2 +1,2 @@\n def a():\n-    return 1\n+    return 7\n')],
  'a file from another commit': ['git checkout sidetip -- src/a.py', ['src/a.py']],
  'a write from inside a checked folder': ['echo "x = 1" > c.py', ['src/c.py'], undefined, join(main, 'src')],
  'a write to a file that had changes, then added to the index': ['echo "y = 2" >> src/a.py; git add -A', ['src/a.py'], () => put('src/a.py', 'x = 1\n')],
  'a name with odd characters': ["echo 'x = 1' > 'src/ä b.py'", ['src/ä b.py']],
  'a write to a worktree named by its path': ['cd build/wt/w && echo "x = 1" >> src/a.py', ['build/wt/w/src/a.py']],
  'a write to a worktree named by its last name': ['cd ../w && echo "x = 1" >> src/a.py', ['build/wt/w/src/a.py'], undefined, other],
  'a write to the main checkout from a worktree': ['cd ../../.. && echo "x = 1" >> src/a.py', ['src/a.py'], undefined, w],
})

judges({
  'a merge': ['git merge -q --no-edit sidetip', [], onMain],
  'a merge with a conflict': ['git merge -q --no-edit sidetip', [], conflict],
  'a merge with a conflict, beside a write': ['git merge -q --no-edit sidetip; echo "x = 1" >> src/b.py', ['src/b.py'], conflict],
  'a merge that is told which side wins': ['git merge -q --no-commit -X theirs sidetip', [], conflict],
  'a merge, beside a write that is staged': ['git merge -q --no-commit --no-ff sidetip; echo "x = 1" >> src/b.py; git add -A', ['src/b.py'], onMain],
  'the answer to a conflict': ["printf 'def a():\\n    return 14\\n' > src/a.py", ['src/a.py'], () => (conflict(), sh('git merge -q sidetip'))],
  'a switch': ['git checkout -q sidetip', []],
  'a rebase': ['git rebase -q sidetip', [], onMain],
  'a rebase that stops at a conflict': ['git rebase -q sidetip', [], conflict],
  'a cherry-pick and a reset': ['git cherry-pick sidetip && git reset -q --hard base', [], onMain],
  'a stash that comes back, packed and with a new file': ['git stash pop -q', [], () => sh("echo 'x = 1' >> src/a.py; echo 'n = 1' > src/n.py; git stash -qu; git pack-refs --all")],
  'a stash and its return in one': ['git stash -q && ls && git stash pop -q', [], () => sh("echo 'x = 1' >> src/a.py")],
  'an import taken out': [`${SED} '/^import/d' src/a.py`, [], () => put('src/a.py', 'import os\n\n\ndef a():\n    return 1\n')],
})

test('a command answers once its changes are found and its new tests have run, and says how they ended', async () => {
  configure({ newTests: { command: 'sleep 0.3; echo ran #' } })
  const { context } = await bash("printf '\\ndef test_new():\\n    assert False\\n' >> tests/test_a.py")
  assert.deepEqual([context, running()], [['TDD check ran test_new (exit 0):\nran'], []])
  configure()
})

test('a write of another agent does not wait for the tests of a command', { timeout: 10_000 }, async () => {
  configure({ newTests: { command: 'until [ -e build/x/go ]; do sleep 0.02; done; echo ran #' } })
  const command = bash("printf '\\ndef test_new():\\n    assert False\\n' >> tests/test_a.py")
  await until(() => world.judged.length > 0)
  await edit('src/b.py', 'return 2', 'return 8')
  put('build/x/go', '')
  assert.equal((await command).context.length, 1)
  await quiet()
  assert.deepEqual(world.judged.sort(), ['src/b.py', 'tests/test_a.py'])
  configure()
})

test('a refused write holds the commit back until it is undone', async () => {
  world.verdict = () => '{"kind":"violation","reason":"no failing test"}'
  await bash('echo "x = 1" >> src/a.py; echo "y = 1" > notes.txt')
  await quiet()
  assert.match(world.told.join(), /src\/a\.py ran, but is refused: no failing test/)
  assert.match((await bash('git add -A && git commit -qm x')).stderr, /undo or correct these refused writes/)
  await bash('git checkout -q HEAD -- src/a.py')
  await quiet()
  assert.equal((await bash('git add -A && git commit -qm x')).status, 0)
})

/** Has the change of src/a.py to `return 99` refused. */
async function refuseEdit() {
  world.verdict = () => '{"kind":"violation","reason":"no failing test"}'
  await edit('src/a.py', 'return 1', 'return 99')
  await quiet()
}
const HELD = /undo or correct these refused writes[^]*no failing test/

test('a refused text that is undone on the disk but still staged is in no commit', async () => {
  await refuseEdit()
  await bash('git add -A')
  await edit('src/a.py', 'return 99', 'return 1')
  await quiet()
  assert.match((await bash('git commit -qm x')).stderr, HELD)
  assert.equal((await bash('git add -A && git commit -qm x --allow-empty')).status, 0)
})

test('a refused text with a harmless change is in no commit, also when its file was moved', async () => {
  await refuseEdit()
  await edit('src/a.py', 'def a', 'import os\ndef a')
  await quiet()
  assert.equal(world.judged.length, 1)
  await bash('mv src/a.py src/moved.py')
  await quiet()
  assert.match((await bash('git add -A && git commit -qm x')).stderr, HELD)
})

test('a write to a moved file with a refused text is judged from the text before the refusal', async () => {
  await refuseEdit()
  await bash('mv src/a.py src/moved.py')
  await quiet()
  world.prompts = []
  await edit('src/moved.py', 'return 99', 'return 98')
  await quiet()
  assert.equal(world.prompts.length, 1)
  assert.match(world.prompts[0], /return 1\n[^]*## Pending action[^]*return 98/)
  assert.doesNotMatch(world.prompts[0], /return 99/)
  world.verdict = () => '{"kind":"pass","reason":""}'
  await edit('src/moved.py', 'return 98', 'return 97')
  await quiet()
  assert.equal((await bash('git add -A && git commit -qm x')).stderr, '')
})

test('a refused text stays refused through the stash, the end of a turn and git clean, in every worktree', async () => {
  await refuseEdit()
  await bash('git stash')
  await quiet()
  assert.equal(runHook('Stop', main, { session_id: 's1', cwd: main }, { env }).status, 0)
  await bash('git clean -fdxq')
  world.cwd = other
  await bash('git stash pop')
  await quiet()
  assert.match((await bash('git commit -qam x')).stderr, HELD)
})

test('a text that passed on top of one that is refused only then is in no commit', async () => {
  const give = []
  const { complete } = $.model
  $.model.complete = () => new Promise((resolve) => give.push((kind) => resolve({ isAnswered: true, text: `{"kind":"${kind}","reason":"no failing test"}` })))
  try {
    await edit('src/a.py', 'return 1', 'return 99')
    await edit('src/a.py', 'return 99', 'return 98')
    await until(() => give.length === 2)
    give[1]('pass')
    await until(() => readdirSync(join(main, '.tdd/pending')).length === 1)
    give[0]('violation')
    await quiet()
  } finally {
    $.model.complete = complete
  }
  await bash('mv src/a.py src/moved.py')
  await quiet()
  assert.match((await bash('git add -A && git commit -qm x')).stderr, HELD)
})

test('a refused text that was moved out of the checked folders may be committed', async () => {
  await refuseEdit()
  await bash('mkdir -p scripts && mv src/a.py scripts/a.py')
  await quiet()
  assert.equal((await bash('git add -A && git commit -qm x')).stderr, '')
})

test('a refused text that was committed outside the checked folders is still refused inside them', async () => {
  await refuseEdit()
  await bash('mkdir -p scripts && mv src/a.py scripts/a.py && git add -A')
  assert.equal((await bash('git commit -qm x')).stderr, '')
  sh('mv scripts/a.py src/moved.py')
  assert.match((await bash('git add -A && git commit -qm x')).stderr, HELD)
})

test('a refused text that somebody committed all the same is refused no more', async () => {
  await refuseEdit()
  sh('git add -A && git commit -qnm x')
  world.prompts = []
  await edit('src/a.py', 'return 99', 'return 98')
  await quiet()
  assert.match(world.prompts[0], /return 99\n[^]*## Pending action[^]*return 98/)
  await edit('src/a.py', 'return 98', 'return 99')
  await bash('mv src/a.py src/moved.py')
  await quiet()
  assert.equal((await bash('git add -A && git commit -qm x')).stderr, '')
})

test('text rules hold for what goes on after the call', async () => {
  for (const command of ['(sleep 1; echo x >> src/a.py) >/dev/null 2>&1 &', 'setsid -f sh -c "echo x >> src/a.py"']) {
    assert.match((await bash(command)).refused, /Edit\/Write/)
  }
  assert.match((await bash('echo x >> src/a.py', { run_in_background: true })).refused, /Edit\/Write/)
  assert.equal((await bash('ls src > /dev/null 2>&1 && echo "a & b" > build/note')).refused, null)
  await quiet()
  assert.deepEqual(running(), [])
})

test('without judgeInBackground the text rules hold', async () => {
  configure({ judgeInBackground: false })
  assert.match((await bash('echo "x = 1" >> src/a.py')).refused, /Edit\/Write/)
  configure()
})

test('what a command writes to a worktree is judged by the settings of that worktree', async () => {
  put('tdd.config.json', '{"folders": ["webapp"]}', w)
  await bash('echo "x = 1" >> build/wt/w/src/a.py; echo "y" >> build/wt/w/webapp/src/x.ts; echo "x = 1" >> src/a.py')
  await quiet()
  assert.deepEqual(world.judged.sort(), ['build/wt/w/webapp/src/x.ts', 'src/a.py'])
  assert.deepEqual([running(), running(w)], [[], []])
})

test('the text rules hold for a worktree that is not compared, by its own folders, from anywhere', async () => {
  const cases = [['{"folders": ["app"], "judgeInBackground": false}', 'app', /under app\/ with the Edit\/Write/], ['{"folder": []}', 'src', /unknown key "folder"/]]
  for (const [config, folder, reason] of cases) {
    put('tdd.config.json', config, w)
    for (const cwd of [main, other]) {
      world.cwd = cwd
      assert.match((await bash(`echo "x = 1" >> ${w}/${folder}/a.py`)).refused, reason)
      assert.equal((await bash('echo "x = 1" >> src/a.py')).refused, null)
    }
  }
})

test('what a Monitor writes is judged by the next commit, like that of a command in the background', async () => {
  put('build/x/w.py', "import os\nopen(os.path.join('sr' + 'c', 'a.py'), 'a').write('x = 1\\n')\n")
  const [tool, tool_use_id, command] = ['Monitor', `t${(count += 1)}`, 'python3 build/x/w.py']
  const ask = (tool_input) => runHook('PreToolUse', main, { tool_name: tool, tool_input, tool_use_id, cwd: main }, { tool, env })
  const said = {}
  await handlerOf(tool)($, { tool, tool_use_id, command }, async () => {
    for (const [name, input] of Object.entries({ command: { command }, write: { command: 'echo x > src/a.py' }, socket: { ws: { url: 'ws://localhost' } } })) {
      const { status, stdout } = ask(input)
      said[name] = status !== 0 || /"deny"/.test(stdout)
    }
    assert.equal(sh(command).status, 0)
    return { result: { taskId: 'm1' } }
  })
  await quiet()
  assert.deepEqual([said, world.judged], [{ command: false, write: true, socket: false }, []])
  const socket = { tool, tool_use_id: 'socket', ws: { url: 'ws://localhost' } }
  assert.deepEqual(await handlerOf(tool)($, socket, async () => ({ result: { taskId: 'm2' } })), { result: { taskId: 'm2' } })
  assert.equal((await bash('git commit -qam x')).stderr, '')
  assert.deepEqual(world.judged, ['src/a.py'])
})

test('an edit of a notebook is judged once it ran, like the writes of a command', async () => {
  put('src/n.ipynb', '{"cells": []}\n')
  const tool_input = { notebook_path: join(main, 'src/n.ipynb'), new_source: 'x = 1' }
  const [tool, tool_use_id] = ['NotebookEdit', `t${(count += 1)}`]
  let refused
  await handlerOf(tool)($, { tool, tool_use_id, ...tool_input }, async () => {
    refused = runHook('PreToolUse', main, { tool_name: tool, tool_input, tool_use_id, cwd: main }, { tool, env }).stdout
    put('src/n.ipynb', '{"cells": ["x = 1"]}\n')
    return { result: {} }
  })
  await quiet()
  assert.deepEqual([refused, world.judged, running()], ['', ['src/n.ipynb'], []])
})

test('a checkout with its git folder elsewhere, like a submodule, is judged too', async () => {
  const sub = join(main, 'build/sub')
  sh(`git init -q --separate-git-dir ${scratch}/sub.git ${sub}`)
  Object.assign(world, { root: sub, cwd: sub })
  const path = join(sub, 'src/a.py')
  await handlerOf('Write')($, { tool: 'Write', file_path: path, content: 'x = 1\n', tool_use_id: 'sub1' }, async () => (put('src/a.py', 'x = 1\n', sub), {}))
  await quiet()
  await handlerOf('Bash')($, { tool: 'Bash', command: 'make', tool_use_id: 'sub2' }, async () => (put('src/b.py', 'x = 2\n', sub), {}))
  await quiet()
  assert.deepEqual(world.judged, ['build/sub/src/a.py', 'build/sub/src/b.py'])
})

test('a refused text that comes back out of one that passed is refused no more', async () => {
  const write = async (content) => {
    const e = { tool: 'Write', file_path: join(main, 'src/b.py'), content, tool_use_id: `t${(count += 1)}` }
    await handlerOf('Write')($, e, async () => (put('src/b.py', content), { result: 'ok' }))
    await quiet()
  }
  const [base, refused] = ['def b():\n    return 2\n', 'def b():\n    return 3\n']
  world.verdict = () => '{"kind":"violation","reason":"no test"}'
  await write(refused)
  await write(base)
  world.verdict = () => '{"kind":"pass","reason":""}'
  await write(`${refused}\n\ndef c():\n    return 4\n`)
  await write(refused)
  assert.equal((await bash('git add -A && git commit -qm x')).stderr, '')
})

test('a text of the same length, written as fast as git\'s index, is seen before a command', async (t) => {
  t.after(() => sh('git config --unset core.trustctime'))
  const [path, index, at] = [join(main, 'src/b.py'), join(main, '.git/index'), new Date(1_000_000_000_000)]
  sh('git config core.trustctime false')
  utimesSync(path, at, at)
  sh('git update-index --refresh')
  utimesSync(index, at, at)
  put('src/b.py', 'def b():\n    return 3\n')
  utimesSync(path, at, at)
  assert.equal((await bash('git commit -qam x')).stderr, '')
})

test('the record of a command says whether all that it may write is compared', async () => {
  const covers = async (command, more = {}) => {
    const tool_use_id = `t${(count += 1)}`
    let record
    const run = async () => ((record = JSON.parse(readFileSync(join(main, `.tdd/running/${tool_use_id}.json`), 'utf8'))), { result: {} })
    await handlerOf('Bash')($, { tool: 'Bash', command, tool_use_id, ...more }, run)
    return record.covers
  }
  assert.equal(await covers('cat src/a.py'), true)
  assert.equal(await covers('make &'), false)
  assert.equal(await covers('make', { run_in_background: true }), false)
  assert.equal(await covers('make', { tool: 'Monitor' }), false)
  assert.equal(await covers(`make ${w}`), true)
  put('tdd.config.json', '{"judgeInBackground": false}', w)
  assert.equal(await covers(`make ${w}`), false)
  rmSync(join(w, 'tdd.config.json'))
})

test('a command that writes and commits is refused at the commit', async () => {
  assert.match((await bash('echo "x = 1" >> src/a.py; git commit -qam x')).stderr, /also wrote these files[^]*- src\/a\.py/)
  await quiet()
  assert.equal((await bash('git commit -qam x')).status, 0)
  assert.match((await bash('echo "x = 1" >> src/a.py; git commit -qnam x')).refused, /--no-verify/)
})

test('what was staged before the command can be committed, and so can anything by somebody else', async () => {
  put('src/a.py', 'x = 1\n')
  sh('git add -A')
  put('src/a.py', 'x = 2\n')
  assert.equal((await bash('git commit -qm x')).status, 0)
  let theirs
  const during = async () => {
    put('src/b.py', 'mine = 1\n')
    theirs = sh('git commit -qm y src/b.py', main, { CLAUDE_CODE_SESSION_ID: '' })
  }
  await bash('sleep 0.1', { during })
  assert.equal(theirs.status, 0, theirs.stderr)
})

test('an Edit meanwhile is judged once', async () => {
  await bash('echo "x = 1" >> src/b.py', { during: () => edit('src/a.py', 'return 1', 'return 8') })
  await quiet()
  assert.deepEqual(world.judged.sort(), ['src/a.py', 'src/b.py'])
})

test('of two commands at once, the last text of a file is judged, whichever ends first', async () => {
  mkdirSync(join(main, 'build/x'), { recursive: true })
  const short = bash('until grep -q "x = 1" src/a.py; do sleep 0.02; done')
  await until(() => running().some((name) => name.endsWith('.json')))
  const long = bash('echo "x = 1" >> src/a.py; until [ -e build/x/go ]; do sleep 0.02; done; echo "x = 2" >> src/a.py; echo "y = 1" > src/new.py')
  await short
  await quiet()
  assert.deepEqual(world.judged, ['src/a.py'])
  put('build/x/go', '')
  await long
  await quiet()
  assert.deepEqual(world.judged.sort(), ['src/a.py', 'src/a.py', 'src/new.py'])
  assert.equal(world.prompts.some((text) => text.includes('x = 2')), true)
  assert.deepEqual(running(), [])
})

test('new tests are run after the command that wrote them, and the next change waits for the result', async () => {
  configure({ newTests: { command: 'sleep 0.3; tail -n 1 src/a.py #' } })
  const add = "printf '\\ndef test_new():\\n    assert False\\n' >> tests/test_a.py"
  await bash(add)
  await bash(`${SED} s/1/8/ src/a.py`)
  assert.match(world.told.join(), /ran test_new \(exit 0\):\nreturn 1$/)
  await quiet()
  world.told = []
  await bash(`${add.replace('test_new', 'test_newer')}; pytest --version || true`)
  await quiet()
  assert.deepEqual([world.told, running()], [[], []])
  configure()
})

test('a new test that failed is run again after a command that changed the code, until it passes', async () => {
  configure({ newTests: { command: 'grep -q "return 8" src/a.py #' } })
  const steps = [
    ["printf '\\ndef test_new():\\n    assert False\\n' >> tests/test_a.py", ['TDD check ran test_new (exit 1):\n']],
    ["printf 'def b():\\n    return 3\\n' > src/b.py; pytest --version || true", []],
    ["printf 'def a():\\n    return 8\\n' > src/a.py; echo 'x = 1' > src/new.py", ['TDD check ran test_new again (exit 0):\n']],
    ["printf 'def b():\\n    return 4\\n' > src/b.py", []],
  ]
  for (const [command, told] of steps) {
    world.told = []
    await bash(command)
    await quiet()
    assert.deepEqual(world.told, told, command)
  }
  configure()
})

test('the run of a new test is recorded for the commit check', async () => {
  configure({ newTests: { command: 'echo "$PYTHONPATH" #' } })
  await bash("printf '\\ndef test_new():\\n    assert False\\n' >> tests/test_a.py")
  await quiet()
  assert.equal(world.told.join().trim().endsWith(join(import.meta.dirname, '../record')), true, world.told.join())
  configure()
})

test('a new JavaScript test is run and recorded after the command that wrote it, unless that ran tests', async () => {
  const add = (name) => `printf "import { it } from 'node:test'\\nit('adds', () => { throw new Error('wrong') })\\n" > tests/${name}.test.mjs`
  await bash(add('a'))
  await quiet()
  assert.match(world.told.join(), /^TDD check ran adds \(exit 1\):\n[^]*wrong/)
  assert.equal(readFileSync(join(main, '.tdd/ran/tests/a.test.mjs'), 'utf8').trim(), sh('git hash-object tests/a.test.mjs').stdout.trim())
  assert.deepEqual(world.judged, ['tests/a.test.mjs'])
  world.told = []
  configure({ fastPath: true })
  await bash(`${add('b')}; npm test || true`)
  await quiet()
  assert.deepEqual([world.told, world.judged], [[], ['tests/a.test.mjs']])
  configure()
})

test('more files than are judged for one command hold back their commit until most are undone', async () => {
  const twelve = 'for i in $(seq 12); do echo "x = $i" > src/n$i.py; done'
  await bash(twelve)
  await quiet()
  assert.deepEqual(world.judged, [])
  assert.match(world.told.join(), /changed 12 files in the checked folders, and at most 10/)
  assert.match((await bash('git add -A; git commit -qm x')).stderr, /changed 12 files[^]*- src\/n1\.py/)
  await quiet()
  assert.equal(world.told.length, 1)
  await bash('rm src/n1.py src/n2.py src/n3.py')
  assert.equal((await bash('git add -A; git commit -qm x')).status, 0)
  await quiet()
  assert.deepEqual([world.judged.length, running()], [9, []])
})

test('changes that need no model do not count, pictures are not judged, and a long text is refused', async () => {
  for (let i = 0; i < 12; i += 1) put(`src/n${i}.py`, 'import os\n\nX = 1\n')
  await bash(`${SED} '/^import/d' src/n*.py; printf 'a\\0b' > tests/picture.png`)
  await quiet()
  assert.deepEqual([world.judged, world.told, running()], [[], [], []])
  await bash(`head -c 200001 /dev/zero | tr '\\0' x > tests/long.json`)
  await quiet()
  assert.match(world.told.join(), /tests\/long\.json, which is too long/)
})

test('when the state before cannot be told, the text rules hold', async () => {
  world.beforeRun = async (argv) => assert.equal(argv.includes('src tests'), false)
  assert.match((await bash('echo x >> src/a.py')).refused, /Edit\/Write/)
  assert.equal((await bash('ls src')).refused, null)
  assert.deepEqual(running(), [])
})

/** Has the next command's changes not be told: its second snapshot fails. */
function breakComparison() {
  let snapshots = 0
  world.beforeRun = async (argv) => {
    if (argv[2]?.includes('write-tree')) assert.notEqual((snapshots += 1), 2, 'broken')
  }
}

test('when the changes cannot be told, their commit waits until a git commit of Claude has them judged', async () => {
  breakComparison()
  await bash('echo "x = 1" >> src/a.py')
  await quiet()
  assert.match(world.told.join(), /could not be told/)
  const start = Date.now()
  assert.match(sh('git commit -qam x').stderr, /nothing has judged them[^]*- src\/a\.py/)
  // It doesn't wait for a comparison that is over.
  assert.equal(Date.now() - start < 15_000, true)
  assert.equal((await bash('git commit -qam x')).status, 0)
  await quiet()
  assert.deepEqual([world.judged, running()], [['src/a.py'], []])
})

test('each commit has judged what a command in the background wrote until then', async () => {
  put('build/x/w.py', "import os\nopen(os.path.join('sr' + 'c', 'a.py'), 'a').write('x = 1\\n')\n")
  await bash('python3 build/x/w.py', { run_in_background: true, result: { backgroundTaskId: 'b1' } })
  for (const text of ['x = 1\n', 'x = 2\n']) {
    put('src/b.py', text)
    assert.equal((await bash('git add -A && git commit -qm x')).stderr, '')
  }
  assert.deepEqual(world.judged.sort(), ['src/a.py', 'src/b.py', 'src/b.py'])
  world.late = 16 * 60_000
  await bash('git commit -qm x --allow-empty')
  assert.deepEqual(running(), [])
})

/** Leaves a branch `apart` that changes src/m.py in another place than main does: their merge is a text of neither. */
function branchApart(more = 'true') {
  const m = (first, last) => put('src/m.py', `${first}\n${'#\n'.repeat(8)}${last}\n`)
  m('x = 1', 'y = 1')
  sh('git add -A; git commit -qnm m; git checkout -qB apart')
  m('x = 1', 'y = 2')
  sh(`${more}; git commit -qnam apart; git checkout -q main`)
  m('x = 2', 'y = 1')
  sh('git commit -qnam main')
}
const inBackground = (command) => bash(command, { run_in_background: true, result: { backgroundTaskId: 'b1' } })

test('a merge can be committed while a command goes on in the background', async () => {
  branchApart()
  await inBackground('true')
  assert.equal((await bash('git merge -q --no-commit apart')).status, 0)
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.equal(sh('git diff --quiet HEAD^2 apart').status, 0)
  assert.deepEqual([world.judged, running().length], [[], 2])
})

test('a merge with a conflict can be committed while a command goes on, once an Edit has resolved it', async () => {
  branchApart(`${SED} s/1/5/ src/a.py`)
  sh(`${SED} s/1/9/ src/a.py; git commit -qnam m`)
  await inBackground('true')
  assert.equal((await bash('git merge -q apart')).status, 1)
  await edit('src/a.py', readFileSync(join(main, 'src/a.py'), 'utf8'), 'def a():\n    return 14\n')
  await quiet()
  await bash('git add -A')
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.equal(sh('git diff --quiet HEAD^2 apart').status, 0)
  assert.deepEqual(world.judged, ['src/a.py'])
})

test('a merge that follows one that was given up can be committed while a command goes on', async () => {
  branchApart()
  sh(`git checkout -qB later apart; ${SED} 's/y = 2/y = 3/' src/m.py; git commit -qnam later; git checkout -q main`)
  await inBackground('true')
  await bash('git merge -q --no-commit apart')
  await bash('git commit -q --dry-run')
  await bash('git merge --abort')
  await bash('git merge -q --no-commit later')
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.equal(sh('git diff --quiet HEAD^2 later').status, 0)
  assert.deepEqual(world.judged, [])
})

test('a staged text of a merge can be committed while a command goes on, also when the file has changed since', async () => {
  branchApart()
  await inBackground('true')
  await bash('git merge -q --no-commit apart')
  await bash('echo "z = 1" >> src/m.py')
  await quiet()
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.equal(sh('git diff --quiet HEAD^2 apart').status, 0)
  assert.deepEqual(world.judged, ['src/m.py'])
})

/** Has main and `apart` change src/a.py in the same place, beside src/m.py in two. */
function conflictApart() {
  branchApart(`${SED} s/1/5/ src/a.py`)
  sh(`${SED} s/1/9/ src/a.py; git commit -qnam m`)
}
const resolve = () => edit('src/a.py', readFileSync(join(main, 'src/a.py'), 'utf8'), 'def a():\n    return 14\n')

for (const [name, [start, end, setup = () => {}]] of Object.entries({
  'a merge': ['git merge -q apart', 'git commit -qm x'],
  'a merge that is told to continue': ['git merge -q apart', 'git merge --continue'],
  'a cherry-pick': ['git cherry-pick apart', 'git cherry-pick --continue'],
  'a revert': ['git revert --no-edit apart', 'git revert --continue', () => sh('git merge -q -X ours --no-edit apart')],
  'a commit of a rebase': ['git rebase -q main', 'git commit -qm x', () => sh('git checkout -qB moved apart')],
})) {
  test(`${name} can be staged and committed at once while a command goes on, once an Edit has resolved its conflict`, async () => {
    conflictApart()
    setup()
    await inBackground('true')
    assert.notEqual((await bash(start)).status, 0)
    await resolve()
    await quiet()
    const { stderr, status } = await bash(`git add -A && ${end}`)
    await quiet()
    assert.deepEqual([status, world.judged], [0, ['src/a.py']], stderr)
  })
}

test('what a command in the background stages during a merge is judged by the commit', async () => {
  branchApart()
  await inBackground('true')
  await bash('git merge -q --no-commit apart')
  put('src/b.py', 'x = 1\n')
  sh('git add -A')
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.deepEqual(world.judged, ['src/b.py'])
})

test('what a command in the background writes to a file in conflict is judged by the commit, also after one that was tried before', async () => {
  conflictApart()
  await inBackground('true')
  await bash('git merge -q apart')
  put('src/a.py', 'x = 1\n')
  for (let i = 0; i < 2; i += 1) assert.match((await bash('git commit -qm x')).stderr, /unmerged files/)
  assert.deepEqual(world.judged, [])
  assert.match((await bash('git add -A && git commit -qm x')).stderr, /nothing has judged them[^/]*- src\/a\.py\n$/)
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.deepEqual(world.judged, ['src/a.py'])
})

/** Has a command in the background stage a text that is on the disk no more. */
function stageOnly(text, file = 'src/a.py') {
  const there = readFileSync(join(main, file), 'utf8')
  put(file, text)
  sh(`git add ${file}`)
  put(file, there)
}

test('a commit has judged what a command in the background only staged', async () => {
  await inBackground('true')
  stageOnly('x = 1\n')
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.deepEqual(world.judged, ['src/a.py'])
  assert.match(world.prompts[0].split('## Pending action')[1], /x = 1/)
  await bash('git commit -qm x --allow-empty')
  await quiet()
  assert.deepEqual(world.judged, ['src/a.py'])
})

test('a commit has judged what a command in the background only staged, also 15 minutes after its start', async () => {
  await inBackground('true')
  stageOnly('x = 1\n')
  world.late = 16 * 60_000
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.deepEqual([world.judged, running()], [['src/a.py'], []])
})

test('a refused text that a command in the background only staged goes into no commit', async () => {
  world.verdict = () => '{"kind":"violation","reason":"no test"}'
  await inBackground('true')
  stageOnly('refused = 1\n')
  assert.match((await bash('git commit -qm x')).stderr, /undo or correct[^]*- src\/a\.py: no test/)
  await quiet()
  assert.match((await bash('git commit -qm x')).stderr, /undo or correct[^]*- src\/a\.py: no test/)
  sh('git add -A')
  assert.equal((await bash('git commit -qm x --allow-empty')).stderr, '')
})

test('a text that a command in the background only staged waits for its verdict, also when the model gives none at first', async () => {
  world.verdict = () => 'none'
  await inBackground('true')
  stageOnly('x = 1\n')
  assert.match((await bash('git commit -qm x')).stderr, /no verdict yet[^]*- src\/a\.py/)
  await quiet()
  world.judged = []
  world.verdict = () => '{"kind":"pass","reason":""}'
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.deepEqual(world.judged, ['src/a.py'])
})

test('a commit waits for the verdict on what a command in the background wrote, also while one from an earlier commit is open', async (t) => {
  const give = {}
  t.mock.method($.model, 'complete', ({ prompt }) => {
    const [, file] = /File: .*\/(\w+)\.py/.exec(prompt.map((block) => block.text).join('').split('## Pending action')[1])
    return new Promise((resolve) => (give[file] = (kind) => resolve({ isAnswered: true, text: `{"kind":"${kind}","reason":"no test"}` })))
  })
  await inBackground('true')
  put('src/b.py', 'x = 1\n')
  await bash('git commit -qm x --allow-empty')
  put('src/a.py', 'refused = 2\n')
  const commit = bash('git commit -qm x src/a.py')
  await until(() => give.a !== undefined && give.b !== undefined)
  give.b('pass')
  await Promise.race([commit, new Promise((resolve) => setTimeout(resolve, 1500))])
  give.a('violation')
  const { stderr } = await commit
  await quiet()
  assert.match(stderr, /undo or correct[^]*- src\/a\.py: no test/)
})

test('a text that was staged before a command in the background is not judged for it', async () => {
  stageOnly('x = 1\n')
  await inBackground('true')
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.deepEqual(world.judged, [])
})

test('of two commits at the same moment, the one that fails to compare leaves nothing behind as judged', async () => {
  await inBackground('true')
  put('src/b.py', 'x = 2\n')
  let second
  let release
  const released = new Promise((resolve) => (release = resolve))
  world.beforeRun = async (argv) => {
    if (!argv[2]?.includes('cat-file')) return
    // The first knows its changes and is about to have them judged. The second starts, and fails once the first is over.
    const isComparing = new Promise((resolve) => {
      world.beforeRun = async (later) => {
        if (!later[2]?.includes('diff-tree')) return
        resolve()
        await released
        world.beforeRun = async () => {}
        throw new Error('broken')
      }
    })
    stageOnly('x = 1\n')
    second = bash('git commit -q --dry-run')
    await isComparing
  }
  await bash('git commit -q --dry-run')
  release()
  await second
  await quiet()
  assert.match(world.told.join(), /could not be told \(broken\)/)
  assert.deepEqual(world.judged, ['src/b.py'])
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.deepEqual(world.judged, ['src/b.py', 'src/a.py'])
})

test('a commit has judged what a command in the background wrote to a file after an earlier commit with an Edit of it', async () => {
  await inBackground('true')
  await edit('src/a.py', 'return 1', 'return 8')
  await quiet()
  assert.equal((await bash('git commit -qam x')).stderr, '')
  put('src/a.py', 'def a():\n    return 9\n')
  assert.equal((await bash('git commit -qam y')).stderr, '')
  await quiet()
  assert.deepEqual(world.judged, ['src/a.py', 'src/a.py'])
  assert.match(world.prompts[1], /return 9/)
})

test('an Edit that runs while another agent commits is judged once, also when a command goes on in the background', async () => {
  await inBackground('true')
  await edit('src/a.py', 'return 1', 'return 8', () => bash('git commit -qm x --allow-empty'))
  await quiet()
  assert.equal((await bash('git commit -qam y')).stderr, '')
  assert.deepEqual(world.judged, ['src/a.py'])
})

test('what a command in the background writes between the comparison of a commit and the git hook is refused, then judged', async () => {
  await inBackground('true')
  await bash('git commit -qm x --allow-empty')
  let snapshots = 0
  world.beforeRun = async (argv) => {
    // The first is that of the command in the background, the second the one before the commit.
    if (argv[2]?.includes('write-tree') && (snapshots += 1) === 2) put('src/a.py', 'x = 1\n')
  }
  assert.match((await bash('git commit -qam x')).stderr, /nothing has judged them[^]*- src\/a\.py/)
  assert.deepEqual(world.judged, [])
  assert.equal((await bash('git commit -qam x')).stderr, '')
  assert.deepEqual(world.judged, ['src/a.py'])
})

test('more files than are judged for one command hold back each commit, also when the command goes on', async () => {
  await inBackground('true')
  await bash('git commit -qm x --allow-empty')
  for (let i = 0; i < 12; i += 1) put(`src/n${i}.py`, `x = ${i}\n`)
  sh('git add -A')
  for (let i = 0; i < 2; i += 1) assert.match((await bash('git commit -qm x')).stderr, /changed 12 files[^]*- src\/n1\.py/)
  await bash('git rm -qf src/n1.py src/n2.py src/n3.py')
  assert.equal((await bash('git commit -qm x')).stderr, '')
  assert.deepEqual([world.judged.length, running().length], [9, 2])
})

test('a command in the background is followed for 15 minutes from its start, however often a commit has judged it', async () => {
  await inBackground('true')
  for (const [minutes, files] of [[10, 2], [14, 2], [16, 0]]) {
    world.late = minutes * 60_000
    await bash('git commit -qm x --allow-empty')
    assert.equal(running().length, files, `${minutes} minutes`)
  }
})

test('a commit has judged what a job wrote after its command had ended', async () => {
  put('build/x/job.sh', 'until [ -e build/x/go ]; do sleep 0.02; done; for f in a; do echo "x = 1" >> "sr"c/$f.py; done; touch build/x/end\n')
  await bash('sh build/x/job.sh > /dev/null 2>&1 &')
  put('build/x/go', '')
  await until(() => existsSync(join(main, 'build/x/end')))
  assert.equal((await bash('git add -A && git commit -qm x')).stderr, '')
  assert.deepEqual(world.judged, ['src/a.py'])
})

test('a job is still followed when the comparison after its command failed', async () => {
  breakComparison()
  await bash('sleep 0.1 > /dev/null 2>&1 &')
  assert.match(world.told.join(), /could not be told/)
  await bash('git commit -qm x --allow-empty')
  put('src/a.py', 'x = 1\n')
  await bash('git commit -qam x')
  assert.deepEqual(world.judged, ['src/a.py'])
})

test('the user can commit their own changes while a job of Claude goes on', async () => {
  await bash('sleep 0.1 > /dev/null 2>&1 &')
  put('src/b.py', 'mine = 1\n')
  assert.equal(sh('git commit -qam x', main, { CLAUDE_CODE_SESSION_ID: '' }).stderr, '')
})

test('a commit has judged what a command wrote whose session ended, or that went on in the background', async () => {
  await bash('echo "x = 1" >> src/a.py', { result: { backgroundTaskId: 'b1' } })
  assert.deepEqual([world.judged, running().length], [[], 2])
  world.session = 's2'
  await bash('git commit -qm x --allow-empty')
  await quiet()
  assert.deepEqual([world.judged, running().length], [[], 2])
  world.late = 16 * 60_000
  await bash('git commit -qm x --allow-empty')
  await quiet()
  assert.deepEqual([world.judged, running()], [['src/a.py'], []])
})

test('the store of a day is made anew, but not under a command that runs', async () => {
  await bash('true')
  await quiet()
  const born = join(main, '.tdd/compare/born')
  const old = () => utimesSync(born, 0, Date.now() / 1000 - 3 * 86_400)
  old()
  put('.tdd/running/t0.json', '{}')
  await bash('true', { during: async () => rmSync(join(main, '.tdd/running/t0.json')) })
  await quiet()
  const age = () => Date.now() - Number(sh(`stat -c %Y ${born} 2>/dev/null || stat -f %m ${born}`).stdout) * 1000
  assert.equal(age() > 86_400_000, true)
  await bash('echo "x = 1" >> src/a.py')
  await quiet()
  assert.equal(age() < 60_000, true)
  assert.deepEqual(world.judged, ['src/a.py'])
})
