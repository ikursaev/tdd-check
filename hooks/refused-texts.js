// The refused texts by their content, for the git hook (../gate/verdicts.mjs): a text that was refused goes into no
// commit, whatever became of the file it was written to.
import { repositoryOf } from './checkout.js'
import { isChecked } from './config.js'
import { REFUSED_TEXTS, save } from './records.js'

/** Git's name for the text as the content of a file, or null when it has none. */
export async function blobOf($, checkout, file, text) {
  const argv = ['git', '-C', checkout, 'hash-object', '--stdin', `--path=${file}`]
  const { exitCode, stdout } = await $.process.run(argv, { stdin: text })
  return exitCode === 0 ? stdout.trim() : null
}

/** What holds the text of a file back, as { before, reason }, or null. */
export async function refusedText($, checkout, file, text) {
  const repository = await repositoryOf($, checkout)
  // Without a refusal so far, git need not start.
  if (text === null || repository === null || !(await $.fs.exists(`${repository}/${REFUSED_TEXTS}`))) return null
  const path = `${repository}/${REFUSED_TEXTS}/${await blobOf($, checkout, file, text)}.json`
  return (await $.fs.exists(path)) ? JSON.parse(await $.fs.read(path)) : null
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
  if (entry !== null) await save($, path, entry)
  else if (await $.fs.exists(path)) await $.fs.remove(path)
}
