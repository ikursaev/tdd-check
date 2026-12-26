#!/usr/bin/env node
// Writes hooks/rules.js: the fixed text of the installed Probity's TDD prompt. A mod can import only its own
// files, so it can't read the text from the package. `--check` exits 1 when the file is out of date.
import { readFileSync, writeFileSync } from 'node:fs'
import { enforceTdd } from '@nizos/probity'

const target = new URL('./hooks/rules.js', import.meta.url)
let prompt = ''
await enforceTdd()(
  { kind: 'write', path: 'PATH', content: 'CONTENT' },
  {
    agent: {
      reason: async (text) => {
        prompt = text
        return { kind: 'pass', reason: '' }
      },
    },
    rawHistory: async () => [],
    readFile: async () => ({ kind: 'absent' }),
  },
)
const middle = '\n\n## Current file content\n\n(file does not exist)\n\n## Pending action\n\nFile: PATH\n\nCONTENT\n\n'
const parts = prompt.split(middle)
if (parts.length !== 2) throw new Error("Probity's prompt has another layout: update make-rules.mjs and hooks/prompt.js")
const text = [
  '// Written by make-rules.mjs from the installed Probity. Do not edit.',
  `export const RULES = ${JSON.stringify(parts[0])}`,
  `export const RESPONSE_SPEC = ${JSON.stringify(parts[1])}`,
  '',
].join('\n')
if (!process.argv.includes('--check')) writeFileSync(target, text)
else if (readFileSync(target, 'utf8') !== text) {
  console.error('hooks/rules.js differs from the installed Probity: run `npm run rules` in the probity-claude-mod repository')
  process.exitCode = 1
}
