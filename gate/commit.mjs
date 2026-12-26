// The rules for a command that holds a `git commit` (commitCheck in tdd.config.json). `gitHook`: the git hook
// (commit-check.mjs) must be there and must not be skipped. It checks the rest, so nothing else is asked of Claude,
// except in a worktree whose copy of the hook is from before 4.1 and leaves the verdicts out.
// Without it, this file reads the command: `session` wants a test run after the last write that needs one, and with
// judgeInBackground the commit waits for the verdicts, and until the refused writes are undone or corrected.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { commits, escaped, isSkipped } from '../hooks/config.js'
import { checkoutsOf, holderOf, realPath } from './project.mjs'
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

// Also `git -C <folder> commit`. Reading core.hooksPath is no way around the hook, setting it is.
const SKIPS_HOOKS =
  /\bgit\b[^;&|\n]*\bcommit\b[^;&|\n]*\s(?:--no-verify|-[a-zA-Z]*n[a-zA-Z]*)(?=\s|$)|core\.hookspath(?:=|[ \t]+[^\s;&|<>)\d])|--unset(?:-all)?[ \t]+core\.hookspath/i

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

/** Whether the git hook of a checkout uses a file of the check. Git runs the copy that the checkout holds. */
function hookUses(checkout, name) {
  const check = join(checkout, '.claude/skills/tdd-check/gate/commit-check.mjs')
  return existsSync(check) && readFileSync(check, 'utf8').includes(name)
}

/** The checkouts the command commits in, or null when its text doesn't tell. */
const commitCheckouts = (command, checkouts, cwd) =>
  commitFolders(command, cwd)?.map((folder) => holderOf(realPath(folder), checkouts)).filter((checkout) => checkout !== undefined) ?? null

/** Whether a git hook holds the commit of a file that the same command wrote. One from before 4.2 doesn't. */
export function hookKnowsWrites(command, project, config, { cwd }) {
  const checkouts = checkoutsOf(project)
  const held = commitCheckouts(command, checkouts, cwd) ?? checkouts
  return config.commitCheck.gitHook && held.every((checkout) => hookUses(checkout, 'compared.mjs'))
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
 * `call` tells where Claude's command runs: { cwd, session }. Probity gives none: its agents keep the session rule
 * beside the git hook, their command counts with the text it only quotes, and they are asked for no verdicts.
 */
export async function commitRefusal(command, history, project, config, call) {
  const { commitCheck } = config
  const text = call ? shellText(command) : command
  const refusal = commitCheck.gitHook ? gitHookRefusal(text, project) : null
  if (refusal !== null) return refusal
  const isHooked = commitCheck.gitHook && call !== undefined
  if (commitCheck.session && !isHooked && isGitCommit(text)) {
    const untested = await sessionRefusal(history, project, config)
    if (untested !== null) return untested
  }
  if (!config.judgeInBackground || !call || !commits(text)) return null
  return verdictRefusal(command, project, call, (checkout) => !isHooked || !hookUses(checkout, 'verdicts.mjs'))
}
