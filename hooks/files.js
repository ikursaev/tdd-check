// What several parts of the mod do with files and messages. Function declarations: Claude Code lets `$` go to nothing
// else in another file.

/** The text of a file, or null without one. */
export async function textOf($, path) {
  return (await $.fs.exists(path)) ? $.fs.read(path) : null
}

/** The names in a folder, none without one. */
export async function namesIn($, folder) {
  return (await $.fs.exists(folder)) ? (await $.fs.list(folder)).map(({ name }) => name) : []
}

/** Removes a file that may be gone already. */
export async function discard($, path) {
  if (await $.fs.exists(path)) await $.fs.remove(path)
}

/** Writes in one step, so that the gate never reads half a file. */
export async function save($, path, data) {
  await $.fs.write(`${path}.part`, JSON.stringify(data))
  await $.fs.rename(`${path}.part`, path)
}

/** Tells an agent, null for the main conversation. Nobody listens once it has ended: the records are what counts. */
export async function tell($, agent, text) {
  const message = { type: 'user', content: [{ type: 'text', text }] }
  await $.session.append({ ...(agent !== null && { agentId: agent }), message }).catch(() => {})
}
