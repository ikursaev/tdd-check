// Finds what a shell command wrote by comparing the checked folders before and after it, and has that judged like any
// other write. The command's text decides only which checkouts are compared.
//
// A snapshot is a git tree of the checked folders, made with an index and an object store of the check's own. The one
// after the command is taken before the agent gets its answer; the model judges while it goes on. In <checkout>/.tdd:
//
//   compare/           the index and the objects, and copies of git's own index while they are compared
//   running/<id>.json  { at, session, tree, stash, head, busy }: the state before the command, and its time. The gate
//                      leaves out its text rules for a call that has one, and the git hook knows by it what nobody has
//                      judged yet. Removed once the changes are found; one that stays holds back commits of what changed
//                      since. `reason` says why it stays when that is for good, `goesOn` that the command does after its
//                      answer, `failed` that the comparison did, until the next one. `covers`: no write of the command
//                      escapes the comparison, so the gate need not read its text (../gate/tdd-gate.sh).
//                      Of a command that goes on, it is the state when all was last judged, and `began` is the time of
//                      the command.
//   running/<id>.index git's own index in that state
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

// Prints "<tree> <stash> <HEAD> <whether a merge or the like is under way> <n>" of a checkout, HEAD only during a merge
// or the like. With a record's start it leaves the record and a copy of git's index beside it, otherwise only the copy, as
// staged.<n>: several commits may compare for one command at the same time. The objects of a day go when no command runs.
const SNAPSHOT = `${ENTER}
enter "$1" || exit
id=$2; folders=$3; record=$4
index=$own/index.$$
export GIT_INDEX_FILE=$index
[ -d .tdd/running ] || mkdir -p .tdd/running
[ -e .tdd/.gitignore ] || echo '*' > .tdd/.gitignore
if [ -n "$record" ] && [ -n "$(find "$own/born" -mtime +0 2>/dev/null)" ]; then
  set -- .tdd/running/*
  [ -e "$1" ] || rm -rf "$own"
fi
[ -d "$own/objects" ] || { mkdir -p "$own/objects"; : > "$own/born"; }
keep_index() { ln -f "$dir/index" "$1" 2>/dev/null || cp "$dir/index" "$1" 2>/dev/null; }
[ -n "$record" ] || keep_index "$own/staged.$$"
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
[ $busy = 0 ] || head=$(git rev-parse -q --verify HEAD)
if [ -n "$record" ]; then
  keep_index ".tdd/running/$id.index"
  echo "$record,\\"tree\\":\\"$tree\\",\\"stash\\":\\"\${stash:--}\\",\\"head\\":\\"\${head:--}\\",\\"busy\\":\\"$busy\\"}" > ".tdd/running/$id.part"
  mv -f ".tdd/running/$id.part" ".tdd/running/$id.json"
fi
echo "$tree \${stash:--} \${head:--} $busy $$"`

// Prints what differs from the snapshot before: the files, git's index now and git's index then. After that, where the
// new texts were already: in that snapshot, and in HEAD, the stash or what git makes of a merge that is under way. The
// index alone doesn't tell what a merge wrote, as others stage texts too.
const CHANGES = `${ENTER}
enter "$1" || exit
before=$2; folders=$5; new=$own/new.$$
OPTIONS='--no-renames --diff-filter=d --raw --no-abbrev'
list() { git -c core.quotePath=false "$@"; }
in_index() { [ ! -e "$1" ] || GIT_INDEX_FILE=$1 list diff-index --cached $OPTIONS "$before" -- $folders; }
# Also as when git is told which side wins.
merged() { for side in '' -Xours -Xtheirs; do git merge-tree --write-tree $side "$@" 2>/dev/null | head -n 1; done; }
merges() {
  for name in MERGE_HEAD CHERRY_PICK_HEAD REBASE_HEAD REVERT_HEAD; do
    [ ! -f "$dir/$name" ] || while read -r commit; do
      case $name in
        MERGE_HEAD) merged HEAD "$commit" ;;
        REVERT_HEAD) merged --merge-base="$commit" HEAD "$commit^" ;;
        *) merged --merge-base="$commit^" HEAD "$commit" ;;
      esac
    done < "$dir/$name"
  done
}
changed=$(list diff-tree -r $OPTIONS "$before" "$3") && staged=$(in_index "$6") && staged_before=$(in_index "$7") || exit
[ -n "$changed$staged" ] || exit 0
printf '%s\\n' "$changed" "$staged" | cut -s -d' ' -f4 | sort -u > "$new"
printf '%s\\n===\\n' "$changed" "$staged" "$staged_before"
git ls-tree -r "$before" | grep -Ff "$new"; echo ===
for tree in HEAD "$4" "$4^3" $(merges); do list ls-tree -r "$tree" -- $folders 2>/dev/null | grep -Ff "$new"; done
rm -f "$new"`

// Prints the tree $2 with these files as they were, each "<mode> <blob>\t<file>". The mode 0 is for no file.
const WITHOUT = `${ENTER}
enter "$1" || exit
export GIT_INDEX_FILE=$own/without.$$
git read-tree "$2" && printf '%s\\n' "$3" | git update-index --index-info && git write-tree
code=$?; rm -f "$GIT_INDEX_FILE"; exit $code`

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

async function snapshot($, id, { checkout, settings }, record) {
  const args = [checkout, id, settings.folders.join(' '), record]
  const [tree, stash, head, busy, number] = (await sh($, SNAPSHOT, args)).trim().split(' ')
  return { state: { tree, stash, head, busy }, number, staged: `${checkout}/.tdd/compare/staged.${number}` }
}

const isUnmerged = ({ kind }) => kind === 'U'
const textIn = ({ now, file }) => `${now}\t${file}`

/** A line of git's raw format, with git's blobs. */
function changeOf(line) {
  const [fields, file] = line.split('\t')
  const [oldMode, mode, old, now, kind] = fields.slice(1).split(' ')
  return { file, oldMode, mode, old, now, kind }
}

/**
 * The files that hold a text which nobody has seen before the command, as { file, oldMode, old, now } with git's blobs.
 * `isStaged`: only git's index has the text, the copy `staged` of it. Of interest where the command goes on: its record
 * then takes over that index. `inConflict`: git has written the file and waits for somebody to resolve it.
 */
async function changesIn($, root, id, before, { state: after, staged }, settings) {
  if (before.tree === after.tree && !before.goesOn) return []
  const stagedBefore = before.goesOn ? `${root}/.tdd/running/${id}.index` : ''
  const args = [root, before.tree, after.tree, before.stash, settings.folders.join(' '), staged, stagedBefore]
  const parts = (await sh($, CHANGES, args)).split('===\n').map((part) => part.split('\n').filter((line) => line !== ''))
  if (parts.length === 1) return []
  const [changed, inIndex, inIndexBefore] = parts.slice(0, 3).map((lines) => lines.map(changeOf))
  const [there, known] = parts.slice(3)
  const seen = new Set(there.map((line) => line.split(/[ \t]/)[2]))
  const texts = new Set([...known.map((line) => line.replace(/^\S+ \S+ /, '')), ...inIndexBefore.map(textIn)])
  // During the same conflict, a command that ends has written the file itself.
  const isNewConflict = before.goesOn || (after.busy === '1' && (before.busy === '0' || before.head !== after.head))
  const unmerged = new Set(isNewConflict ? inIndex.filter(isUnmerged).map(({ file }) => file) : [])
  const onDisk = new Set(changed.map(textIn))
  const onlyStaged = before.goesOn ? inIndex.filter((change) => !isUnmerged(change) && !onDisk.has(textIn(change))) : []
  const all = [
    ...onlyStaged.map((change) => ({ ...change, isStaged: true })),
    ...changed.map((change) => ({ ...change, inConflict: unmerged.has(change.file) })),
  ]
  const isLinkToRepository = ({ mode }) => mode === '160000'
  const isKnown = (change) => seen.has(change.now) || texts.has(textIn(change))
  return all.filter((change) => !isLinkToRepository(change) && !isKnown(change) && isChecked(change.file, settings))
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
 * Has judged what a command changed in a checkout from the state `before` to the snapshot `after`. Returns { writes,
 * inConflict }, the latter being the changes that wait until their conflict is resolved, or { reason } when it can't be.
 * `call` is { id, agentId, at, command }, without the command when it ran long ago.
 */
async function judgeChanges($, call, settings, checkout, before, after) {
  const { id, agentId, at } = call
  const [changes, inConflict] = [[], []]
  for (const change of await changesIn($, checkout, id, before, after, settings)) {
    const left = await unseen($, checkout, change, at)
    if (left !== null) (left.inConflict ? inConflict : changes).push(left)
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
  for (const [index, { file, now, path, texts, isStaged }] of writes.entries()) {
    // The verdicts of an earlier comparison for the same command may still be open.
    const write = { tool_use_id: `${id}-${after.number}-${index}`, agentId, file_path: path, isStaged }
    await runAndJudge($, write, { checkout, settings }, texts, async () => null)
    await noteWrite($, checkout, file, now)
  }
  return { writes, inConflict }
}

async function forget($, checkout, id) {
  for (const end of ['json', 'index', 'done']) await discard($, `${checkout}/.tdd/running/${id}.${end}`)
}

/** Leaves the record of a command that goes on after its answer, so that each commit has judged what is new. */
async function goOn($, checkout, id, { reason, failed, ...record }) {
  const path = `${checkout}/.tdd/running/${id}`
  await save($, `${path}.json`, { ...record, goesOn: true })
  await discard($, `${path}.done`)
}

/**
 * Leaves the record of a command that goes on with the later state of a snapshot, until which all is judged or came from
 * git: only what is written after it may hold a commit back. Files in conflict stay as they were in the record.
 */
async function moveOn($, checkout, id, record, { at, state, staged }, inConflict) {
  const old = inConflict.map((change) => `${change.oldMode} ${change.old}\t${change.file}`).join('\n')
  const tree = old === '' ? state.tree : (await sh($, WITHOUT, [checkout, state.tree, old])).trim()
  if (await $.fs.exists(staged)) await $.fs.rename(staged, `${checkout}/.tdd/running/${id}.index`)
  await goOn($, checkout, id, { began: record.at, ...record, ...state, tree, at })
}

/**
 * Finds what the command changed in a checkout, has it judged and runs its new tests. Where that fails, the record
 * stays, and also when the command goes on, unless this is the last time. Returns what to tell the agent.
 */
async function settle($, call, settings, checkout, record, isLast = false) {
  const path = `${checkout}/.tdd/running/${call.id}.json`
  let after
  try {
    after = { at: await $.clock.now(), ...(await snapshot($, call.id, { checkout, settings }, '')) }
    const { reason, writes, inConflict } = await judgeChanges($, call, settings, checkout, record, after)
    if (reason === undefined) {
      await (record.goesOn && !isLast ? moveOn($, checkout, call.id, record, after, inConflict) : forget($, checkout, call.id))
      return await testCommand($, call, { checkout, settings }, writes.filter(({ isStaged }) => !isStaged))
    }
    await save($, path, { ...record, reason })
    return record.reason === reason ? [] : [`TDD check: your shell command is refused: ${reason}. No commit with these files passes until then.`]
  } catch (error) {
    await save($, path, { ...record, failed: true }).catch(() => {})
    return [`TDD check: what your shell command wrote could not be told (${error?.message ?? error}). A \`git commit\` tries again.`]
  } finally {
    if (after !== undefined) await discard($, after.staged)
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
    return places.map((place, index) => ({ ...place, record: { ...start, ...states[index].value.state } }))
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
      for (const text of await settle($, { id, at: record.at }, settings, checkout, record, isPast)) await tell($, null, text)
    }
  }
}
