// The project's checkouts and its settings.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'
import { CONFIG, parseConfig } from '../hooks/config.js'

/** The real path of a file that may not exist yet. */
export function realPath(path) {
  if (existsSync(path)) return realpathSync(path)
  const parent = dirname(path)
  return parent === path ? path : join(realPath(parent), basename(path))
}

export const isInside = (path, folder) => path === folder || path.startsWith(folder + sep)

export const isInGit = (folder) =>
  existsSync(join(folder, '.git')) || (dirname(folder) !== folder && isInGit(dirname(folder)))

/** The checkouts of the project in `folder`, the main one first. */
export function checkoutsOf(folder) {
  if (!isInGit(realPath(folder))) return [realPath(folder)]
  const list = execFileSync('git', ['-C', folder, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
  return list.split('\n').flatMap((line) => (line.startsWith('worktree ') ? [realPath(line.slice(9))] : []))
}

/** The checkout that holds a real path. One worktree can lie inside another checkout: the longest one holds it. */
export const holderOf = (path, checkouts) =>
  checkouts.filter((folder) => isInside(path, folder)).sort((a, b) => b.length - a.length)[0]

/** The settings of the project in `folder`. Throws a ConfigError when they can't be used. */
export function readConfig(folder) {
  const path = join(folder, CONFIG)
  return parseConfig(existsSync(path) ? readFileSync(path, 'utf8') : null)
}

/**
 * Whether the project holds a copy of the check from before 5.0 and starts that one's gate. This one then stands aside:
 * a write's marker serves one gate.
 */
export function hasOwnGate(project) {
  const path = join(project, '.claude/settings.json')
  return existsSync(path) && readFileSync(path, 'utf8').includes('skills/tdd-check/gate/')
}

/** Where a checkout's copy of the commit check from before 5.0 would be. */
export const ownCommitCheck = (checkout) => join(checkout, '.claude/skills/tdd-check/gate/commit-check.mjs')

/** Whether git runs the commit check that session-start.mjs registers. An older git has no such hooks. */
export const hasGitHook = (project) =>
  spawnSync('git', ['-C', project, 'hook', 'list', 'pre-commit'], { encoding: 'utf8' }).stdout.split('\n').includes('tdd-check')
