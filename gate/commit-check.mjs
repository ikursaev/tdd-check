#!/usr/bin/env node
// Git pre-commit hook, registered by git-hook.mjs. Git runs it for a real commit only, whatever command or script
// makes it. It wants two things:
//
// - In a session of Claude, whose runs are recorded: each test file of the commit has run, with the content being
//   committed. It compares the staged test files with the records that the recorders in ../record leave in .tdd/ran, and
//   runs no test. How the tests ended doesn't matter, and a commit without test files needs nothing. Nor does a
//   JavaScript test file whose runner isn't known.
// - With judgeInBackground, no write of Claude's that the commit holds is refused or without a verdict (verdicts.mjs,
//   compared.mjs).
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ConfigError, commandFor, isChecked, isSkipped, runsPytest } from '../hooks/config.js'
import * as javascript from '../hooks/javascript.js'
import { TEST_FILE as PYTHON_TEST } from '../hooks/python.js'
import { unjudgedWrites } from './compared.mjs'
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

/** Whether a staged Python test file must have run. A module can be named like one and hold no test. */
const needsPytest = ([path, blob], { newTests }) =>
  PYTHON_TEST.test(path) && runsPytest(commandFor(path, newTests)) && /^[ \t]*(?:(?:async[ \t]+)?def test|class Test)/m.test(textOf(blob))

/** Whether a staged JavaScript test file must have run: it holds a test, and its runs can be recorded. */
function needsRunner([path, blob], { newTests }) {
  if (!javascript.TEST_FILE.test(path)) return false
  const text = textOf(blob)
  if (javascript.testsIn(text).length === 0) return false
  const files = javascript.foldersAbove(path).map((folder) => ({ folder, path: join(top, folder, 'package.json') }))
  const packages = files.filter((file) => existsSync(file.path)).map((file) => ({ folder: file.folder, text: readFileSync(file.path, 'utf8') }))
  return (javascript.testRunOf(text, packages, commandFor(path, newTests))?.runner ?? null) !== null
}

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

const KEEP_OPTIONS =
  'A run of a JavaScript test is recorded through NODE_OPTIONS. A command or a script that sets it must keep what it holds: NODE_OPTIONS="$NODE_OPTIONS --more"'

function untested(files, config) {
  const { TDD_CHECK_RECORDS, TDD_CHECK_JS_RECORDS } = process.env
  const checked = files.filter(([path]) => !isSkipped(path, config))
  const problemsOf = (tests) => tests.map(problemOf).filter((problem) => problem !== null)
  const python = problemsOf(TDD_CHECK_RECORDS ? checked.filter((file) => needsPytest(file, config)) : [])
  const node = problemsOf(TDD_CHECK_JS_RECORDS ? checked.filter((file) => needsRunner(file, config)) : [])
  if (python.length + node.length === 0) return null
  const hint = node.length > 0 ? `\n${KEEP_OPTIONS}` : ''
  return `run these test files as staged, then commit:\n- ${[...python, ...node].join('\n- ')}${hint}`
}

async function problems() {
  const config = readConfig(top)
  const files = stagedFiles()
  if (!config.judgeInBackground) return [untested(files, config)].filter((problem) => problem !== null)
  // In this order: it waits until the mod knows what the last commands wrote.
  const checked = files.filter(([path]) => isChecked(path, config))
  const held = heldBack(await verdictsOf(top, checked, textOf, config))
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
