// Which files the mod checks: those in the checked folders of the session's project, in any of its git worktrees.
import { CONFIG, isChecked, parseConfig } from './config.js'
import { textOf } from './files.js'

function join(folder, relative) {
  const parts = folder.split('/')
  for (const part of relative.split('/')) {
    if (part === '..') parts.pop()
    else if (part !== '.') parts.push(part)
  }
  return parts.join('/')
}

/** The git folder that all worktrees of a repository share, or null when `root` is not the top of a checkout. */
export async function repositoryOf($, root) {
  if (await $.fs.exists(`${root}/.git/HEAD`)) return `${root}/.git`
  if (!(await $.fs.exists(`${root}/.git`))) return null
  const [, own] = /^gitdir: (.+)$/.exec((await $.fs.read(`${root}/.git`)).trim()) ?? []
  if (own === undefined) return null
  // The git folder of a worktree is inside the shared one, that of a submodule is a shared one itself.
  const shared = own.replace(/\/worktrees\/[^/]+$/, '')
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
 * The settings of a checkout: the file at its top, or else that of the main checkout. Throws a ConfigError when they
 * can't be used. The gate asks here too (../gate/project.mjs), so of `$` this takes only `$.fs`.
 */
export async function settingsIn($, checkout) {
  const repository = await repositoryOf($, checkout)
  const tops = repository?.endsWith('/.git') ? [checkout, repository.slice(0, -'/.git'.length)] : [checkout]
  for (const top of tops) {
    const text = await textOf($, `${top}/${CONFIG}`)
    if (text !== null) return parseConfig(text)
  }
  return parseConfig(null)
}

/**
 * Those of the checkouts whose writes are judged in the background, as { checkout, settings }. One with wrong settings
 * is left to the gate.
 */
export async function judgedInBackground($, checkouts) {
  const settled = await Promise.allSettled(checkouts.map((checkout) => settingsIn($, checkout)))
  const places = checkouts.map((checkout, index) => ({ checkout, settings: settled[index].value }))
  return places.filter(({ settings }) => settings?.judgeInBackground)
}

/** The project's checkouts: its git worktrees, or its folder without git. */
export async function checkoutsOf($) {
  const { root, repository } = await projectOf($)
  if (repository === null) return [root]
  const { stdout } = await $.process.run(['git', '-C', root, 'worktree', 'list', '--porcelain'])
  const [main, ...others] = stdout.split('\n').flatMap((line) => (line.startsWith('worktree ') ? [line.slice(9)] : []))
  // In a submodule and the like, git names the git folder in place of the main checkout.
  return [...new Set([(await $.fs.exists(`${main}/.git`)) ? main : root, ...others])]
}

/**
 * The project's checkout that holds the file in a checked folder, with its settings, or null. Throws when they are
 * wrong.
 */
export async function checkoutOf($, path) {
  if (!path.startsWith('/') || /\/\.{1,2}\//.test(path)) return null
  const checkout = await holderOf($, path, await projectOf($))
  // Its settings can always be written: the way to correct wrong ones.
  if (checkout === null || path === `${checkout}/${CONFIG}`) return null
  const settings = await settingsIn($, checkout)
  return isChecked(path.slice(checkout.length + 1), settings) ? { checkout, settings } : null
}
