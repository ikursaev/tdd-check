// The rules for a command that holds a `git commit` (commitCheck in tdd.config.json). With `gitHook`, git runs
// commit-check.mjs, which checks the rest: here the hook must only not be skipped. Without it, or where git is too old
// for it, this file reads the command: `session` wants a test run after the last write that needs one, and with
// judgeInBackground the commit waits for the verdicts, and until the refused writes are undone or corrected. The latter
// also holds for a worktree whose copy of the hook is from before 4.1 and leaves the verdicts out.
import { existsSync, readFileSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { commits, escaped, isSkipped } from '../hooks/config.js'
import { checkoutsOf, hasGitHook, holderOf, ownCommitCheck, realPath } from './project.mjs'
import { shellText } from './shell-text.mjs'
import { heldBack, verdictsIn } from './verdicts.mjs'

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

// Also `git -C <folder> commit`. Reading the settings of hooks is no way around them, changing them is.
const SKIPS_HOOKS =
  /\bgit\b[^;&|\n]*\bcommit\b[^;&|\n]*\s(?:--no-verify|-[a-zA-Z]*n[a-zA-Z]*)(?=\s|$)|(?:core\.hookspath|\bgit\b[^;&|\n]*\shook\.[\w-]+\.\w+)(?:=|[ \t]+[^\s;&|<>)\d])|--(?:unset(?:-all)?|remove-section|rename-section)[ \t]+(?:core\.hookspath|hook\.)/i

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

/** Whether the commit check of a checkout uses a file. One with a copy from before 5.0 runs that. */
function hookUses(checkout, name) {
  const check = ownCommitCheck(checkout)
  return !existsSync(check) || readFileSync(check, 'utf8').includes(name)
}

/** The checkouts the command commits in, or null when its text doesn't tell. */
const commitCheckouts = (command, checkouts, cwd) =>
  commitFolders(command, cwd)?.map((folder) => holderOf(realPath(folder), checkouts)).filter((checkout) => checkout !== undefined) ?? null

/** Whether a git hook holds the commit of a file that the same command wrote. One from before 4.2 doesn't. */
export function hookKnowsWrites(command, project, config, { cwd }) {
  const checkouts = checkoutsOf(project)
  const held = commitCheckouts(command, checkouts, cwd) ?? checkouts
  return config.commitCheck.gitHook && hasGitHook(project) && held.every((checkout) => hookUses(checkout, 'compared.mjs'))
}

/** Why the verdicts on earlier writes hold a commit back, or null. `isAsked` picks the checkouts that count. */
async function verdictRefusal(command, project, { cwd, session }, isAsked) {
  const checkouts = checkoutsOf(project)
  // Where the command may commit anywhere, the session answers for its own writes, those of its agents included.
  const held = commitCheckouts(command, checkouts, cwd)
  const { refused, unjudged } = await verdictsIn((held ?? checkouts).filter(isAsked), (record) => held !== null || record.session === session)
  return heldBack({ refused, unjudged }, ' in a call of their own')
}

/**
 * Why a command must wait, or null when it commits nothing or may commit. `config` holds the project's settings, and
 * `history` resolves to the session's commands and writes, oldest first. A write outside the project needs no tests.
 * `call` tells where the command runs: { cwd, session }.
 */
export async function commitRefusal(command, history, project, config, call) {
  const { commitCheck } = config
  const text = shellText(command)
  if (commitCheck.gitHook && SKIPS_HOOKS.test(text)) {
    return 'Commit without --no-verify, -n or a change to the settings of git hooks: one of them checks the commit.'
  }
  if (!commits(text)) return null
  const isHooked = commitCheck.gitHook && hasGitHook(project)
  if (commitCheck.session && !isHooked && isGitCommit(text)) {
    const untested = await sessionRefusal(history, project, config)
    if (untested !== null) return untested
  }
  if (!config.judgeInBackground) return null
  return verdictRefusal(command, project, call, (checkout) => !isHooked || !hookUses(checkout, 'verdicts.mjs'))
}
