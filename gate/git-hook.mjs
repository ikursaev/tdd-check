// The commit check (commit-check.mjs) in the clone's own git settings, as `hook.tdd-check`. Git 2.54 and newer run it
// before every commit in every worktree, beside the hooks the project has. When this plugin is gone, it only warns.
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const PLUGIN = dirname(import.meta.dirname)
export const RECORDER = join(PLUGIN, 'record')
export const quoted = (path) => `'${path.replaceAll("'", `'\\''`)}'`
const CHECK = quoted(join(PLUGIN, 'gate/commit-check.mjs'))
const ADVICE = 'Start a session of Claude Code here to register it again, or remove it: git config --remove-section hook.tdd-check'
const WARNING = `printf '%s\\n' 'tdd-check: nothing checked this commit, '${CHECK}' is missing. ${ADVICE}' >&2`
// It starts as in earlier versions, which read the path in it (isNewerThere).
const COMMAND = `[ ! -e ${CHECK} ] || node ${CHECK} || exit; [ -e ${CHECK} ] || ${WARNING}`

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

/** Registers the check. Returns null once git runs it, otherwise what is wrong. */
export function register(project) {
  const command = git(project, 'config', '--local', 'hook.tdd-check.command').stdout.trim()
  if (command !== COMMAND && !isNewerThere(command)) {
    git(project, 'config', '--local', 'hook.tdd-check.command', COMMAND)
  }
  if (git(project, 'config', '--local', 'hook.tdd-check.event').stdout.trim() !== 'pre-commit') {
    git(project, 'config', '--local', 'hook.tdd-check.event', 'pre-commit')
  }
  if (git(project, 'hook', 'list', 'pre-commit').stdout.split('\n').includes('tdd-check')) return null
  return `git runs no hook of tdd-check here. That needs git 2.54 or newer, and this is ${git(project, '--version').stdout.trim()}.`
}
