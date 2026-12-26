#!/usr/bin/env node
// usage: node install.mjs <project> [--yes] [--git-hook]
// Copies the mod and its gate into <project>/.claude/skills/tdd-check, in place of an older copy, and switches
// the gate on in <project>/.claude/settings.json after showing the entries and asking (--yes: without asking).
// --git-hook also sets up the commit check as a git hook (git-hook.mjs).
import { createHash } from 'node:crypto'
import { existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { addGitHook } from './git-hook.mjs'

const SOURCE = import.meta.dirname
const FILES = ['.claude-plugin/plugin.json', 'LICENSE', 'package.json', 'gate/*', 'hooks/*', 'record/*.py']
const GATE = '"$CLAUDE_PROJECT_DIR"/.claude/skills/tdd-check/gate'
// Exit 2 blocks a call. Any other failure, a missing gate included, would let it through. The end of a turn is never
// blocked by a failure. The time covers a wait for verdicts (gate/verdicts.mjs).
const hook = (command) => ({ type: 'command', command, timeout: 90, statusMessage: 'tdd-check' })
const ENTRIES = {
  PreToolUse: [
    { matcher: 'Bash', hooks: [hook(`bash ${GATE}/tdd-gate.sh || exit 2`)] },
    { matcher: 'Write|Edit|NotebookEdit', hooks: [hook(`node ${GATE}/tdd-gate.mjs || exit 2`)] },
  ],
  Stop: [{ hooks: [hook(`node ${GATE}/tdd-stop.mjs`)] }],
  SubagentStop: [{ hooks: [hook(`node ${GATE}/tdd-stop.mjs`)] }],
}

/** The bytes to copy. Of package.json, the copy needs no more than what makes its files modules. */
function contentOf(name) {
  const data = readFileSync(join(SOURCE, name))
  if (name !== 'package.json') return data
  const { version, license, type } = JSON.parse(data)
  return Buffer.from(`${JSON.stringify({ name: 'tdd-check', version, private: true, license, type }, null, 2)}\n`)
}

/** Copies the files and returns their digest: sha256 over each name, a newline, the bytes and a newline. */
function copyTo(target) {
  if (existsSync(target) && !existsSync(join(target, '.claude-plugin/plugin.json'))) {
    throw new Error(`${target} exists and holds no plugin`)
  }
  rmSync(target, { recursive: true, force: true })
  const digest = createHash('sha256')
  for (const name of FILES.flatMap((pattern) => globSync(pattern, { cwd: SOURCE })).sort()) {
    const data = contentOf(name)
    mkdirSync(dirname(join(target, name)), { recursive: true })
    writeFileSync(join(target, name), data)
    digest.update(`${name}\n`).update(data).update('\n')
  }
  return digest.digest('hex')
}

async function agrees() {
  if (process.argv.includes('--yes')) return true
  if (!process.stdin.isTTY) return false
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await terminal.question('Add these entries? [y/N] ')
  terminal.close()
  return /^y(es)?$/i.test(answer.trim())
}

/** The hooks with this version's entries first, in place of those of an older version. */
function withEntries(hooks) {
  const isOurs = ({ hooks: commands }) => commands?.length > 0 && commands.every(({ command }) => command?.includes(GATE))
  const events = Object.entries(ENTRIES).map(([event, own]) => [event, [...own, ...(hooks[event] ?? []).filter((entry) => !isOurs(entry))]])
  return { ...hooks, ...Object.fromEntries(events) }
}

/** Returns whether the gate is on. */
async function switchOn(path) {
  const settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  const present = JSON.stringify(settings.hooks ?? {})
  if (Object.values(ENTRIES).flat().every((entry) => present.includes(JSON.stringify(entry)))) return true
  console.log(`The gate needs these entries under hooks of ${path}, in place of its older ones:\n${JSON.stringify(ENTRIES, null, 2)}`)
  if (!(await agrees())) return false
  settings.hooks = withEntries(settings.hooks ?? {})
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`)
  return true
}

const [folder] = process.argv.slice(2).filter((word) => !word.startsWith('--'))
if (folder === undefined || !existsSync(folder)) {
  console.error('usage: node install.mjs <project> [--yes] [--git-hook]')
  process.exit(1)
}
const project = resolve(folder)
console.log(`Copied, digest ${copyTo(join(project, '.claude/skills/tdd-check'))}`)
if (await switchOn(join(project, '.claude/settings.json'))) {
  console.log('Installed. Start a new Claude Code session in the project, or run /reload-plugins.')
} else {
  console.error('The gate is off: nothing blocks a write when the mod does not load. Add the entries, or run this again.')
  process.exitCode = 1
}
if (process.argv.includes('--git-hook')) {
  const left = addGitHook(project)
  console.log(left.length === 0 ? 'The git hook is set up.' : `Left to do for the git hook:\n\n${left.join('\n\n')}`)
}
