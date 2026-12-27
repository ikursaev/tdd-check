// Judges writes while the agent goes on (judgeInBackground). A write leaves a pending record and runs at once; its
// verdict removes the record, or turns it into a refusal. The gate holds a commit and the end of a turn while records
// are pending, and a commit while a refusal stands (gate/verdicts.mjs).
import { checkoutsOf, judgedInBackground } from './checkout.js'
import { amendOutput, askModel, promptFor } from './judge.js'
import { needsModel } from './needs-model.js'
import { JUDGE_LIFE, changeRefusals, heldBy, pendingPath, refusalsOf, save } from './records.js'
import { blobOf, isCommitted, noteRefusedText, refusedText } from './refused-texts.js'

/** Tells the agent that wrote the file. Nobody listens once it has ended: the records are what counts. */
async function tell($, { agent }, text) {
  const message = { type: 'user', content: [{ type: 'text', text: `TDD check: ${text}` }] }
  await $.session.append({ ...(agent !== null && { agentId: agent }), message }).catch(() => {})
}

/** Another session may have taken the record away. */
async function discard($, path) {
  if (await $.fs.exists(path)) await $.fs.remove(path)
}

async function textOf($, path) {
  return (await $.fs.exists(path)) ? $.fs.read(path) : null
}

async function settle($, checkout, record, verdict) {
  const { id, at, file, before, blob, covered, agent, session } = record
  const { kind, reason } = verdict
  const pending = pendingPath(checkout, id)
  if (kind === 'unjudged') {
    await save($, pending, { ...record, failed: reason })
    return tell($, record, `your write to ${file} ran, but could not be judged: ${reason}. A commit will ask again.`)
  }
  const entry = kind === 'pass' ? null : { id, at, before, reason, agent, session }
  const held = heldBy(await changeRefusals($, checkout, file, covered, entry))
  await noteRefusedText($, checkout, blob ?? null, held)
  if (entry !== null) {
    // What was written on top of it meanwhile still has it.
    const now = await textOf($, `${checkout}/${file}`)
    if (now !== null && now !== held.before) await noteRefusedText($, checkout, await blobOf($, checkout, file, now), held)
  }
  await discard($, pending)
  if (entry === null) return
  amendOutput(id, () => `TDD check refused this write: ${reason}`)
  await tell($, record, `your write to ${file} ran, but is refused: ${reason} Undo or correct it: no commit passes until then.`)
}

/** Judges a pending record. `ran` resolves to whether the write changed the file. */
function judge($, { checkout, settings }, record, ran) {
  const { id, file, agent, prompt } = record
  const verdict = askModel($, { id, file, agent, checkout }, { ...settings, prompt })
  const work = async () => ((await ran) ? settle($, checkout, record, await verdict) : discard($, pendingPath(checkout, id)))
  // A record that stays behind blocks commits until somebody judges it.
  $.session.waitUntil(work().catch(() => {}), { label: 'TDD verdict' })
}

/**
 * What the refusals that stand on a file mean for its next write: the write is judged from the last text without any
 * of them, and a pass settles them all. A refused text counts as well when it came there by a move or from the stash.
 */
async function standing($, { checkout, settings }, file, before) {
  const entries = await refusalsOf($, checkout, file)
  const covered = entries.map(({ id }) => id)
  const held = heldBy(entries) ?? (await refusedText($, checkout, file, before))
  if (held === null) return { base: before, covered }
  if (held.before !== before && !(await isCommitted($, { checkout, settings }, file, before))) return { base: held.before, covered, reason: held.reason }
  // Something else brought the file back, a shell command or an editor, or somebody committed it as it is.
  await changeRefusals($, checkout, file, covered, null)
  return { base: before, covered: [] }
}

/** Runs the write, and has it judged meanwhile where that needs the model. */
export async function runAndJudge($, e, { checkout, settings }, { before, after }, run) {
  const file = e.file_path.slice(checkout.length + 1)
  const { base, covered, reason } = await standing($, { checkout, settings }, file, before)
  const hasRun = async () => (await textOf($, e.file_path)) !== before
  if (after === (base ?? '') || !needsModel(settings, e.file_path, base, after)) {
    const answer = await run()
    if (covered.length > 0 && (await hasRun())) await changeRefusals($, checkout, file, covered, null)
    return answer
  }
  if (!needsModel(settings, e.file_path, before, after)) {
    // Harmless in itself, but what was refused is still in the text.
    const answer = await run()
    if (await hasRun()) await noteRefusedText($, checkout, await blobOf($, checkout, file, after), { before: base, reason })
    return answer
  }
  const [agent, session, at] = [e.agentId ?? null, await $.session.id(), await $.clock.now()]
  const [prompt, blob] = [await promptFor($, e, settings, base, after), await blobOf($, checkout, file, after)]
  const record = { id: e.tool_use_id, at, file, before: base, blob, covered, prompt, agent, session }
  await save($, pendingPath(checkout, record.id), record)
  let ended
  judge($, { checkout, settings }, record, new Promise((resolve) => (ended = resolve)))
  try {
    return await run()
  } finally {
    ended(hasRun())
  }
}

const isJson = ({ name }) => name.endsWith('.json')

/** Has the writes judged that nobody is judging any more: the model failed, or their session ended. */
export async function adoptOrphans($) {
  const now = await $.clock.now()
  for (const { checkout, settings } of await judgedInBackground($, await checkoutsOf($))) {
    const folder = `${checkout}/.tdd/pending`
    const names = (await $.fs.exists(folder)) ? (await $.fs.list(folder)).filter(isJson) : []
    for (const { name } of names) {
      const { failed, ...record } = JSON.parse(await $.fs.read(`${folder}/${name}`))
      if (failed === undefined && now - record.at < JUDGE_LIFE) continue
      if ((await textOf($, `${checkout}/${record.file}`)) === record.before) {
        await discard($, `${folder}/${name}`)
        continue
      }
      const adopted = { ...record, at: now }
      await save($, `${folder}/${name}`, adopted)
      judge($, { checkout, settings }, adopted, true)
    }
  }
}
