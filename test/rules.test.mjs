// The shell rules for src and tests are the patterns as written, those of Probity's config they came from.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { forbiddenCommands } from '../gate/tdd-rules.mjs'

const TEXT = readFileSync(new URL('../gate/tdd-rules.mjs', import.meta.url), 'utf8')

test('the default folders leave every pattern and reason as written', () => {
  const rules = forbiddenCommands({ folders: ['src', 'tests'], blockShellWrites: true })
  assert.equal(rules.length, 7)
  for (const { match, reason } of rules) {
    assert.ok(TEXT.includes(`${match}`), `${match}`)
    assert.ok(TEXT.includes(reason), reason)
  }
})

test('other folders leave no trace of the default ones', () => {
  for (const { match, reason } of forbiddenCommands({ folders: ['lib', 'a/spec'], blockShellWrites: true })) {
    assert.doesNotMatch(`${match} ${reason}`, /\bsrc\b|\btests\b/)
  }
})
