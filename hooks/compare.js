// Finds what a shell command wrote by comparing the checked folders before and after it, and has that judged like any
// other write. The command's text decides only which checkouts are compared.
//
// A snapshot is a git tree of the checked folders, made with an index and an object store of the check's own. The one
// after the command is taken before the agent gets its answer; the model judges while it goes on. In <checkout>/.tdd:
//
//   compare/           the index and the objects
//   running/<id>.json  { at, session, tree, stash, head, busy }: the state before the command, and its time. The gate
//                      leaves out its text rules for a call that has one, and the git hook knows by it what nobody has
//                      judged yet. Removed once the changes are found; one that stays holds back commits of what changed
//                      since. `reason` says why it stays when that is for good, `goesOn` that the command does after its
//                      answer, `failed` that the comparison did, until the next one. `covers`: no write of the command
//                      escapes the comparison, so the gate need not read its text (../gate/tdd-gate.sh).
//                      Of a command that goes on, it is the state when all was last judged, and `began` is the time of
//                      the command.
//   running/<id>.index git's own index in that state
//   running/<id>.next  the one of a later state, until all is judged that the command wrote before it
//   running/<id>.done  when the command ended
//   written/<file>     "<time> <blob>": when the mod last knew of a write to the file, so that it isn't taken for
//                      another command's. The blob is "-" for a Write or an Edit.
import { runAndJudge } from './background.js'
import { checkoutsOf, judgedInBackground } from './checkout.js'
import { isChecked } from './config.js'
import { discard, namesIn, save, tell, textOf } from './files.js'
import { needsModel } from './needs-model.js'
import { testCommand, withContext } from './new-tests.js'
import { leavesJobs } from './shell-text.js'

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

// Prints "<tree> <stash> <head> <whether a merge or the like is under way>" of a checkout. The head is HEAD and what is
// merged into it, only in the last case. With a record's start it also leaves the record, and for a command that goes on
// a copy of git's index. The objects of a day go when no command runs.
const SNAPSHOT = `${ENTER}
enter "$1" || exit
id=$2; folders=$3; record=$4; goes_on=$5
index=$own/index.$id
export GIT_INDEX_FILE=$index
[ -d .tdd/running ] || mkdir -p .tdd/running
[ -e .tdd/.gitignore ] || echo '*' > .tdd/.gitignore
if [ -n "$record" ] && [ -n "$(find "$own/born" -mtime +0 2>/dev/null)" ]; then
  set -- .tdd/running/*
  [ -e "$1" ] || rm -rf "$own"
fi
[ -d "$own/objects" ] || { mkdir -p "$own/objects"; : > "$own/born"; }
keep_index() { ln -f "$dir/index" ".tdd/running/$id.$1" 2>/dev/null || cp "$dir/index" ".tdd/running/$id.$1" 2>/dev/null; }
# Before the tree, so that nothing staged in between is taken as known without being judged.
[ -z "$goes_on" ] || keep_index next
if ! cp -p "$own/index" "$index" 2>/dev/null && cp -p "$dir/index" "$index" 2>/dev/null; then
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
[ $busy = 0 ] || head=$({ git rev-parse -q --verify HEAD; cat "$dir/MERGE_HEAD" "$dir/CHERRY_PICK_HEAD" "$dir/REVERT_HEAD" 2>/dev/null; } | tr '\\n' ,)
if [ -n "$record" ]; then
  keep_index index
  echo "$record,\\"tree\\":\\"$tree\\",\\"stash\\":\\"\${stash:--}\\",\\"head\\":\\"\${head:--}\\",\\"busy\\":\\"$busy\\"}" > ".tdd/running/$id.part"
  mv -f ".tdd/running/$id.part" ".tdd/running/$id.json"
fi
echo "$tree \${stash:--} \${head:--} $busy"`

// Prints the changed files, then where their new texts were before: the snapshot, HEAD and the stash, git's index.
const CHANGES = `${ENTER}
enter "$1" || exit
new=$own/new.$$
changed=$(git -c core.quotePath=false diff-tree -r --no-renames --diff-filter=d --raw --no-abbrev "$2" "$3") || exit
[ -n "$changed" ] || exit 0
echo "$changed" | cut -d' ' -f4 | sort -u > "$new"
echo "$changed"; echo ===
git ls-tree -r "$2" | grep -Ff "$new"; echo ===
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

// Where a word can start: after no other word, or right after short options (`patch -d<folder>`).
const STARTS = /(^|[^\w.-])(-\w+)?$/

const holds = (text, word) => {
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    if (STARTS.test(text.slice(Math.max(0, at - 20), at)) && !/[\w-]/.test(text[at + word.length] ?? ' ')) return true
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

async function snapshot($, id, { checkout, settings }, record, goesOn = false) {
  const args = [checkout, id, settings.folders.join(' '), record, goesOn ? 'yes' : '']
  const [tree, stash, head, busy] = (await sh($, SNAPSHOT, args)).trim().split(' ')
  return { tree, stash, head, busy }
}

/** The files that hold a text which nobody has seen before the command, as { file, old, now } with git's blobs. */
async function changesIn($, root, before, after, settings) {
  if (before.tree === after.tree) return []
  const out = await sh($, CHANGES, [root, before.tree, after.tree, before.stash, settings.folders.join(' ')])
  const [changed, there, committed, staged] = out.split('===\n').map((part) => part.split('\n').filter((line) => line !== ''))
  if (changed.length === 0) return []
  const seen = new Set(there.map((line) => line.split(/[ \t]/)[2]))
  const known = new Set(committed.map((line) => line.replace(/^\S+ \S+ /, '')))
  // A merge or a rebase that stopped: git wrote what is in its index, and the files in conflict.
  if (after.busy === '1' && (before.busy === '0' || before.head !== after.head)) {
    for (const line of staged) {
      const [, blob, stage, file] = /^\S+ (\S+) (\d)\t(.*)$/.exec(line)
      known.add(stage === '0' ? `${blob}\t${file}` : file)
    }
  }
  return changed.flatMap((line) => {
    const [fields, file] = line.split('\t')
    const [, mode, old, now] = fields.split(' ')
    const isLinkToRepository = mode === '160000'
    const isKnown = seen.has(now) || known.has(file) || known.has(`${now}\t${file}`)
    return isLinkToRepository || isKnown || !isChecked(file, settings) ? [] : [{ file, old, now }]
  })
}

/** Notes that the mod knows of a write to the file. */
export async function noteWrite($, checkout, file, blob = '-') {
  await $.fs.write(`${checkout}/.tdd/written/${file}`, `${await $.clock.now()} ${blob}`)
}

/** The change without what the mod has already seen of it since the command began, or null when nothing is left. */
async function unseen($, checkout, change, at) {
  const [time, blob] = (await textOf($, `${checkout}/.tdd/written/${change.file}`))?.split(' ') ?? ['0', '-']
  if (Number(time) < at) return change
  return blob === '-' || blob === change.now ? null : { ...change, old: blob }
}

async function textsOf($, checkout, id, { old, now }) {
  const end = `=tdd-check ${id}=`
  const [before, after] = (await sh($, READ, [checkout, String(LONGEST + 1), end, old, now])).split(`\n${end}\n`)
  return { before: isNone(old) ? null : before, after }
}

const tooMany = (count) =>
  `it changed ${count} files in the checked folders, and at most ${MOST_JUDGED} are judged for one command. Undo it, or go in smaller steps with a commit after each`

/**
 * Has judged what a command changed in a checkout since `before`. Returns { writes, after }, `after` being the state it
 * compared with, or { reason } when it can't be.
 * `call` is { id, agentId, at, command }, without the command when it ran long ago.
 */
async function judgeChanges($, call, settings, checkout, before) {
  const { id, agentId, at } = call
  const after = { at: await $.clock.now(), ...(await snapshot($, id, { checkout, settings }, '', before.goesOn)) }
  const changes = []
  for (const change of await changesIn($, checkout, before, after, settings)) {
    const left = await unseen($, checkout, change, at)
    if (left !== null) changes.push(left)
  }
  if (changes.length > MOST_READ) return { reason: tooMany(changes.length) }
  const writes = []
  for (const change of changes) {
    const texts = await textsOf($, checkout, id, change)
    // Pictures and the like.
    if (texts.after.includes('\0')) continue
    if (texts.after.length > LONGEST) return { reason: `it wrote ${change.file}, which is too long to be judged. Undo that, or ask the user to add the file to skip.files in tdd.config.json` }
    writes.push({ ...change, texts, path: `${checkout}/${change.file}` })
  }
  const asked = writes.filter(({ path, texts }) => needsModel(settings, path, texts.before, texts.after)).length
  if (asked > MOST_JUDGED) return { reason: tooMany(asked) }
  for (const [index, { file, now, path, texts }] of writes.entries()) {
    const write = { tool_use_id: `${id}-${index}`, agentId, file_path: path }
    await runAndJudge($, write, { checkout, settings }, texts, async () => null)
    await noteWrite($, checkout, file, now)
  }
  return { writes, after }
}

async function forget($, checkout, id) {
  for (const end of ['json', 'index', 'next', 'done']) await discard($, `${checkout}/.tdd/running/${id}.${end}`)
}

/** Leaves the record of a command that goes on after its answer, so that each commit has judged what is new. */
async function goOn($, checkout, id, { reason, failed, ...record }) {
  const path = `${checkout}/.tdd/running/${id}`
  await save($, `${path}.json`, { ...record, goesOn: true })
  await discard($, `${path}.done`)
}

/**
 * Leaves the record of a command that goes on with the state `after`, until which all is judged or came from git: only
 * what is written later may hold a commit back.
 */
async function moveOn($, checkout, id, record, after) {
  const path = `${checkout}/.tdd/running/${id}`
  if (await $.fs.exists(`${path}.next`)) await $.fs.rename(`${path}.next`, `${path}.index`)
  // Still there when both are links to the same file.
  await discard($, `${path}.next`)
  await goOn($, checkout, id, { began: record.at, ...record, ...after })
}

/**
 * Finds what the command changed in a checkout, has it judged and runs its new tests. Where that fails, the record
 * stays. Returns what to tell the agent.
 */
async function settle($, call, settings, checkout, record) {
  const path = `${checkout}/.tdd/running/${call.id}.json`
  try {
    const { reason, writes, after } = await judgeChanges($, call, settings, checkout, record)
    if (reason === undefined) {
      await (record.goesOn ? moveOn($, checkout, call.id, record, after) : forget($, checkout, call.id))
      return await testCommand($, call, { checkout, settings }, writes)
    }
    await save($, path, { ...record, reason })
    return record.reason === reason ? [] : [`TDD check: your shell command is refused: ${reason}. No commit with these files passes until then.`]
  } catch (error) {
    await save($, path, { ...record, failed: true }).catch(() => {})
    return [`TDD check: what your shell command wrote could not be told (${error?.message ?? error}). A \`git commit\` tries again.`]
  }
}

// The commands of this session that run or are being compared.
const live = new Set()

async function forgetAll($, places, id) {
  await Promise.all(places.map(({ checkout }) => forget($, checkout, id)))
}

/**
 * Leaves a record in the places before the command, `start` with the state of each. Returns the places with it, or
 * null when a state can't be told: then the gate's text rules hold.
 */
async function stateBefore($, id, places, start) {
  const record = JSON.stringify(start).slice(0, -1)
  const states = await Promise.allSettled(places.map((place) => snapshot($, id, place, record)))
  if (states.every(({ status }) => status === 'fulfilled')) {
    return places.map((place, index) => ({ ...place, record: { ...start, ...states[index].value } }))
  }
  await forgetAll($, places, id)
  return null
}

/** What to do once the command has given its answer, or none when it failed. Returns what to tell its agent. */
async function finish($, call, places, answer) {
  if (answer?.deny) {
    await forgetAll($, places, call.id)
    return []
  }
  // A Monitor's has only a `taskId`.
  if (answer?.result?.backgroundTaskId ?? answer?.result?.taskId) {
    await Promise.all(places.map(({ checkout, record }) => goOn($, checkout, call.id, record)))
    return []
  }
  const ended = String(await $.clock.now())
  await Promise.all(places.map(({ checkout }) => $.fs.write(`${checkout}/.tdd/running/${call.id}.done`, ended).catch(() => {})))
  const told = await Promise.all(places.map(({ checkout, settings, record }) => settle($, call, settings, checkout, record)))
  return told.flat()
}

/**
 * Runs the command, has judged what it wrote and runs its new tests. All of it belongs to the call: another call that
 * waited for it would run out of the time that a hook has.
 */
export async function runCompared($, e, run) {
  const id = e.tool_use_id
  if (!/^[\w-]+$/.test(id ?? '')) return run()
  const all = placesIn(e.command, await $.session.cwd(), await checkoutsOf($))
  const named = await judgedInBackground($, all)
  const [at, session, goesOn] = [await $.clock.now(), await $.session.id(), leavesJobs(e.command)]
  const covers = named.length === all.length && !goesOn && !e.run_in_background && e.tool !== 'Monitor'
  live.add(id)
  try {
    const places = await stateBefore($, id, named, { at, session, goesOn, covers })
    if (places === null) return await run()
    const call = { id, agentId: e.agentId, at, command: e.command }
    let answer
    let told
    try {
      answer = await run()
    } finally {
      told = await finish($, call, places, answer)
    }
    return withContext(answer, told)
  } finally {
    live.delete(id)
  }
}

/** Has judged what commands wrote whose comparison failed or whose session ended before it. */
export async function compareLeft($) {
  const [now, session] = [await $.clock.now(), await $.session.id()]
  for (const { checkout, settings } of await judgedInBackground($, await checkoutsOf($))) {
    const folder = `${checkout}/.tdd/running`
    const names = await namesIn($, folder)
    for (const name of names.filter((text) => text.endsWith('.json'))) {
      const id = name.slice(0, -5)
      const record = JSON.parse(await $.fs.read(`${folder}/${name}`))
      const ended = names.includes(`${id}.done`) ? Number(await $.fs.read(`${folder}/${id}.done`)) : null
      const isPast = now - (record.began ?? record.at) > COMMAND_LIFE
      const isOver = ended === null ? isPast : now - ended > COMPARE_LIFE
      if (record.session === session ? live.has(id) : !isOver && record.reason === undefined) continue
      const left = { ...record, goesOn: record.goesOn && !isPast }
      for (const text of await settle($, { id, at: record.at }, settings, checkout, left)) await tell($, null, text)
    }
  }
}
