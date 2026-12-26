// The rules for `git commit` (commitCheck in tdd.config.json). `session`: it waits until the tests have run after the
// last write that needs them. `gitHook`: the git hook (commit-check.mjs) must be there and must not be skipped. With
// judgeInBackground it also waits for the verdicts on the writes, and until the refused ones are undone or corrected.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { commits, escaped, isSkipped } from '../hooks/config.js'
import { checkoutsOf, holderOf, realPath } from './project.mjs'
import { listed, verdictsIn } from './verdicts.mjs'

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

async function sessionRefusal(history, project, config) {
  const { testCommand } = config.commitCheck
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

// Also `git -C <folder> commit`. A message that quotes the option is refused too.
const SKIPS_HOOKS = /\bgit\b[^;&|\n]*\bcommit\b[^;&|\n]*\s(?:--no-verify|-[a-zA-Z]*n[a-zA-Z]*)(?=\s|$)|core\.hookspath/i

function hasGitHook(project) {
  const args = ['-C', project, 'rev-parse', '--path-format=absolute', '--git-path', 'hooks/pre-commit']
  const hook = execFileSync('git', args, { encoding: 'utf8' }).trim()
  if (!existsSync(hook)) return false
  const text = readFileSync(hook, 'utf8')
  const config = join(project, '.pre-commit-config.yaml')
  const listed = text.includes('pre-commit') && existsSync(config) ? readFileSync(config, 'utf8') : ''
  return `${text}${listed}`.includes('commit-check.mjs')
}

function gitHookRefusal(command, project) {
  if (SKIPS_HOOKS.test(command)) return 'Commit without --no-verify, -n or core.hooksPath: a git hook checks the tests.'
  if (!isGitCommit(command) || hasGitHook(project)) return null
  return 'The git hook that checks the tests is missing. Run `pre-commit install` when the project uses pre-commit, or ask the user to run /tdd-check:setup.'
}

const WORD = `'([^']*)'|"([^"$\`\\\\]*)"|([^\\s'"$\`\\\\;&|()<>*?~]+)(?=[\\s;&|)]|$)`
const literal = (pattern, text) => new RegExp(`${pattern}\\s+(?:${WORD})`).exec(text)?.slice(1).find((word) => word !== undefined)

/** The folders the command commits in, or null when its text doesn't tell. */
function commitFolders(command, cwd) {
  if (/\(\s*(?:cd|pushd)\s|\bpopd\b|\bcd\s+-/.test(command)) return null
  const folders = []
  let current = cwd
  for (const [step] of command.matchAll(/(?<![^\s;&|(])(?:cd|pushd)\s[^;&|\n]*|\bgit\b[^;&|\n]*?\scommit\b/g)) {
    const moves = /^(?:cd|pushd)\s/.test(step)
    const goes = moves || /\s-C\s/.test(step)
    const folder = goes ? literal(moves ? '^\\w+' : '\\s-C', step) : '.'
    if (folder === undefined || /\s--(?:git-dir|work-tree)\b/.test(step)) return null
    if (moves) current = resolve(current, folder)
    else folders.push(resolve(current, folder))
  }
  return folders
}

/** Why the verdicts on earlier writes hold a commit back, or null. */
async function verdictRefusal(command, project, { cwd, session }) {
  const checkouts = checkoutsOf(project)
  const folders = commitFolders(command, cwd)
  // Where the command may commit anywhere, the session answers for its own writes, those of its agents included.
  const held = folders?.map((folder) => holderOf(realPath(folder), checkouts)).filter((checkout) => checkout !== undefined)
  const { refused, unjudged } = await verdictsIn(held ?? checkouts, (record) => held !== undefined || record.session === session)
  const parts = []
  if (refused.length > 0) parts.push(`undo or correct these refused writes in a call of their own, then commit:\n${listed(refused)}`)
  if (unjudged.length > 0) {
    const files = unjudged.map(({ file, failed }) => ({ file, reason: failed ?? 'still being judged' }))
    parts.push(`these writes have no verdict yet. Commit again to have them judged; if that fails too, stop and report it:\n${listed(files)}`)
  }
  return parts.length > 0 ? parts.join('\n') : null
}

/**
 * Why a command must wait, or null when it commits nothing or may commit. `config` holds the project's settings, and
 * `history` resolves to the session's commands and writes, oldest first. A write outside the project needs no tests.
 * `call` tells where the command runs: { cwd, session }. Without it, the verdicts aren't asked for.
 */
export async function commitRefusal(command, history, project, config, call) {
  const { commitCheck } = config
  const refusal = commitCheck.gitHook ? gitHookRefusal(command, project) : null
  if (refusal !== null) return refusal
  if (commitCheck.session && isGitCommit(command)) {
    const untested = await sessionRefusal(history, project, config)
    if (untested !== null) return untested
  }
  return config.judgeInBackground && call && commits(command) ? verdictRefusal(command, project, call) : null
}
