// The commit rule: `git commit` waits until the tests have run after the last write that needs them.
import { relative, resolve } from 'node:path'
import { checkoutsOf, holderOf, realPath } from './project.mjs'

const escaped = (text) => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')

/** `*` stands for any text without a slash, `**` for any folders. Unlike path.matchesGlob, both match hidden names. */
function matchesPattern(path, pattern) {
  const parts = pattern.split(/(\*\*\/|\*\*|\*)/)
  const wild = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*' }
  return new RegExp(`^${parts.map((part) => wild[part] ?? escaped(part)).join('')}$`).test(path)
}

function needsTests(path, { files, exclusions }) {
  const matches = (patterns) => patterns.some((pattern) => matchesPattern(path, pattern))
  return !matches(files) || matches(exclusions)
}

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
export async function commitRefusal(command, history, project, { testCommand, noTestsNeeded }) {
  if (!isGitCommit(command)) return null
  const paths = untestedWrites(await history(), testCommand)
  const checkouts = checkoutsOf(project)
  const untested = paths?.find((path) => {
    const file = realPath(resolve(project, path))
    const checkout = holderOf(file, checkouts)
    return checkout !== undefined && needsTests(relative(checkout, file).replaceAll('\\', '/'), noTestsNeeded)
  })
  if (paths !== null && untested === undefined) return null
  const since = untested === undefined ? 'in this session' : `after the last write to ${untested}`
  return `Run the tests (${testCommand}) ${since} before committing.`
}
