// EXPERIMENT (compareShellWrites): finds what a shell command wrote by comparing the checked folders before and after
// it, and has that judged like any other write. The text of the command decides only which checkouts are compared.
//
//   compare/          a private index and object store per checkout: a state of the folders is a git tree
//   compared/<id>     tells the gate that this call is compared, so that it leaves out the text rules
//   running/<id>.json { at, tree }: for the git hook, when the command itself commits
//   written/<file>    when the mod last let a write of that file run: the change is not the command's
import { runAndJudge } from './background.js'
import { checkoutsOf } from './checkout.js'
import { isChecked } from './config.js'

// Prints "<tree> <HEAD> <stash> <whether a merge or the like is under way>" per checkout, in any order, after its number.
const NOTE = `
id=$1; folders=$2; shift 2; number=0
for root; do
  (
    cd "$root" || exit
    own=$root/.tdd/compare; mkdir -p "$own/objects"
    [ -e "$root/.tdd/.gitignore" ] || echo '*' > "$root/.tdd/.gitignore"
    common=$(git rev-parse --path-format=absolute --git-common-dir); dir=$(git rev-parse --absolute-git-dir)
    cp "$own/index" "$own/index.$id" 2>/dev/null || cp "$dir/index" "$own/index.$id" 2>/dev/null
    export GIT_INDEX_FILE=$own/index.$id GIT_OBJECT_DIRECTORY=$own/objects GIT_ALTERNATE_OBJECT_DIRECTORIES=$common/objects
    set --; for folder in $folders; do [ -e "$folder" ] && set -- "$@" "$folder"; done
    [ $# = 0 ] || git -c core.safecrlf=false add -A -- "$@" 2>/dev/null
    tree=$(git write-tree); mv -f "$own/index.$id" "$own/index"
    head=$(git rev-parse -q --verify HEAD); stash=$(git rev-parse -q --verify refs/stash); busy=0
    for name in MERGE_HEAD CHERRY_PICK_HEAD REVERT_HEAD rebase-merge rebase-apply; do [ ! -e "$dir/$name" ] || busy=1; done
    echo "$number \${tree:--} \${head:--} \${stash:--} $busy"
  ) &
  number=$((number + 1))
done
wait`

// Prints what the command left: the changed files, then the blobs that were there before, then those of HEAD and the stash.
const CHANGES = `
cd "$1" || exit; own=$1/.tdd/compare
export GIT_OBJECT_DIRECTORY=$own/objects GIT_ALTERNATE_OBJECT_DIRECTORIES=$(git rev-parse --path-format=absolute --git-common-dir)/objects
changed=$(git diff-tree -r --no-renames --diff-filter=d --raw --no-abbrev "$2" "$3" -- $6)
[ -n "$changed" ] || exit 0
echo "$changed" | cut -f1 | cut -d' ' -f4 | sort -u > "$own/new.$$"
echo "$changed"; echo ===
git ls-tree -r "$2" -- $6 | cut -d' ' -f3 | cut -f1 | grep -Fxf "$own/new.$$"; echo ===
for commit in "$4" "$5"; do [ "$commit" = - ] || git ls-tree -r "$commit" -- $6 | grep -Ff "$own/new.$$"; done
rm -f "$own/new.$$"`

const SHOW = `cd "$1" || exit
GIT_OBJECT_DIRECTORY=$1/.tdd/compare/objects GIT_ALTERNATE_OBJECT_DIRECTORIES=$(git rev-parse --path-format=absolute --git-common-dir)/objects git cat-file blob "$2"`

const NONE = /^0+$/

async function sh($, script, args) {
  const { exitCode, stdout, stderr } = await $.process.run(['sh', '-c', script, 'tdd-check', ...args])
  if (exitCode !== 0) throw new Error(`the comparison failed: ${stderr.trim().slice(-300)}`)
  return stdout
}

/** The checkouts that the command is compared in: the one it starts in and those whose path it names. */
async function placesOf($, command) {
  const checkouts = await checkoutsOf($)
  const cwd = await $.session.cwd()
  const holder = checkouts.filter((root) => `${cwd}/`.startsWith(`${root}/`)).sort((a, b) => b.length - a.length)[0]
  const isNamed = (root) => {
    const inMain = root.startsWith(`${checkouts[0]}/`) ? root.slice(checkouts[0].length + 1) : root
    const at = command.indexOf(inMain)
    return at !== -1 && !/[\w.-]/.test(command[at + inMain.length] ?? ' ')
  }
  return checkouts.filter((root) => root === holder || isNamed(root))
}

async function note($, id, folders, places) {
  const out = await sh($, NOTE, [id, folders.join(' '), ...places])
  const states = new Map()
  for (const line of out.trim().split('\n').filter((text) => text !== '')) {
    const [number, tree, head, stash, busy] = line.split(' ')
    states.set(places[Number(number)], { tree, head, stash, isBusy: busy === '1' })
  }
  if (places.some((root) => !states.has(root) || states.get(root).tree === '-')) throw new Error('the state of a checkout could not be noted')
  return states
}

/** The files that hold a text nobody has seen before the command, as { file, old, now } with git's blob names. */
async function changesIn($, root, before, after, settings) {
  if (before.tree === after.tree || (after.isBusy && !before.isBusy)) return []
  const out = await sh($, CHANGES, [root, before.tree, after.tree, after.head, before.stash, settings.folders.join(' ')])
  const [changed = '', there = '', committed = ''] = out.split('===\n')
  const seen = new Set(there.split('\n'))
  const known = new Set(committed.split('\n').map((line) => line.replace(/^\S+ \S+ /, '')))
  return changed
    .split('\n')
    .filter((line) => line !== '')
    .map((line) => {
      const [fields, file] = line.split('\t')
      const [, , old, now] = fields.split(' ')
      return { file, old, now }
    })
    .filter(({ file, now }) => isChecked(file, settings) && !seen.has(now) && !known.has(`${now}\t${file}`))
}

/** Notes that the mod let a write of the file run. */
export async function noteWrite($, checkout, file) {
  await $.fs.write(`${checkout}/.tdd/written/${file}`, String(await $.clock.now()))
}

async function wroteSince($, checkout, file, at) {
  const path = `${checkout}/.tdd/written/${file}`
  return (await $.fs.exists(path)) && Number(await $.fs.read(path)) >= at
}

/** Runs the command and has judged what it wrote. `needsModel` is that of a write. Returns the command's answer. */
export async function runCompared($, e, settings, needsModel, run) {
  const id = e.tool_use_id
  const places = await placesOf($, e.command)
  const before = await note($, id, settings.folders, places)
  const at = await $.clock.now()
  const [root] = await checkoutsOf($)
  for (const place of places) await $.fs.write(`${place}/.tdd/running/${id}.json`, JSON.stringify({ at, tree: before.get(place).tree }))
  await $.fs.write(`${root}/.tdd/compared/${id}`, '')
  let answer
  try {
    answer = await run()
  } finally {
    for (const place of places) await $.fs.remove(`${place}/.tdd/running/${id}.json`)
  }
  const after = await note($, id, settings.folders, places)
  const written = []
  for (const checkout of places) {
    for (const { file, old, now } of await changesIn($, checkout, before.get(checkout), after.get(checkout), settings)) {
      if (await wroteSince($, checkout, file, at)) continue
      const texts = { before: NONE.test(old) ? null : await sh($, SHOW, [checkout, old]), after: await sh($, SHOW, [checkout, now]) }
      const call = { tool_use_id: `${id}-${written.length}`, agentId: e.agentId, file_path: `${checkout}/${file}` }
      await runAndJudge($, call, { checkout, settings }, texts, needsModel(call.file_path), async () => null)
      written.push(file)
    }
  }
  if (written.length === 0) return answer
  const text = `TDD check: this command wrote ${written.join(', ')}. Each is judged like an Edit.`
  return { ...answer, context: [...(answer.context ?? []), text] }
}
