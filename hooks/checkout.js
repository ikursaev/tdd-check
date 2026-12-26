// Which files the mod checks: those in the checked folders of the session's project, in any of its git worktrees.
import { CONFIG, isChecked, parseConfig } from './config.js'

function join(folder, relative) {
  const parts = folder.split('/')
  for (const part of relative.split('/')) {
    if (part === '..') parts.pop()
    else if (part !== '.') parts.push(part)
  }
  return parts.join('/')
}

/** The git folder that all worktrees of a repository share, or null when `root` is not the top of a checkout. */
async function repositoryOf($, root) {
  if (await $.fs.exists(`${root}/.git/HEAD`)) return `${root}/.git`
  if (!(await $.fs.exists(`${root}/.git`))) return null
  const [, shared] = /^gitdir: (.+)\/worktrees\/[^/]+$/.exec((await $.fs.read(`${root}/.git`)).trim()) ?? []
  if (shared === undefined) return null
  return shared.startsWith('/') ? shared : join(root, shared)
}

async function projectOf($) {
  const start = await $.session.root()
  for (let root = start; root !== ''; root = root.slice(0, root.lastIndexOf('/'))) {
    const repository = await repositoryOf($, root)
    if (repository !== null) return { root, repository }
  }
  return { root: start, repository: null }
}

/** The innermost checkout of the project that holds the file, or null. */
async function holderOf($, path, project) {
  for (let root = path.slice(0, path.lastIndexOf('/')); root !== ''; root = root.slice(0, root.lastIndexOf('/'))) {
    if (root === project.root) return root
    if (project.repository !== null && (await repositoryOf($, root)) === project.repository) return root
  }
  return null
}

/**
 * The project's checkout that holds the file in a checked folder, with the project's settings, or null. Throws when
 * the config is wrong.
 */
export async function checkoutOf($, path) {
  if (!path.startsWith('/') || /\/\.{1,2}\//.test(path)) return null
  const project = await projectOf($)
  const config = `${project.root}/${CONFIG}`
  // The way to correct a wrong config.
  if (path === config) return null
  const checkout = await holderOf($, path, project)
  if (checkout === null) return null
  const settings = parseConfig((await $.fs.exists(config)) ? await $.fs.read(config) : null)
  return isChecked(path.slice(checkout.length + 1), settings) ? { checkout, settings } : null
}
