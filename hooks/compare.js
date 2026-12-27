// Finds what a shell command wrote by comparing the checked folders before and after it, and has that judged like any
// other write. The command's text decides only which checkouts are compared.
//
// A snapshot is a git tree of the checked folders, made with an index and an object store of the check's own. The one
// after the command is taken before the agent gets its answer; the model judges while it goes on. In <checkout>/.tdd:
//
//   compare/           the index and the objects
//   running/<id>.json  { at, session, tree, stash, head, busy }: the state before the command. The gate leaves out its
//                      text rules for a call that has one, and the git hook knows by it what nobody has judged yet.
//                      Removed once the changes are found; one that stays holds back commits of what changed since.
//                      `reason` says why it stays when that is for good, `goesOn` that the command does after its answer.
//   running/<id>.index git's own index before the command
//   running/<id>.done  when the command ended
//   written/<file>     "<time> <blob>": when the mod last knew of a write to the file, so that it isn't taken for
//                      another command's. The blob is "-" for a Write or an Edit.
import { runAndJudge } from './background.js'
import { checkoutsOf } from './checkout.js'
import { isChecked } from './config.js'
import { testCommand, withContext } from './new-tests.js'
import { leavesJobs, shellText } from './shell-text.js'

const MOST_JUDGED = 10
const MOST_READ = 100
const LONGEST = 200_000
const SNAPSHOT_TIME = 20_000
// After this, nobody is at work any more on a command of another session, and on the changes of one that ended.
const COMMAND_LIFE = 15 * 60_000
const COMPARE_LIFE = 60_000

// Enters a checkout and finds its git folders without starting git.
const ENTER = `
enter() {
  cd "$1" || return
  if [ -d .git ]; then dir=$1/.git; else
    read -r _ dir < .git || return
    case $dir in /*) ;; *) dir=$1/$dir ;; esac
  fi
  common=$dir
  if [ -f "$dir/commondir" ]; then
    read -r common < "$dir/commondir"
    case $common in /*) ;; *) common=$dir/$common ;; esac
  fi
  own=$1/.tdd/compare
  export GIT_OBJECT_DIRECTORY=$own/objects GIT_ALTERNATE_OBJECT_DIRECTORIES=$common/objects
}`

// Prints "<number of the checkout> <tree> <stash> <HEAD> <whether a merge or the like is under way>" for each, in any
// order. HEAD only in the last case. With a record's start it also leaves the record. The objects of a day go when no
// command runs.
const SNAPSHOT = `${ENTER}
id=$1; folders=$2; record=$3; number=0; shift 3
for root; do
  (
    enter "$root" || exit
    index=$own/index.$id
    export GIT_INDEX_FILE=$index
    [ -d .tdd/running ] || mkdir -p .tdd/running
    [ -e .tdd/.gitignore ] || echo '*' > .tdd/.gitignore
    if [ -n "$record" ] && [ -n "$(find "$own/born" -mtime +0 2>/dev/null)" ]; then
      set -- .tdd/running/*
      [ -e "$1" ] || rm -rf "$own"
    fi
    [ -d "$own/objects" ] || { mkdir -p "$own/objects"; : > "$own/born"; }
    if ! cp -p "$own/index" "$index" 2>/dev/null && cp "$dir/index" "$index" 2>/dev/null; then
      set --
      for folder in $folders; do set -- "$@" ":(exclude)$folder"; done
      git ls-files -z -- . "$@" | git update-index -z --force-remove --stdin || rm -f "$index"
    fi
    set --
    for folder in $folders; do [ ! -e "$folder" ] || set -- "$@" "$folder"; done
    # A file that goes away meanwhile makes it fail once.
    [ $# = 0 ] || git -c core.safecrlf=false add -A -- "$@" 2>/dev/null || git -c core.safecrlf=false add -A -- "$@" || exit
    tree=$(git write-tree) || exit
    mv -f "$index" "$own/index"
    stash=-; head=-; busy=0
    if [ -f "$common/refs/stash" ]; then read -r stash < "$common/refs/stash"
    elif [ -f "$common/packed-refs" ]; then stash=$(sed -n 's/ refs\\/stash$//p' "$common/packed-refs"); fi
    for name in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply; do [ ! -e "$dir/$name" ] || busy=1; done
    [ $busy = 0 ] || head=$(git rev-parse -q --verify HEAD)
    if [ -n "$record" ]; then
      ln -f "$dir/index" ".tdd/running/$id.index" 2>/dev/null || cp "$dir/index" ".tdd/running/$id.index" 2>/dev/null
      echo "$record,\\"tree\\":\\"$tree\\",\\"stash\\":\\"\${stash:--}\\",\\"head\\":\\"\${head:--}\\",\\"busy\\":\\"$busy\\"}" > ".tdd/running/$id.part"
      mv -f ".tdd/running/$id.part" ".tdd/running/$id.json"
    fi
    echo "$number $tree \${stash:--} \${head:--} $busy"
  ) &
  number=$((number + 1))
done
wait`

// Prints the changed files, then where their new texts were before: the snapshot, HEAD and the stash, then git's index.
const CHANGES = `${ENTER}
enter "$1" || exit
new=$own/new.$$
changed=$(git -c core.quotePath=false diff-tree -r --no-renames --diff-filter=d --raw --no-abbrev "$2" "$3") || exit
[ -n "$changed" ] || exit 0
echo "$changed" | cut -d' ' -f4 | sort -u > "$new"
echo "$changed"; echo ===
git ls-tree -r "$2" | grep -Ff "$new"; echo ===
git rev-parse -q --verify HEAD; echo ===
for commit in HEAD "$4" "$4^3"; do git -c core.quotePath=false ls-tree -r "$commit" -- $5 2>/dev/null | grep -Ff "$new"; done; echo ===
git -c core.quotePath=false ls-files -s -- $5
rm -f "$new"`

const READ = `${ENTER}
enter "$1" || exit
longest=$2; end=$3; shift 3
for blob; do
  case $blob in *[!0]*) git cat-file blob "$blob" | head -c "$longest" ;; esac
  printf '\\n%s\\n' "$end"
done`

const isNone = (blob) => /^0+$/.test(blob)

async function sh($, script, args) {
  const { exitCode, stdout, stderr } = await $.process.run(['sh', '-c', script, 'tdd-check', ...args], { timeoutMs: SNAPSHOT_TIME })
  if (exitCode !== 0) throw new Error(`the comparison failed: ${stderr.trim().slice(-300)}`)
  return stdout
}

const holds = (text, word) => {
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    if (!/[\w.-]/.test(text[at - 1] ?? ' ') && !/[\w-]/.test(text[at + word.length] ?? ' ')) return true
  }
  return false
}

/** The checkouts a command may write to: the one it starts in, and those it names by path or by their last name. */
export function placesIn(command, cwd, checkouts) {
  const longestFirst = [...checkouts].sort((a, b) => b.length - a.length)
  const holder = longestFirst.find((root) => `${cwd}/`.startsWith(`${root}/`))
  const found = new Set(holder === undefined ? [] : [holder])
  let rest = command
  for (const root of longestFirst) {
    // The path of a worktree inside the main checkout doesn't name the main one.
    if (holds(rest, root)) found.add(root)
    rest = rest.replaceAll(root, ' ')
  }
  for (const root of longestFirst) if (holds(rest, root.slice(root.lastIndexOf('/') + 1))) found.add(root)
  if (rest.includes('..')) found.add(checkouts[0])
  return checkouts.filter((root) => found.has(root))
}

async function snapshot($, id, folders, record, places) {
  const out = places.length > 0 ? await sh($, SNAPSHOT, [id, folders.join(' '), record, ...places]) : ''
  const states = new Map()
  for (const line of out.split('\n').filter((text) => text !== '')) {
    const [number, tree, stash, head, busy] = line.split(' ')
    states.set(places[Number(number)], { tree, stash, head, busy })
  }
  if (places.some((root) => !states.has(root))) throw new Error('the state of a checkout could not be noted')
  return states
}

/** The files that hold a text which nobody has seen before the command, as { file, old, now } with git's blobs. */
async function changesIn($, root, before, after, settings) {
  if (before.tree === after.tree) return []
  const out = await sh($, CHANGES, [root, before.tree, after.tree, before.stash, settings.folders.join(' ')])
  const [changed, there = '', head = '', committed = '', staged = ''] = out.split('===\n').map((part) => part.split('\n').filter((line) => line !== ''))
  if (changed.length === 0) return []
  const seen = new Set(there.map((line) => line.split(/[ \t]/)[2]))
  const known = new Set(committed.map((line) => line.replace(/^\S+ \S+ /, '')))
  // A merge or a rebase that stopped: git wrote what is in its index, and the files in conflict.
  if (after.busy === '1' && (before.busy === '0' || before.head !== head[0])) {
    for (const line of staged) {
      const [, blob, stage, file] = /^\S+ (\S+) (\d)\t(.*)$/.exec(line)
      known.add(stage === '0' ? `${blob}\t${file}` : file)
    }
  }
  return changed
    .map((line) => {
      const [fields, file] = line.split('\t')
      const [, mode, old, now] = fields.split(' ')
      return { file, old, now, isLinkToRepository: mode === '160000' }
    })
    .filter(({ file, now, isLinkToRepository }) => !isLinkToRepository && isChecked(file, settings) && !seen.has(now) && !known.has(`${now}\t${file}`) && !known.has(file))
}

/** Notes that the mod knows of a write to the file. */
export async function noteWrite($, checkout, file, blob = '-') {
  await $.fs.write(`${checkout}/.tdd/written/${file}`, `${await $.clock.now()} ${blob}`)
}

/** The change without what the mod has already seen of it since the command began, or null when nothing is left. */
async function unseen($, checkout, change, at) {
  const path = `${checkout}/.tdd/written/${change.file}`
  const [time, blob] = (await $.fs.exists(path)) ? (await $.fs.read(path)).split(' ') : ['0', '-']
  if (Number(time) < at) return change
  return blob === '-' || blob === change.now ? null : { ...change, old: blob }
}

async function textsOf($, checkout, id, { old, now }) {
  const end = `=tdd-check ${id}=`
  const [before, after] = (await sh($, READ, [checkout, String(LONGEST + 1), end, old, now])).split(`\n${end}\n`)
  return { before: isNone(old) ? null : before, after }
}

const tooMany = (count, most) =>
  `it changed ${count} files in the checked folders, and at most ${most} are judged for one command. Undo it, or go in smaller steps with a commit after each`

/**
 * Has judged what a command changed in a checkout since `before`. Returns { writes }, or { reason } when it can't be.
 * `call` is { id, agentId, at, command }, without the command when it ran long ago.
 */
async function judgeChanges($, call, settings, needsModel, checkout, before) {
  const { id, agentId, at } = call
  const after = (await snapshot($, id, settings.folders, '', [checkout])).get(checkout)
  const changes = []
  for (const change of await changesIn($, checkout, before, after, settings)) {
    const left = await unseen($, checkout, change, at)
    if (left !== null) changes.push(left)
  }
  if (changes.length > MOST_READ) return { reason: tooMany(changes.length, MOST_JUDGED) }
  const writes = []
  for (const change of changes) {
    const texts = await textsOf($, checkout, id, change)
    // Pictures and the like.
    if (texts.after.includes('\0')) continue
    if (texts.after.length > LONGEST) return { reason: `it wrote ${change.file}, which is too long to be judged. Undo that, or ask the user to add the file to skip.files in tdd.config.json` }
    writes.push({ ...change, texts, path: `${checkout}/${change.file}` })
  }
  const asked = writes.filter(({ path, texts }) => needsModel(path)(texts.before, texts.after)).length
  if (asked > MOST_JUDGED) return { reason: tooMany(asked, MOST_JUDGED) }
  for (const [index, { file, now, path, texts }] of writes.entries()) {
    const write = { tool_use_id: `${id}-${index}`, agentId, file_path: path }
    await runAndJudge($, write, { checkout, settings }, texts, needsModel(path), async () => null)
    await noteWrite($, checkout, file, now)
  }
  return { writes }
}

async function forget($, checkout, id) {
  for (const end of ['json', 'index', 'done']) {
    const path = `${checkout}/.tdd/running/${id}.${end}`
    if (await $.fs.exists(path)) await $.fs.remove(path)
  }
}

/** Leaves the record of a command that goes on after its answer, so that each commit has judged what is new. */
async function goOn($, checkout, id, { reason, ...record }) {
  const path = `${checkout}/.tdd/running/${id}`
  await $.fs.write(`${path}.json`, JSON.stringify({ ...record, goesOn: true }))
  if (await $.fs.exists(`${path}.done`)) await $.fs.remove(`${path}.done`)
}

/**
 * Finds what the command changed in a checkout, has it judged and runs its new tests. Where that fails, the record
 * stays. Returns what to tell the agent.
 */
async function settle($, call, settings, needsModel, checkout, record) {
  const path = `${checkout}/.tdd/running/${call.id}.json`
  try {
    const { reason, writes } = await judgeChanges($, call, settings, needsModel, checkout, record)
    if (reason === undefined) {
      await (record.goesOn ? goOn($, checkout, call.id, record) : forget($, checkout, call.id))
      return await testCommand($, call, { checkout, settings }, writes)
    }
    await $.fs.write(path, JSON.stringify({ ...record, reason }))
    return record.reason === reason ? [] : [`TDD check: your shell command is refused: ${reason}. No commit with these files passes until then.`]
  } catch (error) {
    return [`TDD check: what your shell command wrote could not be told (${error?.message ?? error}). A \`git commit\` tries again.`]
  }
}

// The commands of this session that run or are being compared.
const live = new Set()

async function forgetAll($, places, id) {
  await Promise.all(places.map((checkout) => forget($, checkout, id)))
}

/** The state of the places before the command, or null when it can't be told: then the gate's text rules hold. */
async function stateBefore($, id, settings, places, at, session) {
  try {
    const states = await snapshot($, id, settings.folders, JSON.stringify({ at, session }).slice(0, -1), places)
    for (const [checkout, state] of states) states.set(checkout, { at, session, ...state })
    return states
  } catch {
    await forgetAll($, places, id)
    return null
  }
}

/** What to do once the command has given its answer, or none when it failed. Returns what to tell its agent. */
async function finish($, call, settings, needsModel, states, answer) {
  const places = [...states.keys()]
  if (answer?.deny) {
    await forgetAll($, places, call.id)
    return []
  }
  if (answer?.result?.backgroundTaskId) {
    await Promise.all([...states].map(([checkout, record]) => goOn($, checkout, call.id, record)))
    return []
  }
  const ended = String(await $.clock.now())
  await Promise.all(places.map((checkout) => $.fs.write(`${checkout}/.tdd/running/${call.id}.done`, ended).catch(() => {})))
  const goesOn = leavesJobs(shellText(call.command))
  const told = await Promise.all([...states].map(([checkout, record]) => settle($, call, settings, needsModel, checkout, { ...record, goesOn })))
  return told.flat()
}

/**
 * Runs the command, has judged what it wrote and runs its new tests. All of it belongs to the call: another call that
 * waited for it would run out of the time that a hook has. `needsModel(path)(before, after)` is that of a write.
 */
export async function runCompared($, e, settings, needsModel, run) {
  const id = e.tool_use_id
  if (!/^[\w-]+$/.test(id ?? '')) return run()
  const places = placesIn(e.command, await $.session.cwd(), await checkoutsOf($))
  const [at, session] = [await $.clock.now(), await $.session.id()]
  live.add(id)
  try {
    const states = await stateBefore($, id, settings, places, at, session)
    if (states === null) return await run()
    const call = { id, agentId: e.agentId, at, command: e.command }
    let answer
    let told
    try {
      answer = await run()
    } finally {
      told = await finish($, call, settings, needsModel, states, answer)
    }
    return withContext(answer, told)
  } finally {
    live.delete(id)
  }
}

/** Has judged what commands wrote whose comparison failed or whose session ended before it. */
export async function compareLeft($, settings, needsModel) {
  const [now, session] = [await $.clock.now(), await $.session.id()]
  for (const checkout of await checkoutsOf($)) {
    const folder = `${checkout}/.tdd/running`
    const names = (await $.fs.exists(folder)) ? (await $.fs.list(folder)).map(({ name }) => name) : []
    for (const name of names.filter((text) => text.endsWith('.json'))) {
      const id = name.slice(0, -5)
      const record = JSON.parse(await $.fs.read(`${folder}/${name}`))
      const ended = names.includes(`${id}.done`) ? Number(await $.fs.read(`${folder}/${id}.done`)) : null
      const isPast = now - record.at > COMMAND_LIFE
      const isOver = ended === null ? isPast : now - ended > COMPARE_LIFE
      if (record.session === session ? live.has(id) : !isOver && record.reason === undefined) continue
      const left = { ...record, goesOn: record.goesOn && !isPast }
      for (const text of await settle($, { id, at: record.at }, settings, needsModel, checkout, left)) {
        await $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } }).catch(() => {})
      }
    }
  }
}
