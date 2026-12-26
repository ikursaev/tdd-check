// Runs the plugin's hooks as Claude Code does: the commands of hooks/hooks.json, with its environment.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export const PLUGIN = join(import.meta.dirname, '..')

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
  const file = join(mkdtempSync(join(tmpdir(), 'tdd-env-')), 'env.sh')
  const { status, stdout, stderr } = runHook('SessionStart', project, { cwd: project }, { env: { ...env, CLAUDE_ENV_FILE: file }, plugin })
  assert.equal(status, 0, stderr)
  if (!existsSync(file)) return { env, said: stdout }
  const text = spawnSync('bash', ['-c', `. "$0"; . "$0"; env -0`, file], { env, encoding: 'utf8' }).stdout
  return { env: Object.fromEntries(text.split('\0').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)])), said: stdout }
}
