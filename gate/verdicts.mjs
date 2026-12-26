// What the background check still holds against a checkout: the records of ../hooks/records.js in its .tdd folder.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { JUDGE_LIFE } from '../hooks/records.js'
import { commandsIn, isComparing } from './compared.mjs'

// Less than the hooks' own time in settings.json (../install.mjs).
const WAIT = 60_000
const STEP = 50

/** The records below a folder, by path. The mod may take one away meanwhile. */
function readAll(folder) {
  if (!existsSync(folder)) return []
  const names = readdirSync(folder, { recursive: true }).filter((name) => name.endsWith('.json'))
  return names.flatMap((name) => {
    try {
      return [[name, JSON.parse(readFileSync(join(folder, name), 'utf8'))]]
    } catch (error) {
      if (error.code === 'ENOENT') return []
      throw error
    }
  })
}

const textOf = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null)

/** Whether git has the file as it is on disk, so that nothing of it is left to commit. */
function isCommitted(checkout, file) {
  if (!existsSync(join(checkout, '.git'))) return false
  const args = ['-C', checkout, 'status', '--porcelain', '--untracked-files=all', '--', `:(literal)${file}`]
  return execFileSync('git', args, { encoding: 'utf8' }) === ''
}

/** The records of writes without a verdict: { file, before, at, failed, agent, session }. */
const pendingIn = (checkout) => readAll(join(checkout, '.tdd/pending')).map(([, record]) => record)

/** The refused writes by file, as [file, entries]. */
const refusalsIn = (checkout) =>
  readAll(join(checkout, '.tdd/refused')).map(([name, { entries }]) => [name.replaceAll('\\', '/').replace(/\.json$/, ''), entries])

/**
 * What `pending` lists once no judge is at work on it any more, and the mod knows what the last commands wrote in the
 * checkouts, or the time is up.
 */
async function settled(checkouts, pending) {
  const isAwaited = ({ at, failed }) => failed === undefined && Date.now() - at < JUDGE_LIFE
  const end = Date.now() + WAIT
  while (Date.now() < end && (checkouts.some(isComparing) || pending().some(isAwaited))) await sleep(STEP)
  return pending()
}

/** Commands that have ended and whose writes nobody could judge, like pending records. */
const leftIn = (checkout) =>
  commandsIn(checkout)
    .filter(({ ended, reason }) => ended !== null || reason !== undefined)
    .map((command) => ({ ...command, agent: null, file: 'files that a shell command wrote', failed: command.reason ?? 'the comparison failed' }))

/** The refused writes. Those of a file that is back to its earlier or its committed text are over and removed. */
function refusedIn(checkout) {
  return refusalsIn(checkout).flatMap(([file, entries]) => {
    if (textOf(join(checkout, file)) !== entries[0].before && !isCommitted(checkout, file)) {
      return entries.map((entry) => ({ ...entry, file, checkout }))
    }
    rmSync(join(checkout, '.tdd/refused', `${file}.json`), { force: true })
    return []
  })
}

/**
 * The refused writes and those without a verdict in the checkouts, as { refused, unjudged }, once no judge is at work
 * on them any more or the time is up. `concerns` picks the records by their agent and session.
 */
export async function verdictsIn(checkouts, concerns) {
  // One that never ran doesn't count.
  const hasRun = (checkout) => ({ file, before }) => textOf(join(checkout, file)) !== before
  const pending = () => checkouts.flatMap((checkout) => pendingIn(checkout).filter(hasRun(checkout))).filter(concerns)
  // In this order: a verdict that comes in between shows up as a refusal.
  const unjudged = await settled(checkouts, pending)
  const left = checkouts.flatMap(leftIn).filter(concerns)
  return { refused: checkouts.flatMap(refusedIn).filter(concerns), unjudged: [...unjudged, ...left] }
}

/**
 * The same for the writes that a commit in the checkout holds. `texts` maps each file it changes to a function that
 * gives its text there. The disk isn't asked, and no record is removed: pre-commit puts unstaged changes away meanwhile.
 */
export async function verdictsOf(checkout, texts) {
  const holds = (file, before) => texts.has(file) && texts.get(file)() !== before
  const unjudged = await settled([checkout], () => pendingIn(checkout).filter(({ file, before }) => holds(file, before)))
  const refused = refusalsIn(checkout).filter(([file, entries]) => holds(file, entries[0].before))
  return { refused: refused.flatMap(([file, entries]) => entries.map((entry) => ({ ...entry, file }))), unjudged }
}

export const listed = (writes) => writes.map(({ file, reason }) => `- ${file}: ${reason}`).join('\n')

/** Why these writes hold a commit back, or null. `how` adds to what must be done with the refused ones. */
export function heldBack({ refused, unjudged }, how = '') {
  const parts = []
  if (refused.length > 0) parts.push(`undo or correct these refused writes${how}, then commit:\n${listed(refused)}`)
  if (unjudged.length > 0) {
    const files = unjudged.map(({ file, failed }) => ({ file, reason: failed ?? 'still being judged' }))
    parts.push(
      'these writes have no verdict yet. A command of Claude Code that names `git commit` has them judged: commit ' +
        `again that way; if that fails too, stop and report it:\n${listed(files)}`,
    )
  }
  return parts.length > 0 ? parts.join('\n') : null
}
