#!/usr/bin/env node
// SessionStart hook: sets up what the check of commits needs, outside the project's files: the commit check
// (git-hook.mjs), and the recorder of test runs (../record). Pytest finds the recorder through PYTHONPATH, in the
// commands of this session and its subagents. The mod's own test runs find it through the git setting
// `tdd-check.recorder`.
import { appendFileSync, readFileSync } from 'node:fs'
import { ConfigError, runsTests } from '../hooks/config.js'
import { quoted, RECORDER, register } from './git-hook.mjs'
import { hasOwnGate, isInGit, readConfig, realPath } from './project.mjs'

/** Lets pytest record its runs, and the commit check know that this session's runs are recorded. */
function passRecorder(file) {
  const lines = [
    `case ":$PYTHONPATH:" in *:${quoted(RECORDER)}:*) ;; *) export PYTHONPATH="\${PYTHONPATH:+$PYTHONPATH:}"${quoted(RECORDER)} ;; esac`,
    'export TDD_CHECK_RECORDS=1',
  ]
  appendFileSync(file, `${lines.join('\n')}\n`)
}

function setUp(project) {
  if (hasOwnGate(project) || !isInGit(realPath(project))) return
  const problem = register(project)
  if (problem !== null) {
    const systemMessage = `tdd-check: ${problem} Until then Claude's commits are refused.`
    console.log(JSON.stringify({ systemMessage }))
    return
  }
  // Without pytest no run is recorded, so none is asked for.
  if (runsTests(readConfig(project).newTests.command) && process.env.CLAUDE_ENV_FILE) passRecorder(process.env.CLAUDE_ENV_FILE)
}

const payload = JSON.parse(readFileSync(0, 'utf8'))
try {
  setUp(process.env.CLAUDE_PROJECT_DIR || payload.cwd)
} catch (error) {
  // The gate says what is wrong with the settings.
  if (!(error instanceof ConfigError)) throw error
}
