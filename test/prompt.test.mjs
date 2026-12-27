// The mod's prompt is the one Probity sends, byte for byte, for the same session and file.
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { parseConfig } from '../hooks/config.js'
import { promptBlocks, recentEvents } from '../hooks/prompt.js'

const DIST = new URL('../node_modules/@nizos/probity/dist/', import.meta.url)
const { enforceTdd } = await import(new URL('rules/enforce-tdd.js', DIST))
const { readTranscript } = await import(new URL('vendors/claude-code/transcript.js', DIST))

const use = (id, name, input) => ({ role: 'assistant', content: [{ type: 'tool_use', id, name, input }] })
const result = (id, content) => ({ role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] })
const read = (i) => [use(`r${i}`, 'Read', { file_path: `/p/${i}` }), result(`r${i}`, `${i}`)]
const SESSION = [
  { role: 'user', content: [{ type: 'text', text: 'add a thing' }] },
  use('1', 'Bash', { command: 'uv run pytest' }),
  result('1', 'x'.repeat(4000) + 'y'.repeat(4001)),
  { role: 'assistant', content: [{ type: 'text', text: 'thinking aloud' }] },
  use('2', 'Edit', { file_path: '/p/a.py', old_string: 'a', new_string: 'b' }),
  result('2', [{ type: 'text', text: 'one' }, { type: 'image' }, { type: 'text', text: 'two' }]),
  ...Array.from({ length: 7 }, (_, i) => read(i)).flat(),
]

function transcriptOf(messages) {
  const path = join(mkdtempSync(join(tmpdir(), 'tdd-check-')), 't.jsonl')
  writeFileSync(path, messages.map((message) => JSON.stringify({ type: message.role, message })).join('\n'))
  return path
}

async function probitysPrompt(messages, before) {
  let asked
  const reason = async (text) => {
    asked = text
    return { kind: 'pass', reason: '' }
  }
  await enforceTdd()(
    { kind: 'write', path: '/p/a.py', content: 'new\n' },
    {
      agent: { reason },
      rawHistory: async () => (messages.length ? readTranscript(transcriptOf(messages)) : []),
      readFile: async () => (before === null ? { kind: 'absent' } : { kind: 'present', content: before }),
    },
  )
  return asked
}

for (const [session, messages] of Object.entries({ 'a session': SESSION, 'no history': [] })) {
  for (const [file, before] of Object.entries({ 'an existing file': 'old\n', 'a new file': null })) {
    test(`${session}, ${file}`, async () => {
      const events = recentEvents([...messages, use('now', 'Write', {})], 'now', new Map(), parseConfig(null).maxEvents)
      const blocks = promptBlocks(events, before, '/p/a.py', 'new\n')
      assert.equal(blocks.map((block) => block.text).join(''), await probitysPrompt(messages, before))
    })
  }
}
