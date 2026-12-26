// The commit rule: `git commit` waits until the tests have run after the last write that needs them.
import { relative, resolve } from 'node:path'
import { escaped, isSkipped } from '../hooks/config.js'
import { checkoutsOf, holderOf, realPath } from './project.mjs'

const isGitCommit = (command) => /\bgit\s+commit\b/.test(command)

function runsTests(command, testCommand) {
  const words = testCommand.trim().split(/\s+/).map(escaped).join('\\s+')
  return !isGitCommit(command) && new RegExp(`(?<!\\w)${words}(?!\\w)`).test(command)
}

/** The paths written after the last test run, or null when the session neither wrote a file nor ran the tests. */
function untestedWrites(history, testCommand) {
  const last = history.findLastIndex((event) => event.kind === 'command' && runsTests(event.command, testCommand))
  const writes = history.slice(last + 1).filter((event) => event.kind === 'write')
  return last === -1 && writes.length === 0 ? null : writes.map((event) => event.path)
}

/**
 * Why a commit in `project` must wait, or null. `config` holds the project's settings, and `history` resolves to
 * the session's commands and writes, oldest first. A write outside the project needs no tests here.
 */
export async function commitRefusal(command, history, project, config) {
  if (!isGitCommit(command)) return null
  const { testCommand } = config
  const paths = untestedWrites(await history(), testCommand)
  const checkouts = checkoutsOf(project)
  const untested = paths?.find((path) => {
    const file = realPath(resolve(project, path))
    const checkout = holderOf(file, checkouts)
    return checkout !== undefined && !isSkipped(relative(checkout, file).replaceAll('\\', '/'), config)
  })
  if (paths !== null && untested === undefined) return null
  const since = untested === undefined ? 'in this session' : `after the last write to ${untested}`
  return `Run the tests (${testCommand}) ${since} before committing.`
}
