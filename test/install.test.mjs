import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const INSTALL = join(import.meta.dirname, '../install.mjs')
const project = () => mkdtempSync(join(tmpdir(), 'tdd-install-'))
const install = (...args) => spawnSync('node', [INSTALL, ...args], { input: '', encoding: 'utf8' })
const settingsOf = (folder) => JSON.parse(readFileSync(join(folder, '.claude/settings.json'), 'utf8'))

test('it copies the mod and the gate and keeps the settings that were there', () => {
  const folder = project()
  const own = { matcher: 'Bash', hooks: [{ type: 'command', command: 'true' }] }
  mkdirSync(join(folder, '.claude'))
  writeFileSync(join(folder, '.claude/settings.json'), JSON.stringify({ model: 'opus', hooks: { Stop: [], PreToolUse: [own] } }))
  assert.equal(install(folder, '--yes').status, 0)
  for (const name of ['.claude-plugin/plugin.json', 'hooks/register.js', 'gate/tdd-gate.mjs', 'LICENSE']) {
    assert.equal(existsSync(join(folder, '.claude/skills/tdd-check', name)), true, name)
  }
  const { model, hooks } = settingsOf(folder)
  assert.deepEqual([model, hooks.PreToolUse.length, hooks.PreToolUse.at(-1)], ['opus', 3, own])
  assert.deepEqual([hooks.Stop.length, hooks.SubagentStop.length], [1, 1])
})

test('it replaces the entries of an older version and keeps the others', () => {
  const folder = project()
  const gate = '"$CLAUDE_PROJECT_DIR"/.claude/skills/tdd-check/gate'
  const old = { matcher: 'Bash', hooks: [{ type: 'command', command: `bash ${gate}/tdd-gate.sh || exit 2`, timeout: 30 }] }
  const own = { hooks: [{ type: 'command', command: 'true' }] }
  mkdirSync(join(folder, '.claude'))
  writeFileSync(join(folder, '.claude/settings.json'), JSON.stringify({ hooks: { PreToolUse: [own, old], Stop: [own], SessionStart: [own] } }))
  install(folder, '--yes')
  const { hooks } = settingsOf(folder)
  assert.deepEqual([hooks.PreToolUse.length, hooks.PreToolUse.at(-1), hooks.Stop.at(-1), hooks.SessionStart], [3, own, own, [own]])
  assert.equal(JSON.stringify(hooks).includes('"timeout":30'), false)
})

test('the copied package.json leaves out what only the development of the check needs', () => {
  const folder = project()
  install(folder, '--yes')
  const copied = JSON.parse(readFileSync(join(folder, '.claude/skills/tdd-check/package.json'), 'utf8'))
  assert.deepEqual([Object.keys(copied), copied.type], [['name', 'version', 'private', 'license', 'type'], 'module'])
})

test('a second run replaces the copy and adds no second entry', () => {
  const folder = project()
  install(folder, '--yes')
  const stale = join(folder, '.claude/skills/tdd-check/hooks/stale.js')
  writeFileSync(stale, '')
  assert.equal(install(folder).status, 0)
  assert.equal(existsSync(stale), false)
  assert.equal(settingsOf(folder).hooks.PreToolUse.length, 2)
})

test('without a yes it shows the entries, leaves the settings alone and fails', () => {
  const folder = project()
  const { status, stdout, stderr } = install(folder)
  assert.equal(status, 1)
  assert.match(stdout, /tdd-gate\.mjs/)
  assert.match(stderr, /gate is off/)
  assert.equal(existsSync(join(folder, '.claude/settings.json')), false)
})

test('it never replaces a folder that holds something else', () => {
  const folder = project()
  const other = join(folder, '.claude/skills/tdd-check/notes.md')
  mkdirSync(join(other, '..'), { recursive: true })
  writeFileSync(other, 'mine')
  assert.notEqual(install(folder, '--yes').status, 0)
  assert.equal(readFileSync(other, 'utf8'), 'mine')
})
