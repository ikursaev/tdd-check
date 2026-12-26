// The TDD check of Claude's writes to src/ and tests/, inside Claude Code (README.md).
//
// It only refuses or vouches. A vouched write leaves a marker named after its tool_use_id, and the
// project's Probity hook, which runs after this, lets a write with a marker through. Without one the hook
// runs the whole check itself. So a mod that didn't load, failed, or couldn't decide never lets a write pass.
import { codeLines, isMechanicalEdit } from './mechanical.js'
import { promptBlocks, readVerdict, recentEvents } from './prompt.js'

const MODEL = 'opus'
// Enough for ten events, also when one reply holds many parallel calls.
const MESSAGES = 60
const PASS = { kind: 'pass', reason: '' }

const toLF = (text) => text.replaceAll('\r\n', '\n')

/** The checkout whose src/ or tests/ holds the file, or null. */
async function checkoutOf($, path) {
  if (!path.startsWith('/') || /\/\.{1,2}\//.test(path)) return null
  for (const { index } of path.matchAll(/\/(?=(?:src|tests)\/)/g)) {
    const root = path.slice(0, index)
    if (await $.fs.exists(`${root}/probity.config.ts`)) return root
  }
  return null
}

/** The file's text after the call, or null when the call itself would fail. */
function textAfter(e, before) {
  if (e.tool === 'Write') return e.content
  if (before === null || !e.old_string) return null
  const parts = toLF(before).split(toLF(e.old_string))
  if (parts.length < 2 || (parts.length > 2 && !e.replace_all)) return null
  return parts.join(toLF(e.new_string))
}

function addsOneTest(before, after) {
  const count = (lines) => lines.filter((line) => /^\s*def test_/.test(line)).length
  const old = codeLines(before)
  const now = codeLines(after)
  return old !== null && now !== null && count(now) - count(old) === 1
}

async function askModel($, e, before, after) {
  const messages = await $.session.messages({ as: 'api', last: MESSAGES, ...(e.agentId && { agentId: e.agentId }) })
  if (!Array.isArray(messages)) return null
  const prompt = promptBlocks(recentEvents(messages, e.tool_use_id), before, e.file_path, after)
  const reply = await $.model.complete({ model: MODEL, prompt, timeoutMs: 60_000 })
  const verdict = reply.isAnswered ? readVerdict(reply.text) : null
  await logUsage($, e, verdict, reply)
  return verdict
}

/** While <project>/build/probity-usage/ exists, each model call's verdict and token usage go to a file there. */
async function logUsage($, e, verdict, reply) {
  try {
    const folder = `${await $.session.root()}/build/probity-usage`
    if (!(await $.fs.exists(folder))) return
    const { usage, model, reason } = reply
    const entry = { tool: e.tool, file: e.file_path, agent: e.agentId, verdict, model, usage, failed: reason }
    await $.fs.write(`${folder}/claude-mod-${e.tool_use_id}.json`, JSON.stringify(entry))
  } catch {
    // Measuring never changes a check.
  }
}

/** A verdict, or null to leave the decision to the settings hook. */
async function judge($, e) {
  if (!e.file_path.endsWith('.py') || (await checkoutOf($, e.file_path)) === null) return null
  const before = (await $.fs.exists(e.file_path)) ? await $.fs.read(e.file_path) : null
  const after = textAfter(e, before)
  if (after === null) return null
  if (isMechanicalEdit(e.file_path, before ?? '', after) || addsOneTest(before ?? '', after)) return PASS
  return askModel($, e, before, after)
}

async function check($, e, next) {
  const verdict = await judge($, e)
  if (verdict?.kind === 'violation') return { deny: `Probity: ${verdict.reason}` }
  if (verdict?.kind === 'pass') {
    await $.fs.write(`${await $.session.root()}/build/tdd-check/${e.tool_use_id}`, `${e.file_path}\n`)
  }
  return next(e)
}

export function register(on) {
  on('tool.call', { tool: ['Write', 'Edit'] }, check)
}
