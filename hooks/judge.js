// Asks the model about a write. A verdict is { kind, reason }: `pass`, `violation`, or `unjudged` when none came.
import { promptBlocks, readVerdict, recentEvents } from './prompt.js'

// An event takes two messages, and some messages hold none.
const MESSAGES_PER_EVENT = 6
const ATTEMPTS = 2
const TIMEOUT = 60_000

// What the judge reads as a call's output when the session's messages don't tell: a refusal that came after the
// write ran, or the run of a new test. By the call's id.
const outputs = new Map()

/** Changes what later prompts say about a call: `change` gets the output so far. */
export function amendOutput(id, change) {
  const earlier = outputs.get(id) ?? ((output) => output)
  outputs.set(id, (output) => change(earlier(output)))
}

/** The prompt for a write that turns `before` (null for a new file) into `after`, or null without the messages. */
export async function promptFor($, e, { maxEvents }, before, after) {
  const last = maxEvents * MESSAGES_PER_EVENT
  const messages = await $.session.messages({ as: 'api', last, ...(e.agentId && { agentId: e.agentId }) })
  if (!Array.isArray(messages)) return null
  return promptBlocks(recentEvents(messages, e.tool_use_id, outputs, maxEvents), before, e.file_path, after)
}

/** While <checkout>/.tdd/usage/ exists, each model call's verdict and token usage go to a file there. */
async function logUsage($, { id, file, agent, checkout }, attempt, verdict, reply) {
  try {
    const folder = `${checkout}/.tdd/usage`
    if (!(await $.fs.exists(folder))) return
    const { usage, model, reason } = reply
    await $.fs.write(`${folder}/${id}-${attempt}.json`, JSON.stringify({ file, agent, verdict, model, usage, failed: reason }))
  } catch {
    // Measuring never changes a check.
  }
}

/**
 * The model's verdict. `call` names the write for the usage log: { id, file, agent, checkout }. Without an `effort` the
 * model takes its own.
 */
export async function askModel($, call, { model, effort, prompt }) {
  if (prompt === null) return { kind: 'unjudged', reason: "the session's messages can't be read" }
  let why
  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      const reply = await $.model.complete({ model, prompt, timeoutMs: TIMEOUT, ...(effort && { effort }) })
      const verdict = reply.isAnswered ? readVerdict(reply.text) : null
      await logUsage($, call, attempt, verdict, reply)
      if (verdict) return verdict
      why = reply.isAnswered ? 'the model gave no verdict' : `the model call failed (${reply.error ?? reply.reason})`
    } catch (error) {
      why = `the model call failed (${error?.message ?? error})`
    }
  }
  return { kind: 'unjudged', reason: why }
}
