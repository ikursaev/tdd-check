#!/usr/bin/env node
// SessionStart hook: sets up what commitCheck.gitHook needs, outside the project's files.
//
// - The commit check (commit-check.mjs) goes into the clone's own git settings, as `hook.tdd-check`. Git runs it before
//   every commit in every worktree, beside the hooks the project has. When this plugin is gone, it does nothing.
// - Pytest finds the recorder (../record) through PYTHONPATH, in the commands of this session and its subagents. The
//   mod's own test runs find it through the git setting `tdd-check.recorder`.
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { ConfigError } from '../hooks/config.js'
import { hasGitHook, hasOwnGate, isInGit, readConfig, realPath } from './project.mjs'

const PLUGIN = dirname(import.meta.dirname)
const RECORDER = join(PLUGIN, 'record')
const quoted = (path) => `'${path.replaceAll("'", `'\\''`)}'`
const checkOf = (plugin) => join(plugin, 'gate/commit-check.mjs')
const commandOf = (plugin) => `[ ! -e ${quoted(checkOf(plugin))} ] || node ${quoted(checkOf(plugin))}`

const git = (project, ...args) => spawnSync('git', ['-C', project, ...args], { encoding: 'utf8' })

function versionOf(plugin) {
  const { version } = JSON.parse(readFileSync(join(plugin, '.claude-plugin/plugin.json'), 'utf8'))
  return version.split('.').map(Number)
}

const isNewer = (a, b) => {
  const at = a.findIndex((part, index) => part !== b[index])
  return at !== -1 && a[at] > b[at]
}

/** Whether the registered check is that of a newer plugin: another Claude account has its own copy. */
function isNewerThere(command) {
  const path = /^\[ ! -e '(.*)' \] \|\| node /.exec(command)?.[1].replaceAll(`'\\''`, "'")
  if (path === undefined || !existsSync(path)) return false
  const plugin = dirname(dirname(path))
  return plugin !== PLUGIN && !existsSync(join(plugin, '.orphaned_at')) && isNewer(versionOf(plugin), versionOf(PLUGIN))
}

/** Returns whether git runs the check from now on. */
function register(project) {
  const command = git(project, 'config', '--local', 'hook.tdd-check.command').stdout.trim()
  if (command !== commandOf(PLUGIN) && !isNewerThere(command)) {
    git(project, 'config', '--local', 'hook.tdd-check.command', commandOf(PLUGIN))
    git(project, 'config', '--local', 'tdd-check.recorder', RECORDER)
  }
  if (git(project, 'config', '--local', 'hook.tdd-check.event').stdout.trim() !== 'pre-commit') {
    git(project, 'config', '--local', 'hook.tdd-check.event', 'pre-commit')
  }
  return hasGitHook(project)
}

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
  const { gitHook, testCommand } = readConfig(project).commitCheck
  if (!gitHook) return
  if (!register(project)) {
    const version = execFileSync('git', ['--version'], { encoding: 'utf8' }).trim()
    const systemMessage = `tdd-check: ${version} runs no hooks from its settings, so commits are checked only where Claude runs \`git commit\` itself. A newer git changes that.`
    console.log(JSON.stringify({ systemMessage }))
    return
  }
  if (testCommand.includes('pytest') && process.env.CLAUDE_ENV_FILE) passRecorder(process.env.CLAUDE_ENV_FILE)
}

const payload = JSON.parse(readFileSync(0, 'utf8'))
try {
  setUp(process.env.CLAUDE_PROJECT_DIR || payload.cwd)
} catch (error) {
  // The gate says what is wrong with the settings.
  if (!(error instanceof ConfigError)) throw error
}
