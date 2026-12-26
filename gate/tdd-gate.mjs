#!/usr/bin/env node
// PreToolUse hook (Bash, Write, Edit, NotebookEdit): the TDD gate of a Claude Code session.
//
// A write to a guarded file needs the marker that the mod (../hooks/register.js) leaves for each call it passed.
// No marker means the mod didn't run, and the write is refused. Shell commands are held to commit.mjs, and to
// tdd-rules.mjs where the mod doesn't compare what they write. It starts no model. The entries in ../hooks/hooks.json turn any failure of this script
// into a refusal.
import { createReadStream, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { CONFIG, ConfigError, commits, comparesShellWrites, isChecked } from '../hooks/config.js'
import { commitRefusal, hookKnowsWrites } from './commit.mjs'
import { isCompared } from './compared.mjs'
import { checkoutsOf, hasOwnGate, holderOf, isInside, readConfig, realPath } from './project.mjs'
import { leavesJobs, shellText } from './shell-text.mjs'
import { forbiddenCommands } from './tdd-rules.mjs'

const NOT_LOADED =
  'the tdd-check mod did not run for this write, so nothing checked it. Changing the write does not help. Stop and ' +
  'ask the user to run /reload-plugins or to start the session again, in a folder that Claude Code trusts.'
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
  // The way to correct a wrong config.
  if (file === realPath(join(project, CONFIG))) return null
  const checkout = holderOf(file, checkoutsOf(project))
  if (checkout === undefined) return null
  if (!isChecked(relative(checkout, file).replaceAll('\\', '/'), readConfig(project))) return null
  const id = payload.tool_use_id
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

/** Whether the command runs outside every checkout and doesn't name the project's folder. */
function runsElsewhere(command) {
  const folder = leadingFolder(command)
  if (folder === undefined) return false
  const folders = checkoutsOf(project)
  return !command.includes(basename(folders[0])) && !folders.some((checkout) => isInside(realPath(folder), checkout))
}

/** The transcript of the session, or of the subagent that makes the call. */
function transcriptPath() {
  const session = payload.transcript_path
  if (!payload.agent_id) return session
  const own = join(session.replace(/\.jsonl$/, ''), 'subagents', `agent-${payload.agent_id}.jsonl`)
  return existsSync(own) ? own : session
}

/** The commands and file writes of the transcript, oldest first. */
async function history() {
  const events = []
  for await (const line of createInterface({ input: createReadStream(transcriptPath()), crlfDelay: Infinity })) {
    if (!line.includes('"tool_use"')) continue
    const { content } = JSON.parse(line).message ?? {}
    for (const { type, name, input } of Array.isArray(content) ? content : []) {
      if (type !== 'tool_use') continue
      if (name === 'Bash') events.push({ kind: 'command', command: String(input.command) })
      else if (name === 'Write' || name === 'Edit') events.push({ kind: 'write', path: String(input.file_path) })
    }
  }
  return events
}

/** The reason of a check that refuses the call, null when it passes. A wrong config refuses it too. */
async function reasonOf(check) {
  try {
    return await check()
  } catch (error) {
    if (error instanceof ConfigError) return error.message
    throw error
  }
}

/**
 * Whether the mod tells what this call writes (../hooks/compare.js), so that its text doesn't matter. Not so for what
 * goes on after the call, and for a commit that no git hook would hold when the same command wrote what it commits.
 */
function isCovered(command, config, call) {
  const checkouts = checkoutsOf(project)
  const holder = holderOf(realPath(call.cwd), checkouts)
  const isSeen = (checkout) => isCompared(checkout, payload.tool_use_id)
  if (!comparesShellWrites(config) || !(holder === undefined ? checkouts.some(isSeen) : isSeen(holder))) return false
  const text = shellText(command)
  return !leavesJobs(text) && (!commits(text) || hookKnowsWrites(command, project, config, call))
}

async function brokenRule(command) {
  const config = readConfig(project)
  const call = { cwd: payload.cwd ?? project, session: payload.session_id }
  const broken = forbiddenCommands(config).find(({ match }) => match.test(command))
  if (broken !== undefined && !isCovered(command, config, call)) return broken.reason
  return commitRefusal(command, history, project, config, call)
}

async function commandRefusal(command) {
  if (typeof command !== 'string') throw new Error('tdd-gate: the Bash call has no command')
  return runsElsewhere(command) ? null : reasonOf(() => brokenRule(command))
}

const { command, file_path, notebook_path } = payload.tool_input

function refusalOf() {
  if (payload.tool_name === 'Bash') return commandRefusal(command)
  return hasOwnGate(project) ? null : reasonOf(() => writeRefusal(resolve(payload.cwd ?? project, file_path ?? notebook_path)))
}

const reason = await refusalOf()
if (reason !== null) {
  const decision = { permissionDecision: 'deny', permissionDecisionReason: `TDD check: ${reason}` }
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...decision } }))
}
