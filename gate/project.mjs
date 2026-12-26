// Where a path lies: in which checkout of the project, if any.
import { execFileSync } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { basename, dirname, join, sep } from 'node:path'

/** The real path of a file that may not exist yet. */
export function realPath(path) {
  if (existsSync(path)) return realpathSync(path)
  const parent = dirname(path)
  return parent === path ? path : join(realPath(parent), basename(path))
}

export const isInside = (path, folder) => path === folder || path.startsWith(folder + sep)

const isInGit = (folder) =>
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
