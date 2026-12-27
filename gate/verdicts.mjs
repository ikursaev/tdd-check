// What the background check still holds against a checkout: the records of ../hooks/records.js in its .tdd folder.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { JUDGE_LIFE, REFUSED_TEXTS } from '../hooks/records.js'
import { LIST_HEAD, isKept } from '../hooks/refused-texts.js'
import { isComparing } from './compared.mjs'

// Less than the hooks' own time in ../hooks/hooks.json.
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
 * The refused writes in the checkouts, once no judge is at work on them any more or the time is up. `concerns` picks the
 * records by their agent and session.
 */
export async function refusalsOf(checkouts, concerns) {
  // One that never ran doesn't count.
  const hasRun = (checkout) => ({ file, before }) => textOf(join(checkout, file)) !== before
  await settled(checkouts, () => checkouts.flatMap((checkout) => pendingIn(checkout).filter(hasRun(checkout))).filter(concerns))
  return checkouts.flatMap(refusedIn).filter(concerns)
}

/** The files that have a refused text which nobody has decided to keep, as { file, reason }. `files` are [path, blob]. */
function refusedTexts(checkout, files, config) {
  const git = (...args) => spawnSync('git', ['-C', checkout, ...args], { encoding: 'utf8', maxBuffer: 2 ** 30 }).stdout
  const folder = join(git('rev-parse', '--path-format=absolute', '--git-common-dir').replace(/\n$/, ''), REFUSED_TEXTS)
  const found = files.flatMap(([file, blob]) => {
    const text = textOf(join(folder, `${blob}.json`))
    return text === null ? [] : [{ file, blob, reason: JSON.parse(text).reason }]
  })
  if (found.length === 0) return []
  const head = git(...LIST_HEAD)
  return found.filter(({ blob }) => !isKept(head, blob, config))
}

/**
 * The refused writes that a commit in the checkout holds and those without a verdict, as { refused, unjudged }. `files`
 * are the checked ones it changes, as [path, blob], and `read` gives the text of a blob. The disk isn't asked, and no
 * record is removed: pre-commit puts unstaged changes away meanwhile.
 */
export async function verdictsOf(checkout, files, read, config) {
  const blobs = new Map(files)
  const holds = (file, before) => blobs.has(file) && read(blobs.get(file)) !== before
  const isIn = ({ file, before, blob }) => holds(file, before) || files.some(([, staged]) => staged === blob)
  const unjudged = await settled([checkout], () => pendingIn(checkout).filter(isIn))
  const written = refusalsIn(checkout).filter(([file, entries]) => holds(file, entries[0].before))
  const refused = written.flatMap(([file, entries]) => entries.map((entry) => ({ ...entry, file })))
  const others = refusedTexts(checkout, files, config).filter(({ file }) => !refused.some((one) => one.file === file))
  return { refused: [...refused, ...others], unjudged }
}

export const listed = (writes) => writes.map(({ file, reason }) => `- ${file}: ${reason}`).join('\n')

/** Why these writes hold a commit back, or null. */
export function heldBack({ refused, unjudged }) {
  const parts = []
  if (refused.length > 0) parts.push(`undo or correct these refused writes, stage that with git add, then commit:\n${listed(refused)}`)
  if (unjudged.length > 0) {
    const files = unjudged.map(({ file, failed }) => ({ file, reason: failed ?? 'still being judged' }))
    parts.push(
      'these writes have no verdict yet. A command of Claude Code that names `git commit` has them judged: commit ' +
        `again that way; if that fails too, stop and report it:\n${listed(files)}`,
    )
  }
  return parts.length > 0 ? parts.join('\n') : null
}
