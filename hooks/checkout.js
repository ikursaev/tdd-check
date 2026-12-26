// Which files the mod checks: those under src/ or tests/ of the session's project, in any of its git worktrees.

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

/** The project's checkout whose src/ or tests/ holds the file, or null. */
export async function checkoutOf($, path) {
  if (!path.startsWith('/') || /\/\.{1,2}\//.test(path)) return null
  const roots = [...path.matchAll(/\/(?=(?:src|tests)\/)/g)].map(({ index }) => path.slice(0, index))
  if (roots.length === 0) return null
  const project = await projectOf($)
  for (const root of roots) {
    if (root === project.root) return root
    if (project.repository !== null && (await repositoryOf($, root)) === project.repository) return root
  }
  return null
}
