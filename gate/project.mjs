// The project's checkouts and its settings.
import { execFileSync } from 'node:child_process'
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

/** The top of the checkout that `folder` is in, or undefined. */
function topOf(folder) {
  if (existsSync(join(folder, '.git'))) return folder
  return dirname(folder) === folder ? undefined : topOf(dirname(folder))
}

export const isInGit = (folder) => topOf(folder) !== undefined

/** The checkouts of the project in `folder`, the main one first. */
export function checkoutsOf(folder) {
  const top = topOf(realPath(folder))
  if (top === undefined) return [realPath(folder)]
  const list = execFileSync('git', ['-C', folder, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
  const [main, ...others] = list.split('\n').flatMap((line) => (line.startsWith('worktree ') ? [realPath(line.slice(9))] : []))
  // In a submodule and the like, git names the git folder in place of the main checkout.
  return [...new Set([existsSync(join(main, '.git')) ? main : top, ...others])]
}

/** The checkout that holds a real path. One worktree can lie inside another checkout: the longest one holds it. */
export const holderOf = (path, checkouts) =>
  checkouts.filter((folder) => isInside(path, folder)).sort((a, b) => b.length - a.length)[0]

/**
 * The settings of the checkout that `folder` is in: the file at its top, or else that of the main checkout. Throws a
 * ConfigError when they can't be used.
 */
export function readConfig(folder, checkouts = checkoutsOf(folder)) {
  const tops = [holderOf(realPath(folder), checkouts) ?? folder, checkouts[0]]
  const path = tops.map((top) => join(top, CONFIG)).find((file) => existsSync(file))
  return parseConfig(path === undefined ? null : readFileSync(path, 'utf8'))
}

/**
 * Whether the project holds a copy of the check from before 5.0 and starts that one's gate. This one then stands aside:
 * a write's marker serves one gate.
 */
export function hasOwnGate(project) {
  const path = join(project, '.claude/settings.json')
  return existsSync(path) && readFileSync(path, 'utf8').includes('skills/tdd-check/gate/')
}
