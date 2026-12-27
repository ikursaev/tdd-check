// What the background check keeps in <checkout>/.tdd, for the gate and for later sessions (gate/verdicts.mjs reads it):
//
//   pending/<call id>.json       a write that ran and has no verdict yet, with the question for the model
//   refused/<source file>.json   { entries }: the refused writes of that file that nobody undid or corrected yet
//
// An entry is { id, at, before, reason, agent, session }. `before` is the last text of the file that no refusal
// touches, null when there was no file. `agent` is null for the main conversation.
//
// And in the git folder that all worktrees share, where neither `git clean` nor a stash changes it:
//
//   tdd-check/refused/<blob>.json   { before, reason }: a refused text, by git's name for it (refused-texts.js)

export const REFUSED_TEXTS = 'tdd-check/refused'

/** Longer than a judge can take, both attempts included. A pending write that is older has nobody judging it. */
export const JUDGE_LIFE = 130_000

export const pendingPath = (checkout, id) => `${checkout}/.tdd/pending/${id}.json`
const refusedPath = (checkout, file) => `${checkout}/.tdd/refused/${file}.json`

/** In one step, so that the gate never reads half a file. */
export async function save($, path, data) {
  await $.fs.write(`${path}.part`, JSON.stringify(data))
  await $.fs.rename(`${path}.part`, path)
}

/** The entries of a file, oldest first. */
export async function refusalsOf($, checkout, file) {
  const path = refusedPath(checkout, file)
  return (await $.fs.exists(path)) ? JSON.parse(await $.fs.read(path)).entries : []
}

/** What the entries of a file hold back, as { before, reason }, or null without any. */
export const heldBy = (entries) => (entries.length > 0 ? { before: entries[0].before, reason: entries.at(-1).reason } : null)

let turn = Promise.resolve()

/**
 * Takes the entries with these ids off the file and adds `entry`, unless it is null. One change at a time. Resolves to
 * the entries that are left.
 */
export function changeRefusals($, checkout, file, ids, entry) {
  const change = async () => {
    const entries = await refusalsOf($, checkout, file)
    const kept = entries.filter(({ id }) => !ids.includes(id))
    if (entry !== null) kept.push(entry)
    kept.sort((a, b) => a.at - b.at)
    const path = refusedPath(checkout, file)
    if (kept.length > 0) await save($, path, { entries: kept })
    else if (entries.length > 0) await $.fs.remove(path)
    return kept
  }
  const changed = turn.then(change)
  turn = changed.catch(() => {})
  return changed
}
