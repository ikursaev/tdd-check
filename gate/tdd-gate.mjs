#!/usr/bin/env node
// PreToolUse hook (Bash, Monitor, Write, Edit, NotebookEdit): the TDD gate of a Claude Code session.
//
// A write to a guarded file needs the marker that the mod (../hooks/register.js) leaves for each call it passed.
// No marker means the mod didn't run, and the write is refused. Shell commands are held to commit.mjs, and to
// tdd-rules.mjs where the mod doesn't compare what they write. It starts no model. The entries in ../hooks/hooks.json
// turn any failure of this script into a refusal.
import { readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { placesIn } from '../hooks/compare.js'
import { CONFIG, ConfigError, commits, isChecked } from '../hooks/config.js'
import { leavesJobs, shellText } from '../hooks/shell-text.js'
import { commitRefusal } from './commit.mjs'
import { isCompared } from './compared.mjs'
import { checkoutsOf, hasOwnGate, holderOf, readConfig, realPath, textOf } from './project.mjs'
import { forbiddenCommands, WRITES_SETTINGS } from './tdd-rules.mjs'

const NOT_LOADED =
  'the tdd-check mod did not run for this write, so nothing checked it. Changing the write does not help. Stop and ' +
  'ask the user to run /reload-plugins or to start the session again, in a folder that Claude Code trusts.'
const NOTEBOOK =
  'an edit of a notebook is judged only after it ran, and `judgeInBackground` is false here. Stop and ask the user to ' +
  'make the edit, or to add the notebook to skip.files in tdd.config.json.'
const SETTINGS = `this changes ${CONFIG}, the settings of the TDD check. Without your approval it stays as it is.`
const LEADING_CD =
  /^[ \t]*cd[ \t]+(?:--[ \t]+)?(?:([/][A-Za-z0-9_./-]*)|'([/][^'\r\n]*)'|"([/][^"$`\\\r\n]*)")[ \t]+&&(?!&)/
// While the settings are wrong, any folder may be a checked one.
const ANY_FOLDER = { folders: ['[\\w-]+'] }
const DAY = 24 * 60 * 60 * 1000

const payload = JSON.parse(readFileSync(0, 'utf8'))
const project = process.env.CLAUDE_PROJECT_DIR || payload.cwd
const cwd = payload.cwd ?? project

const decision = (permissionDecision, reason) => ({ permissionDecision, permissionDecisionReason: `TDD check: ${reason}` })
const denied = (reason) => decision('deny', reason)

/** Removes markers whose write something else stopped after the mod passed it. */
function dropOldMarkers(folder) {
  for (const name of readdirSync(folder)) {
    const path = join(folder, name)
    // Another call may have used up the marker meanwhile.
    const { mtimeMs } = statSync(path, { throwIfNoEntry: false }) ?? { mtimeMs: Infinity }
    if (Date.now() - mtimeMs > DAY) rmSync(path, { force: true })
  }
}

/** Whether the mod passed this write of the file. Uses up its marker. */
function takeMarker(checkout, path) {
  const id = payload.tool_use_id
  if (!/^[\w-]+$/.test(id ?? '')) return false
  const marker = join(checkout, '.tdd/passed', id)
  if (textOf(marker) !== `${path}\n`) return false
  rmSync(marker)
  dropOldMarkers(dirname(marker))
  return true
}

/** The user's say on a change of the settings of these checkouts, or null: wrong ones may be corrected without it. */
async function askFor(changed, checkouts) {
  for (const checkout of changed) {
    try {
      await readConfig(checkout, checkouts)
      return decision('ask', SETTINGS)
    } catch (error) {
      if (!(error instanceof ConfigError)) throw error
    }
  }
  return null
}

async function onWrite(path) {
  const file = realPath(path)
  const checkouts = checkoutsOf(project)
  const checkout = holderOf(file, checkouts)
  if (checkout === undefined) return null
  const name = relative(checkout, file).replaceAll('\\', '/')
  // Some file systems ignore case.
  if (name.toLowerCase() === CONFIG) return askFor([checkout], checkouts)
  const config = await readConfig(checkout, checkouts)
  if (!isChecked(name, config)) return null
  if (payload.tool_name === 'NotebookEdit') {
    if (!config.judgeInBackground) return denied(NOTEBOOK)
    if (isCompared(checkout, payload.tool_use_id)) return null
  }
  return takeMarker(checkout, path) ? null : denied(NOT_LOADED)
}

/** The folder of a literal `cd /absolute/path &&` that opens the command. Anything less plain gives undefined. */
function leadingFolder(command) {
  const [, bare, single, double] = LEADING_CD.exec(command) ?? []
  const folder = bare ?? single ?? double
  return folder?.split('/').includes('..') ? undefined : folder
}

/** The checkouts whose settings a command is held to: none when it runs outside every checkout and names none. */
function placesOf(command, checkouts) {
  const folder = leadingFolder(command)
  if (folder !== undefined && placesIn(command, realPath(folder), checkouts).length === 0) return []
  const named = placesIn(command, realPath(cwd), checkouts)
  return named.length > 0 ? named : [project]
}

/**
 * Whether the mod tells what this call writes to the checkout (../hooks/compare.js), so that its text doesn't matter.
 * Not so for what goes on after the call.
 */
const isCovered = (command, config, checkout) =>
  config.judgeInBackground &&
  isCompared(checkout, payload.tool_use_id) &&
  payload.tool_name === 'Bash' &&
  !payload.tool_input.run_in_background &&
  !leavesJobs(shellText(command))

const ruleAgainst = (command, config) => forbiddenCommands(config).find(({ match }) => match.test(command))

/** The settings that hold for the command in a checkout. Wrong ones stop only what may be a write or a commit. */
async function settingsFor(command, checkout, checkouts) {
  try {
    return await readConfig(checkout, checkouts)
  } catch (error) {
    if (error instanceof ConfigError && !commits(command) && ruleAgainst(command, ANY_FOLDER) === undefined) return null
    throw error
  }
}

/** The reason of the first rule that the command breaks, or null. */
async function brokenRule(command, places, checkouts) {
  for (const checkout of places) {
    const config = await settingsFor(command, checkout, checkouts)
    const broken = config === null ? undefined : ruleAgainst(command, config)
    if (broken !== undefined && !isCovered(command, config, checkout)) return broken.reason
  }
  return commitRefusal(command, project)
}

async function onCommand({ command, ws }) {
  // A Monitor may listen to a socket instead.
  if (command === undefined && ws !== undefined) return null
  if (typeof command !== 'string') throw new Error('tdd-gate: the call has no command')
  const checkouts = checkoutsOf(project)
  const places = placesOf(command, checkouts)
  const reason = await brokenRule(command, places, checkouts)
  if (reason !== null) return denied(reason)
  return WRITES_SETTINGS.test(command) ? askFor(places, checkouts) : null
}

/** What to tell Claude Code about the call, or null to let it run. Wrong settings refuse it. */
async function decide({ tool_name, tool_input }) {
  try {
    if (['Bash', 'Monitor'].includes(tool_name)) return await onCommand(tool_input)
    return hasOwnGate(project) ? null : await onWrite(resolve(cwd, tool_input.file_path ?? tool_input.notebook_path))
  } catch (error) {
    if (error instanceof ConfigError) return denied(error.message)
    throw error
  }
}

const decided = await decide(payload)
if (decided !== null) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...decided } }))
