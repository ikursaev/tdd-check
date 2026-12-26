// What the background check still holds against a checkout: the records of ../hooks/records.js in its .tdd folder.
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { JUDGE_LIFE } from '../hooks/records.js'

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

/** The writes without a verdict, as { file, before, at, failed, agent, session }. One that never ran doesn't count. */
const pendingIn = (checkout) =>
  readAll(join(checkout, '.tdd/pending'))
    .map(([, record]) => record)
    .filter(({ file, before }) => textOf(join(checkout, file)) !== before)

/** The refused writes. Those of a file that is back to its earlier or its committed text are over and removed. */
function refusedIn(checkout) {
  const folder = join(checkout, '.tdd/refused')
  return readAll(folder).flatMap(([name, { entries }]) => {
    const file = name.replaceAll('\\', '/').replace(/\.json$/, '')
    if (textOf(join(checkout, file)) !== entries[0].before && !isCommitted(checkout, file)) {
      return entries.map((entry) => ({ ...entry, file, checkout }))
    }
    rmSync(join(folder, name), { force: true })
    return []
  })
}

/**
 * The refused writes and those without a verdict in the checkouts, as { refused, unjudged }, once no judge is at work
 * on them any more or the time is up. `concerns` picks the records by their agent and session.
 */
export async function verdictsIn(checkouts, concerns) {
  const isAwaited = ({ at, failed }) => failed === undefined && Date.now() - at < JUDGE_LIFE
  const pending = () => checkouts.flatMap(pendingIn).filter(concerns)
  const end = Date.now() + WAIT
  while (Date.now() < end && pending().some(isAwaited)) await sleep(STEP)
  // In this order: a verdict that comes in between shows up as a refusal.
  const unjudged = pending()
  return { refused: checkouts.flatMap(refusedIn).filter(concerns), unjudged }
}

export const listed = (writes) => writes.map(({ file, reason }) => `- ${file}: ${reason}`).join('\n')
