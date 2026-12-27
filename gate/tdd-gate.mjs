#!/usr/bin/env node
// PreToolUse hook (Bash, Write, Edit, NotebookEdit): the TDD gate of a Claude Code session.
//
// A write to a guarded file needs the marker that the mod (../hooks/register.js) leaves for each call it passed.
// No marker means the mod didn't run, and the write is refused. Shell commands are held to commit.mjs, and to
// tdd-rules.mjs where the mod doesn't compare what they write. It starts no model. The entries in ../hooks/hooks.json
// turn any failure of this script into a refusal.
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { placesIn } from '../hooks/compare.js'
import { CONFIG, ConfigError, isChecked } from '../hooks/config.js'
import { leavesJobs, shellText } from '../hooks/shell-text.js'
import { commitRefusal } from './commit.mjs'
import { isCompared } from './compared.mjs'
import { checkoutsOf, hasOwnGate, holderOf, readConfig, realPath } from './project.mjs'
import { forbiddenCommands } from './tdd-rules.mjs'

const NOT_LOADED =
  'the tdd-check mod did not run for this write, so nothing checked it. Changing the write does not help. Stop and ' +
  'ask the user to run /reload-plugins or to start the session again, in a folder that Claude Code trusts.'
const NOTEBOOK =
  'an edit of a notebook is judged only after it ran, and `judgeInBackground` is false here. Stop and ask the user to ' +
  'make the edit, or to add the notebook to skip.files in tdd.config.json.'
const LEADING_CD =
  /^[ \t]*cd[ \t]+(?:--[ \t]+)?(?:([/][A-Za-z0-9_./-]*)|'([/][^'\r\n]*)'|"([/][^"$`\\\r\n]*)")[ \t]+&&(?!&)/
const DAY = 24 * 60 * 60 * 1000

const payload = JSON.parse(readFileSync(0, 'utf8'))
const project = process.env.CLAUDE_PROJECT_DIR || payload.cwd

/** Removes markers whose write something else stopped after the mod passed it. */
function dropOldMarkers(folder) {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name)
    // Another call may have used up the marker meanwhile.
    const { mtimeMs } = statSync(path, { throwIfNoEntry: false }) ?? { mtimeMs: Infinity }
    if (Date.now() - mtimeMs > DAY) rmSync(path, { force: true })
  }
}

function writeRefusal(path) {
  const file = realPath(path)
  const checkouts = checkoutsOf(project)
  const checkout = holderOf(file, checkouts)
  // Its settings can always be written: the way to correct wrong ones.
  if (checkout === undefined || file === join(checkout, CONFIG)) return null
  const config = readConfig(checkout, checkouts)
  if (!isChecked(relative(checkout, file).replaceAll('\\', '/'), config)) return null
  const id = payload.tool_use_id
  if (payload.tool_name === 'NotebookEdit' && !config.judgeInBackground) return NOTEBOOK
  if (payload.tool_name === 'NotebookEdit' && isCompared(checkout, id)) return null
  if (!/^[A-Za-z0-9_-]+$/.test(id ?? '')) return NOT_LOADED
  const marker = join(checkout, '.tdd/passed', id)
  if (!existsSync(marker) || readFileSync(marker, 'utf8') !== `${path}\n`) return NOT_LOADED
  rmSync(marker)
  dropOldMarkers(dirname(marker))
  return null
}

/** The folder of a literal `cd /absolute/path &&` that opens the command. Anything less plain gives undefined. */
function leadingFolder(command) {
  const [, bare, single, double] = LEADING_CD.exec(command) ?? []
  const folder = bare ?? single ?? double
  return folder?.split('/').includes('..') ? undefined : folder
}

/** Whether the command runs outside every checkout and names none. */
function runsElsewhere(command, checkouts) {
  const folder = leadingFolder(command)
  return folder !== undefined && placesIn(command, realPath(folder), checkouts).length === 0
}

/** The reason of a check that refuses the call, null when it passes. A wrong config refuses it too. */
function reasonOf(check) {
  try {
    return check()
  } catch (error) {
    if (error instanceof ConfigError) return error.message
    throw error
  }
}

/**
 * Whether the mod tells what this call writes to the checkout (../hooks/compare.js), so that its text doesn't matter.
 * Not so for what goes on after the call.
 */
const isCovered = (command, config, checkout) =>
  config.judgeInBackground &&
  isCompared(checkout, payload.tool_use_id) &&
  !payload.tool_input.run_in_background &&
  !leavesJobs(shellText(command))

function brokenRule(command) {
  const checkouts = checkoutsOf(project)
  if (runsElsewhere(command, checkouts)) return commitRefusal(command, project)
  const named = placesIn(command, realPath(payload.cwd ?? project), checkouts)
  for (const checkout of named.length > 0 ? named : [project]) {
    const config = readConfig(checkout, checkouts)
    const broken = forbiddenCommands(config).find(({ match }) => match.test(command))
    if (broken !== undefined && !isCovered(command, config, checkout)) return broken.reason
  }
  return commitRefusal(command, project)
}

function commandRefusal(command) {
  if (typeof command !== 'string') throw new Error('tdd-gate: the Bash call has no command')
  return reasonOf(() => brokenRule(command))
}

const { command, file_path, notebook_path } = payload.tool_input

function refusalOf() {
  if (payload.tool_name === 'Bash') return commandRefusal(command)
  return hasOwnGate(project) ? null : reasonOf(() => writeRefusal(resolve(payload.cwd ?? project, file_path ?? notebook_path)))
}

const reason = refusalOf()
if (reason !== null) {
  const decision = { permissionDecision: 'deny', permissionDecisionReason: `TDD check: ${reason}` }
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...decision } }))
}
