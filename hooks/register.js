// The TDD check of Claude's writes to the checked folders, inside Claude Code (README.md).
//
// It decides every such write: it refuses it, or leaves a marker named after the call and lets it run. A
// write it can't judge is refused too. The project's gate, a command hook that runs after this, refuses a
// write without a marker, so a mod that didn't load or failed never lets one pass.
import { checkoutOf } from './checkout.js'
import { ConfigError } from './config.js'
import { codeLines, isMechanicalEdit } from './mechanical.js'
import { promptBlocks, readVerdict, recentEvents } from './prompt.js'

const MODEL = 'opus'
// Enough for ten events, also when one reply holds many parallel calls.
const MESSAGES = 60
const ATTEMPTS = 2
const PASS = { kind: 'pass', reason: '' }

const toLF = (text) => text.replaceAll('\r\n', '\n')

const unjudged = (why) => ({
  kind: 'violation',
  reason: `this write could not be judged: ${why}. Send the same call again; if that fails too, stop and report it.`,
})

/** The file's text after the call, or null when its old_string doesn't name one place in the file. */
function textAfter(e, before) {
  if (e.tool === 'Write') return e.content
  if (before === null || !e.old_string) return null
  const parts = toLF(before).split(toLF(e.old_string))
  if (parts.length < 2 || (parts.length > 2 && !e.replace_all)) return null
  return parts.join(toLF(e.new_string))
}

function addsOneTest(path, before, after) {
  if (!path.endsWith('.py')) return false
  const count = (lines) => lines.filter((line) => /^\s*def test_/.test(line)).length
  const old = codeLines(before)
  const now = codeLines(after)
  return old !== null && now !== null && count(now) - count(old) === 1
}

async function askModel($, e, checkout, before, after) {
  const messages = await $.session.messages({ as: 'api', last: MESSAGES, ...(e.agentId && { agentId: e.agentId }) })
  if (!Array.isArray(messages)) return unjudged("the session's messages can't be read")
  const prompt = promptBlocks(recentEvents(messages, e.tool_use_id), before, e.file_path, after)
  let why
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    const reply = await $.model.complete({ model: MODEL, prompt, timeoutMs: 60_000 })
    const verdict = reply.isAnswered ? readVerdict(reply.text) : null
    await logUsage($, e, checkout, attempt, verdict, reply)
    if (verdict) return verdict
    why = reply.isAnswered ? 'the model gave no verdict' : `the model call failed (${reply.error ?? reply.reason})`
  }
  return unjudged(why)
}

/** While <checkout>/.tdd/usage/ exists, each model call's verdict and token usage go to a file there. */
async function logUsage($, e, checkout, attempt, verdict, reply) {
  try {
    const folder = `${checkout}/.tdd/usage`
    if (!(await $.fs.exists(folder))) return
    const { usage, model, reason } = reply
    const entry = { tool: e.tool, file: e.file_path, agent: e.agentId, verdict, model, usage, failed: reason }
    await $.fs.write(`${folder}/${e.tool_use_id}-${attempt}.json`, JSON.stringify(entry))
  } catch {
    // Measuring never changes a check.
  }
}

async function judge($, e, checkout) {
  const before = (await $.fs.exists(e.file_path)) ? await $.fs.read(e.file_path) : null
  const after = textAfter(e, before)
  if (after === null) {
    return { kind: 'violation', reason: 'old_string must match exactly one place in the file. Read the file again and copy the text; use Write for a new file.' }
  }
  if (isMechanicalEdit(e.file_path, before ?? '', after) || addsOneTest(e.file_path, before ?? '', after)) return PASS
  return askModel($, e, checkout, before, after)
}

/** The folder ignores itself, so the project's own .gitignore needs no entry. */
async function leaveMarker($, e, checkout) {
  const ignore = `${checkout}/.tdd/.gitignore`
  if (!(await $.fs.exists(ignore))) await $.fs.write(ignore, '*\n')
  await $.fs.write(`${checkout}/.tdd/passed/${e.tool_use_id}`, `${e.file_path}\n`)
}

async function check($, e, next) {
  let checkout
  try {
    checkout = await checkoutOf($, e.file_path)
  } catch (error) {
    if (error instanceof ConfigError) return { deny: `TDD check: ${error.message}` }
    throw error
  }
  if (checkout === null) return next(e)
  const verdict = await judge($, e, checkout).catch((error) => unjudged(error?.message ?? String(error)))
  if (verdict.kind !== 'pass') return { deny: `TDD check: ${verdict.reason}` }
  await leaveMarker($, e, checkout)
  return next(e)
}

export function register(on) {
  on('tool.call', { tool: ['Write', 'Edit'] }, check)
}
