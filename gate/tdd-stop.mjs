#!/usr/bin/env node
// Stop and SubagentStop hook: an agent whose writes were refused after they ran hears of it before its turn ends.
//
// It waits for the verdicts on the agent's own writes and reports each refusal once, so no agent is held for ever: the
// commit stays blocked by commit-check.mjs. Any failure here lets the turn end.
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConfigError } from '../hooks/config.js'
import { checkoutsOf, hasOwnGate, readConfig } from './project.mjs'
import { listed, refusalsOf } from './verdicts.mjs'

const payload = JSON.parse(readFileSync(0, 'utf8'))
const project = process.env.CLAUDE_PROJECT_DIR || payload.cwd

/** Notes in the records that these refusals were told. */
function markTold(refused) {
  const ids = refused.map(({ id }) => id)
  for (const { checkout, file } of refused) {
    const path = join(checkout, '.tdd/refused', `${file}.json`)
    const { entries } = JSON.parse(readFileSync(path, 'utf8'))
    const told = entries.map((entry) => ({ ...entry, told: entry.told || ids.includes(entry.id) }))
    writeFileSync(`${path}.part`, JSON.stringify({ entries: told }))
    renameSync(`${path}.part`, path)
  }
}

/** Whether refusals count in the checkout. They do while its settings are wrong. */
async function countsIn(checkout, checkouts) {
  try {
    return (await readConfig(checkout, checkouts)).judgeInBackground
  } catch (error) {
    if (error instanceof ConfigError) return true
    throw error
  }
}

if (!payload.stop_hook_active && !hasOwnGate(project)) {
  const agent = payload.agent_id ?? null
  const isOwn = (record) => record.session === payload.session_id && record.agent === agent && !record.told
  const checkouts = checkoutsOf(project)
  const counts = await Promise.all(checkouts.map((checkout) => countsIn(checkout, checkouts)))
  const refused = await refusalsOf(checkouts.filter((_, index) => counts[index]), isOwn)
  if (refused.length > 0) {
    markTold(refused)
    console.error(`TDD check: these writes ran, but are refused. Undo or correct each; no commit passes until then.\n${listed(refused)}`)
    process.exitCode = 2
  }
}
