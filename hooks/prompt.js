// Builds the prompt Probity's enforceTdd sends for a write, from the conversation instead of the transcript
// file, and reads the verdict. The text is the same as Probity's (test/prompt.test.mjs).
import { RESPONSE_SPEC, RULES } from './rules.js'

const MAX_EVENTS = 10
const MAX_CHARS = 6000

function clip(text) {
  if (text.length <= MAX_CHARS) return text
  const half = MAX_CHARS / 2
  const omitted = text.length - MAX_CHARS
  return `${text.slice(0, half)}\n[${omitted} more characters truncated]\n${text.slice(-half)}`
}

const outputText = (content) =>
  typeof content === 'string'
    ? content
    : (content ?? []).flatMap((block) => (typeof block.text === 'string' ? [block.text] : [])).join('\n')

/**
 * The session's last `max` prompts and tool calls, oldest first, without the call being judged. `changes` may hold, by
 * a call's id, a function that corrects its output.
 */
export function recentEvents(messages, currentId, changes = new Map(), max = MAX_EVENTS) {
  const events = []
  const calls = new Map()
  for (const { role, content } of messages) {
    if (!Array.isArray(content)) continue
    for (const block of content) {
      if (block.type === 'tool_use' && block.id !== currentId) {
        const event = { tool: block.name, input: block.input, output: '' }
        calls.set(block.id, event)
        events.push(event)
      } else if (block.type === 'tool_result') {
        const event = calls.get(block.tool_use_id)
        const change = changes.get(block.tool_use_id) ?? ((output) => output)
        if (event) event.output = change(outputText(block.content))
      } else if (block.type === 'text' && role === 'user' && !block.text.startsWith('<system-reminder>')) {
        events.push({ prompt: block.text })
      }
    }
  }
  return events.slice(-max)
}

const formatEvent = (event) =>
  event.prompt === undefined
    ? `${event.tool}(${typeof event.input === 'string' ? event.input : JSON.stringify(event.input)}) → ${clip(event.output)}`
    : `User: ${clip(event.prompt)}`

/** The prompt as two blocks: the fixed rules, which are cached, and the rest. `before` is null for a new file. */
export function promptBlocks(events, before, path, after) {
  const history = events.map(formatEvent).join('\n')
  const sections = [
    ...(history ? [`## Recent session\n\n${history}`] : []),
    `## Current file content\n\n${before ?? '(file does not exist)'}`,
    `## Pending action\n\nFile: ${path}\n\n${after}`,
    RESPONSE_SPEC,
  ]
  return [{ text: RULES, cache: true }, { text: `\n\n${sections.join('\n\n')}` }]
}

/** The verdict in a reply, or null when it holds none. */
export function readVerdict(text) {
  for (let start = text.lastIndexOf('{'); start !== -1; start = start === 0 ? -1 : text.lastIndexOf('{', start - 1)) {
    try {
      const value = JSON.parse(text.slice(start, text.lastIndexOf('}') + 1))
      if (['pass', 'violation'].includes(value?.kind) && typeof value.reason === 'string') return value
    } catch {
      // Not the start of the verdict: try the brace before it.
    }
  }
  return null
}
