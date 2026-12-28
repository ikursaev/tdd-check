// The refused texts by their content, for the git hook (../gate/verdicts.mjs): a text that was refused goes into no
// commit, whatever became of the file it was written to.
import { repositoryOf } from './checkout.js'
import { isChecked } from './config.js'
import { discard, save, textOf } from './files.js'
import { REFUSED_TEXTS } from './records.js'

let copies = 0

/**
 * Git's name for the text as the content of a file, or null when it has none. Git reads it from a file: Claude Code
 * refuses to run a command for a plugin when its input names one of Claude Code's settings files.
 */
export async function blobOf($, checkout, file, text) {
  copies += 1
  const copy = `${checkout}/.tdd/hashed/${await $.session.id()}-${copies}`
  await $.fs.write(copy, text)
  try {
    const { exitCode, stdout } = await $.process.run(['git', '-C', checkout, 'hash-object', `--path=${file}`, '--', copy])
    return exitCode === 0 ? stdout.trim() : null
  } finally {
    await discard($, copy)
  }
}

/** What holds the text of a file back, as { before, reason }, or null. */
export async function refusedText($, checkout, file, text) {
  const repository = await repositoryOf($, checkout)
  // Without a refusal so far, git need not start.
  if (text === null || repository === null || !(await $.fs.exists(`${repository}/${REFUSED_TEXTS}`))) return null
  const entry = await textOf($, `${repository}/${REFUSED_TEXTS}/${await blobOf($, checkout, file, text)}.json`)
  return entry === null ? null : JSON.parse(entry)
}

// What lists the texts of HEAD for isKept.
export const LIST_HEAD = ['-c', 'core.quotePath=false', 'ls-tree', '-r', 'HEAD']

/** Whether HEAD, as listed, has the text in a checked file. Then somebody has decided to keep it. */
export const isKept = (listing, blob, settings) =>
  listing.split('\n').some((line) => {
    const [fields, path] = line.split('\t')
    return fields.split(' ')[2] === blob && isChecked(path, settings)
  })

export async function isCommitted($, { checkout, settings }, file, text) {
  const blob = text === null ? null : await blobOf($, checkout, file, text)
  if (blob === null) return false
  const { stdout } = await $.process.run(['git', '-C', checkout, ...LIST_HEAD])
  return isKept(stdout, blob, settings)
}

/** Notes what holds the text back, as { before, reason }, or with null that nothing does any more. */
export async function noteRefusedText($, checkout, blob, entry) {
  const repository = await repositoryOf($, checkout)
  if (repository === null || blob === null) return
  const path = `${repository}/${REFUSED_TEXTS}/${blob}.json`
  await (entry === null ? discard($, path) : save($, path, entry))
}
