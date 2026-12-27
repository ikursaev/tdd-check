// Runs the plugin's hooks as Claude Code does: the commands of hooks/hooks.json, with its environment.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export const PLUGIN = join(import.meta.dirname, '..')
export const GIT = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid']

/** A new folder below the system's temporary one, by its real path. */
export const temporary = (start) => realpathSync(mkdtempSync(join(tmpdir(), start)))

/** Writes files into a folder, given as { name: text }. */
export function put(folder, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(folder, name)), { recursive: true })
    writeFileSync(join(folder, name), text)
  }
}

/** The environment without what a git hook, a session of Claude or a test run around this one left there. */
export const cleanEnv = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT_|PRE_COMMIT$|PYTEST_|PYTHONPATH$|TDD_|NODE_)/.test(name)))

/** Puts a git into the project that knows no hooks of its settings. Returns a PATH that starts with it. */
export function withOldGit(project) {
  const real = spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim()
  mkdirSync(join(project, 'bin'))
  writeFileSync(join(project, 'bin/git'), `#!/bin/bash\n[[ " $* " != *" hook list "* ]] || exit 129\nexec ${real} "$@"\n`, { mode: 0o755 })
  return `${join(project, 'bin')}:${process.env.PATH}`
}

/** The hook of an event. `tool` picks one of PreToolUse. */
export function runHook(event, project, payload, { tool, env = process.env, plugin = PLUGIN } = {}) {
  const { hooks } = JSON.parse(readFileSync(join(plugin, 'hooks/hooks.json'), 'utf8'))
  const entry = hooks[event].find(({ matcher }) => tool === undefined || matcher.split('|').includes(tool))
  const input = typeof payload === 'string' ? payload : JSON.stringify(payload)
  const own = { ...env, CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_ROOT: plugin }
  return spawnSync('bash', ['-c', entry.hooks[0].command], { input, env: own, cwd: project, encoding: 'utf8' })
}

/** Starts a session in the project. Returns the environment of its commands and what the hook said. */
export function startSession(project, env = process.env, plugin = PLUGIN) {
  const file = join(temporary('tdd-env-'), 'env.sh')
  const { status, stdout, stderr } = runHook('SessionStart', project, { cwd: project }, { env: { ...env, CLAUDE_ENV_FILE: file }, plugin })
  assert.equal(status, 0, stderr)
  if (!existsSync(file)) return { env, said: stdout }
  const text = spawnSync('bash', ['-c', `. "$0"; . "$0"; env -0`, file], { env, encoding: 'utf8' }).stdout
  return { env: Object.fromEntries(text.split('\0').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])), said: stdout }
}
