#!/usr/bin/env node
// Git pre-commit hook. Git runs it for a real commit only, whatever command or script makes it. It wants two things:
//
// - Pytest has run each test file of the commit, with the content being committed. It compares the staged test files
//   with the records that ../record/tdd_record.py leaves in .tdd/ran, and runs no test. How the tests ended doesn't
//   matter, and a commit without test files needs nothing.
// - With judgeInBackground, no write of Claude's that the commit holds is refused or without a verdict (verdicts.mjs).
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConfigError, isChecked, isSkipped, isTestFile } from '../hooks/config.js'
import { readConfig } from './project.mjs'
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
  const tests = files.filter(([path, blob]) => isTestFile(path) && !isSkipped(path, config) && holdsTests(blob))
  const found = tests.map(problemOf).filter((problem) => problem !== null)
  return found.length > 0 ? `run these test files as staged, then commit:\n- ${found.join('\n- ')}` : null
}

const RUNNING = 15 * 60_000

/** EXPERIMENT: files that the command which commits, or one beside it, has just written (../hooks/compare.js). */
function justWritten(files, config) {
  const folder = join(top, '.tdd/running')
  if (!config.compareShellWrites || !existsSync(folder)) return null
  const env = { ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: join(top, '.tdd/compare/objects') }
  const found = new Set()
  for (const name of readdirSync(folder)) {
    const { at, tree } = JSON.parse(readFileSync(join(folder, name), 'utf8'))
    if (Date.now() - at > RUNNING) continue
    const listed = execFileSync('git', ['ls-tree', '-r', '-z', '--full-tree', tree], { encoding: 'utf8', maxBuffer: 2 ** 30, env })
    const before = new Map(listed.split('\0').map((line) => [line.split('\t')[1], line.split(/[ \t]/)[2]]))
    for (const [path, blob] of files) {
      const written = join(top, '.tdd/written', path)
      const byMod = existsSync(written) && Number(readFileSync(written, 'utf8')) >= at
      if (isChecked(path, config) && before.get(path) !== blob && !byMod) found.add(path)
    }
  }
  if (found.size === 0) return null
  return `the command that commits also wrote these files, so nothing has judged them. Commit in a command of its own:\n- ${[...found].join('\n- ')}`
}

async function problems() {
  const config = readConfig(top)
  if (!config.commitCheck.gitHook) return []
  const files = stagedFiles()
  const texts = new Map(files.map(([path, blob]) => [path, () => textOf(blob)]))
  const held = config.judgeInBackground ? heldBack(await verdictsOf(top, texts)) : null
  return [untested(files, config), held, justWritten(files, config)].filter((problem) => problem !== null)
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
