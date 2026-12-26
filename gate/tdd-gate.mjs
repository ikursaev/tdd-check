#!/usr/bin/env node
// PreToolUse hook (Bash, Write, Edit, NotebookEdit): the TDD gate of a Claude Code session.
//
// A write to a guarded file needs the marker that the mod (../hooks/register.js) leaves for each call it passed.
// No marker means the mod didn't run, and the write is refused. Shell commands are held to tdd-rules.mjs. It
// starts no model and reads no config. The entries in settings.json (../install.mjs) turn any failure of this
// script into a refusal.
import { execFileSync } from 'node:child_process'
import { createReadStream, existsSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { createInterface } from 'node:readline'
import { commitRefusal, FORBIDDEN_COMMANDS } from './tdd-rules.mjs'

const NOT_LOADED =
  'the tdd-check mod did not run for this write, so nothing checked it. Changing the write does not help. Stop and ' +
  'ask the user to run /reload-plugins or to start the session again, in a folder that Claude Code trusts.'
const LEADING_CD =
  /^[ \t]*cd[ \t]+(?:--[ \t]+)?(?:([/][A-Za-z0-9_./-]*)|'([/][^'\r\n]*)'|"([/][^"$`\\\r\n]*)")[ \t]+&&(?!&)/
const DAY = 24 * 60 * 60 * 1000

const payload = JSON.parse(readFileSync(0, 'utf8'))
const project = process.env.CLAUDE_PROJECT_DIR || payload.cwd

/** The real path of a file that may not exist yet. */
function realPath(path) {
  if (existsSync(path)) return realpathSync(path)
  const parent = dirname(path)
  return parent === path ? path : join(realPath(parent), basename(path))
}

const isInside = (path, folder) => path === folder || path.startsWith(folder + sep)

const isInGit = (folder) =>
  existsSync(join(folder, '.git')) || (dirname(folder) !== folder && isInGit(dirname(folder)))

/** This project's checkouts, the main one first. */
function checkouts() {
  if (!isInGit(realPath(project))) return [realPath(project)]
  const list = execFileSync('git', ['-C', project, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
  return list.split('\n').flatMap((line) => (line.startsWith('worktree ') ? [realPath(line.slice(9))] : []))
}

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
  if (!/src|tests/i.test(file)) return null
  // A worktree under build/wt/ lies inside the main checkout: the longest one holds the file.
  const [checkout] = checkouts()
    .filter((folder) => isInside(file, folder))
    .sort((a, b) => b.length - a.length)
  if (checkout === undefined || !/^(?:src|tests)[/\\]/i.test(relative(checkout, file))) return null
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
  const folders = checkouts()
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

async function commandRefusal(command) {
  if (typeof command !== 'string') throw new Error('tdd-gate: the Bash call has no command')
  const broken = FORBIDDEN_COMMANDS.find(({ match }) => match.test(command))
  const reason = broken?.reason ?? (await commitRefusal(command, history))
  return reason === null || runsElsewhere(command) ? null : reason
}

const { command, file_path, notebook_path } = payload.tool_input
const reason =
  payload.tool_name === 'Bash'
    ? await commandRefusal(command)
    : writeRefusal(resolve(payload.cwd ?? project, file_path ?? notebook_path))
if (reason !== null) {
  const decision = { permissionDecision: 'deny', permissionDecisionReason: `TDD check: ${reason}` }
  console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', ...decision } }))
}
