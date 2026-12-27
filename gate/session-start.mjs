#!/usr/bin/env node
// SessionStart hook: sets up what the check of commits needs, outside the project's files: the commit check
// (git-hook.mjs), and the recorders of test runs (../record). Pytest finds its recorder through PYTHONPATH and node its
// own through NODE_OPTIONS, in the commands of this session and its subagents. The mod's own test runs find them through
// the git setting `tdd-check.recorder`.
import { spawnSync } from 'node:child_process'
import { appendFileSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConfigError, runsPytest } from '../hooks/config.js'
import { runnerIn } from '../hooks/javascript.js'
import { quoted, RECORDER, register } from './git-hook.mjs'
import { hasOwnGate, isInGit, readConfig, realPath } from './project.mjs'

// These let the runners record, and the commit check know that this session's runs are recorded.
const FOR_PYTEST = [
  `case ":$PYTHONPATH:" in *:${quoted(RECORDER)}:*) ;; *) export PYTHONPATH="\${PYTHONPATH:+$PYTHONPATH:}"${quoted(RECORDER)} ;; esac`,
  'export TDD_CHECK_RECORDS=1',
]
const NODE_RECORDER = join(RECORDER, 'tdd_record.cjs')
const PRELOAD = quoted(`--require="${NODE_RECORDER.replace(/["\\]/g, '\\$&')}"`)
// Without the file, once this plugin is gone, no node would start.
const FOR_NODE = [
  `if [ -e ${quoted(NODE_RECORDER)} ]; then`,
  `  case " $NODE_OPTIONS " in *" "${PRELOAD}" "*) ;; *) export NODE_OPTIONS="\${NODE_OPTIONS:+$NODE_OPTIONS }"${PRELOAD} ;; esac`,
  '  export TDD_CHECK_JS_RECORDS=1',
  'fi',
]

function hasPackage(project) {
  const args = ['-C', project, 'ls-files', '--cached', '--others', '--exclude-standard', '--', ':(top,glob)**/package.json']
  return spawnSync('git', args, { encoding: 'utf8', maxBuffer: 2 ** 28 }).stdout !== ''
}

function setUp(project) {
  if (hasOwnGate(project) || !isInGit(realPath(project))) return
  const problem = register(project)
  if (problem !== null) {
    const systemMessage = `tdd-check: ${problem} Until then Claude's commits are refused.`
    console.log(JSON.stringify({ systemMessage }))
    return
  }
  if (!process.env.CLAUDE_ENV_FILE) return
  // With another runner no run is recorded, so none is asked for.
  const { commands, command, jsCommand } = readConfig(project).newTests
  const own = commands.map((block) => block.command)
  const lines = [...own, command].some(runsPytest) ? [...FOR_PYTEST] : []
  const mayRunNode = [...own, jsCommand].some((one) => one === null || runnerIn(one) !== null)
  if (mayRunNode && hasPackage(project)) lines.push(...FOR_NODE)
  if (lines.length > 0) appendFileSync(process.env.CLAUDE_ENV_FILE, `${lines.join('\n')}\n`)
}

const payload = JSON.parse(readFileSync(0, 'utf8'))
try {
  setUp(process.env.CLAUDE_PROJECT_DIR || payload.cwd)
} catch (error) {
  // The gate says what is wrong with the settings.
  if (!(error instanceof ConfigError)) throw error
}
