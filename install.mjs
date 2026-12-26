#!/usr/bin/env node
// usage: node install.mjs <project> [--yes]
// Copies the mod and its gate into <project>/.claude/skills/tdd-check, in place of an older copy, and switches
// the gate on in <project>/.claude/settings.json after showing the entries and asking (--yes: without asking).
import { createHash } from 'node:crypto'
import { existsSync, globSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'

const SOURCE = import.meta.dirname
const FILES = ['.claude-plugin/plugin.json', 'LICENSE', 'package.json', 'gate/*', 'hooks/*']
const GATE = '"$CLAUDE_PROJECT_DIR"/.claude/skills/tdd-check/gate'
// Exit 2 blocks a call. Any other failure, a missing gate included, would let it through.
const hook = (command) => ({ type: 'command', command: `${command} || exit 2`, timeout: 30, statusMessage: 'tdd-check' })
const ENTRIES = [
  { matcher: 'Bash', hooks: [hook(`bash ${GATE}/tdd-gate.sh`)] },
  { matcher: 'Write|Edit|NotebookEdit', hooks: [hook(`node ${GATE}/tdd-gate.mjs`)] },
]

/** Copies the files and returns their digest: sha256 over each name, a newline, the bytes and a newline. */
function copyTo(target) {
  if (existsSync(target) && !existsSync(join(target, '.claude-plugin/plugin.json'))) {
    throw new Error(`${target} exists and holds no plugin`)
  }
  rmSync(target, { recursive: true, force: true })
  const digest = createHash('sha256')
  for (const name of FILES.flatMap((pattern) => globSync(pattern, { cwd: SOURCE })).sort()) {
    const data = readFileSync(join(SOURCE, name))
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

/** Returns whether the gate is on. */
async function switchOn(path) {
  const settings = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
  const present = settings.hooks?.PreToolUse ?? []
  const missing = ENTRIES.filter((entry) => !present.some((other) => JSON.stringify(other) === JSON.stringify(entry)))
  if (missing.length === 0) return true
  console.log(`The gate needs these entries under hooks.PreToolUse of ${path}:\n${JSON.stringify(missing, null, 2)}`)
  if (!(await agrees())) return false
  settings.hooks = { ...settings.hooks, PreToolUse: [...missing, ...present] }
  writeFileSync(path, `${JSON.stringify(settings, null, 2)}\n`)
  return true
}

const [folder] = process.argv.slice(2).filter((word) => !word.startsWith('--'))
if (folder === undefined || !existsSync(folder)) {
  console.error('usage: node install.mjs <project> [--yes]')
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
