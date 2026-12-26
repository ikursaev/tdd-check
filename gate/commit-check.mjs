#!/usr/bin/env node
// Git pre-commit hook, registered by session-start.mjs. Git runs it for a real commit only, whatever command or script
// makes it. It wants two things:
//
// - In a session of Claude, whose runs are recorded: pytest has run each test file of the commit, with the content being committed. It compares the staged test files
//   with the records that ../record/tdd_record.py leaves in .tdd/ran, and runs no test. How the tests ended doesn't
//   matter, and a commit without test files needs nothing.
// - With judgeInBackground, no write of Claude's that the commit holds is refused or without a verdict (verdicts.mjs,
//   compared.mjs).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConfigError, isSkipped, isTestFile } from '../hooks/config.js'
import { unjudgedWrites } from './compared.mjs'
import { ownCommitCheck, readConfig } from './project.mjs'
import { heldBack, verdictsOf } from './verdicts.mjs'

const DIFF = ['diff', '--cached', '--no-renames', '--ignore-submodules', '-z']

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 2 ** 30 })
const top = git('rev-parse', '--show-toplevel').replace(/\n$/, '')

/** The names that differ from the commit being merged in, or null outside a merge. */
function changedInMerge() {
  const path = git('rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD').trim()
  if (!existsSync(path)) return null
  const [other] = readFileSync(path, 'utf8').split('\n')
  return new Set(git(...DIFF, '--name-only', other).split('\0'))
}

const textOf = (blob) => git('cat-file', 'blob', blob)

/** Whether a staged file holds a test. A module can be named like a test file and hold none. */
const holdsTests = (blob) => /^[ \t]*(?:(?:async[ \t]+)?def test|class Test)/m.test(textOf(blob))

/** The staged files as [path, blob], without deleted ones. In a merge, only those that match neither side. */
function stagedFiles() {
  const words = git(...DIFF, '--raw', '--no-abbrev', '--diff-filter=d').split('\0')
  const merge = changedInMerge()
  const files = []
  for (let index = 0; index + 1 < words.length; index += 2) {
    const path = words[index + 1]
    const blob = words[index].split(' ')[3]
    if (merge?.has(path) ?? true) files.push([path, blob])
  }
  return files
}

function problemOf([path, blob]) {
  const record = join(top, '.tdd/ran', path)
  if (!existsSync(record)) return `${path} (no run is recorded)`
  return readFileSync(record, 'utf8').trim() === blob ? null : `${path} (changed since its last run, or staged only in part)`
}

function untested(files, config) {
  if (!process.env.TDD_CHECK_RECORDS) return null
  const tests = files.filter(([path, blob]) => isTestFile(path) && !isSkipped(path, config) && holdsTests(blob))
  const found = tests.map(problemOf).filter((problem) => problem !== null)
  return found.length > 0 ? `run these test files as staged, then commit:\n- ${found.join('\n- ')}` : null
}

async function problems() {
  // A checkout from before 5.0 has its copy of this check run by a hook of its own.
  if (existsSync(ownCommitCheck(top))) return []
  const config = readConfig(top)
  if (!config.commitCheck.gitHook) return []
  const files = stagedFiles()
  const texts = new Map(files.map(([path, blob]) => [path, () => textOf(blob)]))
  if (!config.judgeInBackground) return [untested(files, config)].filter((problem) => problem !== null)
  // In this order: it waits until the mod knows what the last commands wrote.
  const held = heldBack(await verdictsOf(top, texts))
  return [untested(files, config), held, unjudgedWrites(top, files, config)].filter((problem) => problem !== null)
}

try {
  for (const problem of await problems()) {
    console.error(`tdd-check: ${problem}`)
    process.exitCode = 1
  }
} catch (error) {
  if (!(error instanceof ConfigError)) throw error
  console.error(`tdd-check: ${error.message}`)
  process.exitCode = 1
}
