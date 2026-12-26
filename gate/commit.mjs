// The commit rule: `git commit` waits until the tests have run after the last write that needs them.
// tdd.config.json at the top of the project sets the test command and the files that need no tests.
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { checkoutsOf, holderOf, realPath } from './project.mjs'

const CONFIG = 'tdd.config.json'
const DEFAULTS = {
  testCommand: 'pytest',
  noTestsNeeded: { files: ['**/*.md'], exclusions: ['**/src/**', '**/tests/**'] },
}

const isTexts = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string' && item.trim() !== '')

/** Throws on a key it doesn't know, so that a misspelt one never goes unnoticed. */
function onlyKeys(value, keys, where) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${where} must be an object`)
  const unknown = Object.keys(value).find((key) => !keys.includes(key))
  if (unknown !== undefined) throw new Error(`${where} has an unknown key "${unknown}" (known: ${keys.join(', ')})`)
}

/** The project's settings. A key that is left out keeps its default. */
function readConfig(project) {
  const path = join(project, CONFIG)
  if (!existsSync(path)) return DEFAULTS
  const given = JSON.parse(readFileSync(path, 'utf8'))
  onlyKeys(given, Object.keys(DEFAULTS), CONFIG)
  if (given.noTestsNeeded !== undefined) onlyKeys(given.noTestsNeeded, Object.keys(DEFAULTS.noTestsNeeded), 'noTestsNeeded')
  const config = { ...DEFAULTS, ...given, noTestsNeeded: { ...DEFAULTS.noTestsNeeded, ...given.noTestsNeeded } }
  if (!isTexts([config.testCommand])) throw new Error('testCommand must be a text')
  for (const [key, value] of Object.entries(config.noTestsNeeded)) {
    if (!isTexts(value)) throw new Error(`noTestsNeeded.${key} must be a list of patterns`)
  }
  return config
}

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
 * Why a commit in `project` must wait, or null. `history` resolves to the session's commands and writes, oldest
 * first. A write outside the project needs no tests here.
 */
export async function commitRefusal(command, history, project) {
  if (!isGitCommit(command)) return null
  let config
  try {
    config = readConfig(project)
  } catch (error) {
    return `${CONFIG} can't be used: ${error.message}. Correct it before committing.`
  }
  const { testCommand, noTestsNeeded } = config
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
