#!/usr/bin/env node
// Git pre-commit hook: pytest must have run each test file of a commit, with the content being committed.
//
// It compares the staged test files with the records that ../record/tdd_record.py leaves in .tdd/ran, and runs no test.
// How the tests ended doesn't matter, and a commit without test files needs nothing.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConfigError, isSkipped, isTestFile } from '../hooks/config.js'
import { readConfig } from './project.mjs'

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

/** Whether a staged file holds a test. A module can be named like a test file and hold none. */
const holdsTests = (blob) => /^[ \t]*(?:(?:async[ \t]+)?def test|class Test)/m.test(git('cat-file', 'blob', blob))

/** The staged test files as [path, blob], without deleted ones. In a merge, only those that match neither side. */
function stagedTests() {
  const words = git(...DIFF, '--raw', '--no-abbrev', '--diff-filter=d').split('\0')
  const merge = changedInMerge()
  const files = []
  for (let index = 0; index + 1 < words.length; index += 2) {
    const path = words[index + 1]
    const blob = words[index].split(' ')[3]
    if (isTestFile(path) && (merge?.has(path) ?? true) && holdsTests(blob)) files.push([path, blob])
  }
  return files
}

function problemOf([path, blob]) {
  const record = join(top, '.tdd/ran', path)
  if (!existsSync(record)) return `${path} (no run is recorded)`
  return readFileSync(record, 'utf8').trim() === blob ? null : `${path} (changed since its last run, or staged only in part)`
}

function problems() {
  const config = readConfig(top)
  if (!config.commitCheck.gitHook) return []
  const files = stagedTests().filter(([path]) => !isSkipped(path, config))
  return files.map(problemOf).filter((problem) => problem !== null)
}

try {
  const found = problems()
  if (found.length > 0) {
    console.error(`tdd-check: run these test files as staged, then commit:\n- ${found.join('\n- ')}`)
    process.exitCode = 1
  }
} catch (error) {
  if (!(error instanceof ConfigError)) throw error
  console.error(`tdd-check: ${error.message}`)
  process.exitCode = 1
}
